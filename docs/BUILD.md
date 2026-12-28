# Build Tames

## Linux source build

The Linux adapter runs the public GBA player on x86-64 Linux with glibc. Use a local filesystem with advisory locks and atomic rename support, a kernel with `openat2` (5.6 or newer) and a mounted `/proc`. Run as your own user. Keep the checkout separate from any macOS build.

Use x64 Node.js 26.13.0, npm 11.20.0, Git, CMake, a C/C++ toolchain, GNU Make and binutils, Linux development headers and SDL2 development files (on Ubuntu, `libsdl2-dev`). Python 3 is needed only for the smoke test. From this checkout run the following commands.

```sh
npm ci --ignore-scripts &&
  npm run core &&
  .native/bin/tames doctor &&
  .native/bin/tames
```

The first build fetches the pinned mGBA revision into `~/Developer/termgba-mgba` if absent. It creates both commands under `.native/bin` without modifying the shell profile. The Linux shared objects use the same internal filenames as the Mac build. Use `.native/bin/tames --video blocks` for terminals without image support.

Run `python3 tests/fixtures/linux-pty.py` after building to check the SDL dummy device, storage and a generated game in a temporary directory. This check does not verify speakers. With no output device, play silently or retry sound with **M**. Keep Linux and Mac save folders separate. Legacy TermGBA upgrades and the unreleased GB and GBC builds remain Mac-only.

## macOS

## Install from source

Use an Apple silicon Mac with the Xcode Command Line Tools, arm64 Node.js 26.13.0, npm 11.20.0, CMake and Git with `clone --revision` support. The project pins the Node version in [`.node-version`](../.node-version) and OpenTUI in the [npm lockfile](../package-lock.json).

