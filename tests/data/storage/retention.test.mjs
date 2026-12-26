import assert from 'node:assert/strict'
import fs from 'node:fs'
import {join} from 'node:path'
import {test} from 'node:test'
import {storageFixture} from '../../fixtures/storage.mjs'
import {build, capture, game} from '../../fixtures/records.mjs'
import {lockGame} from '../../../src/data/lock.mjs'
import {readGeneration, stageGeneration} from '../../../src/data/storage/generation.mjs'
import {initializeIndex, publishIndex, checkpointIndex} from '../../../src/data/storage/index.mjs'
import {pruneGenerations, retainGeneration} from '../../../src/data/storage/retention.mjs'
import {saveWriter} from '../../../src/data/storage/writer.mjs'
import {checksum, limits} from '../../../src/contracts/records.mjs'

function setup(t, identity = game) {
  const io = storageFixture(t)
  const lock = lockGame(identity, io.dir)
  t.after(() => lock.close({abandon: true}))
  const dir = join(lock.dir, 'generations')
  const write = snapshot => {
    const base = initializeIndex(lock)
    const ref = stageGeneration(lock, snapshot, base.histories[0]?.current.id)
    return publishIndex(lock, base, checkpointIndex(base, build, ref))
  }
  return {lock, dir, write, names: () => fs.readdirSync(dir)}
}

function autosave(writer, snapshot) {
  const state = writer.status()
  return writer.submit({...state, kind: 'autosave', sequence: state.sequence + 1, snapshot})
}

// Exercise the real writer and filesystem with a constant-size test
// system. The separate GBA tests use full frames and cartridge data.
function fixed(n) {
  const state = Buffer.alloc(128)
  state.writeUInt32LE(n)
  return {frameNumber: n, activeMs: n * 5000, capturedAt: 1800000000000 + n,
    width: 8, height: 8, format: 'xrgb8888-le', cartridge: 'none', clock: 'none', build,
    payloads: {state, frame: Buffer.alloc(256, n & 255)}}
}

test('autosave storage stays bounded with a fixed set of protected generations', async t => {
  const {lock, dir, write, names} = setup(t, {...game, system: 'fixture'})
  const base = write(fixed(0))
  const pin = base.histories[0].current
  const next = structuredClone(base)
  next.revision++
  next.slots[1] = {locked: true, name: 'Keep', ref: pin}
  publishIndex(lock, base, next)
  const writer = saveWriter(lock)
  const count = process.env.TAMES_RETENTION_STRESS === '1' ? 10000 : 12
  const maxBytes = 5 * (limits.manifest + 384) + 3 * limits.index + 32
  let high = 0, highBytes = 0
  const mkdtemp = fs.mkdtempSync
  fs.mkdtempSync = function (prefix, ...args) {
    const stage = mkdtemp(prefix, ...args)
    if (prefix === join(dir, '.stage-')) {
      const total = names().length
      high = Math.max(high, total)
      assert.ok(total <= 5)
    }
    return stage
  }
  try {
    for (let i = 1; i <= count; ++i) {
      const result = await autosave(writer, fixed(i))
      assert.equal(result.outcome, 'committed')
      assert.equal(result.cleanup, 'complete')
      assert.ok(names().length <= 4)
      if (i % 100 === 0 || i === count) {
        const entries = fs.readdirSync(lock.dir, {recursive: true})
        let bytes = 0
        for (const name of entries) {
          const stat = fs.lstatSync(join(lock.dir, name))
          if (stat.isFile()) bytes += stat.size
        }
        highBytes = Math.max(highBytes, bytes)
        assert.ok(bytes <= maxBytes)
        assert.deepEqual(readGeneration(lock, pin).payloads, fixed(0).payloads)
      }
      if (i % 1000 === 0) process.stderr.write('Saved ' + i + ' checkpoints, peak ' + high + ' copies\n')
    }
  } finally { fs.mkdtempSync = mkdtemp }
  assert.equal(high, 5)
  assert.equal(names().length, 4)
  assert.deepEqual(readGeneration(lock, initializeIndex(lock).histories[0].current).payloads, fixed(count).payloads)
  t.diagnostic(JSON.stringify({count, high, highBytes, maxBytes}))
})

