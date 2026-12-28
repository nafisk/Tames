# Switching games and resuming

27 December 2026 · P132 · [Three-system build](source.md) `cd4d9316d838`

**Both directions passed through the installed launchers.** A single session switched consoles without carrying over fast-forward or held keys. After detach, the other command opened the same picture paused. The checks used a 90 × 36 Kitty pseudo-terminal, a keypad fixture on GBA, identical dual-mode bytes on GB and GBC, and offline stereo.

| Started with | Route through Home | Reopened with | Damaged copy | Game that still opened |
| --- | --- | --- | --- | --- |
| `tames` | GBA → GBC → GB → GBA | `termgba` | GBC | GB |
| `termgba` | GBA → GB → GBC → GBA | `tames` | GB | GBC |

## What survived the switch

- Import checked the copied bytes. Each console kept a separate sort order, volume, mute key and button map. GBA exercised both shoulder maps. Both commands rejected a GBC shoulder binding without rewriting the settings.
- Each game sampled a held button at 4× before Pause and Save & return home. Held keys, repeats and releases from the old game produced four neutral samples at the start of the next. After each resume the frame count stayed within two frames of 1× based on active time.
- Ctrl+D selected the correct resume target. The first placed picture matched all saved RGB bytes at 240 × 160 or 160 × 144. On GBA only the sample log and counter changed in SRAM. The other two retained 32 KiB, four bank markers and the correct model. Their RAM and pictures differed despite matching ROM digests. Live clocks advanced with recorded elapsed time, and paused reopens retained the latch.
- The offline device received 65,536 Hz on GBA and 131,072 Hz on GB and GBC. The driver checked volume changes, queued and consumed frames, empty queues at close and zero drops. The live resume opened a single stream at 1×.
- Removing and reimporting a copy preserved the saves. Truncating one copy offered Locate for that entry. The other model resumed, detached, reopened and started fresh. Its prior battery digest survived in the backup. The damaged entry and GBA retained their saved positions.
- In separate copies, removing the GBA library left 6,553 stereo frames on each GB model. Removing the shared GB library left 3,276 frames on GBA. With either library absent or both absent, all four menu cues reached the offline sink.

## Reproduction

Run `python3 -B tests/fixtures/switch-pty.py` from the built candidate. Run `node --experimental-ffi --test --test-concurrency=1 tests/app/profile-routing.test.mjs tests/app/switch.test.mjs` for the per-library failure cases. In a disposable archive with both native libraries present, both launcher names reported three ready profiles. Moving both emulator libraries aside in that archive changed all three profiles to missing. Neither diagnostic wrote to the empty data folder. Movement, accept, back and error feedback still produced the expected 864, 1,680, 1,152 and 2,112 stereo frames in the offline menu worker.
