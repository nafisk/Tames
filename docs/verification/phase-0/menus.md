# Phase 0 settings and console picker

27 December 2026 · P110 · GBA

**Settings met the 50 ms p95 and 8 KiB per-edit limits in both modes.** A binding change can still take longer than 50 ms because it waits for the settings write. The [frozen checkout](source.md) was `d9551ac8098b16121eb8f35ea30b7f8137b6b9e3` on an Apple M1 Pro running macOS 27.2.1. These measurements used draining 120 × 36 pseudo-terminals, writable local settings, generated previews and the test audio path. They measure terminal writes. Physical display and speaker latency require separate runs.

## What the player sees

Each mode had 100 edits. Ten edits each covered screen size, renderer, smoothing, status bar, volume, mute, menu audio, speed mode, fast-forward mute and key binding. The 90 ordinary edits used one view. The ten control edits used a separate application session with one view. Neither session restarted its view.

| Mode | p95 all edits | p95 ordinary | Slowest remap | Bytes across 100 edits | Largest edit | ESC bytes |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Kitty | 40.866 ms | 15.762 ms | 47.574 ms | 68,505 | 4,678 | 4,230 |
| Blocks | 37.715 ms | 17.663 ms | 50.710 ms | 68,145 | 4,678 | 4,110 |

The p95 is the 95th sorted sample in each mode, timed from receiving the key to the write that made the selected value visible. For ten remaps the nearest-rank p95 is the maximum. One Blocks remap exceeded 50 ms on the reference run. The ordinary edits peaked at 426 bytes in Kitty and 384 in Blocks. The byte budget excludes only changed preview pixels.

With both long save runs writing, the same row replay yielded p95 of 45.926 ms in Kitty and 46.345 ms in Blocks. Three remaps per mode exceeded 50 ms, peaking at 63.315 and 88.637 ms respectively. Exploratory timing to the last write instead of the selected row also saw a 181.526 ms Blocks outlier in a separate run. Do not assume a per-key bound.

- Across both reference sessions in each mode there were zero blank frames, full clears, alternate-screen switches, view restarts, Kitty deletes or retransmissions of unchanged pictures. Returning focus at the same size preserved the menu. Reconnect, resume signal, explicit graphics retry and a changed pixel size exercised the rebuild paths. Stale receipts could not reactivate an earlier selection.
- The ten-edit baseline measured 28.436 ms p95 in Kitty and 24.718 ms in Blocks. Injecting a 100 ms hold produced 148.115 and 146.621 ms and failed the detector as expected. These controls and navigation keys are outside the 100 edits. Detector fixtures also rejected blanking, full clears, process replacement, image retransmission including omitted actions, delayed synchronized output and excessive text bytes.
- Both installed commands reopened the chosen layout. An external replacement set volume to 42 and smoothing on. The next edit retained both fields and saved Integer. Invalid JSON and read-only settings stayed byte-identical after temporary edits. Failed write, effective fallback and requested value checks passed. Turning menu audio off and alternating A between V and C left C on disk and on screen under the other command.
- With `NO_COLOR=1`, Home, Console, Library, Pause and Settings remained navigable through the selection marker, position and action text. The five screens had no setup or diagnostic links. OpenTUI still sent uniform white and dark background RGB values. This mode removes dependence on color and can still override terminal theme colors.

## Choosing a console

Every row below covers the 16 moves from the first console to the last and 16 moves back. The seven required sizes and modes produced 224 moves. Each retained one view, with zero blank frames, full clears, alternate-screen switches or retransmissions at unchanged placements.

| Mode and cells | Layout | Total bytes | Non-image bytes | ESC bytes |
| --- | --- | ---: | ---: | ---: |
| Kitty 209 × 56 | Three cards | 542,364 | 71,236 | 4,347 |
| Kitty 94 × 22 | Three cards | 480,585 | 71,917 | 4,592 |
| Kitty 93 × 22 | List | 14,258 | 14,258 | 1,059 |
| Kitty 94 × 21 | List | 15,668 | 15,668 | 1,167 |
| Kitty 80 × 24 | List, 50 cells | 10,287 | 10,287 | 775 |
| Kitty 64 × 20 | List, 46 cells | 16,196 | 16,196 | 1,259 |
| Blocks 209 × 56 | List | 12,050 | 12,050 | 590 |

Both wide runs showed 17 distinct, proportional pictures and centered labels. The 56 shifts moved placements, including 106 uploads of moved images. The OpenTUI renderer tests separately checked object identity for three surfaces and their retained image buffers in Kitty and Sixel. Narrowing either dimension and widening again kept PSP at 11 / 17. Home, End and edge stops worked. Extra no-color runs used 209 × 56 and 64 × 20.

Enter, search and add on the 16 unavailable consoles left catalog hashes unchanged. The complete notice remained visible. Home search opened the enabled GBA library.

## Reproduction

```sh
python3 -B tests/fixtures/settings-pty.py --raw
python3 -B tests/fixtures/candidate-pty.py
python3 -B tests/fixtures/matrix-pty.py
python3 -B tests/fixtures/pane-pty.py
node --experimental-ffi --test --test-concurrency=1 tests/ui/{console-menu,ui}.test.mjs tests/terminal/{view,pane}.test.mjs tests/data/{settings,preferences}.test.mjs
```

The extra PTY checks ran outside the tracked checkout. For controls, preload the writer hook from `tests/fixtures/presentation.mjs?writer`, run the candidate app with measurement enabled and capture the press time at session input. Alternate V and C five times for A. Drain metrics after each screen request. Replay each edit against the preceding screen with `Screen.trace`, matching the final selected row through the synchronized frame boundary. Count ESC bytes from the raw writes. Check the file after each edit and reopen via the other alias.

For navigation, launch the built menu in a disposable home, replay the displayed cells and record output per key through both traversals. Compare image hashes, placements, focus and counters before and after resizing. Repeat the disabled actions and compare the catalog bytes. These supplemental observations are separate from the automated release suite.
