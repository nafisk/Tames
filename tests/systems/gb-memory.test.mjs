import assert from 'node:assert/strict'
import {test} from 'node:test'
import {crc32} from 'node:zlib'
import {checksum} from '../../src/contracts/records.mjs'
import {generationSnapshot, gbBuild} from '../../src/systems/mgba/compat.mjs'
import {describeGeneration} from '../../src/data/storage/generation.mjs'
import {decodeRecord, encodeRecord} from '../../src/data/storage/schema.mjs'
import {canTravel} from '../../src/systems/cartridge.mjs'
import {gb, gbc, inspectGbCartridge} from '../../src/systems/gb-profile.mjs'
import {encodeGbClock} from '../../src/systems/mgba/gb-clock.mjs'
import {validatePosition, verifyStateRom} from '../../src/systems/mgba/state.mjs'
import {handheld} from '../fixtures/handhelds.mjs'

const id = '1'.repeat(32)
const maxima = {state:202752, frame:92160, battery:131072, clock:26}

function saved(profile, type, ramSize, romSize = 0) {
  const rom = handheld({model:'dual', type, ramSize, romSize, sound:'silent'})
  const game = profile.identify(rom)
  const {controller, ramBytes, battery, rtc} = inspectGbCartridge(rom, profile.id)
  const kind = ramBytes ? controller : 'none'
  const cartridge = rtc ? (ramBytes ? 'mbc3-rtc' : 'mbc3-rtc-only') : kind
  const state = Buffer.alloc(0x11800 + (battery ? 0 : ramBytes))
  state.writeUInt32LE(0x00400003)
  state.writeUInt32LE(crc32(rom), 4)
  state[8] = profile === gb ? 0 : 0x80
  const payloads = {state, frame:Buffer.alloc(160 * 144 * 4, 255)}
  if (rtc) payloads.clock = encodeGbClock(profile.id, {civilMs:1000, subMs:0, latchHigh:false,
    live:Buffer.alloc(5), latched:Buffer.alloc(5)})
  const ram = Buffer.alloc(ramBytes)
  for (let i = 0; i < ram.length; ++i) ram[i] = (i * 31 + (i >> 13)) & 255
  if (battery && ramBytes) payloads.battery = ram
  else state.set(ram, 0x11800)
  const capture = {game, build:gbBuild, width:160, height:144, format:'xrgb8888-le',
    cartridge, clock:rtc ? 'mbc3-v1' : 'none', payloads, frameNumber:10, activeMs:167, capturedAt:1000}
  const data = describeGeneration(game, id, null, capture)
  const manifest = decodeRecord(data, 'manifest', game, id)
  assert.deepEqual(encodeRecord(manifest), data)
  const copy = generationSnapshot({manifest, payloads}, {id, hash:checksum(data)})
  validatePosition(manifest, copy.payloads)
  verifyStateRom(copy.payloads.state, rom, profile.id)
  assert.deepEqual(copy.payloads.battery ?? copy.payloads.state.subarray(0x11800), ram)
  assert.equal(manifest.payloads.battery?.decoded ?? 0, battery ? ramBytes : 0)
  assert.equal(manifest.payloads.state.decoded, 0x11800 + (battery ? 0 : ramBytes))
  assert.equal(canTravel(manifest), battery && !rtc)
  for (const part of Object.keys(payloads)) {
    const bad = Buffer.from(payloads[part])
    bad[bad.length - 1] ^= 1
    assert.throws(() => generationSnapshot({manifest, payloads:{...payloads, [part]:bad}},
      {id, hash:checksum(data)}), {code:'ECHECKPOINT'})
  }
  return manifest
}

for (const profile of [gb, gbc]) test(profile.id + ' battery, volatile and timer saves respect each payload limit', () => {
  assert.deepEqual(profile.save.maxima, maxima)
  const observed = {}
  for (const spec of [
    [0,0], [1,0], [3,2], [3,3,6], [0x11,0], [0x13,3], [0x13,5],
    [0x19,0], [0x1b,4], [0x1e,5], [2,3], [0x12,5], [0x1a,4], [0x1d,5], [0x0f,0], [0x10,3]
  ]) {
    const manifest = saved(profile, ...spec)
    for (const [part, meta] of Object.entries(manifest.payloads)) {
      observed[part] = Math.max(observed[part] ?? 0, meta.decoded)
      for (const field of ['stored','decoded']) {
        const bad = structuredClone(manifest)
        bad.payloads[part][field] = maxima[part] + 1
        assert.throws(() => encodeRecord(bad))
      }
    }
  }
  assert.deepEqual(observed, maxima)
})

test('manifest bounds reject truncated banks, appended RTC data and impossible controller sizes', () => {
  const manifest = saved(gb, 0x1b, 3)
  for (const length of [0, 1, 32767, 32769, 32768 + 48, 131073]) {
    const bad = structuredClone(manifest)
    bad.payloads.battery.stored = bad.payloads.battery.decoded = length
    assert.throws(() => encodeRecord(bad))
    const bytes = Buffer.from(JSON.stringify({record: bad, checksum: checksum(JSON.stringify(bad))}))
    assert.throws(() => decodeRecord(bytes, 'manifest', bad.game, id))
  }
  for (const [cartridge, length] of [['none', 8192], ['mbc1', 65536], ['mbc3', 131072]]) {
    const bad = structuredClone(manifest)
    bad.cartridge = cartridge
    bad.payloads.battery.stored = bad.payloads.battery.decoded = length
    assert.throws(() => encodeRecord(bad))
  }
})
