# Tames roadmap

**First promise** — Open a local game, play with responsive controls and sound, press **D**, and pick up at the same frame in another terminal. If anything fails, the last good save survives.

Keep mGBA for GBA emulation and OpenTUI for the interface. Extract a small reusable host while making GBA reliable. Prove the host with another system before expanding the list of cores. The [current player](README.md) already runs games, saves checkpoints, plays stereo audio and supports held Space for 4×. This document describes proposed work.

[Project comparisons, reproduced failures and timings](docs/RESEARCH.md) · [Proposed commands, menus and settings](docs/TERMINAL.md)

## Delivery order

| Milestone | What a player gains | Depends on |
| --- | --- | --- |
| 1. Protect progress | Safe detach, understandable recovery and continued in-game saves | Start here |
| 2. Separate the emulator from the terminal | Predictable core upgrades and input across systems | Storage compatibility tests from 1 |
| 3. Make play responsive | Reliable quick taps, steady sound, smooth scrolling and 4× | 2 |
| 4. Make it easy to start and configure | Home, pause menu, remapping and terminal diagnostics | Home and diagnostics can start after 1. Integrate with 2 and 3. |
| 5. Improve GBA play | Protected slots, Undo Load, tested cartridge behavior and optional filters | 1–4 |
| 6. Prove reuse and packaging | A repeatable install and evidence for a second system | Stable GBA baseline from 5 |
| 7. Add optional cheats | Named, validated groups and a protected backup for each game | Last feature, after the recovery gates |

## 1. Protect progress first

A **checkpoint** captures an exact moment and depends on a compatible core. A **cartridge save** stores the game's own saved progress. Losing one must never silently replace the other. The [failure reproduction](docs/RESEARCH.md#findings-from-the-player) uses the original test ROM.

**Shipped** [The missing-checkpoint guard](src/diagnostics/player.mjs) now stops a blank launch when a cartridge file survives. The [regression test](tests/data/storage/resume.test.mjs) covers direct launch and resume. Importing that file by itself remains future work.

