# Reproducing the v1 player

Use [93782b6](https://github.com/nafisk/Tames/commit/93782b61f4d8bbf9ed053a74699d96744f434d23) for historical save fixtures. It writes version 1 checkpoints with four possible appearance values and lets a saved demo become the resume target. A separate local experiment removes filters and saves only style zero. Generating fixtures from the published revision preserves all four cases.

## Generate fixtures for migration tests

From the current source tree, run `node --experimental-ffi --test tests/data/upgrade/v1.test.mjs`. Keep the pinned Tames commit in local Git history and the mGBA checkout in the location below. The first run builds a private copy of the old writer and bridge in `.native`. The generator uses only local Git objects. It creates each game and its saves inside a temporary directory and removes them after the test.

For each historical style the test compares a restored session with uninterrupted play. It checks the saved picture, the fixture's response to the next six inputs, the cartridge bytes after a new write and the result of reopening a second time.

## Reference environment

The reference run used macOS 27.2.1 on arm64, Node 26.13.0, npm 11.20.0, OpenTUI 0.9.19, Git 2.56.1, CMake 4.4.5, Apple Clang 21.0.0, macOS SDK 27.3 and Python 3.11.0. It reused installed JavaScript dependencies with the same lockfile and rebuilt the native bridge from pinned source.

[build-core.sh](../../build-core.sh) archives libretro/mGBA at `0756cfb071bf1031b60777cfa02efa360a015c32`. It changes the restore flags on `mCoreLoadStateNamed` from `SAVESTATE_RTC` to `SAVESTATE_SAVEDATA | SAVESTATE_RTC` in a private copy. That lets cartridge writes continue after restoring. The v1 file records only the upstream revision, so keep the patch information when checking compatibility.

The installed `~/.local/bin/tames` and `~/.local/bin/termgba` launchers resolved to the development checkout’s `terminal.mjs` through the current and legacy directory names. Both stayed in place. Run the checks directly in a separate checkout to keep the installed player and personal saves out of the test.

## Repeat the checks

Start at the root of a clean checkout of the pinned Tames revision with its locked dependencies already installed. The script expects the pinned mGBA checkout at `~/Developer/termgba-mgba`. It selects the Xcode SDK explicitly because the initial CMake configuration could not detect its version.

```sh
(
  set -eu
  test "$(git rev-parse HEAD)" = 93782b61f4d8bbf9ed053a74699d96744f434d23
  test -z "$(git status --porcelain)"
  source_dir="$HOME/Developer/termgba-mgba"
  test "$(git -C "$source_dir" rev-parse HEAD)" = 0756cfb071bf1031b60777cfa02efa360a015c32
  scratch="$(mktemp -d)"
  trap 'rm -rf -- "$scratch"' EXIT
  mkdir "$scratch/Developer"
  ln -s "$source_dir" "$scratch/Developer/termgba-mgba"
  export HOME="$scratch" TAMES_HOME="$scratch/data" TERMGBA_HOME="$scratch/data"
  export SDKROOT="$(xcrun --sdk macosx --show-sdk-path)"
  export npm_config_offline=true
  npm run core
  npm run build
  npm test
  npm run test:pcm
  python3 kitty-pty.py
  git ls-files
  git status --short
)
```

## Observed results

| Check | Evidence |
| --- | --- |
| Build | Built an arm64 bridge. Verified eight OpenTUI captures and 38,400 cells. |
| Player | Eight live views, bindings and resize checks passed. All 25 tests passed with zero skipped. |
| PCM | Left and right channels, gain, 4×, silence, prebuffer, overflow and index wrap passed offline. |
| Simulated Kitty | Decoded RGB at 1320 × 880, 1672 × 880, 1672 × 896 and 1280 × 768. Detach, checkpoint creation, lock cleanup and exit passed. |
| Repository | Inspected all 39 tracked paths and scanned the contents. No private games, saves, generated binaries or personal paths were present. The checkout remained clean. |

These results cover the v1 player with generated fixtures. A fresh installation, real terminal sessions and live audio endurance require separate checks.
