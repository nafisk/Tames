import {registry as legacyRegistry} from '../../fixtures/mgba.mjs'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import {join} from 'node:path'
import {test} from 'node:test'
import {deflateRawSync} from 'node:zlib'
import {backupPreferences, preferenceFiles, storePreferences} from '../../../src/data/preferences.mjs'
import {decodeLegacy} from '../../../src/data/upgrade/legacy.mjs'
import {storageFixture, snapshot} from '../../fixtures/storage.mjs'
import {build, capture, game, savedMoment} from '../../fixtures/records.mjs'
import {lockGame} from '../../../src/data/lock.mjs'
import {prepareGenerationV2, readGeneration, stageGeneration} from '../../../src/data/storage/generation.mjs'
import {initializeIndex, publishIndex, checkpointIndex, ownedIndexesV2, publishIndexV2} from '../../../src/data/storage/index.mjs'
import {pruneGenerations, pruneGenerationsV2, retainGeneration} from '../../../src/data/storage/retention.mjs'
import {saveWriter, saveWriterV2} from '../../../src/data/storage/writer.mjs'
import {checksum, fingerprintId, limits} from '../../../src/contracts/records.mjs'
import {expectedBuild} from '../../../src/systems/mgba/compat.mjs'
import {positionReader} from '../../../src/data/storage/read.mjs'
import {inspectRecoveryV2} from '../../../src/data/storage/recovery.mjs'
import {indexV2Codec} from '../../../src/data/storage/schema.mjs'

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

// Exercise the real writer with one fixed-size, battery-free GBA layout.
const stateSize = 0x61000 + 32 + 16
const frameSize = 240 * 160 * 4
const maxBytes = 5 * (limits.manifest + stateSize + frameSize) + 3 * limits.index + 32
function fixed(n) {
  const state = Buffer.alloc(stateSize)
  state.writeUInt32LE(n)
  return {frameNumber: n, activeMs: n * 5000, capturedAt: 1800000000000 + n,
    width: 240, height: 160, format: 'xrgb8888-le', cartridge: 'none', clock: 'none', build,
    payloads: {state, frame: Buffer.alloc(frameSize, n & 255)}}
}

