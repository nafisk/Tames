import assert from 'node:assert/strict'
import {test} from 'node:test'
import fs from 'node:fs'
import {join} from 'node:path'
import {storageFixture, snapshot} from '../../fixtures/storage.mjs'
import {game, build, capture} from '../../fixtures/records.mjs'
import {lockGame} from '../../../src/data/lock.mjs'
import {stageGeneration} from '../../../src/data/storage/generation.mjs'
import {checkpointIndex, classifyIndexes, initializeIndex, publishIndex} from '../../../src/data/storage/index.mjs'
import {commitTransition, resolveTransition} from '../../../src/data/storage/transition.mjs'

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
import {mgba} from '../../../src/systems/mgba/mgba.mjs'
import {clockRom} from '../../fixtures/cartridges.mjs'
import {generationSnapshot} from '../../../src/contracts/snapshot.mjs'
import {inspectRecovery,readRecoveryChoice} from '../../../src/data/storage/recovery.mjs'
import {readGeneration} from '../../../src/data/storage/read.mjs'
import {checksum} from '../../../src/contracts/records.mjs'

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
