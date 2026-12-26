import assert from 'node:assert/strict'
import {test} from 'node:test'
import {storageFixture} from './fixtures/storage.mjs'
import {game, capture, build} from './fixtures/records.mjs'
import {lockGame} from './storage/lock.mjs'
import {initializeIndex, publishIndex, checkpointIndex} from './storage/index.mjs'
import {stageGeneration} from './storage/generation.mjs'
import {editSlot, readSlots} from './storage/slots.mjs'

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