test('a retired name or partial staging name alone never authorizes deletion', t => {
  const {lock, dir, write} = setup(t)
  write(capture(1))
  const ref = stageGeneration(lock, capture(2))
  const release = retainGeneration(lock, ref)
  const retired = join(dir, '.retired-' + ref.id)
  fs.renameSync(join(dir, ref.id), retired)
  const partial = join(dir, '.stage-ABC123')
  fs.mkdirSync(partial, {mode: 0o700})
  const unknown = join(partial, 'battery.srm')
  fs.writeFileSync(unknown, 'keep me', {mode: 0o600})
  for (let i = 0; i < 2; i++) {
    assert.equal(pruneGenerations(lock).removed, 0)
    assert.deepEqual(fs.readFileSync(join(retired, 'battery.srm')), capture(2).payloads.battery)
    assert.equal(fs.readFileSync(unknown, 'utf8'), 'keep me')
  }
  release()
})

test('protects both indexes, both slot states, undo, migration, restore and overlapping export pins', t => {
  const {lock, write, names} = setup(t)
  const base = write(capture(1))
  const refs = Array.from({length: 7}, (_, i) => stageGeneration(lock, capture(i + 2)))
  const next = structuredClone(base)
  next.revision++
  next.slots[0] = {name: 'Open', locked: false, ref: refs[0]}
  next.slots[2] = {name: 'Keep', locked: true, ref: refs[1]}
  next.undo = refs[2]
  next.migration = {digest: game.digest, checkpoint: checksum('legacy'), battery: null,
    ref: refs[3], phase: 'converted', revision: next.revision}
  next.pins = [refs[4]]
  publishIndex(lock, base, next)
  const releaseA = retainGeneration(lock, refs[5])
  const releaseB = retainGeneration(lock, refs[5])
  const restore = retainGeneration(lock, refs[6])
  const old = write(capture(9))
  write(capture(10))
  const newest = write(capture(11))
  const result = pruneGenerations(lock)
  assert.equal(result.removed, 1)
  assert.equal(names().length, 10)
  assert.ok(names().includes(old.histories[0].current.id))
  assert.equal(names().includes(base.histories[0].current.id), false)
  for (const [i, ref] of refs.entries())
    assert.deepEqual(readGeneration(lock, ref).payloads, capture(i + 2).payloads)
  releaseA()
  releaseA()
  assert.equal(pruneGenerations(lock).removed, 0)
  releaseB()
  restore()
  assert.equal(pruneGenerations(lock).removed, 2)
  const cleared = structuredClone(newest)
  cleared.revision++
  cleared.undo = null
  cleared.slots[0] = null
  publishIndex(lock, newest, cleared)
  pruneGenerations(lock)
  assert.ok(names().includes(refs[0].id))
  assert.ok(names().includes(refs[2].id))
  write(capture(12))
  pruneGenerations(lock)
  assert.ok(!names().includes(refs[0].id))
  assert.ok(!names().includes(refs[2].id))
  for (const i of [1, 3, 4]) assert.deepEqual(readGeneration(lock, refs[i]).payloads, capture(i + 2).payloads)
})

