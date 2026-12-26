import {terminalProbes, graphicsProbe} from './probes.mjs'
import {inspectAudio} from '../app/probe.mjs'

// Accessing stdout installs Node's SIGWINCH size refresh. Do this before
// our listener so even the first resize sees the new dimensions.
const terminalSize = output => () => ({width: output.columns, height: output.rows})

// The controller owns deadlines and reads replies even when play is paused.
// Only the view writes. A new signal invalidates the report immediately and
// schedules at most one follow-up check against the newest geometry.
export function measurePane({view, probes = terminalProbes(), events = process,
  size = terminalSize(process.stdout),
  audio = inspectAudio, invalidate = () => {}, report = () => {}, failure = () => {},
  startup, waitMs = 310}) {
  let epoch = 0, checking, pending, stopped = false, recreate = false, latest
  let starting
  function observe(raw) {
    if (starting && !stopped && starting.length < 20 && Buffer.byteLength(raw) <= 8192) {
      const reply = view.request('reply', Buffer.from(raw))
      reply.catch(() => {})
      starting.push(reply)
      return
    }
    if (stopped || !pending || pending.replies.length >= 20 || Buffer.byteLength(raw) > 8192) return
    probes.observe(raw, performance.now())
    pending.graphics.observe(raw)
    const reply = view.request('reply', Buffer.from(raw))
    reply.catch(() => {}) // Awaited together after the bounded reply window.
    pending.replies.push(reply)
  }
  async function sample() {
    const graphics = graphicsProbe(), replies = []
    const bytes = Buffer.concat([probes.begin(performance.now()), graphics.query])
    pending = {graphics, replies}
    try {
      await view.request('control', bytes)
      await new Promise(resolve => setTimeout(resolve, waitMs))
    } finally { pending = undefined }
    await Promise.all(replies)
    if (stopped) return
    const result = probes.result(Infinity)
    const state = await view.request('info')
    return {...result, state, graphics: graphics.result()}
  }
  async function reset(dimensions) {
    // The old view pops its own keyboard mode before restoring the screen.
    // Let the replacement consume a reply to its own pixel query.
    const replies = starting = []
    try {
      if (startup) await view.request('start', {...dimensions, measure: startup.measure})
      else await view.request('recreate', dimensions)
      startup = undefined
    } finally { starting = undefined }
    await Promise.all(replies)
    probes.shutdown()
  }
  function matches({pixels, state}, {width, height}) {
    return state.columns === width && state.rows === height &&
      pixels.width >= width && pixels.height >= height &&
      state.pixels?.width === pixels.width && state.pixels?.height === pixels.height
  }
  async function check(token) {
    const dimensions = size()
    const sound = Promise.resolve().then(() => audio()).catch(() => ({status: 'failed'}))
    if (startup || recreate) {
      recreate = false
      await reset(dimensions)
    } else {
      await view.request('clear')
      if (stopped || epoch !== token) return
      await view.request('resize', dimensions)
    }
    if (stopped || epoch !== token) return
    let reading = await sample()
    if (stopped || epoch !== token) return
    if (reading.pixels !== 'untested' && !matches(reading, dimensions)) {
      await reset(dimensions)
      if (stopped || epoch !== token) return
      reading = await sample()
      if (stopped || epoch !== token) return
    }
    const valid = matches(reading, dimensions)
    const protocol = valid && reading.graphics === reading.state.protocol ? reading.graphics : 'blocks'
    const reason = !valid ? 'Pane size unconfirmed' : protocol === 'blocks' ? 'Graphics unconfirmed' : ''
    const result = {...reading, epoch: token, protocol, audio: await sound,
      reason: reason && reason + ' · Blocks · G retry'}
    if (stopped || epoch !== token) return
    latest = result
    await report(result)
  }
  async function drain() {
    try {
      while (!stopped) {
        const token = epoch
        // Resize has already invalidated input and geometry. A query
        // queued behind a full terminal cannot receive a reply yet.
        if (!startup && view.waitForFrame) {
          await view.waitForFrame()
          if (stopped || epoch !== token) continue
        }
        let deadline
        try {
          await Promise.race([check(token), new Promise((_, reject) => {
            deadline = setTimeout(() => {
              stop()
              reject(Error('Terminal measurement timed out.'))
            }, 5000)
          })])
        } finally { clearTimeout(deadline) }
        if (token === epoch) return latest
      }
    } finally { checking = undefined }
  }
  function refresh(reason = 'attach') {
    if (stopped) return Promise.resolve()
    latest = undefined
    recreate ||= ['reconnect', 'continue', 'retry'].includes(reason)
    invalidate(++epoch, reason, size())
    return checking ??= Promise.resolve().then(drain)
  }
  async function remeasure(reason) {
    // Reading the current size can fail before refresh returns a promise.
    try { await refresh(reason) }
    catch (error) { failure(error) }
  }
  function resize() { return remeasure('resize') }
  function resume() { return remeasure('continue') }
  events.on('SIGWINCH', resize)
  events.on('SIGCONT', resume)
  function stop() {
    stopped = true
    pending = latest = undefined
    events.off('SIGWINCH', resize)
    events.off('SIGCONT', resume)
  }
  return {refresh, observe, stop, probes, get current() { return latest }}
}
