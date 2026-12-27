# Phase 0 source verification

27 December 2026 · P107 · GBA only

**The offline build passed.** The frozen commit is `d9551ac8098b16121eb8f35ea30b7f8137b6b9e3`. Keep this version for all Phase 0 runs. The clean Mac installation, terminal hardware and speaker checks still need their own evidence.

## Build identity

| Input | Value |
| --- | --- |
| Git tree | `5b6a00d567d13a09bf2b3fb25da7732233850596` |
| Release plan and 330 inputs, SHA-256 | `cdedb348445acd1ca46ea7fac636f0298299bb7741532580e7ac8045696f3311` |
| Dependency lock, SHA-256 | `a14b6832892919bec0ed7b2ef22de3f8ed036eb518a5ee7662fbbbd654ba9731` |
| mGBA | `0756cfb071bf1031b60777cfa02efa360a015c32`, ABI 4, serialization 11 |
| GBA adapter fingerprint | `208a0c17c5d339ba4063fbeea73c999f0eb4eac5a3c6289628c0ab299d538341` |
| Bridge patch | `161205df75c265c0a30a03fa09272036cfb7281183e10119ad27f324287d7bf4` |
| Native options | `7a3681f82ea525d2fffdf895d02d88bc379a37a820de6c389c86ed289963f9b0` |
| Audio ABI 3 inputs | `ad60012070a6a4ebcff0146e920f1f056a6ac3e6460ba36324011102b23a2b09` |
| Compatibility fixture, ABI 3 | `8d97d2147564111db91b53c859ad4af3b2a6c47150274da094ee7737f6a52a8d` |
| Phase 0 generator, SHA-256 | `312bf344231680df61b489944eb8b2a0c9183f9f29ec8157434b5bf23f08d011` |

The checkout used an Apple M1 Pro running macOS 27.2.1 (26B131), Node 26.13.0, npm 11.20.0, OpenTUI 0.9.19, Python 3.11.0, CMake 4.4.5 and Apple clang 21.0.0. A full clone had the pinned local mGBA source and cached npm packages available. The release command made another clean clone, denied network access for child commands and rebuilt the core. All game data came from generated fixtures in disposable homes.

## Results

- `npm run verify:release` checked 348 tracked text files. All 1,218 tests passed across 76 files with no missing, skipped, cancelled or failed tests. The 28 serial suites ran independently of the 46 parallel suites, with build and installation counted separately. The OpenTUI smoke test and both offline PCM checks also passed.
- `node scripts/inspect-content.mjs` checked the tracked tree and 10 native files on the two-ABI checkout. The release scan also passed after rebuilding both bridges. The installed bridge exports GBA functions and the separate audio library exports sound functions. The checked symbol sets did not overlap.
- Both names returned identical help, passive doctor and empty library results outside the install directory. Both reported the ABI 4 core ready. The 16 installed checks finished in 519,129 ms. Normal play advanced 3,591 frames in 60,128 ms and fast-forward advanced 14,360 in 60,107 ms. The release plan matched before and after the run.
- A separate rerun of `tests/app/host.test.mjs` passed all four tests. OpenTUI and headless replay matched across GBA, a private simulated console and GBA resume, including identities, buttons, memory and 12 pictures. The simulated profile used 320 × 240 at 60 Hz with 30 kHz stereo. It produced 153,000 pairs in 5,100 ms. The comparison covered row padding, repeated frames and a change of picture size.
- `python3 -B tests/fixtures/host-pty.py` matched the memory run, checked cancellation, confirmed return to Home and exit without checkpoints, and reopened the saved GBA position. It used a 100 × 32 text terminal for replay and 120 × 36 for the interactive checks. No personal games or live speaker were needed for parity.

Pre-freeze runs exposed launcher contention across test homes, old-format failure tests using the new runner and an early key after resize. The final run serialized the launcher cases, isolated the old runner and waited for the resized menu. No failed result was counted as a pass.

## Repeat the run

Use the [source setup](../../../README.md) and a full clone with the pinned inputs. Keep other Tames and TermGBA launchers closed during the legacy checks.

```sh
git checkout --detach d9551ac8098b16121eb8f35ea30b7f8137b6b9e3
node scripts/acceptance.mjs
npm run verify:release
```

The [inventory](../../../scripts/acceptance.mjs) prints the ordered [suite paths](../../../scripts/suites.mjs), driver arguments and individual input digests. The CLI, lifecycle and stall checks also exercise `inspection-pty.py`, `shutdown-pty.py` and `stall-pty.py`. The release command runs the following installed checks in order.

```sh
python3 -B tools/checks/kitty-pty.py
python3 -B tests/fixtures/host-pty.py
python3 -B tests/fixtures/pane-pty.py
python3 -B tests/fixtures/pane-pty.py --home
python3 -B tests/fixtures/pane-pty.py --library
python3 -B tests/fixtures/matrix-pty.py
python3 -B tests/fixtures/library-pty.py
python3 -B tests/fixtures/candidate-pty.py
python3 -B tests/fixtures/upgrade-pty.py
python3 -B tests/fixtures/settings-pty.py
python3 -B tests/fixtures/import-pty.py
python3 -B tests/fixtures/pane-pty.py --candidate-focus
python3 -B tests/fixtures/matrix-pty.py --candidate-focus
node --experimental-ffi tests/fixtures/phase-0.mjs
node --experimental-ffi tools/checks/measure.mjs --stall
node --experimental-ffi tools/checks/measure.mjs --play
```

### Separate hardware checks

The five commands below were excluded from automation. Run them only with the required terminal or audio output. Use the built checkout for these commands and build the PCM probes with `npm run test:pcm` first.

```sh
python3 -B tests/fixtures/matrix-pty.py --live
node --experimental-ffi tools/checks/measure.mjs --stall --device
.native/check-pcm --device
npm run test:audio
caffeinate -i npm run test:audio -- --endurance
```
