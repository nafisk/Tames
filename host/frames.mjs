const sameTarget = (a, b) => a && b && a.session === b.session && a.branch === b.branch &&
  a.geometry === b.geometry
const bytes = pixels => Buffer.from(pixels.buffer, pixels.byteOffset, pixels.byteLength)
function samePicture(a, b) {
  if (!a || a.kind !== 'ordinary' || b.kind !== 'ordinary' || b.force) return false
  const x = a.frame, y = b.frame
  return a.layout === b.layout && a.hideHud === b.hideHud && a.video === b.video &&
    a.toast === b.toast && a.retryKey === b.retryKey &&
    a.smooth === b.smooth && a.label === b.label && x.width === y.width && x.height === y.height &&
    x.aspect === y.aspect && bytes(x.pixels).equals(bytes(y.pixels))
}

// Only request the next live frame when the view can accept it. Pulling
// also bounds the runner's outbound IPC during long pauses in the view.
export function frameDelivery(view, metrics) {
  let target, active, pending, last, serial = 0, newest = -1, pulling, stopped = false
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
      if (samePicture(last, data)) return result.resolve(skip('duplicate'))
      const reply = await view.request('frame', {...data,
        force: !last || data.force || last.frameNumber === data.frameNumber})
      if (token !== target) return
      if (!sameTarget(token, reply) || reply.sequence !== data.sequence ||
          reply.ticket !== data.ticket || reply.submitted !== true)
        throw Error('Incomplete terminal presentation.')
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
    if (!target || token !== target) return Promise.resolve(skip('stale'))
    if (!['ordinary', 'first', 'error'].includes(kind)) throw Error('Unknown presentation kind.')
    const {frame, frameNumber, pane} = picture
    if (!Number.isSafeInteger(frameNumber) || frameNumber < 0 ||
        !(frame?.pixels instanceof Uint32Array) || !frame.pixels.length ||
        frame.pixels.length > 4194304 || pane?.epoch !== token.geometry ||
        frameNumber < newest && kind === 'ordinary') return Promise.resolve(skip('stale'))
    if (pending && pending.data.kind !== 'ordinary') {
      if (kind !== 'ordinary') return Promise.reject(Error('Finish the previous protected picture first.'))
      return Promise.resolve(skip('protected'))
    }
    newest = Math.max(newest, frameNumber)
    const data = {...picture, ...token, sequence: ++serial, kind,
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
    if (!token || runner.ready.session !== token.session || runner.ready.branch !== token.branch ||
        settings.pane?.epoch !== token.geometry) return skip('stale')
    if (pulling === token || (active && kind === 'ordinary')) return skip('busy')
    pulling = token
    try {
      const response = await runner.request('picture', {geometry: token.geometry, first: kind === 'first'})
      if (token !== target || !sameTarget(token, response)) return skip('stale')
      if (!response.result) return skip('empty')
      const {observe,...options}=settings
      observe?.(response)
      return offer(token, {...options, frame: response.result, ticket: response.sequence,
        frameNumber: response.status.frameNumber}, kind)
    } finally {
      if (pulling === token) pulling = undefined
    }
  }
  return {bind, invalidate, offer, pull, current: token => !!target && target === token,
    close() { stopped = true; invalidate() },
    get depth() { return Number(!!active) + Number(!!pending) }}
}
