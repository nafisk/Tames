import assert from 'node:assert/strict'
import {test} from 'node:test'
import {snapshot, storageFixture} from '../../fixtures/storage.mjs'
import {game, capture, build, savedMoment} from '../../fixtures/records.mjs'
import {expectedBuild} from '../../../src/systems/mgba/compat.mjs'
import {positionReader} from '../../../src/data/storage/read.mjs'
import {prepareGenerationV2} from '../../../src/data/storage/generation.mjs'
import {classifyIndexesV2, ownedIndexesV2, publishIndexV2, verifyReferences} from '../../../src/data/storage/index.mjs'
import {readSlotsV2} from '../../../src/data/storage/slots.mjs'
import {saveWriterV2} from '../../../src/data/storage/writer.mjs'
import {retainGeneration} from '../../../src/data/storage/retention.mjs'
import {indexV2Codec} from '../../../src/data/storage/schema.mjs'
import {resolveTransitionV2} from '../../../src/data/storage/transition.mjs'
import {lockGame} from '../../../src/data/lock.mjs'
import {initializeIndex, publishIndex, checkpointIndex} from '../../../src/data/storage/index.mjs'
import {stageGeneration} from '../../../src/data/storage/generation.mjs'
import {dismissUndo, editSlot, loadSlot, readSlots, undoLoad} from '../../../src/data/storage/slots.mjs'
import fs from 'node:fs'
import {join} from 'node:path'
import {readGeneration} from '../../../src/data/storage/generation.mjs'
import {saveWriter} from '../../../src/data/storage/writer.mjs'
import {generationSnapshot, sealSnapshot} from '../../../src/contracts/snapshot.mjs'
import {captureMoment} from '../../../src/runtime/snapshot.mjs'
import {clockRom} from '../../fixtures/cartridges.mjs'
import {mgba} from '../../fixtures/mgba.mjs'
import {testRom} from '../../../src/diagnostics/test-rom.mjs'
import {checksum} from '../../../src/contracts/records.mjs'

const positions = positionReader(expectedBuild)
const moment = n => savedMoment(expectedBuild, n, {clock:true})
function commit(writer, n, kind = 'autosave') {
  const state = writer.status()
  return writer.submit({...state, kind, sequence:state.sequence + 1, snapshot:moment(n)})
}

async function isolatedSlot(t, patch = () => ({})) {
  const {dir} = storageFixture(t)
  const lock = lockGame(game, dir)
  t.after(() => lock.close({abandon:true}))
  await commit(saveWriterV2(lock, {positions}), 1)
  const current = () => ownedIndexesV2(lock).current
  const base = current()
  const ref = prepareGenerationV2(moment(2), false, game, positions)(lock)
  const slot = {name:'Harbor', locked:true, ref}
  const edit = changes => {
    const before = current()
    return publishIndexV2(lock, before, {...before, revision:before.revision+1, ...changes})
  }
  edit({slots:[null,slot,null,null], ...patch(ref,base)})
  const folder = join(lock.dir, 'generations', ref.id)
  const path = join(folder, 'state.bin')
  fs.writeFileSync(path, 'short')
  return {lock, dir, slot, folder, path, current, edit}
}

test('v2 damaged locked Slot 2 survives autosave, interrupted detach, retry and a cold restart', async t => {
  const {lock,dir,slot,folder,path,current} = await isolatedSlot(t)
  const original = snapshot(folder)
  assert.throws(() => verifyReferences(lock,current()))
  const writer = saveWriterV2(lock, {positions})
  for (let n=3;n<=6;n++) {
    const reply = await commit(writer,n)
    assert.equal(reply.cleanup,'complete')
    assert.deepEqual(current().slots[1],slot)
  }
  const {fsyncSync} = fs
  let count = 0
  const fault = t.mock.method(fs, 'fsyncSync', fd => {
    if (fs.fstatSync(fd).isDirectory() && classifyIndexesV2(lock).uncertain && ++count===2)
      throw Error('flush failed')
    fsyncSync(fd)
  })
  try { await assert.rejects(commit(writer,7,'detach'),/flush failed/) }
  finally { fault.mock.restore() }
  fs.writeFileSync(path,'other')
  await assert.rejects(writer.retry())
  fs.writeFileSync(path,'short')
  assert.equal((await writer.retry()).outcome,'committed')
  assert.equal(writer.status().closed,true)
  lock.close()
  const reopened = lockGame(game,dir)
  try {
    const index = ownedIndexesV2(reopened).current
    assert.deepEqual(index.slots[1],slot)
    assert.deepEqual(positions.read(reopened.dir,index).payloads,moment(7).payloads)
    assert.deepEqual(readSlotsV2(reopened,positions).slots[1],{...slot,number:2,damaged:true})
    assert.deepEqual(snapshot(folder),original)
  } finally { reopened.close() }
})

