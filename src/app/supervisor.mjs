import {spawn, spawnSync} from 'node:child_process'
import {userInfo} from 'node:os'
import {pathToFileURL} from 'node:url'
import {join} from 'node:path'
import {checksum} from '../contracts/records.mjs'
import {openSync, writeSync, closeSync, constants, fstatSync, lstatSync, statSync, readFileSync} from 'node:fs'
import {isatty} from 'node:tty'
import {directAppleTerminal} from '../terminal/probes.mjs'
import {claimKeyboard} from './controller.mjs'

export const gamepadImage = '5ddc089c0a3adf0fbdacd134b2164d822084575b2663f8300b1904db048761d9'

const rexApp = '/Applications/Rex.app/Contents/MacOS/Rex'
const rexServer = '/Applications/Rex.app/Contents/Helpers/Rex Server.rex/Contents/MacOS/rex'
const rexRequirement = 'anchor apple generic and certificate leaf[subject.OU] = "AG92C3PT77" and identifier "com.superlogical.rex.server"'

function rexClient(run, server, block, image, options) {
  if (!/^block:[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(block)) return false
  const {uid, homedir} = userInfo()
  const config = {...options, timeout:700, maxBuffer:256*1024, env:{HOME:homedir, LC_ALL:'C'}}
  if (run('/usr/bin/codesign', ['--verify','--strict','-R='+rexRequirement,rexServer], config).status !== 0)
    return false
  function query(...args) {
    const result = run(rexServer, ['--autostart=false','--timeout','400ms',...args], config)
    if (result.status !== 0) return
    try { return JSON.parse(result.stdout) } catch { return }
  }
  const who = query('whoami','--json')
  const socket = pathToFileURL(join(homedir,'Library/Application Support/rex/server.sock')).pathname
  if (who?.pid !== Number(server) || who.endpoint !== 'unix://' + socket ||
      who.tailscale?.state !== 'disabled' || who.tailscale.allow_tailnet_members !== false) return false
  if (query('block','call','-b',block,'process')?.foreground?.pid !== process.pid) return false
  const {active_window_id, windows, clients} = query('session','inspect',block,'--json') ?? {}
  if (typeof active_window_id !== 'string' || !active_window_id ||
      !Array.isArray(windows) || !Array.isArray(clients)) return false
  const active = windows.filter(w => w?.window_id === active_window_id)
  if (active.length !== 1 || active[0].focused_block_id !== block) return false
  // The inspecting CLI is itself a client. Every peer must be local.
  let pid
  for (const client of clients) {
    const {principal, info, connection_state} = client ?? {}
    if (principal?.kind !== 'peer' || principal.transport !== 'unix' ||
        principal.uid !== uid || !Number.isSafeInteger(principal.pid) || principal.pid <= 1 ||
        info?.platform !== 'macos') return false
    // Rex retains the previous local app after a restart.
    if (connection_state === 'lost' && info.kind === 'app') continue
    if (connection_state !== 'connected') return false
    if (info.kind === 'cli') continue
    if (info.kind !== 'app' || pid) return false
    pid = principal.pid
  }
  if (!pid || image(pid) !== rexApp) return false
  function front() {
    const tool = '/usr/bin/lsappinfo'
    const app = run(tool, ['front'], options)
    const asn = app.stdout?.trim()
    if (app.status !== 0 || !/^ASN:0x[\da-f]+-0x[\da-f]+:$/i.test(asn)) return false
    const info = run(tool, ['info','-only','pid',asn], options)
    return info.status === 0 && /^\s*pid\s*=\s*(\d+)(?=\s|$)/m.exec(info.stdout)?.[1] === String(pid)
  }
  return {pid, front}
}

// ps provides the controlling TTY and parent, but comm can be a login
// shell name or a forged argv[0]. Query the running image by PID instead.
export function localTerminal(run = spawnSync, terminal = name => statSync('/dev/' + name).rdev, block) {
  const options = {encoding:'utf8', timeout:250, killSignal:'SIGKILL', maxBuffer:4096, env:{LC_ALL:'C'}}
  function inspect(pid) {
    const {status, stdout} = run('/bin/ps', ['-p', String(pid), '-o', 'ppid=,state=,tty='], options)
    return status === 0 ? stdout.trim().split(/\s+/) : []
  }
  // Display mode reports the executable on stderr, including for root-owned login.
  function image(pid) {
    const {status, stderr} = run('/usr/bin/codesign', ['-d', String(pid)], options)
    if (status === 0) return /^Executable=([^\n]+)\n$/.exec(stderr)?.[1]
  }
  let [pid, state, tty] = inspect(process.pid)
  if (!state?.includes('+') || !/^ttys\d+$/.test(tty) || terminal(tty) !== fstatSync(0).rdev) return false
  for (let depth = 0; depth < 5 && pid > 1; depth++) {
    const [parent, , name] = inspect(pid)
    if (!name) return false
    const path = image(pid)
    if (path === rexServer) return rexClient(run, pid, block, image, options)
    if (['/System/Applications/Utilities/Terminal.app/Contents/MacOS/Terminal',
      '/Applications/Ghostty.app/Contents/MacOS/ghostty', rexApp,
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
  'leftShoulder','rightShoulder','menu','options','leftStick','rightTrigger'])

// XINPUT_GAMEPAD follows the generation DWORD. Keep analog hysteresis
// separate from the D-pad so a digital press cannot latch a drifting stick.
const xbox = ['up','down','left','right','menu','options','leftStick',null,
  'leftShoulder','rightShoulder',null,null,'south','east','west','north']
function xboxHeld(bytes, analog) {
  const bits = bytes.readUInt16LE(4), x = bytes.readInt16LE(8), y = bytes.readInt16LE(10)
  const held = new Set(xbox.filter((name,i) => name && (bits & (1 << i))))
  function axis(name, value) {
    if (analog.has(name) ? value > 0.35 : value >= 0.55) {
      analog.add(name)
      held.add(name)
    } else analog.delete(name)
  }
  axis('up',y/32767)
  axis('down',-y/32768)
  axis('left',-x/32768)
  axis('right',x/32767)
  axis('rightTrigger',bytes[7]/255)
  return held
}

function windowsPad(snapshot, {input, output, verifiedGamepad, paneFocus, guidance}) {
  const hint = 'Use the keyboard. For Xbox, switch away and back to this pane.'
  const local = 0x0f, withPad = local | 0x10
  const bytes = Buffer.alloc(16), analog = new Set()
  let api, timer, closed = false, focused = false, connected = false
  let generation = 0, sequence = 0, device = 0, published = false, previous
  function invalidate() {
    previous = undefined
    ++generation
  }
  function disconnect() {
    invalidate()
    connected = false
    analog.clear()
    if (published) {
      published = false
      snapshot({device,sequence:++sequence,held:null})
    }
  }
  function close() {
    if (closed) return
    closed = true
    clearTimeout(timer)
    disconnect()
    try { api?.tames_gamepad_close() } catch { /* A lost helper cannot block keyboard play. */ }
  }
  function poll() {
    if (!focused || closed) return
    let proof
    bytes.fill(0)
    try {
      api ??= verifiedGamepad()
      proof = api.tames_gamepad_sample(generation,bytes)
    } catch {
      close()
      guidance?.('Xbox unavailable. Use the keyboard.')
      return
    }
    // Console I/O, approved ancestry, physical session and foreground
    // are all mandatory. Losing proof also retires the pane focus grant.
    if (proof !== local && proof !== withPad) {
      focused = false
      disconnect()
      guidance?.(hint)
      return
    }
    if (bytes.readUInt32LE() === generation) {
      guidance?.()
      if (proof === local) {
        if (connected) disconnect()
      } else if (!connected) {
        // Carry analog holds through their release threshold. This prior
        // generation sample can never arm the device or route a press.
        xboxHeld(bytes,analog)
        connected = true
        ++device
        invalidate()
      } else {
        const held = xboxHeld(bytes,analog)
        const changed = previous && (held.size !== previous.size || [...held].some(key => !previous.has(key)))
        if (changed || (!previous && !held.size)) {
          previous = held
          published = true
          snapshot({device,sequence:++sequence,held:[...held]})
        }
      }
    }
    if (focused && !closed) timer = setTimeout(poll,connected ? 8 : 500)
  }
  function focus(value) {
    if (closed || focused === value) return
    clearTimeout(timer)
    focused = value === true
    invalidate()
    if (focused) poll()
  }
  if (!input.isTTY || !output.isTTY || !verifiedGamepad) {
    guidance?.('Xbox needs a local Windows Terminal. Use the keyboard.')
    return
  }
  if (paneFocus === true) focus(true)
  else if (paneFocus === undefined) guidance?.(hint)
  return Object.assign(close,{focus,invalidate})
}

export function openGamepad(snapshot, {platform = process.platform, env = process.env,
  input = process.stdin, output = process.stdout, local = () => localTerminal(spawnSync, undefined, env.REX_BLOCK),
  launch = spawnGamepad, initialFocus, verifiedGamepad, paneFocus, guidance} = {}) {
  if (platform === 'win32') return windowsPad(snapshot,{input,output,verifiedGamepad,paneFocus,guidance})
  if (platform !== 'darwin' || !input.isTTY || !output.isTTY ||
      ['SSH_TTY','SSH_CONNECTION','SSH_CLIENT','TMUX','STY','MOSH_CONNECTION'].some(key => key in env)) return
  let child, client, focused
  try {
    if (fstatSync(input.fd).rdev !== fstatSync(output.fd).rdev) return
    const result = local()
    if (result !== true) {
      if (!Number.isSafeInteger(result?.pid) || result.pid <= 1) return
      client = result.pid
      focused = initialFocus && result.front()
    }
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
  if (focused) initialFocus()
  pipe.once('error', close).once('end', close).once('close', close)
  pipe.setEncoding('utf8').on('data', chunk => {
    // The server can outlive the Mac app. Check on input, never on a timer.
    if (client) {
      try { process.kill(client, 0) } catch { return close() }
    }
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
function reset() {
  const images = directAppleTerminal() ? '' : '\x1b_Ga=d,d=A,q=2\x1b\\'
  return Buffer.from('\x1b[?2026l' + images + '\x1b[>4;0m\x1b[?2004l\x1b[?1004l' +
    '\x1b[?2031l\x1b[?2027l\x1b[0m\x1b[?1049l\x1b[?25h')
}

export function supervise({view, runner, probes, input = process.stdin, events = process,
  onBytes, onRunnerFailure, emergency = rescue, graceMs = 2500}) {
  const completion = Promise.withResolvers()
  let closing, forced, released = false, guard, detach, failedChild, hungUp = false
  const now = () => Number(process.hrtime.bigint()) / 1e6
  let deadline
  const remaining = () => Math.max(0,Math.ceil(deadline-now()))
  function force(reason) {
    if (reason === 'SIGHUP' || reason === 'hangup') hungUp = true
    if (released) return completion.promise
    forced ??= reason
    // Grace starts at the first loss, even if a normal close is underway.
    const result = close()
    if (!guard) guard = setTimeout(() => runner?.disconnect(), Math.min(graceMs,Math.max(0,remaining()-2000)))
    return result
  }
  function signal(name) { force(name) }
  function lost() { force('hangup') }
  function incoming(bytes) {
    if (closing) return
    try { onBytes(bytes) }
    catch { force('input') }
  }
  function watch(child, kind) {
    child?.closed.then(exit => {
      if (child !== (kind === 'view' ? view : runner) || closing || released) return
      if (kind === 'runner' && onRunnerFailure) {
        runner = undefined
        onRunnerFailure(child,exit)
        return
      }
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
    const expired = Promise.withResolvers()
    const limit = setTimeout(expired.resolve,remaining())
    const delay = Math.min(graceMs,Math.max(remaining()/2,remaining()-1600))
    const disconnect = setTimeout(() => view.disconnect(),delay)
    try {
      if (failedChild !== 'view') {
        const exit = await Promise.race([view.close(),expired.promise])
        if (exit?.code === 0) { clearTimeout(limit); return true }
      }
    } catch {
      void view.disconnect()
    } finally { clearTimeout(disconnect) }
    const exit = await Promise.race([view.closed,expired.promise])
    clearTimeout(limit)
    if (!exit) return false
    // Initializing Node's stdout can stall after a Darwin PTY hangup.
    // Do not attempt any rescue output when there is no pane to repaint.
    if (hungUp) return false
    try { return emergency(Buffer.concat([pop, reset()])) !== false }
    catch { return false }
  }
  // Even a lost runner channel must leave time for the view and keyboard.
  async function waitForRunner(result) {
    deadline = Math.min(deadline,runner.deadline ?? Infinity)
    const timeout = Promise.withResolvers()
    const limit = setTimeout(() => timeout.resolve({quarantined:true}),Math.max(0,remaining()-100))
    try { return await Promise.race([result,timeout.promise]) }
    finally { clearTimeout(limit) }
  }
  async function shutdown(options) {
    let saved = false, clean = !failedChild, uncertain = false
    if (runner && failedChild !== 'runner') {
      try {
        const exit = await waitForRunner(runner.close(options))
        uncertain = exit.quarantined
        if (uncertain) void runner.disconnect()
        saved = exit.code === 0 && !!runner.receipt
        clean &&= exit.code === 0
      } catch (error) {
        // Keep the live frame and lock for recovery after a user detach.
        if (!forced && error.type === 'failure' && error.action === 'close') {
          closing = undefined
          return {closed: false, saved: false, reason: error.code === 'EUNSUPPORTED' ? 'unsupported' : 'storage'}
        }
        clean = false
        uncertain = (await waitForRunner(runner.disconnect()))?.quarantined
      }
    }
    const screen = await closeView()
    clearTimeout(guard)
    try { detach() } catch { clean = false }
    unlisten()
    released = true
    const result = {closed: true, saved, clean: clean && screen, reason: forced ?? 'detach'}
    const warning = saved && !hungUp && shortcutWarning(runner.receipt)
    if (warning) result.warning = warning
    else if (!hungUp && uncertain) result.warning = 'Game exit unconfirmed. Check the running game before reopening.'
    else if (!hungUp && !clean && runner && !saved)
      result.warning = 'Game stopped. Reopen it to resume from the last confirmed save.'
    completion.resolve(result)
    return result
  }
  function close(options) {
    // Publish the in-flight guard before either child can report exit.
    if (!closing) deadline = Math.min(now()+10000,runner?.deadline ?? Infinity)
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
