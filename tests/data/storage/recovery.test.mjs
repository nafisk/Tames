import assert from 'node:assert/strict'
import fs from 'node:fs'
import {join} from 'node:path'
import {test} from 'node:test'
import childProcess from 'node:child_process'
import {EventEmitter} from 'node:events'
import {syncBuiltinESMExports} from 'node:module'
import {checkpointService} from '../../../src/runtime/checkpoints.mjs'
import {candidateTrial} from '../../fixtures/candidate-trial.mjs'
import {runTrial, trialService} from '../../fixtures/legacy-runner.mjs'
import {trialOwner} from '../../../src/runtime/trial.mjs'
import {mgba} from '../../fixtures/mgba.mjs'
import {keypadRom} from '../../fixtures/keypad.mjs'
import {storageFixture, snapshot} from '../../fixtures/storage.mjs'
import {build, game, capture, savedMoment} from '../../fixtures/records.mjs'
import {memoryPaint} from '../../fixtures/presentation.mjs'
import {cartridgeRom, clockRom} from '../../fixtures/cartridges.mjs'
import {candidateRecovery} from '../../../src/app/recovery.mjs'
import {candidateLibrary} from '../../../src/app/library.mjs'
import {navigation} from '../../../src/app/routes.mjs'
import {libraryEntryV2} from '../../../src/data/library/catalog-records.mjs'
import {editCatalogV2} from '../../../src/data/library/catalog.mjs'
import {captureMoment} from '../../../src/runtime/snapshot.mjs'
import {generationSnapshot, candidateBuild, expectedBuild} from '../../../src/systems/mgba/compat.mjs'
import {openCurrentWriter as openWriter} from '../../../src/data/upgrade/replay.mjs'
import {inspectIndexesV2, inspectOrphanV2} from '../../../src/data/storage/index.mjs'
import {libraryPreviewV2} from '../../../src/data/library/preview.mjs'
import {readBackup} from '../../../src/data/storage/portable.mjs'
import {resolveTransitionV2} from '../../../src/data/storage/transition.mjs'
import {saveWriterV2} from '../../../src/data/storage/writer.mjs'
import {createRegistry} from '../../../src/systems/registry.mjs'
import {loadCandidateAdapter, openCandidateAdapter} from '../../../src/systems/mgba/load.mjs'
import {lockGame} from '../../../src/data/lock.mjs'
import {archivePrivate} from '../../../src/data/files.mjs'
import {checkpointIndex, classifyIndexesV2, initializeIndex, publishIndex, publishIndexV2} from '../../../src/data/storage/index.mjs'
import {prepareGenerationV2,stageGeneration} from '../../../src/data/storage/generation.mjs'
import {boundaryIdentity, checksum, fingerprintId} from '../../../src/contracts/records.mjs'
import {emptyIndexV2, encodeRecord, indexV2Codec} from '../../../src/data/storage/schema.mjs'
import {positionReader, readGeneration} from '../../../src/data/storage/read.mjs'
import {historyRecoveryV2, inspectRecovery, inspectRecoveryV2, openFailure, readRecoveryChoice,
  readResumeV2, recoveryFailure, restoreEarlier} from '../../../src/data/storage/recovery.mjs'

function trialFixture(t) {
  const f = storageFixture(t)
  const rom = keypadRom()
  const core = mgba.open(rom)
  let saved
  try {
    for (let i = 0; i < 4; i++) core.step(['a'])
    saved = core.capture()
  } finally { core.close() }
  const lock = lockGame(saved.game,f.dir)
  t.after(() => lock.close({abandon:true}))
  return {...f,rom,saved,lock}
}

test('trial has no terminal, write permission, other processes or sound and exits before handoff', async t => {
  const f = trialFixture(t)
  const before = f.snapshot()
  let child
  const fork = childProcess.fork
  const guard = `
    import {registerHooks} from 'node:module'
    import {readFileSync,writeFileSync} from 'node:fs'
    import assert from 'node:assert/strict'
    assert.ok(!process.stdin.isTTY && !process.stdout.isTTY && !process.stderr.isTTY)
    for (const scope of ['fs.read','fs.write','child','worker','net']) assert.equal(process.permission.has(scope),false)
    for (const path of [${JSON.stringify(f.dir)},'../data/lock.mjs','../runtime/audio.mjs','../../.native/other.dylib'])
      assert.throws(() => readFileSync(path),{code:'ERR_ACCESS_DENIED'})
    assert.throws(() => writeFileSync(${JSON.stringify(join(f.root,'forbidden'))},'bad'),{code:'ERR_ACCESS_DENIED'})
    registerHooks({resolve(specifier,context,next) {
      const result = next(specifier,context)
      if (['/audio.mjs','/playback.mjs','/checkpoints.mjs','/worker-entry.mjs','/terminal/']
          .some(part => result.url.includes(part)))
        throw Error('Unexpected trial dependency.')
      return result
    }})
  `
  const stub = t.mock.method(childProcess,'fork',(path,args,options) => {
    assert.match(path,/fixtures\/mgba\.mjs$/)
    assert.deepEqual(options.stdio,['ignore','ignore','ignore','ipc'])
    assert.deepEqual(options.env,{})
    const hook = '--import=data:text/javascript,' + encodeURIComponent(guard)
    return child = fork(path,args,{...options,execArgv:[...options.execArgv,hook]})
  })
  syncBuiltinESMExports()
  try {
    const verify = trialService(async request => {
      assert.throws(() => lockGame(f.saved.game,f.dir),{code:'EBUSY'})
      const result = await runTrial(request)
      assert.equal(child.exitCode,0)
      assert.equal(child.connected,false)
      return result
    })
    const proof = await verify(f.lock,f.rom,'recover',f.saved)
    assert.equal(proof.hashes.frame,f.saved.hashes.frame)
    assert.equal(proof.hashes.battery,f.saved.hashes.battery)
    assert.equal(stub.mock.callCount(),1)
  } finally {
    stub.mock.restore()
    syncBuiltinESMExports()
  }
  f.lock.assertHeld()
  assert.deepEqual(f.snapshot(),before)
})

test('abandonment kills a stalled trial before releasing the lock or accepting another game', async t => {
  const f = trialFixture(t)
  const owner = trialOwner(runTrial)
  const fork = childProcess.fork
  let child
  const stub = t.mock.method(childProcess,'fork',(path,args,options) => {
    const wait = 'Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0)'
    const hook = '--import=data:text/javascript,' + encodeURIComponent(wait)
    return child = fork(path,args,{...options,execArgv:[...options.execArgv,hook]})
  })
  syncBuiltinESMExports()
  try {
    const verify = trialService(owner.run)
    const pending = assert.rejects(verify(f.lock,f.rom,'migrate',f.saved),{code:'ETRIAL'})
    assert.ok(child.pid)
    await assert.rejects(verify(f.lock,f.rom,'recover',f.saved),/already running/)
    await owner.close()
    assert.equal(child.signalCode,'SIGKILL')
    assert.equal(child.connected,false)
    await pending
    f.lock.assertHeld()
    await assert.rejects(verify(f.lock,f.rom,'migrate',f.saved),{name:'AbortError'})
    assert.equal(stub.mock.callCount(),1)
  } finally {
    await owner.close()
    stub.mock.restore()
    syncBuiltinESMExports()
  }
})

test('only an activated launch may run a migration trial and shutdown joins it before worker exit', async t => {
  const {saved} = trialFixture(t)
  const worker = new EventEmitter()
  const session = 'standby'
  const waiting = Promise.withResolvers()
  const order = []
  const trials = {
    run() { order.push('start'); return waiting.promise },
    async close() {
      waiting.reject(Error('Cancelled.'))
      await waiting.promise.catch(() => {})
      order.push('stopped')
    }
  }
  worker.postMessage = message => assert.equal(message.op,'activate')
  worker.terminate = async () => { order.push('exit'); worker.emit('exit',1) }
  let identity
  const startup = checkpointService(null,{game:saved.game,route:{},build:saved.build,
    standby:true,session,trials,launch(data) { identity=data.identity; return worker }})
  const ticket = {identity,kind:'migrate',session,branch:0}
  const request = (change = {}) => {
    const reply = {postMessage:t.mock.fn(),close:t.mock.fn()}
    worker.emit('message',{op:'trial',request:{ticket:{...ticket,...change}},reply})
    return reply
  }
  assert.equal(request().close.mock.callCount(),1)
  worker.emit('message',{reserved:true,session,identity})
  const service = await startup
  assert.equal(request().close.mock.callCount(),1)
  const cancelled = assert.rejects(service.activate(),{code:'ECLOSED'})
  for (const bad of [{session:'old'},{branch:1},{kind:'load'}])
    assert.equal(request(bad).close.mock.callCount(),1)
  assert.deepEqual(order,[])
  const accepted = request()
  assert.deepEqual(order,['start'])
  assert.equal(request().close.mock.callCount(),1)
  await service.close({abandon:true})
  await cancelled
  assert.deepEqual(order.slice(0,3),['start','stopped','exit'])
  assert.equal(accepted.postMessage.mock.callCount(),0)
  assert.equal(accepted.close.mock.callCount(),1)
})

