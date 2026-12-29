import {registry as legacyRegistry} from '../../fixtures/mgba.mjs'
import assert from 'node:assert/strict'
import {test} from 'node:test'
import {EventEmitter, once} from 'node:events'
import {MessageChannel} from 'node:worker_threads'
import {memoryPaint} from '../../fixtures/presentation.mjs'
import {expectedBuild, generationSnapshot} from '../../../src/systems/mgba/compat.mjs'
import {positionReader} from '../../../src/data/storage/read.mjs'
import {saveWriterV2} from '../../../src/data/storage/writer.mjs'
import {runStorageWorkerV2} from '../../../src/data/storage/worker.mjs'
import {pruneGenerationsV2} from '../../../src/data/storage/retention.mjs'
import {indexV2Codec} from '../../../src/data/storage/schema.mjs'
import {simulated, testRegistry} from '../../fixtures/console.mjs'
import {systemProfile, timing} from '../../../src/systems/profile.mjs'
import {createRegistry} from '../../../src/systems/registry.mjs'
import {runnerFactory} from '../../../src/app/controller.mjs'
import {slotPositionV2, slotServiceV2} from '../../../src/data/storage/slot-service.mjs'
import {checkpointService, slotCommandsV2} from '../../../src/runtime/checkpoints.mjs'
import fs from 'node:fs'
import {join} from 'node:path'
import {storageFixture, snapshot} from '../../fixtures/storage.mjs'
import {game, build, capture, savedMoment} from '../../fixtures/records.mjs'
import {lockGame} from '../../../src/data/lock.mjs'
import {prepareGenerationV2, stageGeneration} from '../../../src/data/storage/generation.mjs'
import {bindSaveOwner, checkpointIndex, classifyIndexes, classifyIndexesV2, initializeIndex, publishIndex, publishIndexV2} from '../../../src/data/storage/index.mjs'
import {commitTransition, decodeTransitionV2, resolveTransition, resolveTransitionV2, transitionServiceV2} from '../../../src/data/storage/transition.mjs'

function seed(t) {
  const f = storageFixture(t)
  const lock = lockGame(game, f.dir)
  try {
    let base = initializeIndex(lock)
    const refs = [1, 2, 3].map(n => stageGeneration(lock, capture(n)))
    const first = checkpointIndex(base, build, refs[0])
    base = publishIndex(lock, base, first)
    const prior = checkpointIndex(base, build, refs[1])
    prior.undo = refs[0]
    prior.slots[0] = {name: 'Keep', ref: refs[0], locked: true}
    base = publishIndex(lock, base, prior)
    const next = checkpointIndex(base, build, refs[2])
    next.undo = refs[1]
    return {...f, folder: lock.dir, transition: {base, next, id: 'd'.repeat(32)}}
  } finally { lock.close() }
}

function restart(f, work) {
  const lock = lockGame(game, f.dir)
  try { return work(lock) }
  finally { lock.close({abandon: true}) }
}

async function interrupt(f, occurrence, when = 'before') {
  const writer = f.writer({scenario: 'transition', operation: 'fsyncSync', occurrence, when,
    transition: f.transition})
  assert.equal((await writer.next()).occurrence, occurrence)
  assert.equal((await writer.kill()).signal, 'SIGKILL')
}

test('two kills at every journal sync boundary resolve to one complete index on two restarts', async t => {
  const template = seed(t)
  const {base, next, id} = template.transition
  for (const when of ['before', 'after']) {
    // Journal, previous and candidate file + directory syncs, then removal.
    for (let n = 1; n <= 7; n++) for (let repeat = 0; repeat < 2; repeat++) {
      const f = storageFixture(t)
      fs.cpSync(join(template.dir, 'games'), join(f.dir, 'games'), {recursive: true})
      await interrupt({...f, transition: template.transition}, n, when)
      const expected = n >= 6 ? next : base
      for (let restartNumber = 0; restartNumber < 2; restartNumber++) restart(f, lock => {
        const state = classifyIndexes(lock)
        assert.equal(state.journal, restartNumber === 0 && n >= 2 && n <= 6)
        if (state.journal) assert.equal(state.cleanable, false)
        const result = resolveTransition(lock)
        if (state.journal) {
          assert.equal(result.id, id)
          assert.equal(result.outcome, n === 6 ? 'completed' : 'rolled-back')
        } else assert.equal(result.outcome, 'none')
        const restored = initializeIndex(lock)
        assert.deepEqual(restored, expected)
        assert.deepEqual(restored.undo, expected.undo)
        assert.equal(classifyIndexes(lock).cleanable, true)
      })
    }
  }
})

test('two lost indexes prohibit writes or journal replay across restarts, even with a valid candidate', async t => {
  const f = seed(t)
  await interrupt(f, 6)
  fs.writeFileSync(join(f.folder, 'game.json'), 'broken')
  fs.unlinkSync(join(f.folder, 'game.previous.json'))
  const before = snapshot(f.dir)
  const hooks = ['ftruncateSync', 'writeSync', 'writeFileSync', 'unlinkSync', 'renameSync',
    'mkdirSync', 'rmSync', 'fsyncSync'].map(name => t.mock.method(fs, name))
  for (let i = 0; i < 2; i++) restart(f, lock => {
    assert.equal(classifyIndexes(lock).journal, true)
    assert.equal(resolveTransition(lock).outcome, 'read-only')
    assert.throws(() => initializeIndex(lock))
    assert.deepEqual(snapshot(f.dir), before)
  })
  for (const hook of hooks) {
    const calls = hook.mock.callCount()
    hook.mock.restore()
    assert.equal(calls, 0)
  }
  fs.unlinkSync(join(f.folder, 'session.lock'))
  const missing = snapshot(f.dir)
  assert.throws(() => lockGame(game, f.dir), {code: 'ERECOVERY'})
  assert.deepEqual(snapshot(f.dir), missing)
})

test('a corrupt candidate payload or index restores the full prior position including old undo', async t => {
  for (const corruptIndex of [false, true]) {
    const f = seed(t)
    await interrupt(f, 6)
    const ref = f.transition.next.histories[0].current
    const file = corruptIndex ? join(f.folder, 'game.json') :
      join(f.folder, 'generations', ref.id, 'clock.bin')
    fs.writeFileSync(file, 'bad')
    restart(f, lock => {
      assert.equal(resolveTransition(lock).outcome, 'rolled-back')
      assert.deepEqual(initializeIndex(lock), f.transition.base)
      assert.equal(resolveTransition(lock).outcome, 'none')
      if (corruptIndex) {
        const preserved = fs.readdirSync(lock.dir).find(n => n.startsWith('.damaged-'))
        assert.equal(fs.readFileSync(join(lock.dir, preserved), 'utf8'), 'bad')
      }
    })
  }
})

