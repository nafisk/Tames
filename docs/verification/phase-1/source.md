# Reproducing the three-handheld candidate

## 0.1.0 candidate, 28 December 2026

Use this revision for the [new decision](decision.md). The earlier freeze below records the original experiment. The public comparison commit is `7a4c2e6de0a53c2ee65bd2795d19248d21289132`. The tested GBA head `d7ede6823799c6a42170fdd4e6758b8149a023da` and this merge have the same tree, `f361e71e667b7969644225d6066bea152314c802`.

In a disposable full clone with the report on the current branch, run the following commands. They check the patch and staged tree before building. Each recipe uses 364 inputs. Running `node scripts/acceptance.mjs` should print the GBA digest `b2e3c2fe49627686798b3bd957fc0e51f760a9dbe96827031a251906013cdc33` before applying the patch and `b6ef8650cbbe2795666534907c42e22c0a499c64a6480cd2e529cbbcff78ad7f` afterward. Commit the staged change locally before running `npm run verify:release` on the candidate. Run each recipe separately to avoid overlapping legacy players.

```sh
set -e
patchfile="$(mktemp)"
sed -n '/^```patch$/,/^```$/p' docs/verification/phase-1/source.md | sed '1d;$d' > "$patchfile"
test "$(shasum -a 256 "$patchfile" | cut -d' ' -f1)" = d93db1de5bdcc69865cacd66cedbf910cc65f8d3043fb37aa6a0fec3ba80a188
git switch --detach 7a4c2e6de0a53c2ee65bd2795d19248d21289132
node scripts/acceptance.mjs
git apply --index --unidiff-zero "$patchfile"
test "$(git write-tree)" = d767f1ed3822a3949943d4150a246fb46b8d3d5e
node scripts/acceptance.mjs
```

