import {terminalProbes, graphicsProbe} from './probes.mjs'

// Accessing stdout installs Node's SIGWINCH size refresh. Do this before
// our listener so even the first resize sees the new dimensions.
const terminalSize = output => () => ({width: output.columns, height: output.rows})

// A shared PTY can be wider than the visible terminal. Ask for the grid and
// also check the right edge on terminals that only answer cursor reports.
// Save and restore the cursor in the same write, on the alternate screen.
const gridQuery = Buffer.from('\x1b[18t\x1b7\x1b[9999;9999H\x1b[6n\x1b8')

// The controller owns deadlines and reads replies even when play is paused.
// Only the view writes. A new signal invalidates the report immediately and
// schedules at most one follow-up check against the newest geometry.
export const measurePane = options => measurement(options, false)
export const measureCandidatePane = options => measurement(options, true)

function measurement({view, windows = process.platform === 'win32', probes = terminalProbes({windows}),
  events = windows ? process.stdout : process, size = terminalSize(windows ? events : process.stdout),
  audio = () => ({status:'untested'}), invalidate = () => {}, report = () => {}, failure = () => {},
  startup, waitMs = 310}, retain) {
  let epoch = 0, checking, pending, stopped = false, recreate = false, latest
  let starting, last, target, poll
  // ConPTY reports the visible console grid. Never move the cursor to probe its edge.
  retain ||= windows
  const sameGrid = (state, size) => state?.columns === size.width && state.rows === size.height
  const sameSize = (a, b) => a?.width === b?.width && a?.height === b?.height
  function observe(raw) {
    if (starting && !stopped && starting.length < 20 && Buffer.byteLength(raw) <= 8192) {
      const reply = view.request('reply', Buffer.from(raw))
      reply.catch(() => {})
      starting.push(reply)
      return
    }
    if (stopped || !pending || pending.replies.length >= 20 || Buffer.byteLength(raw) > 8192) return
    if (retain && pending.epoch !== epoch) return
    if (retain && !windows) {
      const grid = /^\x1b\[8;(\d{1,5});(\d{1,5})t$/.exec(raw)
      const edge = grid ?? /^\x1b\[(\d{1,5});(\d{1,5})R$/.exec(raw)
      if (edge) {
        if (grid || !pending.edge) pending.edge = {height:Number(edge[1]), width:Number(edge[2])}
        return
      }
    }
    probes.observe(raw, performance.now())
    pending.graphics.observe(raw)
    const reply = view.request('reply', Buffer.from(raw))
    reply.catch(() => {}) // Awaited together after the bounded reply window.
    pending.replies.push(reply)
  }
  async function sample(token) {
    const graphics = graphicsProbe(windows), replies = []
    const commands = [probes.begin(performance.now()), graphics.query]
    if (retain && !windows) commands.push(gridQuery)
    const bytes = Buffer.concat(commands)
    const batch = {graphics, replies, epoch}
    pending = batch
    try {
      await view.request('control', bytes)
      await new Promise(resolve => setTimeout(resolve, waitMs))
    } finally { pending = undefined }
    await Promise.all(replies)
    if (stopped) return
    const result = probes.result(Infinity)
    if (retain && token !== epoch) return
    const state = await view.request('info')
    return {...result, state, graphics: graphics.result(), edge:batch.edge}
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
    const fresh = !!startup || recreate
    if (fresh) {
      recreate = false
      await reset(dimensions)
    } else if (!retain || last?.epoch !== token - 1 || !sameGrid(last.state, dimensions)) {
      // A superseded resize may have changed the grid before it could report.
      if (!retain) await view.request('clear')
      if (stopped || epoch !== token) return
      await view.request('resize', dimensions)
    }
    if (stopped || epoch !== token) return
    let reading = await sample(token)
    if (stopped || epoch !== token) return
    const changed = !fresh && last?.state.pixels && !sameSize(last.state.pixels, reading.pixels)
    // A resize can update the renderer's pixel dimensions in place. Rebuilding
    // a matching renderer would drop the alternate screen and delay the repaint.
    if (!windows && reading.pixels !== 'untested' && (!retain || changed) && !matches(reading, dimensions)) {
      await reset(dimensions)
      if (stopped || epoch !== token) return
      reading = await sample(token)
      if (stopped || epoch !== token) return
    }
    const valid = matches(reading, dimensions)
    const protocol = valid && reading.graphics === reading.state.protocol ? reading.graphics : 'blocks'
    const reason = !valid ? 'Pane size unconfirmed' : protocol === 'blocks' ? 'Graphics unconfirmed' : ''
    const {edge, ...reportData} = reading
    // A late cursor reply from a different row count cannot size this pane.
    if (protocol === 'blocks' && edge?.height === dimensions.height &&
        edge.width >= 12 && edge.width < dimensions.width && sameGrid(reading.state, dimensions)) {
      reportData.state = await view.request('resize', edge)
      if (stopped || token !== epoch) return
    }
    const result = {...reportData, epoch: token, protocol, audio: await sound,
      reason: reason && reason + ' · Blocks · G retry'}
    if (stopped || epoch !== token) return
    last = latest = result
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
  async function focusReturn(current) {
    const state = await view.request('info')
    if (stopped || current !== latest) return
    if (!sameGrid(state, size()) || !sameSize(current.state.pixels, state.pixels))
      return refresh('resize', true)
    // Reacknowledge input after blur without replacing the geometry owner.
    await report(current)
    return current
  }
  function refresh(reason = 'attach', force = false) {
    if (stopped) return Promise.resolve()
    if (windows && reason === 'focus') events._refreshSize?.()
    if (retain && reason === 'focus') {
      if (latest) return focusReturn(latest)
      if (checking) return checking
    }
    const dimensions = size()
    if (windows) {
      if (!force && reason === 'resize' && sameSize(target, dimensions))
        return checking ?? Promise.resolve(latest)
      target = {...dimensions}
    }
    latest = undefined
    recreate ||= ['reconnect', 'continue', 'retry'].includes(reason)
    invalidate(++epoch, reason, dimensions)
    return checking ??= Promise.resolve().then(drain)
  }
  async function remeasure(reason) {
    // Reading the current size can fail before refresh returns a promise.
    try { await refresh(reason) }
    catch (error) { failure(error) }
  }
  function resize() { return remeasure('resize') }
  function resume() { return remeasure('continue') }
  const resizeEvent = windows ? 'resize' : 'SIGWINCH'
  events.on(resizeEvent, resize)
  if (!windows) events.on('SIGCONT', resume)
  // Node 26 caches getWindowSize(). Without SIGWINCH, refresh the cache
  // even while paused. _refreshSize emits resize only on a changed grid.
  else if (events._refreshSize) poll = setInterval(() => events._refreshSize(), 250).unref()
  function stop() {
    stopped = true
    pending = latest = undefined
    clearInterval(poll)
    events.off(resizeEvent, resize)
    if (!windows) events.off('SIGCONT', resume)
  }
  return {refresh, observe, stop, probes, get current() { return latest }}
}