test('trial rejects stale tickets, false success and altered readback even with fresh hashes', async t => {
  const f = trialFixture(t)
  const before = f.snapshot()
  let real
  await trialService(async request => real = await runTrial(request))(f.lock,f.rom,'source',f.saved)
  const check = alter => trialService(({ticket}) => {
    const response = structuredClone({...real,ticket})
    alter(response)
    return response
  })(f.lock,f.rom,'source',f.saved)
  for (const [key,value] of Object.entries({
    session:'other',branch:2,revision:100,operation:'previous',kind:'undo'
  })) await assert.rejects(check(r=>{r.ticket[key]=value}),{code:'ESTALE'})
  await assert.rejects(check(r=>{r.ticket.identity.digest='0'.repeat(64)}))
  await assert.rejects(check(r=>{r.result={verified:true}}))
  await assert.rejects(check(r=>{r.result.restored='0'.repeat(64)}))
  for (const part of ['battery','frame']) await assert.rejects(check(({result})=>{
    const {payloads,hashes} = result.snapshot
    payloads[part][0] ^= 1
    hashes[part] = checksum(payloads[part])
  }),/memory differs/)
  let branch = 1
  const later = trialService(({ticket}) => {
    branch++
    return {...real,ticket}
  },'session',()=>branch)
  await assert.rejects(later(f.lock,f.rom,'load',f.saved),{code:'ESTALE'})
  await assert.rejects(trialService(runTrial)(f.lock,f.rom,'unknown',f.saved),{code:'ETRIAL'})
  assert.deepEqual(f.snapshot(),before)
  const changed = trialService(({ticket}) => {
    initializeIndex(f.lock)
    return {...real,ticket}
  })
  await assert.rejects(changed(f.lock,f.rom,'recover',f.saved),{code:'ESTALE'})
})

function setup(t, count = 2) {
  const f = storageFixture(t)
  const lock = lockGame(game, f.dir)
  t.after(() => lock.close({abandon: true}))
  const refs = []
  function save(n) {
    const base = initializeIndex(lock)
    const ref = stageGeneration(lock, capture(n))
    publishIndex(lock, base, checkpointIndex(base, build, ref))
    refs.push(ref)
  }
  for (let n = 1; n <= count; n++) save(n)
  const file = (n, part = 'state.bin') => join(lock.dir, 'generations', refs[n - 1].id, part)
  const inspect = () => inspectRecovery(lock, build)
  return {...f, lock, refs, file, inspect, save}
}

test('new, ready, missing game, no history, setup and busy have distinct actions and safe text', t => {
  const f = setup(t, 0)
  assert.deepEqual(f.inspect().actions, ['start'])
  f.save(1)
  const ready = f.inspect()
  assert.equal(ready.durability, 'verified')
  assert.deepEqual(readRecoveryChoice(f.lock, build, ready, 'resume').payloads, capture(1).payloads)
  assert.deepEqual(recoveryFailure('no-history').actions, ['home'])
  assert.deepEqual(openFailure({code: 'ENOENT'}).actions, ['locate', 'cancel'])
  assert.deepEqual(openFailure(Error('private')).actions, ['check-setup', 'cancel'])
  const busy = openFailure({code: 'EBUSY', owner: 23, message: '\x1b[2Jprivate.gba'})
  assert.equal(busy.owner, 23)
  assert.deepEqual(busy.actions, ['retry', 'cancel'])
  assert.doesNotMatch(busy.explanation, /private|\x1b/)
  assert.equal(openFailure({code: 'EBUSY', owner: '\x1b[2J'}).owner, undefined)
  assert.throws(() => busy.actions.push('start'))
})

test('raw archive uses bounded private reads and checks the short final chunk', t => {
  const dir = fs.realpathSync(storageFixture(t).dir)
  const source = join(dir,'source')
  const target = join(dir,'copy')
  const size = 128 * 1024 + 1
  const bytes = Buffer.alloc(size,0x61)
  bytes[size-1] = 0x62
  fs.writeFileSync(source,bytes,{mode:0o600})
  assert.throws(() => archivePrivate(source,target,size-1),/oversized/)
  assert.equal(fs.existsSync(target),false)
  const read = t.mock.method(fs,'readSync')
  try {
    const proof = {size,hash:checksum(bytes)}
    assert.deepEqual(archivePrivate(source,target,size),proof)
    assert.throws(() => archivePrivate(source,target,size),{code:'EEXIST'})
    assert.deepEqual(archivePrivate(source,target,size,true),proof)
    assert.ok(read.mock.calls.length >= 9)
    assert.ok(read.mock.calls.every(call => call.arguments[3] <= 65536))
  } finally { read.mock.restore() }
  bytes[size-1] ^= 1
  fs.writeFileSync(target,bytes)
  assert.throws(() => archivePrivate(source,target,size,true),/verification failed/)
  fs.unlinkSync(target)
  fs.symlinkSync(source,target)
  assert.throws(() => archivePrivate(source,target,size,true))
})

test('restore archives an oversized clock without accepting it as playable', async t => {
  const f = setup(t)
  const file = f.file(2,'clock.bin')
  fs.appendFileSync(file, Buffer.from([0xab]))
  const damaged = fs.readFileSync(file)
  assert.equal(damaged.length,21)
  const shown = f.inspect()
  assert.deepEqual(shown.earlier.ref,f.refs[0])
  assert.equal(shown.reason,'damaged-checkpoint')
  const result = await restoreEarlier(f.lock,{
    build, shown, confirmed:'restore-earlier', destination:join(f.root,'preserved'),
    verify({payloads},ref) {
      assert.deepEqual(payloads,capture(1).payloads)
      const hashes = Object.fromEntries(Object.entries(payloads).map(([key,data]) => [key,checksum(data)]))
      return {id:ref.hash,hashes}
    }
  })
  const archive = join(result.backup,'game','generations',f.refs[1].id,'clock.bin')
  assert.deepEqual(fs.readFileSync(archive),damaged)
  assert.equal(JSON.parse(fs.readFileSync(join(result.backup,'backup.json'))).kind,'unverified')
  assert.deepEqual(readRecoveryChoice(f.lock,build,f.inspect(),'resume').payloads,capture(1).payloads)
})

test('an unverified or mismatched restore cannot create a backup or publish the earlier save', async t => {
  const f = setup(t)
  fs.unlinkSync(f.file(2, 'frame.bin'))
  const shown = f.inspect()
  assert.deepEqual(shown.earlier.ref, f.refs[0])
  const before = f.snapshot()
  for (const result of [undefined, true, {id:f.refs[1].hash}, {id:f.refs[0].hash}]) {
    const verify = (position, ref) => {
      assert.equal(position.manifest.id, f.refs[0].id)
      assert.deepEqual(ref, f.refs[0])
      return result
    }
    await assert.rejects(() => restoreEarlier(f.lock, {build, shown, verify, confirmed:'restore-earlier',
      destination:join(f.root, 'backup')}), /Could not verify the earlier position/)
    assert.deepEqual(f.snapshot(), before)
  }
})

for (const [part, damage, reason] of [
  ['frame.bin', file => fs.unlinkSync(file), 'missing-checkpoint'],
  ['manifest.json', file => fs.truncateSync(file, 9), 'damaged-checkpoint'],
  ['battery.srm', file => fs.writeFileSync(file, Buffer.alloc(65536)), 'damaged-checkpoint'],
  ['clock.bin', file => fs.truncateSync(file, 1), 'damaged-checkpoint']
]) {
  test('damage to ' + part + ' offers only a dated verified predecessor and never rewrites it', t => {
    const f = setup(t)
    damage(f.file(2, part))
    const before = snapshot(f.lock.dir)
    const report = f.inspect()
    assert.equal(report.reason, reason)
    assert.deepEqual(report.actions, ['restore-earlier', 'copy', 'cancel'])
    assert.equal(report.earlier.capturedAt, capture(1).capturedAt)
    assert.equal(report.earlier.lossMs, part === 'manifest.json' ? null : 16)
    assert.deepEqual(report.earlier.ref, f.refs[0])
    assert.throws(() => { report.earlier.ref.id = 'another' })
    assert.deepEqual(readRecoveryChoice(f.lock, build, report, 'restore-earlier').payloads, capture(1).payloads)
    assert.deepEqual(snapshot(f.lock.dir), before)
    fs.unlinkSync(f.file(1))
    assert.throws(() => readRecoveryChoice(f.lock, build, report, 'restore-earlier'), /changed/)
    assert.deepEqual(f.inspect().actions, ['copy', 'cancel'])
  })
}

test('a different build or game never offers a mismatched position', t => {
  const f = setup(t, 1)
  const report = inspectRecovery(f.lock, {...build, abi: 2})
  assert.equal(report.reason, 'incompatible')
  assert.deepEqual(report.requiredBuild, build)
  assert.deepEqual(report.actions, ['check-setup', 'copy', 'cancel'])
  const path = f.file(1, 'manifest.json')
  const {record} = JSON.parse(fs.readFileSync(path))
  record.game.digest = 'c'.repeat(64)
  const bytes = encodeRecord(record)
  fs.writeFileSync(path, bytes)
  const index = initializeIndex(f.lock)
  index.histories[0].current.hash = checksum(bytes)
  fs.writeFileSync(join(f.lock.dir, 'game.json'), encodeRecord(index))
  assert.equal(f.inspect().reason, 'wrong-game')
  assert.deepEqual(f.inspect().actions, ['copy', 'cancel'])
})

test('a stale action cannot cross revisions, a journal or two destroyed indexes', t => {
  const f = setup(t, 1)
  const old = f.inspect()
  f.save(2)
  assert.throws(() => readRecoveryChoice(f.lock, build, old, 'resume'), /changed/)
  const current = f.inspect()
  fs.writeFileSync(join(f.lock.dir, 'transition.json'), 'interrupted')
  assert.equal(f.inspect().reason, 'uncertain')
  assert.throws(() => readRecoveryChoice(f.lock, build, current, 'resume'))
  fs.unlinkSync(join(f.lock.dir, 'game.json'))
  fs.truncateSync(join(f.lock.dir, 'game.previous.json'))
  const before = snapshot(f.lock.dir)
  const blocked = f.inspect()
  assert.equal(blocked.reason, 'lost-indexes')
  assert.deepEqual(blocked.actions, ['inspect', 'copy'])
  assert.equal(blocked.earlier, undefined)
  assert.throws(() => readRecoveryChoice(f.lock, build, blocked, 'restore-earlier'))
  assert.throws(() => initializeIndex(f.lock))
  assert.deepEqual(snapshot(f.lock.dir), before)
})

