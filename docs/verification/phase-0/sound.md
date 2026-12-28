# Phase 0 sound verification

27 December 2026 · P113 · GBA

**Physical endurance failed. The underrun remains open.** Development may continue under the approved deferral. The 30-minute run, unresolved physical route checks and clean-Mac installation check (P114) remain required for final release.

The [frozen build](source.md) at `4f35c835a421abab2d5be01b2295d24c16537c30` used original generated fixtures on the reference MacBook Pro. The tests left system volume and mute unchanged.

## Physical game output

At 1% game volume and 1× speed, the 65,536 Hz stereo stream used a 50 ms initial fill (3,276 pairs) and a 75 ms target (4,914 pairs). The first sample time is relative to the stream. The startup bound includes the wait for the first observation.

| Output | First nonzero sample | Startup bound | First observed depth | Endurance result |
| --- | ---: | ---: | ---: | --- |
| Built-in speakers, 48 kHz | 11.414 ms | 215.682 ms | 190.201 ms | Failed at 140.751 active seconds |
| Bluetooth | 0.732 ms | 214.573 ms | 190.186 ms | Failed before minute one |

- **Built-in speakers.** At minutes one and two the queue held 171.967 and 162.827 ms. Drift correction was -250 ppm at both readings and at failure. A callback found only 5 of 699 requested pairs. The log recorded 9,221,182 pairs played, an empty queue, one underrun and zero drops. The 160.196 ms maximum producer gap was already present at minute two.
- **Bluetooth.** The endurance check stopped on a combined assertion covering device failure, speed, pause and sleep resets. The log does not identify which condition failed. The separate smoke check delivered 29,360, 27,263, 27,263 and 29,361 stereo pairs in four 0.45 s windows at 1×, 4×, 1× and 1× after mute and unmute.

Neither attempt completed the drift measurement. Earlier USB runs on superseded builds also recorded underruns. USB remains unverified on this build.

## Menu cues

The real menu worker ran at 5% on the built-in 48 kHz output with silent game audio. Each path ran five times in a 120 × 36 Blocks PTY, except compact search at 64 × 20. Onset measures the time from accepted key to first nonzero callback sample. Duration spans the first and last nonzero samples. The limits are 50 ms or less for nearest-rank p95 onset and under 60 ms for every duration.

| Path | Played in each test | Built-in p95 (ms) | Offline p95 (ms) |
| --- | ---: | ---: | ---: |
| Home and console picker | 30/30 | 11.174 | 10.353 |
| Pause and Settings | 25/25 | 13.383 | 12.852 |
| Pause and Save slots | 40/40 | 16.053 | 15.418 |
| Pause and compact search | 25/25 | 25.832 | 17.561 |
| All paths | 120/120 | 21.878 | 14.686 |

| Cue | Played in each test | Built-in p95 (ms) | Built-in max duration (ms) | Offline p95 (ms) | Offline max duration (ms) |
| --- | ---: | ---: | ---: | ---: | ---: |
| Move | 45 | 10.894 | 17.250 | 9.244 | 17.146 |
| Accept | 30 | 25.832 | 33.465 | 18.849 | 33.375 |
| Back | 30 | 40.543 | 22.664 | 14.686 | 22.583 |
| Error | 15 | 11.062 | 41.998 | 8.970 | 41.917 |

**One Back cue in Save slots started after 58.956 ms** and lasted 22.578 ms. It was the only onset above 50 ms and stayed in the calculation. The built-in p95 across all 90 Pause cues was 24.904 ms.

Both runs played all 120 cues in order with zero replacements or cancellations. All 90 paused observations in each run stayed on frame 5. Search typing, pasted names and five Home presses on the already selected Resume row stayed silent. The offline clock excluded device latency. Offline samples matched across channels and left no stale PCM.

## Drift, silence and recovery

- `npm run test:pcm` passed both native suites. The 16 v2 simulations each ran 1,800 seconds at 65,536 or 131,072 Hz, 1× or 4×, ±50 ppm, with irregular or large pulls and 50 or 60 ms stalls. There were zero post-prime gaps or drops and no correction limits reached after 180 seconds.
- All 75 sound, lifecycle and menu tests passed. Distinct left and right markers showed no stale queued or partial samples after speed changes, mute, pause, device changes, retry, detach or restore. A separate blur check also cleared both channels. Disabling menu audio, muting, setting volume to zero and losing focus each cancelled a partial cue in both Home and Pause, four cancellations per screen.
- Four silent device opens exercised injected changes and teardown. The producer acquired, renewed and released its timer activity. A simulated 132.13 ms producer delay left 420 of 699 pairs and caused one underrun. This diagnostic does not establish the cause of the physical failure.

## Final release checks

Repeat the [hardware checks](source.md#separate-hardware-checks) on the release candidate. Require 30 minutes of primed 1× stereo with zero underruns or drops and record buffer depth and drift. Verify USB, actual output removal, return and retry during play, and default-output changes in Home and Pause. Recheck cue timing, silence, cancellation, frozen frames and both channels for stale samples across those changes.
