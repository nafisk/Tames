# Phase 0 controls, pacing and display

27 December 2026 · P112 · GBA

The [frozen build](source.md) at `d9551ac8098b16121eb8f35ea30b7f8137b6b9e3` passed the play checks on an Apple M1 Pro running macOS 27.2.1. The GBA core used ABI 4. Only generated marker and keypad cartridges and disposable homes were used. Sound qualification is separate.

## From keys to cartridge memory

All ten buttons registered at all 17 offsets from 0 through 16 ms for a 5 ms tap. The first sweep matched 340 samples in cartridge SRAM. The ABI 4 sweep matched 340 single and 680 paired samples with simultaneous holds and repeats. The timeline counted 7 late edges after singles and 118 cumulatively after pairs, with no incorrect samples. Swapping the shoulder mapping failed the check.

A hundred Space press and release cycles at 0, 1, 5 and 17 ms produced 200 speed transitions and 575 ms held. That gave 3,725 game ms and 222 frames in 2,000 scripted ms. Expiry and toggle behavior passed without release events.

| Speed | Wall ms | Active ms | Frames | Expected at 16,777,216 / 280,896 Hz | Error | Draws | Autosaves |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 1× | 60,120.909 | 60,120.324 | 3,590 | 3,590.872 | -0.0243% | 1,792 | 12 |
| 4× | 60,115.300 | 60,116.118 | 14,362 | 14,362.147 | -0.0011% | 1,797 | 12 |

Both wall-clock runs met the 1% limit. Each delivered 20 input events with no late events or failed saves. The view reported 3,444,032 bytes, 3,590 submissions, zero skipped pictures and no pending picture or save backlog. Maximum input and save latencies were 28.68 and 243.46 ms.

An independent 60-second script advanced the ABI 4 runner in 100 ms steps. The animated keypad ROM counted 3,583 and 14,334 frames. Substituting 50 Hz yielded 3,000 and 12,000, both 16.29% low. All 20 injected invalid cases were rejected without save writes, including geometry, aspect, frame rate and audio rate.

## Stalled output

The 100 × 32 PTY stopped reading or delayed reads by 25 ms. The elapsed column covers the whole scenario, including pause and resize. Progress counts cover the measured intervals inside the stall.

| Reader and sink | Elapsed ms | Frames | Stereo pairs | Busy | Submitted | Bytes | Max input ms | Max save ms | Reopened frame |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Blocked, offline | 10,833 | 423 | 464,136 | 168 | 19 | 89,336 | 30.64 | 92.44 | 471 |
| Delayed, offline | 5,747 | 703 | 771,368 | 88 | 91 | 403,097 | 22.79 | 141.37 | 738 |
| Blocked, USB | 10,819 | 422 | 463,040 | 176 | 13 | 63,690 | 30.24 | 91.36 | 470 |
| Delayed, offline repeat | 5,757 | 691 | 758,200 | 85 | 95 | 420,255 | 24.54 | 102.35 | 726 |

Every pair of samples 12 intervals apart showed both frame and audio progress during each stall. Peak queued pictures and saves were zero. The first recovered picture matched the latest frame. The USB output consumed 352,323 pairs. Only the blocked part of the device command uses hardware. Each delayed run covered 100 holds. The first measured 2,095.99 fast ms over 2,099.22 held ms, the second 2,032.37 over 2,046.67. Small-pane pause, fresh input and durable detach without a reader passed.

## Real terminals and PTYs

Each cell gives the negotiated transport and exact frame verified on reattach. Rex and Ghostty shared a separate test home per size so that Ghostty also checked Rex's saved time, frame and picture. tmux used a private split pane. The other two rows used simulated replies.

| Session | 209 × 56 | 80 × 24 | 64 × 20 |
| --- | --- | --- | --- |
| Rex 1.0.1 | Kitty 56 | Kitty 96 | Kitty 104 |
| Ghostty 1.4.0 | Kitty 100 | Kitty 135 | Kitty 146 |
| tmux 3.8 | Blocks 48 | Blocks 47 | Blocks 47 |
| 25 ms reader | Blocks 55 | Sixel 51 | Sixel 47 |
| No key releases | Blocks 46 | Blocks 45 | Blocks 44 |

The large Sixel request fell back to Blocks at its size limit. A separate 80 × 24 pane changed from 640 × 384 to 1,280 × 768 without changing its grid. Reconnect, video retry, hidden status, tiny panes, focus and continuing after suspension passed. The relay forwarded actual terminal replies. Rex and tmux encoded scripted keys, while Ghostty received scripted input through the inner PTY. These are protocol and process checks, with no human keyboard or visual rating.

Early runs needed an explicit Rex block resize and a focused Ghostty window. All final inner PTYs restored their settings and left no child groups running. The outer relay checked the macOS pending-input flag separately after leaving raw mode.

## Pixels

At 1,200 × 720 with 32 pixels reserved, Fit was 1,032 × 688, Fill 1,200 × 688 and Integer 960 × 640 before cell rounding. Hidden Fit was 1,080 × 720. All 2,927,616 Sharp pixels matched the nearest source sample, including uniform 4 × 4 squares. Fast and native Blocks preserved all 38,400 source colors. Four Sixel colors matched before palette reduction. These comparisons cover encoded samples. The terminal controls the final palette and display.

## Repeat

Use the [source procedure](source.md). Run the live matrix inside each terminal at all three sizes. Use a disposable home per size for the shared handoff. The relay in [matrix-pty.py](../../../tests/fixtures/matrix-pty.py) drives play, pause, resume, detach and paused reattachment across both aliases. Keep the physical USB test separate from the endurance run.

```sh
node --experimental-ffi --test --test-concurrency=1 tests/ui/controls.test.mjs tests/terminal/fallback.test.mjs tests/runtime/runner.test.mjs tests/runtime/metrics.test.mjs tests/systems/adapter.test.mjs tests/terminal/display.test.mjs
node --experimental-ffi tools/checks/measure.mjs --play
node --experimental-ffi tools/checks/measure.mjs --stall
node --experimental-ffi tools/checks/measure.mjs --stall --device
python3 -B tests/fixtures/pane-pty.py
python3 -B tests/fixtures/matrix-pty.py
python3 -B tests/fixtures/matrix-pty.py --live
```