test('visible journal removal without directory sync keeps ownership and blocks cleanup', t => {
  const f = seed(t)
  const {base, next, id} = f.transition
  restart(f, lock => {
    const sync = fs.fsyncSync
    let calls = 0
    const fault = t.mock.method(fs, 'fsyncSync', fd => {
      if (++calls >= 7) throw Error('sync failed')
      sync(fd)
    })
    assert.throws(() => commitTransition(lock, 'load', base, next, id), /sync failed/)
    assert.equal(classifyIndexes(lock).journal, false)
    assert.equal(classifyIndexes(lock).cleanable, false)
    assert.throws(() => lock.close(), /pending/)
    for (const expected of [{id,operation:'undo'},{id:'e'.repeat(32),operation:'load'}]) {
      assert.throws(() => resolveTransition(lock,expected), /Another transition/)
      assert.equal(classifyIndexes(lock).cleanable,false)
    }
    assert.throws(() => resolveTransition(lock), /sync failed/)
    fault.mock.restore()
    assert.deepEqual(resolveTransition(lock,{id,operation:'load'}),
      {id, operation:'load', outcome:'completed', index:next})
    assert.equal(classifyIndexes(lock).cleanable, true)
    assert.equal(resolveTransition(lock).outcome, 'none')
  })
})

test('an altered journal or a later unrelated index stops replay without replacement', async t => {
  for (const alterJournal of [true, false]) {
    const f = seed(t)
    await interrupt(f, 2)
    if (alterJournal) {
      const path = join(f.folder, 'transition.json')
      const envelope = JSON.parse(fs.readFileSync(path))
      envelope.record.operation = 'undo'
      fs.writeFileSync(path, JSON.stringify(envelope))
    } else {
      fs.copyFileSync(join(f.folder, 'game.previous.json'), join(f.folder, 'game.json'))
    }
    const before = snapshot(f.folder)
    restart(f, lock => assert.throws(() => resolveTransition(lock), /transition record|conflicts/))
    assert.deepEqual(snapshot(f.folder), before)
  }
})

test('undo and import return one durable result and cannot replay an old request', t => {
  for (const operation of ['undo', 'import']) {
    const f = seed(t)
    const {base, next, id} = f.transition
    if (operation === 'undo') {
      next.histories[0].current = base.undo
      next.undo = null
    }
    restart(f, lock => {
      const result = commitTransition(lock, operation, base, next, id)
      assert.deepEqual(result, {id, operation, outcome: 'completed', index: next})
      assert.throws(() => commitTransition(lock, operation, base, next, id))
    })
    restart(f, lock => {
      assert.equal(resolveTransition(lock).outcome, 'none')
      assert.deepEqual(initializeIndex(lock), next)
    })
  }
})

test('a failed rollback sync keeps the journal and retry restores the earlier undo point', async t => {
  const f = seed(t)
  await interrupt(f, 6)
  const ref = f.transition.next.histories[0].current
  fs.unlinkSync(join(f.folder, 'generations', ref.id, 'state.bin'))
  restart(f, lock => {
    const sync = fs.fsyncSync
    const stub = t.mock.method(fs, 'fsyncSync', fd => {
      if (fs.fstatSync(fd).isDirectory()) throw Error('rollback interrupted')
      sync(fd)
    })
    assert.throws(() => resolveTransition(lock), /rollback interrupted/)
    stub.mock.restore()
    assert.equal(classifyIndexes(lock).journal, true)
    assert.equal(classifyIndexes(lock).cleanable, false)
  })
  restart(f, lock => {
    assert.equal(resolveTransition(lock).outcome, 'rolled-back')
    assert.deepEqual(initializeIndex(lock), f.transition.base)
  })
})

import {serialize} from 'node:v8'
import {mgba} from '../../fixtures/mgba.mjs'
import {clockRom} from '../../fixtures/cartridges.mjs'
import {inspectRecovery,readRecoveryChoice} from '../../../src/data/storage/recovery.mjs'
import {readGeneration} from '../../../src/data/storage/read.mjs'
import {boundaryIdentity, checksum} from '../../../src/contracts/records.mjs'

function compareMoment(actual,expected,context) {
  assert.deepEqual(Object.keys(actual).sort(),Object.keys(expected).sort())
  for (const key in expected) assert.equal(checksum(actual[key]),checksum(expected[key]),context+' '+key)
}

function moments() {
  const rom=clockRom()
  const open=()=>mgba.open(rom,{civilTime:()=>1800000000000})
  const player=open()
  try {
    let frameNumber=0
    const advance=(count,buttons)=>{
      for(let n=0;n<count;n++) player.step(buttons)
      frameNumber+=count
      const timing={frameNumber,activeMs:17*frameNumber,capturedAt:1800000000000+frameNumber*17}
      const snapshot=player.capture()
      const {hashes,...all}=snapshot
      return {rom,snapshot,timing,position:{...all,...timing}}
    }
    const target=advance(6,[])
    const prior=advance(32,['a'])
    const next=advance(5,['b','select'])
    assert.equal(next.snapshot.payloads.battery[65536],0xa5)
    return {target,prior,next,open}
  } finally { player.close() }
}

function nextInput(open,position) {
  const player=open()
  try {
    const frame=player.restore(position)
    assert.deepEqual(Buffer.from(frame.pixels.buffer),position.payloads.frame)
    assert.deepEqual(player.readMemory(),position.payloads.battery)
    assert.deepEqual(player.capture().payloads.clock,position.payloads.clock)
    for (let i=0;i<4;i++) player.step(['b','select'])
    const {battery,clock,frame:pixels}=player.capture().payloads
    assert.equal(battery[65536],0xa5)
    return {battery,clock,pixels}
  } finally { player.close() }
}

