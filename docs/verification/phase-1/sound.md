# Sound on the three handhelds

27 December 2026 · P131 · [Three-system build](source.md) `cd4d9316d838`

**The offline stereo and menu checks passed. Physical playback remains open.** The tested build retained a 50 ms startup fill and a 75 ms game target. All measurements below came from an offline sink or simulated callbacks.

## What the captured samples show

The [handheld test](../../../tests/runtime/handheld-audio.test.mjs) used the real native cores with a short stereo marker on GBA and generated cartridges for both GB models. At 1× the output matched the input samples. At 4× each channel matched the average of its own four samples. Both channels were active and unequal. No post-prime gap or drop was recorded in the sampled batches.

- Mute cleared the queue and a partial 4× batch even with a live source. Unmute resumed at 4×. Pause gave the menu the stream. Late game samples left the menu cue intact. The saved game hashes remained unchanged and the restored 1× stream matched its first run.
- A separate blur probe emptied the queue, dropped partial samples and cleared both channels. Refocus held the frame until a wake key and returned to 1×. Simulated missing output could retry without playing old cues. Both emulator libraries were then removed in an isolated copy. Both launchers reported every emulator missing and the audio bridge still supplied the four menu cues.
- Both GB models also exercised device loss between steps and during a step, retry, detach and restore at 131,072 Hz. The stall probe checked a 150 ms timeout and a limit of 4,096 per step. This covers the software response to a missing device. The physical route still needs a live test.
- The native two-rate drift sweep used 1× and 4× at both signs of 50 ppm, with irregular and large callback sizes. Each of the 16 simulations represented 1,800 seconds. Minimum depths across runs were 580 pairs at 65,536 Hz and 1,161 at 131,072 Hz. All ended with zero gaps and zero drops. The separate low-buffer control cases deliberately exhausted the queue.

## Menu feedback

A pseudo-terminal and an offline worker recorded the accepted key time and the first and last nonzero sample at 48 kHz. The worker drained each cue in uneven reads. It checked both channels, exact sample count, silence after the cue and the unchanged paused game frame. Each route ran five times with volume at 5%. All 300 eligible cues played. None were cancelled or replaced in these runs. Overall nearest-rank p95 onset was 6.461 ms.

| System | Screen | Played | p95 onset, ms | Longest signal, ms |
| --- | --- | ---: | ---: | ---: |
| Shared | Home | 30 | 1.606 | 41.917 |
| GBA | Pause | 25 | 1.984 | 33.375 |
| GBA | Slots | 40 | 7.559 | 41.917 |
| GBA | Search | 25 | 6.036 | 41.917 |
| GBC | Pause | 25 | 1.97 | 33.375 |
| GBC | Slots | 40 | 13.207 | 41.917 |
| GBC | Search | 25 | 5.199 | 41.917 |
| GB | Pause | 25 | 3.94 | 33.375 |
| GB | Slots | 40 | 6.384 | 41.917 |
| GB | Search | 25 | 6.362 | 41.917 |

Home exercised movement, selection, refusal on a disabled system and Back. Pause opened Settings and returned. Save slots and search attempted an overlong name, then cancelled. The search and typing paths kept edits silent. The generated buffers lasted 18 ms for movement, 35 ms for accept, 24 ms for back and 44 ms for an error. In separate partial-cue tests, Home and Pause each cancelled four cues and emitted no stale tail.

## Repeat and release decision

Run `node --experimental-ffi --test --test-concurrency=1 tests/app/menu-audio.test.mjs tests/runtime/handheld-audio.test.mjs tests/runtime/lifecycle.test.mjs` (42 passed), then `npm run test:pcm`. For cue timing use a 120 × 36 text pane, or 64 × 20 for search, and drain the menu worker in reads of 256, 512, 128, 700, 256, 512 and 516 pairs followed by a silent read. See the [switch checks](switch.md) for detach and reopen.

The [GBA hardware record](../phase-0/sound.md) still includes failures on built-in, USB and Bluetooth output. The current candidate needs a physical 30-minute run at 1× per system, with no drops or underruns after priming. Verify route removal, return and retry during menus, Pause and play, including first sample, queue depth, correction, stereo separation and menu latency. Hardware is required before enabling the pair.
