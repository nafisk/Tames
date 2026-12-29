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

Candidate `69d7b79fd416c3540ed043845852894fd88b2f6b` passed offline with generated games, private homes, silent audio, no gamepad and no optional GB bridge.

- GBA ABI 4 build ID `208a0c17c5d339ba4063fbeea73c999f0eb4eac5a3c6289628c0ab299d538341`
- Release inventory SHA-256 `ac9f578114e63fed941627b85819c59ccf25f19916df935a14d9bbce8ceb6ada`

### Focused upgrade checks

All seven checks passed at `2f93c1a`. The walkthrough at `d250837` used the same Git tree. Only the mixed-library report differed from the frozen candidate.

```sh
node --experimental-ffi --test --test-concurrency=1 --test-name-pattern='GBA upgrades keep the active picture' tests/data/upgrade/compatibility.test.mjs
```

The v1 upgrades preserved Resume, occupied slots, Undo Load and settings including volume 37. The first picture, battery and clock matched the archived saves, as did the next A press where recorded. The library offered **Recover** for a synthetic unknown active build. The player rejected migration with `EINCOMPATIBLE` and left the index unchanged.

### Independent rollback and launcher walkthrough

1. Mark the v1 first picture as unsubmitted and try an incompatible destination build on a Phase 0 copy. The attempts returned `ESTALE` and `EINCOMPATIBLE` respectively. Neither attempt changed the affected home. Restore each sealed home to an independent copy and open it with its original writer. The v1 automatic save and all three slots matched before and after A.
2. Compare the candidate with the archived adapter on v1 Undo and all seven Phase 0 positions (automatic, four named slots, Undo and the pre-reset backup). With civil time advanced, the picture, battery and clock matched on restore, after the first B+Select input and after eight frames. The second Phase 0 flash bank held `0xa5` at its start and `0x93` at its end. The clock latch and seven time bytes read by the game matched the supplied time.
3. In `tames library`, load **Slot 1 · Harbor**, hold and release B+Select, then detach with Ctrl+D. Play advanced 33 frames in 555 ms of active time. Start `termgba --resume-paused` in a new process and detach while paused. The build, frame number, active time, picture, battery and clock matched. All slots stayed intact and Undo pointed to the previous automatic save.
4. Replay Harbor for 33 frames with the archived adapter at the observed latch time, holding B+Select for the first four frames. The picture, battery and clock matched the reopened save. In a separate replay, advance civil time by 73 seconds and press A. Both adapters agreed after one and eight frames.