for (const mode of ['first','later','undo']) test('worker crash matrix with RTC and flash: '+mode,async t=>{
  const {target,prior,next,open}=moments()
  const {game:identity,build:version}=next.snapshot
  const template=storageFixture(t)
  let pin
  if (mode!=='first') {
    const lock=lockGame(identity,template.dir)
    try {
      const base=initializeIndex(lock)
      pin=stageGeneration(lock,target.position)
      const previous=publishIndex(lock,base,checkpointIndex(base,version,pin))
      const current=checkpointIndex(previous,version,stageGeneration(lock,prior.position,pin.id))
      current.slots[0]={name:'Keep',locked:true,ref:pin}
      if (mode==='undo') current.undo=pin
      publishIndex(lock,previous,current)
    } finally {lock.close()}
  }
  const source=serialize({rom:next.rom,snapshot:next.snapshot,timing:next.timing})
  const expected=[mode==='first'?null:prior,next,...(mode==='undo'?[target]:[])]
  const traces=expected.map(item=>item && nextInput(open,item.snapshot))
  let kills=0
  for (const when of ['before','after']) {
    for (let occurrence=1;occurrence<=80;occurrence++) {
      const f=storageFixture(t)
      if (pin) fs.cpSync(join(template.dir,'games'),join(f.dir,'games'),{recursive:true})
      fs.writeFileSync(join(f.root,'position'),source)
      const child=f.writer({scenario:'worker',when,occurrence,text:mode})
      const stopped=await child.next()
      if (stopped.saved) {
        assert.equal((await child.done).code,0)
        assert.ok(occurrence>12)
        if (when==='after') assert.equal(kills,2*(occurrence-1))
        break
      }
      assert.ok(occurrence<80)
      assert.equal(stopped.occurrence,occurrence)
      assert.equal((await child.kill()).signal,'SIGKILL')
      kills++
      const wanted=expected[stopped.published]
      assert.notEqual(wanted,undefined)
      for (let pass=0;pass<2;pass++) {
        const lock=lockGame(identity,f.dir)
        try {
          if (classifyIndexes(lock).journal) resolveTransition(lock)
          const report=inspectRecovery(lock,version)
          if (!wanted) {
            assert.ok(['new','damaged-checkpoint'].includes(report.reason),report.reason)
            assert.ok(!report.actions.includes('resume'))
            continue
          }
          assert.equal(report.reason,'ready')
          const data=readRecoveryChoice(lock,version,report,'resume')
          assert.equal(data.manifest.frameNumber,wanted.timing.frameNumber)
          compareMoment(data.payloads,wanted.snapshot.payloads,JSON.stringify(stopped))
          const position=generationSnapshot(data,report.checkpoint.ref)
          compareMoment(nextInput(open,position),traces[stopped.published],'next input')
          const {current:{index},previous}=classifyIndexes(lock)
          if (pin) {
            assert.deepEqual(index.slots[0],{name:'Keep',locked:true,ref:pin})
            compareMoment(readGeneration(lock,pin).payloads,target.snapshot.payloads,'locked slot')
            assert.deepEqual(index.undo,mode==='undo' && stopped.published!==2?pin:null)
            // Between the two index renames the fallback index can be
            // identical to the primary. The history still pins its predecessor.
            const fallback=index.histories[0].previous
            if (previous.index.revision===index.revision) assert.deepEqual(previous.index,index)
            else assert.deepEqual(previous.index.histories[0].current,fallback)
            const earlier=readGeneration(lock,fallback)
            const before=stopped.published?expected[stopped.published-1]:target
            compareMoment(earlier.payloads,before.snapshot.payloads,'fallback')
            compareMoment(nextInput(open,generationSnapshot(earlier,fallback)),nextInput(open,before.snapshot),'replay')
          }
        } finally { lock.close() }
      }
      fs.rmSync(f.root,{recursive:true,force:true})
    }
  }
  t.diagnostic(mode+' · '+kills+' kills, two restarts each')
})

const positions = positionReader(expectedBuild)
const shot = n => ({...savedMoment(expectedBuild, n, {clock:true}), game})
const requestId = 'a'.repeat(32)

async function branchFixture(t) {
  const f = storageFixture(t)
  const lock = lockGame(game, f.dir)
  t.after(() => lock.close({abandon:true}))
  const writer = saveWriterV2(lock,{positions})
  await writer.submit({...writer.status(), sequence:1, kind:'manual', snapshot:shot(10)})
  const original = classifyIndexesV2(lock).current.index
  const stage = n => prepareGenerationV2(shot(n), false, game, positions)(lock, original.automatic.ref.id)
  const slot = {name:'Keep', locked:true, ref:stage(20)}
  const base = publishIndexV2(lock, original, {...original, revision:2, slots:[null,null,null,slot],
    undo:stage(30), preReset:stage(40)})
  return {...f, lock, base, stage}
}

function paint(picture) {
  const pending = {...picture, action:'frame', kind:'first', epoch:2, paneRevision:3,
    geometry:3, sequence:4, ticket:5}
  return {pending, receipt:memoryPaint(pending)}
}

async function branch(t, operation = 'load', alter = () => {}) {
  const f = await branchFixture(t)
  const {lock, base, stage} = f
  const writer = saveWriterV2(lock,{positions, session:'branch'})
  const barrier = await writer.submit({...writer.status(), sequence:1, kind:'barrier'})
  const target = operation === 'load' ? base.slots[3].ref : stage(50)
  const next = checkpointIndex(base, expectedBuild, target)
  next[operation === 'load' ? 'undo' : 'preReset'] = base.automatic.ref
  const calls = {trial:0, paint:0}
  const ticket = {...barrier, operation, id:requestId}
  const service = transitionServiceV2(lock, writer, positions, {
    aspect:3/2,
    prepare() { calls.trial++; return next },
    present(picture) {
      calls.paint++
      const proof = paint(picture)
      alter(proof, lock)
      return proof
    }
  })
  service.freeze()
  return {...f, writer, next, calls, ticket, service,
    start:() => service.run(ticket), retry:() => service.run(ticket,true)}
}

function failSync(t, at, when) {
  const sync = fs.fsyncSync
  let count = 0
  return t.mock.method(fs, 'fsyncSync', fd => {
    const cut = ++count === at
    if (cut && when === 'before') throw Error('Interrupted sync.')
    sync(fd)
    if (cut) throw Error('Lost sync acknowledgment.')
  })
}

