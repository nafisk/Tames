import {fileURLToPath} from 'node:url'
import {checkTrialRequest, checkTrialTicket, receiveTrial, trialOwner} from '../runtime/trial.mjs'
import {fork} from 'node:child_process'
import {randomUUID} from 'node:crypto'
import {checkBoundary, checkGame, checkId, checkRunnerFields, fields} from '../contracts/records.mjs'
import {bridgeEnvironment, spawnWithBridge} from '../systems/adapter.mjs'
import {bridgeRecord, profileModules, registry} from '../systems/registry.mjs'
import {windowsChild} from '../systems/windows-role.mjs'

const local = path => fileURLToPath(new URL(path,import.meta.url))

const monotonic = () => Number(process.hrtime.bigint()) / 1e6
const quarantined = new Map()
const gameId = ({system,digest}) => system + '/' + digest
function quarantine(game, child) {
  const key = gameId(game)
  const owners = quarantined.get(key) ?? new Set()
  owners.add(child)
  quarantined.set(key, owners)
  child.once('exit',() => {
    owners.delete(child)
    if (!owners.size) quarantined.delete(key)
  })
}
function checkOwner(game) {
  if (quarantined.has(gameId(game)))
    throw Object.assign(Error('Game process exit unconfirmed.'),{code:'EBUSY'})
}

// A single request per child. The caller must not resume on receipt of a
// message alone. Both successful exit and a single complete reply are required.
export function runPlayerTrial(request,signal,deadline = monotonic()+10000) {
  signal?.throwIfAborted()
  deadline = Math.min(deadline,monotonic()+10000)
  if (!(monotonic() < deadline-2000)) throw Object.assign(Error('Trial timed out.'),{code:'ETRIAL'})
  fields(request,['ticket','rom','input'])
  if (!request.rom) throw Error('Missing trial cartridge.')
  const {descriptor} = registry.verifyBoundary(request.ticket.identity, {rom:request.rom})
  checkTrialRequest(request,registry)
  checkOwner(request.ticket.identity)
  const ipc = {serialization:'advanced', stdio:['ignore','ignore','ignore','ipc']}
  function launch({stamp,paths}) {
    const binding = descriptor.libretro ? ['libretro'] :
      ['mgba/load','mgba/candidate','mgba/mgba','mgba/state','mgba/gb-clock','mgba/mgba-input']
    const files = [...paths, local('../runtime/trial.mjs'),
      ...['bindings','records','snapshot'].map(name => local('../contracts/'+name+'.mjs')),
      ...['adapter','registry','cartridge',...profileModules,...binding].map(name => local('../systems/'+name+'.mjs'))]
    if (request.ticket.kind === 'reset') files.push(local('../runtime/frame.mjs'))
    return fork(fileURLToPath(new URL('../runtime/trial.mjs',import.meta.url)), [stamp], {
      env:{}, cwd:local('../systems/'), ...ipc,
      execArgv:['--permission','--experimental-ffi','--allow-ffi',
        ...files.map(path=>'--allow-fs-read='+path)]
    })
  }
  const child = process.platform === 'win32' ?
    fork(new URL('../runtime/trial.mjs',import.meta.url),[descriptor.system],
      {...windowsChild(bridgeRecord(descriptor),'trial'),...ipc}) : spawnWithBridge(descriptor,launch)
  // A runner may die long before the trial's own cutoff. Block a new
  // owner from the moment of abandonment until the verifier really exits.
  function abandoned() {
    if (child.exitCode === null && !child.signalCode) quarantine(request.ticket.identity,child)
  }
  signal?.addEventListener('abort',abandoned,{once:true})
  return receiveTrial(child, request, signal, deadline, registry).catch(error => {
    if (error.unconfirmed && !signal?.aborted) abandoned()
    throw error
  }).finally(() => signal?.removeEventListener('abort',abandoned))
}

// One private endpoint per owner. A nested exchange never consumes the
// enclosing command, which may need another trial before its final reply.
export function controllerTrials(child, session, runnerBranch, identity, execute, unconfirmed) {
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
      const deadline = Math.min(op.deadline ?? monotonic()+10000,message.deadline ?? Infinity)
      if (!(monotonic() < deadline-2000)) throw Error('Trial timed out.')
      const answer = await owner.run({ticket,rom,input},deadline)
      result = answer.result
    } catch (error) {
      if (error.unconfirmed) {
        if (unconfirmed) return unconfirmed()
        // A standalone recovery owner has no runner watchdog. Reject its
        // command and retire the owner without returning a trial result.
        void close()
        op.reject(error)
        if (child.connected) child.disconnect()
        if (child.pid && child.exitCode === null && !child.signalCode) {
          quarantine(identity,child)
          child.kill('SIGKILL')
        }
        return
      }
      if (active === ticket.operation && op.deadline && monotonic() >= op.deadline-2000) op.cancelled = true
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
  return {relay,close,get busy() { return !!active }, get operation() { return active }}
}

