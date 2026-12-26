import assert from 'node:assert/strict'
import {test} from 'node:test'
import fs from 'node:fs'
import {join} from 'node:path'
import {game, build, manifest, populatedIndex} from '../../fixtures/records.mjs'
import {storageFixture} from '../../fixtures/storage.mjs'
import {privateDirectory} from '../../../src/data/lock.mjs'
import {checksum, decodeRecord, emptyIndex, encodeRecord, fingerprintId, limits,
  readGenerationPart} from '../../../src/data/storage/schema.mjs'

// Give malformed records a correct checksum so validation has to reject
// their structure independently of accidental corruption.
function envelope(record) {
  return Buffer.from(JSON.stringify({record, checksum: checksum(JSON.stringify(record))}))
}

test('empty and populated indexes and manifests round trip only for the right game and record', () => {
  const noBattery = manifest()
  noBattery.cartridge = noBattery.clock = 'none'
  delete noBattery.payloads.battery
  delete noBattery.payloads.clock
  for (const value of [emptyIndex(game), populatedIndex(), manifest(), noBattery]) {
    const bytes = encodeRecord(value)
    const read = (data, target = game) => decodeRecord(data, value.kind, target, value.id)
    assert.deepEqual(read(bytes), value)
    assert.throws(() => read(bytes, {...game, digest: '0'.repeat(64)}))
    assert.throws(() => read(bytes, {...game, system: 'other'}))
    assert.throws(() => read(bytes.subarray(0, -1)))
    assert.throws(() => read(envelope({...value, version: 99})))
    assert.throws(() => read(envelope({...value, file: '../other'})))
    assert.throws(() => read(Buffer.alloc(limits[value.kind] + 1)), /size/)
    const bad = JSON.parse(bytes)
    bad.checksum = '0'.repeat(64)
    assert.throws(() => read(Buffer.from(JSON.stringify(bad))), /checksum/)
    assert.throws(() => read(Buffer.from(bytes.toString().replace('"version":1', '"version":2,"version":1'))))
  }
  assert.throws(() => decodeRecord(encodeRecord(manifest()), 'manifest', game, 'a'.repeat(32)))
})

test('decoded lengths, geometry, clock evidence and cartridge sizes are bounded before native restore', () => {
  for (const change of [
    m => m.width = 0, m => m.height = 161, m => m.width = 2 ** 40,
    m => m.frameNumber = Number.MAX_SAFE_INTEGER + 1, m => m.capturedAt = -1,
    m => m.parent = m.id, m => m.format = 'unknown', m => m.build.abi = 0,
    m => m.payloads.state.decoded = limits.state + 1,
    m => m.payloads.frame.decoded = m.payloads.frame.stored = 4,
    m => m.payloads.state.encoding = 'zip', m => m.payloads.state.hash = 'invalid',
    m => m.payloads.battery.stored = m.payloads.battery.decoded = 65537,
    m => delete m.payloads.clock, m => m.clock = 'none', m => m.cartridge = 'none',
    m => m.id = '../escape', m => m.payloads.frame.file = '/etc/passwd'
  ]) {
    const value = manifest()
    change(value)
    assert.throws(() => decodeRecord(envelope(value), 'manifest', game, value.id), /Invalid save/)
  }
  const reversed = Object.fromEntries(Object.entries(build).reverse())
  assert.equal(fingerprintId(build), fingerprintId(reversed))
  assert.notEqual(fingerprintId(build), fingerprintId({...build, patch: checksum('other')}))
})

test('index rejects conflicting references, unsafe names, unknown migration and excessive history', () => {
  for (const change of [
    i => i.histories.push(i.histories[0]), i => i.histories[0].previous = i.histories[0].current,
    i => i.histories[0].current.id = '../another-game', i => i.pins = Array(129).fill(i.undo),
    i => i.pins = [{...i.undo, hash: checksum('conflict')}], i => i.slots.push(null),
    i => i.slots[0].locked = 'yes', i => i.slots[0].name = '\x1b[2J',
    i => i.slots[0].name = '🐈'.repeat(33), i => i.activity.path = '../game.gba',
    i => i.migration.digest = '1'.repeat(64), i => i.migration.phase = 'unknown',
    i => i.migration.revision = 4, i => i.undo.id = '/tmp/state', i => i.revision = 0
  ]) {
    const value = populatedIndex()
    change(value)
    assert.throws(() => decodeRecord(envelope(value), 'index', game), /Invalid save/)
  }
})

test('generation reads reject redirected roots, directories, payloads and shared inodes', t => {
  const {dir, root} = storageFixture(t)
  const id = manifest().id
  const base = privateDirectory(dir, 'game')
  const folder = privateDirectory(base, 'generations', id)
  const file = join(folder, 'state.bin')
  fs.writeFileSync(file, 'state', {mode: 0o600})
  const read = () => readGenerationPart(base, id, 'state')
  assert.equal(read().toString(), 'state')
  assert.throws(() => readGenerationPart(base, id, '../../outside'))
  assert.throws(() => readGenerationPart(base, '../' + id, 'manifest'))
  const other = join(root, 'external')
  fs.linkSync(file, other)
  assert.throws(read)
  fs.unlinkSync(file)
  fs.symlinkSync(other, file)
  assert.throws(read)
  fs.unlinkSync(file)
  fs.renameSync(other, file)
  for (const path of [folder, join(base, 'generations'), base]) {
    fs.renameSync(path, other)
    fs.symlinkSync(other, path)
    assert.throws(read)
    fs.unlinkSync(path)
    fs.renameSync(other, path)
    assert.equal(read().toString(), 'state')
  }
})
