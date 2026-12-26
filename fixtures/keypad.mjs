import {assembleRom, sampleKeys} from './arm.mjs'

// SRAM contains a 16-bit frame count followed by a ring of 8192 samples.
// SRAM is an 8-bit bus, so both bytes are written explicitly.
export function keypadRom({animate = false} = {}) {
  return assembleRom(`
    mov r8, #0x04000000
    mov r9, #0x0e000000
    mov r10, #0
    ldr r11, =8191
    ${animate ? `mov r4, #0x05000000
    mov r5, #0
    strh r5, [r8]
    ldr r7, =0x0421` : ''}
    ${sampleKeys}
    ${animate ? `add r5, r5, r7
    strh r5, [r4]` : ''}
    and r1, r10, r11
    add r1, r9, r1, lsl #1
    strb r6, [r1, #2]
    mov r2, r6, lsr #8
    strb r2, [r1, #3]
    add r10, r10, #1
    strb r10, [r9]
    mov r2, r10, lsr #8
    strb r2, [r9, #1]
    b .Lframe
  `, 'TM02')
}

export function keypadLog(bytes) {
  if (bytes.length !== 32768) throw Error('Keypad log not ready')
  const count = bytes.readUInt16LE(0)
  const start = Math.max(0, count - 8192)
  const samples = Array.from({length: count - start}, (_, i) =>
    bytes.readUInt16LE(2 + ((start + i) % 8192) * 2))
  if (samples.some(value => value > 1023)) throw Error('Invalid keypad sample')
  return {count, samples}
}
