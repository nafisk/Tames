import {acceptsPresentation, isPackedPicture} from '../contracts/receipt.mjs'

const sameTarget = (a, b) => a && b && a.session === b.session && a.branch === b.branch &&
  a.geometry === b.geometry
const bytes = pixels => Buffer.from(pixels.buffer, pixels.byteOffset, pixels.byteLength)
function samePicture(a, b) {
  if (!a || a.kind !== 'ordinary' || b.kind !== 'ordinary' || b.force) return false
  const x = a.frame, y = b.frame
  return a.epoch === b.epoch && a.layout === b.layout && a.hideHud === b.hideHud && a.video === b.video &&
    a.toast === b.toast && a.retryKey === b.retryKey && a.shortLabel === b.shortLabel &&
    a.smooth === b.smooth && a.label === b.label && x.width === y.width && x.height === y.height &&
    x.aspect === y.aspect && bytes(x.pixels).equals(bytes(y.pixels))
}

// A busy upload is a miss, never a receipt. Only the view counts this skip.
function ordinaryMiss(data, reply) {
  const state = data.pane.state
  return data.kind === 'ordinary' && reply.kind === data.kind && reply.action === 'frame' &&
    sameTarget(data, reply) && reply.sequence === data.sequence && reply.ticket === data.ticket &&
    reply.epoch === data.epoch && reply.paneRevision === data.paneRevision &&
    reply.submitted === false && reply.skipped === true && reply.accepts === false &&
    reply.tiny === false && !reply.failed && Number.isSafeInteger(reply.columns) && reply.columns >= 12 &&
    Number.isSafeInteger(reply.rows) && reply.rows >= 5 &&
    (!state || state.columns === reply.columns && state.rows === reply.rows) &&
    ['kitty', 'sixel'].includes(reply.protocol) && ['Sharp', 'Fast'].includes(reply.video)
}

// Wait only on the presentation path. Skip missed deadlines instead of
// polling a busy writer or trying to replay frames after a stall.
export function frameTimer(draw, problem, now = () => performance.now()) {
  let timer, generation = 0
  function stop() {
    ++generation
    clearTimeout(timer)
  }
  async function tick(id, deadline) {
    const start = now()
    const frame = await draw()
    if (id !== generation) return
    const graphics = frame?.protocol === 'kitty' || frame?.protocol === 'sixel'
    const hz = graphics && frame.fps > 0 && frame.outcome !== 'busy' ? frame.fps : 30
    if (start - deadline > 500 / hz) deadline = start
    const end = now()
    const slots = Math.max(1, Math.ceil((end - deadline) * hz / 1000))
    deadline += slots * 1000 / hz
    timer = setTimeout(() => tick(id, deadline).catch(problem), Math.max(1, Math.ceil(deadline - end)))
  }
  return {stop, start() {
    stop()
    tick(generation, now()).catch(problem)
  }}
}