test('v2 isolation cannot rename, unlock, add, drop or redirect a damaged slot',async t=>{
  const {lock,slot,path,current,edit} = await isolatedSlot(t)
  const before = snapshot(lock.dir)
  for (const change of [null,{...slot,locked:false},{...slot,name:'Other'},
    {...slot,ref:current().automatic.ref}])
    assert.throws(()=>edit({slots:[null,change,null,null]}))
  assert.throws(()=>edit({slots:[slot,slot,null,null]}))
  assert.throws(()=>edit({pins:[slot.ref]}))
  assert.deepEqual(snapshot(lock.dir),before)
  const release = retainGeneration(lock,slot.ref)
  assert.throws(()=>edit({}))
  release()
  fs.unlinkSync(path)
  fs.symlinkSync(join(lock.dir,'game.json'),path)
  assert.throws(()=>edit({}))
  fs.unlinkSync(path)
  assert.equal(edit({}).revision,3)
})

test('v2 isolation rejects a shared previous pin, conflicting identity, journal and invalid v1 data',async t=>{
  const {lock,current,slot,edit} = await isolatedSlot(t)
  const path = join(lock.dir,'game.previous.json')
  const previous = ownedIndexesV2(lock).previous
  const other = {...slot.ref,hash:checksum('other')}
  for (const patch of [{undo:slot.ref},{preReset:slot.ref},{pins:[slot.ref]},
    {slots:[null,{...slot,ref:other},null,null]}]) {
    fs.writeFileSync(path,indexV2Codec.encode({...previous,...patch}))
    assert.throws(()=>edit({}))
  }
  fs.writeFileSync(path,indexV2Codec.encode(previous))
  fs.writeFileSync(join(lock.dir,'import.json'),'pending',{mode:0o600})
  assert.throws(()=>edit({}))
  fs.unlinkSync(join(lock.dir,'import.json'))
  assert.deepEqual(current().slots[1],slot)
  const {dir} = storageFixture(t)
  const legacy = lockGame(game,dir)
  try {
    const base = initializeIndex(legacy)
    const ref = stageGeneration(legacy,capture(1))
    const next = {...base,revision:1,slots:[null,{...slot,ref},null]}
    publishIndex(legacy,base,next)
    fs.unlinkSync(join(legacy.dir,'generations',ref.id,'state.bin'))
    assert.throws(()=>publishIndex(legacy,next,{...next,revision:2}))
    assert.throws(()=>saveWriterV2(legacy,{positions}))
  } finally { legacy.close() }
})

test('v2 replay compares both journal images and rechecks the isolated bytes on retry', async t => {
  const {lock,slot,path,current} = await isolatedSlot(t)
  const prior = current()
  const bytes = indexV2Codec.encode(prior)
  const file = join(lock.dir,'transition.json')
  const previous = join(lock.dir,'game.previous.json')
  const original = checksum(fs.readFileSync(previous))
  const next = {...prior,revision:prior.revision+1,undo:prior.automatic.ref}
  const stage = candidate => {
    const record = {version:2,id:'b'.repeat(32),operation:'load',previous:original,
      before:bytes.toString('base64'),after:indexV2Codec.encode(candidate).toString('base64')}
    fs.writeFileSync(file,JSON.stringify({record,checksum:checksum(JSON.stringify(record))}),{mode:0o600})
  }
  stage({...next,undo:slot.ref})
  assert.throws(()=>resolveTransitionV2(lock))
  stage({...next,slots:[null,null,null,null]})
  assert.throws(()=>resolveTransitionV2(lock))
  assert.ok(fs.existsSync(file))
  stage(next)
  assert.equal(resolveTransitionV2(lock).outcome,'rolled-back')
  assert.deepEqual(current(),prior)
  stage(next)
  fs.writeFileSync(previous,bytes)
  fs.writeFileSync(join(lock.dir,'game.json'),indexV2Codec.encode(next))
  const fault = t.mock.method(fs,'unlinkSync',()=>{throw Error('interrupted')})
  try { assert.throws(()=>resolveTransitionV2(lock),/interrupted/) }
  finally { fault.mock.restore() }
  fs.writeFileSync(path,'changed')
  assert.throws(()=>resolveTransitionV2(lock))
  fs.writeFileSync(path,'short')
  assert.equal(resolveTransitionV2(lock).outcome,'completed')
  assert.deepEqual(current(),next)
  assert.equal(resolveTransitionV2(lock).outcome,'none')
})

