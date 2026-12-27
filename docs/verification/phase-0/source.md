# Phase 0 source verification

27 December 2026 · P107 · GBA only

**The offline build passed.** The frozen commit is `4f35c835a421abab2d5be01b2295d24c16537c30`. Keep this version for all Phase 0 runs. Hardware and clean-install checks are separate gates. This revision supersedes the earlier freeze after repairs to menu startup and live audio scheduling.

## Build identity

| Input | Value |
| --- | --- |
| Git tree | `28e3d2efc7250130d7114701961408376e5add10` |
| Release plan and 330 inputs, SHA-256 | `72a0dc0b7c7d88c3530af97ae9fc705951ab237060e87645aa4dfe56d6bf3c72` |
| Dependency lock, SHA-256 | `a14b6832892919bec0ed7b2ef22de3f8ed036eb518a5ee7662fbbbd654ba9731` |
| mGBA | `0756cfb071bf1031b60777cfa02efa360a015c32`, ABI 4, serialization 11 |
| GBA adapter fingerprint | `208a0c17c5d339ba4063fbeea73c999f0eb4eac5a3c6289628c0ab299d538341` |
| Bridge patch | `161205df75c265c0a30a03fa09272036cfb7281183e10119ad27f324287d7bf4` |
| Native options | `7a3681f82ea525d2fffdf895d02d88bc379a37a820de6c389c86ed289963f9b0` |
| Audio ABI 3 inputs | `7851136f806614dd573ad787b3aa84f9039be59fa710100d6cbe56b22c72f179` |
| Compatibility fixture, ABI 3 | `8d97d2147564111db91b53c859ad4af3b2a6c47150274da094ee7737f6a52a8d` |
| Phase 0 generator, SHA-256 | `312bf344231680df61b489944eb8b2a0c9183f9f29ec8157434b5bf23f08d011` |

The checkout used an Apple M1 Pro running macOS 27.2.1 (26B131), Node 26.13.0, npm 11.20.0, OpenTUI 0.9.19, Python 3.11.0, CMake 4.4.5 and Apple clang 21.0.0. A full clone had the pinned local mGBA source and cached npm packages available. The release command made another clean clone, denied network access for child commands and rebuilt the core. All game data came from generated fixtures in disposable homes.

## Results

- `npm run verify:release` checked 354 tracked text files. All 1,221 tests passed across 76 files with no missing, skipped, cancelled or failed tests. The 28 serial suites ran independently of the 46 parallel suites, with build and installation counted separately. The OpenTUI smoke test and both offline PCM checks also passed.
- `node scripts/inspect-content.mjs` checked the tracked tree and 10 native files on the two-ABI checkout. The release scan also passed after rebuilding both bridges. The installed bridge exports GBA functions and the separate audio library exports sound functions. The checked symbol sets did not overlap.
- Both names returned identical help, passive doctor and empty library results outside the install directory. Both reported the ABI 4 core ready. The 16 installed checks finished in 508,641 ms. Normal play advanced 3,590 frames in 60,122 ms and fast-forward advanced 14,366 in 60,131 ms. The release plan matched before and after the run.
- A separate rerun of `tests/app/host.test.mjs` passed all four tests. OpenTUI and headless replay matched across GBA, a private simulated console and GBA resume, including identities, buttons, memory and 12 pictures. The simulated profile used 320 × 240 at 60 Hz with 30 kHz stereo. It produced 153,000 pairs in 5,100 ms. The comparison covered row padding, repeated frames and a change of picture size.
- `python3 -B tests/fixtures/host-pty.py` matched the memory run, checked cancellation, confirmed return to Home and exit without checkpoints, and reopened the saved GBA position. It used a 100 × 32 text terminal for replay and 120 × 36 for the interactive checks. No personal games or live speaker were needed for parity.

Five earlier attempts at this revision stopped in switching, recovery, installed frame timing, upgrade replay and locking respectively. The four suites passed on separate reruns (15, 43, 10 and 13 tests). The separate frame check measured 3,589 and 14,365 frames. Host and upgrade terminal checks also hit exit timeouts during save stress. Both passed after those writers finished. These observations do not isolate a single cause. The sixth release run passed from start to finish with unchanged inputs and limits.

## Repeat the run

Use the [source setup](../../../README.md) and a full clone with the pinned inputs. Keep other Tames and TermGBA launchers closed during the legacy checks.

```sh
git checkout --detach 4f35c835a421abab2d5be01b2295d24c16537c30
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

The six commands below were excluded from automation. Run them only with the required terminal or audio output. Use the built checkout for these commands and build the PCM probes with `npm run test:pcm` first.

```sh
python3 -B tests/fixtures/matrix-pty.py --live
node --experimental-ffi tools/checks/measure.mjs --stall --device
.native/check-pcm --device
.native/check-pcm-v2 --device
npm run test:audio
caffeinate -i npm run test:audio -- --endurance
```
