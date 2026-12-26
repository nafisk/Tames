// Original ARM7TDMI fixture for mGBA's built-in BIOS. No logo or external assets.
export function testRom() {
  const rom = Buffer.alloc(32 * 1024)
  rom.writeUInt32LE(0xea00002e, 0) // b 0x080000c0, skipping the header
  rom.write('VBLANK TEST ', 0xa0, 'ascii')
  rom.write('TSTX00', 0xac, 'ascii') // Game ID and maker
  rom[0xb2] = 0x96
  rom[0xbd] = -0x19 - rom.subarray(0xa0, 0xbd).reduce((sum, x) => sum + x, 0)

  // ARM words, with offsets relative to the entry point at ROM + 0xc0.
  const code = [
    0xe3a00301, // mov r0, #0x04000000   I/O
    0xe3a01406, // mov r1, #0x06000000   VRAM
    0xe3a0240e, // mov r2, #0x0e000000   SRAM
    0xe3a03080, // mov r3, #0x80         Force blank until fully drawn
    0xe1c030b0, // strh r3, [r0]
    0xe1a04001, // mov r4, r1
    0xe59f50a8, // ldr r5, navy
    0xe3a09d4b, // mov r9, #4800         240 x 160 / 8
    0xeb000021, // bl fill
    0xe3a0be1e, // mov r11, #480         Bytes per scanline
    0xe5d2a000, // ldrb r10, [r2]        Last Y position
    0xe35a0090, // cmp r10, #144
    0x23a0a000, // movhs r10, #0         Also handles erased SRAM (0xff)
    0xe5d23001, // ldrb r3, [r2, #1]     Cold boot counter
    0xe35300ff, // cmp r3, #255
    0x03a03000, // moveq r3, #0
    0xe2833001, // add r3, r3, #1
    0xe5c23001, // strb r3, [r2, #1]

    // 0x48: Wait for the next rising edge of VBlank using VCOUNT.
    0xe1d030b6, // visible: ldrh r3, [r0, #6]
    0xe35300a0, // cmp r3, #160
    0x2afffffc, // bhs visible
    0xe1d030b6, // blank: ldrh r3, [r0, #6]
    0xe35300a0, // cmp r3, #160
    0x3afffffc, // blo blank

    0xe0241b9a, // mla r4, r10, r11, r1  Erase previous 16-line band
    0xe59f505c, // ldr r5, navy
    0xe3a09e1e, // mov r9, #480
    0xeb00000e, // bl fill
    0xe28aa001, // add r10, r10, #1      One line per emulated frame
    0xe35a0090, // cmp r10, #144
    0x23a0a000, // movhs r10, #0
    0xe5c2a000, // strb r10, [r2]        Save current Y for next boot
    0xe0241b9a, // mla r4, r10, r11, r1
    0xe5d03130, // ldrb r3, [r0, #0x130] KEYINPUT
    0xe3130001, // tst r3, #1            Button A is active low
    0x059f5038, // ldreq r5, amber
    0x159f5038, // ldrne r5, mint
    0xe3a09e1e, // mov r9, #480
    0xeb000003, // bl fill
    0xe3a03b01, // mov r3, #0x400
    0xe3833003, // orr r3, r3, #3        BG2 + bitmap mode 3
    0xe1c030b0, // strh r3, [r0]
    0xeaffffe6, // b visible

    // 0xac: Fill r9 groups of eight pixels from the address in r4.
    0xe1a06005, // fill: mov r6, r5
    0xe1a07005, // mov r7, r5
    0xe1a08005, // mov r8, r5
    0xe8a401e0, // batch: stmia r4!, {r5-r8}
    0xe2599001, // subs r9, r9, #1
    0x1afffffc, // bne batch
    0xe12fff1e, // bx lr

    // 0xc8: Two equal BGR555 pixels per word.
    0x28a228a2, // navy
    0x0eff0eff, // amber
    0x5fe95fe9, // mint
  ]
  code.forEach((word, i) => rom.writeUInt32LE(word, 0xc0 + 4 * i))
  return rom
}
