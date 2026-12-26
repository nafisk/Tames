import {assembleRom, sampleKeys} from './arm.mjs'

// Type numbers from the pinned mGBA GBASavedataType. An undetected buffer
// is deliberately different from a detected 128 KiB flash cartridge.
export const cartridges = [
  {id: 'none', size: 0, type: 0},
  {id: 'eeprom512', size: 512, type: 5},
  {id: 'eeprom8k', size: 8192, type: 4},
  {id: 'sram', size: 32768, type: 1},
  {id: 'flash64', size: 65536, type: 2},
  {id: 'flash128', size: 131072, type: 3}
]

function flash(command, address, value) {
  return `
    ldr r0, =0x0e005555
    ldr r1, =0x0e002aaa
    mov r2, #0xaa
    strb r2, [r0]
    mov r2, #0x55
    strb r2, [r1]
    mov r2, #${command}
    strb r2, [r0]
    ldr r0, =${0x0e000000 + address}
    mov r2, ${value}
    strb r2, [r0]
    mov r3, #200
  1: subs r3, r3, #1
    bne 1b
  `
}

const bank = n => flash(0xb0, 0, '#' + n)
const program = (addr, value) => flash(0xa0, addr, value)

function parallel(size) {
  const isFlash = size >= 65536
  // A flash boot clears one more bit, respecting NOR write semantics.
  const boot = isFlash ? `
    ${bank(0)}
    ldrb r11, [r9]
    mov r11, r11, lsl #1
    and r11, r11, #255
    ${program(0, 'r11')}
    ${program(65535, '#0x6d')}
    ${size === 131072 ? bank(1) + program(0, '#0xa5') + program(65535, '#0x93') + bank(0) : ''}
  ` : `
    ldrb r11, [r9]
    cmp r11, #255
    moveq r11, #0
    add r11, r11, #1
    strb r11, [r9]
    ldr r0, =0x0e007fff
    mov r1, #0x6d
    strb r1, [r0]
  `
  return {
    boot,
    update: isFlash ? program(1, 'r5') : 'strb r5, [r9, #1]',
    // B expands a small flash device without writing to its second bank.
    expand: size === 65536 ? bank(1) + `
      tst r6, #4
      beq 4f
      ${program(0, '#0xa5')}
      ${program(65535, '#0x93')}
    4:
    ` + bank(0) : ''
  }
}

// The serial chip exchanges one bit per 16-bit DMA3 transfer. Encode the
// two-bit command, block address and stop bit, with 64 data bits on writes.
function eeprom(size) {
  const width = size === 512 ? 6 : 14
  const bits = (value, count) => value.toString(2).padStart(count, '0')
  const packet = (command, block, data = []) =>
    [...(command + bits(block, width) + data.map(byte => bits(byte, 8)).join('') + '0')].join(',')
  const first = packet('10', 0, [0, 0, 2, 3, 4, 5, 6, 7])
  const last = packet('10', size / 8 - 1, [8, 9, 10, 11, 12, 13, 14, 0x6d])
  const rom = label => '(0x080000c0 + (.L' + label + ' - .Lentry))'
  const chip = '0x0d000000', buffer = '0x02000000'
  const dma = (src, dst, count) => `
    ldr r0, =0x040000d4
    ldr r1, =${src}
    ldr r2, =${dst}
    ldr r3, =${0x80000000 + count}
    stmia r0, {r1-r3}
    nop
    nop
  `
  const wait = `
    ldr r0, =${chip}
  1: ldrh r1, [r0]
    tst r1, #1
    beq 1b
  `
  const count = 67 + width
  function writeFirst() {
    return `
      ldr r0, =${rom('first')}
      ldr r1, =${buffer}
      mov r2, #${count}
    1: ldrh r3, [r0], #2
      strh r3, [r1], #2
      subs r2, r2, #1
      bne 1b
      ldr r1, =${buffer} + ${(2 + width) * 2}
      orr r4, r5, r11, lsl #8
      mov r2, #16
    2: mov r3, r4, lsr #15
      strh r3, [r1], #2
      mov r4, r4, lsl #1
      subs r2, r2, #1
      bne 2b
      ${dma(buffer, chip, count)}
      ${wait}
    `
  }
  return {
    boot: `
      ${dma(rom('read'), chip, 3 + width)}
      ${dma(chip, buffer, 68)}
      ldr r0, =${buffer} + 8
      mov r4, #0
      mov r2, #16
    1: ldrh r1, [r0], #2
      orr r4, r1, r4, lsl #1
      subs r2, r2, #1
      bne 1b
      mov r11, r4, lsr #8
      cmp r11, #255
      moveq r11, #0
      add r11, r11, #1
      and r5, r4, #255
      ${writeFirst()}
      ${dma(rom('last'), chip, count)}
      ${wait}
    `,
    update: writeFirst(),
    data: `
      .balign 4
    .Lread: .hword ${packet('11', 0)}
      .balign 4
    .Lfirst: .hword ${first}
      .balign 4
    .Llast: .hword ${last}
      .balign 4
    `
  }
}

