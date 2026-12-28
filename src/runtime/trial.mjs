import {fork} from 'node:child_process'
import {lstatSync,realpathSync} from 'node:fs'
import {fileURLToPath} from 'node:url'
import {boundaryIdentity, checkBoundary, checksum, fields, number, text} from '../contracts/records.mjs'
import {registry, v2Registry} from '../systems/registry.mjs'
import {decodeGbClock, gbClockFormat} from '../systems/mgba/gb-clock.mjs'
import {inspectCartridge} from '../systems/cartridge.mjs'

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
  const {descriptor} = systems.verifyBoundary(request?.ticket?.identity, {rom:request?.rom})
  // Check ownership here so only the child imports the native loader. Give
  // that child read access to the selected file alone and pin its inode.
  const dirs = ['../../.native']
  if (systems === registry) dirs.push('../../.native/legacy')
  for (const name of dirs) {
    const dir = lstatSync(local(name))
    if (!dir.isDirectory() || dir.uid !== process.getuid() || (dir.mode & 0o077))
      throw Error('Invalid trial directory.')
  }
  const path = local(dirs.at(-1) + '/' + descriptor.bridge)
  const file = lstatSync(path,{bigint:true})
  if (!file.isFile() || file.nlink !== 1n || file.uid !== BigInt(process.getuid()) ||
      (file.mode & 0o022n) || realpathSync(path) !== path) throw Error('Invalid trial bridge.')
  const stamp = file.dev + ':' + file.ino
  const files = [path]
  if (systems === v2Registry && request.ticket.kind === 'reset') files.push(local('./frame.mjs'))
  const child = fork(fileURLToPath(import.meta.url), [stamp], {
    env:{}, cwd:local('../systems/'), serialization:'advanced', stdio:['ignore','ignore','ignore','ipc'],
    execArgv:['--permission','--experimental-ffi','--allow-ffi',
      '--allow-fs-read='+local('./trial.mjs'), '--allow-fs-read='+local('../contracts/'),
      '--allow-fs-read='+local('../systems/'), ...files.map(path=>'--allow-fs-read='+path)]
  })
  return receiveTrial(child, request, signal)
}

export function receiveTrial(child, request, signal) {
  return new Promise((resolve,reject) => {
    const failure = () => Object.assign(Error('Could not verify this save.'),{code:'ETRIAL'})
    let answer, failed = false
    function abort() {
      failed = true
      if (child.pid && child.exitCode === null && !child.signalCode) child.kill('SIGKILL')
    }
    const timer = setTimeout(abort,15000)
    signal?.addEventListener('abort',abort,{once:true})
    child.on('error',() => {
      if (child.pid) return abort()
      clearTimeout(timer)
      signal?.removeEventListener('abort',abort)
      reject(failure())
    })
    child.on('message',reply => {
      if (answer || !reply) abort()
      else answer = reply
    })
    child.once('close',code => {
      clearTimeout(timer)
      signal?.removeEventListener('abort',abort)
      if (failed || code !== 0 || !answer) reject(failure())
      else resolve(answer)
    })
    try { child.send(request,error => { if (error) abort() }) }
    catch { abort() }
  })
}

// The runner can lose its controller while the storage worker is still
// starting. Own the trial before waiting for that worker's ready message.
export function trialOwner(execute = runTrial) {
  const stop = new AbortController()
  let active
  async function run(request) {
    if (active) throw Error('Trial already running.')
    active = execute(request,stop.signal)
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
    const {frame, steps} = await coldPicture(player)
    const picture = checksum(frame.pixels)
    const snapshot = player.capture()
    if (frame.width !== snapshot.width || frame.height !== snapshot.height ||
        frame.aspect !== player.describe().aspect || picture !== checksum(snapshot.payloads.frame))
      throw Error('Boot picture differs from the captured frame.')
    return {ticket, result:{verified:true, source:input.hashes.state, seeded, frames:steps, picture, snapshot}}
  } finally { player.close() }
}

async function check(request) {
  fields(request,['ticket','rom','input'])
  const {ticket,rom,input} = request
  fields(ticket,['session','branch','revision','operation','kind','identity'])
  text(ticket.session,128)
  text(ticket.operation,64)
  number(ticket.branch)
  number(ticket.revision)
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
  try {
    const frame = player.restore(input)
    const snapshot = player.capture()
    if (!frame?.pixels || !Buffer.from(frame.pixels.buffer,frame.pixels.byteOffset,frame.pixels.byteLength)
        .equals(snapshot.payloads.frame)) throw Error('Trial frame differs.')
    return {ticket,result:{verified:true,restored:checksum(input.payloads.state),snapshot}}
  } finally { player.close() }
}

export function serveTrial(verify) {
  const validArgs = verify === check ? process.argv.length === 3 && /^\d+:\d+$/.test(process.argv[2]) : process.argv.length === 2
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
