# Playing in a terminal

I used the installed launchers, a generated marker cartridge and a new save directory on Apple silicon. Every cell below covers opening a game, playing, opening Pause, returning, detaching, and reopening paused through the other launcher. I checked the saved frame number, active time and picture hash after the paused detach. Each controller exited with its original terminal attributes and no remaining child process.

| Environment | 209 × 56 | 80 × 24 | 64 × 20 |
| --- | --- | --- | --- |
| Rex 1.0.1, dedicated terminal block | Kitty | Kitty | Kitty |
| Ghostty 1.4.0, separate window | Kitty | Kitty | Kitty |
| tmux 3.8, horizontal split | Blocks | Blocks | Blocks |
| PTY with 25 ms delay per batch of reads | Blocks | Sixel | Sixel |
| PTY without key releases or graphics | Blocks | Blocks | Blocks |

## What the checks exercise

- Rex resized each private block through its terminal API. Ghostty used a fresh window with default configuration disabled. A private tmux server split a window with twice the target width plus one separator. Each relay checked its outer terminal dimensions, forwarded the terminal's real replies, and sent the application output back to the same terminal. Rex and tmux encoded keys through their own send-key commands. Ghostty received scripted key events on the inner PTY. This checks transport and saved data. It does not test a physical keyboard or judge screen appearance.
- Before each Ghostty game, the other launcher opened the exact position left in Rex. Repeated focus reports on enable used to keep Ghostty probing forever. The controller now rechecks once on a real return from blur. The pane regression responds to each enable and requires a single new measurement for two blur reports followed by two focus reports.
- The artificial delay is local. The Sixel responder supplied 4 × 7 pixel cells and the largest image exceeded the transfer budget. See [picture checks](display.md) for the decoded image, zoom, safe fallback and retry. The release-less test uses **?** when F1 is missing and checks the repeat notice. The input tests check the 150 ms timeout and cancellation of toggle mode.
- A conflicting detach mapping brought up the settings choice before play. Temporary mute preserved the invalid file. Reset backed it up byte for byte and preserved the paused checkpoint. In the pad test, holding X and A showed both A and L and releasing them cleared both. A redraw previously lost those releases. The pad keeps an acknowledged view active through a repaint. A new view or resize still waits for a fresh receipt.
- The walkthrough canceled a swap involving D, reassigned A, hid the status row and detached. Blur while X and Space were down overlapped an 11 × 4 pane. The enlarged pane required a fresh key. The slot menu survived the same interruptions and ignored Enter while hidden. The focused tests also cover unavailable actions during recovery and a failed save.

## Repeating the checks

Run the following commands in sequence from the checkout after building. The PTYs use disposable directories. Running another legacy player at the same time can trigger the ownership check.

```sh
python3 tests/fixtures/matrix-pty.py
python3 tests/fixtures/pane-pty.py
python3 tests/fixtures/pane-pty.py --home
python3 tests/fixtures/pane-pty.py --library
node --experimental-ffi --test --test-concurrency=1 tests/terminal/input.test.mjs tests/terminal/pane.test.mjs tests/runtime/lifecycle.test.mjs tests/ui/controls.test.mjs tests/data/storage/resume.test.mjs tests/ui/bindings.test.mjs tests/data/settings.test.mjs tests/runtime/sound.test.mjs tests/ui/ui.test.mjs tests/data/storage/save-failure.test.mjs tests/data/storage/slots.test.mjs tests/terminal/display.test.mjs
```

The default matrix command covers the two simulated environments and the keyboard walkthroughs. For a live run, open a dedicated terminal at the target size and run `python3 tests/fixtures/matrix-pty.py --live`. For the cross-terminal test, call the fixture’s `play` with `Relay` and the same dedicated temporary directory for a Rex and Ghostty pair. Select `previous=True` on the second run. Keep the marker file and its directory separate from personal games.

## Reattachment without a blur

The pane test also supplied a lone focus-in after the previous measurement had finished. It changed the pixel size from 640 × 384 to 1,280 × 768 with the grid fixed at 80 × 24. The next late focus echo did not start another probe. A real blur and return always trigger a fresh check. With no intervening input or focus transition, indistinguishable focus-in reports are coalesced. Resize, continue and explicit retry work independently.

The Home pad now stops accepting input as soon as Esc leaves it. The input regression also checks a normal resize, blur, unavailable controls and a pending menu repaint.