function slotTrials(action) {
  if (action === 'trial') return [['adopt']]
  if (action === 'reset') return [['source'],['reset'],['source']]
  if (['load','undo','restore'].includes(action)) return [['source'],[action,'upgrade']]
}

export function matchesReply(request, reply) {
  return request.session === reply?.session && request.branch === reply.branch &&
    request.sequence === reply.sequence && request.action === reply.action &&
    ['ready', 'result', 'failure'].includes(reply.type)
}

// No emulator imports, even transitively. Opening the picker doesn't spawn
// anything. Each play or recovery session gets one private IPC endpoint.
export function runnerFactory(systems, spawn, services = {}) {
  return options => connect(systems, spawn, options, services)
}

function stageRunner(descriptor, launch) {
  const {system,defaultBuildId} = descriptor
  registry.verifyBuild(system,defaultBuildId)
  if (process.platform === 'win32') return launch(bridgeRecord(descriptor))
  return spawnWithBridge(registry.resolve(system),launch)
}

export const openPlayerRunner = runnerFactory(registry, (args, options) =>
  fork(new URL('../runtime/runner-entry.mjs', import.meta.url), args, options), {allowSlot:true})
export const openRunner = openPlayerRunner

async function connect(systems, spawn, {purpose = 'play', scripted = false, onSaveFailure, presentPosition,
  launchDeadline = Infinity, ...options},
  {allowSlot = false, stage = stageRunner, trial = runPlayerTrial}) {
  let startup = Math.min(monotonic()+10000,launchDeadline)
  if (!['play', 'recovery'].includes(purpose)) throw RangeError('Invalid runner purpose.')
  checkRunnerFields(options,allowSlot)
  // Only a standalone diagnostic can omit a profile.
  if ((options.route || options.identity) && options.system === undefined)
    throw Object.assign(Error('Missing game system.'), {code:'EIDENTITY'})
  const {system = systems.ids[0], rom} = options
  const {identity, game} = systems.prepareBoundary({system, rom})
  checkOwner(game)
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
    ...(process.platform === 'win32' && stage ? windowsChild(stage,'runner') :
      {...bridgeEnvironment(stage),execArgv:['--experimental-ffi']}),
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    serialization: 'advanced'
  })
  if (!(monotonic() < startup-2000)) throw Object.assign(Error('Game launch timed out.'),{code:'ECHILD'})
  const child = systems.resolve(system).bridge === null ? launch() : stage(systems.resolve(system),launch)
  const pending = new Map()
  const trials = controllerTrials(child,session,branch,identity,trial,
    () => { uncertain = true; stop() })
  let writerBranch, retry, currentPicture
  let sequence = 0, last = 0, closing = false, stopping = false, exited = false
  let paused = true, position, frameNumber, completedAt = 0, play = Infinity, leaving = Infinity
  let timer, force, limit, checking, alarm, uncertain = false
  const completion = Promise.withResolvers()
  const closed = completion.promise
  const failure = () => Object.assign(Error('Game process closed before replying.'), {code:'ECHILD',session})
  const first = () => pending.values().next().value
  const budget = () => Math.min(startup,play,leaving,first()?.deadline ?? Infinity)

  // IPC may run before an overdue timer. Neither a delayed frame nor
  // an acknowledgement can revive a command once cleanup is due.
  function overdue() {
    return alarm !== undefined && monotonic() >= alarm
  }
  function watch() {
    if (stopping) return
    const deadline = budget()
    const at = checking ? deadline - (checking.parked ? 500 : 1100) : deadline-2000
    if (alarm === at) return
    alarm = at
    clearTimeout(timer)
    if (!Number.isFinite(at)) return
    timer = setTimeout(expire, Math.ceil(at-monotonic())).unref()
  }
  function expire() {
    if (stopping) return
    clearTimeout(timer)
    if (!overdue()) {
      alarm = undefined
      return watch()
    }
    const op = first()
    if (checking || !paused || op?.request.action !== 'slots' || monotonic() >= op.deadline-1100) return void stop()
    if (op.cancelled) {
      // The trial exited at the cutoff before this timer ran. Allow the
      // failure reply to unwind, still forcing an unresponsive owner at nine.
      checking = {sequence:op.request.sequence}
      return watch()
    }
    if (!trials.busy) return void stop()
    // The trial has its own TERM/KILL stages on this same deadline.
    // Only a responsive, parked owner may wait for the source to reopen.
    checking = {sequence:op.request.sequence,operation:trials.operation}
    watch()
    try {
      child.send({type:'trial-cancel',session,branch,...checking}, error => { if (error) stop() })
    } catch { stop() }
  }

  function finish(code, signal) {
    clearTimeout(force)
    clearTimeout(limit)
    for (const op of pending.values()) op.reject(failure())
    pending.clear()
    completion.resolve(uncertain ? {code:null,signal:null,quarantined:true} : {code,signal})
  }
  function ended(code, signal) {
    exited = true
    clearTimeout(force)
    stop()
    void trials.close().then(() => finish(code,signal))
  }
  child.once('exit', ended)

  function stop() {
    if (stopping) return closed
    stopping = closing = true
    clearTimeout(timer)
    const now = monotonic(), deadline = Math.min(budget(),now+2000)
    currentPicture = undefined
    if (!exited) quarantine(game,child)
    void trials.close()
    if (child.connected) child.disconnect()
    if (!exited) force = setTimeout(() => {
      if (!exited) child.kill('SIGKILL')
    },Math.ceil(deadline-1000-now)).unref()
    limit = setTimeout(() => {
      uncertain = true
      finish()
    },Math.ceil(deadline-100-now)).unref()
    return closed
  }
  child.on('error', () => child.pid ? stop() : ended(null, null))
  child.once('disconnect',stop)

  function acknowledge(op, reply) {
    const {status} = reply
    if (!status) return
    // Reopening a slot or rollback can rewind the frame counter. A new
    // position is accepted only on the command that installed that core.
    if (reply.position === op.request.sequence && (reply.type === 'ready' ||
        op.request.action === 'slots' && reply.type === 'result')) {
      position = reply.position
      frameNumber = status.frameNumber
    }
    const storage = status.reasons.includes('storage')
    if ((op.presented && reply.type === 'result') || storage) startup = Infinity
    if (status.paused) {
      paused = true
      play = Infinity
    } else if (paused) {
      paused = false
      frameNumber = status.frameNumber
      completedAt = op.sent
      play = op.deadline
    }
    const exiting = reply.type === 'result' && (reply.action === 'close' || reply.released ||
      reply.result?.status === 'discarded' || reply.result?.outcome === 'discarded')
    if (exiting || (!storage && status.reasons.includes('shutdown') && reply.type !== 'failure'))
      leaving = Math.min(leaving,op.deadline)
    else if (storage || reply.action === 'close' || reply.action === 'recover') leaving = Infinity
  }
  async function paintSlot(op, picture) {
    const {request, transitionId} = op
    let proof
    try {
      const result = !closing && await presentPosition?.(picture)
      if (result?.pending?.session === session && result.pending.branch === transitionId &&
          result.receipt?.session === session && result.receipt.branch === transitionId) proof = result
    } catch {
      // No receipt cancels publication. The worker reopens the frozen source.
    }
    if (stopping || !child.connected || first() !== op) return
    if (overdue()) return void stop()
    try {
      child.send({...request, type:'slot-receipt', transitionId, proof:closing ? undefined : proof},
        error => { if (error) stop() })
    } catch { stop() }
  }
  child.on('message', function(reply) {
    if (this !== child || stopping || reply?.session !== session || reply.branch !== branch) return
    if (overdue()) expire()
    if (stopping) return
    if (reply.type === 'progress') {
      if (paused || !position || reply.position !== position || !Number.isSafeInteger(reply.frameNumber) ||
          reply.frameNumber <= frameNumber || !Number.isFinite(reply.completedAt) ||
          reply.completedAt <= completedAt || reply.completedAt > monotonic() ||
          reply.completedAt >= play-2000) return
      frameNumber = reply.frameNumber
      completedAt = reply.completedAt
      play = completedAt+10000
      watch()
      return
    }
    if (reply.type === 'trial-parked') {
      if (checking?.operation && checking.sequence === reply.sequence && checking.operation === reply.operation) {
        checking.parked = true
        watch()
      }
      return
    }
    if (reply.type === 'trial-request') {
      if (!checking && !first()?.cancelled) void trials.relay(this,first(),reply,writerBranch ?? 0)
      return
    }
    if (reply.type === 'save-failure') {
      if (reply.position !== position || !reply.status?.paused || !reply.status.reasons?.includes('storage') ||
          !reply.saves?.failed || reply.saves.session !== session || reply.saves.branch !== writerBranch) return
      paused = true
      play = Infinity
      watch()
      onSaveFailure?.(reply)
      return
    }
    const op = pending.get(reply.sequence)
    if (reply.type === 'slot-picture') {
      if (allowSlot && op === first() && op?.request.action === 'slots' && !op.painting && !trials.busy && !checking &&
          ['load','undo','reset','restore'].includes(op.slotAction) && reply.picture?.session === session) {
        try { checkId(reply.picture.branch) } catch { return }
        op.painting = true
        op.transitionId = reply.picture.branch
        void paintSlot(op, reply.picture)
      }
      return
    }
    if (!op || op !== first() || !matchesReply(op.request, reply) || trials.busy) return
    const status = reply.status
    if (status && (!Array.isArray(status.reasons) || typeof status.paused !== 'boolean' ||
        status.paused !== !!status.reasons.length || !Number.isSafeInteger(status.frameNumber) ||
        status.frameNumber < 0)) return void stop()
    checking = undefined
    pending.delete(reply.sequence)
    if (reply.saves?.session === session && Number.isSafeInteger(reply.saves.branch) &&
        reply.saves.branch >= (writerBranch ?? 0)) writerBranch = reply.saves.branch
    if (op.request.action === 'slots')
      retry = reply.result?.status === 'uncertain' ? retry ?? {action:op.slotAction,deadline:op.deadline} : undefined
    acknowledge(op,reply)
    watch()
    if (reply.type === 'failure') op.reject(Object.assign(Error(reply.message), reply))
    else if (['open', 'activate', 'rollback'].includes(op.request.action)) {
      try { op.resolve(checked(reply)) }
      catch (error) { op.reject(error); stop() }
    } else op.resolve(reply)
  })

  async function request(action, data = {}, at = scripted ? last : now()) {
    if (closing || !child.connected) throw failure()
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
    const sent = monotonic()
    if (action === 'rollback') startup = Math.min(startup,sent+10000)
    const retrying = action === 'slots' && data?.action === 'retry'
    const nested = action === 'close' || action === 'park' || action === 'slots' ||
      data?.action === 'retry' || data?.action === 'detach' || data?.type === 'detach'
    const deadline = Math.min(sent+10000,startup,leaving,nested ? budget() : Infinity,
      retrying && retry ? retry.deadline : Infinity)
    if (overdue()) expire()
    if (checking) throw failure()
    if (sent >= deadline-2000) stop()
    if (stopping) throw failure()
    last = at
    const seq = ++sequence
    const request = {session, branch, sequence: seq, action, at, deadline}
    const op = Promise.withResolvers()
    const slotAction = action === 'slots' && (retrying ? retry?.action : data?.action)
    const preparing = (action === 'open' && seq === 1 && !options.standby ||
      action === 'activate' && options.standby) && options.route && writerBranch === undefined
    const kinds = preparing ? [['migrate']] : slotAction && writerBranch !== undefined && slotTrials(slotAction)
    pending.set(seq, {...op, request, slotAction, kinds, deadline, sent,
      presented:action === 'event' && data?.type === 'presented'})
    watch()
    try { child.send({...request, data}, error => { if (error) stop() }) }
    catch { stop() }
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
    // A durable reply still needs a confirmed exit inside the same budget.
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
  try {
    let ready = await request('open', {...options, system, identity, purpose, scripted, origin})
    async function activate() {
      if (!ready.reserved) throw Error('No reserved game.')
      ready = await request('activate')
    }
    return Object.freeze({get ready() { return ready }, activate, request, close, closed, disconnect: stop,
      now, pid: child.pid, get deadline() { return budget() }, get stopping() { return stopping },
      get receipt() { return receipt }, get measurements() { return measurements }})
  } catch (error) {
    await stop()
    throw error
  }
}

export {openView} from './view-channel.mjs'

const readers = new WeakSet()
export function claimKeyboard(input, onBytes) {
  if (!input.isTTY || !input.setRawMode || input.listenerCount('data') ||
      input.listenerCount('readable') || readers.has(input))
    throw Error('Terminal input is unavailable or already in use.')
  const raw = input.rawMode ?? !!input.isRaw, flowing = input.readableFlowing === true
  function release() {
    if (!readers.delete(input)) return
    input.off('data', onBytes)
    if (!flowing) input.pause()
    input.setRawMode(raw)
  }
  readers.add(input)
  try {
    input.setRawMode(true)
    // Node can signal a mode failure through the supervisor's error listener.
    if (input.isRaw === false) throw Error('Terminal raw input is unavailable.')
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
