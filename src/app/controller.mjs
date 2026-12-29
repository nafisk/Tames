import {fileURLToPath} from 'node:url'
import {checkTrialRequest, checkTrialTicket, receiveTrial, trialOwner} from '../runtime/trial.mjs'
import {fork} from 'node:child_process'
import {randomUUID} from 'node:crypto'
import {checkBoundary, checkGame, checkRunnerFields, fields} from '../contracts/records.mjs'
import {spawnWithBridge} from '../systems/adapter.mjs'
import {registry, v2Registry} from '../systems/registry.mjs'

const local = path => fileURLToPath(new URL(path,import.meta.url))

// A single request per child. The caller must not resume on receipt of a
// message alone. Both successful exit and a single complete reply are required.
export function runTrial(request, signal) {
  return startTrial(request,signal,registry)
}

export function runPlayerTrial(request,signal) {
  return startTrial(request,signal,v2Registry)
}

function startTrial(request,signal,systems) {
  signal?.throwIfAborted()
  fields(request,['ticket','rom','input'])
  if (!request.rom) throw Error('Missing trial cartridge.')
  const {descriptor} = systems.verifyBoundary(request.ticket.identity, {rom:request.rom})
  checkTrialRequest(request)
  const child = spawnWithBridge(descriptor,({stamp,path}) => {
    const files = [path]
    if (systems === v2Registry && request.ticket.kind === 'reset') files.push(local('../runtime/frame.mjs'))
    return fork(fileURLToPath(new URL('../runtime/trial.mjs',import.meta.url)), [stamp], {
      env:{}, cwd:local('../systems/'), serialization:'advanced', stdio:['ignore','ignore','ignore','ipc'],
      execArgv:['--permission','--experimental-ffi','--allow-ffi',
        '--allow-fs-read='+local('../runtime/trial.mjs'), '--allow-fs-read='+local('../contracts/'),
        '--allow-fs-read='+local('../systems/'), ...files.map(path=>'--allow-fs-read='+path)]
    })
  })
  return receiveTrial(child, request, signal)
}

// One private endpoint per owner. A nested exchange never consumes the
// enclosing command, which may need another trial before its final reply.
export function controllerTrials(child, session, runnerBranch, identity, execute) {
  const owner = trialOwner(execute)
  let active, closed = false
  function close() {
    closed = true
    return owner.close()
  }
  child.once('disconnect',close)
  child.once('exit',close)
  async function relay(sender, op, message, writerBranch) {
    const {ticket,rom,input,sequence} = message
    if (closed || sender !== child || message.session !== session || message.branch !== runnerBranch ||
        !op || sequence !== op.request.sequence || !ticket || ticket.session !== session ||
        active === ticket.operation) return
    try { checkTrialTicket(ticket) } catch { return }
    let result
    try {
      checkBoundary(ticket.identity,identity)
      if (active || op.painting || ticket.branch !== writerBranch ||
          !op.kinds?.[op.used?.size ?? 0]?.includes(ticket.kind) || op.used?.has(ticket.operation))
        throw Error('Unexpected trial.')
      op.used ??= new Set()
      op.used.add(ticket.operation)
      active = ticket.operation
      const answer = await owner.run({ticket,rom,input})
      result = answer.result
    } catch {
      // A matching failure rejects only this trial. Keep the command open.
    } finally {
      if (active === ticket.operation) active = undefined
    }
    if (closed || !child.connected) return
    try {
      child.send({type:'trial-result',session,branch:runnerBranch,sequence,ticket,result},
        error => { if (error && child.connected) child.disconnect() })
    } catch { if (child.connected) child.disconnect() }
  }
  return {relay,close,get busy() { return !!active }}
}

function slotTrials(action) {
  if (action === 'trial') return [['adopt']]
  if (action === 'reset') return [['source'],['reset'],['source']]
  if (['load','undo','restore'].includes(action)) return [['source'],[action,'upgrade']]
}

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
  const trials = controllerTrials(child,session,branch,identity,local === registry ? runTrial : runPlayerTrial)
  let writerBranch, retryAction, currentPicture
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
    void trials.close().then(() => exited.resolve({code, signal}))
  }
  child.once('exit', ended)

  function stop() {
    closing = true
    void trials.close()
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
  child.on('message', function(reply) {
    if (this !== child) return
    if (reply?.type === 'trial-request') {
      const op = pending.values().next().value
      return void trials.relay(this,op,reply,writerBranch ?? 0)
    }
    if (reply?.type === 'save-failure' && reply.session === session && reply.branch === branch) {
      onSaveFailure?.(reply)
      return
    }
    const op = pending.get(reply?.sequence)
    if (reply?.type === 'slot-picture') {
      if (allowSlot && op?.request.action === 'slots' && !op.painting && !trials.busy &&
          reply.session === session && reply.branch === branch) {
        op.painting = true
        void paintSlot(op.request, reply.picture)
      }
      return
    }
    if (!op || !matchesReply(op.request, reply)) return
    if (trials.busy && op === pending.values().next().value) return
    pending.delete(reply.sequence)
    if (reply.saves?.session === session && Number.isSafeInteger(reply.saves.branch) &&
        reply.saves.branch >= (writerBranch ?? 0)) writerBranch = reply.saves.branch
    if (op.request.action === 'slots')
      retryAction = reply.result?.status === 'uncertain' ? op.slotAction : undefined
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
    // Keep the live pane check in the parent. A superseded view cannot
    // redeem its ticket even before the replacement reaches the runner.
    if (action === 'picture' && data?.first) {
      const {current, ...picture} = data
      currentPicture = current
      data = picture
    }
    if (action === 'event' && data?.type === 'presented' && currentPicture && !currentPicture())
      throw Object.assign(Error('Stale first picture.'), {type:'failure', action, code:'EPICTURE'})
    last = at
    const seq = ++sequence
    const request = {session, branch, sequence: seq, action, at}
    const op = Promise.withResolvers()
    const slotAction = action === 'slots' && (data?.action === 'retry' ? retryAction : data?.action)
    const preparing = (action === 'open' && seq === 1 && !options.standby ||
      action === 'activate' && options.standby) && options.route && writerBranch === undefined
    const kinds = preparing ? [['migrate']] : slotAction && writerBranch !== undefined && slotTrials(slotAction)
    pending.set(seq, {...op, request, slotAction, kinds})
    const failed = error => {
      if (!error) return
      pending.delete(seq)
      op.reject(error)
      stop()
    }
    try { child.send({...request, data}, failed) }
    catch (error) { failed(error) }
    if (action === 'event' && data?.type === 'presented') {
      const check = currentPicture
      const result = await op.promise
      if (currentPicture === check) currentPicture = undefined
      return result
    }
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
