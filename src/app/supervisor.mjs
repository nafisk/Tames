import {openSync, writeSync, closeSync, constants} from 'node:fs'
import {isatty} from 'node:tty'
import {claimKeyboard} from './controller.mjs'

const signals = ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGQUIT']
export function shortcutWarning(receipt) {
  if (receipt?.outcome === 'committed' && receipt.shortcut?.status === 'library-failed')
    return 'Game saved. Shortcut update failed. Open by path or ID, or repair the library.'
}
// Used only after a failed view has exited. A stopped foreground TTY may
// never accept a write, so the fallback must not delay releasing raw mode.
function rescue(bytes) {
  if (!isatty(1)) return false
  const fd = openSync('/dev/tty', constants.O_WRONLY | constants.O_NONBLOCK | constants.O_NOCTTY)
  try { return writeSync(fd, bytes) === bytes.length }
  finally { closeSync(fd) }
}
const reset = Buffer.from('\x1b[?2026l\x1b_Ga=d,d=A,q=2\x1b\\\x1b[>4;0m\x1b[?2004l\x1b[?1004l' +
  '\x1b[?2031l\x1b[?2027l\x1b[0m\x1b[?1049l\x1b[?25h')

export function supervise({view, runner, probes, input = process.stdin, events = process,
  onBytes, emergency = rescue, graceMs = 2500}) {
  const completion = Promise.withResolvers()
  let closing, forced, released = false, deadline, detach, failedChild, hungUp = false
  function force(reason) {
    if (reason === 'SIGHUP' || reason === 'hangup') hungUp = true
    if (released) return completion.promise
    forced ??= reason
    // Grace starts at the first loss, even if a normal close is underway.
    if (!deadline) deadline = setTimeout(() => runner?.disconnect(), graceMs)
    return close()
  }
  function signal(name) { force(name) }
  function lost() { force('hangup') }
  function incoming(bytes) {
    if (closing) return
    try { onBytes(bytes) }
    catch { force('input') }
  }
  function watch(child, kind) {
    child?.closed.then(() => {
      if (child !== (kind === 'view' ? view : runner) || closing || released) return
      failedChild = kind
      force(kind)
    })
  }
  function listen() {
    for (const name of signals) events.on(name, signal)
    input.on('end', lost).on('close', lost).on('error', lost)
    watch(view, 'view')
    watch(runner, 'runner')
  }
  function unlisten() {
    for (const name of signals) events.off(name, signal)
    input.off('end', lost).off('close', lost).off('error', lost)
  }
  async function closeView() {
    const pop = probes?.shutdown() ?? Buffer.alloc(0)
    const guard = setTimeout(() => view.disconnect(), graceMs)
    try {
      if (failedChild !== 'view') {
        // The view also tracks the push so a lost controller can pop it.
        const exit = await view.close()
        if (exit.code === 0) return true
      }
    } catch {
      await view.disconnect()
    } finally { clearTimeout(guard) }
    await view.closed
    // Initializing Node's stdout can stall after a Darwin PTY hangup.
    // Do not attempt any rescue output when there is no pane to repaint.
    if (hungUp) return false
    try { return emergency(Buffer.concat([pop, reset])) !== false }
    catch { return false }
  }
  async function shutdown(options) {
    let saved = false, clean = !failedChild
    if (runner && failedChild !== 'runner') {
      try {
        const exit = await runner.close(options)
        saved = exit.code === 0 && !!runner.receipt
        clean &&= exit.code === 0
      } catch (error) {
        // Keep the live frame and lock for recovery after a user detach.
        if (!forced && error.type === 'failure' && error.action === 'close') {
          closing = undefined
          return {closed: false, saved: false, reason: error.code === 'EUNSUPPORTED' ? 'unsupported' : 'storage'}
        }
        clean = false
        await runner.disconnect()
      }
    }
    const screen = await closeView()
    clearTimeout(deadline)
    try { detach() } catch { clean = false }
    unlisten()
    released = true
    const result = {closed: true, saved, clean: clean && screen, reason: forced ?? 'detach'}
    const warning = saved && !hungUp && shortcutWarning(runner.receipt)
    if (warning) result.warning = warning
    completion.resolve(result)
    return result
  }
  function close(options) {
    // Publish the in-flight guard before either child can report exit.
    return closing ??= Promise.resolve().then(() => shutdown(options))
  }
  listen()
  try { detach = claimKeyboard(input, incoming) }
  catch (error) {
    unlisten()
    released = true
    throw error
  }
  function setRunner(next) {
    if (closing || released) throw Error('Terminal is closing.')
    if (next === runner) return
    runner = next
    watch(next, 'runner')
  }
  return Object.freeze({close, force, setRunner, closed: completion.promise})
}