**Already use Tames or TermGBA?** [Back up your entire save folder](PROGRESS.md#update-or-roll-back) before launching a new version. Build in a fresh directory and keep your existing installation.

1. Open a terminal in the directory where you want to keep the checkout. Run the following commands together.

   ```sh
   git clone https://github.com/nafisk/Tames.git &&
     cd Tames &&
     npm ci --ignore-scripts &&
     npm run core &&
     ./.native/bin/tames doctor
   ```

   The build downloads [the pinned mGBA source](https://github.com/libretro/mgba/tree/0756cfb071bf1031b60777cfa02efa360a015c32) into `~/Developer/termgba-mgba` if missing. It compiles a separate copy in `.native`. Look for **GBA build ready**. If it fails, stop here and check [Setup problems](#setup-problems).

2. From the checkout, put the two launchers on the current shell's search path.

   ```sh
   export PATH="$PWD/.native/bin:$PATH" &&
     command -v tames termgba &&
     tames --test-rom
   ```

   Both paths should point into this checkout. A moving stripe confirms the emulator can display a frame. Press <kbd>Ctrl</kbd> + <kbd>D</kbd> to detach.

3. Run `tames library` to [add a game](../README.md#quick-start). For the Home screen, run `tames --menu`.

The export lasts for this shell. In a new terminal, repeat the export from the checkout or run `./.native/bin/tames` there. For a permanent shortcut, add the absolute path to the checkout's `.native/bin` directory to your shell's PATH. Both `tames` and `termgba` run [the same player](../terminal.mjs) and share saves and session locks.

## Install locally

After the source build, run the following in the checkout.

```sh
npm run install:local
export PATH="$HOME/.local/bin:$PATH"
tames doctor
```

Keep that PATH entry in your shell profile if needed. Check `type -a tames` when switching from another install. The installer stages the player under `~/.local/opt/tames`, verifies Node, OpenTUI and the emulator and links `~/.local/bin/tames`. You can move the checkout after installation.

On Apple silicon this downloads the official Node 26.13.0 archive into a temporary directory and checks its pinned SHA-256. For an offline install or `npm run test:local`, set `TAMES_NODE_ARCHIVE` to the absolute path of that archive and keep the npm cache from the source build. On Linux the copy uses your existing Node executable and still requires its system libraries.

Build a newer checkout and run the same install command to upgrade. From a checkout, run `npm run rollback:local` to swap the current and previous builds or `npm run uninstall:local` to remove the managed builds and launcher. These commands leave games, settings and saves alone. Rolling back the player cannot downgrade a save format. [Back up the data first](PROGRESS.md#update-or-roll-back).

## Homebrew preview

The [tap](https://github.com/nafisk/homebrew-tap) is reserved for the first approved release. Until then use the local installation above. The intended install command is `brew install nafisk/tap/tames`. A matching bottle skips compilation. The source recipe needs Xcode Command Line Tools and downloads CMake, the pinned Node and mGBA sources and lockfile dependencies.

Before switching, close Tames, back up your data and run `type -a tames`. Remove a local installation with `npm run uninstall:local` from the checkout. Remove an old checkout PATH entry yourself if you added one. Use `brew uninstall nafisk/tap/tames` for a Homebrew install. Each method keeps its own launcher and shares the Mac save directory. Never delete that directory to switch methods.

See [Release preparation](DISTRIBUTION.md#release-preparation) for the local rehearsal.

## Setup problems

- **Git rejects `--revision`.** Use a Git version whose `git clone -h` lists that option. Check `command -v git` in the shell that runs the build.
- **The build reports an unexpected mGBA revision.** It leaves the existing checkout alone. Preserve any work there before moving it aside. Run `npm run core` again to fetch the pinned revision. mGBA's license files remain in its checkout.
- **Graphics or input show as `untested`.** Run `tames doctor` directly in an idle foreground terminal. Piping the output or using `tames doctor --json` gives a passive report. If the core cannot build, `npm run core -- --audio-probe` builds just the terminal and audio probes.
- **The game looks blurry or uses blocks.** Try a supported terminal outside tmux. See [Display](../README.md#display) for shortcuts.

## How the player works

The build verifies the pinned sources, options and cached archive. It checks the GBA bridge (`.native/bridge.dylib`, ABI 4) and the stereo output (`.native/audio.dylib`) before installing them together. A failed build leaves the previous pair in place. The local mGBA build restores cartridge memory along with emulator state so in-game writes work immediately after reattaching.

[OpenTUI negotiates graphics](https://opentui.com/docs/components/image/#rendering-protocol) on each connection. The [GBA framebuffer](https://github.com/libretro/mgba/blob/0756cfb071bf1031b60777cfa02efa360a015c32/include/mgba/gba/interface.h#L19-L20) has 240 × 160 pixels. With 209 columns, 56 rows, 8 × 16 pixel cells and the status bar hidden, Fit draws at 1,344 × 896, Fill at 1,672 × 896 and Integer at 1,200 × 800. Integer falls back to Fit if the terminal cannot report pixels or the image won't fit at 1×.

- **Sharp** uses nearest-neighbor scaling and compresses Kitty uploads with zlib. Above 1.5 million output pixels it lets the terminal scale the native image to stay within the frame budget.
- **[Scale2x](https://www.scale2x.it/algorithm)** smooths corners in a 480 × 320 intermediate image. It can change letter shapes. It starts off and applies in Sharp mode when the terminal reports pixels and both dimensions grow.
- **Fast** sends the original image for terminal scaling. **Blocks** uses true-color Unicode. At a 2:1 cell aspect ratio, 240 columns and 80 game rows preserve full detail. Smaller panes approximate four quadrants with two colors per cell.

The player pauses on focus loss or below 12 columns or 5 rows. It clears held buttons on blur, resize and detach. Terminals without key releases rely on repeat events and a short timeout.

Game volume starts at 60%. Core Audio converts mGBA's sample rate to the default device rate. The player starts with 50 ms of audio, targets 75 ms and caps the queue at 125 ms. Fast-forward raises the pitch. Muting, pausing or detaching clears queued samples.

## Build and verify

Record `git rev-parse HEAD` before testing. To reproduce a build in a new clone, run `git switch --detach <revision>` with the recorded commit before installing dependencies. Stop all players before running the full checks.

For quick feedback on menu size, Pause, controls, key input and paths, run this selection after building the native libraries.

```sh
node --experimental-ffi --test --test-concurrency=2 \
  tests/ui/large-menu.test.mjs tests/ui/pause.test.mjs tests/ui/controls.test.mjs \
  tests/terminal/input.test.mjs tests/data/paths.test.mjs
```

Use the full suite before merging. It also exercises native publication, historical saves and crash recovery.

Tames uses Node's experimental FFI. From the installed checkout, run the automated checks with Python 3 available.

```sh
npm test &&
  npm run test:pcm &&
  python3 -B tools/checks/kitty-pty.py &&
  python3 -B tests/fixtures/candidate-pty.py &&
  python3 -B tests/fixtures/pane-pty.py
```

The Kitty check uses a temporary save directory, decodes actual frame uploads, checks color and placement through a resize, then verifies detach and lock release. To generate a standalone art preview, run `npm run build` and open `compare.html`. Only the terminal player runs ROMs.

**Audible test.** `npm run test:audio` sends a short 512 Hz tone to the Mac's output at 1% game volume. It measures playback at normal speed, during fast-forward and after mute. It does not record audio or open a game save.

### Release checks

Use a clean, full clone with the [v1 baseline](verification/baseline.md), local npm cache and pinned mGBA checkout. Run `node scripts/acceptance.mjs` to see the inputs, commands and hardware checks. Compare its final SHA-256 value with the one printed by `npm run verify:release`.

The release check creates a temporary clone and home directory. It uses macOS `sandbox-exec` to deny network access during the offline rebuild, tests, [upgrade rehearsal](verification/upgrade.md) and terminal walkthroughs. It stops at the first failed stage. Reproduce that step in a disposable checkout. The command doesn't publish a release.

See the [previous release report](verification/release.md), [terminal matrix](verification/terminals.md), [audio checks](verification/audio.md) and [storage checks](verification/storage.md) for separate verification procedures.