```patch
diff --git a/README.md b/README.md
index c01ab2a..61a30bf 100644
--- a/README.md
+++ b/README.md
@@ -5 +5 @@
-Play Game Boy Advance games in your terminal on Apple silicon macOS or x64 Linux. Press <kbd>Ctrl</kbd> + <kbd>D</kbd> mid-game to save and get your shell back. Run `tames` in another terminal on the same computer to pick up at that exact moment.
+Play Game Boy Advance, Game Boy Color and Game Boy games in your terminal on an Apple silicon Mac. The experimental x64 Linux build supports Game Boy Advance. Press <kbd>Ctrl</kbd> + <kbd>D</kbd> mid-game to save and get your shell back. Run `tames` in another terminal on the same computer to pick up at that exact moment.
@@ -7 +7 @@ Play Game Boy Advance games in your terminal on Apple silicon macOS or x64 Linux
-[![Tames console picker with Game Boy Advance selected. Game Boy Color and Game Boy are marked Coming soon.](docs/screens/consoles.svg)](docs/screens/consoles.svg)
+[![Console picker in the earlier GBA preview](docs/screens/consoles.svg)](docs/screens/consoles.svg)
@@ -9 +9 @@ Play Game Boy Advance games in your terminal on Apple silicon macOS or x64 Linux
-Choose **Game Boy Advance** and press <kbd>Enter</kbd> to open your library. It's the only playable console in the public build.
+Choose **Select console**, highlight a handheld and press <kbd>Enter</kbd> to open its library. Each handheld keeps its own games and saves.
@@ -13 +13 @@ Choose **Game Boy Advance** and press <kbd>Enter</kbd> to open your library. It'
-For the GBA preview on an Apple silicon Mac, install the Xcode Command Line Tools and run the following commands. Homebrew builds the player from source.
+On an Apple silicon Mac, install the Xcode Command Line Tools and run the following commands. Homebrew builds the player from source.
@@ -30 +30 @@ When `tames doctor` reports **GBA build ready**, you can play offline. Try [Ghos
-🎮 Run `tames library` to add your first game. Your library starts empty. You can also [try the built-in demo](#try-it-without-a-game-file) without a game file.
+🎮 Run `tames` and open the library for your handheld. Your library starts empty. You can also [try the built-in demo](#try-it-without-a-game-file) without a game file.
@@ -32 +32 @@ When `tames doctor` reports **GBA build ready**, you can play offline. Try [Ghos
-1. Press <kbd>A</kbd> and drag a local `.gba` or `.zip` file into the terminal. You can also paste a path or a local `file://` link.
+1. Press <kbd>A</kbd> and drag a local file into the terminal. Use `.gba` for Game Boy Advance, `.gbc` for Game Boy Color or `.gb` for Game Boy. ZIP files containing a matching game work too. You can also paste a path or a local `file://` link.
@@ -73 +73 @@ Open **Saves** in Pause to browse the last five autosaves. Tames keeps one every
-| Keyboard | Game Boy Advance |
+| Keyboard | Handheld button |
@@ -77 +77 @@ Open **Saves** in Pause to browse the last five autosaves. Tames keeps one every
-| <kbd>A</kbd> / <kbd>S</kbd> | L / R shoulders |
+| <kbd>A</kbd> / <kbd>S</kbd> | L / R shoulders (GBA only) |
@@ -92 +92 @@ Stereo audio plays on the computer running Tames, even over SSH. If you lose sou
-The GBA draws at 240 × 160 pixels. Tames starts in **Fit**, which keeps the whole picture in its original proportions.
+The GBA draws at 240 × 160 pixels. Game Boy Color and Game Boy draw at 160 × 144. Tames starts in **Fit**, which keeps the whole picture in its original proportions.
diff --git a/scripts/verify-release.mjs b/scripts/verify-release.mjs
index 0cda4a4..ef02342 100644
--- a/scripts/verify-release.mjs
+++ b/scripts/verify-release.mjs
@@ -14 +14 @@ import {v2Registry} from '../src/systems/registry.mjs'
-export const expectedSystems = Object.freeze(['gba'])
+export const expectedSystems = Object.freeze(['gba','gbc','gb'])
diff --git a/src/systems/registry.mjs b/src/systems/registry.mjs
index cad60c5..ba02b21 100644
--- a/src/systems/registry.mjs
+++ b/src/systems/registry.mjs
@@ -242 +242,3 @@ function playerHandheld(profile) {
-export const v2Registry = createRegistry([playerGba])
+export const v2Registry = createRegistry(process.platform === 'darwin'
+  ? [playerGba, playerHandheld(gbc), playerHandheld(gb)]
+  : [playerGba])
```

## Original freeze

27 December 2026 · P127 · GBA, GBC and GB

**The public player still enables GBA only.** The local build adds Game Boy Color and Game Boy together. The checks used generated cartridges for importing, saving and switching. No games or activation flags ship with the report.

## What we ran

The host was an Apple M1 Pro with macOS 27.2.1 (26B131), Node v26.13.0, npm 11.20.0, Python 3.11.0, cmake version 4.4.5, Apple clang version 21.0.0 and git version 2.56.1. The isolated local clones used pinned mGBA inputs and cached packages. This host already had the build tools installed.

- **Public build.** The offline release command passed 1,325 tests across 87 files and the PCM stage. Nine installed checks passed, then the Settings driver exited unsuccessfully during overlapping launcher checks. Its isolated rerun on the same commit passed all 90 edits per renderer. The p95 was 16.37 ms for Kitty and 15.72 ms for Blocks. The original release run remains incomplete.
- **Local candidate.** The native probes identified the expected core on each profile. Layout and module checks passed, the registry agreed with the three-profile recipe and a GBA-only list was rejected. All 55 focused checks passed for display, controls, timing, audio and cartridge clocks. The three ordinary save tests reopened 17 cartridge configurations. Both installed launchers completed their switch circuits.
- **Before activation.** Complete the clean-build recipe on both builds, including the installed timing and terminal checks. Complete the device, storage and clean-host checks as well. This candidate remains ineligible for public activation.

The [inventory](../../../scripts/acceptance.mjs) contains 352 inputs per build. Only the registry and verifier default differ in that list. The guide is the third file in the patch. The [release plan](../../../scripts/release-plan.mjs) lists 16 installed commands on the GBA build and 25 for all three. Both inventories include 31 serial and 54 parallel suites, plus the build and installation suites. These are inventory counts. The results above identify the checks run.

To repeat the targeted candidate checks, run `node --experimental-ffi --test --test-concurrency=1 tests/terminal/display.test.mjs tests/runtime/metrics.test.mjs tests/systems/fixtures.test.mjs tests/runtime/handheld-audio.test.mjs tests/ui/handhelds.test.mjs tests/systems/gb-clock.test.mjs` and `python3 -B tests/fixtures/switch-pty.py` after building the local patch.

## Identities

Use the trees to compare reconstructed builds. The local commit is a test identifier kept outside the public history. All inventory, patch and input digests below use SHA-256. GBA uses ABI 4 and serialization 11. GB and GBC use ABI 4 and serialization 3. Keep the [GBA reference](../phase-0/source.md) for upgrade comparisons.

| Input | Identifier |
| --- | --- |
| GBA-only commit | `88afb4b7c5d6ccda884b9dee3cfce1f4e1c25498` |
| GBA-only tree | `5ecd5b57c0bdce66f3e08f2906af26b682eebf05` |
| GBA input inventory | `fe188d6e94b8987f5a55fe42463fa2338981cc731b57edc5d1041fa50cc7e9e0` |
| Local commit | `cd4d9316d83872ed019c153449d969bd15dfd3fc` |
| Local tree | `a06586c963aad9d471ff3f7b9397aaf6863bd116` |
| Three-system input inventory | `acafafe6c23424fec99a937cb33f69c6c18fc52b610c097027dc8dd03a71650f` |
| Activation patch below | `0918d4111c5c6d9c5e5f78fbe88576a6a5a9f6eb77a0533c22129fef52d2b5d6` |
| Full diff with three context lines | `32e4900df198f0fbd007125fc3b70dcdca23fadfc682313d4647e024ab80f001` |
| Dependency lock | `a14b6832892919bec0ed7b2ef22de3f8ed036eb518a5ee7662fbbbd654ba9731` |
| mGBA revision | `0756cfb071bf1031b60777cfa02efa360a015c32` |
| GBA adapter | `208a0c17c5d339ba4063fbeea73c999f0eb4eac5a3c6289628c0ab299d538341` |
| GBA native inputs | `eeecdd48fbe5fdf50f09c3b4ab1e54d568f060d1d28904f73975f64d179b8af7` |
| GBA patch | `161205df75c265c0a30a03fa09272036cfb7281183e10119ad27f324287d7bf4` |
| GBA build options | `7a3681f82ea525d2fffdf895d02d88bc379a37a820de6c389c86ed289963f9b0` |
| GB and GBC adapter | `0c1234063968ea6acc36d00088602a2e52b086e83a7040b9fb4b43421a13df48` |
| GB and GBC native inputs | `9760e807b0739bb39852d089db94adceb467d27589558d575caa5935fb71dd6f` |
| GB and GBC patch | `bc908ce1b5c36a692c86824d88a283ccea774b6bfa0b968adb6fc8650fadb482` |
| GB and GBC build options | `a83006c8239b0cd6205a4732fe134a647ecc48a0afde71fe44b0a4b980c84c12` |
| Audio ABI 3 inputs | `7851136f806614dd573ad787b3aa84f9039be59fa710100d6cbe56b22c72f179` |
| Compatibility fixture ABI 3 | `8d97d2147564111db91b53c859ad4af3b2a6c47150274da094ee7737f6a52a8d` |
| GBA generator | `312bf344231680df61b489944eb8b2a0c9183f9f29ec8157434b5bf23f08d011` |
| GB and GBC generator | `4b996cef203c4a3bb720ad6c0b013fcefcfe967542410bf6b066df080f7b321b` |

## Reproduce the two builds

Use an isolated full clone with the pinned inputs and a copy of this report saved outside the checkout. Set `report` to its absolute path. The first run checks the public base. The second run uses a detached local commit. Compare the tree and inventories before accepting results. Keep other Tames players closed during legacy migration checks.

```sh
set -eu
test -z "$(git status --porcelain)"
test "$(git rev-parse --is-shallow-repository)" = false
git switch --detach 88afb4b7c5d6ccda884b9dee3cfce1f4e1c25498
node scripts/acceptance.mjs
npm run verify:release
patchfile="$(mktemp)"
awk '/^```diff$/{copy=1; next} copy && /^```$/{exit} copy' "$report" > "$patchfile"
test "$(shasum -a 256 "$patchfile" | cut -d' ' -f1)" = 0918d4111c5c6d9c5e5f78fbe88576a6a5a9f6eb77a0533c22129fef52d2b5d6
git apply --unidiff-zero --index "$patchfile"
test "$(git write-tree)" = a06586c963aad9d471ff3f7b9397aaf6863bd116
git commit -m 'Rehearse the three approved handheld profiles locally'
node scripts/acceptance.mjs
npm run verify:release
```

## Activation patch

```diff
diff --git a/README.md b/README.md
index b4ad03774a0d107e4dde864cac1aa76d874cd6b0..d11ba01542058d2a020d3b7f14b6f3fc9efaa3c5 100644
--- a/README.md
+++ b/README.md
@@ -5 +5 @@
-Play Game Boy Advance games in a terminal on an Apple silicon Mac. Tames runs [mGBA](https://github.com/libretro/mgba) locally, draws through [OpenTUI](https://opentui.com/) and plays stereo audio through Core Audio. Your library starts empty. Choose **Select console**, **Game Boy Advance**, then **+ Add game** to import a local ROM. Detach with **Ctrl+D** and reopen the same game from another terminal.
+Play Game Boy Advance, Game Boy Color and Game Boy games in a terminal on an Apple silicon Mac. Tames runs [mGBA](https://github.com/libretro/mgba) locally, draws through [OpenTUI](https://opentui.com/) and plays stereo audio through Core Audio. Your library starts empty. Choose **Select console**, pick your handheld and use **+ Add game** to import a local ROM. Detach with **Ctrl+D** and reopen the same game from another terminal.
@@ -7 +7 @@ Play Game Boy Advance games in a terminal on an Apple silicon Mac. Tames runs [m
-**Source preview.** This build supports Game Boy Advance only. A first install on a clean Mac and live device checks still need verification. The [previous release report](docs/verification/release.md) covers the older player.
+**Source preview.** The three handhelds are playable. The other 14 consoles are illustrations only. The [previous release report](docs/verification/release.md) covers the older player.
@@ -51 +51 @@ Recovery verifies the copy and keeps the originals. If the copy stops early, rep
-The build verifies the pinned sources, build options and cached archive. It checks the GBA core (`.native/bridge.dylib`, ABI 4) and independent stereo output (`.native/audio.dylib`) before installing them together. A failed update leaves the previous pair in place. An incompatible state needs its matching build. If the core is unavailable, `npm run core -- --audio-probe` builds the independent audio and terminal checks.
+The build verifies the pinned sources, build options and cached archive. It checks both ABI 4 bridges (`.native/bridge.dylib` for GBA and `.native/gb-bridge.dylib` for GB and GBC) and stereo output (`.native/audio.dylib`) before installing them together. A failed update leaves the previous installation in place. An incompatible state needs its matching build. If the core is unavailable, `npm run core -- --audio-probe` builds the independent audio and terminal checks.
@@ -67,2 +67,2 @@ Press **Esc** to pause, save & return home to pick another game, or press **Ctrl
-| Z / X | GBA A / B |
-| A / S | Left / right shoulder |
+| Z / X | A / B |
+| A / S | Left / right shoulder on GBA only |
@@ -82,0 +83,2 @@ Press **Enter** on a file to preview it, then **Enter** again to add it or **Esc
+Use `.gba` for Game Boy Advance, `.gbc` for Game Boy Color and `.gb` for Game Boy. For a dual-mode cartridge, choose the extension for the system you want. Each console keeps its own progress, even when the game bytes match. The GB and GBC players support plain cartridges and the supported MBC1, MBC3 and MBC5 layouts. Clock-equipped MBC3 cartridges keep time between sessions.
+
@@ -91 +93 @@ The player pauses on focus loss and in panes under 12 columns or 5 rows. It clea
-Game audio starts at 60% and plays in stereo on the Mac running the emulator. Volume and mute are saved per game. These controls leave the system volume alone. Tames uses the Mac’s default output and starts a fresh stream when that device changes. Core Audio converts the rate reported by mGBA to the device rate. The GBA player can start with 50 ms of buffered audio. It aims for 75 ms while playing to cover scheduling delays. The queue holds at most 125 ms.
+Game audio starts at 60% and plays in stereo on the Mac running the emulator. Volume and mute are saved per game. These controls leave the system volume alone. Tames uses the Mac’s default output and starts a fresh stream when that device changes. Core Audio converts the rate reported by mGBA to the device rate. The player can start with 50 ms of buffered audio. It aims for 75 ms while playing to cover scheduling delays. The queue holds at most 125 ms.
@@ -97 +99 @@ Holding Space speeds up the audio along with the game, raising its pitch. Muting
-The [GBA screen](https://github.com/libretro/mgba/blob/0756cfb071bf1031b60777cfa02efa360a015c32/include/mgba/gba/interface.h#L19-L20) supplies 240 × 160 pixels. The player keeps all 38,400 samples on the graphics path. Enlarging them makes the picture bigger without inventing game detail. The status line shows the output size. **F** changes the shape and **H** reclaims the last row. These two choices are saved with the game.
+The [GBA screen](https://github.com/libretro/mgba/blob/0756cfb071bf1031b60777cfa02efa360a015c32/include/mgba/gba/interface.h#L19-L20) supplies 240 × 160 pixels. Game Boy and Game Boy Color supply 160 × 144 pixels at 10:9. The graphics path preserves each system's full frame. Enlarging them makes the picture bigger without inventing game detail. The status line shows the output size. **F** changes the shape and **H** reclaims the last row. These two choices are saved with the game.
@@ -99 +101 @@ The [GBA screen](https://github.com/libretro/mgba/blob/0756cfb071bf1031b60777cfa
-| Size | Behavior | Example with 209 × 56 cells at 8 × 16 px and the status bar hidden |
+| Size | Behavior | GBA example with 209 × 56 cells at 8 × 16 px and the status bar hidden |
@@ -101 +103 @@ The [GBA screen](https://github.com/libretro/mgba/blob/0756cfb071bf1031b60777cfa
-| Fit (default) | Largest complete 3:2 picture, centered to the nearest cell | 1,344 × 896 |
+| Fit (default) | Largest complete picture at the original aspect ratio, centered to the nearest cell | 1,344 × 896 |
@@ -108,3 +110,3 @@ The player uses [OpenTUI image negotiation](https://opentui.com/docs/components/
-- **P** switches [Scale2x](https://www.scale2x.it/algorithm) on or off. The filter smooths corners using nearby colors in a 480 × 320 intermediate frame. It can change letter shapes. It starts off, and the choice is saved per game. Look for **Scale2x** in the status bar when active. It applies in Sharp mode when both dimensions are enlarged and the terminal reports pixels.
-- **Fast** sends the original 240 × 160 picture for the terminal to scale. Try it over slow connections. The terminal may soften edges.
-- **Blocks** uses true-color Unicode cells. If graphics are unavailable, the player switches here automatically. OpenTUI also defaults to blocks inside tmux. For full detail in this mode, allow 240 columns by 80 game rows at a 2:1 cell ratio. Smaller panes approximate four quadrants with two colors per cell.
+- **P** switches [Scale2x](https://www.scale2x.it/algorithm) on or off. The filter smooths corners using nearby colors in an intermediate frame twice the width and height of the original. It can change letter shapes. It starts off, and the choice is saved per game. Look for **Scale2x** in the status bar when active. It applies in Sharp mode when both dimensions are enlarged and the terminal reports pixels.
+- **Fast** sends the native picture for the terminal to scale. Try it over slow connections. The terminal may soften edges.
+- **Blocks** uses true-color Unicode cells. If graphics are unavailable, the player switches here automatically. OpenTUI also defaults to blocks inside tmux. For full detail in this mode, allow 240 columns by 80 game rows for GBA or 160 by 72 for GB and GBC at a 2:1 cell ratio. Smaller panes approximate four quadrants with two colors per cell.
@@ -126 +128 @@ The session stops when detached. No background server is needed. The player save
-The default data directory is `~/Library/Application Support/termgba`. The ROM's SHA-256 digest identifies its files. Keep the ROM available. For a full backup, detach first and copy the entire directory. Set `TAMES_HOME` to use a different location. The older `TERMGBA_HOME` still works when `TAMES_HOME` is unset or empty.
+The default data directory is `~/Library/Application Support/termgba`. The console and the ROM's SHA-256 digest identify its files. Keep the ROM available. For a full backup, detach first and copy the entire directory. Set `TAMES_HOME` to use a different location. The older `TERMGBA_HOME` still works when `TAMES_HOME` is unset or empty.
diff --git a/scripts/verify-release.mjs b/scripts/verify-release.mjs
index 0cda4a470734fee4269f1afb7779ab45faa8e863..ef02342384c4c4db220a77e03ca2108b3d7f553a 100644
--- a/scripts/verify-release.mjs
+++ b/scripts/verify-release.mjs
@@ -14 +14 @@ import {v2Registry} from '../src/systems/registry.mjs'
-export const expectedSystems = Object.freeze(['gba'])
+export const expectedSystems = Object.freeze(['gba','gbc','gb'])
diff --git a/src/systems/registry.mjs b/src/systems/registry.mjs
index cad60c5136c5033f133184bf011c90aba27e05a5..4368629a7fe699e7bc0c98fd5f27b70a2a613f43 100644
--- a/src/systems/registry.mjs
+++ b/src/systems/registry.mjs
@@ -242 +242 @@ function playerHandheld(profile) {
-export const v2Registry = createRegistry([playerGba])
+export const v2Registry = createRegistry([playerGba, playerHandheld(gbc), playerHandheld(gb)])
```
