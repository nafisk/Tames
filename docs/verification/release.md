# GBA release decision

**Hold the public release.** On December 26, 2026, the offline GBA player passed its automated checks on an Apple M1 Pro. One installation scenario remains open across requirement D1 and check T10. The rehearsal started with a new checkout and temporary home on a Mac that already had developer tools and cached dependencies. It cannot tell us whether the [quick start](../../README.md#quick-start) works from scratch.

## What would change the decision

1. Use a clean Apple silicon Mac with no prior Tames installation or build cache. Follow the quick start at the candidate revision, including the documented prerequisites. Record the OS, tools, build fingerprint, terminal and audio output.
2. Run the demo, open a local fixture, detach and verify offline resume through both names. Follow the [upgrade rehearsal](upgrade.md) with disposable data. Verify a new in-game write, rollback on a separate copy, return to newer progress and refusal of incompatible saves.
3. Attach the outcomes to this record. Keep the hold for any failed check, missing required hardware run or untested change. Repeat affected measurements if the build changes.

## Candidate and evidence

The candidate is [`7dfbfd491e68200ff21e2cc1ca7db67e48933fbf`](https://github.com/nafisk/Tames/commit/7dfbfd491e68200ff21e2cc1ca7db67e48933fbf). The tests used original programs and isolated saves.

| Component | Tested configuration |
| --- | --- |
| Host | Apple M1 Pro, macOS 27.2.1, arm64 Node 26.13.0, npm 11.20.0 |
| Terminal UI | OpenTUI 0.9.19 |
| [mGBA bridge](../../src/systems/mgba/compat.mjs) | libretro/mGBA `0756cfb071bf1031b60777cfa02efa360a015c32`, ABI 3, state format 11 |
| Build fingerprint | `8d97d2147564111db91b53c859ad4af3b2a6c47150274da094ee7737f6a52a8d` |

- `npm run verify:release` passed 501 tests across 46 files, installation and PCM checks, nine pseudo-terminal runs and a blocked-output test. The [verifier](../../scripts/verify-release.mjs) denied network access during these steps. A Git comparison against the tested tree found only a wording change in the upgrade report. The final launcher walkthrough passed again with networking denied.
- Earlier reports identify the revisions where the measurements were taken. The storage code is unchanged since [the crash tests](https://github.com/nafisk/Tames/pull/95). The audio callback, converter, playback controls and bridge are unchanged since [the endurance run](https://github.com/nafisk/Tames/pull/99). The runner added a clock offset to measurement replies. The [last terminal fix](https://github.com/nafisk/Tames/pull/105) preceded the final offline rehearsal. The player code has not changed since that fix.
- The tables below map all 63 launch requirements and 18 release checks. Links to tests identify checks included in the passing suite. The reports describe additional measurements and earlier failures. The two open rows refer to the same missing run.

## Compatibility and limits

- Only GBA appears in the [public registry](../../src/systems/profile.mjs). The demo and local uncompressed games work offline after setup. There are no bundled commercial games, palette presets, other console selectors, cheats or online features.
- The picture starts at 240 × 160. Sharp enlarges those pixels. Final Fast filtering, Sixel colors and the size at which transfers fall back depend on the terminal. The [terminal matrix](terminals.md) used live Rex, Ghostty and tmux, scripted keys and local simulations for slow and release-less terminals. It did not assess physical typing, screen appearance or a remote network.
- Three overlapping trials at the earlier 50 ms buffer target each ran dry once. The solo trial passed after increasing the steady target to 75 ms, adding about 25 ms of buffering. These runs do not establish the cause of the earlier failures or qualify simultaneous players. The [endurance test](audio.md) measured the default Core Audio callback with a short marker followed by silence. It did not measure acoustic latency or record the physical device model. A separate live check below records its own route. The device test invoked the registered listener. Physical headphone and Bluetooth handoffs remain unverified.
- A save missing required clock evidence stays protected for recovery. Keep the original and matching player. Cartridge-only copies cannot carry the full clock state. A permanently blocked terminal may miss cleanup bytes even when the save and lock release succeed.

## Final measurements

The [normal run](../../tools/checks/timing.mjs) used Blocks at 100 × 32 cells, a null output file and a silent audio sink. `node --experimental-ffi tools/checks/measure.mjs --play` counted 3,589 frames in 60.1015 seconds at 1× and 14,360 in 60.1025 seconds at 4×. Both intervals applied all 20 input edges and completed 12 autosaves each.

The [stress test](../../tests/fixtures/stall-pty.py) used the same grid, shrank it to 10 × 4 and restored it. `node --experimental-ffi tools/checks/measure.mjs --stall --device` opened the default output for the blocked run. macOS reported built-in stereo at 48,000 Hz immediately before and after the exercise. The delayed run used a silent sink.

| Run | Peak extra pictures / saves | Skipped draws | Submitted | Bytes written | Longest input delay | Longest save |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| Normal, both speeds and session setup | 0 / 0 | 0 | 3,607 | 3,458,014 | 27.85 ms | 88.56 ms |
| Blocked output | 0 / 0 | 170 | 16 | 75,990 | 48.49 ms | 88.35 ms |
| 25 ms delay per draw | 0 / 0 | 89 | 94 | 416,189 | 23.21 ms | 90.43 ms |

The normal test awaited each draw and counted skips in the view. Stress counts are requests skipped while the view was busy. The game continued on its own clock. The 100 delayed holds measured 2,056.26 ms externally and 2,061.00 ms in the runner. See [timing and input](timing.md) for the scripted checks and tolerances.

## Opening and finding games

| ID | Observed result | Evidence |
| --- | --- | --- |
| A1 | Home offered the demo, local open, settings and setup before the first game. Library appeared with visible titles. | [Home tests](../../tests/ui/ui.test.mjs) |
| A2 | Preview and demo left a byte-identical personal cartridge and its resume target alone. | [Launcher exercise](candidate.md) |
| A3 | Content and size checks rejected changed files. Quoted paths, spaces and leading dashes reached the intended game. Registration waited for the first picture. | [File checks](../../tests/systems/identity.test.mjs), [CLI](../../tests/app/cli.test.mjs), [launch](../../tests/app/launch.test.mjs) |
| A4 | Invalid arguments and ambiguous prefixes failed before play. The picker kept rejected paths available for editing. | [Commands](../../tests/app/cli.test.mjs), [picker](../../tests/ui/picker.test.mjs) |
| A5 | Menu and Library opened without advancing a game. Empty views kept Add and Try demo reachable. Search started from Home. | [Screens](../../tests/ui/ui.test.mjs), [walkthrough](../../tests/fixtures/pane-pty.py) |
| L1 | A single folder preview counted two new titles, a duplicate, an unsupported file and a skipped directory. | [Library rehearsal](library.md) |
| L2 | Cancel preserved the original catalog. Confirm selected the first addition without starting a worker or setting a resume target. | [Import trace](library.md) |
| L3 | The single-system list preserved favorites, ordering, selection and scroll through filtering and restart. | [Library tests](../../tests/data/library.test.mjs) |
| L4 | A late preview could not replace the selected picture. Titles without saves used a static preview. | [Selection tests](../../tests/data/library.test.mjs) |
| L5 | Moving an identical file kept the position. A different replacement failed the full-file check. | [Locate tests](../../tests/data/library.test.mjs), [identity](../../tests/systems/identity.test.mjs) |
| L6 | Hiding the last target returned to Home. Adding the same bytes restored access to the saved game. | [Hide and restore](library.md), [upgrade](upgrade.md) |
| L7 | Failed switches kept the source recoverable. Retry and Return to play both preserved the pause and wake rules. | [Switch tests](../../tests/app/switch.test.mjs), [failed saves](storage.md) |
| L8 | Two titles shared a name. Short IDs distinguished entries and previews exposed the five launch actions. | [Search](library.md), [actions](../../tests/data/library.test.mjs) |

## Detach and resume

| ID | Observed result | Evidence |
| --- | --- | --- |
| R1 | D committed the frozen frame and released the worker and lock, even with a blocked terminal. | [Stalled output](timing.md), [launcher exercise](candidate.md) |
| R2 | Reopening through the other name or a unique ID restored the first picture, memory and play time with neutral input at 1×. | [Resume](../../tests/data/storage/resume.test.mjs), [launcher exercise](candidate.md), [GBA traces](gba.md) |
| R3 | Paused startup consumed the first wake press. Menu and detach worked without advancing the frame. | [Input tests](../../tests/terminal/input.test.mjs), [pane exercise](terminals.md) |
| R4 | Blur during an 11 × 4 resize cleared buttons and speed. Every pause had to clear before play could continue. Sleep time was excluded. | [Terminal matrix](terminals.md), [lifecycle](../../tests/runtime/lifecycle.test.mjs) |
| R5 | Each minute of active play produced 12 autosaves. Focus and exit saves took priority over stale pending work. | [Timing](timing.md), [writer](../../tests/data/storage/writer.test.mjs), [lifecycle](../../tests/runtime/lifecycle.test.mjs) |
| R6 | The cartridge clock tracked elapsed time through a gap, a detach and accelerated play. | [Clock traces](gba.md), [clock tests](../../tests/systems/clock.test.mjs) |
| R7 | A missing target opened Locate. Broken data and missing builds led to recovery and setup without launching a substitute. | [Launch tests](../../tests/app/launch.test.mjs), [launcher exercise](candidate.md) |

## Keeping progress safe

| ID | Observed result | Evidence |
| --- | --- | --- |
| S1 | Interrupted writes reopened a complete position with matching picture, flash and clock, or reported no first save. The predecessor remained available. | [Crash matrix](storage.md) |
| S2 | Current and legacy contenders failed to evict a live owner. A fresh process could reopen after a crash. | [Ownership](storage.md), [locks](../../tests/data/lock.test.mjs) |
| S3 | Missing, corrupt, mismatched and incompatible checkpoints blocked blind restore and a blank start over surviving data. | [Recovery](../../tests/data/storage/recovery.test.mjs), [compatibility](upgrade.md) |
| S4 | Unknown ownership, ambiguous memory and missing clock data restricted a file to preservation or cancellation. | [Cartridge tests](gba.md), [copy tests](../../tests/data/storage/portable.test.mjs) |
| S5 | A restore that reported success with different bytes failed before play resumed. | [GBA traces](gba.md) |
| S6 | A failed save held the frame and lock. Retry, verified copy, return and confirmed exit were tested. | [Failure paths](../../tests/data/storage/save-failure.test.mjs), [disk full](storage.md) |
| S7 | A failed catalog write warned separately from saving. Verified paths remained usable and repair respected hidden entries. | [Catalog failure](library.md), [launch](../../tests/app/launch.test.mjs) |
| S8 | An archived player’s saves and preferences migrated. Old filters were dropped. Rollback against a copy preserved newer progress. | [Upgrade](upgrade.md), [v1 reader](../../tests/data/upgrade/v1.test.mjs) |
| S9 | Losing both indexes stopped cleanup and replay. Locked copies and undo survived recovery. | [Index loss](storage.md), [retention](../../tests/data/storage/retention.test.mjs) |
| S10 | Two processes kept independent games. Delayed updates did not replace the newest launch target. | [Catalog ordering](../../tests/data/catalog.test.mjs), [concurrency](library.md) |
| S11 | A verified cartridge trial used a copy. Cancel left the original intact. An adopted game accepted another write and reopened. | [Cartridge recovery](gba.md) |
| S12 | Interrupted conversions retried without replacing newer progress. Conflicts preserved both originals. | [Retry paths](upgrade.md) |

## Slots and backups

| ID | Observed result | Evidence |
| --- | --- | --- |
| M1 | Three named slots retained independent timestamps, pictures and locks through autosaves and a restart. | [Slots](../../tests/data/storage/slots.test.mjs) |
| M2 | Unlock, delete and replace were separate decisions. A stale dialog could not change a slot. | [Slot decisions](../../tests/data/storage/slots.test.mjs), [retention](storage.md) |
| M3 | Load protected the frozen position. A failed second load kept the earlier undo point through recovery. | [Load tests](../../tests/data/storage/slots.test.mjs), [journal recovery](storage.md) |
| M4 | Import checked the game and kept a backup. Export verified the copy and refused occupied destinations. Clock-dependent recovery required a full checkpoint. | [Copy tests](../../tests/data/storage/portable.test.mjs), [GBA traces](gba.md) |
| M5 | Undo after detach restored the upper flash bank, clock, latch and exact picture. Injected failures left both positions recoverable. | [Undo tests](../../tests/data/storage/slots.test.mjs) |

## Controls

| ID | Observed result | Evidence |
| --- | --- | --- |
| K1 | The game recorded taps followed by release samples. Consecutive taps, simultaneous holds and repeats matched expectations. | [Keypad traces](timing.md), [controls](../../tests/ui/controls.test.mjs) |
| K2 | A 5 ms Space hold advanced 20 ms of game time. Pausing, resizing, switching and detaching cleared speed and held inputs. | [Speed traces](timing.md), [lifecycle](../../tests/runtime/lifecycle.test.mjs) |
| K3 | Pause stopped play. Search and Esc navigated the menu while other pause causes remained in force. | [Pause tests](../../tests/terminal/input.test.mjs), [menu exercise](terminals.md) |
| K4 | Paste, captured keys and held opening presses stayed out of gameplay. Hidden controls could not confirm actions. | [Focus tests](../../tests/terminal/input.test.mjs) |
| K5 | Remapping offered swap or cancel, kept menu access and showed A and L together on the test pad. | [Bindings](../../tests/ui/bindings.test.mjs), [pad exercise](terminals.md) |
| K6 | A terminal without releases showed the repeat notice. Each hold expired independently after 150 ms. The optional toggle ignored repeats. | [Fallback input](timing.md), [terminal matrix](terminals.md) |

## Picture, sound and settings

| ID | Observed result | Evidence |
| --- | --- | --- |
| V1 | Sharp, Fit and original colors were the defaults. The decoded image preserved the full 240 × 160 source. | [Display tests](../../tests/terminal/display.test.mjs), [pixel checks](display.md) |
| V2 | Fit, Fill and Integer produced the expected rectangles. Missing or insufficient pixel space gave an explained fallback. | [Sizing](display.md), [geometry tests](../../tests/terminal/display.test.mjs) |
| V3 | H reclaimed the status row. A hidden row used bounded feedback without changing the picture size. | [Output sizes](display.md), [feedback](../../tests/ui/ui.test.mjs) |
| V4 | Resizing and changing pixel density at a fixed cell count refreshed dimensions. Reattachment rechecked capabilities and discarded stale replies. | [Reattachment](terminals.md), [pane tests](../../tests/terminal/pane.test.mjs) |
| V5 | Oversized Sixel used Blocks with a retry option. A forced Blocks resume emitted no Kitty upload. | [Fallback](display.md) |
| V6 | Compact text captures kept focus and actions readable with long names. Clipped confirmation text prevented approval. | [OpenTUI captures](../../tests/ui/ui.test.mjs) |
| V7 | Sharp, Fast and Blocks produced distinct outputs. Smoothing changed the expected diagonal corners only when enabled. | [Decoded transfers](display.md), [smoothing tests](../../tests/terminal/scale2x.test.mjs) |
| H1 | Stereo playback reached Core Audio. Tests checked 60% at startup, mute and ten-point changes. The reference run left system volume unchanged. | [Audio tests](../../tests/runtime/sound.test.mjs), [reference output](audio.md) |
| H2 | Old markers including partial samples disappeared across transitions. Tests covered accelerated playback and optional silence. Device changes were injected. | [Stereo transitions](audio.md) |
| H3 | A failed reopen kept the game running silently. M retried with a fresh stream and the existing volume. | [Recovery](audio.md), [control tests](../../tests/runtime/sound.test.mjs) |
| C1 | Renaming a game preserved its overrides. Reset removed only the selected field. Settings used the current picture dimensions. | [Settings tests](../../tests/data/settings.test.mjs), [pane exercise](terminals.md) |
| C2 | Per-field precedence worked across six layers. Fallbacks and active fast-forward stayed out of the stored settings. | [Resolution tests](../../tests/data/settings.test.mjs) |
| C3 | Invalid controls prompted a choice. Temporary mute preserved the bad file and reset backed it up byte for byte. Invalid config checks failed. | [Settings exercise](terminals.md), [CLI](../../tests/app/cli.test.mjs) |

## Installation and diagnostics

| ID | Observed result | Evidence |
| --- | --- | --- |
| D1 | **Open.** A source build and failed-update recovery passed on a provisioned Mac. The first installation on a clean Mac remains unverified. | [Installation rehearsal](upgrade.md), [build checks](../../tests/build/build.test.mjs) |
| D2 | Help, list, doctor and configuration commands worked during play and under redirection without taking the lock. | [Launcher exercise](candidate.md), [commands](../../tests/app/cli.test.mjs) |
| D3 | JSON inspection checked versioned output, safe fields and separate diagnostics, including a missing or broken core. | [CLI tests](../../tests/app/cli.test.mjs), [probe tests](../../tests/app/doctor.test.mjs) |
| D4 | The installed game, library, demo, settings and resume flows ran with network access denied. Initial dependency acquisition can use the network. | [Isolated checks](../../scripts/verify-release.mjs), [launcher exercise](candidate.md) |
| D5 | Handled exits restored terminal attributes and released workers. Abrupt exits reopened verified progress. An unreadable output channel can prevent final screen cleanup. | [Terminal matrix](terminals.md), [stalls](timing.md), [crashes](storage.md) |
| D6 | Setup showed measured build, save, terminal and audio results with fixes. Esc returned to the caller. | [Diagnostics](../../tests/app/doctor.test.mjs), [setup screen](../../tests/ui/ui.test.mjs) |
| D7 | A missing bridge left menus and diagnostics usable. Explicit play failed and automatic resume opened setup without changing saves. | [Missing-core exercise](candidate.md) |

## Release checks

| ID | Observed result | Evidence |
| --- | --- | --- |
| T1 | 198 process kills across first save, later save and undo each had two reopens. Real APFS exhaustion preserved the prior save. Corruption and writer races were tested separately. | [Failure matrix](storage.md), [recovery](../../tests/data/storage/recovery.test.mjs) |
| T2 | Reopened pictures, inputs and memory matched uninterrupted play for no battery, two EEPROM sizes, SRAM, both flash sizes, both large banks and clock changes. | [Cartridge matrix](gba.md) |
| T3 | Ten buttons at 17 offsets, each with a 5 ms tap and a release, produced 340 matching readings. | [Keypad sweep](timing.md) |
| T4 | Independent 60-second runs counted 3,589 and 14,360 frames. Both were within 0.02% of target. | [Final measurements](#final-measurements), [method](timing.md) |
| T5 | A solo 1× run consumed 117,969,693 stereo pairs in 1,800.086 seconds after priming with zero underruns or drops. The callback recorded onset, depth and drift. | [Reference run](audio.md) |
| T6 | A blocked output still advanced 425 frames and consumed 354,419 stereo pairs. Recovery showed a new picture, preserved taps and detached at frame 472. | [Final measurements](#final-measurements), [stall assertions](../../tests/fixtures/stall-pty.py) |
| T7 | All 15 launch-to-resume combinations passed at 209 × 56, 80 × 24 and 64 × 20 cells. Three real terminals and two local simulations covered Kitty, Sixel and Blocks. | [Terminal matrix](terminals.md), [zoom and retry](display.md) |
| T8 | Each launcher browsed 1,000 generated titles without starting a game. Hide and re-add restored the same progress. | [Library exercise](library.md) |
| T9 | OpenTUI and headless replays agreed on 12 pictures, GBA input, ID, SRAM and stereo across two system changes. | [Replay](host.md) |
| T10 | **Open.** Demo, local play, detach, both launchers, a new save, rollback on a copy and rejection of incompatible state passed. This Mac already had the compiler and build inputs. | [Upgrade and rollback](upgrade.md) |
| T11 | Before rounding, a 1,200 × 720 pane yielded 1,032 × 688 Fit, 1,200 × 688 Fill and 960 × 640 Integer. Hiding the row yielded 1,080 × 720 Fit. | [Geometry](display.md) |
| T12 | A verified standalone cartridge survived another write and reopen. Wrong-game, uncertain and incomplete clock cases were refused. Cancel preserved originals. | [Cartridge trials](gba.md) |
| T13 | The delayed run handled 100 Space holds. Scripted checks covered short taps, blur, the 150 ms timeout and toggle mode. | [Final measurements](#final-measurements), [input timing](timing.md) |
| T14 | Stale stereo markers disappeared from both channels after partial blocks and queued output. Four injected notifications exercised the registered listener on live streams. | [Marker results](audio.md), [transition tests](../../tests/runtime/sound.test.mjs) |
| T15 | The decoder matched all 38,400 whole-scale squares, every fractional Sharp pixel and the unchanged Fast source. Blocks preserved native foreground and background colors. | [Decoded pictures](display.md) |
| T16 | The private 320 × 240 console ran 306 interactive frames at 60 Hz with 153,000 stereo pairs at 30 kHz. Padding, repeated frames, aspect changes and unavailable actions passed. | [Host exercise](host.md) |
| T17 | 10,000 fixed-size autosaves retained the locked copy. Sampled logical size peaked at 6,308 bytes against the fixture’s 870,304-byte bound. | [Storage pressure](storage.md) |
| T18 | Both migration paths survived nine interruption boundaries and two retries. Newer play stayed intact and conflicting originals were preserved. | [Migration exercise](upgrade.md), [legacy tests](../../tests/data/upgrade/legacy.test.mjs) |
