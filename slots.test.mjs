import assert from 'node:assert/strict'
import {test} from 'node:test'
import {storageFixture} from './fixtures/storage.mjs'
import {game, capture, build} from './fixtures/records.mjs'
import {lockGame} from './storage/lock.mjs'
import {initializeIndex, publishIndex, checkpointIndex} from './storage/index.mjs'
import {stageGeneration} from './storage/generation.mjs'
import {editSlot, loadSlot, readSlots} from './storage/slots.mjs'
import fs from 'node:fs'
import {join} from 'node:path'
import {readGeneration} from './storage/generation.mjs'
import {saveWriter} from './storage/writer.mjs'
import {captureMoment, generationSnapshot} from './host/snapshot.mjs'
import {mgba} from './mgba.mjs'
import {testRom} from './test-rom.mjs'
import {checksum} from './storage/schema.mjs'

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
  const context = {lock: lockGame(identity, dir), open, player: open(), timing: {}}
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
    context.player = result.player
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
  assert.equal(result.player, context.player)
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
  assert.deepEqual(result.player.readMemory(), a.payloads.battery)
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
  context.player = result.player
  assert.deepEqual(Buffer.from(result.frame.pixels.buffer), source.payloads.frame)
  assert.deepEqual(result.player.readMemory(), source.payloads.battery)
  assert.deepEqual(current().undo, before.undo)
  assert.equal(context.writer.status().paused, false)
})