// Only request the next live frame when the view can accept it. Pulling
// also bounds the runner's outbound IPC during long pauses in the view.
export function frameDelivery(view, metrics) {
  let target, active, pending, last, serial = 0, newest = -1, pulling, stopped = false
  function current(token) {
    const revision = view.paneRevision
    return !!target && token === target && (revision === undefined || revision === token.geometry)
  }
  function isCurrentPicture(receipt) {
    return current(target) && acceptsPresentation(last, receipt)
  }
  function skip(outcome) {
    metrics?.skip()
    return {submitted: false, outcome}
  }
  function invalidate() {
    target = last = undefined
    newest = -1
    pending?.result.resolve(skip('stale'))
    pending = undefined
    // An obsolete write still owns its slot until the writer replies.
    if (active && !active.obsolete) {
      active.obsolete = true
      active.result.resolve(skip('stale'))
    }
  }
  function bind({session, branch, geometry}) {
    if (stopped || !session || !branch || !Number.isSafeInteger(geometry) || geometry < 0)
      throw Error('Invalid presentation target.')
    invalidate()
    return target = Object.freeze({session, branch, geometry})
  }
  async function send(op) {
    const {data, result, token} = op
    active = op
    try {
      if (!current(token)) return result.resolve(skip('stale'))
      if (samePicture(last, data)) return result.resolve(skip('duplicate'))
      const reply = await view.request('frame', {...data,
        force: !last || data.force || last.frameNumber === data.frameNumber})
      if (token !== target) return
      if (!current(token) || data.pane.epoch !== data.paneRevision) return result.resolve(skip('stale'))
      if (reply?.outcome === 'busy') {
        if (!ordinaryMiss(data, reply)) throw Error('Incomplete terminal presentation.')
        return result.resolve(reply)
      }
      if (!acceptsPresentation(data, reply)) throw Error('Incomplete terminal presentation.')
      last = data
      result.resolve({...reply, outcome: 'submitted'})
    } catch (error) {
      last = undefined
      result.reject(error)
      if (token === target && data.kind !== 'ordinary' && pending?.data.kind === 'ordinary') {
        pending.result.resolve(skip('stale'))
        pending = undefined
      }
    } finally {
      active = undefined
      if (pending) {
        const next = pending
        pending = undefined
        void send(next)
      }
    }
  }
  function offer(token, picture, kind = 'ordinary') {
    return enqueue(token, picture, kind, ++serial)
  }
  function enqueue(token, picture, kind, sequence) {
    if (!target || token !== target) return Promise.resolve(skip('stale'))
    if (!['ordinary', 'first', 'error'].includes(kind)) throw Error('Unknown presentation kind.')
    const {frame, frameNumber, pane} = picture
    if (!Number.isSafeInteger(frameNumber) || frameNumber < 0 ||
        !isPackedPicture(frame) || pane?.epoch !== token.geometry ||
        frameNumber < newest && kind === 'ordinary') return Promise.resolve(skip('stale'))
    if (pending && pending.data.kind !== 'ordinary') {
      if (kind !== 'ordinary') return Promise.reject(Error('Finish the previous protected picture first.'))
      return Promise.resolve(skip('protected'))
    }
    newest = Math.max(newest, frameNumber)
    const data = {...picture, ...token, action: 'frame', sequence, kind,
      epoch: picture.epoch ?? 1, paneRevision: pane.epoch,
      force: kind !== 'ordinary' || !!picture.force,
      frame: {width: frame.width, height: frame.height, aspect: frame.aspect, pixels: frame.pixels.slice()}}
    const op = {token, data, result: Promise.withResolvers()}
    if (active) {
      pending?.result.resolve(skip('replaced'))
      pending = op
      metrics?.pictureBacklog(1)
    } else void send(op)
    return op.result.promise
  }
  async function pull(runner, settings, kind = 'ordinary') {
    const token = target
    if (!current(token) || runner.ready.session !== token.session || runner.ready.branch !== token.branch ||
        settings.pane?.epoch !== token.geometry) return skip('stale')
    if (pulling === token || (active && kind === 'ordinary')) return skip('busy')
    pulling = token
    try {
      // Reserve the view sequence before requesting the ticket. The child
      // then knows both IDs independently of the eventual acknowledgment.
      const sequence = ++serial, epoch = settings.epoch ?? 1
      const response = await runner.request('picture', {geometry: token.geometry, first: kind === 'first',
        epoch, paneRevision: settings.pane.epoch, sequence})
      if (!current(token) || !sameTarget(token, response) || response.action !== 'picture' ||
          response.type !== 'result') return skip('stale')
      if (!response.result) return skip('empty')
      if (!isPackedPicture(response.result)) throw Error('Invalid runner picture.')
      const {observe,...options}=settings
      observe?.(response)
      return enqueue(token, {...options, epoch, frame: response.result, ticket: response.sequence,
        frameNumber: response.status.frameNumber}, kind, sequence)
    } finally {
      if (pulling === token) pulling = undefined
    }
  }
  return {bind, invalidate, offer, pull, current, isCurrentPicture,
    close() { stopped = true; invalidate() },
    get depth() { return Number(!!active) + Number(!!pending) }}
}