test('v2 interrupts every publication and reopen sync, retries twice and never repeats the trial', async t => {
  // Journal, previous, primary (file and directory), removal, writer reopen.
  for (const when of ['before','after']) for (let n=1; n<=8; n++) {
    const operation = when === 'before' ? 'load' : 'reset'
    const {lock, base, next, calls, writer, ticket, service, start, retry} = await branch(t,operation)
    const fault = failSync(t, n, when)
    try { assert.equal((await start()).outcome,'uncertain',when+' '+n) }
    finally { fault.mock.restore() }
    assert.equal(writer.status().paused,true)
    assert.equal(service.pending(),true)
    assert.throws(() => writer.submit({...ticket, kind:'autosave', sequence:2, snapshot:shot(99)}))
    for (const bad of [{id:'c'.repeat(32)}, {operation:'undo'}, {revision:1}, {branch:1}, {sequence:2}])
      await assert.rejects(service.run({...ticket,...bad},true), /Stale/)
    const visible = n >= 6 ? next : base
    const state = classifyIndexesV2(lock)
    assert.deepEqual(state.current.index, visible)
    assert.equal(state.journal,n >= 2 && n <= 6)
    if (state.journal) {
      const bytes = fs.readFileSync(join(lock.dir,'transition.json'))
      const record = decodeTransitionV2(bytes,game)
      assert.equal(record.id,ticket.id)
      assert.equal(record.operation,operation)
      assert.equal(record.revision,base.revision)
      assert.equal(record.phase,'presented')
      assert.deepEqual(record.prior,base)
      assert.deepEqual(record.candidate,next)
      for (const ref of [base.undo,base.preReset,base.automatic.ref,base.slots[3].ref,next.automatic.ref])
        assert.ok(record.pins.some(pin => pin.id === ref.id && pin.hash === ref.hash))
      assert.throws(() => resolveTransitionV2(lock,{...ticket,operation:'undo'}))
      assert.equal(pruneGenerationsV2(lock).status,'paused')
    }
    const result = await retry()
    assert.equal(result.outcome,n >= 6 ? 'completed' : 'rolled-back')
    assert.deepEqual(result.ref, visible.automatic.ref)
    assert.deepEqual(result.position.snapshot.payloads,shot(n < 6 ? 10 : operation === 'load' ? 20 : 50).payloads)
    const after = snapshot(lock.dir)
    assert.deepEqual(await retry(),result)
    assert.deepEqual(snapshot(lock.dir),after)
    assert.deepEqual(classifyIndexesV2(lock).current.index,visible)
    assert.deepEqual(calls,{trial:1,paint:1})
    assert.equal(writer.status().branch,1)
    assert.equal(service.pending(),false)
    await assert.rejects(start(), /Stale/)
    assert.throws(() => writer.submit({...ticket,kind:'autosave',sequence:2,snapshot:shot(99)}), /stale/)
    lock.close()
  }
})

test('v2 rejects skipped, stale, malformed or missing first pictures without consuming pins', async t => {
  for (const alter of [
    ...['ticket','epoch','geometry','paneRevision','sequence'].map(key => ({receipt}) => { receipt[key]++ }),
    ...[{submitted:false},{accepts:false},{failed:true},{skipped:true},{tiny:true},{branch:'earlier'},
      {columns:11},{rows:4},{session:'other'},{kind:'ordinary'},{action:'screen'}]
      .map(patch => ({receipt}) => Object.assign(receipt,patch)),
    ({pending}) => { pending.frameNumber++ },
    ({pending}) => { pending.frame.pixels[0]++ },
    ({pending}) => { pending.frame.aspect = 1 },
    () => { throw Error('Display disconnected.') }
  ]) {
    const {lock, start, retry, base, calls} = await branch(t,'reset',alter)
    const before = snapshot(lock.dir)
    const result = await start()
    assert.equal(result.outcome,'rolled-back')
    assert.deepEqual(result.ref,base.automatic.ref)
    assert.deepEqual(await retry(),result)
    assert.deepEqual(await retry(),result)
    assert.deepEqual(calls,{trial:1,paint:1})
    assert.deepEqual(snapshot(lock.dir),before)
    lock.close()
  }
})

test('v2 keeps conflicting evidence on disk and refuses to switch to another operation on retry', async t => {
  for (const fault of ['journal','previous','primary','before','after']) {
    const {lock, start, retry, base, next, writer, calls} = await branch(t)
    const fail = failSync(t,6,'before')
    try { assert.equal((await start()).outcome,'uncertain') }
    finally { fail.mock.restore() }
    const file = {journal:'transition.json',previous:'game.previous.json',primary:'game.json'}[fault]
    const path = file ? join(lock.dir,file) : join(lock.dir,'generations',
      (fault === 'before' ? base : next).automatic.ref.id,'clock.bin')
    const original = fs.readFileSync(path)
    if (fault === 'journal') {
      const {record} = JSON.parse(original)
      record.pins.pop()
      const bytes = Buffer.from(JSON.stringify({record,checksum:checksum(JSON.stringify(record))}))
      assert.throws(() => decodeTransitionV2(bytes,game))
      fs.writeFileSync(path,bytes)
    } else if (file) {
      const index = fault === 'primary' ? next : base
      fs.writeFileSync(path,indexV2Codec.encode({...index,undo:null}))
    } else fs.writeFileSync(path,'bad')
    const evidence = snapshot(lock.dir)
    for (let pass=0;pass<2;pass++) assert.equal((await retry()).outcome,'uncertain')
    assert.equal(writer.status().paused,true)
    assert.deepEqual(calls,{trial:1,paint:1})
    assert.deepEqual(snapshot(lock.dir),evidence)
    fs.writeFileSync(path,original)
    assert.equal((await retry()).outcome,'completed')
    lock.close()
  }
})

test('v2 a new worker resolves the prior journal before opening, and preserves disagreement', async t => {
  for (const n of [2,4,6]) {
    const {lock, dir:root, start, base, next} = await branch(t)
    const fail = failSync(t,n,'before')
    try { assert.equal((await start()).outcome,'uncertain') }
    finally { fail.mock.restore() }
    lock.close({abandon:true})
    const primary = join(lock.dir,'game.json')
    const saved = fs.readFileSync(primary)
    const data = {root, game, build:expectedBuild, identity:boundaryIdentity(game,expectedBuild), session:'fresh'}
    async function open() {
      const {port1,port2} = new MessageChannel()
      const ready = once(port1,'message')
      const closed = once(port1,'close')
      await runStorageWorkerV2(port2,data,legacyRegistry)
      const [reply] = await ready
      if (reply.ready) port1.postMessage({op:'release',request:{abandon:false}})
      await closed
      return reply
    }
    fs.writeFileSync(primary,indexV2Codec.encode({...base,undo:null}))
    const before = snapshot(root)
    assert.equal((await open()).error,'ERECOVERY')
    assert.deepEqual(snapshot(root),before)
    fs.writeFileSync(primary,saved)
    for (let pass=0;pass<2;pass++) {
      const info = await open()
      assert.equal(info.ready,true)
      assert.equal(info.resume.frameNumber,n === 6 ? 20 : 10)
      assert.deepEqual(indexV2Codec.decode(fs.readFileSync(primary),game),n === 6 ? next : base)
      assert.equal(fs.existsSync(join(lock.dir,'transition.json')),false)
    }
  }
})

function loadFourth({base}) {
  const next = checkpointIndex(base,expectedBuild,base.slots[3].ref)
  next.undo = base.automatic.ref
  return next
}

