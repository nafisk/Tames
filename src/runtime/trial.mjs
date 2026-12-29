import {isDeepStrictEqual} from 'node:util'
import {boundaryIdentity, checkBoundary, checkGame, checkRef, checksum, fields, fingerprintId, hash,
  limits, manifestCodecFor, modeFields, number, text} from '../contracts/records.mjs'
import {verifySnapshot} from '../contracts/snapshot.mjs'
import {sameMode} from '../systems/adapter.mjs'
import {registry, v2Registry} from '../systems/registry.mjs'
import {decodeGbClock, gbClockFormat} from '../systems/mgba/gb-clock.mjs'
import {inspectCartridge} from '../systems/cartridge.mjs'
import {compatibleSources, saveProfile} from '../systems/mgba/compat.mjs'

const failure = () => Object.assign(Error('Could not verify this save.'),{code:'ETRIAL'})

function trialLookup(identity, systems) {
  const {system,buildId} = identity
  systems ??= v2Registry.has(system) && v2Registry.acceptsBuild(system,buildId) ? v2Registry : registry
  systems.verifyBuild(system,buildId)
  return (id, build) => {
    const source = fingerprintId(build)
    if (id === system && source === buildId) return systems.saveProfile(id,build)
    if (id === system && compatibleSources(system,buildId).some(route => route.fingerprint === source))
      return saveProfile(id,build)
    throw failure()
  }
}

function snapshotFields(snapshot, identity, lookup, timed = false) {
  const keys = ['game','build','width','height','format','cartridge','clock','hashes','payloads']
  if (lookup(identity.system,snapshot.build).modes) keys.push(...modeFields)
  if (timed && Object.hasOwn(snapshot,'frameNumber')) {
    for (const key of ['frameNumber','activeMs','capturedAt']) {
      number(snapshot[key])
      keys.push(key)
    }
  }
  fields(snapshot,keys)
  fields(snapshot.hashes,Object.keys(snapshot.payloads))
  const {system,digest} = identity
  verifySnapshot(snapshot,{system,digest},{...snapshot,clock:snapshot.clock !== 'none',maxStateBytes:limits.state},lookup)
}

export function checkTrialTicket(ticket) {
  fields(ticket,['session','branch','revision','operation','kind','identity'])
  text(ticket.session,128)
  text(ticket.operation,64)
  text(ticket.kind,32)
  checkBoundary(ticket.identity)
  number(ticket.branch)
  number(ticket.revision)
}

export function checkTrialRequest({ticket, input}, systems) {
  checkTrialTicket(ticket)
  const {kind,identity} = ticket
  const lookup = trialLookup(identity,systems)
  if (kind === 'adopt') {
    fields(input,['ref','manifest','battery'])
    checkRef(input.ref)
    const {manifest,battery} = input
    checkGame(manifest.game,identity)
    if (checksum(manifestCodecFor(lookup).encode(manifest)) !== input.ref.hash || input.ref.id !== manifest.id ||
        !(battery instanceof Uint8Array) || battery.buffer instanceof SharedArrayBuffer ||
        battery.length !== manifest.payloads.battery.decoded || battery.length > limits.battery) throw failure()
  } else {
    if (!['migrate','recover','source','load','undo','reset','upgrade','restore'].includes(kind)) throw failure()
    snapshotFields(input,identity,lookup,true)
  }
}

function checkedResult(reply, ticket, systems) {
  fields(reply,['ticket','result'])
  if (!isDeepStrictEqual(reply.ticket,ticket)) throw failure()
  const {result} = reply
  if (ticket.kind === 'adopt' && result?.verified === false) {
    text(result.reason,64)
    return {ticket,result:{verified:false,reason:result.reason}}
  }
  if (result?.verified !== true) throw failure()
  snapshotFields(result.snapshot,ticket.identity,trialLookup(ticket.identity,systems))
  checkBoundary(boundaryIdentity(result.snapshot.game,result.snapshot.build),ticket.identity)
  if (ticket.kind === 'adopt') {
    const {game,cartridge,capturedAt,clock,size,frames,seeded,snapshot} = result
    checkGame(game,ticket.identity)
    text(cartridge,32)
    text(clock,32)
    number(capturedAt)
    number(size,1,limits.battery)
    number(frames)
    hash(seeded)
    return {ticket,result:{verified:true,game,cartridge,capturedAt,clock,size,frames,seeded,snapshot}}
  }
  if (ticket.kind === 'reset') {
    const variable = Object.hasOwn(result.snapshot,'fps')
    fields(result,['verified','source','seeded','frames','picture','snapshot',...(variable ? ['bootFps'] : [])])
    if (variable && !Number.isFinite(result.bootFps)) throw failure()
    fields(result.seeded,['battery','clock'].filter(key => result.snapshot.payloads[key]))
    for (const value of Object.values(result.seeded)) hash(value)
    hash(result.source)
    hash(result.picture)
    number(result.frames,1)
  } else {
    fields(result,['verified','restored','snapshot'])
    hash(result.restored)
  }
  return reply
}

