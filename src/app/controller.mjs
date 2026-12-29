import {fork} from 'node:child_process'
import {randomUUID} from 'node:crypto'
import {checkBoundary, checkGame, checkRunnerFields} from '../contracts/records.mjs'
import {spawnWithBridge} from '../systems/adapter.mjs'
import {registry, v2Registry} from '../systems/registry.mjs'

const monotonic = () => Number(process.hrtime.bigint()) / 1e6

export function matchesReply(request, reply) {
  return request.session === reply?.session && request.branch === reply.branch &&
    request.sequence === reply.sequence && request.action === reply.action &&
    ['ready', 'result', 'failure'].includes(reply.type)
}

// No emulator imports, even transitively. Opening the picker doesn't spawn
// anything. Each play or recovery session gets one private IPC endpoint.
export function runnerFactory(systems, spawn, {allowSlot = false} = {}) {
  return options => connect(systems, spawn, options, allowSlot)
}

export const openPlayerRunner = runnerFactory(v2Registry, (args, options) =>
  fork(new URL('../runtime/runner-entry.mjs', import.meta.url), args, options), {allowSlot:true})
export const openRunner = openPlayerRunner

async function connect(systems, spawn, {purpose = 'play', scripted = false, onSaveFailure, presentPosition, ...options}, allowSlot) {
  if (!['play', 'recovery'].includes(purpose)) throw RangeError('Invalid runner purpose.')
  checkRunnerFields(options,allowSlot)
  // Only a standalone diagnostic or the legacy runner can omit a profile.
  if (systems === v2Registry && (options.route || options.identity) && options.system === undefined)
    throw Object.assign(Error('Missing game system.'), {code:'EIDENTITY'})
  const {system = 'gba', rom} = options
  const {identity, game} = systems.prepareBoundary({system, rom})
  if (options.identity !== undefined) checkBoundary(options.identity, identity)
  function checked(reply) {
    checkBoundary(reply.identity, identity)
    checkGame(reply.game, game)
    if (reply.type !== 'ready' || !!reply.reserved !== (reply.action === 'open' && !!options.standby))
      throw Error('Unexpected runner readiness.')
    if (!reply.reserved) {
      if (reply.info?.system !== system || !reply.info.build) throw Error('Missing adapter identity.')
      systems.verifyBoundary(reply.identity, {build:reply.info.build})
    }
    return reply
  }
  const session = randomUUID(), branch = randomUUID()
  const origin = scripted ? 0 : monotonic()
  const now = () => monotonic() - origin
  const launch = stage => spawn(['runner', session, branch], {
    env:{...process.env,TAMES_CORE_STAMP:stage?.stamp},
    execArgv: ['--experimental-ffi'], stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    serialization: 'advanced'
  })
  // Re-resolve fixture registrations too. Never take a factory or filename from a caller.
  const local = registry.has(system) && registry.acceptsBuild(system,identity.buildId) ? registry : v2Registry
  const child = systems.resolve(system).bridge === null ? launch()
    : spawnWithBridge(local.verifyBoundary(identity).descriptor,launch)
  const pending = new Map()
  let sequence = 0, last = 0, closing = false, shutdown
  // An IPC-only fork may exit without emitting close after both ends
  // disconnect together. The exit event proves the game lock was released.
  const exited = Promise.withResolvers()
  const closed = exited.promise
  function ended(code, signal) {
    closing = true
    clearTimeout(shutdown)
    for (const op of pending.values()) op.reject(Error('Game process ended before replying.'))
    pending.clear()
    exited.resolve({code, signal})
  }
  child.once('exit', ended)

  function stop() {
    closing = true
    if (child.connected) child.disconnect()
    if (!shutdown && child.exitCode === null && !child.signalCode)
      shutdown = setTimeout(() => child.kill('SIGKILL'), 2000).unref()
    return closed
  }
  child.on('error', () => child.pid ? stop() : ended(null, null))
  async function paintSlot(request, picture) {
    let proof
    try {
      if (!closing && picture?.session === session) proof = await presentPosition?.(picture)
    } catch {
      // No receipt cancels publication. The worker reopens the frozen source.
    }
    if (!child.connected || !pending.has(request.sequence)) return
    try {
      child.send({...request, type:'slot-receipt', proof:closing ? undefined : proof},
        error => { if (error) stop() })
    } catch { stop() }
  }
  child.on('message', reply => {
    if (reply?.type === 'save-failure' && reply.session === session && reply.branch === branch) {
      onSaveFailure?.(reply)
      return
    }
    const op = pending.get(reply?.sequence)
    if (reply?.type === 'slot-picture') {
      if (allowSlot && op?.request.action === 'slots' && !op.painting &&
          reply.session === session && reply.branch === branch) {
        op.painting = true
        void paintSlot(op.request, reply.picture)
      }
      return
    }
    if (!op || !matchesReply(op.request, reply)) return
    pending.delete(reply.sequence)
    if (reply.type === 'failure') op.reject(Object.assign(Error(reply.message), reply))
    else if (['open', 'activate', 'rollback'].includes(op.request.action)) {
      try { op.resolve(checked(reply)) }
      catch (error) { op.reject(error); stop() }
    } else op.resolve(reply)
  })

  async function request(action, data = {}, at = scripted ? last : now()) {
    if (closing || !child.connected) throw Error('Game process closed.')
    if (!Number.isFinite(at) || at < last) throw RangeError('Non-monotonic command.')
    if (pending.size >= 1024) {
      stop()
      throw Error('Game process did not keep up with input.')
    }
    last = at
    const seq = ++sequence
    const request = {session, branch, sequence: seq, action, at}
    const op = Promise.withResolvers()
    pending.set(seq, {...op, request})
    const failed = error => {
      if (!error) return
      pending.delete(seq)
      op.reject(error)
      stop()
    }
    try { child.send({...request, data}, failed) }
    catch (error) { failed(error) }
    return op.promise
  }

  let closingResult, receipt, measurements
  function close({leaveWithoutSaving = false, destination = 'detach'} = {}) {
    if (closingResult) return closingResult
    if (closing) return closed
    const ack = request('close', {leaveWithoutSaving:leaveWithoutSaving === true, destination})
    closing = true
    // A clean close waits for durable publication. Only an abandoned
    // parent channel has a forced shutdown deadline.
    closingResult = ack.then(reply => {
      measurements = reply.measurements
      const saved = reply.receipt, state = reply.saves
      if (saved?.outcome === 'committed' && saved.session === session &&
          state?.session === session && state.closed && !state.failed && !state.uncertain &&
          saved.branch === state.branch && saved.sequence === state.sequence &&
          saved.revision === state.revision) receipt = saved
      return closed
    }, error => {
      closingResult = undefined
      closing = !child.connected
      throw error
    })
    return closingResult
  }
  const deadline = setTimeout(stop, 10000).unref()
  try {
    let ready = await request('open', {...options, system, identity, purpose, scripted, origin})
    async function activate() {
      if (!ready.reserved) throw Error('No reserved game.')
      const timer = setTimeout(stop,10000).unref()
      try { ready = await request('activate') }
      finally { clearTimeout(timer) }
    }
    return Object.freeze({get ready() { return ready }, activate, request, close, closed, disconnect: stop,
      now, pid: child.pid,
      get receipt() { return receipt }, get measurements() { return measurements }})
  } catch (error) {
    await stop()
    throw error
  } finally { clearTimeout(deadline) }
}

export {openView} from './view-channel.mjs'

const readers = new WeakSet()
export function claimKeyboard(input, onBytes) {
  if (!input.isTTY || !input.setRawMode || input.listenerCount('data') || readers.has(input))
    throw Error('Terminal input is unavailable or already in use.')
  const raw = !!input.isRaw, flowing = input.readableFlowing === true
  function release() {
    if (!readers.delete(input)) return
    input.off('data', onBytes)
    if (!flowing) input.pause()
    input.setRawMode(raw)
  }
  readers.add(input)
  try {
    input.setRawMode(true)
    input.on('data', onBytes)
    input.resume()
    return release
  } catch (error) {
    release()
    throw error
  }
}

// Route synchronously in receipt order. A view update never stands between
// the keyboard and the runner's ordered input queue.
export function routeInput(focus, event, at, {runner, ui}) {
  const command = focus.route(event, at)
  if (!command) return
  if (runner && (command.type === 'key' || command.type === 'event'))
    return runner.request(command.type, command.data, at)
  return ui(command)
}

export async function openVerified(request, options = {}) {
  const {launchSession} = await import('./launch.mjs')
  return launchSession(options.openRunner ?? openRunner, request, options)
}
