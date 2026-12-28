# Phase 0 controls, pacing and display

27 December 2026 · P112 · GBA

The [frozen build](source.md) at `4f35c835a421abab2d5be01b2295d24c16537c30` ran on the reference Mac with generated marker and keypad cartridges in disposable homes. The installed GBA core used ABI 4. Sound qualification is separate.

## From keys to cartridge memory

All ten buttons registered at all 17 offsets from 0 through 16 ms for a 5 ms tap. The compatibility sweep matched 340 samples in cartridge SRAM, with 2 edges at or behind the last sampled boundary. The ABI 4 sweep matched 340 single and 680 paired samples with simultaneous holds and repeats. The timeline counted 7 late edges after singles and 118 cumulatively after pairs, with no incorrect samples. Swapping the shoulder mapping failed the check.

A hundred Space press and release cycles at 0, 1, 5 and 17 ms produced 200 speed transitions and 575 ms held. That gave 3,725 game ms and 222 frames in 2,000 scripted ms. Without release events, the hold expired 150 ms after the last repeat and toggle mode waited for another press.

| Speed | Wall ms | Active ms | Frames | Expected by wall time | Wall error | Active error | Draws | Autosaves | Late inputs |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 1× | 60,129.242 | 60,128.357 | 3,591 | 3,591.369 | -0.0103% | -0.0088% | 1,791 | 12 | 0 |
| 4× | 60,116.574 | 60,115.198 | 14,362 | 14,362.451 | -0.0031% | -0.0009% | 1,800 | 12 | 0 |

Both runs met the 1% limit against 16,777,216 / 280,896 Hz using the independent wall timer and the recorded active time. Each delivered 20 input events with no failed saves. The 100 × 32 Blocks view wrote 3,448,786 bytes to a null sink, with 3,592 submissions and 0 skipped pictures. The queues peaked at 0 pending pictures and 0 pending saves. Maximum input and save latencies were 26.73 and 235.10 ms.

An independent 60-second script advanced the ABI 4 runner in 100 ms steps. The animated keypad cartridge counted 3,583 and 14,334 frames. Substituting 50 Hz yielded 3,000 and 12,000, both 16.29% low. Independent core checks rejected incorrect geometry, aspect, frame rate and audio rate without writing saves.

## Stalled output

The 100 × 32 Blocks PTY stopped reading or delayed the view by 25 ms. Elapsed time includes pause and resize. Frame and stereo pair counts cover the measured interval inside the stall. Busy counts record draw requests while the view was occupied. The queue column shows peak pending pictures and saves.

| Reader and sink | Elapsed ms | Frames | Stereo pairs | Busy | Submitted | Bytes | Queue | Max input ms | Max save ms | Reopened frame |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Blocked, offline | 10,828 | 423 | 464,136 | 161 | 18 | 87,426 | 0 / 0 | 26.89 | 151.06 | 469 |
| Delayed, offline | 5,769 | 705 | 773,560 | 99 | 79 | 351,435 | 0 / 0 | 23.69 | 287.00 | 739 |
| Blocked, Built-in | 10,814 | 423 | 464,136 | 175 | 14 | 67,861 | 0 / 0 | 30.82 | 99.95 | 469 |
| Delayed, offline repeat | 5,757 | 700 | 768,076 | 81 | 102 | 450,818 | 0 / 0 | 22.60 | 103.22 | 733 |

Every pair of samples 12 intervals apart showed frame and audio progress during each stall. The first recovered picture matched the latest frame. The live output consumed 353,719 pairs. Only the blocked part of the device command uses hardware. Each delayed run covered 100 holds. The first measured 2,101.13 fast ms over 2,110.73 held ms, the second 2,072.74 over 2,076.28. Small-pane pause, fresh input and durable detach without a reader passed.

## Real terminals and PTYs

Each cell gives the negotiated transport and exact frame verified on reattach. Rex and Ghostty shared a separate test home per size so that Ghostty also checked Rex's saved time, frame and picture. tmux used a private split pane. The other two rows used simulated replies.

| Session | 209 × 56 | 80 × 24 | 64 × 20 |
| --- | --- | --- | --- |
| Rex 1.0.2 | Kitty 57 | Kitty 51 | Kitty 149 |
| Ghostty 1.4.0 | Kitty 102 | Kitty 93 | Kitty 192 |
| tmux 3.8 | Blocks 51 | Blocks 49 | Blocks 49 |
| 25 ms reader | Blocks 60 | Sixel 47 | Sixel 48 |
| No key releases | Blocks 48 | Blocks 44 | Blocks 44 |