test('missing, corrupt, pending or conflicting indexes pause cleanup before any deletion', t => {
  const {lock, write, names} = setup(t)
  for (let n = 1; n <= 5; n++) write(capture(n))
  const before = names()
  const remove = t.mock.method(fs, 'unlinkSync')
  const rmdir = t.mock.method(fs, 'rmdirSync')
  const current = join(lock.dir, 'game.json')
  const previous = join(lock.dir, 'game.previous.json')
  for (const path of [current, previous]) {
    const bytes = fs.readFileSync(path)
    fs.writeFileSync(path, 'bad')
    assert.equal(pruneGenerations(lock).status, 'paused')
    fs.renameSync(path, path + '.unreadable')
    assert.equal(pruneGenerations(lock).status, 'paused')
    fs.writeFileSync(path, bytes, {mode: 0o600})
  }
  fs.writeFileSync(join(lock.dir, 'transition.json'), 'pending', {mode: 0o600})
  assert.equal(pruneGenerations(lock).status, 'paused')
  assert.deepEqual(names(), before)
  assert.equal(remove.mock.callCount(), 0)
  assert.equal(rmdir.mock.callCount(), 0)
  lock.close()
  assert.throws(() => pruneGenerations(lock), /closed/)
})

test('failed low-space staging preserves all pinned bytes and retry commits the frozen frame', async t => {
  const {lock, names, write} = setup(t)
  const base = write(capture(1))
  const pin = base.histories[0].current
  const release = retainGeneration(lock, pin)
  const writer = saveWriter(lock)
  const original = fs.writeFileSync
  const fault = t.mock.method(fs, 'writeFileSync', (fd, bytes, ...args) => {
    if (bytes.length === 65536) throw Object.assign(Error('disk full'), {code: 'ENOSPC'})
    return original(fd, bytes, ...args)
  })
  const moment = capture(8)
  await assert.rejects(autosave(writer, moment), {code: 'ENOSPC'})
  fault.mock.restore()
  moment.payloads.battery.fill(0)
  assert.equal(writer.status().failed, true)
  assert.deepEqual(initializeIndex(lock), base)
  assert.deepEqual(names(), [pin.id])
  assert.equal((await writer.retry()).outcome, 'committed')
  assert.deepEqual(readGeneration(lock, initializeIndex(lock).histories[0].current).payloads, capture(8).payloads)
  assert.deepEqual(readGeneration(lock, pin).payloads, capture(1).payloads)
  release()
})

test('an interrupted deletion resumes only with intact retirement evidence', t => {
  const {lock, write, names, dir} = setup(t)
  for (let i = 0; i < 4; i++) write(capture(i))
  const unlink = fs.unlinkSync
  let deleted = 0
  const fault = t.mock.method(fs, 'unlinkSync', file => {
    if (++deleted === 2) throw Error('offline')
    unlink(file)
  })
  assert.throws(() => pruneGenerations(lock), /offline/)
  fault.mock.restore()
  const retired = names().find(name => name.startsWith('.retired-'))
  const file = join(dir, retired, 'manifest.json')
  const bytes = fs.readFileSync(file)
  fs.writeFileSync(file, 'changed')
  assert.equal(pruneGenerations(lock).removed, 0)
  fs.writeFileSync(file, bytes)
  assert.equal(pruneGenerations(lock).removed, 1)
  assert.equal(names().length, 3)
  assert.equal(pruneGenerations(lock).removed, 0)
})

test('cleanup does not follow links or remove damaged and foreign generation contents', t => {
  const {lock, dir, write, names} = setup(t)
  const source = write(capture(1)).histories[0].current
  const invalid = stageGeneration(lock, capture(2))
  fs.writeFileSync(join(dir, invalid.id, 'battery.srm'), 'keep')
  const alias = 'd'.repeat(32)
  fs.symlinkSync(join(dir, source.id), join(dir, alias))
  const unknown = stageGeneration(lock, capture(3))
  fs.writeFileSync(join(dir, unknown.id, 'user-notes'), 'important', {mode: 0o600})
  const before = names()
  assert.equal(pruneGenerations(lock).unknown, 3)
  assert.deepEqual(names(), before)
  assert.deepEqual(readGeneration(lock, source).payloads, capture(1).payloads)
})

test('damage to a protected payload prevents cleanup even when both index files still parse', t => {
  const {lock, dir, write, names} = setup(t)
  let latest
  for (let n = 1; n <= 5; n++) latest = write(capture(n))
  const before = names()
  const path = join(dir, latest.histories[0].current.id, 'state.bin')
  fs.writeFileSync(path, 'bad')
  assert.throws(() => pruneGenerations(lock), /payload/)
  assert.deepEqual(names(), before)
})

