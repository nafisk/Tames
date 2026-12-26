# Private GBA candidate

The tested source tree before adding this report was `f8893323ad3802da9ed2924be7f08a58e1fb1969`. The build used an Apple M1 Pro on macOS 27.2.1, Node 26.13.0, OpenTUI 0.9.19 and the [pinned mGBA sources and patches](../../src/systems/mgba/compat.mjs). The loaded bridge reported ABI 3 and state version 11. Both names in `.native/bin` refer to this checkout. No global command was replaced.

## Run in an isolated home

Run from the repository root after the source build. The legacy tests also need the historical commit in the local Git object store. Stop old players before testing. Keep the pinned mGBA checkout available under the test home.

```sh
npm test
npm run test:pcm
python3 tools/checks/kitty-pty.py
python3 tests/fixtures/candidate-pty.py
python3 tests/fixtures/pane-pty.py
python3 tests/fixtures/pane-pty.py --home
python3 tests/fixtures/pane-pty.py --library
sandbox-exec -p '(version 1)(allow default)(deny network*)' python3 tests/fixtures/candidate-pty.py
```

## Observed

- The baseline OpenTUI checks and 467 JavaScript tests passed with no skips. The serial group exercised legacy ownership and real runner processes. The offline audio tests passed both rates and four simulated 1,800-second drift runs.
- The terminal test decoded the original program's actual Kitty RGB uploads at 1320 × 880, 1672 × 880, 1672 × 896 and 1280 × 768. The final detach worked during resize. A forced Blocks resume sent no graphics upload.
- The candidate test started a personal copy of the same program used for the built-in demo. It opened Pause, named a slot, changed mute, detached and resumed through the other command. The frame hash, number and active time matched before another step. The art preview and demo kept all personal files byte-identical.
- Both commands handled help, configuration, list and doctor during play. A second install without a bridge returned nonzero for explicit play and resume, showed Check setup on automatic resume and left all data unchanged. Each command migrated an original v1 save and detached at its saved frame. Terminal attributes were restored and no process remained in each tested group.
- The candidate exercise also passed under a network-denying macOS profile. The pane tests covered attach, changing scale without changing grid size, reconnect, retry, focus, lost probes, fallback and native artwork.

The PTYs supplied terminal replies. These checks establish the protocol behavior of this build. Real terminal sessions, the live audio device, long storage runs and release readiness have separate acceptance checks.