test('v2 never stages against changed slot metadata at the same revision', async t => {
  const {lock,current} = await isolatedSlot(t)
  const writer = saveWriterV2(lock,{positions})
  const index = current()
  index.slots[1].locked = false
  fs.writeFileSync(join(lock.dir,'game.json'),indexV2Codec.encode(index))
  const before = snapshot(lock.dir)
  await assert.rejects(commit(writer,3),/revision changed/)
  assert.deepEqual(snapshot(lock.dir),before)
})

function setup(t) {
  const {dir} = storageFixture(t)
  let lock = lockGame(game, dir)
  t.after(() => lock.close({abandon: true}))
  const restart = () => { lock.close(); lock = lockGame(game, dir) }
  const read = () => readSlots(lock, build)
  const save = seed => {
    const base = initializeIndex(lock)
    const ref = stageGeneration(lock, capture(seed))
    publishIndex(lock, base, checkpointIndex(base, build, ref))
  }
  const edit = (action, number, options) =>
    editSlot(lock, {action, number, revision: read().revision, ...options})
  save(1)
  return {restart, read, save, edit}
}

test('three numbered slots retain their own frame, name, time and lock through autosaves and restart', t => {
  const {read, save, edit, restart} = setup(t)
  const first = read()
  assert.deepEqual(first.slots.map(s => [s.number, s.ref]), [[1, null], [2, null], [3, null]])
  for (const number of [1, 2, 3]) {
    const snapshot = capture(10 + number)
    edit('save', number, {snapshot})
    snapshot.payloads.frame.fill(0)
    const row = read().slots[number - 1]
    assert.deepEqual(row.frame, capture(10 + number).payloads.frame)
    assert.equal(row.capturedAt, snapshot.capturedAt)
    row.frame.fill(0)
  }
  edit('rename', 2, {name: '  Harbor  '})
  edit('lock', 2)
  const frozen = read()
  assert.equal(frozen.slots[1].name, 'Harbor')
  assert.equal(frozen.slots[1].locked, true)
  assert.deepEqual(frozen.automatic, first.automatic)
  for (let n = 2; n <= 5; n++) save(n)
  restart()
  assert.deepEqual(read().slots, frozen.slots)
  assert.deepEqual(read().slots[1].frame, capture(12).payloads.frame)
  assert.deepEqual(read().automatic.frame, capture(5).payloads.frame)
})

test('unlock, replace and delete are distinct decisions and a stale dialog cannot modify a slot', t => {
  const {read, edit} = setup(t)
  const snapshot = capture(2)
  edit('save', 1, {snapshot, name: 'Dock'})
  edit('lock', 1)
  const locked = read()
  for (const action of ['replace', 'delete'])
    assert.equal(edit(action, 1, {confirmed: action, snapshot}).status, 'locked')
  assert.throws(() => edit('save', 1, {snapshot}), /available/)
  assert.deepEqual(read(), locked)
  edit('unlock', 1, {confirmed: 'delete'})
  assert.equal(edit('replace', 1, {confirmed: 'delete'}).status, 'confirm')
  const prompt = edit('delete', 1)
  assert.equal(prompt.status, 'confirm')
  edit('replace', 1, {confirmed: 'replace', snapshot: capture(3)})
  assert.equal(read().slots[0].name, 'Dock')
  assert.deepEqual(read().slots[0].frame, capture(3).payloads.frame)
  assert.throws(() => edit('delete', 1, {confirmed: 'delete', revision: prompt.revision}), {code: 'ESTALE'})
  assert.equal(edit('delete', 1, {confirmed: 'replace'}).status, 'confirm')
  edit('delete', 1, {confirmed: 'delete'})
  assert.equal(read().slots[0].ref, null)
  assert.deepEqual(read().automatic, locked.automatic)
})

