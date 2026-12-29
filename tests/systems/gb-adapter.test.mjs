import assert from 'node:assert/strict'
import {test} from 'node:test'
import {crc32} from 'node:zlib'
import {checksum} from '../../src/contracts/records.mjs'
import {generationSnapshot, verifySnapshot} from '../../src/contracts/snapshot.mjs'
import {describeGeneration} from '../../src/data/storage/generation.mjs'
import {checkSavePicture} from '../../src/data/storage/index.mjs'
import {positionReader} from '../../src/data/storage/read.mjs'
import {decodeRecord, encodeRecord} from '../../src/data/storage/schema.mjs'
import {gb, gbc} from '../../src/systems/gb-profile.mjs'
import {gbBuild} from '../../src/systems/mgba/compat.mjs'
import {verifyStateRom} from '../../src/systems/mgba/state.mjs'
import {v2Registry} from '../../src/systems/registry.mjs'
import {handheld} from '../fixtures/handhelds.mjs'

const rom = handheld({model:'dual', sound:'silent'})
const id = '1'.repeat(32)
const lookup = v2Registry.saveProfile

for (const profile of [gb, gbc]) test(profile.id + ' v3 saves round trip offline without a playback route', () => {
  const game = profile.identify(rom)
  const state = Buffer.alloc(0x11800)
  state.writeUInt32LE(0x00400003)
  state.writeUInt32LE(crc32(rom), 4)
  state[8] = profile === gb ? 0 : 0x80
  const frame = Buffer.alloc(160 * 144 * 4, 255)
  const payloads = {state, frame}
  const capture = {game, build:gbBuild, width:160, height:144, format:'xrgb8888-le',
    cartridge:'none', clock:'none', frameNumber:1, activeMs:16, capturedAt:1000, payloads}
  const bytes = describeGeneration(game, id, null, capture)
  const manifest = decodeRecord(bytes, 'manifest', game, id, lookup)
  assert.deepEqual(encodeRecord(manifest), bytes)
  assert.equal(manifest.payloads.state.decoded, 0x11800)
  assert.equal(manifest.payloads.frame.decoded, 160 * 144 * 4)
  const saved = generationSnapshot({manifest, payloads}, {id, hash:checksum(bytes)}, lookup)
  const info = {build:gbBuild, width:160, height:144, clock:false, maxStateBytes:state.length}
  verifySnapshot(saved, game, info, lookup)
  verifyStateRom(state, rom, game.system)
  assert.throws(() => positionReader(gbBuild).route({game}, manifest), {code:'EINCOMPATIBLE'})
  assert.throws(() => verifySnapshot({...saved, build:{...gbBuild, abi:5}}, game, info, lookup),
    {code:'EINCOMPATIBLE'})
  assert.throws(() => encodeRecord({...manifest, game:{...game, system:'gba'}}))
  assert.throws(() => encodeRecord({...manifest, width:240}))
  assert.throws(() => encodeRecord({...manifest, clock:'cartridge-v1'}))
  const oversized = {...manifest.payloads.state, stored:0x11801, decoded:0x11801}
  assert.throws(() => encodeRecord({...manifest, payloads:{...manifest.payloads, state:oversized}}))
  assert.throws(() => verifyStateRom(state, handheld(), game.system), {code:'EIDENTITY'})
  for (const [offset, mask] of [[0,1],[4,1],[8,0x80]]) {
    const bad = Buffer.from(state)
    bad[offset] ^= mask
    assert.throws(() => verifyStateRom(bad, rom, game.system), {code:'EIDENTITY'})
  }
  assert.throws(() => verifyStateRom(state.subarray(1), rom, game.system), {code:'EIDENTITY'})
  frame[3] = 0
  assert.throws(() => checkSavePicture(frame), /picture/)
  assert.throws(() => verifySnapshot(saved, game, info, lookup), {code:'ECHECKPOINT'})
})