const monotonic = () => Number(process.hrtime.bigint()) / 1e6

// The command queue is waiting for the worker. Match this separate IPC
// exchange against the exact ticket, including its fresh operation ID.
export function trialChannel(session, branch, sequence, channel = process, deadline = () => monotonic()+10000, systems) {
  let pending, closed = false
  async function run({ticket,rom,input}) {
    if (closed || pending || !channel.connected || ticket.session !== session) throw failure()
    const op = pending = {...Promise.withResolvers(),ticket,sequence:sequence()}
    const until = deadline()
    const remaining = until - monotonic()
    const timer = setTimeout(() => op.reject(failure()),Math.ceil(remaining))
    try {
      if (!(remaining > 0)) throw failure()
      channel.send({type:'trial-request',session,branch,sequence:op.sequence,deadline:until,ticket,rom,input},
        error => { if (error) op.reject(error) })
      return await op.promise
    } finally {
      clearTimeout(timer)
      pending = undefined
    }
  }
  function receive(message) {
    // A parked runner can acknowledge cancellation outside the blocked
    // command queue. Wait for confirmed trial exit before reopening.
    if (message?.type === 'trial-cancel') {
      if (pending && message.session === session && message.branch === branch &&
          message.sequence === pending.sequence && message.operation === pending.ticket.operation) {
        pending.cancelled = true
        channel.send({...message,type:'trial-parked'}, error => { if (error) close() })
      }
      return true
    }
    if (message?.type !== 'trial-result') return false
    if (pending && message.session === session && message.branch === branch &&
        message.sequence === pending.sequence && isDeepStrictEqual(message.ticket,pending.ticket)) {
      if (pending.cancelled) { pending.reject(failure()); return true }
      try { pending.resolve(checkedResult({ticket:message.ticket,result:message.result},pending.ticket,systems)) }
      catch { pending.reject(failure()) }
    }
    return true
  }
  function close() {
    closed = true
    pending?.reject(failure())
  }
  return {run,receive,close}
}

export function receiveTrial(child, request, signal, deadline = monotonic()+10000, systems) {
  return new Promise((resolve,reject) => {
    let answer, failed = false
    function abort() {
      failed = true
      if (child.pid && child.exitCode === null && !child.signalCode) child.kill('SIGKILL')
    }
    const cancel = setTimeout(() => {
      failed = true
      if (child.exitCode === null && !child.signalCode) child.kill('SIGTERM')
    },Math.ceil(deadline-2000-monotonic()))
    const force = setTimeout(abort,Math.ceil(deadline-1000-monotonic()))
    const limit = setTimeout(() => reject(Object.assign(failure(),{unconfirmed:true})),
      Math.ceil(deadline-250-monotonic()))
    function finish(code,exitSignal) {
      clearTimeout(cancel)
      clearTimeout(force)
      clearTimeout(limit)
      signal?.removeEventListener('abort',abort)
      if (failed || code !== 0 || exitSignal || !answer || monotonic() >= deadline-2000) reject(failure())
      else resolve(answer)
    }
    signal?.addEventListener('abort',abort,{once:true})
    child.on('error',() => child.pid ? abort() : finish())
    child.on('message',reply => {
      if (answer || failed) return abort()
      try { answer = checkedResult(reply,request.ticket,systems) }
      catch { abort() }
    })
    child.once('close',finish)
    if (signal?.aborted || monotonic() >= deadline-2000) return abort()
    try { child.send(request,error => { if (error) abort() }) }
    catch { abort() }
  })
}

// The runner can lose its controller while the storage worker is still
// starting. Own the trial before waiting for that worker's ready message.
export function trialOwner(execute) {
  const stop = new AbortController()
  let active
  async function run(request, deadline) {
    if (active) throw Error('Trial already running.')
    active = execute(request,stop.signal,deadline)
    try { return await active }
    finally { active = undefined }
  }
  async function close() {
    stop.abort()
    // Failure is delivered to the pending command. Shutdown still waits
    // for the child to exit before the game lock can be released.
    await active?.catch(() => {})
  }
  return {run,close}
}

// The disposable owner supplies its own adapter. Importing the trial API
// in a controller must not grant access to a native loader.
export function openSeededTrial(open, identity, rom, snapshot, options) {
  checkBoundary(boundaryIdentity(snapshot.game, snapshot.build), identity)
  const player = open(identity, rom, options)
  try {
    const readback = player.seedCartridge(snapshot)
    for (const part of ['battery', 'clock']) {
      const actual = readback[part]
      if (snapshot.payloads[part] ? !actual || checksum(actual) !== snapshot.hashes[part] : actual)
        throw Error('Cold cartridge readback differs.')
    }
    return {player, readback}
  } catch (error) {
    player.close()
    throw error
  }
}