async function transitionRunner(t, root, prepare = loadFourth, standby = false) {
  const {port1,port2} = new MessageChannel()
  port1.once('close', () => port1.emit('exit',0))
  port1.terminate = () => port1.close()
  const player = {describe:() => ({snapshots:true,build:expectedBuild}), capture:() => shot(61)}
  const errors = [], trials = {run:t.mock.fn(), close() {}}
  const service = await checkpointService(player, {root,game,session:'parked',trials,standby,onFailure:error => errors.push(error),
    launch(options) {
      void runStorageWorkerV2(port2,options,legacyRegistry,undefined,prepare)
      return port1
    }})
  t.after(() => service.close({abandon:true}))
  return {service, port1, port2, player, errors, trials}
}

test('v2 a reserved next game gets branch actions only after its worker activates', async t => {
  const {lock,dir,base} = await branchFixture(t)
  lock.close()
  const prepare = t.mock.fn(loadFourth)
  const {service} = await transitionRunner(t,dir,prepare,true)
  assert.equal(service.transition,undefined)
  assert.equal(service.retryTransition,undefined)
  await service.activate()
  service.releaseCore()
  const barrier = await service.save('barrier')
  const result = await service.transition(barrier,'load',{number:4},paint)
  assert.equal(result.outcome,'completed')
  assert.deepEqual(result.ref,base.slots[3].ref)
  assert.deepEqual(await service.retryTransition(),result)
  assert.equal(prepare.mock.callCount(),1)
  await service.close()
})

test('v2 rejects an empty barrier before pausing but accepts one behind the first autosave', async t => {
  const {dir} = storageFixture(t)
  const {service, port1, player} = await transitionRunner(t,dir)
  async function command(op, request) {
    const reply = once(port1,'message')
    port1.postMessage({op,id:-1,request})
    return (await reply)[0]
  }
  await assert.rejects(service.save('barrier'),{code:'EORDER'})
  const empty = await command('submit',{...service.status(),sequence:1,kind:'barrier'})
  assert.ok(empty.error)
  assert.equal(empty.status.paused,false)
  assert.equal(empty.status.sequence,0)
  const timing = {frameNumber:61,activeMs:976}
  const first = service.automatic(timing,true)
  const waiting = service.save('barrier')
  assert.equal((await first).outcome,'committed')
  const barrier = await waiting
  assert.equal(barrier.revision,1)
  assert.ok(barrier.original.id)
  const refused = await command('return')
  assert.ok(refused.error)
  assert.equal(refused.status.paused,true)
  service.releaseCore()
  service.attach(player)
  service.releaseCore()
  assert.throws(() => service.transition(barrier,'load',{},paint),{code:'EORDER'})
  assert.equal((await service.resumeBranch(barrier,timing)).paused,false)
  await service.close()
})

test('v2 checks the original generation before the barrier can pause the writer', async t => {
  const {lock,dir,base} = await branchFixture(t)
  const path = join(lock.dir,'generations',base.automatic.ref.id,'clock.bin')
  lock.close()
  const {service} = await transitionRunner(t,dir)
  fs.writeFileSync(path,'bad')
  await assert.rejects(service.save('barrier'),{code:'ESAVE'})
  assert.equal(service.status().paused,false)
  await service.close({abandon:true})
})

test('v2 rejects a drained receipt without a valid original reference', async t => {
  const {lock,dir} = await branchFixture(t)
  lock.close()
  const {service, port2} = await transitionRunner(t,dir)
  const send = port2.postMessage.bind(port2)
  t.mock.method(port2,'postMessage',(message,transfer) => {
    if (message.result?.outcome === 'drained') delete message.result.original.hash
    send(message,transfer)
  })
  await assert.rejects(service.save('barrier'),{code:'ESTALE'})
  assert.equal(service.status().recovery.reason,'uncertain')
  await service.close({abandon:true})
})

test('v2 rejects uncloneable input without consuming the barrier or starting a trial', async t => {
  const {lock,dir} = await branchFixture(t)
  lock.close()
  const prepare = t.mock.fn(loadFourth)
  const {service,errors} = await transitionRunner(t,dir,prepare)
  service.releaseCore()
  const barrier = await service.save('barrier')
  assert.throws(() => service.transition(barrier,'unknown',{},paint),{code:'EORDER'})
  await assert.rejects(service.transition(barrier,'load',{bad:() => {}},paint),{code:'EWORKER'})
  assert.throws(() => service.retryTransition(),{code:'EORDER'})
  assert.equal(service.status().active,null)
  assert.equal(service.status().paused,true)
  assert.deepEqual(errors,[])
  assert.equal(prepare.mock.callCount(),0)
  assert.equal((await service.transition(barrier,'load',{number:4},paint)).outcome,'completed')
  assert.equal(prepare.mock.callCount(),1)
  await service.close()
})

test('v2 retries a lost rollback reply before any picture using the same ticket', {timeout:15000}, async t => {
  const {lock,dir,base} = await branchFixture(t)
  lock.close()
  const prepare = t.mock.fn(() => { throw Error('Trial failed.') })
  const present = t.mock.fn(paint)
  const {service,port2} = await transitionRunner(t,dir,prepare)
  service.releaseCore()
  const barrier = await service.save('barrier')
  const dropped = Promise.withResolvers()
  const send = port2.postMessage.bind(port2)
  t.mock.method(port2,'postMessage',(message,transfer) => {
    if (message.result?.outcome === 'rolled-back') return dropped.resolve(message.result.id)
    send(message,transfer)
  })
  const waiting = service.transition(barrier,'reset',{},present)
  const id = await dropped.promise
  port2.postMessage.mock.restore()
  const result = await service.retryTransition()
  assert.deepEqual(await waiting,result)
  assert.equal(result.id,id)
  assert.equal(result.outcome,'rolled-back')
  assert.deepEqual(result.ref,base.automatic.ref)
  assert.equal(result.revision,barrier.revision)
  assert.equal(result.branch,barrier.branch+1)
  assert.deepEqual(await service.retryTransition(),result)
  assert.equal(prepare.mock.callCount(),1)
  assert.equal(present.mock.callCount(),0)
  await service.close()
})

test('v2 orders an early retry behind preparation and refuses a late picture', {timeout:15000}, async t => {
  const {lock,dir} = await branchFixture(t)
  lock.close()
  const entered = Promise.withResolvers(), release = Promise.withResolvers()
  const prepare = t.mock.fn(async request => {
    entered.resolve()
    await release.promise
    return loadFourth(request)
  })
  const {service} = await transitionRunner(t,dir,prepare)
  service.releaseCore()
  const barrier = await service.save('barrier')
  const present = t.mock.fn(paint)
  const waiting = service.transition(barrier,'load',{},present)
  await entered.promise
  const retry = service.retryTransition()
  release.resolve()
  assert.equal((await retry).outcome,'rolled-back')
  assert.deepEqual(await waiting,await retry)
  assert.equal(prepare.mock.callCount(),1)
  assert.equal(present.mock.callCount(),0)
  await service.close()
})

