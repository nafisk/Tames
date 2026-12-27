import assert from 'node:assert/strict'
import {join} from 'node:path'
import {checksum, fingerprintId, limits} from '../../src/contracts/records.mjs'
import {readPrivate} from '../../src/data/files.mjs'
import {ownedGame} from '../../src/data/lock.mjs'
import {readGeneration} from '../../src/data/storage/read.mjs'
import {emptyIndex} from '../../src/data/storage/schema.mjs'

export const game = {system: 'gba', digest: 'a'.repeat(64)}
export const build = {adapter: 'fixture', revision: 'test-1', patch: checksum('restore'),
  abi: 1, serialization: 1, options: checksum('{}')}

export function capture(seed = 1) {
  return {
    frameNumber: seed, activeMs: seed * 16, capturedAt: 1700000000000 + seed,
    width: 240, height: 160, format: 'xrgb8888-le', cartridge: 'flash', clock: 'cartridge-v1',
    build: {...build},
    payloads: {state: Buffer.alloc(0x61000 + 48 + 65536 + 16, seed), frame: Buffer.alloc(240 * 160 * 4, seed + 1),
      battery: Buffer.alloc(65536, seed + 2), clock: Buffer.alloc(20, seed + 3)}
  }
}

export function manifest() {
  const snapshot = capture()
  const payloads = {}
  for (const [part, bytes] of Object.entries(snapshot.payloads))
    payloads[part] = {encoding: 'raw', stored: bytes.length, decoded: bytes.length, hash: checksum(bytes)}
  return {kind: 'manifest', version: 1, game: {...game}, id: 'b'.repeat(32), parent: 'c'.repeat(32),
    ...snapshot, payloads}
}

export function populatedIndex() {
  const current = {id: 'b'.repeat(32), hash: checksum('manifest')}
  const previous = {id: 'c'.repeat(32), hash: checksum('previous')}
  return {...emptyIndex(game), revision: 3,
    activity: {order: 42, path: '/fixtures/Original.gba', playedAt: 1700000000000},
    histories: [{fingerprint: fingerprintId(build), current, previous}],
    slots: [{ref: current, name: 'Harbor', locked: true}, null, {ref: previous, name: '', locked: false}],
    undo: previous, pins: [current], migration: {digest: game.digest, checkpoint: checksum('v1'),
      battery: checksum('v1 battery'), phase: 'converted', revision: 1, ref: previous}}
}

// Keep the expected selection independent of the player's resolver.
// Only v1 fixtures are allowed to rely on a single recorded history.
function legacyPosition(index) {
  assert.equal(index.histories.length, 1)
  const [row] = index.histories
  return {fingerprint: row.fingerprint, ref: row.current}
}

function activePosition(index) {
  assert.equal(index.version, 2)
  const {fingerprint, ref} = index.automatic
  assert.ok(fingerprint && ref, 'Unresolved automatic position')
  const rows = index.histories.filter(row => row.current.id === ref.id || row.fingerprint === fingerprint)
  assert.equal(rows.length, 1)
  assert.equal(rows[0].fingerprint, fingerprint)
  assert.deepEqual(rows[0].current, ref)
  return {fingerprint, ref}
}

export function fixturePosition(lock) {
  const game = ownedGame(lock)
  const bytes = readPrivate(join(lock.dir, 'game.json'), limits.index)
  const {record} = JSON.parse(bytes)
  assert.equal(record.kind, 'index')
  assert.deepEqual(record.game, game)
  const envelope = {record, checksum:checksum(JSON.stringify(record))}
  assert.ok(bytes.equals(Buffer.from(JSON.stringify(envelope))), 'Bad index checksum')
  const {fingerprint, ref} = record.version === 1 ? legacyPosition(record) : activePosition(record)
  const data = readGeneration(lock, ref)
  assert.equal(fingerprintId(data.manifest.build), fingerprint)
  assert.equal(checksum(data.payloads.frame), data.manifest.payloads.frame.hash)
  return {...data, ref}
}

// The generated marker ROM moves its mint stripe one row per VBlank
// following its two startup frames. Derive every pixel from the requested
// step count without inspecting the selected checkpoint or player output.
export function assertMarkerFrame(step, saved, visible) {
  const y = (step - 2) % 144
  const expected = new Uint32Array(240 * 160).fill(0xff102852)
  expected.fill(0xff4afbbd, y * 240, (y + 16) * 240)
  const hash = checksum(Buffer.from(expected.buffer))
  assert.equal(saved.manifest.frameNumber, step, 'Wrong saved step')
  assert.equal(saved.payloads.battery[0], y, 'Wrong in-game marker')
  assert.equal(checksum(saved.payloads.frame), hash, 'Wrong stored picture')
  assert.equal(visible.frameNumber, step, 'Wrong presented step')
  const pixels = visible.frame.pixels
  assert.equal(checksum(Buffer.from(pixels.buffer, pixels.byteOffset, pixels.byteLength)), hash,
    'Wrong first picture')
}
