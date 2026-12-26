# GBA baseline before moving files

The first Milestone 1 merge is the reference for the GBA player before the file moves. Use the two earlier writers to create real save fixtures. **Keep the [release hold](release.md) in place.** A successful rehearsal with cached build inputs does not verify a first installation on a clean Mac.

## Which version wrote a save?

| Source | Commit | Git tree |
| --- | --- | --- |
| Flat version 1 | `93782b61f4d8bbf9ed053a74699d96744f434d23` | `e329b95aed138c4f7f3c52cafa8aa0e0e57abe3e` |
| Three manual slots | `e75ec539aab16c718b8a94acbe549ba86bb66b87` | `3546655f2e5198bff3f2ddf497139325b78a85e3` |
| [Integrated player](https://github.com/nafisk/Tames/pull/109) | `bb0412d6d43ad405df38b266de21fab25cd258d8` | `8cbe1dfc45fd80505e3c8b047866cb4dd260fc39` |

Only `fixtures/host-pty.py` and `kitty-pty.py` differ between the three-slot source and the integration tree. Their native inputs and player code are identical.

Run `node scripts/history.mjs` in a full clone. It prints the two reachable writer commits and their trees as JSON. A squash of the three-slot writer is usable only if its entire source tree matches. The flat writer must be the original ancestor. The check reads both archives without a network fetch, checkout or installation. Stop on a missing archive. Never generate an old save with the current player.

In disposable Git repositories, a commit created with `git commit-tree` from the three-slot tree and flat parent resolved to the new commit. A branch ending at the flat version, an unrelated root with the correct three-slot tree, a local replacement ref, a history with missing blobs and a shallow clone all failed.

### Native identity

Both writers use mGBA `0756cfb071bf1031b60777cfa02efa360a015c32`. The [flat writer](baseline.md) records only this revision in `game.build`. Its private restore patch includes saved cartridge data. A version 1 save made with the archived player reopened with the same picture, frame 24 and cartridge bytes. Do not infer clock compatibility from that revision.

The three-slot player reports the following values from the compiled library. The fingerprint covers adapter, upstream revision, patch, ABI, serialization and options in that order.

| Field | Value |
| --- | --- |
| Adapter | `mgba` |
| ABI | 3 |
| Serialization | 11 |
| Patch | `dab354b21956a6f5ec3f4db58730a6b5d594597239056138de5869285fb7144c` |
| Options | `2e53f3be5651c8c897c0f90982990aa4b771ce2ce5b96effdb612d7a4ddf14e5` |
| Fingerprint | `8d97d2147564111db91b53c859ad4af3b2a6c47150274da094ee7737f6a52a8d` |

## What must survive the move?

The integrated source contains 233 tracked files, including 86 at the root. Of these, 47 are root test suites. The install suite runs separately. The original `test.mjs` is a smoke test. Preserve the nine root paths below when moving the original files.

| Purpose | Root paths |
| --- | --- |
| Launch and native build | `terminal.mjs`, `build-core.sh` |
| Pinned runtime and packages | `.node-version`, `package.json`, `package-lock.json` |
| Project files | `.gitignore`, `BACKLOG.md`, `README.md`, `ROADMAP.md` |

Both `.native/bin/tames` and `.native/bin/termgba` pointed to `../../terminal.mjs`. Running either from outside the checkout produced identical bytes for each command. These commands left the private data directory absent.

| Command | Observed output |
| --- | --- |
| `--help` | SHA-256 `7ae2f32e46eee8dcbace82f816f1018b4ff4626ffae644a91d96cc1aeb240ef2`. Includes Z/X for A/B, A/S for L/R, Space for 4× and Ctrl+D for detach. |
| `list --json` | `{"version":1,"games":[]}` |
| `doctor --json` | Version 1, ready mGBA `0756cfb071bf`, ABI 3, serialization 11, new storage and audio available. Graphics, pixels, focus and key releases were untested outside a terminal. |

## How to repeat the baseline

On 2026-12-26 the reference Mac ran arm64 macOS 27.2.1, Apple Clang 21.0.0, SDK 27.3, CMake 4.4.5, Git 2.56.1, Node 26.13.0, npm 11.20.0, OpenTUI 0.9.19 and Python 3.11.0. The history command lives in the newer checkout. For the following steps use a separate full clone at the integration commit. Keep the pinned mGBA checkout and locked packages available locally. Run the checks separately, with a private home and cache access. Keep other player processes closed during the legacy owner tests.

~~~sh
set -eu
test "$(git rev-parse HEAD)" = bb0412d6d43ad405df38b266de21fab25cd258d8
test -z "$(git status --porcelain)"
test "$(git rev-parse --is-shallow-repository)" = false
(
  umask 077
  scratch="$(mktemp -d)"
  trap 'rm -rf -- "$scratch"' EXIT
  mkdir -p "$scratch/home/Developer"
  core="$HOME/Developer/termgba-mgba"
  test "$(git -C "$core" rev-parse HEAD)" = 0756cfb071bf1031b60777cfa02efa360a015c32
  ln -s "$core" "$scratch/home/Developer/termgba-mgba"
  export npm_config_cache="${npm_config_cache:-$HOME/.npm}" npm_config_offline=true
  export HOME="$scratch/home" TMPDIR="$scratch"
  export TAMES_HOME="$HOME/data" TERMGBA_HOME="$HOME/data"
  export SDKROOT="$(xcrun --sdk macosx --show-sdk-path)"
  npm ci --offline --ignore-scripts --no-audit --no-fund
  npm run build
  npm run core
  bin="$PWD/.native/bin"
  for cmd in tames termgba; do
    (cd "$scratch" && "$bin/$cmd" --help && "$bin/$cmd" doctor --json && "$bin/$cmd" list --json)
  done
  test ! -e "$TAMES_HOME"
  npm test
  npm run test:install
  npm run test:pcm
  npm run verify:release
)
~~~

## Results and limitations

| Check | Observed result |
| --- | --- |
| `npm run build` | Verified two OpenTUI screens covering 9,600 cells. |
| `npm run core` | Built ABI 3 and matched the fingerprint above. |
| `npm test` | The smoke check passed. All 97 serial and 412 remaining tests passed with no skips, including four legacy appearance values and further cartridge writes. |
| `npm run test:install` | The separate install test passed both launcher names, invalid inputs and an interrupted update. |
| `npm run test:pcm` | Ten 1,800-second simulated playback cases reported zero gaps or drops. The negative controls reproduced shortages. |
| `npm run verify:release` | Passed with networking denied in a second full clone. Rebuilt both commands, repeated all 509 tests, install and PCM, then ran the nine terminal cases and blocked-output check. |

Before integration the terminal driver could press a key when only the provisional library row had appeared. It now checks the loaded picture or missing-file action. A short PTY read also split two Home rows. Limiting reads to 50 bytes reproduced that assumption and verified the correction. One earlier serialized run failed during a concurrent diagnostic session without identifying an assertion. Keep those runs isolated.

The harness changes leave a player risk to test during the view and library work. A preview repaint can briefly reject a key even if the visible action stays the same. Test this on both text and graphics paths. Retain the guard against input reaching a different screen. The simulated terminals and offline audio checks do not establish physical audio routing, live Rex or Ghostty behavior or clean-Mac installation.
