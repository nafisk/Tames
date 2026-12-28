import {readClock, sampleClock} from './gb-clock.mjs'

// Original SM83 program. Use raw header codes so invalid profile combinations
// can also be constructed. Only the ordinary power-of-two ROM sizes are needed.
export function handheld({model = 'dmg', type = 0x00, romSize = 0, ramSize = 0, sound = 'steady'} = {}) {
  if (!['steady','silent','onset'].includes(sound)) throw Error('Unknown stereo test mode.')
  const flag = new Map([['dmg', 0], ['cgb', 0xc0], ['dual', 0x80]]).get(model)
  if (flag === undefined || romSize > 8 ||
      ![type, romSize, ramSize].every(n => Number.isInteger(n) && n >= 0 && n <= 255))
    throw Error('Invalid handheld fixture header')
  const rom = Buffer.alloc(32768 << romSize)
  rom.set([0xf3, 0xc3, 0x50, 0x01], 0x100) // DI, JP $0150. Leave $0104..$0133 blank.
  rom.write('TAMES PROBE', 0x134, 'ascii')
  rom[0x143] = flag
  rom.set([type, romSize, ramSize], 0x147)
  rom[0x14d] = rom.subarray(0x134, 0x14d).reduce((sum, n) => sum - n - 1, 0)

  const banks = [0, 0, 1, 4, 16, 8][ramSize] ?? 0
  const mbc1 = type >= 1 && type <= 3
  const rtc = type === 0x0f || type === 0x10
  let pc = 0x150
  function emit(...bytes) { rom.set(bytes, pc); pc += bytes.length }
  const io = (port, value) => emit(0x3e,value, 0xe0,port) // LD A,n then LDH [$FF00+port],A
  const store = (addr, value) => emit(0x3e,value, 0xea,addr & 255,addr >> 8)
  const wait = condition => emit(0xf0,0x44, 0xfe,144, condition,-6) // LY vs VBlank

  emit(0xea,5,0xc0) // boot A = $01 on DMG or $11 on CGB, independent of header
  wait(0x38) // JR C while visible
  io(0x40, 0)
  emit(0x21,0,0xc0, 0xaf, 0x22,0x22,0x22,0x22,0x22) // zero 32-bit count and keys
  store(0xc006, banks)
  store(0xc007, Number(rtc))
  if (banks || rtc) store(0, 0x0a)
  if (banks && mbc1) store(0x6000, 1) // advanced banking mode

  // Clear the visible tile map and CGB attributes. Tile zero repeats the
  // eight WRAM bytes at $C000 as eight binary rows, most significant bit left.
  for (const bank of [1, 0]) {
    io(0x4f, bank)
    emit(0x21,0,0x98, 0x01,0x34,2)           // HL = map, BC = through (19,17)
    emit(0xaf, 0x22, 0x0b, 0x78, 0xb1, 0x20,-7) // clear [HL+], loop until --BC = 0
  }
  // Four solid corner tiles in reading order expose cropping and wrong pitch.
  emit(0x21,0x10,0x80)
  for (const [i, addr] of [0x9800, 0x9813, 0x9a20, 0x9a33].entries()) {
    emit(0x3e,i & 1 ? 255 : 0, 0x06,i & 2 ? 255 : 0, 0x0e,8)
    emit(0x22, 0x70, 0x23, 0x0d, 0x20,-6) // two bitplanes per scanline
    store(addr, i + 1)
  }
  io(0x47, 0xe4) // DMG shades 0,1,2,3
  io(0x68, 0x80)
  for (const byte of [255,127, 31,0, 0,124, 0,0]) io(0x69, byte) // white, red, blue, black

  // The onset probe uses a fading envelope. NR51 routes pulse 1 left (256 Hz), 2 right (512 Hz).
  io(0x26, 0)
  io(0x26, 0x80)
  io(0x24, 0x77)
  io(0x25, sound === 'silent' ? 0 : 0x12)
  for (const port of [0x11, 0x16]) {
    io(port, 0x80)
    io(port + 1, sound === 'onset' ? 0x81 : 0x80)
    io(port + 2, 0)
    io(port + 3, port === 0x11 ? 0x86 : 0x87)
  }
  io(0x40, 0x91)
  const frame = pc
  wait(0x30) // JR NC while still in the preceding VBlank
  wait(0x38)

  // Settle each JOYP selection before sampling. Active-high bits from low to
  // high are A, B, Select, Start, Right, Left, Up, Down.
  io(0x00, 0x20)
  emit(0xf0,0, 0xf0,0, 0xe6,15, 0xcb,0x37, 0x47) // B = directions << 4
  io(0x00, 0x10)
  emit(0xf0,0, 0xf0,0, 0xe6,15, 0xb0, 0x2f, 0xea,4,0xc0, 0x4f) // keys in C
  io(0x00, 0x30)
  emit(0xfa,0,0xc0, 0x6f, 0xfa,1,0xc0, 0xe6,15, 0xf6,0xd0, 0x67, 0x71) // ring[count % 4096]
  emit(0x21,0,0xc0, 0x06,4, 0x34, 0x20,4, 0x23, 0x05, 0x20,-7) // carry through four bytes
  emit(0x21,0,0xc0, 0x11,0,0x80, 0x06,8)
  emit(0x2a, 0x12, 0x13, 0x2f, 0x12, 0x13, 0x05, 0x20,-9) // draw byte and complement

  if (banks) {
    // Idle frames only read. A and B select distinct sentinel sets at both
    // ends of every 8 KiB bank. Record actual bus reads even on a write frame.
    emit(0x21,0x10,0xc0, 0x06,0) // HL = observations, B = bank
    const select = pc
    emit(0x78, 0xea,0,0x40, 0xfa,4,0xc0, 0xe6,3, 0x28,10)
    emit(0x0f, 0x0f, 0xb0, 0xea,0,0xa0, 0x2f, 0xea,255,0xbf) // (keys << 6) | bank, complement
    emit(0xfa,0,0xa0, 0x22, 0xfa,255,0xbf, 0x22)
    emit(0x04, 0x78, 0xfe,banks)
    emit(0x20, select - pc - 2)
    store(0x4000, 0)
  }
  if (rtc) sampleClock(emit)
  emit(0xc3, frame & 255, frame >> 8)

  // On larger MBC1 cartridges the RAM bank also remaps the executing ROM window.
  if (mbc1 && banks > 1) {
    for (let offset = 32 * 16384; offset < rom.length; offset += 32 * 16384)
      rom.copy(rom, offset + 0x150, 0x150, pc)
  }
  let sum = 0
  for (const byte of rom) sum += byte
  rom.writeUInt16BE(sum & 0xffff, 0x14e)
  return rom
}

// Pass WRAM starting at $C000 (offset $4400 in the pinned GB state), never
// battery memory. The ring is chronological here, including after wraparound.
export function handheldLog(wram) {
  if (wram.length < 8192 || ![1, 0x11].includes(wram[5]) || wram[6] > 16 || wram[7] > 1)
    throw Error('Handheld observations not ready')
  const count = new DataView(wram.buffer, wram.byteOffset).getUint32(0, true)
  const start = Math.max(0, count - 4096)
  const samples = Array.from({length: count - start}, (_, i) => wram[4096 + (start + i) % 4096])
  const banks = Array.from({length: wram[6]}, (_, i) => [wram[16 + 2*i], wram[17 + 2*i]])
  return {count, buttons: wram[4], model: wram[5] === 1 ? 'dmg' : 'cgb', samples, banks,
    clock: wram[7] ? readClock(wram) : null}
}