test('a failed cleanup flush never replays a committed save and the next write finishes cleanup', async t => {
  const {lock, names, write} = setup(t)
  for (let n = 1; n <= 3; n++) write(capture(n))
  const writer = saveWriter(lock)
  const sync = fs.fsyncSync
  const fault = t.mock.method(fs, 'fsyncSync', fd => {
    if (names().some(name => name.startsWith('.retired-'))) throw Error('failed retirement sync')
    sync(fd)
  })
  const committed = await autosave(writer, capture(4))
  fault.mock.restore()
  assert.equal(committed.outcome, 'committed')
  assert.equal(committed.cleanup, 'paused')
  assert.equal(initializeIndex(lock).revision, 4)
  assert.equal(writer.status().failed, false)
  assert.throws(() => writer.retry(), /No failed save/)
  const next = await autosave(writer, capture(5))
  assert.equal(next.revision, 5)
  assert.equal(next.cleanup, 'complete')
  assert.equal(names().length, 3)
  assert.deepEqual(readGeneration(lock, initializeIndex(lock).histories[0].current).payloads, capture(5).payloads)
})

test('rechecking a retirement after rename protects against index damage before unlink', t => {
  const {lock, dir, names, write} = setup(t)
  for (let n = 1; n <= 4; n++) write(capture(n))
  const sync = fs.fsyncSync
  const path = join(lock.dir, 'game.previous.json')
  const before = fs.readFileSync(path)
  const fault = t.mock.method(fs, 'fsyncSync', fd => {
    if (names().some(name => name.startsWith('.retired-'))) fs.writeFileSync(path, 'lost')
    sync(fd)
  })
  assert.equal(pruneGenerations(lock).status, 'paused')
  fault.mock.restore()
  const retired = names().find(name => name.startsWith('.retired-'))
  assert.deepEqual(fs.readFileSync(join(dir, retired, 'battery.srm')), capture(1).payloads.battery)
  assert.equal(pruneGenerations(lock).removed, 0)
  fs.writeFileSync(path, before)
  assert.equal(pruneGenerations(lock).removed, 1)
})

for (const fresh of [true, false]) {
  test('retry after a generation rename uses the same copy even without room for another, fresh=' + fresh, async t => {
    const {lock, write, names, dir} = setup(t)
    if (!fresh) write(capture(1))
    const writer = saveWriter(lock)
    const expected = fresh ? 1 : 2
    const sync = fs.fsyncSync
    const fault = t.mock.method(fs, 'fsyncSync', fd => {
      if (fs.existsSync(dir) && fs.fstatSync(fd).ino === fs.lstatSync(dir).ino && names().length === expected &&
          names().every(name => /^[a-f0-9]{32}$/.test(name))) throw Error('failed generation flush')
      sync(fd)
    })
    await assert.rejects(autosave(writer, capture(7)), /generation flush/)
    const staged = names()
    assert.equal(staged.length, expected)
    const full = t.mock.method(fs, 'mkdtempSync', () => { throw Error('no spare space') })
    await assert.rejects(writer.retry(), /generation flush/)
    assert.deepEqual(names(), staged)
    fault.mock.restore()
    assert.equal(pruneGenerations(lock).removed, 0)
    const done = await writer.retry()
    assert.equal(full.mock.callCount(), 0)
    full.mock.restore()
    assert.equal(done.outcome, 'committed')
    assert.deepEqual(names(), staged)
    assert.deepEqual(readGeneration(lock, initializeIndex(lock).histories[0].current).payloads, capture(7).payloads)
  })
}

