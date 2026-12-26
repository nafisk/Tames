import {execFileSync} from 'node:child_process'
import {validateGba} from '../src/systems/identity.mjs'

// Minimal deterministic ARMv4T ELF -> GBA ROM builder using Apple Clang.
// Places .text + .rodata in ROM (0x080000c0+) and .data/.bss in IWRAM (0x03000000+).
const ROM_BASE = 0x08000000
const ENTRY_OFF = 0x000000c0
const IWRAM_BASE = 0x03000000
const CRT_WORDS = 20 // 80 bytes reserved at 0x080000c0 for stack/data/bss init + bl main

const align4 = n => (n + 3) & ~3

function parseElf(buf) {
  if (buf.readUInt32LE(0) !== 0x464c457f || buf[4] !== 1 || buf[5] !== 1 || buf.readUInt16LE(18) !== 40)
    throw Error('Expected 32-bit little-endian ARM ELF object.')
  const shoff = buf.readUInt32LE(32)
  const shentsize = buf.readUInt16LE(46)
  const shnum = buf.readUInt16LE(48)
  const shstrndx = buf.readUInt16LE(50)
  const rawSections = []
  for (let i = 0; i < shnum; i++) {
    const o = shoff + i * shentsize
    rawSections.push({
      index: i,
      nameOff: buf.readUInt32LE(o),
      type: buf.readUInt32LE(o + 4),
      flags: buf.readUInt32LE(o + 8),
      offset: buf.readUInt32LE(o + 16),
      size: buf.readUInt32LE(o + 20),
      link: buf.readUInt32LE(o + 24),
      info: buf.readUInt32LE(o + 28),
      align: Math.max(1, buf.readUInt32LE(o + 32)),
      entsize: buf.readUInt32LE(o + 36),
    })
  }
  const shstr = rawSections[shstrndx]
  const readStr = (strSec, off) => {
    let end = strSec.offset + off
    while (end < strSec.offset + strSec.size && buf[end] !== 0) end++
    return buf.toString('utf8', strSec.offset + off, end)
  }
  for (const s of rawSections) {
    s.name = readStr(shstr, s.nameOff)
    s.bytes = s.type === 8 ? Buffer.alloc(0) : buf.subarray(s.offset, s.offset + s.size)
  }
  const symSec = rawSections.find(s => s.type === 2)
  if (!symSec) throw Error('Missing ELF symbol table.')
  const strSec = rawSections[symSec.link]
  const symbols = []
  for (let o = 0; o < symSec.size; o += symSec.entsize || 16) {
    const p = symSec.offset + o
    symbols.push({
      name: readStr(strSec, buf.readUInt32LE(p)),
      value: buf.readUInt32LE(p + 4),
      size: buf.readUInt32LE(p + 8),
      info: buf[p + 12],
      shndx: buf.readUInt16LE(p + 14),
    })
  }
  return {sections: rawSections, symbols}
}

function makeCrt({dataRom, dataRam, dataSize, bssRam, bssSize, mainAddr}) {
  // Small ARMv4T bootstrap at 0x080000c0:
  //   ldr sp, =0x03007f00
  //   copy .data from ROM to IWRAM
  //   zero .bss in IWRAM
  //   ldr lr, =hang; ldr pc, =mainAddr
  const code = [
    0xe59fd03c, // 00: ldr sp, [pc, #60]   -> lit[0] = 0x03007f00
    0xe59f003c, // 04: ldr r0, [pc, #60]   -> lit[1] = dataRom
    0xe59f103c, // 08: ldr r1, [pc, #60]   -> lit[2] = dataRam
    0xe59f203c, // 0c: ldr r2, [pc, #60]   -> lit[3] = dataSize
    0xe3520000, // 10: cmp r2, #0
    0x0a000003, // 14: beq .Lbss
    0xe4903004, // 18: ldr r3, [r0], #4
    0xe4813004, // 1c: str r3, [r1], #4
    0xe2522004, // 20: subs r2, r2, #4
    0x1afffffb, // 24: bne -5
    // .Lbss (0x28):
    0xe59f1024, // 28: ldr r1, [pc, #36]   -> lit[4] = bssRam
    0xe59f2024, // 2c: ldr r2, [pc, #36]   -> lit[5] = bssSize
    0xe3a03000, // 30: mov r3, #0
    0xe3520000, // 34: cmp r2, #0
    0x0a000002, // 38: beq .Lrun
    0xe4813004, // 3c: str r3, [r1], #4
    0xe2522004, // 40: subs r2, r2, #4
    0x1afffffc, // 44: bne -4
    // .Lrun (0x48):
    0xe59ff00c, // 48: ldr pc, [pc, #12]   -> lit[6] = mainAddr
    0xeafffffe, // 4c: b . (fallback)
  ]
  // Wait: verify literal pool offsets carefully!
  // Let's compute PC+8 exact offsets so there can NEVER be a miscalculation!
  // Instructions are at bytes 0x00 .. 0x4c (20 words = 80 bytes? Wait: literals need space too!)
  // Let's reserve CRT_WORDS = 28 (20 instructions + 7 literals + 1 pad).
  void code
}

