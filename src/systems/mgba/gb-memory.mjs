import {inspectGbCartridge} from '../gb-profile.mjs'

// The pinned GBMemoryBankControllerType distinguishes MBC3 timers and MBC5 rumble.
const nativeCode = {none: 0, mbc1: 1, mbc3: 3, mbc5: 5}

function mismatch() {
  return Object.assign(Error('Cartridge memory differs from the verified GB mapping.'), {code: 'EMEMORY'})
}

export function gbMemory(rom, system) {
  const {type, controller, ramBytes, ramBanks, battery, rtc} = inspectGbCartridge(rom, system)
  const code = rtc ? 0x103 : type >= 0x1c ? 0x105 : nativeCode[controller]
  const kind = ramBytes ? controller : 'none'
  const cartridge = rtc ? (ramBytes ? 'mbc3-rtc' : 'mbc3-rtc-only') : kind

  function verify(core) {
    if (core.gb_ram_controller() !== code || core.gb_ram_size() !== ramBytes) throw mismatch()
  }
  function read(core, expected) {
    verify(core)
    const bytes = Buffer.alloc(ramBytes)
    // Force even an unwritten zero at the end of a bank to fail readback.
    if (expected) for (let i = 0; i < bytes.length; ++i) bytes[i] = expected[i] ^ 255
    if (core.gb_read_ram(code, bytes, ramBytes) !== 1 || (expected && !bytes.equals(expected)))
      throw mismatch()
    verify(core)
    return bytes
  }
  function seed(core, bytes) {
    if (!battery || !ramBytes || !(bytes instanceof Uint8Array) || bytes.buffer instanceof SharedArrayBuffer ||
        bytes.length !== ramBytes || bytes.byteLength !== ramBytes) throw mismatch()
    verify(core)
    if (core.gb_write_ram(code, Buffer.from(bytes), ramBytes) !== 1) throw mismatch()
    return read(core, bytes)
  }
  function check({cartridge: saved, payloads}) {
    if (saved !== cartridge || (payloads.battery?.length ?? 0) !== (battery ? ramBytes : 0))
      throw mismatch()
  }
  return {kind, cartridge, code, ramBytes, ramBanks, battery: battery && ramBytes > 0, rtc, verify, read, seed, check}
}