test('invalid names, identities, slot numbers and failed captures never publish a slot', t => {
  const {read, edit} = setup(t)
  const before = read()
  const snapshot = capture()
  for (const number of [0, 4, 1.5, '1']) assert.throws(() => edit('save', number, {snapshot}), /Choose/)
  for (const name of ['A\u001b[31m', 'x\u202e', '🌊'.repeat(33), '\ud800', null])
    assert.throws(() => edit('save', 1, {name, snapshot}), /name/)
  assert.throws(() => edit('save', 1, {snapshot: {...snapshot, game: {...game, digest: 'b'.repeat(64)}}}),
    {code: 'EIDENTITY'})
  snapshot.payloads.frame = Buffer.alloc(0)
  assert.throws(() => edit('save', 1, {snapshot}))
  assert.deepEqual(read(), before)
})

function session(t, rom = testRom(), options = {}) {
  const {dir} = storageFixture(t)
  const identity = {system: 'gba', digest: checksum(rom)}
  const open = () => mgba.open(rom, options)
  const context = {lock: lockGame(identity, dir), open, player: open(), timing: {},
    get frozen() { return context.player.capture() },
    verify: snapshot => context.player.restore(snapshot),
    restoreSource(snapshot) {
      context.player.close()
      context.player = context.open()
      return context.player.restore(snapshot)
    }
  }
  t.after(() => { context.player.close(); context.lock.close({abandon: true}) })
  const build = context.player.describe().build
  const current = () => initializeIndex(context.lock)
  const read = ref => readGeneration(context.lock, ref)
  let frames = 0
  function play(count, buttons = []) {
    for (let i = 0; i < count; ++i) context.player.step(buttons)
    frames += count
    context.timing = {frameNumber: frames, activeMs: frames * 17, capturedAt: Date.now()}
    return captureMoment(context.player, context.timing)
  }
  const a = play(6)
  editSlot(context.lock, {action: 'save', revision: 0, number: 1, snapshot: a})
  const b = play(6, ['a'])
  editSlot(context.lock, {action: 'save', revision: 1, number: 2, snapshot: b})
  context.writer = saveWriter(context.lock)
  const load = (number, confirmed = 'load') =>
    loadSlot(context, {number, revision: current().revision, confirmed})
  function submit(snapshot) {
    const status = context.writer.status()
    return context.writer.submit({...status, kind: 'autosave', sequence: status.sequence + 1, snapshot})
  }
  function restart() {
    context.player.close()
    context.lock.close()
    context.lock = lockGame(identity, dir)
    const ref = current().histories[0].current
    context.player = open()
    context.player.restore(generationSnapshot(read(ref), ref))
    context.writer = saveWriter(context.lock)
  }
  return {context, a, b, current, read, play, load, submit, restart, build}
}

test('confirmed load drains a running save, supersedes the pending one and protects the frozen moment', async t => {
  const {context, current, a, play, read, submit, load} = session(t)
  const before = current()
  assert.equal((await load(1, 'delete')).status, 'confirm')
  assert.deepEqual(current(), before)
  const active = submit(play(4))
  const pending = submit(play(3))
  const source = play(2, ['a'])
  const loading = load(1)
  assert.equal((await pending).outcome, 'superseded')
  assert.equal((await active).outcome, 'committed')
  const result = await loading
  assert.equal(result.status, 'completed')
  assert.equal(result.frameNumber, a.frameNumber)
  assert.deepEqual(Buffer.from(result.frame.pixels.buffer), a.payloads.frame)
  assert.deepEqual(context.player.readMemory(), a.payloads.battery)
  assert.deepEqual(current().histories[0].current, before.slots[0].ref)
  assert.deepEqual(current().histories[0].previous, current().undo)
  assert.deepEqual(read(current().undo).payloads, source.payloads)
  assert.equal(context.writer.status().branch, 1)
})