test('with only the previous index, use its verified current position and no loose generation', t => {
  const f = setup(t)
  fs.unlinkSync(join(f.lock.dir, 'game.json'))
  const report = f.inspect()
  assert.equal(report.reason, 'damaged-index')
  assert.deepEqual(report.earlier.ref, f.refs[0])
  assert.deepEqual(report.actions, ['restore-earlier', 'inspect', 'copy', 'cancel'])
  fs.unlinkSync(f.file(1))
  assert.deepEqual(f.inspect().actions, ['inspect', 'copy', 'cancel'])
})

test('cartridge conflict, memory mismatch and unverified files only allow copying or canceling', () => {
  for (const reason of ['conflict', 'unverified-cartridge', 'memory-mismatch']) {
    const result = recoveryFailure(reason)
    assert.deepEqual(result.actions, ['copy', 'cancel'])
    assert.equal(result.reason, reason)
  }
  const failed = recoveryFailure('save-failed', {operation: 'save', durability: 'none'})
  assert.match(failed.explanation, /No verified save/)
  assert.deepEqual(failed.actions, ['retry', 'copy', 'resume-1x', 'confirm-exit'])
  assert.ok(!recoveryFailure('uncertain').actions.includes('resume-1x'))
})

test('only an empty private folder is harmless before the first save', t => {
  const f = setup(t,0)
  initializeIndex(f.lock)
  const dir = join(f.lock.dir,'generations')
  fs.mkdirSync(dir,{mode:0o700})
  assert.equal(f.inspect().reason,'new')
  fs.chmodSync(dir,0o755)
  assert.equal(f.inspect().reason,'damaged-checkpoint')
  fs.chmodSync(dir,0o700)
  fs.renameSync(dir,dir+'.empty')
  fs.symlinkSync(dir+'.empty',dir)
  assert.equal(f.inspect().reason,'damaged-checkpoint')
  fs.unlinkSync(dir)
  fs.renameSync(dir+'.empty',dir)
  fs.mkdirSync(join(dir,'.stage-interrupted'),{mode:0o700})
  assert.equal(f.inspect().reason,'damaged-checkpoint')
  fs.rmdirSync(join(dir,'.stage-interrupted'))
  stageGeneration(f.lock,capture(1))
  const before = f.snapshot()
  assert.equal(f.inspect().reason,'damaged-checkpoint')
  assert.deepEqual(f.snapshot(),before)
})

import {recoveryOptions} from '../../../src/data/storage/recovery.mjs'
import {commitTransition,resolveTransition,restoredIndex} from '../../../src/data/storage/transition.mjs'
import {classifyIndexes} from '../../../src/data/storage/index.mjs'
import {limits} from '../../../src/contracts/records.mjs'

for (const name of ['game.json','game.previous.json']) {
  test('oversized '+name+' permits no recovery writes or unreplayable journal',t=>{
    const f=setup(t)
    const path=join(f.lock.dir,name)
    fs.truncateSync(path,limits.index+1)
    const state=classifyIndexes(f.lock)
    const base=state.current.index ?? state.previous.index
    const ref=base.histories[0].current
    assert.equal(recoveryOptions(f.lock,build).earlier,false)
    assert.throws(()=>commitTransition(f.lock,'restore',base,restoredIndex(base,ref),undefined,ref))
    assert.equal(fs.existsSync(join(f.lock.dir,'transition.json')),false)
    assert.equal(resolveTransition(f.lock).outcome,'none')
  })
}

for (const after of [false,true]) test('interrupted predecessor recovery resolves twice, after rename='+after,t=>{
  const f=setup(t)
  fs.unlinkSync(f.file(2))
  const ref=f.refs[0]
  const base=classifyIndexes(f.lock).current.index
  const next=restoredIndex(base,ref)
  const dest=join(f.lock.dir,'game.json')
  const rename=fs.renameSync
  const fault=t.mock.method(fs,'renameSync',(from,to)=>{
    if (dest!==to) return rename(from,to)
    if (after) rename(from,to)
    throw Error('interrupted recovery')
  })
  assert.throws(()=>commitTransition(f.lock,'restore',base,next,undefined,ref),/interrupted recovery/)
  fault.mock.restore()
  f.lock.close({abandon:true})
  for (let i=0;i<2;++i) {
    const lock=lockGame(game,f.dir)
    try {
      const resolved=resolveTransition(lock)
      assert.equal(resolved.outcome,i?'none':after?'completed':'rolled-back')
      assert.deepEqual(classifyIndexes(lock).current.index,after?next:base)
      assert.deepEqual(fs.readFileSync(f.file(1)),capture(1).payloads.state)
    } finally { lock.close() }
  }
})

const v2OlderBuild = expectedBuild
const v2NewerBuild = {...expectedBuild, options: checksum('p073-newer-build')}
const v2Route = item => ({fingerprint: fingerprintId(item), loader: 'gba-v11'})
const v2Compat = (system, destination) => system === 'gba' &&
  [v2OlderBuild, v2NewerBuild].some(item => fingerprintId(item) === destination)
  ? [v2Route(v2OlderBuild), v2Route(v2NewerBuild)] : []

function v2Moment(targetBuild, seed, capturedAt) {
  const moment = savedMoment(targetBuild, seed, {clock: true})
  moment.capturedAt = capturedAt
  moment.payloads.clock.writeBigInt64LE(BigInt(seed * 60), 4)
  return moment
}

function paintV2(picture) {
  const pending = {...picture, action: 'frame', kind: 'first', epoch: 2, paneRevision: 3,
    geometry: 3, sequence: 4, ticket: 5}
  return {pending, receipt: memoryPaint(pending)}
}

function verifyProof({payloads}, ref) {
  return {
    id: ref.hash,
    hashes: {
      frame: checksum(payloads.frame),
      battery: payloads.battery && checksum(payloads.battery),
      clock: payloads.clock && checksum(payloads.clock)
    }
  }
}

function unresolvedV2(t, {verify, present} = {}) {
  const f = storageFixture(t)
  const lock = lockGame(game, f.dir)
  t.after(() => lock.close({abandon: true}))
  const olderMoment = v2Moment(v2OlderBuild, 10, 1700000000000)
  const newerMoment = v2Moment(v2NewerBuild, 20, 1700000060000)
  const slotMoment = v2Moment(v2NewerBuild, 30, 1700000010000)
  const undoMoment = v2Moment(v2OlderBuild, 40, 1700000020000)
  const preResetMoment = v2Moment(v2NewerBuild, 50, 1700000030000)
  const [olderRef, newerRef, slotRef, undoRef, preResetRef] =
    [olderMoment, newerMoment, slotMoment, undoMoment, preResetMoment].map(m => stageGeneration(lock, m))
  const olderFp = fingerprintId(v2OlderBuild), newerFp = fingerprintId(v2NewerBuild)
  const olderRow = {fingerprint: olderFp, current: olderRef, previous: null}
  const newerRow = {fingerprint: newerFp, current: newerRef, previous: null}
  const pins = {slots: [null, null, null, {name: 'Harbor', locked: true, ref: slotRef}],
    undo: undoRef, preReset: preResetRef}
  const previous = {...emptyIndexV2(game), revision: 1, histories: [olderRow],
    automatic: {fingerprint: olderFp, ref: olderRef}, ...pins}
  const base = {...emptyIndexV2(game), revision: 2, histories: [newerRow, olderRow],
    automatic: 'unresolved', ...pins}
  fs.writeFileSync(join(lock.dir, 'game.previous.json'), indexV2Codec.encode(previous), {mode: 0o600})
  fs.writeFileSync(join(lock.dir, 'game.json'), indexV2Codec.encode(base), {mode: 0o600})
  const reader = positionReader(v2OlderBuild, v2Compat)
  const calls = {verify: 0, present: 0}, presented = []
  const recovery = historyRecoveryV2(lock, {
    positions: reader,
    aspect: 3 / 2,
    async verify(data, ref) { calls.verify++; return verify ? verify(data, ref) : verifyProof(data, ref) },
    async present(picture) { calls.present++; presented.push(picture); return present ? present(picture) : paintV2(picture) }
  })
  return {
    ...f, lock, base, previous, positions: reader, recovery, calls, presented,
    older: {ref: olderRef, moment: olderMoment, fingerprint: olderFp, row: olderRow},
    newer: {ref: newerRef, moment: newerMoment, fingerprint: newerFp, row: newerRow},
    slot: {ref: slotRef, moment: slotMoment},
    undo: {ref: undoRef, moment: undoMoment},
    preReset: {ref: preResetRef, moment: preResetMoment},
    dest: name => join(f.root, name),
    olderChoice: () => recovery.inspect().choices.find(item => item.ref.id === olderRef.id)
  }
}

