import assert from 'node:assert/strict'
import fs from 'node:fs'
import {join} from 'node:path'
import {test} from 'node:test'
import childProcess from 'node:child_process'
import {EventEmitter} from 'node:events'
import {syncBuiltinESMExports} from 'node:module'
import {checkpointService} from '../../../src/runtime/checkpoints.mjs'
import {runTrial, trialOwner} from '../../../src/runtime/trial.mjs'
import {trialService} from '../../../src/data/storage/trial.mjs'
import {mgba} from '../../fixtures/mgba.mjs'
import {keypadRom} from '../../fixtures/keypad.mjs'
import {storageFixture, snapshot} from '../../fixtures/storage.mjs'
import {build, game, capture} from '../../fixtures/records.mjs'
import {lockGame} from '../../../src/data/lock.mjs'
import {archivePrivate} from '../../../src/data/files.mjs'
import {checkpointIndex, initializeIndex, publishIndex} from '../../../src/data/storage/index.mjs'
import {stageGeneration} from '../../../src/data/storage/generation.mjs'
import {checksum} from '../../../src/contracts/records.mjs'
import {encodeRecord} from '../../../src/data/storage/schema.mjs'
import {inspectRecovery, openFailure, readRecoveryChoice, recoveryFailure, restoreEarlier} from '../../../src/data/storage/recovery.mjs'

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
    assert.match(path,/trial\.mjs$/)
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
  const owner = trialOwner()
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
