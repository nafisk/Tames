import {crc32, inflateRawSync} from 'node:zlib'
import {acceptsFlatSource, gbBuild} from './compat.mjs'
import {checkGbClockState} from './gb-clock.mjs'
import {limits, saveProfile} from '../../contracts/records.mjs'
import {gba} from '../profile.mjs'

const gbaSave = gba.save
const {maxima, memorySizes} = gbaSave
export const maxStateBytes = maxima.state

function unpack(encoded, part, limit = maxima[part]) {
  // The flat writer always used DEFLATE, including for incompressible RAM
  // and tiny clocks. Preserve its overhead allowance, counting base64 padding
  // before allocating the compressed bytes.
  const stored = Math.min(limits[part], limit + 1024)
  if (typeof encoded !== 'string' || !encoded.length || encoded.length > 4 * Math.ceil(stored / 3) ||
      Buffer.byteLength(encoded, 'base64') > stored)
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
const sizes = [...memorySizes.undetected, ...memorySizes.none, ...memorySizes.sram,
  ...memorySizes.flash, ...memorySizes.eeprom.toReversed()]
export function memoryKind(type, length) {
  if (!Number.isInteger(type) || !Number.isSafeInteger(length) || sizes[type + 1] !== length)
    throw Error('Unexpected cartridge memory type or size.')
  return kinds[type + 1]
}

// Pinned version 11 uses a 0x61000-byte state followed by 16-byte
// extension headers, an optional save payload and the generic RTC payload.
// Validate the embedded copy too. Native deserialization can replace the
// initially seeded bytes with this copy.
export function stateMemory(state, ram) {
  const base = gbaSave.stateBase
  const end = gbaSave.stateBytes(ram.length) - 16
  const start = end - ram.length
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
  if (bytes.length !== maxima.clock || bytes.readUInt32LE(0) !== 0x31435452)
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

// The two serialization formats place the cartridge CRC at different
// offsets. The GB model is part of identity, even for dual-mode bytes.
export function stateRomId(state, system) {
  const bytes = Buffer.from(state.buffer, state.byteOffset, state.length)
  if (system === 'gba') return bytes.readUInt32LE(8)
  const {stateBase, memorySizes} = saveProfile(system,gbBuild)
  // Volatile RAM follows the fixed machine image. Battery RAM is a separate part.
  const tail = bytes.length - stateBase
  if (!Object.values(memorySizes).some(sizes => sizes.includes(tail)) ||
      bytes.readUInt32LE() !== 0x00400003 || bytes[8] !== (system === 'gb' ? 0 : 0x80))
    throw Object.assign(Error('Wrong GB checkpoint version or model.'), {code:'EIDENTITY'})
  return bytes.readUInt32LE(4)
}

export function validatePosition(manifest, {state, battery, clock}) {
  const {system} = manifest.game
  if (system === 'gba') return validateState(state, battery ?? Buffer.alloc(0), clock, manifest.cartridge)
  stateRomId(state, system)
  if (clock) checkGbClockState(system, state, clock)
}

export function verifyStateRom(state, rom, system = 'gba') {
  if (stateRomId(state, system) !== crc32(rom))
    throw Object.assign(Error('Cartridge state belongs to another game.'), {code: 'EIDENTITY'})
}

// Only after verifySnapshot has checked owner, build, limits and hashes.
// An undetected 128 KiB backing is not evidence of a flash controller.
export function cartridgeSeed({cartridge, payloads}, memory, rom) {
  const {state, battery, clock} = payloads
  const ram = battery ? Buffer.from(battery) : Buffer.alloc(0)
  const rtc = clock ? Buffer.from(clock) : null
  const bytes = Buffer.from(state.buffer, state.byteOffset, state.length)
  const type = validateState(bytes, ram, rtc, cartridge)
  verifyStateRom(bytes, rom)
  const canDetect = memory === 'undetected' && type > 0
  if ((!canDetect && memory !== cartridge) || (type <= 0 && rtc))
    throw Object.assign(Error('Unverified cartridge memory.'), {code: 'EMEMORY'})
  return {type, ram, rtc}
}

export function decodeCheckpoint(saved, build) {
  if (!acceptsFlatSource(saved, build))
    throw Error('The checkpoint requires a different mGBA build.')
  const ram = unpack(saved.ram, 'battery')
  if (!sizes.includes(ram.length)) throw Error('Unexpected cartridge memory size.')
  const state = unpack(saved.state, 'state', gbaSave.stateBytes(ram.length))
  const picture = unpack(saved.picture, 'frame')
  if (picture.length !== maxima.frame) throw Error('Invalid checkpoint picture.')
  const clock = saved.clock == null ? null : unpack(saved.clock, 'clock')
  const type = validateState(state, ram, clock)
  return {state, ram, picture, clock, cartridge: memoryKind(type, ram.length)}
}