test('v2 a failed paint cannot authorize a completed reply for the candidate', async t => {
  const {lock,dir,base} = await branchFixture(t)
  const target = positions.read(lock.dir,base,4)
  lock.close()
  const {service,port2} = await transitionRunner(t,dir)
  service.releaseCore()
  const barrier = await service.save('barrier')
  const send = port2.postMessage.bind(port2)
  t.mock.method(port2,'postMessage',(message,transfer) => {
    const {result,status} = message
    if (result?.outcome === 'rolled-back') {
      const {manifest,ref} = target
      const {frameNumber,activeMs} = manifest
      const position = {frameNumber,activeMs,snapshot:generationSnapshot(target,ref)}
      Object.assign(result,{outcome:'completed',revision:++status.revision,ref,manifest,position})
    }
    send(message,transfer)
  })
  await assert.rejects(service.transition(barrier,'load',{},picture => {
    const proof = paint(picture)
    proof.receipt.failed = true
    return proof
  }),{code:'ESTALE'})
  port2.postMessage.mock.restore()
  assert.equal((await service.retryTransition()).outcome,'rolled-back')
  await service.close()
})

test('v2 drops old autosaves, binds the receipt and retries a lost reply without another load', {timeout:15000}, async t => {
  const {lock,dir:root} = await branchFixture(t)
  lock.close()
  let trials = 0, paints = 0, replies = 0
  const {service,port1,port2,player,errors,trials:owner} = await transitionRunner(t,root,request => {
    trials++
    return loadFourth(request)
  })
  const dropped = Promise.withResolvers()
  const send = port2.postMessage.bind(port2)
  t.mock.method(port2,'postMessage',(message,transfer) => {
    if (message.result?.outcome === 'completed') {
      if (++replies === 1) message = {...message, result:{...message.result, id:'invalid'}}
      if (replies === 2) message.result.position.snapshot.payloads.clock[1]++
      if (replies === 3) return dropped.resolve()
    }
    send(message,transfer)
  })
  const timing = {frameNumber:61,activeMs:976}
  const first = service.automatic(timing,true)
  const queued = service.automatic(timing,true)
  const parked = service.park(timing)
  assert.equal((await queued).outcome,'superseded')
  assert.equal((await first).outcome,'committed')
  assert.equal((await parked).frameNumber,61)
  const barrier = await service.save('barrier')
  const entered = Promise.withResolvers(), release = Promise.withResolvers()
  const action = service.transition(barrier,'load',{number:4},async picture => {
    paints++
    entered.resolve(picture)
    await release.promise
    return paint(picture)
  })
  const picture = await entered.promise
  assert.equal(picture.frameNumber,20)
  assert.equal(checksum(picture.frame.pixels),checksum(shot(20).payloads.frame))
  const reply = {close:t.mock.fn(), postMessage:t.mock.fn()}
  port1.emit('message',{op:'transitionPicture',request:picture,reply})
  port1.emit('message',{op:'trial',request:{ticket:{...barrier,kind:'load',identity:boundaryIdentity(game,expectedBuild)}},reply})
  assert.equal(reply.close.mock.callCount(),2)
  assert.equal(reply.postMessage.mock.callCount(),0)
  assert.equal(owner.run.mock.callCount(),0)
  assert.throws(() => service.retryTransition(), {code:'EORDER'})
  assert.equal(service.automatic(timing,true),undefined)
  assert.throws(() => service.resumeBranch(barrier,timing), {code:'EORDER'})
  assert.throws(() => service.transition(barrier,'load',{},paint), {code:'EORDER'})
  release.resolve()
  await assert.rejects(action,{code:'ESTALE'})
  assert.equal(errors.length,1)
  assert.equal(service.status().paused,true)
  assert.equal(service.status().branch,0)
  assert.throws(() => service.attach(player), {code:'EORDER'})
  await assert.rejects(service.retryTransition(),{code:'ESTALE'})
  const waiting = service.retryTransition()
  await dropped.promise
  const result = await service.retryTransition()
  assert.deepEqual(await waiting,result)
  assert.equal(result.outcome,'completed')
  assert.equal(result.revision,barrier.revision+1)
  assert.equal(result.branch,1)
  assert.equal(paints,1)
  assert.equal(trials,1)
  assert.equal(service.status().nextSave,shot(20).activeMs+5000)
  assert.deepEqual(await service.retryTransition(),result)
  assert.equal(trials,1)
  assert.equal(paints,1)
  assert.equal(service.automatic(timing,true),undefined)
  service.attach(player)
  assert.throws(() => service.retryTransition(), {code:'EORDER'})
  await service.close()
  const reopened = lockGame(game,root)
  try {
    const {current:{index},previous} = classifyIndexesV2(reopened)
    assert.deepEqual(index.undo,previous.index.automatic.ref)
    assert.equal(positions.read(reopened.dir,index,'undo').manifest.frameNumber,61)
    assert.deepEqual(index.preReset,previous.index.preReset)
    assert.deepEqual(index.slots,previous.index.slots)
    assert.deepEqual(index.automatic.ref,index.slots[3].ref)
  } finally { reopened.close() }
})

test('v2 validates the drained pair before trial and again after presentation',async t => {
  const swap = (lock, index) => fs.writeFileSync(join(lock.dir,'game.json'),
    indexV2Codec.encode({...index,undo:null}))
  const early = await branch(t)
  swap(early.lock,early.base)
  await assert.rejects(early.start(),/changed original/)
  assert.deepEqual(early.calls,{trial:0,paint:0})
  const late = await branch(t,'reset',() => swap(late.lock,late.base))
  assert.equal((await late.start()).outcome,'uncertain')
  const evidence = snapshot(late.lock.dir)
  for (let pass=0;pass<2;pass++) assert.equal((await late.retry()).outcome,'uncertain')
  assert.deepEqual(snapshot(late.lock.dir),evidence)
  assert.deepEqual(late.calls,{trial:1,paint:1})
  assert.equal(late.writer.status().paused,true)
  const invalid = await branch(t)
  invalid.next.preReset = null
  assert.equal((await invalid.start()).outcome,'rolled-back')
  assert.deepEqual(invalid.calls,{trial:1,paint:0})
  assert.deepEqual(classifyIndexesV2(invalid.lock).current.index,invalid.base)
})

test('v2 load refuses a valid generation from another action before paint', async t => {
  const {base, next, start, retry, calls, lock} = await branch(t)
  Object.assign(next, checkpointIndex(base, expectedBuild, base.preReset), {undo:base.automatic.ref})
  assert.equal((await start()).outcome,'rolled-back')
  assert.equal((await retry()).outcome,'rolled-back')
  assert.deepEqual(calls,{trial:1,paint:0})
  assert.deepEqual(classifyIndexesV2(lock).current.index,base)
})