function failSyncAfterPrimaryRename(t, lock) {
  const primary = join(lock.dir, 'game.json')
  const {renameSync, fsyncSync} = fs
  const state = {renamed: false, failed: false}
  const renameStub = t.mock.method(fs, 'renameSync', (from, to) => {
    const result = renameSync(from, to)
    if (to === primary) state.renamed = true
    return result
  })
  const syncStub = t.mock.method(fs, 'fsyncSync', fd => {
    if (state.renamed && !state.failed) {
      state.failed = true
      throw Error('Interrupted sync after primary rename.')
    }
    return fsyncSync(fd)
  })
  return {state, restore() { renameStub.mock.restore(); syncStub.mock.restore() }}
}

function assertRestoredOlder(f) {
  const state = classifyIndexesV2(f.lock)
  assert.equal(state.paired, true)
  assert.equal(state.writable, true)
  assert.equal(state.journal, false)
  assert.deepEqual(state.previous.index, f.base)
  const next = state.current.index
  assert.equal(next.revision, f.base.revision + 1)
  assert.deepEqual(next.automatic, {fingerprint: f.older.fingerprint, ref: f.older.ref})
  assert.equal(next.histories.length, 2)
  assert.deepEqual(next.histories.find(row => row.fingerprint === f.older.fingerprint), f.older.row)
  assert.deepEqual(next.histories.find(row => row.fingerprint === f.newer.fingerprint), f.newer.row)
  assert.deepEqual(next.slots, f.base.slots)
  assert.deepEqual(next.undo, f.base.undo)
  assert.deepEqual(next.preReset, f.base.preReset)
  const ready = inspectRecoveryV2(f.lock, f.positions)
  assert.equal(ready.reason, 'ready')
  assert.deepEqual(ready.checkpoint.ref, f.older.ref)
  assert.deepEqual(readResumeV2(f.lock, f.positions, ready).payloads, f.older.moment.payloads)
  for (const item of [f.newer, f.slot, f.undo, f.preReset])
    assert.deepEqual(readGeneration(f.lock, item.ref).payloads, item.moment.payloads)
}

test('v2 history recovery selects an older dated current and preserves other history, slots, undo and preReset', async t => {
  const f = unresolvedV2(t)
  const before = f.snapshot()
  const shown = f.recovery.inspect()
  assert.equal(shown.report.reason, 'conflict')
  assert.ok(!shown.report.actions.includes('resume'))
  assert.equal(shown.pending, false)
  assert.equal(shown.choices.length, 2)
  const olderChoice = shown.choices.find(item => item.ref.id === f.older.ref.id)
  const newerChoice = shown.choices.find(item => item.ref.id === f.newer.ref.id)
  assert.ok(olderChoice && newerChoice)
  for (const [choice, item] of [[olderChoice, f.older], [newerChoice, f.newer]]) {
    assert.deepEqual(choice.ref, item.ref)
    assert.equal(choice.fingerprint, item.fingerprint)
    assert.equal(choice.capturedAt, item.moment.capturedAt)
    assert.equal(choice.frameNumber, item.moment.frameNumber)
    assert.equal(choice.activeMs, item.moment.activeMs)
    assert.equal(choice.revision, f.base.revision)
    assert.ok(typeof choice.tag === 'string' && choice.tag.length > 0)
  }
  assert.notEqual(olderChoice.tag, newerChoice.tag)
  assert.ok(olderChoice.capturedAt < newerChoice.capturedAt)
  assert.deepEqual(f.calls, {verify: 0, present: 0})
  assert.deepEqual(f.snapshot(), before)

  const result = await f.recovery.restore({
    choice: olderChoice, destination: f.dest('restored-backup'), confirmed: 'restore-earlier'
  })
  assert.equal(result.outcome, 'completed')
  assert.deepEqual(result.ref, f.older.ref)
  assert.equal(JSON.parse(fs.readFileSync(join(result.backup, 'backup.json'))).kind, 'unverified')
  assert.deepEqual(fs.readFileSync(join(result.backup, 'game', 'game.json')), indexV2Codec.encode(f.base))
  assert.deepEqual(f.calls, {verify: 1, present: 1})
  const picture = f.presented[0]
  assert.equal(picture.frameNumber, f.older.moment.frameNumber)
  assert.equal(picture.frame.width, 240)
  assert.equal(picture.frame.height, 160)
  assert.equal(picture.frame.aspect, 3 / 2)
  const shownFrame = Buffer.from(picture.frame.pixels.buffer, picture.frame.pixels.byteOffset,
    picture.frame.pixels.byteLength)
  assert.equal(checksum(shownFrame), checksum(f.older.moment.payloads.frame))
  assertRestoredOlder(f)
  const after = f.recovery.inspect()
  assert.equal(after.pending, false)
  assert.equal(after.report.reason, 'ready')
})

test('v2 history recovery supports cancellation, backup and rejects verify or backup failures', async t => {
  let verifyOverride = (data, ref) => verifyProof(data, ref)
  const f = unresolvedV2(t, {verify: (data, ref) => verifyOverride(data, ref)})
  const before = f.snapshot()
  const choice = f.olderChoice()

  for (const confirmed of ['cancel', undefined]) {
    const dest = f.dest('cancelled-' + String(confirmed))
    await assert.rejects(() => f.recovery.restore({choice, destination: dest, confirmed}))
    assert.equal(fs.existsSync(dest), false)
  }
  assert.deepEqual(f.calls, {verify: 0, present: 0})
  assert.deepEqual(f.snapshot(), before)

  const copied = f.recovery.backup(f.dest('manual-backup'))
  assert.equal(JSON.parse(fs.readFileSync(join(copied.destination, 'backup.json'))).kind, 'unverified')
  assert.deepEqual(fs.readFileSync(join(copied.destination, 'game', 'game.json')), indexV2Codec.encode(f.base))
  assert.deepEqual(fs.readFileSync(join(copied.destination, 'game', 'generations', f.older.ref.id, 'state.bin')),
    f.older.moment.payloads.state)
  assert.deepEqual(fs.readFileSync(join(copied.destination, 'game', 'generations', f.newer.ref.id, 'state.bin')),
    f.newer.moment.payloads.state)
  assert.deepEqual(f.snapshot(), before)

  const existing = f.dest('existing-backup')
  fs.mkdirSync(existing, {mode: 0o700})
  fs.writeFileSync(join(existing, 'keep.txt'), 'original')
  for (const badDest of [existing, join(f.dir, 'inside-save')]) {
    assert.throws(() => f.recovery.backup(badDest))
    await assert.rejects(() => f.recovery.restore({choice, destination: badDest, confirmed: 'restore-earlier'}))
  }
  assert.equal(fs.readFileSync(join(existing, 'keep.txt'), 'utf8'), 'original')
  assert.equal(fs.existsSync(join(f.lock.dir, 'transition.json')), false)
  assert.equal(f.recovery.inspect().pending, false)
  assert.deepEqual(f.snapshot(), before)

  const badVerifiers = [
    ['undef', () => undefined],
    ['id', (data, ref) => ({...verifyProof(data, ref), id: f.newer.ref.hash})],
    ['frame', (data, ref) => ({id: ref.hash, hashes: {...verifyProof(data, ref).hashes, frame: checksum('bad-frame')}})],
    ['battery', (data, ref) => ({id: ref.hash, hashes: {...verifyProof(data, ref).hashes, battery: checksum('bad-battery')}})],
    ['clock', (data, ref) => ({id: ref.hash, hashes: {...verifyProof(data, ref).hashes, clock: checksum('bad-clock')}})],
    ['throw', () => { throw Error('Trial verification failed.') }]
  ]
  const presentsBefore = f.calls.present
  for (const [label, failVerify] of badVerifiers) {
    verifyOverride = failVerify
    await assert.rejects(() => f.recovery.restore({
      choice, destination: f.dest('bad-verify-' + label), confirmed: 'restore-earlier'
    }))
    assert.equal(f.calls.present, presentsBefore)
    assert.equal(f.recovery.inspect().pending, false)
    assert.deepEqual(f.snapshot(), before)
  }
})

test('v2 history recovery rejects stale choices and mutations between selection and confirmation', async t => {
  const f = unresolvedV2(t)
  const before = f.snapshot()
  const choice = f.olderChoice()

  const badTagDest = f.dest('stale-tag')
  await assert.rejects(() => f.recovery.restore({
    choice: {...choice, tag: 'stale-tag'}, destination: badTagDest, confirmed: 'restore-earlier'
  }))
  assert.equal(fs.existsSync(badTagDest), false)
  assert.deepEqual(f.calls, {verify: 0, present: 0})
  assert.deepEqual(f.snapshot(), before)

  const edited = structuredClone(f.base)
  edited.revision++
  edited.slots[3].name = 'Changed'
  fs.writeFileSync(join(f.lock.dir, 'game.previous.json'), indexV2Codec.encode(f.base), {mode: 0o600})
  fs.writeFileSync(join(f.lock.dir, 'game.json'), indexV2Codec.encode(edited), {mode: 0o600})
  const afterIndexEdit = f.snapshot()
  const editedDest = f.dest('mutated-index')
  await assert.rejects(() => f.recovery.restore({choice, destination: editedDest, confirmed: 'restore-earlier'}))
  assert.equal(fs.existsSync(editedDest), false)
  assert.deepEqual(f.calls, {verify: 0, present: 0})
  assert.deepEqual(f.snapshot(), afterIndexEdit)

  const damaged = unresolvedV2(t)
  const choiceBeforeDamage = damaged.olderChoice()
  fs.unlinkSync(join(damaged.lock.dir, 'generations', damaged.older.ref.id, 'state.bin'))
  const afterDamage = damaged.snapshot()
  const damagedDest = damaged.dest('mutated-generation')
  await assert.rejects(() => damaged.recovery.restore({
    choice: choiceBeforeDamage, destination: damagedDest, confirmed: 'restore-earlier'
  }))
  assert.equal(fs.existsSync(damagedDest), false)
  assert.deepEqual(damaged.calls, {verify: 0, present: 0})
  assert.deepEqual(damaged.snapshot(), afterDamage)

  let racedSnapshot
  const raced = unresolvedV2(t, {
    async verify(data, ref) {
      const changed = structuredClone(raced.base)
      changed.revision++
      changed.slots[3].name = 'Raced'
      fs.writeFileSync(join(raced.lock.dir, 'game.previous.json'), indexV2Codec.encode(raced.base), {mode: 0o600})
      fs.writeFileSync(join(raced.lock.dir, 'game.json'), indexV2Codec.encode(changed), {mode: 0o600})
      racedSnapshot = raced.snapshot()
      return verifyProof(data, ref)
    }
  })
  await assert.rejects(() => raced.recovery.restore({
    choice: raced.olderChoice(), destination: raced.dest('raced-verify'), confirmed: 'restore-earlier'
  }))
  assert.equal(fs.existsSync(join(raced.lock.dir, 'transition.json')), false)
  assert.deepEqual(raced.snapshot(), racedSnapshot)
})

