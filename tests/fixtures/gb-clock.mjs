// Select holds the previous latch. Always read through the cartridge bus,
// including the day high bit, halt and carry. Never seed the clock on boot.
export function sampleClock(emit) {
  emit(0xfa,0x04,0xc0, 0xe6,4, 0x20,8)       // A = buttons & Select, JR NZ to read
  emit(0xaf, 0xea,0,0x60, 0x3c, 0xea,0,0x60) // 0 then 1 at $6000
  emit(0x21,0x08,0xc0, 0x06,8)               // HL = $C008, B = seconds register
  emit(0x78, 0xea,0,0x40, 0xfa,0,0xa0, 0x22) // select B, copy [$A000] to [HL+]
  emit(0x04, 0x78, 0xfe,13, 0x20,-14)        // repeat up to and including $0C
  emit(0xaf, 0xea,0,0x40)                    // return to RAM bank zero
}

export function readClock(wram) {
  const [seconds, minutes, hours, low, flags] = wram.subarray(8, 13)
  return {seconds, minutes, hours, days: low + ((flags & 1) << 8),
    halt: Boolean(flags & 0x40), carry: Boolean(flags & 0x80)}
}
