# Game speed and input timing

Measured on an Apple M1 Pro running macOS 27.2.1, Node 26.13.0 and the ABI 3 candidate from `9259f67`. The moving test cartridge runs in the game process on its own monotonic scheduler. The controller timestamps the midpoint of each metrics request with its wall clock. The expected count is elapsed seconds × 16,777,216 ÷ 280,896 × speed. The tolerance is 1%.

| Speed | Elapsed | Active | Steps | Expected | Error | OpenTUI draws | Late edges |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 1× | 60.104 s | 60.102 s | 3,589 | 3,589.86 | −0.024% | 1,803 | 1 of 20 |
| 4× | 60.104 s | 60.107 s | 14,361 | 14,359.45 | +0.011% | 1,803 | 0 of 20 |

Both passed. Each interval completed 12 autosaves with no failures or scheduler sleeps. All the accelerated active time occurred at 4×. Releasing Space restored 1× before a verified detach. A late edge had reached or passed the last hardware sample boundary on receipt. All 40 edges were applied. The speaker was disabled. OpenTUI wrote Blocks to a null sink at a requested 30 redraws per second. This measures game speed separately from a real terminal's throughput.

## What the game read

- The scripted sweep sends Kitty press and release reports through OpenTUI's key parser, active bindings, focus and the input queue. The original ARM cartridge records KEYINPUT in SRAM at VBlank. Ten buttons × 17 offsets × two samples gave 340 matching readings. Two edges were at or behind the previous sample boundary. Both reached the next available sample. Swapping the shoulder bindings deliberately failed the comparison.
- A separate delayed-delivery case counted one late press. It reached frame two and released on frame three. Chords, repeat suppression and successive taps were checked separately.
- One hundred Space holds of 0, 1, 5, 32 and 79 ms produced 200 speed transitions over ten redraws. A five-millisecond hold advanced 20 ms of game time. Zero-length holds added no game time.
- Without releases, independent repeat deadlines released B at 170 ms, A at 190 ms and Space at 240 ms. A second system's jump repeat at 120 ms extended its hold through 269 ms and expired at 270 ms. Repeated key reports could not flip the optional toggle again. Resize, Pause, blur, restore, switching, detach, save failure and sleep cleared queued buttons and speed.

## Reproduce

Use a built [candidate](candidate.md) on the reference Mac. The live measurement takes just over two minutes. Omitting `--play` measures preparation cost only.

```sh
node --experimental-ffi --test tests/ui/controls.test.mjs tests/terminal/input.test.mjs tests/ui/bindings.test.mjs tests/runtime/runner.test.mjs tests/runtime/lifecycle.test.mjs tests/runtime/metrics.test.mjs
node --experimental-ffi tools/checks/measure.mjs --play
```

## Blocked terminal and delayed redraws

On the same Mac, an ordinary Blocks redraw failed after 900 ms without a reader. A resize could also observe the old pane dimensions on the first signal or spend its measurement timeout waiting behind that write. The view now keeps the ordinary frame in flight until its writer finishes. Protected pictures still have deadlines. Input invalidates on the first resize signal and measurement waits for the old write. Shutdown retains its own time limit.

The test starts the application with an original moving GBA cartridge. The cartridge writes a keypad sample to SRAM every VBlank. An independent PTY driver times each key edge. A private file captures the view's requests and acknowledgments and the runner's counters without reading from the terminal. The driver checks the view's actual fd 1 device number, confirms that the slave is unwritable with an outstanding draw, then continues sampling before any output can drain.

| Observation | Stopped PTY reads | 25 ms delay inside each ordinary view draw |
| --- | ---: | ---: |
| Elapsed through resize pause | 10.832 s | 5.751 s |
| Game frames before pause | 425 | 689 |
| Fresh stereo pairs before pause | 466,328 | 756,004 |
| Holds | 1 | 100 |
| Independent hold time | 533.50 ms | 2,025.23 ms |
| Runner accelerated time | 533.49 ms | 2,018.81 ms |
| Skipped busy redraw attempts | 170 | 89 |
| Submitted pictures | 16 | 92 |
| Bytes verified against PTY | 80,507 | 407,629 |
| Longest measured input delay | 54.04 ms | 19.56 ms |
| Longest save | 89.35 ms | 82.26 ms |
| Reopened frame | 472 | 724 |

Core Audio consumed 355,816 silent stereo pairs during the first stall. The second trial used a silent sink. Both reached 4× and returned to 1× before resize. The live timing difference includes input delivery and timer scheduling. The scripted test above checks exact totals. All eight 5 ms taps matched the next eligible hardware sample and had a neutral release sample. A save completed before the resize. Neither run queued an extra picture or save.

The first trial kept the terminal blocked for another 5.3 seconds after shrinking it to 10 × 4. Both runs checked the first acknowledged game picture after recovery, a consumed wake key, and no replay of paused time. The first run blocked output again for detach. Both reopened paused with the saved frame number, exact picture hash and entire keypad log. The shell settings matched and no game child remained.

```sh
node --experimental-ffi tools/checks/measure.mjs --stall
node --experimental-ffi tools/checks/measure.mjs --stall --device
```

The first command uses silent sinks throughout. The second opens the Mac's current audio device for the blocked run. Keep these checks separate from other launch tests because the migration safety check looks for older players across processes.

### Detach with no reader

The follow-up read the committed manifest and the runner's exit receipt before allowing the PTY to drain. They matched the exact frame where D arrived. An additional run left output unwritable through process exit. The supervisor's bounded shutdown released the raw terminal and both children within seven seconds. A terminal that never accepts another byte can miss the alternate-screen cleanup sequence. The game save is independent of that cleanup.

Each progress sample also matched the hardware frame count predicted by active time plus three times the accelerated interval, within one frame. The delayed run submitted more than 40 different picture hashes. The first recovered picture in the blocked run differed from the old in-flight picture.
