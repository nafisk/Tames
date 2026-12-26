import {inflateRawSync} from 'node:zlib'
import {expectedBuild} from './compat.mjs'
import {fingerprintId} from '../../data/storage/schema.mjs'

export const maxStateBytes = 0x61000 + 48 + 131072 + 16
// Both pre-clock builds share this serializer. Their RTC games lack the
// adapter extension, so compatibility is limited to games without an RTC.
const legacyBuild = '12bbcd2dfb2880f4c3c2a15668448636048c6186d7c9af482dab324971e07f58'
const typedBuild = 'd4b716c01abbd033bb0a80f20f7237b203d8c5fda923c2c082634bafadda0d2d'

// Deliberately pin the tested destination. Bumping the native ABI alone
// must never authorize converting an old save to an untested destination.
const clockBuild = 'c6cebfec53a4fceaa19ee7d03f3770e6f6f8834d18dd40cb99030d2be50f2f34'
const audioBuild = '9f51a210513b703dac299ea033120e6cc2b1a48e7946c20a823c2b0b02674fc3'
const legacyDestination = '8d97d2147564111db91b53c859ad4af3b2a6c47150274da094ee7737f6a52a8d'

function unpack(encoded, limit) {
  if (typeof encoded !== 'string' || !encoded.length || encoded.length > 4 * Math.ceil((limit + 1024) / 3))
    throw Error('Invalid compressed checkpoint length.')
  const bytes = Buffer.from(encoded, 'base64')
  if (bytes.toString('base64') !== encoded) throw Error('Invalid checkpoint base64.')
  const {buffer, engine} = inflateRawSync(bytes, {maxOutputLength: limit, info: true})
  if (engine.bytesWritten !== bytes.length) throw Error('Unexpected trailing checkpoint bytes.')
  return buffer
}

// Indexed by the signed GBASavedataType plus one. AUTODETECT describes
// capacity only and must never be promoted to a portable flash save.
const kinds = ['undetected', 'none', 'sram', 'flash', 'flash', 'eeprom', 'eeprom']
const sizes = [131072, 0, 32768, 65536, 131072, 8192, 512]
export function memoryKind(type, length) {
  if (!Number.isInteger(type) || sizes[type + 1] !== length)
    throw Error('Unexpected cartridge memory type or size.')
  return kinds[type + 1]
}

// Pinned version 11 uses a 0x61000-byte state followed by 16-byte
// extension headers, an optional save payload and the generic RTC payload.
// Validate the embedded copy too. Native deserialization can replace the
// initially seeded bytes with this copy.
export function stateMemory(state, ram) {
  const base = 0x61000
  const start = base + (ram.length ? 48 : 32)
  const end = start + ram.length
  const header = (at, tag, size, offset) => state.readUInt32LE(at) === tag &&
    state.readUInt32LE(at + 4) === size && state.readBigUInt64LE(at + 8) === BigInt(offset)
  if (state.length !== end + 16 || state.readUInt32LE(0) !== 0x0100000b ||
      (ram.length && !header(base, 2, ram.length, start)) || !header(start - 32, 4, 16, end) ||
      !header(start - 16, 0, 0, 0) || !state.subarray(start, end).equals(ram))
    throw Error('Checkpoint and cartridge memory disagree.')
  const type = state.readInt8(0x2e0)
  memoryKind(type, ram.length)
  return type
}

export function checkClock(bytes) {
  if (bytes.length !== 20 || bytes.readUInt32LE(0) !== 0x31435452)
    throw Error('Unknown cartridge clock format.')
  for (const at of [4, 12]) {
    const seconds = bytes.readBigInt64LE(at)
    if (seconds < -8640000000000n || seconds > 8640000000000n)
      throw Error('Invalid cartridge clock value.')
  }
  return bytes
}

export function validateState(state, ram, clock, expectedKind) {
  const type = stateMemory(state, ram)
  if (expectedKind !== undefined && memoryKind(type, ram.length) !== expectedKind)
    throw Error('Checkpoint cartridge type disagrees with the game state.')
  // The generic RTC at the end of v11 must use the civil clock. A fixed
  // or frame-based override would silently freeze or accelerate play.
  if (!!(state[0x2b7] & 1) !== !!clock || !state.subarray(-16).every(byte => byte === 0))
    throw Error('Missing or incompatible cartridge clock. Keep a backup for the original build.')
  if (clock) checkClock(clock)
  return type
}

export function decodeCheckpoint(saved, build) {
  const actual = fingerprintId(build)
  const required = Object.hasOwn(saved, 'fingerprint') ? fingerprintId(saved.fingerprint) : legacyBuild
  const testedSource = required === clockBuild || required === audioBuild ||
    ([legacyBuild, typedBuild].includes(required) && saved.clock == null)
  if (actual !== fingerprintId(expectedBuild) || saved.build !== build.revision ||
      (required !== actual && (actual !== legacyDestination || !testedSource)))
    throw Error('The checkpoint requires a different mGBA build.')
  const ram=unpack(saved.ram,131072)
  const state=unpack(saved.state,maxStateBytes)
  const picture=unpack(saved.picture,240 * 160 * 4)
  if (picture.length !== 240 * 160 * 4) throw Error('Invalid checkpoint picture.')
  const clock = saved.clock == null ? null : unpack(saved.clock, 20)
  const type = validateState(state, ram, clock)
  return {state, ram, picture, clock, cartridge: memoryKind(type, ram.length)}
}