for (const when of ['trial','resume retry']) {
  test('replacing the active index during '+when+' keeps the slot barrier closed',async t=>{
    const {context,play,load,submit} = session(t)
    const source = play(6,['a'])
    const path = join(context.lock.dir,'game.json')
    const previous = join(context.lock.dir,'game.previous.json')
    let expected
    function replace() {
      expected = fs.readFileSync(path)
      fs.copyFileSync(previous,path)
      assert.notDeepEqual(fs.readFileSync(path),expected)
    }
    let fault
    if (when === 'trial') context.verify = async () => {
      replace()
      throw Object.assign(Error('Stale trial.'),{code:'ESTALE'})
    }
    else fault = t.mock.method(context.writer,'resumeBranch',()=>{ throw Error('temporary failure') })
    const result = await load(1)
    assert.equal(result.status,'uncertain')
    if (fault) { fault.mock.restore(); replace() }
    const held = result.retry()
    assert.equal(held.status,'uncertain')
    assert.equal(context.writer.status().paused,true)
    assert.throws(()=>submit(source),/paused/)
    assert.deepEqual(fs.readFileSync(path),fs.readFileSync(previous))
    fs.writeFileSync(path,expected)
    assert.equal(held.retry().status,when === 'trial' ? 'rolled-back' : 'completed')
    assert.equal(context.writer.status().paused,false)
  })
}

test('a failed source write never calls native restore or replaces an existing undo', async t => {
  const {context, current, play, load} = session(t)
  play(5)
  await load(1)
  const before = current()
  const frozen = play(5, ['a'])
  let restored = false
  const original = context.player
  context.player = {...original, restore() { restored = true }}
  const fault = t.mock.method(fs, 'writeFileSync', () => { throw Error('disk full') })
  await assert.rejects(load(2), /disk full/)
  fault.mock.restore()
  assert.equal(restored, false)
  assert.deepEqual(current(), before)
  assert.deepEqual(context.player.readMemory(), frozen.payloads.battery)
  assert.equal(context.writer.status().paused, false)
})

for (const damaged of [true, false]) {
  test('failed second load resolves the whole index and preserves the right undo, rollback=' + damaged, async t => {
    const {context, current, read, play, load, submit, restart, b} = session(t)
    const first = play(9)
    assert.equal((await load(1)).status, 'completed')
    const previousUndo = current().undo
    const source = play(4)
    const path = join(context.lock.dir, 'game.json')
    const rename = fs.renameSync
    const fault = t.mock.method(fs, 'renameSync', (from, to) => {
      rename(from, to)
      if (to === path && fs.existsSync(join(context.lock.dir, 'transition.json')))
        throw Error('interrupted before sync')
    })
    const pending = await load(2)
    fault.mock.restore()
    assert.equal(pending.status, 'uncertain')
    assert.equal(context.writer.status().paused, true)
    assert.throws(() => submit(source), /paused/)
    if (damaged) fs.writeFileSync(path, 'corrupt')
    const result = pending.retry()
    assert.equal(result.status, damaged ? 'rolled-back' : 'completed')
    assert.throws(pending.retry, /already used/)
    const expected = damaged ? source : b
    assert.deepEqual(context.player.readMemory(), expected.payloads.battery)
    assert.deepEqual(Buffer.from(result.frame.pixels.buffer), expected.payloads.frame)
    const undo = current().undo
    if (damaged) assert.deepEqual(undo, previousUndo)
    else assert.notDeepEqual(undo, previousUndo)
    await submit(play(3))
    await submit(play(2))
    restart()
    assert.deepEqual(current().undo, undo)
    assert.deepEqual(read(undo).payloads, (damaged ? first : source).payloads)
  })
}

test('a visible source save still waits for sync. Retry keeps the player and cancels the load', async t => {
  const {context, current, read, play, load} = session(t)
  const original = context.player
  play(4)
  await load(2)
  const before = current()
  const source = play(6)
  const path = join(context.lock.dir, 'game.json')
  const rename = fs.renameSync
  const fault = t.mock.method(fs, 'renameSync', (from, to) => {
    rename(from, to)
    if (to === path) throw Error('pending source sync')
  })
  const pending = await load(1)
  fault.mock.restore()
  assert.equal(pending.status, 'uncertain')
  assert.equal(context.writer.status().paused, true)
  assert.deepEqual(context.player.readMemory(), source.payloads.battery)
  const retry = t.mock.method(context.writer, 'resumeBranch', () => { throw Error('temporary read failure') })
  const again = pending.retry()
  retry.mock.restore()
  assert.equal(again.status, 'uncertain')
  const result = again.retry()
  assert.equal(result.status, 'cancelled')
  assert.equal(context.player, original)
  assert.deepEqual(current().undo, before.undo)
  assert.deepEqual(read(current().histories[0].current).payloads, source.payloads)
  assert.equal(context.writer.status().paused, false)
})

