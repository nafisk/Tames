import {execFileSync} from 'node:child_process'
import {testRom} from '../../src/diagnostics/test-rom.mjs'

// Apple Clang's assembler writes a relocatable little-endian ARM ELF.
// These fixtures are position-independent and have no data or link step.
function textSection(object) {
  if (object.readUInt32LE(0) !== 0x464c457f || object[4] !== 1 || object[5] !== 1 ||
      object.readUInt16LE(18) !== 40) throw Error('Expected a 32-bit ARM object')
  const table = object.readUInt32LE(32)
  const stride = object.readUInt16LE(46)
  const count = object.readUInt16LE(48)
  let text
  for (let i = 0; i < count; i++) {
    const section = table + stride * i
    const type = object.readUInt32LE(section + 4)
    const offset = object.readUInt32LE(section + 16)
    const size = object.readUInt32LE(section + 20)
    if ((type === 4 || type === 9) && size) throw Error('Fixture has unresolved relocations')
    if (type === 1 && (object.readUInt32LE(section + 8) & 4) && size) {
      if (text || offset + size > object.length) throw Error('Invalid ARM text section')
      text = object.subarray(offset, offset + size)
    }
  }
  if (!text || text.length > 32768 - 0xc0) throw Error('Missing or oversized fixture')
  return text
}

export function assembleRom(source, code = 'TM01') {
  if (!/^[A-Z0-9]{4}$/.test(code)) throw Error('Expected a four-character hardware ID')
  const object = execFileSync('clang', ['--target=armv4t-none-eabi', '-mcpu=arm7tdmi',
    '-x', 'assembler', '-c', '-o', '-', '-'], {
    input: '.syntax unified\n.arm\n.text\n.Lentry:\n' + source + '\n.ltorg\n'
  })
  const rom = testRom()
  rom.fill(0, 0xc0)
  rom.write('TAMES MATRIX', 0xa0, 'ascii')
  rom.write(code, 0xac, 'ascii')
  rom[0xbd] = -0x19 - rom.subarray(0xa0, 0xbd).reduce((sum, x) => sum + x, 0)
  textSection(object).copy(rom, 0xc0)
  return rom
}

// A complete VBlank edge, then a single active-high ten-button sample in r6.
export const sampleKeys = `
.Lframe:
  ldrh r0, [r8, #6]
  cmp r0, #160
  bhs .Lframe
.Lwait:
  ldrh r0, [r8, #6]
  cmp r0, #160
  blo .Lwait
  ldr r0, =0x04000130
  ldrh r6, [r0]
  mvn r6, r6
  mov r6, r6, lsl #22
  mov r6, r6, lsr #22
`