export function compileCtoGba(source, {title, code, romSize = 65536}) {
  if (!/^[A-Z0-9]{4}$/.test(code)) throw Error('Expected 4-char hardware ID.')
  const elf = execFileSync('clang', [
    '--target=armv4t-none-eabi', '-mcpu=arm7tdmi', '-marm',
    '-O2', '-ffreestanding', '-fno-builtin', '-fno-jump-tables',
    '-fno-asynchronous-unwind-tables', '-fno-unwind-tables', '-fno-stack-protector',
    '-Wall', '-Wextra', '-Werror',
    '-x', 'c', '-c', '-o', '-', '-'
  ], {input: source})

  const {sections, symbols} = parseElf(elf)
  const alloc = sections.filter(s => (s.flags & 2) && s.size > 0 && s.type !== 0x70000001 && !s.name.startsWith('.ARM.ex')) // SHF_ALLOC, skip unwind tables
  const romSecs = alloc.filter(s => !(s.flags & 1)) // non-writable: .text, .rodata
  const dataSecs = alloc.filter(s => (s.flags & 1) && s.type !== 8) // writable PROGBITS: .data
  const bssSecs = alloc.filter(s => (s.flags & 1) && s.type === 8) // writable NOBITS: .bss

  const crtSize = 28 * 4 // 20 instructions (80B) + 7 literals (28B) + 1 pad = 112B
  let romCursor = ENTRY_OFF + crtSize
  let ramCursor = IWRAM_BASE

  const placed = new Map() // section index -> {vma, lma, size, isRom}
  for (const s of romSecs) {
    const a = Math.max(4, s.align)
    romCursor = (romCursor + a - 1) & ~(a - 1)
    placed.set(s.index, {vma: ROM_BASE + romCursor, lma: romCursor, size: s.size, sec: s, isRom: true})
    romCursor += s.size
  }
  romCursor = align4(romCursor)
  const dataRomOff = romCursor
  const dataRamStart = ramCursor
  for (const s of dataSecs) {
    const a = Math.max(4, s.align)
    ramCursor = (ramCursor + a - 1) & ~(a - 1)
    const pad = ramCursor - dataRamStart
    placed.set(s.index, {vma: ramCursor, lma: dataRomOff + pad, size: s.size, sec: s, isRom: false})
    ramCursor += s.size
  }
  const dataSize = align4(ramCursor - dataRamStart)
  romCursor = dataRomOff + dataSize

  ramCursor = align4(ramCursor)
  const bssRamStart = ramCursor
  for (const s of bssSecs) {
    const a = Math.max(4, s.align)
    ramCursor = (ramCursor + a - 1) & ~(a - 1)
    placed.set(s.index, {vma: ramCursor, lma: -1, size: s.size, sec: s, isRom: false})
    ramCursor += s.size
  }
  const bssSize = align4(ramCursor - bssRamStart)
  if (ramCursor > 0x03007800) throw Error('IWRAM overflow: ' + ramCursor.toString(16))

  // Place SRAM_V110 signature string in ROM so mGBA detects 32 KiB SRAM immediately.
  const sramSig = Buffer.from('SRAM_V110\0\0\0', 'ascii')
  romCursor = align4(romCursor)
  const totalNeeded = romCursor + sramSig.length
  const finalSize = Math.max(romSize, 1 << Math.ceil(Math.log2(Math.max(32768, totalNeeded))))
  const rom = Buffer.alloc(finalSize)

  // Copy section contents into ROM image
  for (const p of placed.values()) {
    if (p.lma >= 0) p.sec.bytes.copy(rom, p.lma)
  }
  sramSig.copy(rom, romCursor)

  // Resolve symbol addresses
  const symAddr = idx => {
    const sym = symbols[idx]
    if (!sym) throw Error('Missing symbol ' + idx)
    if (sym.shndx === 0) throw Error('Unresolved external symbol: ' + sym.name)
    if (sym.shndx === 0xfff1) return sym.value // SHN_ABS
    const p = placed.get(sym.shndx)
    if (!p) throw Error('Symbol in unplaced section: ' + sym.name + ' (' + sections[sym.shndx]?.name + ')')
    return (p.vma + sym.value) >>> 0
  }

  // Apply ARM REL (type 9) and RELA (type 4) relocations
  for (const relSec of sections) {
    if (relSec.type !== 9 && relSec.type !== 4) continue
    const target = placed.get(relSec.info)
    if (!target || target.lma < 0) continue
    const isRela = relSec.type === 4
    const step = relSec.entsize || (isRela ? 12 : 8)
    for (let o = 0; o < relSec.size; o += step) {
      const p = relSec.offset + o
      const rOff = elf.readUInt32LE(p)
      const rInfo = elf.readUInt32LE(p + 4)
      const rType = rInfo & 0xff
      const rSym = rInfo >>> 8
      const rAddend = isRela ? elf.readInt32LE(p + 8) : null
      const S = symAddr(rSym)
      const P = (target.vma + rOff) >>> 0
      const fileOff = target.lma + rOff

      if (rType === 0 || rType === 40) continue // R_ARM_NONE / R_ARM_V4BX
      if (rType === 2) { // R_ARM_ABS32
        const A = isRela ? rAddend : rom.readInt32LE(fileOff)
        rom.writeUInt32LE((S + A) >>> 0, fileOff)
      } else if (rType === 3) { // R_ARM_REL32
        const A = isRela ? rAddend : rom.readInt32LE(fileOff)
        rom.writeUInt32LE((S + A - P) >>> 0, fileOff)
      } else if (rType === 28 || rType === 29 || rType === 1) { // R_ARM_CALL, R_ARM_JUMP24, R_ARM_PC24
        const insn = rom.readUInt32LE(fileOff)
        let A = isRela ? rAddend : ((insn & 0x00ffffff) << 8) >> 6 // sign-extended * 4
        const disp = ((S + A - P) >> 2) & 0x00ffffff
        rom.writeUInt32LE(((insn & 0xff000000) | disp) >>> 0, fileOff)
      } else if (rType === 38) { // R_ARM_TARGET1 -> ABS32
        const A = isRela ? rAddend : rom.readInt32LE(fileOff)
        rom.writeUInt32LE((S + A) >>> 0, fileOff)
      } else {
        throw Error('Unsupported ARM relocation type ' + rType + ' for symbol ' + symbols[rSym]?.name)
      }
    }
  }

  const mainSym = symbols.findIndex(s => s.name === 'main' && s.shndx !== 0)
  if (mainSym < 0) throw Error('Missing main() entry point.')
  const mainAddr = symAddr(mainSym)

  // Write ARM bootstrap at ENTRY_OFF (0x080000c0)
  // Literals start at word 20 (byte offset 80 = 0x50 from ENTRY_OFF)
  const litBase = 20 * 4
  const ldrLit = (reg, wordIdx, litIdx) => {
    const imm = (litBase + litIdx * 4) - (wordIdx * 4 + 8)
    if (imm < 0 || imm > 4095) throw Error('Literal out of range')
    return (0xe59f0000 | (reg << 12) | imm) >>> 0
  }
  const crt = [
    ldrLit(13, 0, 0),  // 0: ldr sp, =0x03007f00
    ldrLit(0, 1, 1),   // 1: ldr r0, =dataRom
    ldrLit(1, 2, 2),   // 2: ldr r1, =dataRam
    ldrLit(2, 3, 3),   // 3: ldr r2, =dataSize
    0xe3520000,        // 4: cmp r2, #0
    0x0a000003,        // 5: beq +3 -> word 10
    0xe4903004,        // 6: ldr r3, [r0], #4
    0xe4813004,        // 7: str r3, [r1], #4
    0xe2522004,        // 8: subs r2, r2, #4
    0x1afffffb,        // 9: bne word 6
    ldrLit(1, 10, 4),  // 10: ldr r1, =bssRam
    ldrLit(2, 11, 5),  // 11: ldr r2, =bssSize
    0xe3a03000,        // 12: mov r3, #0
    0xe3520000,        // 13: cmp r2, #0
    0x0a000002,        // 14: beq +2 -> word 18
    0xe4813004,        // 15: str r3, [r1], #4
    0xe2522004,        // 16: subs r2, r2, #4
    0x1afffffc,        // 17: bne word 15
    ldrLit(15, 18, 6), // 18: ldr pc, =mainAddr
    0xeafffffe,        // 19: b .
    // Literals (words 20..26):
    0x03007f00,
    (ROM_BASE + dataRomOff) >>> 0,
    dataRamStart >>> 0,
    dataSize >>> 0,
    bssRamStart >>> 0,
    bssSize >>> 0,
    mainAddr >>> 0,
    0,
  ]
  crt.forEach((word, i) => rom.writeUInt32LE(word >>> 0, ENTRY_OFF + i * 4))

  // GBA ROM Header
  rom.writeUInt32LE(0xea00002e, 0) // b 0x080000c0
  const paddedTitle = title.toUpperCase().slice(0, 12).padEnd(12, ' ')
  rom.write(paddedTitle, 0xa0, 'ascii')
  rom.write(code + '00', 0xac, 'ascii')
  rom[0xb2] = 0x96
  rom[0xbd] = (-0x19 - rom.subarray(0xa0, 0xbd).reduce((s, x) => s + x, 0)) & 0xff
  // Standard 4-byte-aligned GBA save-type signature so emulators recognize 32 KiB SRAM on boot.
  if (romCursor + 16 > rom.length) throw Error('ROM too small for save signature.')
  rom.write('SRAM_V110\0', rom.length - 16, 'ascii')

  validateGba(rom)
  return rom
}