test('v2 history recovery rejects bad or unconfirmed presentation frames', async t => {
  let alterPresent = () => {}
  const f = unresolvedV2(t, {present(picture) { const proof = paintV2(picture); alterPresent(proof); return proof }})
  const before = f.snapshot()
  const choice = f.olderChoice()
  const badFrames = [
    ({pending}) => {
      const pixels = pending.frame.pixels.slice()
      pixels[0] ^= 1
      pending.frame = {...pending.frame, pixels}
    },
    ({pending}) => { pending.frameNumber++ },
    ({pending}) => { pending.frame = {...pending.frame, aspect: 1} },
    ({receipt}) => { receipt.accepts = false },
    ({receipt}) => { receipt.submitted = false },
    ({receipt}) => { receipt.tiny = true },
    ({receipt}) => { receipt.ticket++ },
    () => { throw Error('Display disconnected.') }
  ]
  for (const [i, alter] of badFrames.entries()) {
    alterPresent = alter
    await assert.rejects(() => f.recovery.restore({
      choice, destination: f.dest('bad-frame-' + i), confirmed: 'restore-earlier'
    }))
    assert.equal(fs.existsSync(join(f.lock.dir, 'transition.json')), false)
    assert.equal(f.recovery.inspect().pending, false)
    assert.equal(f.recovery.inspect().report.reason, 'conflict')
    assert.deepEqual(f.snapshot(), before)
  }
})

test('v2 history recovery retries twice after fsync failure post-rename and preserves conflicting evidence', async t => {
  const f = unresolvedV2(t)
  const choice = f.olderChoice()
  const fault = failSyncAfterPrimaryRename(t, f.lock)
  let first
  try {
    first = await f.recovery.restore({choice, destination: f.dest('retry-backup'), confirmed: 'restore-earlier'})
  } finally { fault.restore() }
  assert.equal(fault.state.renamed, true)
  assert.equal(fault.state.failed, true)
  assert.equal(first.outcome, 'uncertain')
  assert.ok(first.backup && fs.existsSync(join(first.backup, 'backup.json')))
  assert.equal(fs.existsSync(join(f.lock.dir, 'transition.json')), true)
  const pendingView = f.recovery.inspect()
  assert.equal(pendingView.pending, true)
  assert.equal(pendingView.report.reason, 'uncertain')
  assert.deepEqual(pendingView.choices, [])

  const blockedDest = f.dest('while-pending')
  await assert.rejects(() => f.recovery.restore({choice, destination: blockedDest, confirmed: 'restore-earlier'}))
  assert.equal(fs.existsSync(blockedDest), false)
  assert.deepEqual(f.calls, {verify: 1, present: 1})

  const retried1 = await f.recovery.retry()
  assert.equal(retried1.outcome, 'completed')
  assert.deepEqual(retried1.ref, f.older.ref)
  assert.equal(retried1.backup, first.backup)
  assert.equal(fs.existsSync(join(f.lock.dir, 'transition.json')), false)
  assert.equal(f.recovery.inspect().pending, false)
  assertRestoredOlder(f)

  const settled = snapshot(f.lock.dir)
  const retried2 = await f.recovery.retry()
  assert.deepEqual(retried2, retried1)
  assert.deepEqual(snapshot(f.lock.dir), settled)
  assert.deepEqual(f.calls, {verify: 1, present: 1})
  f.lock.close()

  for (const kind of ['journal', 'primary', 'previous', 'generation']) {
    const c = unresolvedV2(t)
    const cut = failSyncAfterPrimaryRename(t, c.lock)
    let uncertain
    try {
      uncertain = await c.recovery.restore({
        choice: c.olderChoice(), destination: c.dest('conflict-' + kind), confirmed: 'restore-earlier'
      })
    } finally { cut.restore() }
    assert.equal(uncertain.outcome, 'uncertain')
    const path = {
      journal: join(c.lock.dir, 'transition.json'),
      primary: join(c.lock.dir, 'game.json'),
      previous: join(c.lock.dir, 'game.previous.json'),
      generation: join(c.lock.dir, 'generations', c.older.ref.id, 'clock.bin')
    }[kind]
    const original = fs.readFileSync(path)
    if (kind === 'journal') {
      const {record} = JSON.parse(original)
      record.operation = record.operation === 'load' ? 'undo' : 'load'
      fs.writeFileSync(path, JSON.stringify({record, checksum: checksum(JSON.stringify(record))}))
    } else if (kind === 'primary' || kind === 'previous') {
      const decoded = indexV2Codec.decode(original, game)
      fs.writeFileSync(path, indexV2Codec.encode({...decoded, undo: null}))
    } else fs.writeFileSync(path, 'bad')

    const evidence = snapshot(c.lock.dir)
    for (let pass = 0; pass < 2; pass++)
      assert.equal((await c.recovery.retry()).outcome, 'uncertain', kind + ' pass ' + pass)
    assert.equal(c.recovery.inspect().pending, true)
    assert.deepEqual(c.calls, {verify: 1, present: 1})
    assert.deepEqual(snapshot(c.lock.dir), evidence)

    fs.writeFileSync(path, original)
    const done = await c.recovery.retry()
    assert.equal(done.outcome, 'completed', kind)
    assert.deepEqual(done.ref, c.older.ref)
    assert.equal(done.backup, uncertain.backup)
    assert.equal(c.recovery.inspect().pending, false)
    assert.equal(fs.existsSync(join(c.lock.dir, 'transition.json')), false)
    c.lock.close()
  }
})

test('v2 history recovery with no authoritative index permits inspection and backup only', async t => {
  const f = unresolvedV2(t)
  const choice = f.olderChoice()
  fs.unlinkSync(join(f.lock.dir, 'game.json'))
  fs.truncateSync(join(f.lock.dir, 'game.previous.json'), 0)
  const before = f.snapshot()

  const shown = f.recovery.inspect()
  assert.equal(shown.report.reason, 'lost-indexes')
  assert.deepEqual(shown.report.actions, ['inspect', 'copy'])
  assert.deepEqual(shown.choices, [])
  assert.equal(shown.pending, false)

  const blocked = f.dest('no-index-restore')
  await assert.rejects(() => f.recovery.restore({choice, destination: blocked, confirmed: 'restore-earlier'}))
  assert.equal(fs.existsSync(blocked), false)
  assert.deepEqual(f.calls, {verify: 0, present: 0})
  assert.deepEqual(f.snapshot(), before)

  const salvaged = f.recovery.backup(f.dest('lost-index-backup'))
  assert.equal(JSON.parse(fs.readFileSync(join(salvaged.destination, 'backup.json'))).kind, 'unverified')
  assert.deepEqual(fs.readFileSync(join(salvaged.destination, 'game', 'generations', f.older.ref.id, 'state.bin')),
    f.older.moment.payloads.state)
  assert.deepEqual(fs.readFileSync(join(salvaged.destination, 'game', 'generations', f.newer.ref.id, 'state.bin')),
    f.newer.moment.payloads.state)
  assert.deepEqual(f.snapshot(), before)
})

async function portableFixture(t, rom = cartridgeRom('sram')) {
  const io = storageFixture(t)
  const root = fs.realpathSync(io.dir)
  fs.chmodSync(root,0o700)
  const game = {system:'gba',digest:checksum(rom)}
  const dest = name => join(io.root,name)
  const path = dest('fixture.gba')
  fs.writeFileSync(path,rom)
  const positions = positionReader(expectedBuild)
  const lease = await openWriter(root)
  t.after(() => lease.close({abandon:true}))
  const [lock] = lease.claim({games:[game]}).sessions.values()
  const player = mgba.open(rom)
  let earlier, moment
  try {
    for (let i=0; i<16; i++) player.step()
    earlier = captureMoment(player,{frameNumber:16,activeMs:268,capturedAt:1700000000000})
    for (let i=0; i<4; i++) player.step(['a'])
    moment = captureMoment(player,{frameNumber:20,activeMs:335,capturedAt:1700000000067})
  } finally { player.close() }
  async function save(snapshot) {
    const writer = saveWriterV2(lock,{positions,compress:true})
    await writer.submit({...writer.status(),sequence:1,kind:'manual',snapshot})
    return classifyIndexesV2(lock).current.index
  }
  const first = await save(earlier)
  const pin = first.automatic.ref
  const pins = {undo:pin,preReset:pin,pins:[pin],slots:[null,null,null,{name:'Keep',locked:true,ref:pin}]}
  publishIndexV2(lock,first,{...first,revision:first.revision+1,...pins})
  const index = await save(moment)
  const file = name => join(lock.dir,'generations',index.automatic.ref.id,name)
  const owner = (options = {}) => historyRecoveryV2(lock,{positions,aspect:3/2,readRom:() => rom,
    trial:trialService(runTrial),present:paintV2,...options})
  return {...io,root,game,path,rom,lock,lease,index,pins,positions,moment,dest,file,owner}
}

