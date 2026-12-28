# Tames

**Games for your Terminal**

Play Game Boy Advance games in a terminal on an Apple silicon Mac. Tames runs [mGBA](https://github.com/libretro/mgba) locally, draws through [OpenTUI](https://opentui.com/) and plays stereo audio through Core Audio. Your library starts empty. Choose **Select console**, **Game Boy Advance**, then **+ Add game** to import a local ROM. Detach with **Ctrl+D** and reopen the same game from another terminal.

**Source preview.** This build supports Game Boy Advance only. A first install on a clean Mac and live device checks still need verification. The [previous release report](docs/verification/release.md) covers the older player.

[Roadmap](ROADMAP.md) · [Research and benchmarks](docs/RESEARCH.md) · [Proposed terminal experience](docs/TERMINAL.md)

## Quick start

Use an Apple silicon Mac with the Xcode command line tools, arm64 Node.js 26.13.0, npm 11.20.0, CMake and Git with support for `clone --revision`. The tested toolchain uses Apple Clang 21, CMake 4.4.5 and Git 2.56.1. Use a local `.gba` file or a `.zip` containing a game you have permission to play. No commercial games, BIOS files or saves are included.

```sh
git clone https://github.com/nafisk/Tames.git
cd Tames
git rev-parse HEAD
npm ci --ignore-scripts
npm run core
./.native/bin/tames doctor
./.native/bin/termgba --test-rom
```

The original test program shows a moving stripe. Hold **X** to change its color or **Space** to accelerate. Press **Ctrl+D** to save and detach. Run `./terminal.mjs "/path/to/game.gba"` to play your own game.

The build creates two commands in this checkout. After checking the demo, put this directory first in your current shell. Existing launchers stay in place.

```sh
export PATH="$PWD/.native/bin:$PATH"
command -v tames termgba
```

Both commands use the same `terminal.mjs`, saves and session locks. Record the printed Git revision. To reproduce it in a fresh clone, run `git switch --detach <revision>` before installing dependencies. OpenTUI 0.9.19 and its platform library are pinned in the npm lockfile. Setup can download those packages and the pinned mGBA source. Gameplay works offline.

### Update or roll back

1. Stop older players first. Choose **Quit** at Home, press **Ctrl+D** in Tames or **D** in the original TermGBA. Keep the previous checkout and make an offline copy of the complete save directory, including any legacy files.
2. Build the new revision in a separate directory. Check its local commands before changing your PATH. For a rehearsal, set `TAMES_HOME` to a disposable copy of the data first. Run `npm run test:install` to test a clean checkout of HEAD using your local npm cache and mGBA source.
3. If the update fails, use the previous checkout's commands. Run older versions only on a separate, compatible copy of the saves. For v1, set `TERMGBA_HOME` to that same copy as well. Preserve the newer data and keep its directory out of reach of older players.

The first write upgrades the save folder to format 2. Keep the full backup if you need to go back. If an old session marker remains after all players have stopped, leave it in place. Run recovery in an interactive terminal with the original game and a new destination. Set `TAMES_HOME` to the old folder first if you use a custom location.

```sh
tames recover "/path/to/game.gba" "$HOME/Tames recovered"
TAMES_HOME="$HOME/Tames recovered" termgba --resume-paused
```

Recovery verifies the copy and keeps the originals. If the copy stops early, repeat the same recovery command from the original folder before using the destination. Use the recovered folder for subsequent sessions once verification succeeds. Both launcher names work for both steps.

The build verifies the pinned sources, build options and cached archive. It checks the GBA core (`.native/bridge.dylib`, ABI 4) and independent stereo output (`.native/audio.dylib`) before installing them together. A failed update leaves the previous pair in place. An incompatible state needs its matching build. If the core is unavailable, `npm run core -- --audio-probe` builds the independent audio and terminal checks.

## Play and resume

Run `tames doctor` for setup checks. On an idle foreground terminal it can measure the pane and test graphics and input. Use `tames doctor --json` for a passive report, or pipe the output to a file. Unmeasured features appear as `untested`.

```sh
tames "/path/to/game.gba"
```

Press **Esc** to pause, save & return home to pick another game, or press **Ctrl+D** (**⌘D** where forwarded by the terminal) to save the exact game state and return to your shell. Run `tames` to pick up a detached session, `tames --resume-paused` to open it paused or `tames --menu` to go Home. Each game keeps its own independent checkpoint.

| Keys | Action |
| --- | --- |
| Hold Space | 4× emulation. Release to return to 1×. |
| Arrow keys | D-pad |
| Z / X | GBA A / B |
| A / S | Left / right shoulder |
| Enter / Backspace | Start / Select |
| Esc (or F1 / ?) | Pause to resume, manage saves, restart or change settings. Press H while paused to save and return home. |
| Ctrl+D (or ⌘D) | Save and detach |
| F | Cycle Fit, Fill and Integer |
| H | Hide or restore the one-line status bar |
| G | Cycle Sharp, Fast and Blocks during a game |
| P | Toggle Scale2x smoothing in Sharp mode |
| M | Mute or restore game audio, or retry if the output device failed |
| − / + | Lower or raise game volume by 10 percentage points. The equals key works too. |

Use `tames --menu` for Home (**Select console**, **Settings**, **Quit**) and `tames library` for the Game Boy Advance list. Press **A** to add a game. Drag a ROM into the terminal or paste its local path or `file://` link. In Finder, select the file and press **Option+Command+C** to copy its path. To browse instead, press **Enter** on the empty prompt or **Down**. **Up** opens Places, **Tab** completes a path, and `cd ~/Games` changes folders. Choose a game inside a ZIP if prompted.

Press **Enter** on a file to preview it, then **Enter** again to add it or **Esc** to go back. Tames keeps a local copy and leaves your original alone.

In the list, **I** previews the highlighted folder. On a file or `../`, it previews the current directory. Review the list before adding. The last folder you imported from appears in Places for this console until you quit.

Use **S** to sort, **/** to filter and **Right** to see a game's saves. **R** removes a managed copy after confirmation. Your original and saved progress stay available. Add the same game again to reconnect its saves.

The player pauses on focus loss and in panes under 12 columns or 5 rows. It clears held buttons on blur, resize and detach. Rex and Ghostty support separate press and release events. Legacy terminal input uses a short timeout and depends on keyboard repeat. The player requires no external BIOS.

## Sound

Game audio starts at 60% and plays in stereo on the Mac running the emulator. Volume and mute are saved per game. These controls leave the system volume alone. Tames uses the Mac’s default output and starts a fresh stream when that device changes. Core Audio converts the rate reported by mGBA to the device rate. The GBA player can start with 50 ms of buffered audio. It aims for 75 ms while playing to cover scheduling delays. The queue holds at most 125 ms.

Holding Space speeds up the audio along with the game, raising its pitch. Muting, pausing and detaching discard queued samples. If sound cannot start, the game keeps running. Choose an available audio output on the Mac and press **M** to retry. A remote terminal shows the game but audio plays on the host.

## Display

The [GBA screen](https://github.com/libretro/mgba/blob/0756cfb071bf1031b60777cfa02efa360a015c32/include/mgba/gba/interface.h#L19-L20) supplies 240 × 160 pixels. The player keeps all 38,400 samples on the graphics path. Enlarging them makes the picture bigger without inventing game detail. The status line shows the output size. **F** changes the shape and **H** reclaims the last row. These two choices are saved with the game.

| Size | Behavior | Example with 209 × 56 cells at 8 × 16 px and the status bar hidden |
| --- | --- | --- |
| Fit (default) | Largest complete 3:2 picture, centered to the nearest cell | 1,344 × 896 |
| Fill | Stretch to every cell without cropping. Wide panes make sprites wider. | 1,672 × 896 |
| Integer | Largest whole-number zoom with padding inside whole cells. Uses Fit when pixel measurements are unavailable or the pane is too small for 1×. | 1,200 × 800 (5×) |

The player uses [OpenTUI image negotiation](https://opentui.com/docs/components/image/#rendering-protocol) on each connection. [Rex](https://www.superlogical.com/rex/docs/what-is-rex) uses libghostty and runs a persistent server. [Ghostty](https://ghostty.org/docs/features) supports Kitty graphics. The player relies on reported support and pane measurements, so the same save travels between terminals. The layout reflows on resize and when pixel measurements arrive. In a pane with Kitty graphics, menus automatically use larger pixel lettering from 160 columns by 44 rows. Smaller panes and labels outside the pixel font use your terminal font. Terminal font zoom still works independently.

- **Sharp** pre-scales with nearest-neighbor sampling to avoid [Ghostty's linear image filtering](https://github.com/ghostty-org/ghostty/blob/main/src/renderer/shaders/shaders.metal#L769-L780). Kitty uploads use zlib compression. Above 1.5 million destination pixels, the player sends the native image for terminal scaling and labels the size limit. This bounds each upload within OpenTUI's default frame budget.
- **P** switches [Scale2x](https://www.scale2x.it/algorithm) on or off. The filter smooths corners using nearby colors in a 480 × 320 intermediate frame. It can change letter shapes. It starts off, and the choice is saved per game. Look for **Scale2x** in the status bar when active. It applies in Sharp mode when both dimensions are enlarged and the terminal reports pixels.
- **Fast** sends the original 240 × 160 picture for the terminal to scale. Try it over slow connections. The terminal may soften edges.
- **Blocks** uses true-color Unicode cells. If graphics are unavailable, the player switches here automatically. OpenTUI also defaults to blocks inside tmux. For full detail in this mode, allow 240 columns by 80 game rows at a 2:1 cell ratio. Smaller panes approximate four quadrants with two colors per cell.

Games use their original colors, including older checkpoints. Press **G** twice from Sharp for text blocks, or start with `tames --video blocks --resume`.

## Try it without a game file

Each built-in keeps its own progress under `demos/`. Reopen it with the same flag. Running `tames` returns to your last personal game, even if it has the same bytes as the demo. With no personal history, Tames shows Home.

- `tames --preview` opens the original village and battle studies. V changes scenes. The clock and water animation demonstrate the controls.
- `tames --test-rom` runs a small original GBA program on mGBA. Hold Space to accelerate the moving stripe. Hold X to turn the stripe amber. Try detaching mid-screen and reopening with `tames --test-rom`.
- `npm run build` generates `compare.html`, a standalone preview of both scenes in original colors. Only the terminal player runs ROMs.

## Session storage

The session stops when detached. No background server is needed. The player saves locally on clean exit and focus loss and every five seconds of active play. Force termination may lose the last interval. Each checkpoint includes mGBA state, the picture, cartridge memory and applicable clock data. Preferences are separate. The player resumes at 1×.

The default data directory is `~/Library/Application Support/termgba`. The ROM's SHA-256 digest identifies its files. Keep the ROM available. For a full backup, detach first and copy the entire directory. Set `TAMES_HOME` to use a different location. The older `TERMGBA_HOME` still works when `TAMES_HOME` is unset or empty.

**Save slots** keeps four manual positions separate from automatic progress. Loading a slot protects the position you leave. **Undo Load** survives detach. **Restart…** opens the **Start fresh** confirmation. Confirming boots the game with its in-game saves intact. Use **Before Start fresh** to recover the prior position. Clock games require complete checkpoints. Recovery can inspect surviving files and copy them to a new folder. A loose `.srm` cannot establish the game identity. Keep it with its original files.

## Build and verify

Run `npm run verify:release` from a clean checkout to check the committed revision on an Apple silicon Mac. Finish the source installation first so the npm cache and pinned mGBA checkout are available. Use a full Git clone with the [v1 baseline](docs/verification/baseline.md), Python 3 and the macOS tools from the installation steps. Stop other players before running the checks.

The command creates a temporary local clone and home. It uses macOS `sandbox-exec` to deny network access for each command. It installs from the cache, rebuilds the core and runs the test files, installation checks, [upgrade and rollback](docs/verification/upgrade.md) and scripted terminal walkthroughs. It prints the tested commit and stops at the first failed stage. To investigate a failure, run the reported step in a disposable checkout. No release is published. The [live terminal matrix](docs/verification/terminals.md), [hardware audio](docs/verification/audio.md) and [extended storage tests](docs/verification/storage.md) need separate evidence.

Run `node scripts/acceptance.mjs` to see the test files, terminal commands, input digests and separate hardware checks. Compare its final SHA-256 value with the one printed by `verify:release`. The automated run checks every test file for skipped or cancelled tests and measures normal and fast-forward play for at least a minute each on the installed player. The automated checks build an isolated ABI 3 fixture for compatibility tests.

For upgrade tests, use the [v1 baseline and reproduction steps](docs/verification/baseline.md) to generate historical saves without touching personal progress.

Tames uses Node’s experimental FFI. After the quick start, run these checks from the repository root. The pseudo-terminal test needs Python 3.

```sh
npm run build
npm test
npm run test:pcm
python3 tools/checks/kitty-pty.py
python3 tests/fixtures/candidate-pty.py
python3 tests/fixtures/pane-pty.py
```

The core build fetches [libretro/mGBA](https://github.com/libretro/mgba/tree/0756cfb071bf1031b60777cfa02efa360a015c32) into `~/Developer/termgba-mgba` if missing. It builds an isolated source copy in `.native` and enables the savedata flag during restore so the cartridge save continues to reflect writes immediately after reattaching. The source checkout stays unmodified. mGBA's license files remain in the checkout. The local build and session data stay out of Git.

The Python check uses a private pseudo-terminal and temporary save directory. It decompresses the actual Kitty uploads, checks the test ROM's colors, verifies image placement through a resize, and confirms detach saves and releases the lock. It uses only the Python 3 standard library.

The moving stripe and preview are silent. Run `npm run test:audio` to send a short 512 Hz diagnostic tone to the Mac at 1% game volume. It counts frames consumed at normal speed, during fast-forward and after mute. It does not record audio or open a game save.

The [stereo checks](docs/verification/audio.md) cover device recovery, stale sound and a separate 30-minute endurance run.

See the [backlog](BACKLOG.md) for deferred work.
