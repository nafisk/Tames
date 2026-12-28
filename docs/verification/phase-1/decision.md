# Phase 1 decision

## 0.1.0 qualification on 28 December 2026

**Proceed to the activation check for Game Boy Color and Game Boy together on Apple silicon.** Keep Linux on GBA. Before merging, reproduce the [tested tree](source.md) outside these reports and run the complete offline recipe on the activation commit, including both console orders. Stop if it fails or if other inputs differ. The 14 illustrated consoles stay disabled.

For this version the maintainer accepted a prepared Mac with isolated builds and offline audio in place of a clean Mac and physical audio testing. Keep clean installation, device switching and playback endurance open for future releases. USB and built-in output previously ran dry. Bluetooth verification is incomplete. The offline results do not establish physical reliability. Startup fill remains 50 ms and the target remains 75 ms.

### What passed

Ran `npm run verify:release` separately on both frozen trees on the prepared M1 Pro. Each run built an isolated local clone with cached packages and external networking denied. Both checked the installed aliases, source and native content, the legacy player, PCM and the final input inventory.

| Build | Tests in 87 files | Installed checks | Settings p95, Kitty / Blocks |
| --- | ---: | ---: | --- |
| GBA, d7ede68 | 1,381 | 16 | 16.24 / 16.29 ms |
| Three handhelds, b37c239 | 1,395 | 25 | 16.22 / 16.23 ms |

Each settings run covered 110 edits per renderer, with at most 543 non-image bytes per edit. The normal and fast-forward windows passed the independent 1% clock check. All six candidate windows saved successfully. GB recorded one late event at normal speed. All 5 ms tap sweeps at offsets 0 through 16 ms matched with zero late taps.

| Candidate | 1× frames / ms | 4× frames / ms | Tap matches | Max input / save time in play |
| --- | --- | --- | ---: | --- |
| GBA | 3,589 / 60,101 | 14,363 / 60,117 | 1,020 | 27.12 / 253.52 ms |
| GBC | 3,589 / 60,101 | 14,360 / 60,118 | 816 | 27.43 / 141.68 ms |
| GB | 3,590 / 60,110 | 14,359 / 60,102 | 816 | 28.16 / 185.01 ms |

### Coverage and limits

* V2T1 and V2T7 (T3, T4, T6, T7, T9, T11, T13, T15, T16). Both recipes checked core and adapter contracts, scaling and timing. Each candidate profile also passed blocked and 25 ms output, focus recovery and real-time play. The GBA comparison measured 3,590 and 14,361 frames. Reverting just the registry in a disposable copy failed acceptance. Removing GB or substituting 100 GBA frames in a copy of the measured windows failed validation.
* V2T2. The installed menu and terminal checks passed. Rex, Ghostty and tmux each passed play, Pause, detach and exact paused resume for each handheld at 209 × 56, 80 × 24 and 64 × 20. These live checks used 3ecabe7. Only the formula generator and test scheduling changed afterward. The large graphics view required comparing decoded Kitty image pixels against the Resume, Saves and Settings rows. Ghostty needed a separate focused window for each game. These are functional checks. Timing comes from the automated drivers.
* V2T3 (T5, T14). Offline PCM passed with both adapter rates, including drift and irregular pulls. The switching driver verified the offline streams. The device exclusions above apply.
* V2T4 and V2T8 (T1, T2, T12, T17, T18). Recovery, contention, interrupted writes, sealed rollback, upgrade and both switching orders passed. The 28 December retention run on 531c295 covered 17 cartridge cases and 10,000 commits per timer profile. Peak generation counts stayed at nine. Record limits, commit logic, eviction and retention tests match. Mac file opens now share a platform helper with the same no-follow and locking flags. The long-run numbers apply to that earlier run. Current verification used the regular storage and rollback suites.
* V2T5 (T8). The 1,000-entry library tests, import, search, archive errors, removal and recovery passed. V2T6 (T10) used the prepared-host substitution. The temporary local install preserved frame 12 across replacement, rollback, uninstall and reinstall. The staged Homebrew build restored each profile at frame 23. The prior preview also reopened the test GBA save at the same frame.
* Earlier attempts stopped in upgrade and settings tests during overlapping work and later at the APFS directory timing test under parallel load. The standalone file listing measured 38 ms against the unchanged 200 ms budget. Running timing tests serially and keeping other launches separate produced the two full passes above.

## Earlier decision before the new freeze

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
