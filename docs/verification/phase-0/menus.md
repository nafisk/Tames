# Phase 0 settings and console picker

27 December 2026 · P110 · GBA

**Settings met the 50 ms p95 and 8 KiB per-edit limits in both modes.** The [frozen checkout](source.md) was `4f35c835a421abab2d5be01b2295d24c16537c30` on the reference Mac. These measurements used draining 120 × 36 pseudo-terminals, writable local settings, generated previews and the test audio path. They measure terminal writes. Physical display and speaker latency require separate runs.

## What the player sees

Each mode had 100 edits. Ten edits each covered screen size, renderer, smoothing, status bar, volume, mute, menu audio, speed mode, fast-forward mute and key binding. The 90 ordinary edits used one view. The ten control edits used a separate application session with one view. Neither session restarted its view.

| Mode | p95 all edits | p95 ordinary | Slowest remap | Remaps over 50 ms | Total bytes | Largest counted edit | ESC bytes |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Kitty | 27.689 ms | 16.562 ms | 32.027 ms | 0 | 68,505 | 4,678 | 4,230 |
| Blocks | 27.885 ms | 16.214 ms | 39.881 ms | 0 | 68,145 | 4,678 | 4,110 |

The p95 is the 95th sorted sample in each mode, timed from receiving the key to the write that made the selected value visible. For ten remaps the nearest-rank p95 is the maximum. The byte budget excludes only changed preview pixels. The totals include all output from the edits.

| Mode | Ten-edit baseline p95 | Key delayed 100 ms | First row with save delayed 100 ms | Largest ordinary edit |
| --- | ---: | ---: | ---: | ---: |
| Kitty | 23.611 ms | 125.883 ms | 2.994 ms | 426 |
| Blocks | 27.059 ms | 127.253 ms | 5.389 ms | 384 |

The baseline and delayed key were separate controls. The detector rejected the delayed key in both modes. The first ordinary edit delayed the settings write by 100 ms and still displayed the changed row before that delay elapsed. The 100 edits include that sample and exclude navigation and the separate controls.

- Both modes recorded zero blank frames, full clears, alternate-screen switches, view restarts, Kitty deletes or retransmissions of unchanged pictures. Returning focus at the same size preserved the menu. The release suite covered reconnect, resume signal, explicit graphics retry, pixel-size changes and stale receipts.
- Detector fixtures rejected blanking, full clears, process replacement, image retransmission including omitted actions, delayed synchronized output and excessive text bytes.
- Both installed commands checked the selected layout against disk. An external replacement set volume to 42 and smoothing on. The next edit retained both fields and saved Integer. Invalid JSON and read-only settings stayed byte-identical after temporary edits. Failed write, effective fallback and requested value checks passed. Turning menu audio off and alternating A between V and C left C on disk and on screen under the other command.
- With `NO_COLOR=1`, Home, Console, Library, Pause and Settings remained navigable through selection markers, position and action text. The five screens had no setup or diagnostic links. OpenTUI still sent uniform white and dark background RGB values on the two no-color picker runs.

An additional clean checkout timed out once waiting for Home after Esc in the text-mode layout check. The last observed screen still showed Settings with Fit selected. Four isolated repetitions under both launchers passed without changing the test or timeout. The cause remains unresolved.

## Choosing a console

Each row covers 16 moves from the first console to the last and 16 moves back. The seven required sizes and modes produced 224 moves. Each retained one view, with zero blank frames, full clears, alternate-screen switches or retransmissions at unchanged placements. The final column measures from sending the key to receiving the updated screen at the PTY. It uses a different clock interval from the settings check.

| Mode and cells | Layout | Total bytes | Non-image bytes | ESC bytes | PTY read p95 |
| --- | --- | ---: | ---: | ---: | ---: |
| Kitty 209 × 56 | Three cards | 542,613 | 71,485 | 4,347 | 10.504 ms |
| Kitty 94 × 22 | Three cards | 480,585 | 71,917 | 4,592 | 9.572 ms |
| Kitty 93 × 22 | List, 50 cells | 14,258 | 14,258 | 1,059 | 2.060 ms |
| Kitty 94 × 21 | List, 50 cells | 15,668 | 15,668 | 1,167 | 10.813 ms |
| Kitty 80 × 24 | List, 50 cells | 10,287 | 10,287 | 775 | 6.312 ms |
| Kitty 64 × 20 | List, 46 cells | 16,196 | 16,196 | 1,259 | 20.171 ms |
| Blocks 209 × 56 | List, 50 cells | 12,050 | 12,050 | 590 | 2.354 ms |

Both wide runs showed 17 distinct, proportional pictures and centered labels. The 56 shifts included 106 repeat uploads at moved placements. OpenTUI renderer tests separately checked object identity for three surfaces and their retained image buffers in Kitty and Sixel. Narrowing either dimension and widening again kept PSP at 11 / 17. Home, End and edge stops worked. Extra no-color runs used 209 × 56 and 64 × 20.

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