test('retrying a failed writer restart cannot reverse a completed load', async t => {
  const {context, current, play, load, a} = session(t)
  play(7)
  const retry = t.mock.method(context.writer, 'resumeBranch', () => { throw Error('temporary read failure') })
  const pending = await load(1)
  retry.mock.restore()
  assert.equal(pending.status, 'uncertain')
  assert.equal(context.writer.status().paused, true)
  const before = current()
  assert.deepEqual(before.histories[0].current, before.slots[0].ref)
  const result = pending.retry()
  assert.equal(result.status, 'completed')
  assert.deepEqual(context.player.readMemory(), a.payloads.battery)
  assert.deepEqual(current(), before)
})

test('a failed native load with a failed first reopen stays frozen until the source is restored', async t => {
  const {context, current, play, load} = session(t)
  play(4)
  await load(1)
  const before = current()
  const source = play(7, ['a'])
  const original = context.player
  context.player = {...original, restore(snapshot) {
    original.restore(snapshot)
    throw Error('failed native check')
  }}
  const open = context.open
  let attempts = 0
  context.open = () => {
    if (!attempts++) throw Error('failed reopen')
    return open()
  }
  const pending = await load(2)
  assert.equal(pending.status, 'uncertain')
  assert.equal(context.writer.status().paused, true)
  const result = pending.retry()
  assert.equal(result.status, 'rolled-back')
  assert.deepEqual(Buffer.from(result.frame.pixels.buffer), source.payloads.frame)
  assert.deepEqual(context.player.readMemory(), source.payloads.battery)
  assert.deepEqual(current().undo, before.undo)
  assert.equal(context.writer.status().paused, false)
})

test('undo after detach and fresh play restores the upper bank, clock offset, latch and exact picture', async t => {
  let now = new Date(2026, 11, 25, 14, 32, 57).getTime()
  const {context, current, play, load, restart, read, build} =
    session(t, clockRom(), {civilTime: () => now})
  const changed = context.player.capture()
  changed.payloads.clock.writeBigInt64LE(3797n, 4)
  context.player.restore(sealSnapshot(changed))
  play(30)
  const source = play(4, ['b', 'select'])
  assert.equal(source.payloads.battery[65536], 0xa5)
  assert.equal(source.payloads.battery[131071], 0x93)
  assert.equal(source.payloads.clock.readBigInt64LE(4), 3797n)
  assert.equal((await load(1)).status, 'completed')
  const undo = current().undo
  assert.deepEqual(readSlots(context.lock, build).undo.frame, source.payloads.frame)
  assert.equal(context.player.readMemory().length, 65536)
  const expanded = play(3, ['b'])
  assert.ok(expanded.payloads.battery.subarray(65536).every(byte => byte === 0xff))
  const status = context.writer.status()
  await context.writer.submit({...status, sequence: status.sequence + 1, kind: 'detach', snapshot: expanded})
  now += 13 * 3600000
  restart()
  const recent = play(4, ['a'])
  assert.deepEqual(current().undo, undo)
  const result = await undoLoad(context, {revision: current().revision})
  assert.equal(result.status, 'completed')
  assert.equal(current().undo, null)
  assert.deepEqual(current().histories[0].current, undo)
  assert.deepEqual(read(current().histories[0].previous).payloads, recent.payloads)
  assert.deepEqual(Buffer.from(result.frame.pixels.buffer), source.payloads.frame)
  assert.deepEqual(context.player.readMemory(), source.payloads.battery)
  assert.deepEqual(context.player.capture().payloads.clock, source.payloads.clock)
  // The ARM program reads the hardware clock over GPIO into work RAM.
  const date = new Date(now - 3797000)
  const expected = [date.getFullYear() % 100, date.getMonth() + 1, date.getDate(), date.getDay(),
    date.getHours(), date.getMinutes(), date.getSeconds()].map(n => 16 * Math.floor(n / 10) + n % 10)
  const after = play(4)
  assert.deepEqual([...after.payloads.state.subarray(0x21000, 0x21007)], expected)
  assert.equal(after.payloads.battery[65536], 0xa5)
  await assert.rejects(undoLoad(context, {revision: current().revision}), {code: 'ESTALE'})
})

