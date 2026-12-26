# GBA saves and cartridge time

The candidate at `5827b0c` passed 102 tests on the reference Apple silicon Mac with the pinned ABI 3, state version 11 bridge. This pass changes tests only. It uses original ARM programs assembled locally.

| Device reported by mGBA | Bytes | Detached and resumed twice | Cartridge-only recovery |
| --- | ---: | --- | --- |
| None | 0 | Matched | Memory operations refused |
| EEPROM | 512 | Matched | Passed |
| EEPROM | 8,192 | Matched | Passed |
| SRAM | 32,768 | Matched | Passed |
| Flash | 65,536 | Matched | Passed |
| Flash | 131,072 | Matched, both banks | Passed |
| Clock and expanding flash | 65,536 → 131,072 | Matched through Load and Undo | Requires a complete checkpoint |

## What the tests observe

- **Play and resume.** A separate, uninterrupted instance receives the same inputs as the game process. The tests compare the full picture and memory at normal speed, on the first resumed picture, during a 4× A press, after a ten-second scheduler gap and after a Start press on the next reopen. Each detach checks the worker's published frame, active time and actual device type in the pinned state. The empty cartridge records input in video memory.
- **Cartridge only.** Remove only the emulator state. Verify the backup and isolated cold boot, adopt the copy, write a second marker, reopen and compare the complete battery image. Confirm the original backup did not change. Separate cases cover cancellation, wrong identities, uncertain formats, missing clock evidence and a restore that reports success with wrong bytes.
- **Clock and banks.** The test program reads seven date and time bytes over GPIO. An independent conversion checks those bytes in work RAM and the checkpoint's signed 3,797-second offset and latch. A second of accelerated play advances the cartridge clock by one civil second. A simulated 13-hour sleep advances no frames or active time. The upper bank starts erased even after native sync. Write both ends of the bank, load a 64 KiB slot, detach and move civil time back 3,609 seconds. Expand again and check every upper byte is erased. Undo restores the entire marked 128 KiB image, frame, state and clock. Fresh input samples the adjusted time.

The clock test controls the adapter's time source and the scheduler independently. The host system clock and sleep settings remain untouched. These checks cover the generated programs and the pinned core, without claiming compatibility for every commercial cartridge.

## Reproduce

Use the [candidate build and isolated home](candidate.md).

```sh
node --experimental-ffi --test tests/systems/cartridge.test.mjs tests/systems/clock.test.mjs tests/data/storage/portable.test.mjs tests/systems/adapter.test.mjs tests/runtime/runner.test.mjs tests/data/storage/slots.test.mjs tests/data/storage/resume.test.mjs
```