test('v2 live retries reject index pairs outside the interrupted rename step',async t => {
  for (const cut of [1,2,3,4,5,6]) {
    const {lock,base,next,writer,start,retry,calls} = await branch(t)
    const prior = classifyIndexesV2(lock).previous.bytes
    const fault = failSync(t,cut,'before')
    try { assert.equal((await start()).outcome,'uncertain') }
    finally { fault.mock.restore() }
    const current = join(lock.dir,'game.json')
    const previous = join(lock.dir,'game.previous.json')
    const original = [fs.readFileSync(current), fs.readFileSync(previous)]
    // Each pair is legal on disk, but impossible for this live operation.
    if (cut <= 3) {
      fs.writeFileSync(previous,indexV2Codec.encode(base))
      if (cut === 2) fs.writeFileSync(current,indexV2Codec.encode(next))
    } else if (cut === 6) fs.writeFileSync(current,indexV2Codec.encode(base))
    else fs.writeFileSync(previous,prior)
    const evidence = snapshot(lock.dir)
    assert.equal((await retry()).outcome,'uncertain','cut '+cut)
    assert.deepEqual(snapshot(lock.dir),evidence)
    assert.equal(writer.status().paused,true)
    fs.writeFileSync(current,original[0])
    fs.writeFileSync(previous,original[1])
    assert.equal((await retry()).outcome,cut === 6 ? 'completed' : 'rolled-back')
    assert.deepEqual(calls,{trial:1,paint:1})
    lock.close()
  }
})

test('v2 a decided rollback pins the exact fallback until the writer reopens',async t => {
  const {lock,base,start,retry,writer} = await branch(t)
  const previous = join(lock.dir,'game.previous.json')
  const prior = fs.readFileSync(previous)
  const interrupted = failSync(t,2,'before')
  try { assert.equal((await start()).outcome,'uncertain') }
  finally { interrupted.mock.restore() }
  const reopen = failSync(t,3,'before')
  try { assert.equal((await retry()).outcome,'uncertain') }
  finally { reopen.mock.restore() }
  assert.ok(!fs.existsSync(join(lock.dir,'transition.json')))
  fs.writeFileSync(previous,indexV2Codec.encode(base))
  assert.equal((await retry()).outcome,'uncertain')
  assert.equal(writer.status().paused,true)
  fs.writeFileSync(previous,prior)
  assert.equal((await retry()).outcome,'rolled-back')
  lock.close()
})

for (const commit of [true,false]) test('v2 keeps the barrier over IPC after a lost reopen for ' +
  (commit ? 'commit' : 'rollback'), async t => {
  const {lock,dir,base} = await branchFixture(t)
  const folder = lock.dir
  lock.close()
  const prepare = t.mock.fn(commit ? loadFourth : () => { throw Error('Cannot load.') })
  const {service,errors} = await transitionRunner(t,dir,prepare)
  service.releaseCore()
  const barrier = await service.save('barrier')
  // Interrupt the index reread just after the writer changed branch.
  const {fsyncSync,readdirSync} = fs
  let syncs = 0, interrupted = false
  const sync = t.mock.method(fs,'fsyncSync',fd => { fsyncSync(fd); syncs++ })
  const read = t.mock.method(fs,'readdirSync',(path,...rest) => {
    if (path === folder && syncs === (commit ? 8 : 1) && !interrupted) {
      interrupted = true
      throw Error('Lost reopen confirmation.')
    }
    return readdirSync(path,...rest)
  })
  try {
    assert.equal((await service.transition(barrier,'load',{number:4},paint)).outcome,'uncertain')
    assert.equal(interrupted,true)
    assert.equal(service.status().paused,true)
    assert.equal(service.status().uncertain,true)
  } finally { sync.mock.restore(); read.mock.restore() }
  const result = await service.retryTransition()
  assert.equal(result.outcome,commit ? 'completed' : 'rolled-back')
  assert.equal(result.branch,barrier.branch+1)
  assert.deepEqual(result.ref,commit ? base.slots[3].ref : base.automatic.ref)
  assert.deepEqual(await service.retryTransition(),result)
  assert.equal(prepare.mock.callCount(),1)
  assert.deepEqual(errors,[])
  await service.close()
})

test('v2 lost rename, unlink and reopen acknowledgments never advance the writer twice',async t => {
  for (const step of ['game.previous.json','game.json','transition.json','reopen']) {
    const {writer,lock,start,retry,base,next,calls} = await branch(t)
    const owner = step === 'reopen' ? writer : fs
    const method = step === 'reopen' ? 'resumeBranch' : step === 'transition.json' ? 'unlinkSync' : 'renameSync'
    const call = owner[method]
    const fault = t.mock.method(owner,method,(...args) => {
      const result = call(...args)
      if (owner === writer || args.at(-1) === join(lock.dir,step)) throw Error('Lost acknowledgment.')
      return result
    })
    try { assert.equal((await start()).outcome,'uncertain') }
    finally { fault.mock.restore() }
    const result = await retry()
    assert.equal(result.outcome,step === 'game.previous.json' ? 'rolled-back' : 'completed')
    assert.deepEqual(await retry(),result)
    assert.deepEqual(classifyIndexesV2(lock).current.index,step === 'game.previous.json' ? base : next)
    assert.equal(writer.status().branch,1)
    assert.deepEqual(calls,{trial:1,paint:1})
    lock.close()
  }
})

test('v2 revoked permission after paint keeps the source and the old Undo without starting publication', async t => {
  let allowed = true
  const f = await branch(t,'load',() => { allowed = false })
  bindSaveOwner(f.lock,{authorize() { if (!allowed) throw Error('Save disabled.') }})
  assert.equal((await f.start()).outcome,'rolled-back')
  assert.deepEqual(f.calls,{trial:1,paint:1})
  const {current,journal} = classifyIndexesV2(f.lock)
  assert.equal(journal,false)
  assert.deepEqual(current.index,f.base)
})