test('failed undo after native injection leaves both the latest unsaved play and the original undo recoverable', async t => {
  const {context, current, play, load, restart, read} = session(t)
  const original = play(5)
  await load(1)
  const undo = current().undo
  await assert.rejects(undoLoad(context, {revision: current().revision - 1}), {code: 'ESTALE'})
  const recent = play(2, ['a'])
  const adapter = context.player
  let injected = false
  context.player = {...adapter, restore(snapshot) {
    adapter.restore(snapshot)
    injected = adapter.readMemory().equals(original.payloads.battery)
    throw Error('verification failed after injection')
  }}
  const result = await undoLoad(context, {revision: current().revision})
  assert.equal(injected, true)
  assert.equal(result.status, 'rolled-back')
  assert.deepEqual(context.player.readMemory(), recent.payloads.battery)
  restart()
  assert.deepEqual(read(current().histories[0].current).payloads, recent.payloads)
  assert.deepEqual(current().undo, undo)
  assert.deepEqual(read(undo).payloads, original.payloads)
  const retry = await undoLoad(context, {revision: current().revision})
  assert.equal(retry.status, 'completed')
  assert.deepEqual(context.player.readMemory(), original.payloads.battery)
  assert.equal(current().undo, null)
})

test('explicit dismissal only clears the displayed undo and never changes the automatic position', async t => {
  const {context, current, play, load, restart} = session(t)
  play(3)
  await load(1)
  const stale = current()
  play(4)
  await load(2)
  const before = current()
  assert.throws(() => dismissUndo(context.lock, stale), {code: 'ESTALE'})
  assert.deepEqual(current(), before)
  dismissUndo(context.lock, before)
  restart()
  assert.deepEqual(current(), {...before, revision: before.revision + 1, undo: null})
})

for (const phase of ['source', 'target']) {
  test('loss of directory access during ' + phase + ' failure retains a resumable writer barrier', async t => {
    const {context, current, play, load, submit, a} = session(t)
    const source = play(5)
    const dir = context.lock.dir
    const rename = fs.renameSync, list = fs.readdirSync
    let offline = false
    const fault = t.mock.method(fs, 'renameSync', (from, to) => {
      rename(from, to)
      if (to === join(dir, 'game.json') &&
          fs.existsSync(join(dir, 'transition.json')) === (phase === 'target')) {
        offline = true
        throw Error('storage inaccessible after rename')
      }
    })
    const access = t.mock.method(fs, 'readdirSync', (folder, ...rest) => {
      if (offline && folder === dir) throw Error('directory unavailable')
      return list(folder, ...rest)
    })
    const pending = await load(1)
    assert.equal(pending.status, 'uncertain')
    assert.equal(context.writer.status().paused, true)
    const stillOffline = pending.retry()
    assert.equal(stillOffline.status, 'uncertain')
    fault.mock.restore()
    access.mock.restore()
    const result = stillOffline.retry()
    assert.equal(result.status, phase === 'source' ? 'cancelled' : 'completed')
    assert.equal(context.writer.status().paused, false)
    assert.deepEqual(context.player.readMemory(), (phase === 'source' ? source : a).payloads.battery)
    const undo = current().undo
    assert.equal(!!undo, phase === 'target')
    assert.equal((await submit(play(2))).outcome, 'committed')
    assert.deepEqual(current().undo, undo)
  })
}

import {slotService} from '../../../src/data/storage/slot-service.mjs'
import {slotsMenu} from '../../../src/app/routes.mjs'
import {layout} from '../../../src/ui/layouts/layout.mjs'
import {inputFocus} from '../../../src/ui/controls/focus.mjs'

test('failure before a slot edit retries only the barrier, then permits autosave and detach',async t=>{
  const {dir}=storageFixture(t)
  const lock=lockGame(game,dir)
  t.after(()=>lock.close({abandon:true}))
  const first=initializeIndex(lock)
  const ref=stageGeneration(lock,capture(1))
  const base=checkpointIndex(first,build,ref)
  base.undo=ref
  publishIndex(lock,first,base)
  let failures=2
  const writer=saveWriter(lock,{schedule:async ()=>{
    if (failures-->0) throw Object.assign(Error('Directory unavailable'),{code:'EIO'})
  }})
  const submit=kind=>writer.submit({...writer.status(),kind,sequence:writer.status().sequence+1,snapshot:capture(2)})
  const service=slotService(lock,writer,build)
  const retry=()=>service({action:'retry'})
  assert.equal((await service({action:'dismiss',confirmed:'dismiss',revision:base.revision})).status,'uncertain')
  assert.equal((await retry()).status,'uncertain')
  assert.equal((await retry()).status,'unavailable')
  assert.deepEqual(initializeIndex(lock),base)
  assert.equal((await submit('autosave')).outcome,'committed')
  assert.equal((await submit('detach')).outcome,'committed')
  assert.deepEqual(initializeIndex(lock).undo,ref)
})

