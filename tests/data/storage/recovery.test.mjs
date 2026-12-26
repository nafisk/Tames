import assert from 'node:assert/strict'
import fs from 'node:fs'
import {join} from 'node:path'
import {test} from 'node:test'
import {storageFixture, snapshot} from '../../fixtures/storage.mjs'
import {build, game, capture} from '../../fixtures/records.mjs'
import {lockGame} from '../../../src/data/lock.mjs'
import {checkpointIndex, initializeIndex, publishIndex} from '../../../src/data/storage/index.mjs'
import {stageGeneration} from '../../../src/data/storage/generation.mjs'
import {checksum} from '../../../src/contracts/records.mjs'
import {encodeRecord} from '../../../src/data/storage/schema.mjs'
import {inspectRecovery, openFailure, readRecoveryChoice, recoveryFailure, restoreEarlier} from '../../../src/data/storage/recovery.mjs'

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

test('an unverified or mismatched restore cannot create a backup or publish the earlier save', t => {
  const f = setup(t)
  fs.unlinkSync(f.file(2, 'frame.bin'))
  const shown = f.inspect()
  assert.deepEqual(shown.earlier.ref, f.refs[0])
  const before = f.snapshot()
  for (const result of [undefined, true, {id:f.refs[1].hash}]) {
    const verify = (position, ref) => {
      assert.equal(position.manifest.id, f.refs[0].id)
      assert.deepEqual(ref, f.refs[0])
      return result
    }
    assert.throws(() => restoreEarlier(f.lock, {build, shown, verify, confirmed:'restore-earlier',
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