test('passive cartridge inspection requires the unshared automatic save in both indexes',async t => {
  const f = await portableFixture(t)
  const previous = classifyIndexesV2(f.lock).previous.index
  const request = {dir:f.lock.dir,index:f.index,previous,row:{game:f.game},positions:f.positions}
  const inspect = changes => inspectOrphanV2({...request,...changes})
  const reader = libraryPreviewV2(inspectIndexesV2,f.positions,{inspectCartridge:inspectOrphanV2})
  const preview = () => reader.read({root:f.root,row:{game:f.game,path:f.path}})
  assert.equal(preview().action,'Resume')
  assert.equal(inspect(),false)
  fs.unlinkSync(f.file('state.bin'))
  const before = f.snapshot()
  assert.equal(inspect(),true)
  assert.equal(preview().action,'Adopt save')
  assert.equal(inspect({positions:positionReader(expectedBuild,() => [])}),false)
  assert.equal(inspect({row:{game}}),false)
  assert.deepEqual(f.snapshot(),before)

  for (const [key,name] of [['index','game.json'],['previous','game.previous.json']]) {
    const path = join(f.lock.dir,name)
    const shared = {...request[key],pins:[f.index.automatic.ref]}
    fs.writeFileSync(path,indexV2Codec.encode(shared))
    assert.equal(inspect({[key]:shared}),false)
    assert.equal(inspect(),false)
    fs.writeFileSync(path,indexV2Codec.encode(request[key]))
  }
  fs.truncateSync(f.file('frame.bin'),1)
  assert.equal(inspect(),false)
  fs.unlinkSync(f.file('frame.bin'))
  assert.equal(inspect(),true)
  fs.writeFileSync(f.file('unknown'),'extra',{mode:0o600})
  assert.equal(inspect(),false)
  fs.unlinkSync(f.file('unknown'))
  const battery = Buffer.from(f.moment.payloads.battery)
  battery[0] ^= 1
  fs.writeFileSync(f.file('battery.srm'),battery)
  assert.equal(inspect(),false)
  assert.equal(preview().action,'Recover')
})

test('passive cartridge inspection rejects a required clock even if the clock file is missing',async t => {
  const f = await portableFixture(t,clockRom())
  const previous = classifyIndexesV2(f.lock).previous.index
  fs.unlinkSync(f.file('state.bin'))
  fs.unlinkSync(f.file('clock.bin'))
  assert.equal(inspectOrphanV2({dir:f.lock.dir,index:f.index,previous,row:{game:f.game},positions:f.positions}),false)
})

test('a confirmed restart from the library routes back to the exact published game and releases its lock',async t => {
  const f = await portableFixture(t)
  const {root,game,path} = f
  const catalog = await editCatalogV2(f.lease,data => {
    data.entries.push(libraryEntryV2(game,path,1,{ordinal:1}))
  })
  f.lease.close()
  const systems = createRegistry([loadCandidateAdapter().descriptor])
  const page = candidateLibrary({root,catalog,system:'gba'})
  t.after(() => page.close())
  await page.ready
  const key = name => page.handle({type:'ui',key:{name}})
  assert.equal(page.model.items[0].action,'Resume')
  await key('right')
  const backups = page.model.items.findIndex(item => item.target === 'backups')
  assert.ok(backups > 0)
  for (let n=0;n<backups;n++) await key('down')
  await key('return')
  await key('end')
  assert.equal(page.model.items[page.model.selected].id,'reset')
  await key('return')
  await key('down')
  await key('return')
  await key('down')
  const intent = await key('return')
  assert.equal(intent.command.copyTo,1)
  let opened, paints = 0
  const nav = navigation({root,context:() => ({}),open:async request => {
    opened = request
    return {screen:'open'}
  },pages:{positions:{systems,run:candidateTrial,present(picture) { paints++; return paintV2(picture) }}}})
  t.after(() => nav.dispose())
  await nav.route(intent,page)
  assert.equal(paints,1)
  assert.equal(opened.id,'gba:'+game.digest)
  const check = await openWriter(root)
  try {
    const [lock] = check.claim({games:[game]}).sessions.values()
    const index = classifyIndexesV2(lock).current.index
    assert.equal(opened.revision,index.revision)
    assert.deepEqual(opened.ref,index.automatic.ref)
    assert.deepEqual(index.preReset,f.index.automatic.ref)
    assert.deepEqual(index.slots[0].ref,f.index.preReset)
    assert.deepEqual(index.undo,f.index.undo)
  } finally { check.close() }
})

test('candidate adopts an orphan on a copy, saves in-game and reopens with the new bytes and all pins',async t => {
  const f = await portableFixture(t)
  const {game,path,root,rom,pins} = f
  fs.unlinkSync(f.file('state.bin'))
  fs.unlinkSync(f.file('frame.bin'))
  f.lease.close()
  const before = f.snapshot()
  const systems = createRegistry([loadCandidateAdapter().descriptor])
  let shown, trials = 0
  const page = await candidateRecovery({root,entry:{game,path},systems,
    run(request) {
      assert.equal(request.ticket.kind,'adopt')
      assert.deepEqual(request.input.battery,f.moment.payloads.battery)
      assert.deepEqual(request.input.ref,f.index.automatic.ref)
      trials++
      return candidateTrial(request)
    },
    present(picture) { shown = Buffer.from(picture.frame.pixels.buffer); return paintV2(picture) }})
  t.after(() => page.close())
  const key = (view,name) => view.handle({type:'ui',key:{name}})
  const select = (view,id) => {
    const i = view.model.items.findIndex(item => item.id === id)
    assert.ok(i >= 0, id)
    assert.equal(view.model.items[view.model.selected].id,'cancel')
    for (let n=0; n<i; n++) key(view,'down')
    return key(view,'return')
  }
  async function review(view,name) {
    const field = select(view,'adopt')
    await field.handle({type:'paste',text:f.dest(name)})
    const start = await key(field,'return')
    assert.match(start.model.consequence,/sram.*32768 bytes.*Clock none/)
    const prompt = await select(start,'accept')
    assert.match(prompt.model.consequence,/last in-game save/)
    assert.deepEqual(f.snapshot(),before)
    assert.equal(shown,undefined)
    return prompt
  }
  const cancelled = await select(await review(page,'cancel'),'cancel')
  assert.deepEqual(f.snapshot(),before)
  const done = await select(await review(cancelled,'adopt'),'accept')
  assert.equal(done.recovered,true)
  assert.equal(trials,2)
  const original = join(done.backup,'game','generations',f.index.automatic.ref.id,'battery.srm')
  assert.deepEqual(fs.readFileSync(original),f.moment.payloads.battery)
  assert.deepEqual(readBackup(join(done.backup,'incoming')).battery,f.moment.payloads.battery)
  assert.deepEqual(fs.readFileSync(join(done.backup,'game','game.json')),indexV2Codec.encode(f.index))
  const positions = positionReader(candidateBuild)
  let changed
  for (let pass=0; pass<2; pass++) {
    const lease = await openWriter(root)
    try {
      const [lock] = lease.claim({games:[game]}).sessions.values()
      const {current,previous} = classifyIndexesV2(lock)
      if (!pass) assert.deepEqual(previous.bytes,current.bytes)
      for (const [name,value] of Object.entries(pins)) assert.deepEqual(current.index[name],value)
      const data = positions.read(lock.dir,current.index)
      const player = openCandidateAdapter(boundaryIdentity(game,candidateBuild),rom)
      try {
        const picture = player.restore(generationSnapshot(data,data.ref))
        if (pass) {
          assert.deepEqual(player.readMemory(),changed.payloads.battery)
          assert.deepEqual(data.payloads.frame,changed.payloads.frame)
        } else {
          assert.deepEqual(data.ref,done.ref)
          assert.deepEqual(Buffer.from(picture.pixels.buffer),shown)
          assert.equal(player.readMemory()[1],0x3c)
          for (let i=0; i<4; i++) player.step(['start'])
          changed = captureMoment(player,{frameNumber:data.manifest.frameNumber+4,activeMs:67,capturedAt:Date.now()})
          assert.equal(changed.payloads.battery[1],0x18)
          const writer = saveWriterV2(lock,{positions})
          const result = await writer.submit({...writer.status(),kind:'manual',sequence:1,snapshot:changed})
          assert.equal(result.outcome,'committed')
          assert.equal(result.cleanup,'complete')
        }
      } finally { player.close() }
    } finally { lease.close() }
  }
  assert.deepEqual(fs.readFileSync(original),f.moment.payloads.battery)
  assert.deepEqual(readBackup(join(done.backup,'incoming')).battery,f.moment.payloads.battery)
  assert.equal(fs.existsSync(f.file('battery.srm')),false)
})

