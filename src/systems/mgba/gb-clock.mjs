import {gbClockBytes} from '../../contracts/records.mjs'
export {gbClockBytes, gbClockFormat} from '../../contracts/records.mjs'

// M3C1: model, latch level, fractional milliseconds, civil high-water mark,
// then live and latched registers in cartridge order ($08 through $0c).
const maxMs = 8640000000000000

function check(ok) {
  if (!ok) throw Object.assign(Error('Invalid MBC3 cartridge clock.'), {code: 'ECLOCK'})
}

function model(system) {
  check(system === 'gb' || system === 'gbc')
  return system === 'gb' ? 0 : 0x80
}

function registers(bytes) {
  check(bytes instanceof Uint8Array && !(bytes.buffer instanceof SharedArrayBuffer) &&
    bytes.length === 5 && bytes[0] < 60 && bytes[1] < 60 && bytes[2] < 24 && !(bytes[4] & 0x3e))
  return Buffer.from(bytes)
}

export function encodeGbClock(system, {civilMs, subMs, latchHigh, live, latched}) {
  check(Number.isSafeInteger(civilMs) && civilMs >= 0 && civilMs <= maxMs &&
    Number.isInteger(subMs) && subMs >= 0 && subMs < 1000 && typeof latchHigh === 'boolean')
  const bytes = Buffer.alloc(gbClockBytes)
  bytes.write('M3C1')
  bytes[4] = model(system)
  bytes[5] = Number(latchHigh)
  bytes.writeUInt16LE(subMs, 6)
  bytes.writeBigUInt64LE(BigInt(civilMs), 8)
  bytes.set(registers(live), 16)
  bytes.set(registers(latched), 21)
  return bytes
}

export function decodeGbClock(system, record) {
  check(record instanceof Uint8Array && !(record.buffer instanceof SharedArrayBuffer) &&
    record.length === gbClockBytes)
  const bytes = Buffer.from(record)
  const civilMs = Number(bytes.readBigUInt64LE(8)), subMs = bytes.readUInt16LE(6)
  check(bytes.readUInt32LE() === 0x3143334d && bytes[4] === model(system) &&
    bytes[5] <= 1 && civilMs <= maxMs && subMs < 1000)
  return {civilMs, subMs, latchHigh: !!bytes[5],
    live: registers(bytes.subarray(16, 21)), latched: registers(bytes.subarray(21))}
}

// Keep a held latch stable. A backward clock cannot charge the same interval
// a second time when civil time catches up. Halt consumes time but keeps phase.
export function advanceGbClock(system, record, now) {
  check(Number.isSafeInteger(now) && now >= 0 && now <= maxMs)
  const clock = decodeGbClock(system, record)
  const {live, civilMs, subMs} = clock
  if (now <= civilMs) return Buffer.from(record)
  clock.civilMs = now
  if (!(live[4] & 0x40)) {
    const ms = now - civilMs + subMs
    clock.subMs = ms % 1000
    const seconds = Math.floor(ms / 1000) + live[0] + 60 * live[1] + 3600 * live[2]
    const days = Math.floor(seconds / 86400) + live[3] + ((live[4] & 1) << 8)
    live[0] = seconds % 60
    live[1] = Math.floor(seconds / 60) % 60
    live[2] = Math.floor(seconds / 3600) % 24
    live[3] = days & 255
    live[4] = ((days >> 8) & 1) | (days >= 512 ? 0x80 : live[4] & 0x80)
  }
  return encodeGbClock(system, clock)
}

// Pinned GB v3 serializes the visible bank and edge. The private bridge
// disables mGBA's independent seconds counter and keeps lastLatch zero.
export function checkGbClockState(system, state, record) {
  const {latchHigh, latched} = decodeGbClock(system, record)
  check(state instanceof Uint8Array && !(state.buffer instanceof SharedArrayBuffer) &&
    state.length === 0x11800 && new DataView(state.buffer, state.byteOffset).getUint32(0, true) === 0x00400003 &&
    state[8] === model(system) && (state[0x194] >> 5) < 5 &&
    !!(state[0x194] & 4) === latchHigh && latched.equals(state.subarray(0x17f, 0x184)) &&
    state.subarray(0x184, 0x18c).every(byte => !byte))
}

export function readGbClock(core, system, expected, reference) {
  const bytes = Buffer.alloc(gbClockBytes, 0xff)
  if (reference) for (let i = 0; i < bytes.length; i++) bytes[i] = reference[i] ^ 255
  const status = core.gb_get_clock(bytes, bytes.length)
  check(status === (expected ? 1 : 0))
  if (!expected) return null
  decodeGbClock(system, bytes)
  if (reference) check(bytes.equals(reference))
  return bytes
}

export function writeGbClock(core, system, record) {
  decodeGbClock(system, record)
  check(core.gb_set_clock(Buffer.from(record), gbClockBytes) === 1)
  return readGbClock(core, system, true, record)
}

export function syncGbClock(core, system, now) {
  const prior = readGbClock(core, system, true)
  const next = advanceGbClock(system, prior, now)
  return next.equals(prior) ? prior : writeGbClock(core, system, next)
}
