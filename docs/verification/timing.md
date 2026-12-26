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
node --experimental-ffi --test controls.test.mjs input.test.mjs bindings.test.mjs runner.test.mjs lifecycle.test.mjs metrics.test.mjs
node --experimental-ffi docs/measure.mjs --play
```
