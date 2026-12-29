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

## T235 GBA continuity on the frozen T233 player

Candidate `69d7b79fd416c3540ed043845852894fd88b2f6b` passed offline with generated games, private homes, an offline audio sink, no gamepad and no optional GB bridge.

- GBA ABI 4 build ID `208a0c17c5d339ba4063fbeea73c999f0eb4eac5a3c6289628c0ab299d538341`
- Release inventory SHA-256 `ac9f578114e63fed941627b85819c59ccf25f19916df935a14d9bbce8ceb6ada`

### Focused upgrade checks

One parent test and six subtests passed at `2f93c1a`. The rollback walkthrough at `d250837` used the same Git tree. Only the mixed-library report differed from the frozen candidate.

```sh
node --experimental-ffi --test --test-concurrency=1 --test-name-pattern='GBA upgrades keep the active picture' tests/data/upgrade/compatibility.test.mjs
```

The v1 upgrades preserved Resume, occupied slots, Undo Load and settings including volume 37. The first picture, battery and clock matched the archived saves. Where the fixture recorded a frame after A, those fields matched again. The clock game had already written its A marker, so this comparison alone could not show an input response. The library offered **Recover** for a synthetic unknown active build. The player rejected migration with `EINCOMPATIBLE` and left the index unchanged.

### Independent rollback and replay at `d250837`

An unsubmitted v1 first picture produced `ESTALE`. An incompatible Phase 0 destination build produced `EINCOMPATIBLE`. Neither attempt changed the affected home. Each original writer opened an independent copy recovered from that home’s sealed backup. For the automatic save and three occupied slots, the v1 writer reproduced the recorded picture, battery and clock on restore and after one step with A held.

For v1 Undo, both adapters started from the upgraded home’s Undo snapshot. For all seven Phase 0 positions (automatic, four slots, Undo and the pre-reset backup), the candidate read the upgraded copy and the archived adapter read the corresponding rollback snapshot. The picture, battery and clock matched on restore, after one step and after eight steps. Both adapters held B+Select for four steps then released for four, with civil time fixed at `2026-11-15T12:01:37Z`. After eight steps we separately verified the clock latch and the seven date and time bytes the game read. Both ends of the second Phase 0 flash bank contained the expected markers.

### Cross-launcher input check at `800f105`

Only verification reports changed since the frozen player. The first setup attempt left the Phase 0 copy in format 2 and the library refused the load before play. We verified the unchanged index and prepared the same copy with the current writer in format 3.

1. In `tames library`, load **Slot 1 · Harbor** at frame 40, play without input and detach with Ctrl+D. After 24 frames and 413 ms of active play, the picture, battery and clock matched a neutral archived replay from Harbor at the observed latch time.
2. Run `termgba --resume-paused` and detach while paused. The save stayed at frame 64 and 1,093 ms of active time. The build, picture, 64 KiB battery and clock stayed unchanged. Start a second `termgba --resume-paused` process. On load and both reopens, the first full game image decoded from the terminal stream matched the corresponding saved pixels scaled 4×.
3. Wake with unbound J. For the first gameplay input, hold B+Select (X and Backspace) for about 240 ms, release for about 240 ms and detach. Play advanced 33 frames in 554 ms. Flash grew to 128 KiB with `0xa5` and `0x93` at the first and last bytes of the new bank. All four slots stayed intact and Undo retained the automatic position from before Load.
4. From the paused frame 64 snapshot, replay 33 frames on the archived adapter at the final latch time. Hold B+Select for four frames then release for 29. The final picture, battery and clock matched the live save at frame 97. The latch fell within the live session, and the seven game clock bytes agreed with it. With no input at the same time and frame count, the picture and clock matched but flash stayed at 64 KiB with neither marker.
5. Separately, start both adapters from that same paused snapshot with civil time set 73 seconds past its latch. Hold B+Select for four frames then release for four. Picture, battery and clock matched after frames one and eight. The latch and seven game clock bytes matched the supplied time at frame eight.

These replay comparisons cover the listed fields. They do not establish identical internal emulator state or reproduce wall-clock key timing.