test('autosave storage stays bounded with a fixed set of protected generations', async t => {
  const {lock, dir, write, names} = setup(t)
  const base = write(fixed(0))
  const pin = base.histories[0].current
  const next = structuredClone(base)
  next.revision++
  next.slots[1] = {locked: true, name: 'Keep', ref: pin}
  publishIndex(lock, base, next)
  const writer = saveWriter(lock)
  const count = process.env.TAMES_RETENTION_STRESS === '1' ? 10000 : 12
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
import {MessageChannel, Worker} from 'node:worker_threads'
import {runStorageWorkerV2} from '../../../src/data/storage/worker.mjs'
import {gameRunner} from '../../../src/runtime/runner.mjs'
import {gba, systemProfile, timing} from '../../../src/systems/profile.mjs'
import {createRegistry} from '../../../src/systems/registry.mjs'
import {randomUUID} from 'node:crypto'

// Exercise the shipping worker including structured clone, compression,
// publication, verification, pruning and re-opening the final position.
test('integrated autosave worker stays bounded with one locked slot through two restarts',async t=>{
  const {dir}=storageFixture(t)
  const identity=game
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

const positions = positionReader(expectedBuild)

function fixedV2(n, build = expectedBuild) {
  const frame = savedMoment(build, n, {noBattery:true})
  frame.activeMs = n * 5000
  return frame
}

async function setupV2(t) {
  const {dir:root} = storageFixture(t)
  const lock = lockGame(game, root)
  t.after(() => lock.close({abandon:true}))
  const folder = join(lock.dir, 'generations')
  const names = () => fs.readdirSync(folder)
  const current = () => ownedIndexesV2(lock).current
  const stage = n => prepareGenerationV2(fixedV2(n), true, game, positions)(lock)
  const edit = patch => {
    const base = current()
    return publishIndexV2(lock, base, {...base, ...patch, revision:base.revision + 1})
  }
  await autosave(saveWriterV2(lock, {positions}), fixedV2(0))
  return {lock, folder, root, names, current, stage, edit}
}

function migrationFiles(lock, ref, n) {
  const dir = join(lock.dir, 'v1')
  fs.mkdirSync(dir, {mode:0o700})
  const pack = bytes => deflateRawSync(bytes).toString('base64')
  const {state, frame} = fixedV2(n).payloads
  const bytes = Buffer.from(JSON.stringify({id:game.digest, version:1, style:0, scene:0, frames:n,
    game:{build:expectedBuild.revision, fingerprint:expectedBuild,
      state:pack(state), picture:pack(frame), ram:pack(Buffer.alloc(0))}}))
  const {source} = decodeLegacy(game, bytes, null)
  fs.writeFileSync(join(dir, game.digest + '.json'), bytes, {mode:0o600})
  fs.writeFileSync(join(dir, 'last.json'), JSON.stringify({id:game.digest, path:'/fixture.gba'}), {mode:0o600})
  return {...source, ref, phase:'verified', revision:2}
}

test('v2 fixed-size autosaves retain the locked slot within a constant byte bound', async t => {
  const {lock, root, folder, names, current, edit} = await setupV2(t)
  const pin = current().automatic.ref
  const migration = migrationFiles(lock, pin, 0)
  storePreferences(preferenceFiles(lock.dir, 'settings'), {smooth:true})
  backupPreferences(preferenceFiles(lock.dir, 'settings'))
  const evidence = () => snapshot(lock.dir).filter(([name]) => /^(settings|v1\/)/.test(name))
  const original = evidence()
  edit({migration, slots:[null, null, null, {name:'Keep', locked:true, ref:pin}]})
  const writer = saveWriterV2(lock, {positions})
  const count = process.env.TAMES_RETENTION_STRESS === '1' ? 10000 : 12
  // Single build, one locked generation shared with migration. Two adjacent
  // indexes cover three crash positions and up to five additional autosaves
  // (a sixth across a rotation shares the current ref). Include one stage,
  // one temporary index, the lock and the unchanged settings and v1 bytes.
  const indexBytes = 3 * limits.index + 32
  const generationBytes = limits.manifest + stateSize + frameSize
  const bound = 10 * generationBytes + indexBytes +
    original.reduce((total, [,bytes]) => total + (bytes?.length ?? 0), 0)
  let peak = 0, highBytes = 0
  const create = fs.mkdtempSync
  const hook = t.mock.method(fs, 'mkdtempSync', prefix => {
    const dir = create(prefix)
    if (prefix === join(folder, '.stage-')) {
      const copies = names().length
      peak = Math.max(peak, copies)
      assert.ok(copies <= 10)
    }
    return dir
  })
  try {
    for (let i = 1; i <= count; ++i) {
      const receipt = await autosave(writer, fixedV2(i))
      assert.equal(receipt.outcome, 'committed')
      assert.equal(receipt.revision, i + 2)
      assert.equal(receipt.cleanup, 'complete')
      assert.ok(names().length <= 9)
      if (i <= 12 || i % 100 === 0 || i === count) {
        let bytes = 0
        for (const name of fs.readdirSync(lock.dir, {recursive:true})) {
          const stat = fs.lstatSync(join(lock.dir, name))
          if (stat.isFile()) bytes += stat.size
        }
        highBytes = Math.max(highBytes, bytes)
        assert.ok(bytes <= bound)
        assert.deepEqual(readGeneration(lock, pin).payloads, fixedV2(0).payloads)
      }
      if (i % 1000 === 0) process.stderr.write('V2 committed ' + i + ' checkpoints\n')
    }
  } finally { hook.mock.restore() }
  assert.equal(peak, 9)
  assert.equal(names().length, 8)
  assert.deepEqual(evidence(), original)
  lock.close()
  const cold = lockGame(game, root)
  try {
    const {current, previous} = ownedIndexesV2(cold)
    assert.deepEqual(current.slots[3], {name:'Keep', locked:true, ref:pin})
    assert.deepEqual(current.migration, migration)
    assert.deepEqual(current.fallback, previous.automatic)
    assert.equal(current.autosaves.length, 5)
    assert.deepEqual(current.autosaves[0], current.automatic)
    assert.deepEqual(current.autosaves.slice(1), previous.autosaves.slice(0,4))
    for (let i = 0; i < 5; i++) {
      const data = positions.read(cold.dir, current, 'autosave:' + (i + 1))
      assert.equal(data.manifest.activeMs, (count - 2*i) * 5000)
      assert.deepEqual(data.payloads, fixedV2(count - 2*i).payloads)
    }
    assert.equal(readGeneration(cold,previous.autosaves[4].ref).manifest.frameNumber, count - 10)
    for (const [ref, n] of [[current.automatic.ref,count], [current.fallback.ref,count-1],
      [previous.fallback.ref,count-2], [pin,0]]) {
      assert.deepEqual(readGeneration(cold, ref).payloads, fixedV2(n).payloads)
    }
  } finally { cold.close() }
  t.diagnostic(JSON.stringify({count, peak, highBytes, maxBytes:bound}))
})

test('v2 rolls only after a verified sixth checkpoint and preserves every independent pin', async t => {
  const {lock, folder, names, current, stage, edit} = await setupV2(t)
  const slots = [1,2,3,4].map(n => ({name:String(n), locked:n % 2 === 0, ref:stage(n)}))
  const pins = {slots, undo:stage(5), preReset:stage(6)}
  edit(pins)
  const writer = saveWriterV2(lock, {positions, compress:true})
  for (let i = 1; i <= 11; i++) await autosave(writer, fixedV2(i))
  const base = current()
  const oldest = base.autosaves[4].ref
  const path = join(folder, oldest.id, 'frame.bin')
  const bytes = fs.readFileSync(path)
  for (const bad of ['autosave:0','autosave:6','autosave:01',oldest.id,oldest])
    assert.throws(() => positions.read(lock.dir,base,bad), /Unknown save position/)
  for (const autosaves of [[], [...base.autosaves,base.automatic], [base.automatic,base.automatic],
    [{...base.automatic, fingerprint:'0'.repeat(64)}], [{...base.automatic, ref:{...oldest, id:'../'}}]])
    assert.throws(() => indexV2Codec.encode({...base,autosaves}))
  assert.throws(() => edit({autosaves:base.autosaves.slice(1)}), /preserve/)
  const primary = join(lock.dir,'game.json')
  const original = fs.readFileSync(primary)
  fs.writeFileSync(primary,indexV2Codec.encode({...base, autosaves:base.autosaves.slice(1)}))
  assert.throws(current, /index pair/)
  assert.equal(pruneGenerationsV2(lock).status,'paused')
  fs.writeFileSync(primary,original)

  fs.writeFileSync(path,'corrupt')
  assert.throws(() => positions.read(lock.dir,base,'autosave:5'), /payload/)
  assert.equal(positions.read(lock.dir,base).manifest.activeMs,55000)
  await assert.rejects(autosave(writer,fixedV2(12)), /payload/)
  assert.deepEqual(current(),base)
  fs.writeFileSync(path,bytes)
  const rename = fs.renameSync
  const fault = t.mock.method(fs,'renameSync',(from,to) => {
    if (to === primary) throw Error('Interrupted replacement')
    rename(from,to)
  })
  try { await assert.rejects(writer.retry(), /Interrupted replacement/) }
  finally { fault.mock.restore() }
  assert.deepEqual(fs.readFileSync(primary),original)
  assert.deepEqual(fs.readFileSync(path),bytes)
  assert.equal(pruneGenerationsV2(lock).status,'paused')
  assert.equal((await writer.retry()).outcome,'committed')
  assert.deepEqual(current().autosaves,[current().automatic,...base.autosaves.slice(0,4)])
  assert.ok(names().includes(oldest.id)) // The previous index still owns it.
  await autosave(writer,fixedV2(13))
  assert.ok(!names().includes(oldest.id))
  for (const [key,value] of Object.entries(pins)) assert.deepEqual(current()[key],value)
})

test('v2 rechecks save permission and keeps the live mode through retry, pruning and reopen', async t => {
  const {dir:root} = storageFixture(t)
  const mode = {width:256,height:144,aspect:4/3,fps:50,sampleRate:48000,channels:2}
  const profile = systemProfile({...gba,save:gba.save,modes:[gba,mode]})
  const registry = createRegistry([{profile,builds:[expectedBuild],factory:'fixture',bridge:null}])
  let allowed = true, frame = 1
  const systems = {...registry, authorize(system, operation, evidence) {
    assert.equal(evidence.buildId,fingerprintId(expectedBuild))
    if (operation === 'play') return registry.authorize(system,operation,evidence)
    assert.equal(operation,'save')
    return allowed ? registry.authorize(system,operation,evidence) : {allowed:false}
  }}
  const player = {describe:() => ({...mode,snapshots:true,build:expectedBuild}),capture() {
    const shot = fixedV2(frame)
    shot.payloads.frame = Buffer.alloc(mode.width * mode.height * 4,frame)
    return {...shot,game,width:mode.width,height:mode.height}
  }}
  const open = () => checkpointService(player,{root,game,session:randomUUID(),lookup:registry.saveProfile,
    launch(options) {
      const {port1,port2} = new MessageChannel()
      port1.once('close',() => port1.emit('exit',0))
      port1.terminate = () => port1.close()
      void runStorageWorkerV2(port2,options,systems)
      return port1
    }})
  const service = await open()
  t.after(() => service.close({abandon:true}))
  const dir = join(root,'games',game.system,game.digest)
  const folder = join(dir,'generations')
  const names = () => fs.readdirSync(folder)
  const save = () => service.save('manual',{frameNumber:frame,activeMs:frame * 16})
  await save()
  const {fsyncSync} = fs
  let interrupted = false
  const fault = t.mock.method(fs,'fsyncSync',fd => {
    if (fs.fstatSync(fd).ino === fs.statSync(folder).ino && names().length === 2) {
      if (!interrupted) {
        interrupted = true
        throw Object.assign(Error('Interrupted generation sync.'),{code:'EIO'})
      }
      allowed = false
    }
    fsyncSync(fd)
  })
  frame++
  await assert.rejects(save(),{code:'EIO'})
  const staged = names()
  await assert.rejects(service.retry(),{code:'EUNSUPPORTED'})
  fault.mock.restore()
  assert.equal(staged.length,2)
  assert.equal(service.status().revision,1)
  await assert.rejects(service.retry(),{code:'EUNSUPPORTED'})
  allowed = true
  assert.equal((await service.retry()).revision,2)
  assert.deepEqual(names(),staged)
  for (frame = 3; frame <= 5; frame++) assert.equal((await save()).cleanup,'complete')
  assert.equal(names().length,3)
  assert.ok(staged.every(id => !names().includes(id)))
  await service.close()
  const next = await open()
  try {
    const {snapshot,frameNumber} = next.takeResume()
    assert.equal(frameNumber,5)
    assert.deepEqual(timing(snapshot),mode)
    assert.deepEqual(snapshot.payloads.frame,Buffer.alloc(mode.width * mode.height * 4,5))
  } finally { await next.close() }
})

test('v2 active time survives pause, blur, 4x, game switches and off-cycle detach', async t => {
  const {dir:root} = storageFixture(t)
  const other = {...game, digest:'b'.repeat(64)}
  async function open(identity) {
    const {port1,port2} = new MessageChannel()
    port1.once('close',() => port1.emit('exit',0))
    port1.terminate = () => port1.close()
    let frame = 0
    const player = {describe:() => ({...gba, snapshots:true, build:expectedBuild}),
      step:() => ++frame, capture:() => ({...fixedV2(frame), game:identity})}
    const service = await checkpointService(player,{root,game:identity,session:randomUUID(),launch(options) {
      void runStorageWorkerV2(port2,options,legacyRegistry)
      return port1
    }})
    t.after(() => service.close({abandon:true}))
    const resume = service.takeResume()
    frame = resume?.frameNumber ?? 0
    const runner = gameRunner(player,{now:() => 0, frameNumber:frame, activeMs:resume?.activeMs,
      yieldStep:() => {}, sleepMs:100000})
    return {runner, service, resume}
  }
  const first = await open(game)
  const {runner,service} = first
  runner.setSpeed(4)
  assert.equal(service.automatic(await runner.advance(4999)),undefined)
  const fast = await runner.advance(5000)
  assert.equal(fast.frameNumber, Math.floor(gba.fps * 20))
  assert.equal((await service.automatic(fast)).revision,1)
  await runner.advance(7100)
  assert.equal((await service.automatic(runner.pause(7100),true)).revision,2)
  assert.equal(service.automatic(await runner.advance(37100)),undefined)
  assert.equal(service.status().nextSave,10000)
  runner.resume(37100)
  for (let ms = 10000; ms <= 60000; ms += 5000) {
    const receipt = await service.automatic(await runner.advance(ms + 30000))
    assert.equal(receipt.revision,ms / 5000 + 1)
  }
  await service.automatic(runner.pause(90000),true)
  runner.resume(90000)
  const frozen = await runner.advance(97890)
  await service.save('switch',frozen)
  await service.close()
  const second = await open(other)
  assert.equal(second.resume,undefined)
  await second.service.automatic(await second.runner.advance(10000))
  assert.equal(second.service.automatic(second.runner.status()),undefined)
  assert.equal(second.service.status().nextSave,15000)
  await second.service.detach(await second.runner.advance(11000),'home')
  await second.service.close()
  const inspect = identity => {
    const lock = lockGame(identity,root)
    try {
      const {current} = ownedIndexesV2(lock)
      return current.autosaves.map((_,i) =>
        positions.read(lock.dir,current,'autosave:' + (i+1)).manifest.activeMs)
    } finally { lock.close() }
  }
  assert.deepEqual(inspect(game),[60000,50000,40000,30000,20000])
  assert.deepEqual(inspect(other),[10000])
  const reopened = await open(game)
  assert.equal(reopened.resume.activeMs,67890)
  assert.equal(reopened.resume.frameNumber,frozen.frameNumber)
  assert.equal(reopened.service.status().nextSave,70000)
  await reopened.service.automatic(await reopened.runner.advance(2110))
  await reopened.service.close()
  assert.deepEqual(inspect(game),[70000,60000,50000,40000,30000])
  assert.deepEqual(inspect(other),[10000])
})

test('v2 protects both indexes, every manual slot, undo, reset, migration, copies and live leases', async t => {
  const {lock, names, stage, edit} = await setupV2(t)
  const refs = Array.from({length:10}, (_, i) => stage(i + 1))
  const slots = refs.slice(0, 4).map((ref,i) => ({name:'Slot ' + (i+1), locked:i === 1, ref}))
  const migration = migrationFiles(lock, refs[6], 7)
  edit({slots, undo:refs[4], preReset:refs[5], migration, pins:[refs[7]]})
  const reader = retainGeneration(lock, refs[8])
  const copy = retainGeneration(lock, refs[8])
  const writer = saveWriterV2(lock, {positions})
  for (let n = 11; n <= 14; n++) assert.equal((await autosave(writer, fixedV2(n))).cleanup, 'complete')
  assert.ok(!names().includes(refs[9].id))
  reader()
  reader()
  edit({slots:[null, slots[1], null, null], undo:null, preReset:null, pins:[]})
  pruneGenerationsV2(lock)
  for (const [i, ref] of refs.slice(0, 9).entries())
    assert.deepEqual(readGeneration(lock, ref).payloads, fixedV2(i + 1).payloads)
  copy()
  edit({})
  const result = pruneGenerationsV2(lock)
  assert.equal(result.removed, 7)
  assert.deepEqual(names().filter(id => refs.some(ref => ref.id === id)).sort(), [refs[1].id, refs[6].id].sort())
})

test('v2 stops cleanup on missing or altered migration evidence and unknown settings copies', async t => {
  const {lock, current, edit, stage} = await setupV2(t)
  const migration = migrationFiles(lock, current().automatic.ref, 0)
  edit({migration})
  stage(1)
  const refuse = () => {
    const before = snapshot(lock.dir)
    assert.equal(pruneGenerationsV2(lock).status, 'paused')
    assert.deepEqual(snapshot(lock.dir), before)
  }
  const dir = join(lock.dir, 'v1')
  const path = join(dir, game.digest + '.json')
  const bytes = fs.readFileSync(path)
  fs.writeFileSync(path, 'changed')
  refuse()
  fs.unlinkSync(path)
  refuse()
  fs.writeFileSync(path, bytes, {mode:0o600})
  const settings = join(lock.dir, 'settings.json')
  fs.symlinkSync(path, settings)
  refuse()
  fs.unlinkSync(settings)
  const backup = join(lock.dir, 'settings-backup-' + randomUUID())
  fs.mkdirSync(backup, {mode:0o700})
  for (const file of [join(dir, 'extra'), join(backup, 'game.json')]) {
    fs.writeFileSync(file, bytes, {mode:0o600})
    refuse()
    fs.unlinkSync(file)
  }
  fs.rmdirSync(backup)
  assert.equal(pruneGenerationsV2(lock).removed, 1)
})

test('a v1 rollback excludes loose generations from either cleaner', t => {
  const {dir} = storageFixture(t)
  const lock = lockGame(game, join(dir, 'rollback', 'v1'))
  t.after(() => lock.close())
  const index = initializeIndex(lock)
  const ref = stageGeneration(lock, capture(1))
  publishIndex(lock, index, checkpointIndex(index, build, ref))
  stageGeneration(lock, capture(2))
  const before = snapshot(lock.dir)
  assert.equal(pruneGenerations(lock).status, 'paused')
  assert.equal(pruneGenerationsV2(lock).status, 'paused')
  assert.deepEqual(snapshot(lock.dir), before)
})

test('v2 skips rollback and refuses all cleanup on unknown reachability', async t => {
  const {lock, root, names, folder, current, stage, edit} = await setupV2(t)
  edit({})
  const loose = stage(1)
  const rollback = join(root, 'rollback', 'v1')
  fs.mkdirSync(rollback, {recursive:true, mode:0o700})
  fs.cpSync(join(root, 'games'), join(rollback, 'games'), {recursive:true})
  const archived = lockGame(game, rollback)
  try {
    const before = snapshot(rollback)
    assert.equal(pruneGenerationsV2(archived).status, 'paused')
    assert.deepEqual(snapshot(rollback), before)
  } finally { archived.close() }
  const before = snapshot(rollback)
  function refused() {
    const old = snapshot(lock.dir)
    assert.equal(pruneGenerationsV2(lock).status, 'paused')
    assert.deepEqual(snapshot(lock.dir), old)
  }
  for (const path of [join(root, 'upgrade.json'), join(lock.dir, 'transition.json'), join(lock.dir, 'import.json'),
    join(lock.dir, '.index-unfinished'), join(lock.dir, '.settings-unsafe'), join(lock.dir, '.rollback-ABC123'),
    join(folder, '.stage-ABC123'), join(folder, 'notes')]) {
    fs.writeFileSync(path, 'unknown', {mode:0o600})
    refused()
    fs.unlinkSync(path)
  }
  const index = current()
  for (const name of ['game.json', 'game.previous.json']) {
    const path = join(lock.dir, name)
    const bytes = fs.readFileSync(path)
    fs.writeFileSync(path, 'corrupt')
    refused()
    fs.unlinkSync(path)
    refused()
    fs.writeFileSync(path, bytes, {mode:0o600})
  }
  const path = join(lock.dir, 'game.json')
  const extra = {...expectedBuild, revision:'second'}
  const ambiguous = {...index, automatic:'unresolved', histories:[...index.histories,
    {fingerprint:fingerprintId(extra), current:loose, previous:null}]}
  fs.writeFileSync(path, indexV2Codec.encode(ambiguous))
  refused()
  fs.writeFileSync(path, indexV2Codec.encode(index))
  assert.equal(pruneGenerationsV2(lock).removed, 1)
  assert.ok(!names().includes(loose.id))
  assert.deepEqual(snapshot(rollback), before)
})

test('v2 resumes after the last unlink but never removes unverified surviving bytes', async t => {
  const {lock, folder, names, stage, current} = await setupV2(t)
  const active = current().automatic.ref
  const loose = stage(1)
  const dir = join(folder, '.retired-' + loose.id + '-' + loose.hash)
  const stop = t.mock.method(fs, 'rmdirSync', path => {
    assert.equal(path, dir)
    throw Error('interrupted')
  })
  try { assert.throws(() => pruneGenerationsV2(lock), /interrupted/) }
  finally { stop.mock.restore() }
  assert.deepEqual(fs.readdirSync(dir), [])
  stage(2)
  const extra = join(dir, 'frame.bin')
  fs.writeFileSync(extra, 'preserved', {mode:0o600})
  const before = snapshot(folder)
  assert.equal(pruneGenerationsV2(lock).status, 'paused')
  assert.deepEqual(snapshot(folder), before)
  fs.unlinkSync(extra)
  assert.equal(pruneGenerationsV2(lock).status, 'complete')
  assert.deepEqual(names(), [active.id])
  assert.deepEqual(readGeneration(lock, active).payloads, fixedV2(0).payloads)
})

test('v2 preserves two positions in 64 histories and requires recovery before build 65 can save', async t => {
  const {lock, names, current, folder} = await setupV2(t)
  const builds = Array.from({length:65}, (_, i) => ({...expectedBuild, revision:'fixture-' + i}))
  const sources = builds.map(build => ({loader:'gba-v11', fingerprint:fingerprintId(build)}))
  const reader = build => positionReader(build, () => sources)
  const histories = builds.slice(0,64).map((build,i) => {
    const stage = n => prepareGenerationV2(fixedV2(n, build), true, game, reader(build))(lock)
    return {fingerprint:sources[i].fingerprint, previous:stage(i * 2 + 1), current:stage(i * 2 + 2)}
  })
  const active = row => ({fingerprint:row.fingerprint, ref:row.current})
  const index = {...current(), histories, automatic:active(histories[63]), fallback:active(histories[62])}
  fs.writeFileSync(join(lock.dir, 'game.json'), indexV2Codec.encode(index))
  assert.equal(pruneGenerationsV2(lock).removed, 1)
  assert.equal(names().length, 128)
  const before = snapshot(folder)
  const last = reader(builds[64])
  assert.equal(inspectRecoveryV2(lock, last).reason, 'history-limit')
  assert.throws(() => saveWriterV2(lock, {positions:last}), {code:'EHISTORY'})
  assert.throws(() => checkpointIndex(index, builds[64], index.automatic.ref), {code:'EHISTORY'})
  assert.deepEqual(snapshot(folder), before)
  const former = reader(builds[0])
  assert.equal(former.read(lock.dir, current()).manifest.frameNumber, 128)
  const writer = saveWriterV2(lock, {positions:former, compress:true})
  const reply = await autosave(writer, fixedV2(129, builds[0]))
  assert.equal(reply.cleanup, 'complete')
  const next = current()
  assert.equal(next.histories.length, 64)
  assert.deepEqual(next.fallback, index.automatic)
  assert.deepEqual(next.histories[0].previous, histories[0].current)
  assert.equal(names().length, 129)
  await autosave(writer, fixedV2(130, builds[0]))
  assert.ok(!names().includes(histories[0].previous.id))
  assert.equal(names().length, 129)
  for (const row of current().histories) {
    for (const ref of [row.current, row.previous])
      assert.equal(fingerprintId(readGeneration(lock, ref).manifest.build), row.fingerprint)
  }
})

test('v2 rechecks unfinished operations after retirement and before removing any bytes', async t => {
  const {lock, stage, folder, names} = await setupV2(t)
  const orphan = stage(2)
  const journal = join(lock.dir, 'transition.json')
  const {fsyncSync} = fs
  const fault = t.mock.method(fs, 'fsyncSync', fd => {
    if (!fs.existsSync(journal) && names().some(name => name.startsWith('.retired-')))
      fs.writeFileSync(journal, 'pending', {mode:0o600})
    fsyncSync(fd)
  })
  assert.equal(pruneGenerationsV2(lock).status, 'paused')
  fault.mock.restore()
  const retired = join(folder, '.retired-' + orphan.id + '-' + orphan.hash)
  const before = snapshot(retired)
  assert.equal(before.length, 3)
  assert.equal(pruneGenerationsV2(lock).removed, 0)
  assert.deepEqual(snapshot(retired), before)
  fs.unlinkSync(journal)
  assert.equal(pruneGenerationsV2(lock).removed, 1)
  assert.ok(!fs.existsSync(retired))
})
