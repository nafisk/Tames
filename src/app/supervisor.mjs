import {spawn, spawnSync} from 'node:child_process'
import {join} from 'node:path'
import {checksum} from '../contracts/records.mjs'
import {openSync, writeSync, closeSync, constants, fstatSync, lstatSync, statSync, readFileSync} from 'node:fs'
import {isatty} from 'node:tty'
import {claimKeyboard} from './controller.mjs'

export const gamepadImage = '0b9b2e115322874593c96c3c5dc19876857e1df9f475a3d5c307a033dd56dd8a'

// ps provides the controlling TTY and parent, but comm can be a login
// shell name or a forged argv[0]. Query the running image by PID instead.
export function localTerminal(run = spawnSync, terminal = name => statSync('/dev/' + name).rdev) {
  const options = {encoding:'utf8', timeout:250, maxBuffer:4096, env:{LC_ALL:'C'}}
  function inspect(pid) {
    const {status, stdout} = run('/bin/ps', ['-p', String(pid), '-o', 'ppid=,state=,tty='], options)
    return status === 0 ? stdout.trim().split(/\s+/) : []
  }
  let [pid, state, tty] = inspect(process.pid)
  if (!state?.includes('+') || !/^ttys\d+$/.test(tty) || terminal(tty) !== fstatSync(0).rdev) return false
  for (let depth = 0; depth < 5 && pid > 1; depth++) {
    const [parent, , name] = inspect(pid)
    if (!name) return false
    // Display mode reports the executable on stderr, including for root-owned login.
    const {status, stderr} = run('/usr/bin/codesign', ['-d', pid], options)
    if (status !== 0) return false
    const path = /^Executable=([^\n]+)\n$/.exec(stderr)?.[1]
    if (['/System/Applications/Utilities/Terminal.app/Contents/MacOS/Terminal',
      '/Applications/Ghostty.app/Contents/MacOS/ghostty', '/Applications/Rex.app/Contents/MacOS/Rex',
      '/Applications/iTerm.app/Contents/MacOS/iTerm2'].includes(path)) return true
    if (name !== tty || !['/bin/zsh','/bin/bash','/bin/sh','/usr/bin/login'].includes(path)) return false
    pid = parent
  }
  return false
}

function spawnGamepad() {
  const dir = join(import.meta.dirname, '../../.native')
  const path = join(dir, 'gamepad')
  const parent = lstatSync(dir), file = lstatSync(path)
  if (!parent.isDirectory() || parent.uid !== process.getuid() || (parent.mode & 0o077) ||
      !file.isFile() || file.uid !== parent.uid || file.nlink !== 1 || (file.mode & 0o022) ||
      !(file.mode & 0o100) || checksum(readFileSync(path)) !== gamepadImage) return
  return spawn(path, [], {cwd:dir, env:{}, stdio:['ignore','ignore','ignore','pipe']})
}

const buttons = new Set(['up','down','left','right','south','east','west','north',
  'leftShoulder','rightShoulder','menu','options','leftStick'])

export function openGamepad(snapshot, {platform = process.platform, env = process.env,
  input = process.stdin, output = process.stdout, local = localTerminal, launch = spawnGamepad} = {}) {
  if (platform !== 'darwin' || !input.isTTY || !output.isTTY ||
      ['SSH_TTY','SSH_CONNECTION','SSH_CLIENT','TMUX','STY','MOSH_CONNECTION'].some(key => key in env)) return
  let child
  try {
    if (fstatSync(input.fd).rdev !== fstatSync(output.fd).rdev || local() !== true) return
    child = launch()
  } catch { return }
  if (!child) return
  const pipe = child.stdio[3]
  let pending = '', ready = false, closed = false, device = 0, sequence = 0, connected = false
  function close() {
    if (closed) return
    closed = true
    pipe?.destroy()
    if (connected) snapshot({device, sequence:sequence + 1, held:null})
  }
  child.once('error', close).once('close', close)
  if (!pipe) return close()
  pipe.once('error', close).once('end', close).once('close', close)
  pipe.setEncoding('utf8').on('data', chunk => {
    const lines = (pending + chunk).split('\n')
    pending = lines.pop()
    if (pending.length > 256) return close()
    for (const line of lines) {
      if (closed) return
      if (!ready) {
        if (line !== 'ready') return close()
        ready = true
        pipe.write(Buffer.of(1))
        continue
      }
      const match = /^(\d+) (\d+) ([a-zA-Z,]*)$/.exec(line)
      if (!match || line.length > 256) return close()
      const id = Number(match[1]), next = Number(match[2]), value = match[3]
      if (!Number.isSafeInteger(id) || !Number.isSafeInteger(next)) return close()
      if (next <= sequence || id < device || (id === device && !connected)) continue
      const held = value === 'disconnected' ? null : value ? value.split(',') : []
      if (id !== (connected ? device : device + 1) || (!connected && !held) ||
          held?.some(button => !buttons.has(button))) return close()
      device = id
      sequence = next
      connected = !!held
      snapshot({device, sequence, held})
    }
  })
  return close
}

const signals = ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGQUIT']
export function shortcutWarning(receipt) {
  if (receipt?.outcome !== 'committed') return
  if (receipt.shortcut?.status === 'unconfirmed')
    return 'Game saved. Shortcut update unconfirmed. Reopen from the library, by path or ID.'
  if (receipt.shortcut?.status === 'library-failed')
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