test('v2 consecutive slots use the saved mode, reject a replay and retry only the decided reopen', async t => {
  const {dir:root} = storageFixture(t)
  const {rom,identity:game} = simulated.probe('fixture.sim')
  const {defaultBuild:build} = testRegistry.resolve(game.system)
  const wide = {...timing(simulated),width:256,height:144,aspect:16/9}
  const profile = systemProfile({...simulated,memory:['none'],modes:[simulated,wide],save:{
    stateBase:1,stateBytes:() => 1,clockFormat:'none',maxima:{state:1,battery:0,clock:0},
    memorySizes:{none:[0]},portable:() => false,accepts:b => b.adapter === build.adapter,layout:() => 1
  }})
  const systems = createRegistry([{profile,builds:[build],factory:profile.id,bridge:null}])
  const lookup = systems.saveProfile
  const {port1,port2} = new MessageChannel()
  port1.once('close',() => port1.emit('exit',0))
  port1.terminate = () => port1.close()
  let context, parked = false, frameNumber = 1, failOpen = false
  const mode = () => frameNumber === 1 ? wide : timing(simulated)
  const player = {
    describe:() => ({snapshots:true,build,...mode()}),
    capture:() => ({game,build,...mode(),format:'xrgb8888-le',cartridge:'none',clock:'none',
      payloads:{state:Buffer.of(frameNumber),frame:Buffer.alloc(mode().width * mode().height * 4,frameNumber)}})
  }
  const trials = [], pictures = [], opens = []
  const saves = await checkpointService(player,{root,game,lookup,session:'slots',
    launch(options) {
      void runStorageWorkerV2(port2,options,systems,undefined,undefined,owner => {
        context = owner
        return slotServiceV2(owner)
      })
      return port1
    },
    trials:{close() {},run({ticket,input}) {
      trials.push({ticket,parked,state:input.payloads.state[0]})
      return {ticket,result:{verified:true,restored:checksum(input.payloads.state),snapshot:input}}
    }}})
  t.after(() => saves.close({abandon:true}))
  const current = () => classifyIndexesV2(context.lock).current.index
  const run = slotCommandsV2(saves,{rom,lookup,
    paused:() => ({player,timing:{paused:true,frameNumber,activeMs:frameNumber * 17}}),
    park() { parked = true },
    present(picture) {
      const proof = paint(picture)
      pictures.push(proof)
      // Same slot, identical picture and view counters. Only the operation changed.
      if (pictures.length === 3) proof.receipt = pictures[0].receipt
      return proof
    },
    reopen(position) {
      const {snapshot} = position
      opens.push([position.frameNumber,snapshot.payloads.state[0],snapshot.aspect])
      if (failOpen) {
        snapshot.payloads.state.fill(0)
        throw Error('Open failed.')
      }
      frameNumber = position.frameNumber
      parked = false
      return player
    }})
  async function command(action,number) {
    const {stamp,revision} = await run({action:'read'})
    return (await run({action,number,stamp,revision,confirmed:action})).status
  }
  await saves.save('manual',{frameNumber,activeMs:17})
  assert.equal(await command('save',1),'committed')
  frameNumber = 2
  assert.equal(await command('save',2),'committed')
  const list = await run({action:'read'})
  assert.equal(slotPositionV2(context.lock,context.positions,1,list.revision,list.slots[0]).snapshot.aspect,wide.aspect)
  const {branch,revision} = saves.status()
  frameNumber = 3
  assert.equal(await command('load',1),'completed')
  assert.equal(pictures[0].pending.frame.aspect,wide.aspect)
  assert.deepEqual(current().automatic.ref,list.slots[0].ref)
  failOpen = true
  assert.equal(await command('load',2),'uncertain')
  const decided = current()
  assert.equal(decided.revision,revision + 4)
  assert.deepEqual(decided.automatic.ref,list.slots[1].ref)
  assert.equal(context.positions.read(context.lock.dir,decided,'undo').manifest.frameNumber,1)
  assert.equal(parked,true)
  assert.throws(() => lockGame(game,root),{code:'EBUSY'})
  assert.equal((await run({action:'read'})).status,'uncertain')
  failOpen = false
  assert.equal((await run({action:'retry'})).status,'completed')
  assert.deepEqual(current(),decided)
  assert.equal(saves.status().branch,branch + 2)
  assert.equal(await command('load',1),'unavailable')
  assert.deepEqual(current().undo,decided.undo)
  assert.equal(current().revision,decided.revision + 1)
  assert.equal(saves.status().branch,branch + 3)
  assert.deepEqual(opens,[[1,1,wide.aspect],[2,2,simulated.aspect],[2,2,simulated.aspect],[2,2,simulated.aspect]])
  assert.equal(new Set(pictures.map(p => p.pending.branch)).size,3)
  assert.equal(new Set(trials.map(t => t.ticket.operation)).size,6)
  assert.deepEqual(trials.map(({ticket,parked,state}) => [ticket.kind,ticket.branch - branch,parked,state]),[
    ['source',0,true,3],['load',0,true,1],['source',1,true,1],['load',1,true,2],
    ['source',2,true,2],['load',2,true,1]])
})

test('v2 the controller keeps the original slot retry and pairs each receipt with its runner command', async () => {
  const {rom} = simulated.probe('fixture.sim')
  const system = simulated.id
  const {game,identity,descriptor} = testRegistry.prepareBoundary({system,rom})
  let command, previous
  const receipts = []
  const child = Object.assign(new EventEmitter(),{connected:true,
    send(message) {
      if (message.type === 'slot-receipt') receipts.push(message)
      else command = message
    },
    disconnect() { this.connected = false; this.emit('disconnect') }})
  const open = runnerFactory(testRegistry,() => child,{allowSlot:true})
  const opening = open({system,rom,scripted:true,presentPosition(picture) {
    previous ??= paint(picture)
    return previous
  }})
  const {session,branch} = command
  child.emit('message',{...command,type:'ready',game,identity,info:{system,build:descriptor.defaultBuild},
    saves:{session,branch:0}})
  const runner = await opening
  try {
    for (const action of ['load','read']) {
      const pending = runner.request('slots',{action})
      child.emit('message',{...command,type:'result',result:{status:'uncertain'}})
      await pending
    }
    for (const [i,action] of ['retry','load'].entries()) {
      const pending = runner.request('slots',{action})
      const {sequence} = command
      const transitionId = String(i).repeat(32)
      const picture = {session,branch:transitionId,frameNumber:1}
      const message = {type:'slot-picture',session,branch,sequence,picture}
      for (const stale of [{session:'old'},{branch:'old'},{sequence:sequence-1},{picture:{...picture,session:'old'}}])
        child.emit('message',{...message,...stale})
      child.emit('message',message)
      await Promise.resolve()
      assert.equal(receipts.length,i+1)
      const receipt = receipts[i]
      assert.deepEqual([receipt.session,receipt.branch,receipt.sequence,receipt.transitionId],
        [session,branch,sequence,transitionId])
      assert.equal(receipt.proof,i === 0 ? previous : undefined)
      child.emit('message',{...command,type:'result',result:{status:i ? 'unavailable' : 'completed'}})
      await pending
    }
  } finally {
    child.emit('exit',0,null)
    await runner.closed
  }
})
