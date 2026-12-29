import {fork} from 'node:child_process'

// fd 1 belongs to OpenTUI. Only commands, replies and acknowledgments
// cross this IPC channel. No terminal bytes flow back through the parent.
export async function openView({fd = 1, width = 80, height = 24, measure = false, deferred = false, currentPane} = {}) {
  const child = fork(new URL('../terminal/view/view.mjs', import.meta.url), [], {
    stdio: ['ignore', fd, 'ignore', 'ipc'], execArgv: ['--experimental-ffi'],
    serialization: 'advanced',
    ...(process.platform === 'win32' && {env:{}, cwd:import.meta.dirname,
      execArgv:['--experimental-ffi','--no-global-search-paths']})
  })
  const pending = new Map(), exit = Promise.withResolvers()
  let sequence = 0, closing = false, timer, closeResult, measurements, pictures = 0, peak = 0
  function ended(code, signal) {
    closing = true
    clearTimeout(timer)
    for (const op of pending.values()) op.reject(Error('View stopped before replying.'))
    pending.clear()
    exit.resolve({code, signal})
  }
  function stop() {
    closing = true
    if (child.connected) child.disconnect()
    if (!timer && child.exitCode === null && !child.signalCode)
      timer = setTimeout(() => child.kill('SIGKILL'), 1500).unref()
    return exit.promise
  }
  child.once('exit', ended)
  child.on('error', () => child.pid ? stop() : ended(null, null))
  child.on('message', message => {
    const op = pending.get(message?.sequence)
    if (!op) return
    pending.delete(message.sequence)
    if (op.picture) --pictures
    if (message.action !== op.action) op.reject(Error('Unexpected view reply.'))
    else if (message.ok === true) op.resolve(op.metrics && message.value ? {...message.value, peakPending: peak} : message.value)
    else op.reject(Error('Terminal output failed.'))
  })
  async function request(type, data) {
    if (closing || !child.connected) throw Error('View is closed.')
    if (pending.size >= 32) throw Error('View is busy.')
    const op = Promise.withResolvers(), id = ++sequence
    op.action = type
    op.ordinary = type === 'cells' || type === 'frame' && data?.kind === 'ordinary'
    op.metrics = type === 'metrics'
    if (measure && (type === 'text' || type === 'frame' || type === 'screen')) {
      op.picture = true
      peak = Math.max(peak, ++pictures - 1)
    }
    pending.set(id, op)
    try {
      child.send({sequence: id, type, data}, error => { if (error) stop() })
    } catch { stop() }
    return op.promise
  }
  function close() {
    if (closeResult) return closeResult
    if (closing) return exit.promise
    closeResult = request('close').then(result => {
      if (result) measurements = {...result, peakPending: peak}
      return stop()
    }, stop)
    closing = true
    return closeResult
  }
  const deadline = setTimeout(stop, 5000).unref()
  try {
    const ready = deferred ? null : await request('start', {width, height, measure})
    return Object.freeze({ready, pid: child.pid, request, close, closed: exit.promise, disconnect: stop,
      // An unmeasured standalone view has no revision owner. A measured
      // view in transition must reject even a same-size delayed paint.
      get paneRevision() { return currentPane ? currentPane()?.epoch ?? null : undefined },
      get paneState() { return currentPane?.()?.state },
      waitForFrame() {
        return Promise.all([...pending.values()].filter(op => op.ordinary).map(op => op.promise))
      },
      get measurements() { return measurements }})
  } catch (error) {
    await stop()
    throw error
  } finally { clearTimeout(deadline) }
}