// A reset trial is the only operation allowed to boot a cold core.
export async function resetTrial(open, {ticket, rom, input}, options) {
  if (ticket.kind !== 'reset') throw Error('Expected a restart trial.')
  const {coldPicture} = await import('./frame.mjs')
  const {player, readback} = openSeededTrial(open, ticket.identity, rom, input, options)
  try {
    // Take the proof before the game can change either device.
    const seeded = {}
    for (const part of ['battery','clock'])
      if (readback[part]) seeded[part] = checksum(readback[part])
    // The first picture can switch modes after the cold boot budget is set.
    const variable = Object.hasOwn(input,'fps')
    const boot = variable ? {bootFps:player.describe().fps} : {}
    const {frame, steps} = await coldPicture(player)
    const picture = checksum(frame.pixels)
    const snapshot = player.capture()
    const matches = variable ? sameMode(frame,snapshot) :
      frame.width === snapshot.width && frame.height === snapshot.height && frame.aspect === player.describe().aspect
    if (!matches || picture !== checksum(snapshot.payloads.frame))
      throw Error('Boot picture differs from the captured frame.')
    return {ticket, result:{verified:true, source:input.hashes.state, seeded, ...boot, frames:steps, picture, snapshot}}
  } finally { player.close() }
}

async function check(request) {
  fields(request,['ticket','rom','input'])
  const {ticket,rom,input} = request
  checkTrialTicket(ticket)
  const {kind,identity} = ticket
  const current = v2Registry.acceptsBuild(identity.system,identity.buildId)
  const {profile} = (current ? v2Registry : registry).verifyBoundary(identity,{rom})
  if (kind === 'migrate' && identity.system !== 'gba') throw Error('Expected a GBA legacy save.')
  const {openTrialAdapter} = await import('../systems/mgba/load.mjs')
  if (kind === 'adopt') {
    const open = () => openTrialAdapter(identity,rom)
    return {ticket,result:inspectCartridge({profile,open},rom,input)}
  }
  if (current && kind === 'reset') return resetTrial(openTrialAdapter,request)
  if (!['migrate','recover','source','load','undo'].includes(kind) &&
      !(current && ['upgrade','restore'].includes(kind)))
    throw Error('Unknown trial operation.')
  if (!current || identity.system !== 'gba') checkBoundary(boundaryIdentity(input.game,input.build),identity)
  // A read-only restore compares the saved clock before the next live step.
  let options
  if (input.clock === gbClockFormat) {
    const {civilMs} = decodeGbClock(identity.system,input.payloads.clock)
    options = {civilTime:() => civilMs}
  }
  return restoreTrial(openTrialAdapter(identity,rom,options), ticket, input)
}

// Capture the destination's own serialization without running one frame.
export function restoreTrial(player, ticket, input) {
  function restore(source) {
    const frame = player.restore(source)
    const snapshot = player.capture()
    if (!frame?.pixels || !Buffer.from(frame.pixels.buffer,frame.pixels.byteOffset,frame.pixels.byteLength)
        .equals(snapshot.payloads.frame)) throw Error('Trial frame differs.')
    return snapshot
  }
  try {
    const snapshot = restore(input)
    if (ticket.kind === 'upgrade' && fingerprintId(input.build) !== ticket.identity.buildId) {
      // The GBA adapter reacquires the core on every restore. Prove the
      // exact destination bytes without another ticket or a live step.
      checkBoundary(boundaryIdentity(snapshot.game,snapshot.build),ticket.identity)
      const readback = restore(snapshot)
      if (!isDeepStrictEqual(readback.payloads,snapshot.payloads)) throw Error('Converted save differs.')
    }
    return {ticket,result:{verified:true,restored:checksum(input.payloads.state),snapshot}}
  } finally { player.close() }
}

export function serveTrial(verify) {
  const validArgs = process.argv.length === 3 && /^[a-f0-9]{32}:[a-f0-9]{64}(:\d+){4}:[a-f0-9]{64}$/.test(process.argv[2])
  if (!process.send || !validArgs || !process.permission ||
      ['fs.read','fs.write','child','worker','net'].some(scope => process.permission.has(scope)))
    throw Error('Private read-only trial required.')
  process.once('message',async request => {
    try {
      const reply = await verify(request)
      if (process.connected) process.send(reply,error => {
        if (error) process.exitCode = 1
        if (process.connected) process.disconnect()
      })
    } catch {
      process.exitCode = 1
      if (process.connected) process.disconnect()
    }
  })
}

if (import.meta.main) serveTrial(check)