test('v2 export reads the active save after resolving conflicting histories',async t => {
  const f = await portableFixture(t)
  const prior = join(f.lock.dir,'game.previous.json')
  const previous = classifyIndexesV2(f.lock).previous.index
  const newer = positionReader(v2NewerBuild,v2Compat)
  const current = prepareGenerationV2({...f.moment,build:v2NewerBuild},false,f.game,newer)(f.lock)
  const row = {fingerprint:fingerprintId(v2NewerBuild),current,previous:null}
  const histories = [...previous.histories,row]
  fs.writeFileSync(prior,indexV2Codec.encode({...previous,histories,automatic:'unresolved'}))
  const owner = f.owner()
  const {report,portable} = owner.inspect()
  assert.equal(report.reason,'ready')
  assert.equal(portable.kind,'checkpoint')
  const copy = owner.exportSave({choice:portable,kind:'cartridge',destination:f.dest('copy'),confirmed:'export'})
  assert.deepEqual(readBackup(copy.destination).battery,f.moment.payloads.battery)
  assert.equal(classifyIndexesV2(f.lock).cleanable,false)
})

test('v2 a separate damaged manual slot leaves the complete clock checkpoint exportable',async t => {
  const f = await portableFixture(t,clockRom())
  const ref = prepareGenerationV2(f.moment,false,f.game,f.positions)(f.lock)
  const next = {...f.index,revision:f.index.revision+1,slots:f.index.slots.with(0,{ref,name:'Later',locked:false})}
  publishIndexV2(f.lock,f.index,next)
  fs.unlinkSync(join(f.lock.dir,'generations',ref.id,'state.bin'))
  const before = f.snapshot()
  const owner = f.owner()
  const {report,portable:choice} = owner.inspect()
  assert.equal(report.reason,'ready')
  const copy = owner.exportSave({choice,kind:'checkpoint',destination:f.dest('intact'),confirmed:'export'})
  assert.deepEqual(readBackup(copy.destination).payloads,f.moment.payloads)
  assert.deepEqual(f.snapshot(),before)
})

test('v2 a stale recovery page cannot copy an unknown file after the owner closes',async t => {
  const f = await portableFixture(t)
  const source = f.dest('raw.srm'), destination = f.dest('stale')
  fs.writeFileSync(source,f.moment.payloads.battery,{mode:0o600})
  const owner = f.owner()
  f.lease.close()
  assert.throws(() => owner.copyUnknown({source,destination,confirmed:'copy'}))
  assert.equal(fs.existsSync(destination),false)
})

test('v2 export verifies stored bytes, refuses replacements and offers a complete clock checkpoint',async t => {
  for (const rom of [clockRom(),cartridgeRom('sram')]) {
    const f = await portableFixture(t,rom)
    const owner = f.owner()
    const before = f.snapshot()
    const {portable:choice} = owner.inspect()
    const save = kind => owner.exportSave({choice,kind,destination:f.dest(kind),confirmed:'export'})
    const raw = save('cartridge')
    if (choice.clock !== 'none') {
      assert.deepEqual(raw.actions,['checkpoint','cancel'])
      assert.equal(fs.existsSync(f.dest('cartridge')),false)
    } else {
      assert.equal(raw.bytes,32768)
      assert.deepEqual(readBackup(raw.destination).battery,f.moment.payloads.battery)
      assert.throws(() => save('cartridge'),/fresh/)
    }
    const full = save('checkpoint')
    const copy = readBackup(full.destination)
    assert.equal(full.bytes,Object.values(copy.manifest.payloads).reduce((sum,p) => sum+p.stored,0))
    assert.deepEqual(copy.payloads,f.moment.payloads)
    assert.throws(() => save('checkpoint'),/fresh/)
    assert.deepEqual(f.snapshot(),before)
    if (choice.clock !== 'none') {
      fs.unlinkSync(f.file('clock.bin'))
      assert.ok(!owner.inspect().portable)
      assert.throws(() => save('checkpoint'))
      fs.unlinkSync(f.file('state.bin'))
      assert.ok(!owner.inspect().portable)
    }
  }
})

test('v2 cartridge import binds the source, verified backup, trial and both displayed indexes',async t => {
  const f = await portableFixture(t)
  let altered, calls = 0
  const owner = f.owner({trial:trialService(async request => {
    calls++
    const reply = await runTrial(request)
    altered?.(reply.result)
    return reply
  })})
  const {portable:choice} = owner.inspect()
  const source = owner.exportSave({choice,kind:'cartridge',destination:f.dest('source'),confirmed:'export'}).destination
  const input = owner.incoming(choice,source)
  const prepare = (name,changes) => owner.prepare({choice,input,destination:f.dest(name),confirmed:'trial',...changes})
  const raw = join(source,'battery.srm')
  const other = Buffer.from(f.rom)
  other[other.length-1] ^= 1
  const foreign = await portableFixture(t,other)
  const wrong = foreign.owner()
  const exported = wrong.exportSave({choice:wrong.inspect().portable,kind:'cartridge',
    destination:foreign.dest('wrong'),confirmed:'export'})
  const before = f.snapshot()
  for (const path of [raw,exported.destination]) {
    const unknown = owner.incoming(choice,path)
    assert.deepEqual(unknown.actions,['copy','cancel'])
    await assert.rejects(prepare('denied',{input:unknown}))
  }
  const copied = owner.copyUnknown({source:raw,destination:f.dest('unknown'),confirmed:'copy'})
  assert.equal(copied.verified,false)
  assert.deepEqual(fs.readFileSync(join(copied.destination,'unverified.srm')),f.moment.payloads.battery)
  await assert.rejects(prepare('no',{confirmed:'cancel'}))
  await assert.rejects(prepare('source'))
  assert.equal(calls,0)
  const previous = join(f.lock.dir,'game.previous.json')
  const pair = classifyIndexesV2(f.lock)
  const edit = () => fs.writeFileSync(previous,indexV2Codec.encode({...pair.previous.index,undo:null}))
  edit()
  await assert.rejects(prepare('stale'))
  assert.equal(calls,0)
  fs.writeFileSync(previous,pair.previous.bytes)
  altered = result => { result.seeded = checksum('wrong bytes') }
  await assert.rejects(prepare('bad-readback'))
  altered = result => {
    result.snapshot.payloads.battery[0] ^= 1
    result.snapshot.hashes.battery = checksum(result.snapshot.payloads.battery)
  }
  await assert.rejects(prepare('bad-memory'))
  altered = undefined
  const copy = await prepare('copy')
  fs.writeFileSync(join(copy.backup,'incoming/battery.srm'),'edited')
  await assert.rejects(owner.adopt('adopt'))
  await prepare('change')
  fs.writeFileSync(raw,'edited')
  await assert.rejects(owner.adopt('adopt'))
  fs.writeFileSync(raw,f.moment.payloads.battery)
  await prepare('race')
  edit()
  await assert.rejects(owner.adopt('adopt'))
  fs.writeFileSync(previous,pair.previous.bytes)
  await prepare('cancel')
  await assert.rejects(owner.adopt('cancel'))
  await assert.rejects(owner.adopt('adopt'))
  assert.deepEqual(f.snapshot(),before)
  const ready = await prepare('confirmed')
  const result = await owner.adopt('adopt')
  assert.equal(result.outcome,'completed')
  assert.deepEqual(await owner.retry(),result)
  const next = classifyIndexesV2(f.lock)
  assert.deepEqual(next.current.index.fallback,f.index.automatic)
  assert.deepEqual(next.previous.index,f.index)
  assert.deepEqual(fs.readFileSync(join(ready.backup,'game/game.previous.json')),pair.previous.bytes)
  assert.deepEqual(readBackup(source).battery,f.moment.payloads.battery)
})

test('v2 portable choices reject conflicting complete saves and any second use of the missing state',async t => {
  const f = await portableFixture(t)
  const owner = f.owner()
  const {portable:choice} = owner.inspect()
  const primary = join(f.lock.dir,'game.json')
  const manifest = f.file('manifest.json')
  const bytes = fs.readFileSync(manifest)
  const original = JSON.parse(bytes).record
  const denied = () => {
    assert.ok(!owner.inspect().portable)
    assert.throws(() => owner.exportSave({choice,kind:'checkpoint',destination:f.dest('unsafe'),confirmed:'export'}))
  }
  for (const [part,offset,file] of [['battery',1,'battery.srm'],['state',8,'state.bin'],['frame',3,'frame.bin']]) {
    const stored = fs.readFileSync(f.file(file))
    const payload = Buffer.from(f.moment.payloads[part])
    payload[offset] ^= 1
    const changed = structuredClone(original)
    changed.payloads[part] = {encoding:'raw',stored:payload.length,decoded:payload.length,hash:checksum(payload)}
    const record = encodeRecord(changed)
    fs.writeFileSync(f.file(file),payload)
    fs.writeFileSync(manifest,record)
    const index = structuredClone(f.index)
    index.automatic.ref.hash = index.histories[0].current.hash = checksum(record)
    fs.writeFileSync(primary,indexV2Codec.encode(index))
    denied()
    fs.writeFileSync(f.file(file),stored)
    fs.writeFileSync(manifest,bytes)
    fs.writeFileSync(primary,indexV2Codec.encode(f.index))
  }
  fs.unlinkSync(f.file('state.bin'))
  const {portable:orphan} = owner.inspect()
  assert.equal(orphan.orphan,true)
  const blocked = f.owner({positions:positionReader(expectedBuild,() => [])})
  assert.ok(!blocked.inspect().portable)
  const ref = f.index.automatic.ref
  for (const patch of [{undo:ref},{preReset:ref},{pins:[ref]},
    {slots:[null,null,null,{name:'Locked',ref,locked:true}]}]) {
    fs.writeFileSync(primary,indexV2Codec.encode({...f.index,...patch}))
    denied()
  }
  fs.writeFileSync(primary,indexV2Codec.encode(f.index))
  const other = join(f.lock.dir,'generations',f.pins.undo.id,'state.bin')
  fs.truncateSync(other,1)
  denied()
  await assert.rejects(owner.prepare({choice:orphan,destination:f.dest('unsafe'),confirmed:'trial'}))
  assert.equal(fs.existsSync(f.dest('unsafe')),false)
})

