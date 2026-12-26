# What to borrow for Tames

This is the evidence behind the [roadmap](../ROADMAP.md). Code links in the findings point to [the reviewed player](https://github.com/nafisk/Tames/tree/0b107bef9862b909ca48385d9d809a0468faee36). A finding describes that version. A target describes future work.

## Findings from the player

| Finding | How to reproduce with temporary data | Consequence |
| --- | --- | --- |
| Cartridge recovery is one-way | Run the original test program for 60 frames in a temporary directory. Save and close. Set aside the session JSON, leave the 32 KiB cartridge file in place, then open the same program for four frames and save. The fixture’s saved row changed from 58 to 2. | [The loader](https://github.com/nafisk/Tames/blob/0b107be/player.mjs#L23-L51) does not import a surviving battery file. A fresh session can overwrite it. Protect both files before implementing more save features. |
| Demos can take over resume | Save the test program, save the art preview in the same temporary directory, then attach with no argument. The preview wins. | [Every save updates one pointer](https://github.com/nafisk/Tames/blob/0b107be/player.mjs#L42-L52). Track the last real game independently. Keep explicit demo resume working. |
| A short press can vanish | With a fresh [playback clock](https://github.com/nafisk/Tames/blob/0b107be/playback.mjs#L9-L39) per trial, press X at each integer offset from 0 through 16 ms, release 5 ms later and advance another 32 ms. In 12 of 17 synthetic trials the game received no pressed frame. Z, S, Start and Left gave the same result. | The bindings pass the hardware register test, but one mask per interval can lose both edges. This deterministic stress test cannot estimate how often a person misses a tap. |
| The core is global | [Opening a second handle](https://github.com/nafisk/Tames/blob/0b107be/bridge.c#L83-L118) closes the first. [Dimensions and memory limits](https://github.com/nafisk/Tames/blob/0b107be/mgba.mjs#L20-L48) are fixed in several layers. | A library browser must read metadata without opening a second live game. Reject overlapping opens before exposing a generic adapter. |
| A stall can exhaust the sound buffer | The [scheduler](https://github.com/nafisk/Tames/blob/0b107be/playback.mjs#L9-L29) allows up to 150 ms of catch-up. The [PCM queue](https://github.com/nafisk/Tames/blob/0b107be/sound.c#L9-L75) holds 8,192 frames at 65,536 Hz, or 125 ms. | This is a capacity mismatch. Instrument drops and starvation before tuning. It does not by itself prove an audible glitch. |

**Since the review** [The guard](../src/diagnostics/player.mjs) now blocks the first failure. The [test](../tests/data/storage/resume.test.mjs) checks the save bytes, resume pointer and lock after all three launch paths. Automatic recovery remains on the roadmap.

Use `mkdtemp` or set `TAMES_HOME` to a fresh private directory for experiments. Never conduct missing-file or interruption tests in the normal save directory.

## Where a frame goes

Run `node --experimental-ffi tools/checks/measure.mjs` after building. The table records the original review. The player has since removed the recoloring and Midnight paths, so current runs omit the last row. The [measurement script](../tools/checks/measure.mjs) uses the original moving-stripe program for CPU and state work, then pans the original field through OpenTUI's test renderer. The scenes differ, so do not add the rows to estimate a frame time.

One Apple M1 Pro run with Node 26.13.0, 209 × 56 cells, 8 × 16 pixels per cell, Fit, 10 warm-up and 60 measured iterations per case. Times are milliseconds per operation.

| Operation | Median | 95th percentile |
| --- | ---: | ---: |
| Advance one game frame | 0.29 | 0.40 |
| Advance four frames | 1.12 | 1.39 |
| Encode a checkpoint in memory | 0.77 | 1.08 |
| Sharp | 2.71 | 3.25 |
| Sharp with Scale2x | 3.18 | 4.26 |
| Fast | 1.15 | 1.71 |
| Blocks | 11.99 | 14.62 |
| Midnight text | 53.93 | 76.20 |

The test excludes real terminal writes, GPU presentation, speaker playback, save-file flushes and real-game workloads. It measures preparation and headless drawing. Midnight alone exceeded a 33 ms display budget in this scene. Isolate expensive rendering from the clock, then profile quadrant sampling and per-cell drawing. Measure the live output path before considering any core change for speed.

## Choices that need evidence

| Decision | Why now | When to revisit |
| --- | --- | --- |
| Keep a pinned core behind a small adapter | The current build changes [mGBA's restore flags](https://github.com/libretro/mgba/blob/0756cfb071bf1031b60777cfa02efa360a015c32/src/platform/libretro/libretro.c#L2135-L2172). Switching to an arbitrary prebuilt core could change cartridge writes after resume. | Trial a second pinned adapter once the same restore and continued-write tests pass. Require a reason to support runtime core discovery. |
| Keep full-speed emulation independent of drawing | A fixed 60 Hz display target leaves about 16.7 ms for every frame. The former Midnight renderer missed that deadline. OpenTUI's transport cost also varies between local, remote and multiplexed terminals. | Raise presentation cadence on measured, capable connections. Drop stale pictures before sacrificing sound or slowing emulation. |
| Preserve direct launch and familiar keys | Changing Escape and D immediately would break detach muscle memory. A paused command menu provides room for new actions without more bare keys. | Test a safer optional preset after remapping, recovery and focus handling work. |
| Prefer a checkpoint to a background process | The player wants the game frozen between terminal sessions. Checkpoints survive a closed shell and a reboot. | Consider a server only if live handoff between simultaneous clients becomes a requirement. |

## Implementations worth studying

These are design precedents. No additional emulator is bundled or required.

| Implementation and primary evidence | Decision for Tames |
| --- | --- |
| [Libretro lifecycle](https://docs.libretro.com/development/cores/developing-cores/) and [test core](https://github.com/libretro/libretro-samples/blob/7c2ad112d7a5176de2191e473369668da8946b16/tests/test/libretro-test.c#L134-L166) | Keep a single owner for each core, negotiate audio and video timing, and prove geometry changes with a tiny fixture before trying another console. |
| [OpenEmu plugins](https://github.com/OpenEmu/OpenEmu#readme), [control mapping](https://github.com/OpenEmu/OpenEmu/wiki/User-guide:-Preferences:-Controls) and [ares GBA profile](https://github.com/ares-emulator/ares/blob/620acad1fa87ad7e04abc1994621e21932693064/desktop-ui/emulator/game-boy-advance.cpp) | Give the system its own button vocabulary, file policy and firmware requirements. Keep the terminal UI and library independent of the core. Register known adapters at build time. |
| [mGBA features](https://github.com/mgba-emu/mgba#features), [libretro mGBA options](https://docs.libretro.com/library/mgba/) and [game overrides](https://github.com/libretro/mgba/blob/0756cfb071bf1031b60777cfa02efa360a015c32/src/gba/overrides.c#L119-L126) | Keep the proven CPU and cartridge implementation. Test flash banks and the real-time clock together. Expose tested options such as solar input only for applicable games. |
| [VBA-M battery handling](https://github.com/visualboyadvance-m/visualboyadvance-m/blob/83b452feb832eeae11d71710903bb3c30cd8daea/src/qt/game-area.cpp#L688-L709), [Delta locked states](https://faq.deltaemulator.com/using-delta/save-states) and [PPSSPP undo and rewind](https://www.ppsspp.org/docs/settings/system/) | Separate battery recovery from exact resume. Preserve a previous generation, protect manual slots and add Undo Load before offering memory-heavy rewind. |
| [NanoBoyAdvance input cadence](https://github.com/nba-emu/NanoBoyAdvance/blob/master/src/platform/core/include/platform/emulator_thread.hh#L51-L64) and [mGBA polling](https://github.com/libretro/mgba/blob/0756cfb071bf1031b60777cfa02efa360a015c32/src/platform/libretro/libretro.c#L1537-L1593) | A cycle-level core can sample several times per frame. This adapter samples the pad once per run. Preserve brief taps at the frontend and test the resulting hardware register. |
| [RetroArch quick menu](https://docs.libretro.com/guides/quick-menu/), [overrides and remaps](https://docs.libretro.com/guides/overrides/) and [audio drift control](https://docs.libretro.com/development/cores/dynamic-rate-control/) | Add one paused menu, keep sparse game overrides, show where a value came from. Consider bounded resampling only if measurements show persistent audio clock drift. |
| [SameBoy frontends and tests](https://github.com/LIJI32/SameBoy#readme) and [mGBA hardware tests](https://github.com/mgba-emu/suite) | Test a deterministic core independently of terminal behavior. Compare against the pinned core's baseline before and after changes. Keep the existing original ROMs as the distribution-safe smoke tests. |
| [tuiba](https://github.com/Huseynteymurzade28/tuiba#readme), [termboy](https://github.com/roma-888/termboy#readme) and [opentui-gameboy](https://github.com/galdawave/opentui-gameboy#readme) | A searchable library, reusable game view and paused slot picker can fit inside a terminal. Start with explicit paths and recents. Make the entire game area available again on resume. |
| [rom](https://github.com/jhickner/rom#readme), [Ghostty features](https://ghostty.org/docs/features) and [OpenTUI image negotiation](https://opentui.com/docs/components/image/#rendering-protocol) | Preserve integer zoom, honest scaling information and a direct Blocks escape hatch. Detect graphics support separately from keyboard releases. Test tmux as a distinct environment. |
| [Kitty key events](https://sw.kovidgoyal.net/kitty/keyboard-protocol/), [OpenTUI keyboard dispatch](https://opentui.com/docs/core-concepts/keyboard/) and [Rex program resume](https://www.superlogical.com/rex/docs/build/program-resume) | Give the active screen first claim on keys. A terminal can lose focus during a chord. Release all held inputs on transitions. A future Rex resume hint is optional and cannot substitute for a saved checkpoint. |
| [Delta cheat entry](https://faq.deltaemulator.com/using-delta/cheat-codes), [RetroArch Apply Changes](https://docs.libretro.com/guides/cheat-codes/) and [the pinned cheat adapter](https://github.com/libretro/mgba/blob/0756cfb071bf1031b60777cfa02efa360a015c32/src/platform/libretro/libretro.c#L2174-L2210) | Name and validate groups per game. The core ignores the entry index and enabled flag. Rebuild the complete enabled list in order and restore a protected checkpoint to undo earlier writes. |