export function cartridgeRom(id) {
  const device = cartridges.find(item => item.id === id)
  if (!device) throw Error('Unknown test cartridge')
  const code = !device.size ? {boot: 'mov r11, #1', update: 'add r7, r7, #1'} :
    id.startsWith('eeprom') ? eeprom(device.size) : parallel(device.size)
  // AI2E selects the pinned core's no-battery hardware rule. The entire
  // program, header artwork area and display contents remain our fixture.
  return assembleRom(`
    mov r8, #0x04000000
    mov r9, #0x0e000000
    mov r10, #0x06000000
    mov r12, #0
    mov r7, #0
    ${code.boot}
    ldr r0, =0x403
    strh r0, [r8]
    ${sampleKeys}
    add r12, r12, #1
    strh r11, [r10]
    strh r12, [r10, #2]
    strh r6, [r10, #4]
    strh r7, [r10, #6]
    tst r6, #9
    beq 3f
    tst r6, #8
    moveq r5, #0x3c
    movne r5, #0x18
    ${code.update}
  3: tst r6, #2
    beq .Lframe
    ${code.expand ?? ''}
    b .Lframe
    ${code.data ?? ''}
  `, id === 'none' ? 'AI2E' : 'TM03')
}

// BLJJ selects 64 KiB flash + RTC in the pinned hardware table. Leave
// 0xC4..0xC9 free for GPIO and read seven BCD bytes via the serial pins.
// EWRAM holds what the cartridge actually read, independently of RTC1.
export function clockRom() {
  return assembleRom(`
    mov r8, #0x04000000
    nop
    nop
    mov r9, #0x0e000000
    mov r10, #0x06000000
    ${parallel(65536).boot}
    ldr r11, =0x080000c4
    ldr r0, =0x403
    strh r0, [r8]
    mov r0, #1
    strh r0, [r11, #4]
    ${sampleKeys}
    tst r6, #1
    beq 2f
    ${program(1, '#0x3c')}
  2: tst r6, #2
    beq 3f
    ${bank(1)}
    tst r6, #4
    beq 4f
    ${program(0, '#0xa5')}
    ${program(65535, '#0x93')}
  4:
    ${bank(0)}
  3: mov r0, #7
    strh r0, [r11, #2]
    mov r0, #1
    strh r0, [r11]
    mov r0, #5
    strh r0, [r11]
    mov r1, #0xa6
    mov r2, #8
  .Lsend:
    and r0, r1, #1
    mov r1, r1, lsr #1
    mov r0, r0, lsl #1
    orr r0, r0, #4
    strh r0, [r11]
    orr r0, r0, #1
    strh r0, [r11]
    subs r2, r2, #1
    bne .Lsend
    mov r0, #5
    strh r0, [r11, #2]
    mov r4, #0x02000000
    mov r5, #7
  .Lbyte:
    mov r1, #0
    mov r2, #8
  .Lreceive:
    mov r0, #4
    strh r0, [r11]
    ldrh r3, [r11]
    and r3, r3, #2
    mov r1, r1, lsr #1
    orr r1, r1, r3, lsl #6
    mov r0, #5
    strh r0, [r11]
    subs r2, r2, #1
    bne .Lreceive
    strb r1, [r4], #1
    subs r5, r5, #1
    bne .Lbyte
    mov r0, #1
    strh r0, [r11]
    strh r1, [r10]
    b .Lframe
  `, 'BLJJ')
}
