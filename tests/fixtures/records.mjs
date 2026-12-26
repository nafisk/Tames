import {checksum, fingerprintId} from '../../src/contracts/records.mjs'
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
