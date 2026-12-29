# Switching systems

On the Apple silicon candidate, the same scripted GBA → test console → GBA session ran once with the OpenTUI child writing terminal output and once with an in-memory view. Both used original cartridges. The simulated console is private to tests. The registry and public picker still expose GBA only.

## Replay observations

- The two runs delivered the same 12 pictures to the views, including matching dimensions, aspect ratios and pixel hashes. The GBA program observed a five-millisecond X press as A before switching and a five-millisecond A press as the left shoulder after switching back. Its frame number, complete SRAM, game ID and stereo trace matched across runs. The first resumed picture belonged to the saved position.
- The simulated console advanced 306 interactive frames in 5,100 scripted milliseconds after its two boot steps. Both runs yielded 153,000 stereo pairs. Each pair was checked against the channel formula. Replacing the expected 60 Hz or 30 kHz rate with GBA timing failed the check. This compares offline PCM from the emulator. Live speaker output is a separate test.
- The adapter presents 320 × 240 visible pixels from rows with five extra words. Every visible pixel matched the independently generated image. A repeated frame retained its pixels while changing from 4∶3 to 16∶9 and caused a new submission.

## Leaving without checkpoints

The second system cannot capture snapshots. The host explains the unavailable save actions, rejects direct commands and asks before leaving. The test passed five seconds of play, blurred, cancelled a switch and verified zero attempts to serialize. No save index appeared for the simulated system. The original GBA target remained available throughout.

A separate pseudo-terminal run exercised the real application menu queue. Esc cancelled the reserved switch. Confirming the next switch reopened the GBA. Moving the selected file between reservation and confirmation returned to a working Library with a warning. Confirming a direct exit restored the terminal.

## Reproduce

Use the [candidate prerequisites and isolated home](candidate.md).

```sh
node --experimental-ffi --test --test-concurrency=1 tests/app/switch.test.mjs tests/app/launch.test.mjs tests/data/storage/save-failure.test.mjs
node --experimental-ffi --test tests/app/host.test.mjs tests/systems/adapter.test.mjs tests/app/process.test.mjs tests/runtime/runner.test.mjs tests/runtime/frames.test.mjs tests/terminal/input.test.mjs tests/ui/bindings.test.mjs tests/ui/ui.test.mjs
python3 tests/fixtures/host-pty.py
python3 tests/fixtures/candidate-pty.py
```

## T236 GBA keyboard controls

The keyboard check passed at `800f1054110ffa2cdfa7b084ee4a61d9ca1060fb`. In a 120 × 36 pseudo-terminal with a fresh home and offline audio, `tames --menu` imported two generated keypad games through **Select console → Game Boy Advance → Add game**. Both copies matched their originals. We played North, chose **Resume** from Pause, then reopened Pause and chose **Save & detach**. The player exited with status 0, restored the terminal settings and left no processes in its group. South had no save.

North’s automatic save at frame 269 contained 268 keypad samples. Sampling began after initialization. Z, X, Backspace, Enter, Right, Left, Up, Down, S and A each produced one isolated press in that order. The mask returned to zero after every release. The complete sequence of changes was `0 1 0 2 0 4 0 8 0 16 0 32 0 64 0 128 0 256 0 512 0`.

