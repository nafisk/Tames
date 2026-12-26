# Switching systems

On the Apple silicon candidate, the same scripted GBA → test console → GBA session ran once with the OpenTUI child writing terminal output and once with an in-memory view. Both used original cartridges. The simulated console is private to tests. The registry and public picker still expose GBA only.

## Replay observations

- The two runs delivered the same 12 pictures to the views, including matching dimensions, aspect ratios and pixel hashes. The GBA program observed a five-millisecond X press as A before switching and a five-millisecond A press as the left shoulder after switching back. Its frame number, complete SRAM, game ID and stereo trace matched across runs. The first resumed picture belonged to the saved position.
- The simulated console advanced 306 interactive frames in 5,100 scripted milliseconds after its two boot steps. Both runs yielded 153,000 stereo pairs. Each pair was checked against the channel formula. Replacing the expected 60 Hz or 30 kHz rate with GBA timing failed the check. This compares offline PCM from the emulator. Live speaker output is a separate test.
- The adapter presents 320 × 240 visible pixels from rows with five extra words. Every visible pixel matched the independently generated image. A repeated frame retained its pixels while changing from 4∶3 to 16∶9 and caused a new submission.

## Leaving without checkpoints

The second system cannot capture snapshots. The host explains the unavailable save actions, rejects direct commands and asks before leaving. The test passed five seconds of play, blurred, cancelled a switch and verified zero attempts to serialize. No save index appeared for the simulated system. The original GBA target remained available throughout.

A separate pseudo-terminal run exercised the real application menu queue. Esc cancelled the reserved switch. Confirming the next switch reopened the GBA. Moving the selected file between reservation and confirmation returned to a working Library with a warning. Confirming a direct exit restored the terminal.

## Reproduce

Use the [candidate prerequisites and isolated home](candidate.md).

```sh
node --experimental-ffi --test --test-concurrency=1 tests/app/switch.test.mjs tests/app/launch.test.mjs tests/data/storage/save-failure.test.mjs
node --experimental-ffi --test tests/app/host.test.mjs tests/systems/adapter.test.mjs tests/app/process.test.mjs tests/runtime/runner.test.mjs tests/runtime/frames.test.mjs tests/terminal/input.test.mjs tests/ui/bindings.test.mjs tests/ui/ui.test.mjs
python3 tests/fixtures/host-pty.py
python3 tests/fixtures/candidate-pty.py
```
