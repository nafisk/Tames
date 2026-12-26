import {fork} from 'node:child_process'

// fd 1 belongs to OpenTUI. Only commands, replies and acknowledgments
// cross this IPC channel. No terminal bytes flow back through the parent.
export async function openView({fd = 1, width = 80, height = 24} = {}) {
  const child = fork(new URL('../ui/view.mjs', import.meta.url), [], {
    stdio: ['ignore', fd, 'ignore', 'ipc'], execArgv: ['--experimental-ffi'],
    serialization: 'advanced'
  })
  const pending = new Map(), exit = Promise.withResolvers()
  let sequence = 0, closing = false, timer, closeResult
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
    if (message.ok) op.resolve(message.value)
    else op.reject(Error('Terminal output failed.'))
  })
  async function request(type, data) {
    if (closing || !child.connected) throw Error('View is closed.')
    if (pending.size >= 32) throw Error('View is busy.')
    const op = Promise.withResolvers(), id = ++sequence
    pending.set(id, op)
    try {
      child.send({sequence: id, type, data}, error => { if (error) stop() })
    } catch { stop() }
    return op.promise
  }
  function close() {
    if (closeResult) return closeResult
    if (closing) return exit.promise
    closeResult = request('close').then(stop, stop)
    closing = true
    return closeResult
  }
  const deadline = setTimeout(stop, 5000).unref()
  try {
    const ready = await request('start', {width, height})
    return Object.freeze({ready, pid: child.pid, request, close, closed: exit.promise, disconnect: stop})
  } catch (error) {
    await stop()
    throw error
  } finally { clearTimeout(deadline) }
}
