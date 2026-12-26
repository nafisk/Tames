# Picture size and color

The GBA source is 240 × 160. A larger terminal can show larger, cleaner pixels. It cannot recover extra detail from the game. Sharp generates an enlarged image in Tames. Fast sends the original image for the terminal to enlarge. Blocks uses character cells when graphics are unavailable.

## Reference sizes

In a 1,200 × 720 pane with 32 pixels reserved, Fit targets 1,032 × 688. Fill uses 1,200 × 688 and Integer uses 960 × 640. Hiding the row gives 1,080 × 720 in Fit. These are ideal rectangles before rounding to cells.

With 209 × 56 cells at 8 × 16 pixels, the actual Kitty transfers of the moving test cartridge were 1,320 × 880 in Fit, 1,672 × 880 in Fill and 1,672 × 896 with the row hidden. Resizing to 160 × 48 cells changed the upload to 1,280 × 768.

## Independent transport checks

The Python fixture parses bytes written by OpenTUI 0.9.19 on an Apple silicon Mac. It does not use the app's geometry or color reports as expected values.

- **Integer.** At 120 × 34 cells of 10 × 21 pixels, the placement began at row 2, column 13 and covered 96 × 31 cells. The 960 × 651 RGB image contained five background rows above and six below. The entire 960 × 640 content matched 38,400 solid 4 × 4 squares, including all edges.
- **Fractional Sharp.** Every pixel of the 1,130 × 693 transfer matched the source sampled at the destination pixel center. A separate two-color diagonal matched the expected Scale2x corners with smoothing enabled.
- **Fast.** The same 113 × 33 cell placement received all 240 × 160 original pixels unchanged. Final filtering depends on the terminal.
- **Sixel.** All 256 × 133 pixels matched the original four RGB colors before transport. The decoder then verified each emitted color plane and repeat count against the expected integer percentage palette. General images can lose colors.
- **Blocks.** The native-size unit test checked exact half-block foreground and background colors. A smaller character grid approximates the image. A forced Blocks resume emitted no Kitty upload even when graphics were advertised.

## Recovery

The paused PTY test stayed on the first frame across same-cell zoom, missing measurements, retry, reconnect, continue and focus changes. At 1,920 × 1,280 the high-variation picture exceeded the safe upload budget. Kitty transferred all 38,400 original RGB pixels in Fast with a visible size notice. A Sixel-only device received Blocks with a size notice and retry action. Neither path silently reduced the raster. The launch test verifies that retry leaves the saved choice intact.

These checks cover the bytes presented to the terminal. Human perception and final terminal filtering are outside the decoder.

```sh
node --experimental-ffi --test --test-concurrency=1 tests/terminal/display.test.mjs tests/terminal/scale2x.test.mjs tests/terminal/video.test.mjs tests/runtime/frames.test.mjs tests/terminal/input.test.mjs tests/terminal/pane.test.mjs tests/data/settings.test.mjs tests/app/launch.test.mjs
python3 tools/checks/kitty-pty.py
python3 tests/fixtures/pane-pty.py
```