test('v2 rejects a false first picture and a changed backup during paint',async t => {
  const f = await portableFixture(t)
  fs.unlinkSync(f.file('state.bin'))
  for (const name of ['wrong-picture','bad-backup']) {
    const destination = f.dest(name)
    const owner = f.owner({present(picture) {
      if (name === 'wrong-picture') picture.frame.pixels[0] ^= 1
      else fs.writeFileSync(join(destination,'game/game.json'),'changed')
      return paintV2(picture)
    }})
    const choice = owner.inspect().portable
    await owner.prepare({choice,destination,confirmed:'trial'})
    await assert.rejects(owner.adopt('adopt'))
    assert.deepEqual(classifyIndexesV2(f.lock).current.index,f.index)
    assert.equal(fs.existsSync(join(f.lock.dir,'transition.json')),false)
  }
})

for (const [operation,build] of [['adopt',expectedBuild],['import',expectedBuild],['adopt',candidateBuild]]) {
  test(`v2 interrupted ${operation} from ABI ${build.abi} replays only on compatible builds`,async t => {
    const f = await portableFixture(t)
    if (operation === 'adopt') fs.unlinkSync(f.file('state.bin'))
    const positions = positionReader(candidateBuild)
    const owner = build === expectedBuild ? f.owner() : f.owner({positions,
      trial:trialService(candidateTrial,undefined,undefined,createRegistry([loadCandidateAdapter().descriptor]))})
    const choice = owner.inspect().portable
    let input
    if (operation === 'import') {
      const copy = owner.exportSave({choice,kind:'cartridge',destination:f.dest('source'),confirmed:'export'})
      input = owner.incoming(choice,copy.destination)
    }
    await owner.prepare({choice,input,destination:f.dest('copy'),confirmed:'trial'})
    const fault = failSyncAfterPrimaryRename(t,f.lock)
    try { assert.equal((await owner.adopt('adopt')).outcome,'uncertain') }
    finally { fault.restore() }
    assert.equal(fault.state.failed,true)
    f.lease.close({abandon:true})
    const lease = await openWriter(f.root)
    try {
      const [lock] = lease.claim({games:[f.game]}).sessions.values()
      const committed = classifyIndexesV2(lock).current.index
      assert.equal(committed.automatic.fingerprint,fingerprintId(build))
      if (build === candidateBuild) {
        const before = snapshot(lock.dir)
        assert.throws(() => resolveTransitionV2(lock,undefined,f.positions),{code:'EINCOMPATIBLE'})
        assert.deepEqual(snapshot(lock.dir),before)
      }
      const result = resolveTransitionV2(lock,undefined,positions)
      assert.equal(result.operation,operation)
      assert.equal(result.outcome,'completed')
      assert.deepEqual(result.index,committed)
      assert.deepEqual(classifyIndexesV2(lock).previous.index,operation === 'adopt' ? committed : f.index)
      assert.equal(resolveTransitionV2(lock,undefined,positions).outcome,'none')
    } finally { lease.close({abandon:true}) }
  })
}

test('v2 adoption resumes after retiring the orphan with a damaged independent slot',async t => {
  const f = await portableFixture(t)
  const slot = prepareGenerationV2(f.moment,false,f.game,f.positions)(f.lock)
  const other = positionReader(v2NewerBuild,v2Compat)
  const legacy = prepareGenerationV2({...f.moment,build:v2NewerBuild},false,f.game,other)(f.lock)
  const slots = f.index.slots.with(0,{ref:slot,name:'Damaged',locked:true})
    .with(1,{ref:legacy,name:'Other build',locked:true})
  publishIndexV2(f.lock,f.index,{...f.index,revision:f.index.revision+1,slots})
  const damaged = join(f.lock.dir,'generations',slot.id,'state.bin')
  fs.writeFileSync(damaged,'damaged')
  fs.unlinkSync(f.file('state.bin'))
  const owner = f.owner()
  const choice = owner.inspect().portable
  assert.equal(choice.orphan,true)
  const destination = f.dest('archived')
  await owner.prepare({choice,destination,confirmed:'trial'})
  const journal = join(f.lock.dir,'transition.json')
  const unlink = fs.unlinkSync
  const cut = t.mock.method(fs,'unlinkSync',path => {
    if (path === journal) throw Error('Interrupted before journal removal')
    return unlink(path)
  })
  try { assert.equal((await owner.adopt('adopt')).outcome,'uncertain') }
  finally { cut.mock.restore() }
  const {id,hash} = f.index.automatic.ref
  const battery = join(f.lock.dir,'generations','.retired-'+id+'-'+hash,'battery.srm')
  assert.deepEqual(fs.readFileSync(battery),f.moment.payloads.battery)
  f.lease.close({abandon:true})
  const lease = await openWriter(f.root)
  try {
    const [lock] = lease.claim({games:[f.game]}).sessions.values()
    const replay = () => resolveTransitionV2(lock,undefined,f.positions)
    fs.writeFileSync(damaged,'different')
    assert.throws(replay,/Damaged slot changed/)
    fs.writeFileSync(damaged,'damaged')
    fs.writeFileSync(battery,'changed')
    assert.throws(replay)
    assert.ok(fs.existsSync(journal))
    fs.writeFileSync(battery,f.moment.payloads.battery)
    const result = replay()
    assert.equal(result.outcome,'completed')
    assert.deepEqual(result.index.slots,slots)
    assert.equal(fs.readFileSync(damaged,'utf8'),'damaged')
    assert.deepEqual(readGeneration(lock,legacy).manifest.build,v2NewerBuild)
    assert.deepEqual(readBackup(join(destination,'incoming')).battery,f.moment.payloads.battery)
    assert.equal(replay().outcome,'none')
  } finally { lease.close({abandon:true}) }
})

test('v2 cartridge recovery preserves earlier autosaves when the latest checkpoint loses its state',async t => {
  const f = await portableFixture(t)
  const writer = saveWriterV2(f.lock,{positions:f.positions})
  for (const sequence of [1,2])
    await writer.submit({...writer.status(),sequence,kind:'autosave',snapshot:{...f.moment,activeMs:sequence*10000}})
  const base = classifyIndexesV2(f.lock).current.index
  assert.deepEqual(base.autosaves[0],base.automatic)
  fs.unlinkSync(join(f.lock.dir,'generations',base.automatic.ref.id,'state.bin'))
  const owner = f.owner()
  const choice = owner.inspect().portable
  assert.equal(choice.orphan,true)
  await owner.prepare({choice,destination:f.dest('copy'),confirmed:'trial'})
  assert.equal((await owner.adopt('adopt')).outcome,'completed')
  const state = classifyIndexesV2(f.lock)
  assert.deepEqual(state.current.index,state.previous.index)
  assert.deepEqual(state.current.index.autosaves,base.autosaves.slice(1))
  assert.deepEqual(f.positions.read(f.lock.dir,state.current.index,'autosave:1').payloads,f.moment.payloads)
  for (const [name,value] of Object.entries(f.pins)) assert.deepEqual(state.current.index[name],value)
})

test('v2 interrupted adoption checks the orphan and the journal, then reopens exactly once',async t => {
  for (const cut of ['before','after','mirror']) {
    const f = await portableFixture(t)
    fs.unlinkSync(f.file('state.bin'))
    const owner = f.owner()
    const choice = owner.inspect().portable
    await owner.prepare({choice,destination:f.dest('copy'),confirmed:'trial'})
    const rename = fs.renameSync
    let installed = false
    const fault = t.mock.method(fs,'renameSync',(from,to) => {
      if (to === join(f.lock.dir,'game.json')) {
        if (cut === 'before') throw Error('Interrupted')
        installed = true
        rename(from,to)
        if (cut === 'after') throw Error('Interrupted')
        return
      }
      rename(from,to)
      if (installed && to === join(f.lock.dir,'game.previous.json')) throw Error('Interrupted')
    })
    try { assert.equal((await owner.adopt('adopt')).outcome,'uncertain') }
    finally { fault.mock.restore() }
    f.lease.close({abandon:true})
    const lease = await openWriter(f.root)
    try {
      const [lock] = lease.claim({games:[f.game]}).sessions.values()
      const replay = () => resolveTransitionV2(lock,undefined,f.positions)
      const file = join(lock.dir,'transition.json')
      const journal = fs.readFileSync(file)
      const {record} = JSON.parse(journal)
      record.adoption.seeded = checksum('unrelated cartridge')
      fs.writeFileSync(file,JSON.stringify({record,checksum:checksum(JSON.stringify(record))}))
      assert.throws(replay)
      fs.writeFileSync(file,journal)
      const battery = f.file('battery.srm')
      fs.writeFileSync(battery,'changed')
      assert.throws(replay)
      assert.deepEqual(fs.readFileSync(file),journal)
      fs.writeFileSync(battery,f.moment.payloads.battery)
      const result = replay()
      assert.equal(result.outcome,cut === 'before' ? 'rolled-back' : 'completed')
      if (cut === 'before') assert.deepEqual(result.index,f.index)
      else {
        assert.deepEqual(result.index.slots,f.pins.slots)
        assert.deepEqual(classifyIndexesV2(lock).previous.index,result.index)
        assert.deepEqual(f.positions.read(lock.dir,result.index).ref,result.index.automatic.ref)
      }
      assert.equal(replay().outcome,'none')
      assert.equal(replay().outcome,'none')
    } finally { lease.close({abandon:true}) }
  }
})
