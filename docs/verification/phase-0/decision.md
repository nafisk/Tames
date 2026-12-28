# Phase 0 decision

27 December 2026 · P115 · GBA only

**Proceed with GB and GBC development. Release remains blocked.** Use the frozen GBA build below for upgrade tests. Keep the two new profiles disabled in the normal player until the final candidate passes both the shared checks and the three-system checks.

## What we verified

| Check | Result on the GBA reference build |
| --- | --- |
| V2T1 · Baseline | The [offline release run](source.md) passed 1,221 tests and 16 installed checks. The [save runs](storage.md) each completed 10,000 commits. [Input and display](play.md) met the 1× and 4× timing targets. Physical endurance and cold installation remain open. |
| V2T2 · Menus | [Both terminal modes](menus.md) met the Settings edit limits. All 224 console moves kept a single view. Retest the isolated Settings timeout on the next candidate. |
| V2T3 · Sound | The [menu run](sound.md) played all 120 cues. Overall p95 was 21.878 ms. One Back cue started at 58.956 ms. **Game audio ran short at 140.751 seconds.** Device recovery is unverified. |
| V2T4 · Library and saves | [Both launcher orders](library.md) restored the saved picture. [Interruption tests](storage.md#interruptions-and-upgrades) covered 198 worker kills and two restarts per cut. The original rollback data survived. |
| V2T5 · Import | The [navigator and archive checks](import.md) preserved original bytes. The largest isolated memory increase was 66.97 MiB against a 96 MiB limit. |
| V2T6 · Empty installs and content | The [content scan](source.md#results) and [empty library checks](install.md) passed in isolated homes on a prepared Mac. Clean-host installation is still required. |

## Recreate the upgrade source

Use a full clone with the [pinned local inputs](source.md#build-identity) and no prior native build. Run in a disposable home with networking disabled. The [fixture](../../../tests/fixtures/phase-0.mjs) generates its cartridge at runtime. No cartridge or save is stored in this report.

```sh
git checkout --detach 4f35c835a421abab2d5be01b2295d24c16537c30
npm ci --offline --ignore-scripts --no-audit --no-fund
node scripts/acceptance.mjs
npm run core
node --experimental-ffi tests/fixtures/phase-0.mjs
```

The fresh clone reproduced the plan digest `72a0dc0b7c7d88c3530af97ae9fc705951ab237060e87645aa4dfe56d6bf3c72` and GBA build `208a0c17c5d339ba4063fbeea73c999f0eb4eac5a3c6289628c0ab299d538341`. The writer recorded seven distinct pictures. The fixture reopened the original and an independently guarded copy. Every first picture, cartridge memory digest and clock digest matched. Slot two stayed locked.

| Position | Frame | Picture SHA-256 prefix |
| --- | ---: | --- |
| Harbor | 40 | `4f11d7892bd8` |
| Bridge | 48 | `6c3ce128bb55` |
| Summit | 56 | `b3f026f81754` |
| Beacon | 64 | `5f1fd7a4cc49` |
| Undo Load | 72 | `c6c37edd4062` |
| Before Start fresh | 80 | `f86b2adba0b6` |
| Resume | 17 | `2f34cb60fa82` |

Use the full digests emitted by the fixture for comparisons. Every commit between the frozen source and this decision changed only the Phase 0 evidence reports. Keep these results attached to this source when testing later changes.

## Before release

- [ ] Investigate the [physical underrun](sound.md) with the 75 ms target intact. Complete 30 minutes of uninterrupted playback, verify USB and Bluetooth separately and test real output changes during Home, Pause and play. Repeat on each final profile.
- [ ] Complete the [clean Mac installation and rollback procedure](install.md#final-release-checklist) with both upgrade sources.
- [ ] Recheck the [earlier timing and terminal interruptions](play.md#repeat-checks-and-limits) and Settings confirmation. Retain the original failures alongside any reruns.
- [ ] Repeat the applicable checks on the frozen three-system candidate. Include switching in both orders and direct and sequential upgrades. A missing result or unresolved failure blocks activation.