test('a staged generation changed before low-space retry cannot become current', async t => {
  const {lock, dir, write, names} = setup(t)
  const base = write(capture(3))
  const writer = saveWriter(lock)
  const sync = fs.fsyncSync
  const fault = t.mock.method(fs, 'fsyncSync', fd => {
    if (fs.fstatSync(fd).ino === fs.lstatSync(dir).ino && names().length === 2)
      throw Error('pending directory sync')
    sync(fd)
  })
  await assert.rejects(autosave(writer, capture(4)), /pending directory sync/)
  fault.mock.restore()
  const staged = names().find(name => name !== base.histories[0].current.id)
  fs.writeFileSync(join(dir, staged, 'frame.bin'), 'changed')
  await assert.rejects(writer.retry(), /payload/)
  assert.deepEqual(initializeIndex(lock), base)
  assert.equal(pruneGenerations(lock).removed, 0)
  assert.equal(writer.status().failed, true)
})

import {checkpointService} from '../../../src/runtime/checkpoints.mjs'
import {Worker} from 'node:worker_threads'
import {randomUUID} from 'node:crypto'

// Exercise the shipping worker including structured clone, compression,
// publication, verification, pruning and re-opening the final position.
test('integrated autosave worker stays bounded with one locked slot through two restarts',async t=>{
  const {dir}=storageFixture(t)
  const identity={...game,system:'fixture'}
  const count=process.env.TAMES_WORKER_STRESS==='1'?10000:12
  let number=0
  const player={describe:()=>({snapshots:true,build}),capture:()=>({...fixed(number),game:identity})}
  const launch=workerData=>new Worker(new URL('../../fixtures/retention-worker.mjs',import.meta.url),{workerData})
  const open=()=>checkpointService(player,{game:identity,root:dir,session:randomUUID(),launch})
  const owner=lockGame(identity,dir)
  const folder=owner.dir
  const index=initializeIndex(owner)
  const ref=stageGeneration(owner,fixed(0))
  const next=checkpointIndex(index,build,ref)
  next.slots[0]={name:'Keep',locked:true,ref}
  publishIndex(owner,index,next)
  owner.close()
  const names=()=>fs.readdirSync(join(folder,'generations'))
  const pinned=join(folder,'generations',ref.id)
  const original=fs.readdirSync(pinned).map(name=>[name,fs.readFileSync(join(pinned,name))])
  const maxBytes=5*(limits.manifest+384)+3*limits.index+32
  let high=0,highBytes=0
  const service=await open()
  try {
    assert.equal(service.takeResume().frameNumber,0)
    for (number=1;number<=count;number++) {
      const receipt=await service.automatic({frameNumber:number,activeMs:number*5000})
      assert.equal(receipt.outcome,'committed')
      assert.equal(receipt.sequence,number)
      assert.equal(receipt.cleanup,'complete')
      const committed=names().length
      high=Math.max(high,committed)
      assert.ok(committed<=4)
      if (number%100===0 || number===count) {
        const total=fs.readdirSync(folder,{recursive:true}).reduce((sum,name)=>{
          const stat=fs.lstatSync(join(folder,name))
          return sum+(stat.isFile()?stat.size:0)
        },0)
        highBytes=Math.max(total,highBytes)
        assert.ok(total<=maxBytes)
        for (const [name,bytes] of original) assert.deepEqual(fs.readFileSync(join(pinned,name)),bytes)
      }
      if (number%1000===0) process.stderr.write('Worker committed '+number+' checkpoints\n')
    }
  } finally { await service.close({abandon:true}) }
  assert.equal(high,4)
  for (let i=0;i<2;i++) {
    const resumed=await open()
    try {
      const last=resumed.takeResume()
      assert.equal(last.frameNumber,count)
      assert.equal(last.activeMs,count*5000)
      assert.deepEqual(last.snapshot.payloads,fixed(count).payloads)
      const saved=await resumed.slots({action:'read'})
      assert.equal(saved.slots[0].locked,true)
      assert.deepEqual(saved.slots[0].ref,ref)
      assert.deepEqual(Buffer.from(saved.slots[0].frame),fixed(0).payloads.frame)
    } finally { await resumed.close({abandon:true}) }
  }
  t.diagnostic(JSON.stringify({count,high,highBytes,maxBytes}))
})