test('slots explain disabled consoles without ever asking for a snapshot',async ()=>{
  const page=await slotsMenu({info:{snapshots:false},slots:()=>assert.fail('unsupported')})
  assert.match(page.model.description,/cannot save/)
  assert.deepEqual(page.model.items.map(i=>i.id),['pause'])
})

for (const [columns,rows] of [[209,56],[64,20]]) {
  test('slot navigation and fresh destructive confirmation after shrinking a '+columns+' × '+rows+' pane',async t=>{
    const {read,edit}=setup(t)
    const requests=[]
    const play={info:{snapshots:true},async slots(command){
      if (command.action==='read') return {status:'ready',...read()}
      requests.push(command)
      assert.equal(command.revision,read().revision)
      return edit(command.action,command.number,{...command,snapshot:capture(9)})
    }}
    const press=(page,name)=>page.handle({type:'ui',key:{name}})
    const choose=(page,id)=>{
      const index=page.model.items.findIndex(item=>item.id===id)
      assert.ok(index>=0)
      press(page,'home')
      for (let i=0;i<index;i++) press(page,'down')
      return press(page,'return')
    }
    const empty=await slotsMenu(play)
    const naming=choose(empty,1)
    naming.handle({type:'paste',text:'Harbor'})
    let page=await press(naming,'return')
    assert.equal(page.model.items.length,5)
    const screen=layout(page.model,{columns,rows})
    assert.equal(screen.wide,columns===209)
    assert.match(screen.plain.join(' '),/▸ Slot 1 · Harbor.*Saved/)
    assert.equal(page.model.aside.frame.pixels[0],0x0a0a0a0a)
    const saved=read()
    for (const action of ['load','replace','delete']) {
      const confirm=choose(choose(page,1),action)
      assert.equal(confirm.owner,'confirm')
      assert.equal(layout(confirm.model,{columns,rows}).accepts,true)
      page=await press(confirm,'return')
      assert.deepEqual(read(),saved)
    }
    page=await choose(choose(page,1),'lock')
    const locked=choose(page,1)
    assert.deepEqual(locked.model.items.map(i=>i.id),['load','rename','unlock'])
    page=await choose(locked,'unlock')
    page=await choose(choose(choose(page,1),'replace'),'accept')
    const confirm=choose(choose(page,1),'delete')
    const focus=inputFocus({owner:confirm.owner,source:'kitty',resolve:()=>undefined})
    const paint=()=>focus.presented(focus.beginPaint(),layout(confirm.model,{columns,rows}).accepts)
    const key=eventType=>confirm.handle(focus.route({type:'key',key:{name:'return',eventType}},1))
    paint()
    press(confirm,'down')
    focus.route({type:'resize',columns:11,rows:4})
    assert.equal(layout(confirm.model,{columns:11,rows:4}).accepts,false)
    assert.equal(key('press'),undefined)
    focus.route({type:'resize',columns,rows})
    assert.equal(key('repeat'),undefined)
    paint()
    assert.equal(key('repeat'),undefined)
    key('release')
    assert.ok(read().slots[0].ref)
    await key('press')
    assert.equal(read().slots[0].ref,null)
    assert.deepEqual(requests.map(c=>c.action),['save','lock','unlock','replace','delete'])
  })
}

test('reviewing a long destination keeps the entire path visible or blocks confirmation',()=>{
  const path='/saves/'+'a'.repeat(80)+'📂'.repeat(8)
  const model={title:'Export',consequence:path,items:[{label:'Cancel'},{label:'Save a copy'}]}
  const compact=layout(model,{columns:64,rows:20})
  assert.ok(compact.accepts)
  assert.ok(compact.plain.join('').replaceAll(' ','').includes(path))
  assert.equal(layout(model,{columns:12,rows:5}).accepts,false)
})
