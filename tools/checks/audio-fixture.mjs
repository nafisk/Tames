import {testRom} from '../../src/diagnostics/test-rom.mjs'

// The original moving stripe plus a sustained 512 Hz diagnostic square wave.
// Set up channel 2 once, then jump back to the test program at ROM + 0xc0.
export function audioRom({onsetOnly = false} = {}) {
  const rom = testRom()
  rom.writeUInt32LE(0xea00007e, 0) // b 0x08000200
  const init = [
    0xe3a00301, // mov r0, #0x04000000  I/O
    0xe3a01080, // mov r1, #0x80
    0xe1c018b4, // strh r1, [r0, #0x84]  SOUNDCNT_X, hardware on
    0xe59f1014, // ldr r1, mixer
    0xe5801080, // str r1, [r0, #0x80]   SOUNDCNT_L and SOUNDCNT_H
    0xe59f1010, // ldr r1, channel
    0xe1c016b8, // strh r1, [r0, #0x68]  SOUND2CNT_L
    0xe1a01821, // mov r1, r1, lsr #16
    0xe1c016bc, // strh r1, [r0, #0x6c]  SOUND2CNT_H
    0xeaffffa5, // b 0x080000c0
    onsetOnly ? 0x00022274 : 0x00022277, // distinct stereo gains for the onset check
    onsetOnly ? 0x87002480 : 0x87002080, // 512 Hz, volume 2/15, optional 4/64 s decay steps
  ]
  init.forEach((word,i) => rom.writeUInt32LE(word, 0x200 + 4*i))
  return rom
}
