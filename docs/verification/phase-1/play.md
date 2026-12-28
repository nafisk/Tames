# Playing at normal speed and fast-forward

27 December 2026 · P130 · [Three-system build](source.md) `cd4d9316d838`

**All three native cores advanced at the expected rate under a controlled clock.** Generated test games counted their own frames. Each run measured a simulated minute of play.

| System | Native image | 1× frames | 4× frames | Wrong input detected |
| --- | --- | ---: | ---: | --- |
| GBA | 240 × 160 | 3,583 | 14,334 | 256 expected, 512 observed |
| GBC | 160 × 144 | 3,583 | 14,334 | 1 expected, 2 observed |
| GB | 160 × 144 | 3,583 | 14,334 | 1 expected, 2 observed |

The [clock check](../../../scripts/release-plan.mjs) rejected a deliberate 50 Hz clock at both speeds. Swapping two inputs also changed the game's button mask on each system. During [actual switches](switch.md), the next game started at 1× without the preceding game's held keys. The MBC3 cases checked clock progress across play and restoration.

## Display

- The handheld marker images exercised Fit, Fill, Integer, Fast and Sharp, including visible and hidden status bars. A fractional representation of 10:9 had incorrectly forced an integer image to use a fallback. The corrected 4× image covered 640 × 576 pixels inside the cell grid.
- GB preserved its grey shades. GBC retained the diagnostic colors. The tests decoded Kitty, compared Blocks at 160 × 72 and 80 × 72 cells and inspected four-color Sixel output. Validation caught 14 deliberately incorrect GBC audio and video cases.
- The [installed import routes](import.md) measured a full image in a 120 × 37 pane. The GBA view used 108 × 36 cells. The GB and GBC views used 80 × 36.

## Repeat and remaining checks

Run `node --experimental-ffi --test tests/terminal/display.test.mjs tests/terminal/input.test.mjs tests/runtime/metrics.test.mjs tests/systems/gb-clock.test.mjs`. For game counters drive the generated keypad cartridge for 60 simulated seconds at each speed and read the cartridge after the final step. Compare against a separate 50 Hz run.

Keep the complete timed play and stalled-output commands in [the release plan](../../../scripts/release-plan.mjs). Rex, Ghostty and tmux still need live wall-clock, input, focus and resize measurements on the same three-system build. A controlled clock cannot validate display latency.
