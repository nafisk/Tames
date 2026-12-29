import {gbaBindings} from '../contracts/bindings.mjs'
import {expect} from '../contracts/records.mjs'
import {readCartridge} from './identity.mjs'
import {systemProfile} from './profile.mjs'

const {l, r, ...bindings} = gbaBindings
const minBytes = 32 << 10, maxBytes = 8 << 20
// The pinned core maps RAM code 1 to an 8 KiB fallback. Reject that
// ambiguous size. Rumble takes one of the MBC5 bank selector bits.
const ramBanks = new Map([[0,0], [2,1], [3,4], [4,16], [5,8]])
const controllers = new Map([
  // Type, controller, maximum ROM banks, maximum RAM banks (zero if absent).
  [0x00, ['none',   2, 0]],
  [0x01, ['mbc1', 128, 0]], [0x02, ['mbc1', 128, 4]], [0x03, ['mbc1', 128, 4]],
  [0x0f, ['mbc3', 256, 0]], [0x10, ['mbc3', 256, 8]],
  [0x11, ['mbc3', 256, 0]], [0x12, ['mbc3', 256, 8]], [0x13, ['mbc3', 256, 8]],
  [0x19, ['mbc5', 512, 0]], [0x1a, ['mbc5', 512, 16]], [0x1b, ['mbc5', 512, 16]],
  [0x1c, ['mbc5', 512, 0]], [0x1d, ['mbc5', 512, 8]], [0x1e, ['mbc5', 512, 8]]
])

export function inspectGbCartridge(rom, system) {
  if (system !== 'gb' && system !== 'gbc') throw Error('Unsupported handheld.')
  if (!(rom instanceof Uint8Array) || rom.buffer instanceof SharedArrayBuffer ||
      rom.length < minBytes || rom.length > maxBytes)
    throw Error('Expected a Game Boy cartridge from 32 KiB through 8 MiB.')
  const bytes = Buffer.from(rom.buffer, rom.byteOffset, rom.length)
  // A GBX footer overrides the core's mapper and sizes after header validation.
  const end = bytes.length
  if (bytes.readUInt32BE(end - 4) === 0x47425821 &&
      bytes.readUInt32BE(end - 16) === 64 && bytes.readUInt32BE(end - 12) === 1)
    throw Error('Select a raw cartridge without GBX metadata.')

  let sum = 0
  for (let i = 0x134; i < 0x14d; i++) sum -= bytes[i] + 1
  if ((sum & 255) !== bytes[0x14d]) throw Error('Invalid cartridge header checksum.')
  // Older monochrome headers use the flag byte for the last title character.
  const flag = bytes[0x143]
  if (flag >= 0x80 && flag !== 0x80 && flag !== 0xc0) throw Error('Unknown color flag.')
  if (system === 'gb' && flag === 0xc0) throw Error('Choose Game Boy Color and a .gbc file.')
  if (system === 'gbc' && flag < 0x80) throw Error('Choose Game Boy and a .gb file.')

  const type = bytes[0x147], spec = controllers.get(type)
  if (!spec) throw Error('Unsupported cartridge controller.')
  const [controller, maxRom, maxRam] = spec
  const code = bytes[0x148], banks = ramBanks.get(bytes[0x149])
  if (code > 8 || (2 << code) > maxRom || (minBytes << code) !== bytes.length)
    throw Error('Invalid cartridge ROM bank count.')
  if (banks === undefined || banks > maxRam || Boolean(banks) !== Boolean(maxRam))
    throw Error('Invalid cartridge RAM bank count.')
  return Object.freeze({controller, type, romBanks: 2 << code, ramBanks: banks, ramBytes: banks * 8192,
    battery: [3, 0x0f, 0x10, 0x13, 0x1b, 0x1e].includes(type), rtc: type === 0x0f || type === 0x10})
}

export const gbClockBytes = 26
export const gbClockFormat = 'mbc3-v1'
const stateBase = 0x11800, battery = 131072
const mbc3 = [8192, 32768, 65536]

function handheld(id, model, name, fps) {
  const profile = systemProfile({
    id, model, name, extensions: ['.' + id], speeds: [1, 4], firmware: 'none', minBytes, maxBytes,
    fps, width: 160, height: 144, aspect: 10 / 9, sampleRate: 131072, channels: 2,
    // A step can straddle several 512-frame callbacks. Reserve the bridge's full buffer.
    maxAudioFrames: 4096,
    clock: 'optional', memory: ['none', 'mbc1', 'mbc3', 'mbc5'], bindings,
    save: {
      stateBase, stateBytes: () => stateBase, clockFormat: gbClockFormat,
      memorySizes: {none:[0], mbc1:[8192, 32768], mbc3, 'mbc3-rtc':mbc3, 'mbc3-rtc-only':[0],
        mbc5:[...mbc3, battery]},
      maxima: {state: stateBase + battery, battery, clock: gbClockBytes},
      accepts: build => build.adapter === 'mgba-gb' && build.serialization === 3,
      portable: kind => ['mbc1', 'mbc3', 'mbc5'].includes(kind),
      layout(kind, clock, size, state) {
        const timer = kind === 'mbc3-rtc' || kind === 'mbc3-rtc-only'
        expect(clock === (timer ? this.clockFormat : 'none'), 'clock policy')
        // Only volatile banks follow the v3 machine image.
        const tail = !timer && !size && kind !== 'none' ? state - stateBase : 0
        expect(Object.hasOwn(this.memorySizes, kind) && this.memorySizes[kind].includes(size || tail), 'cartridge')
        return stateBase + tail
      }
    },
    validate: bytes => inspectGbCartridge(bytes, id),
    probe: (path, options) => readCartridge(path, profile, '32 KiB through 8 MiB', options)
  })
  return profile
}

export const gb = handheld('gb', 'dmg', 'Game Boy', 4194304 / 70224)
export const gbc = handheld('gbc', 'cgb', 'Game Boy Color', 8388608 / 140448)