1. **Prevent overwrite.** Before loading a state, validate its identity, sizes and compatible build. Preserve the previous resume target on failure. Keep test and art sessions out of the last real game pointer.
2. **Make a checkpoint one transaction.** In [src/data/session.mjs](src/data/session.mjs), take an OS-held single-writer lock per game. Store immutable generations containing core state, display frame and cartridge data. Record the system, ROM digest, core revision, local patch ID, state schema, relevant options, frame count, lengths and checksums. Flush all files before publishing the manifest, then update recents. Keep the previous good generation. Protect the original version 1 files until restore, readback and a subsequent in-game write succeed.
3. **Recover explicitly.** Offer a dated previous checkpoint, validated cartridge-only boot, backup export or cancel. Reject ambiguous file sizes or conflicting saves. Read back RAM after restore, even when the core reports success. The pinned [restore path](https://github.com/libretro/mgba/blob/0756cfb071bf1031b60777cfa02efa360a015c32/src/core/serialize.c#L562-L589) can log a savedata problem without failing the whole load. Preserve the [local restore change](build-core.sh) until an upstream replacement passes the same tests.

**Release check** — Interrupt each write in a temporary directory. Remove, truncate or swap one file. Simulate a full disk, a stale lock, conflicting processes and a changed core. Each attempt must keep a complete recoverable generation or leave the originals untouched. A failed detach pauses, silences audio and offers retry or export. A second opener cannot evict the first. Compare resumed RAM, image and next inputs against uninterrupted execution.

## 2. Give the host a small contract

Keep a registry of explicitly supported systems. The shared interface handles software video, stereo samples and logical buttons. Leave hardware-specific options in each adapter.

| Owner | Contract | First extraction |
| --- | --- | --- |
| System profile | File types, size bounds, logical buttons, default bindings, optional firmware and memory kinds | Move GBA constants out of [src/diagnostics/player.mjs](src/diagnostics/player.mjs), [src/runtime/playback.mjs](src/runtime/playback.mjs) and [src/terminal/display.mjs](src/terminal/display.mjs). |
| Core adapter | Open, report capabilities and build identity, step with a pad mask, copy video and PCM, read or write battery and clock data, optionally snapshot, restore, reset and close | Wrap [src/systems/mgba/mgba.mjs](src/systems/mgba/mgba.mjs) and [native/mgba/bridge.c](native/mgba/bridge.c). Reject a second live open. Keep the prior pixel format if negotiation fails. |
| Session runner | Exclusive ownership of the core, emulation time, input events, pause reasons and checkpoint boundaries | A single owner serializes native calls. Give workers immutable copies for storage and drawing. Native globals are shared by threads. Use process isolation if simultaneous games are ever needed. |
| Terminal and audio | Choose an output per attachment, display the latest frame, deliver PCM at the negotiated rate and route keys to one active screen | Keep OpenTUI in the frontend and Core Audio behind an output interface. A headless runner uses neither. |

A video frame has a sequence number, visible size, row stride, pixel format, pixel aspect and ownership lifetime. Validate maximum dimensions and pitch before copying. Honor duplicate frames and geometry changes. Keep the core's reported timing, available memory regions and serialization support explicit. Disable unavailable actions with a reason.

**Release check** — Run the existing GBA tests plus a synthetic adapter at 320 × 240, 60 Hz and 30 kHz with padded rows, repeated frames, changing aspect and no snapshot support. A failed open or unsupported format must leave the next open usable. No GBA-specific geometry or hotkey lookup belongs in the shared loop.

## 3. Keep controls and audio responsive during slow drawing

- **Input.** Queue button edges against emulation time. Deliver a game tap for at least one sampled frame when both edges arrive between ticks. Never latch Space. Keep arrows, X/Z for A/B, A/S for L/R, Enter/Backspace for Start/Select and held Space for 4×. Clear buttons and speed on blur, resize, pause and detach. Treat modifiers and repeats explicitly. Offer a toggle on terminals that cannot report releases.
- **Timing.** Use one monotonic clock at the core's reported rate, about 59.73 Hz for GBA. Separate the emulator from the [current 30 ms draw throttle](terminal.mjs). Snapshot at a frame boundary, then compress and write off the gameplay path. Coalesce redundant autosaves. Detach waits for the newest durable save.
- **Sound.** Count queued frames, dropped samples, underruns and time to first sound. Bound catch-up after stalls. Flush on pause and speed transitions, handle output changes and offer mute during fast-forward. Retain the current accelerated sound by default. Add small rate corrections only if long runs show drift.
- **Drawing.** Keep only the latest pending frame. Compare a 60 Hz local presentation target against the existing cadence using actual terminal writes. Test [OpenTUI file transport](https://opentui.com/docs/components/image/) on supported local connections with cleanup and fallback. Retain inline transfers for remote use. Replace per-frame color strings in Blocks and Midnight with reusable numeric buffers. Profile before moving work to C.

**Release check** — Pass a sweep of 5 ms taps and held chords through the game's keypad register. On the reference Mac, target 1× and 4× within 1% on the moving test ROM over 60 seconds each. During a 30-minute normal-speed run, target zero steady-state audio underruns after priming. Inject stalled writes, repeated resizes and 100 speed transitions. Track frame times, bytes, audio counters and input delay. A deliberately slow terminal may show fewer frames. Its queue must stay bounded and the game must return to 1× on release.

## 4. Make the terminal experience self-explanatory

Follow the [screen and command design](docs/TERMINAL.md). Keep direct launch and instant resume. With no history, show Open Game, Try Demo, Controls and Check Setup. Add a searchable session list, explicit paused resume, a **?** menu, remapping with conflict checks, and a diagnostic command usable before a core is installed. The focused screen owns input. Pasting a path or entering a name must never send gameplay shortcuts.

Use versioned, sparse settings. Show the effective value, its source and any temporary downgrade. Negotiate graphics, pixel measurements, key releases and audio independently on each attachment. Provide a command-line Blocks override even if the current screen is blank.

The source is always **240 × 160** on GBA. Preserve the largest complete 3:2 picture by default. Keep **Fill** for edge-to-edge stretching, **Integer** for chunky pixels and **H** to reclaim the status row. Report the actual output size and flag cell rounding when exact integer zoom cannot be placed. Keep smoothing optional. Increasing upload size cannot recover detail beyond the original samples.

Treat detach as checkpoint-and-exit. A live server adds no value to a game that should stay paused while away. Later, experiment with [Rex program resume](https://www.superlogical.com/rex/docs/build/program-resume) only with [explicit trust](https://www.superlogical.com/rex/docs/features/session-restore). Use a game ID and paused launch, clear the hint on intentional exit and keep ordinary shell resume independent.

**Release check** — Exercise 64 × 20, 80 × 24 and 209 × 56 panes, hidden HUD, zoom, split, reattach and a moved ROM. Cover Rex, Ghostty, tmux, a terminal without key releases and a slow remote connection. Keep recovery visible, never repeat a detach from held keys, and restore terminal modes on exit. Check that muted or unavailable audio does not block play.

## 5. Improve GBA play

1. **Cartridges and time.** Use original fixtures for 512-byte and 8 KiB EEPROM, 32 KiB SRAM, and 64 and 128 KiB flash. Exercise both flash banks. Test the real-time clock across sleep, detach, 4× and a system clock change. Wall-clock time must not accelerate with game speed. Preserve automatic game overrides.
2. **Manual saves.** Add named slots with timestamps, a captured frame, locking, and Undo Load. Keep autosaves separate. Preview a battery import before committing it. Offer an explicit export including any required clock data. Only add rewind if a bounded memory budget survives long play and branching after a rewind cannot overwrite a protected slot.
3. **Optional presentation.** Negotiate a short list of [mGBA options](https://github.com/libretro/mgba/blob/0756cfb071bf1031b60777cfa02efa360a015c32/src/platform/libretro/libretro_core_options.h). Test LCD color correction, alternating-frame blending and an audio low-pass filter independently. Keep original color, Sharp and unfiltered audio available. A solar control belongs only in games that use it.

**Release check** — Compare each save type before and after multiple reopens, including writes to both flash banks after restore. Verify locked slots survive autosave and Undo Load restores the prior frame and memory. Use an alternating-sprite fixture and small text to check filter behavior. Record any changes against the pinned core's hardware-test baseline.

## 6. Prove reuse and simplify installation

- Make the existing Apple silicon source build reproducible from a fresh checkout. Report the native bridge revision, patch and ABI at runtime. Run clean builds, headless tests, offline PCM and pseudo-terminal checks in CI. Keep original test programs and private game directories separate.
- Test GB and GBC through the same mGBA build with an original 160 × 144 fixture. Hide shoulder buttons for these profiles. Isolate saves by system, content and compatible core. Then use an independent adapter such as [SameBoy](https://github.com/LIJI32/SameBoy) in a development test to prove interchangeability. If the interface needs per-core special cases in the terminal, revise it before expanding.
- Evaluate a packaged Mac build with verified artifacts, source provenance, notices and a documented rollback. Decide on a project license and review redistribution terms before publishing bundles. Make Linux the next portability experiment by separating platform paths, dynamic-library loading and the audio backend. Keep the source build usable without a package service.

**Release check** — Install into an empty home, run the original demo, detach, update, and resume or recover from the previous version. An incompatible core must never receive another adapter's state. No new console is required for the first reliable GBA release.

## 7. Final feature — optional per-game cheats

Use disabled-by-default, named groups bound to the exact game digest. Validate device type, line count, lengths and syntax before touching the live game. Start with a small tested subset. Skip unsupported formats and code types that cannot be cleared reliably. Keep the feature local with no downloaded database.

The [pinned frontend](https://github.com/libretro/mgba/blob/0756cfb071bf1031b60777cfa02efa360a015c32/src/platform/libretro/libretro.c#L2174-L2210) ignores the index and enabled flag and returns no per-line result. Require a [parser that reports success](https://github.com/libretro/mgba/blob/0756cfb071bf1031b60777cfa02efa360a015c32/src/gba/cheats.c#L191-L247). On explicit Apply, pause and protect a known-good checkpoint and cartridge backup, then reset and replay the ordered active list. Roll back on failure. Display the active count. Disabling a code stops future writes. Restoring the backup undoes prior changes.

**Release check** — With an original test program, apply two independent entries, disable one, disable both, then restore the backup. Test multiline paste, invalid input, duplicate groups, restart, state load and switching games. Confirm inactive entries never run and no changes leak into another game.

## Scope boundaries

Defer arbitrary native plugins, online services, link play, cloud saves, hardware-rendered cores and neural upscaling. Revisit them only for a demonstrated use case after the local player passes its release checks. Ship each milestone independently and keep the [existing verification commands](README.md#build-and-verify) green throughout.
