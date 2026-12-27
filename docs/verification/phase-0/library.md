# Phase 0 library and pause verification

27 December 2026 · P109 · GBA

**Both launchers returned to the saved picture.** The tests used the [frozen build](source.md) at `d9551ac8098b16121eb8f35ea30b7f8137b6b9e3` on an Apple M1 Pro running macOS 27.2.1. The inputs were disposable catalogs and generated games. The interactive runs used pseudo-terminals, including 90 × 36 for Library and 120 × 36 for the installed menus. The recovery and race tests also used controlled failures and in-memory displays. No physical terminal or audio claims depend on these runs.

## Choosing a game

- A new library opened empty under both names. Each installed library run started with 1,000 records including one hidden entry. Search, cancellation, folder preview and import left the right game selected. Two titles were added with zero game workers during browsing. A separate catalog test used 1,000 visible games.
- Last played used launch order even when timestamps disagreed. Recently added and alphabetical order handled ties, folded titles, undated rows and full game keys. Reopening kept each console's sort, selection and scroll. Search text did not persist. A failed preference write remained visible and allowed retry or escape.
- At 64 × 20 and 80 × 24 the selected row, footer and Enter dispatch agreed for Details, Retry, Locate, Recover, Adopt save, Resume, Open and Play. Unverified resume data and an unknown action both led to Recover. The compact footer tests also covered shortened and Esc-only hints.
- A title with only manual saves opened its occupied slots. A stale confirmation was rechecked. Locked, conflicting and independently damaged positions could not silently replace a good save. Loading a locked older fourth slot left Undo Load available.

## Leaving and coming back

The installed import sequence saved four distinct named slots at one frame. It checked the frame hash in each, removed and re-added the game, switched to a second title via Home, then restored the first under the other launcher. Both games kept independent automatic positions. Loading an earlier slot restored its original frame number.

The title-free reset tests covered Pause with two-bank flash and a clock, Library with SRAM, and a battery-free game. They checked the seed before stepping, one boot-counter increment, first complete frame and the restored previous position. With an existing backup they checked its displayed time, cancellation, copying to a free slot, all four slots full or locked, and restoration of both positions. After three autosaves and a restart, restore and dismissal each preserved the right pins and Undo Load. Failed saves, bad readback, boot and restore failures left the prior evidence usable.

Pause owned search text, paste and shortcut handling until Esc closed search. The installed runs exercised Home, Ctrl+D, forwarded Command+D and detach in an 11 × 4 pane. The simulated console with no snapshots exercised both loss confirmations and a failed cartridge write followed by retry.

## Failure checks

| Interruption | Observed result |
| --- | --- |
| Game save fails on return Home (S6) | Both launchers kept play available. Retry completed the durable save before Home opened. |
| Catalog damaged after launch (S7) | Home and Detach both reported the saved game and the failed shortcut. The game lock could be reacquired. Direct path restored frame 15 with the damaged catalog still present. Restoring the original catalog then opening by ID also gave frame 15. |
| Delayed Home from A10 | Neither a newer A11 nor B11 was cleared. Older order 9 could not take over. Opposite switches did not wait on each other. |
| Recovery interrupted after rename | Changing the journal, primary index, previous index or selected generation blocked both retries in each case. Restoring the exact evidence completed the original choice. Comparing the full recovered payloads confirmed the selected picture and preserved the other pins. |
| Interrupted upgrades | See [storage and rollback](storage.md) for publication failures, two retries, 10,000 saves and the separate writable three-slot rollback. |

## Reproduction

Run from the built source checkout using isolated homes. The [release run](source.md) included the full test suite and installed drivers.

```sh
python3 -B tests/fixtures/library-pty.py
python3 -B tests/fixtures/candidate-pty.py
python3 -B tests/fixtures/import-pty.py
python3 -B tests/fixtures/matrix-pty.py
node --experimental-ffi --test --test-concurrency=1 tests/ui/{library,pause,ui}.test.mjs tests/data/{catalog,library}.test.mjs tests/data/storage/{reset,recovery,slots}.test.mjs tests/app/{host,launch,switch}.test.mjs
```

Three additional checks ran from standard input without changing the build.

1. Repeat the first action table in `tests/ui/library.test.mjs` at 80 columns and 24 rows.
2. In the two-retry recovery test, call `assertRestoredOlder(c)` after the final selected-reference check for each altered file.
3. For each exit destination, use the candidate player with a memory presenter and silent scripted clock. Advance 245 ms, retain the catalog bytes and replace the catalog with malformed text. Check the exit receipt, lock and both reopen paths described above. Restore the catalog bytes only before the ID check.
