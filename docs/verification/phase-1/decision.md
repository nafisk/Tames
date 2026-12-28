# Phase 1 decision

28 December 2026 · P134 · Game Boy Color and Game Boy

**Keep both profiles disabled in the public player.** The original three-system build is reproducible. Its checks are incomplete, and the current player has changed since that build. The [GBA decision](../phase-0/decision.md) permits development while physical playback and clean installation remain outstanding. No release has been published.

## Source comparison

The [recorded patch](source.md) reproduced tree `a06586c963aad9d471ff3f7b9397aaf6863bd116` on `88afb4b7` in a full local clone. Both 352-input inventories from `node scripts/acceptance.mjs` matched the recorded digests. The public recipe listed 16 installed checks and the candidate listed 25. These counts describe the plan. Completion requires a result for each command.

Comparing each merge through `2c2c359` against that base showed only the expected Phase 1 reports. At `0bd2807`, `git diff --name-only 88afb4b7 0bd2807 -- . ':!docs/verification/phase-1'` includes 55 paths. The player, tests and guide changed. The old guide patch no longer applies. In a disposable clone the same registry and verifier edits with updated guide text yielded a 354-input plan. Of those inputs, 52 changed or were added. The native adapter sources did not change. Freeze a new candidate before using results for activation.

## Coverage and outstanding checks

| Check | Evidence and remaining work |
| --- | --- |
| V2T1 · Baseline | The [GBA rehearsal](source.md) stopped during Settings after 1,325 tests and the PCM checks. An isolated retry passed. Run the complete offline recipes without overlapping launches. Repeat the independent core comparison and simulated adapter checks on the selected build (T9, T16). |
| V2T2 · Terminal | The [menu checks](menus.md) exercised all 17 positions. Repeat Settings, startup, focus, resize, stalled output and input timing on the intended terminals (T6, T7). |
| V2T3 · Sound | [Offline stereo](sound.md) passed. Physical playback ran short on the GBA reference. Confirm uninterrupted playback, cue timing, mute and device loss and return. Retain the 50 ms startup and 75 ms target (T5, T14). |
| V2T4 · Storage | [Seventeen cartridge cases](storage.md) reopened. [Recovery](library.md) covered normal operations. Complete retention and sealed rollback, interruption, contention and upgrade checks on the new candidate (T1, T2, T12, T17, T18). |
| V2T5 · Library | [Six import routes](import.md) passed on the earlier player. Recheck search, removal, archive errors and both launcher names after the picker and inline save changes (T8). |
| V2T6 · Installation | [Prepared Mac upgrades](install.md) passed. Repeat content and empty-library checks on release outputs. Rehearse fresh installation, failed update and rollback on clean Apple silicon without a checkout or build cache (T10). |
| V2T7 · Handhelds | [The controlled clock](play.md) and display checks passed. Repeat tap offsets, real 1× and 4× timing, holds, scaling and terminal measurements (T3, T4, T7, T11, T13, T15). Each profile needs its own physical 30-minute sound run (T5, T14). |
| V2T8 · Switching | [Both directions](switch.md) passed on the earlier candidate. Repeat both directions, per-game resume and upgrade isolation with the exact proposed public source. |

## Current development build

The temporary build on `0bd2807` used an Apple M1 Pro with macOS 27.2.1, Node 26.13.0, cached dependencies and the pinned mGBA revision. Its GBA and GB adapter probes matched the ABI 4 values in the [source record](source.md). The source layout and 193 module checks passed. The six focused suites listed in that record plus [profile routing](../../../tests/app/profile-routing.test.mjs) passed all 65 tests in 40.67 seconds.

The first staging attempt omitted the older-player ownership probe and legacy bridge. Fourteen tests failed. Building the current player restored the probe, leaving three failures. Building the compatibility bridge with the verified cache and repeating all seven suites resolved those failures. No ownership check was disabled.

Both `tames doctor --json` and `termgba doctor --json` reported all three profiles ready. The [switch driver](../../../tests/fixtures/switch-pty.py) passed GBA → GBC → GB → GBA with `tames` and GBA → GB → GBC → GBA with `termgba`. The other launcher reopened each saved picture. The checks used generated cartridges, a 90 × 36 Kitty pseudo-terminal and offline audio. The input inventory matched before and after. These results cover the local development build only.

## Failure controls

In the reconstructed checkout, reverting only the registry made the three-system acceptance command reject the build. A synthetic timing report with normal and fast-forward rows for each profile passed the existing system-list and timing checks. Removing GB failed the system-list check. Replacing the GBA frame counts with 100 failed the timing check. These controls exercise rejection, without supplying any hardware results.

Reconsider both profiles together only after the replacement candidate, its public comparison build and the outstanding checks above agree. Compare all tested inputs again before merging the registry, release defaults and guide.