This result carries forward to the [corrected candidate](gba.md#t235-gba-continuity-and-first-library-edit) `fd28748abf329c54de1065d7eb4ee23d9e638968` without a rerun. The only production changes affected library position edits and recovery, neither of which this session used. The keypad fixture, keyboard path and all six native files were unchanged. Both revisions used GBA ABI 4 build `208a0c17c5d339ba4063fbeea73c999f0eb4eac5a3c6289628c0ab299d538341`.

The gamepad helper was blocked. No focus or controller events were injected. Physical controller input, pane focus, disconnect, reconnect and helper exit remain open under T245.

## T241 NES software qualification

**Passed locally on 2026-12-29 at `74a55ee042ce3f0bfab1d28fe841e7dbafb1aced`.** The corrected launcher and picker gave a working recovery step. The saved picture and position survived the missing core. This verdict covers private software qualification only. The offline timing helper also reported a scheduling gap, detailed below.

### Candidate and limits

The initial run used a disposable copy of `d60cb4c86609dac047bf856c001bd8c9797b9a24` on Apple silicon with Node 26.13.0, the T240 trial and the production two-image loader. The prepared mGBA source matched `0756cfb071bf1031b60777cfa02efa360a015c32`. The scripted pseudo-terminal used 8 × 16 pixel cells, Kitty key releases and simulated graphics replies. A temporary home, private file permissions and offline audio isolated the run. Networking and physical device helpers were blocked.

| Input | Revision or SHA-256 |
| --- | --- |
| Host | `e99f1ca5c41ff3694aa3276e5f6af49895bf69288532f7fc2ed92d916ba96bfd` |
| FCEUmm revision | `61d40c753596cea0895701c3a8d27c50714b21b3` |
| FCEUmm image | `d6f986f674da30481362cea115c94bab442a88722eba8d40d42ffaf2f0bcac39` |
| NES build ID | `b187390100e4013ec0a1904ad11d5d6c1d8c13561590091f4e3c810e2ed801ae` |
| Pulse, generated by `nesRom()` | `1e2fecc8ece24917f997dc007d796e58dfcf0ed412b6eb93027c8a66052b112b` |
| North, generated by `keypadRom()` | `1f0331940c12d4615aa45aa979c93092c57fe3236bdec2ef3ecd7957f19851ca` |

The profile accepts plain NTSC iNES mapper 0 with 16 or 32 KiB PRG and 0 or 8 KiB CHR ROM, exact length and no trainer. State sizes are 25,272 bytes with CHR ROM and 33,472 with CHR RAM. The saved 256 × 240 XRGB8888 little-endian picture is 245,760 bytes. Pulse used 16 KiB PRG and 8 KiB CHR ROM. Only 1× is offered. No battery or clock support is claimed. Physical controls remain for T245.

### Play, blocked launch and return

1. In `tames --menu --video fast`, select Nintendo Entertainment System, add Pulse through folder review and play the managed copy. Both managed games matched their original bytes. Read the eight tiles at x = 40 + 24i, least significant bit first. The button row at y = 80 and counter rows at y = 120 and 160 used blue `205cdc` for zero and white `ffffff` for one.
2. Z, X, Backspace, Enter, Up, Down, Left and Right produced A, B, Select, Start and the four matching directions. The observed masks were `0 1 0 2 0 4 0 8 0 16 0 32 0 64 0 128 0`. Each release reached neutral as the counter advanced from 32 to 208. Resize, press Esc and choose **Save & detach**. The launcher exited 0, restored terminal settings and left no child in its process group. Frame 263 held counter 259 and neutral input.
3. On the initial build with the core absent, `tames --resume-paused --video fast` exited 1 with “Emulator unavailable.” The picker showed “Core not installed” and “The NES emulator is missing.” The spawn trace recorded only a GBA probe across both attempts. No NES probe, trial or runner started. All 17 data files retained identical paths and SHA-256 hashes. Both messages directed the player to `npm run core`. Inspection of `package.json` and `build-core.sh` confirmed that this builds mGBA and does not supply FCEUmm. The command was not run. This advice blocked the initial qualification.
4. With the same pinned core available, `termgba --resume-paused --video fast` presented frame 263. The first placed RGB24 transfer matched every decoded save pixel, SHA-256 `bc2f7016cbb1354c48f6971a99fbc25a55827d2a333e363a5bda37a2e1dac71c`. Wake with J, then press and release Z. A appeared at counter 265 and cleared at 280. Every observed picture matched the saved background with the expected button and counter tiles.
5. Use **Save & return home**, add and play North, then return home and resume Pulse in the same controller. North reached GBA frame 29 with 28 neutral keypad samples. NES frame 297 stayed intact. Its first returning picture matched the saved RGB bytes at counter 293, SHA-256 `f7a65c3dadfa3cc0b3f75a361532204dae334f49c95cf8912d71dcdcb1be39e2`. Input stayed neutral through play. Detach saved frame 319 at counter 315.

### Display and sound

Fast Kitty transferred uncropped 256 × 240 pixels. Resizing from 90 × 36 to 110 × 31 cells changed placement from 85 × 35 to 73 × 30, the nearest cell fits for 128∶105 with one status row. In a separate `tames --resume --video fast` session with graphics rejected, the Blocks label remained visible and no Kitty uploads appeared. The painted edges on every picture row matched the same two rectangles. The counter advanced from 315 to 411. Each resize session logged one 48 kHz offline stream with zero drops.

One 1× runner window used the [NESdev cycle chart](https://www.nesdev.org/wiki/Cycle_reference_chart) and [hardware timing derivation](https://frameadvance.net/sources/nesdev-cycle-reference-chart/). With rendering on, `(236250000 / 11 / 4) / (341 × 262 − 0.5)` gives 60.098814 Hz independently of the core’s 60.099827 Hz. Frames 16 to 3,622 yielded 3,606 steps over 60.012930 active seconds and 60.012775 wall seconds. That was 0.0196% below the active-time reference and 0.0193% below the wall-time reference, both within 1%.

The offline sink drained the real queue on writes. All 2,879,882 measured stereo pairs had nonzero samples on both channels. The stream stayed unchanged with zero drops and underruns. From the first signal during warm-up through the end of the run, at most one consecutive pair had a zero channel. The helper exited 1 after logging the window because the largest interval between PCM-producing steps was 109.254 ms, above its 100 ms diagnostic. This gap measures producer scheduling and is a separate diagnostic. The assertion stopped the helper before its normal close and receipt checks. The launcher sessions verified clean detach separately. No second window was taken. Device playback and audible continuity remain unverified.

Earlier shared checks cover duplicate raw and ZIP imports (T213), rejected builds (T237), invalid frames (T238), stalls (T218), failed writes (T222) and incompatible saves (T223 and T239). These checks were reused.

### Recovery recheck

The correction changed only guidance and its regression test. We compared all 170 source files in the disposable copy with the corresponding revisions before and after updating the five affected modules. Only the T240 registration differed. The six native files, both launchers and the generator and terminal fixtures matched. The input, display, timing, audio, storage and switching paths were unchanged, so the keyboard sweep, resize sessions, timing window and GBA round trip above were retained.

With the core absent again, `tames --resume-paused --video fast` exited 1 before a probe or runner started. In `tames --menu --video fast`, **Select console** showed “Core not installed” for NES and “Ready” for GBA. Both the CLI and the picker said “Restore this Tames build with its original emulator and retry.” Only the GBA probe ran. All 32 files in the two-game home kept their paths and SHA-256 hashes.

After restoring the identical pinned core, `termgba --resume-paused --video fast` started one NES probe and one runner. The first picture matched frame 415 byte for byte, RGB24 SHA-256 `2038e49859d4ea7d420f57aeee1ce203514028cbe206c241583a4e504ddf9597`. Ctrl+D preserved frame 415, counter 411, neutral input and 6,916 active milliseconds. Exit status was 0, terminal settings were restored and the process group was empty.

The regression first reproduced the bad advice. All eight focused checks then passed, including missing and incompatible builds, Library and save actions, and the GBA rebuild advice. The boundary check covered 200 modules. Layout step 240 and the inventory of 407 tracked and 11 native files passed.

```sh
node --experimental-ffi --test --test-concurrency=1 --test-name-pattern='^(a separately supplied emulator|missing and broken enabled cores|an unavailable emulator|candidate launch problems|offline libraries allow|recovery exports the active battery|explicit launch failures|candidate unavailable systems)' tests/ui/console-menu.test.mjs tests/ui/ui.test.mjs tests/ui/library.test.mjs tests/app/cli.test.mjs
node scripts/verify-boundaries.mjs
node scripts/verify-layout.mjs
node scripts/inspect-content.mjs
```