The large Sixel request fell back to Blocks. A separate 80 × 24 pane changed from 640 × 384 to 1,280 × 768 without changing its grid. Reconnect, video retry, hidden status, tiny panes, focus and continuing after suspension passed. The relay forwarded actual terminal replies. Rex and tmux encoded scripted keys, while Ghostty received scripted input through the inner PTY. These are protocol and process checks, with no human keyboard or visual rating.

The final inner PTYs restored their settings and left no child groups running. The outer relay checked the macOS pending-input flag separately after leaving raw mode. The live directory also contained 6 earlier attempts. Only the latest attempt per cell is shown.

## Repeat checks and limits

The original slow-display assertion failed twice. Both times the 25 ms display test observed 4× outside the allowed window for a Space hold. One failure followed the built-in output stall and the other followed the offline stall. Both failures were in the silent portion. The assertion compares Python’s key write times with the time the controller logs an asynchronous reply. Those timestamps alone cannot tell us whether the reply arrived late or the game actually stayed fast.

Four diagnostic runs captured all 800 ordered press and release events. Across 1,064 observations, the reconstructed accelerated duration matched the runner’s counter to within 0.001 ms. The largest positive difference between an accepted release and its effective time was 0.094 ms. A replay that moved the first release by 25 ms produced a 25 ms discrepancy in every run. Shifting only the observation times by 25 ms tripped the original window check in three runs without changing emulated time. These controls show how the measurement can fail. We cannot recover the original two event traces.

To repeat the diagnostic, wrap the test fixture outside the checkout. Record the controller origin from the open command. For each posted speed edge, capture its controller timestamp and the runner cursor at the reply. For each metrics reply capture the cursor and cumulative accelerated time. Convert cursors to the controller clock with the reported offset. Integrate each interval up to the sample cursor using the later of the accepted edge and its posting cursor for each boundary. Compare that sum with the counter at every sample, then run the two replay controls above.

One earlier diagnostic exceeded the 200 ms sample gap limit during heavy host load. A separate blocked-output run missed the 5 to 12 ms input injection window. The first terminal matrix timed out waiting for the settings recovery screen. The original checks and thresholds were retained. These interruptions remain relevant to the release decision.

The first five Ghostty attempts at 64 × 20 ended before the full handoff. Four were waiting for focus and one showed no prompt within the timeout. We repeated Rex at this size to start a fresh handoff. The final run used the original relay when the Mac was idle. No focus replies were synthesized.

## Pixels

At 1,200 × 720 with 32 pixels reserved, Fit was 1,032 × 688, Fill 1,200 × 688 and Integer 960 × 640 before cell rounding. Hidden Fit was 1,080 × 720. In a separate 120 × 34 pane, Integer kept 960 × 640 pixels inside 96 × 31 cells, with five pixels of padding above and six below.

All 2,927,616 Sharp pixels matched the nearest source sample, including uniform 4 × 4 squares. Fast and native Blocks preserved all 38,400 source colors. Four Sixel colors matched before palette reduction. These comparisons cover encoded samples. The terminal controls the final palette and display.

## Repeat

Use the [source procedure](source.md). Run the live matrix inside each terminal at all three sizes. Use a disposable home per size for the shared handoff. The relay in [matrix-pty.py](../../../tests/fixtures/matrix-pty.py) drives play, pause, resume, detach and paused reattachment across both aliases. Keep the physical audio test separate from the endurance run.

```sh
node --experimental-ffi --test --test-concurrency=1 tests/ui/controls.test.mjs tests/terminal/input.test.mjs tests/terminal/fallback.test.mjs tests/runtime/runner.test.mjs tests/runtime/metrics.test.mjs tests/systems/adapter.test.mjs tests/terminal/display.test.mjs
node --experimental-ffi tools/checks/measure.mjs --play
node --experimental-ffi tools/checks/measure.mjs --stall
node --experimental-ffi tools/checks/measure.mjs --stall --device
python3 -B tests/fixtures/pane-pty.py
python3 -B tests/fixtures/matrix-pty.py
python3 -B tests/fixtures/matrix-pty.py --live
```

Two supplemental probes ran through standard input. The ABI 4 probe compared the animated keypad's SRAM with the expected button sequence and counted frames at both speeds using the native and 50 Hz schedules. The display probe compared each rendered sample to the source at the destination pixel center and checked the cell offsets and Integer padding.
