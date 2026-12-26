# Stereo playback and recovery

The reference system is an Apple M1 Pro on macOS 27.2.1 with Node 26.13.0. The GBA adapter still uses ABI 3 and mGBA serialization 11. Rebuild with `npm run core` to pick up the new output function. Save compatibility is unchanged.

## When the output changes

A Mac can keep pulling samples when the default device changes. The old stall detector alone missed this case. Each stream now binds to the default device selected at open. A Core Audio notification invalidates its token. The old callback then emits silence. The game process discards the old queue, incomplete groups of four, converter history and any in-flight burst. It restarts on the new default at the current game volume and speed. If reopening fails, play continues in silence with **Audio off · M Retry**.

These checks separate intentional silence from unexpected gaps.

- The C callback had a queued stereo pair and three samples per channel awaiting a fourth. Invalidating the device silenced the callback immediately. A late notification could not invalidate the next stream. Its first left and right values were −231 and 831, followed by silence.
- The host tests place three different markers upstream, in the output queue and in the first fresh pair. The 32,768 Hz GBA block has one old stereo pair at a nonzero sample index. After the transition the emulator output matches a clean reference with that prefix removed. The sink yields −1,568 and 3,724 first, then 3,276 exact silent pairs. The checks cover speed, mute, pause, a change before or during a step, failed reopen and M retry, detach and checkpoint restore.
- Four silent hardware opens alternated 1× and 4×. The test delivered the change to the registered listener on its serial queue and verified teardown each time. A forced removal failure retained the bridge and rejected a conflicting registration until cleanup succeeded. This exercises the handler without changing the system default. A physical headphone or Bluetooth handoff remains unverified.
- A separate silent runner check consumed 43,342 stereo pairs at 1× and 30,759 more at 4×. M emptied the queue and set effective game volume to zero.

## Offline drift

Each simulated device ran for 1,800 seconds. All ten runs advanced 107,509 game frames and had zero underruns and zero drops. Stereo markers stayed paired. The correction stayed within ±250 parts per million (ppm). In the original 50 ms reference, all cap hits occurred within the first simulated minute.

| Clock offset | Callback size in pairs | Queue range in pairs | Startup cap hits | Final correction |
| --- | --- | --- | ---: | ---: |
| −50 ppm | 256 | 1,975–4,018 | 947 | −55 ppm |
| −50 ppm | 64–512 | 2,114–4,233 | 410 | −46 ppm |
| +50 ppm | 256 | 1,975–3,887 | 1,416 | +53 ppm |
| +50 ppm | 64–512 | 2,109–4,100 | 611 | +49 ppm |

The device build keeps the same 3,276-pair startup threshold. Its target after startup is 4,914 pairs, about 75 ms. This costs roughly 25 ms of additional steady audio latency. The second set of runs withheld new samples for 50 ms every five minutes while callbacks continued. Each run recovered all five times. Correction reached its limit only during the first three simulated minutes.

The final two rows below use 60 ms stalls with pulls of 699–700 pairs, close to the largest observed callback. These trials explain the choice of 75 ms. In separate negative controls a half-full ring (62.5 ms) ran short with this pattern for both clock offsets. Four other controls applied 50 ms stalls to the original 50 ms target. Both fixed-size cases ran short after 600 seconds and both irregular cases after 900 seconds. The test checks the requested and available counts at each expected failure.

| Clock offset | Callback size in pairs | Queue range in pairs | Startup cap hits | Final correction |
| --- | --- | --- | ---: | ---: |
| −50 ppm | 256 | 1,372–5,659 | 5,937 | −55 ppm |
| −50 ppm | 64–512 | 1,459–5,873 | 5,431 | −46 ppm |
| +50 ppm | 256 | 1,250–5,529 | 8,898 | +53 ppm |
| +50 ppm | 64–512 | 1,337–5,738 | 8,100 | +49 ppm |
| −50 ppm | 699–700 | 619–5,883 | 6,103 | −54 ppm |
| +50 ppm | 699–700 | 580–5,751 | 9,121 | +49 ppm |

## Reference output

The original ARM fixture starts with a short 512 Hz marker at different left and right levels. The envelope decays to silence while emulation, stereo generation, output callbacks and autosaves continue. Game volume is 1%. The test observes the Core Audio callback and reads the Mac’s volume settings before and after. It does not record sound. The first nonzero callback sample gives a position within the output stream. The separate wall time includes startup, polling and IPC. Neither measures acoustic latency.

Three overlapping trials with the old 50 ms target each recorded one underrun in the same wall-clock second, after 20, 17 and 13 completed minutes. None passed. The samples taken before those failures do not establish the cause. The next run used a single player and the larger target. It also measured the longest interval between stereo blocks, the largest callback request and the lowest depth after a callback. Changing both concurrency and buffer depth limits what we can infer about the original failure.

**The solo run passed.** In 1,800.086 seconds after priming, Core Audio consumed 117,969,693 stereo pairs with zero underruns and zero drops. The stream never restarted. The game completed 107,516 steps in 1,800.118 active seconds, within 0.0013% of the independent wall-clock target. All 360 autosaves completed, detach returned a receipt and the system volume settings matched at both ends.

| Measurement | Result |
| --- | --- |
| Marker onset | 0.732 ms into callback audio, observed within 167.883 ms of starting presentation |
| Buffer during 17,470 periodic observations | 48.65–124.47 ms, mean 80.73 ms |
| Minimum after any primed callback | 1,720 pairs or 26.25 ms |
| Largest callback and longest gap between generated blocks | 700 pairs and 52.80 ms |
| Observed device clock relative to 65,536 Hz | −6.57 ppm including callback and sampling uncertainty |
| Resampling | 117,971,932 supplied pairs, net reduction of 5,406 pairs, queue shrank by 3,167 pairs |
| Correction | Bounded at ±250 ppm, ended at −7 ppm. All 15,889 cap hits occurred by minute five. |

## Reproduce

Build the [candidate](candidate.md) first. The offline checks use the real mGBA bridge and an in-memory sink.

```sh
npm run core
npm run test:pcm
node --experimental-ffi --test --test-concurrency=1 tests/runtime/sound.test.mjs tests/app/process.test.mjs tests/data/upgrade/legacy.test.mjs
```

On a Mac with a working default output, run the following separately. The first command uses the executable built by `test:pcm`. The last command emits a brief quiet marker, prevents idle sleep for the duration and uses a temporary save directory.

```sh
.native/check-pcm --device
caffeinate -i npm run test:audio -- --endurance
```
