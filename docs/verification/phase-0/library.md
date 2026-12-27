# Phase 0 library and pause verification

27 December 2026 · P109 · GBA

**Both launchers returned to the saved picture.** The [frozen build](source.md) at `4f35c835a421abab2d5be01b2295d24c16537c30` passed 308 focused tests with no failures, skips or cancellations. OpenTUI and the memory display matched across 12 pictures. The installed runs used generated games, disposable catalogs and pseudo-terminals, including 90 × 36 for Library and 120 × 36 for the installed menus. These checks do not establish physical terminal or audio behavior.

## Choosing a game

- Both names opened an empty library. Each installed run then started with 1,000 records including one hidden entry. Search distinguished two editions with the same title. Cancelling the preview left the catalog unchanged. Import added two new titles and selected the expected game. Browsing started no game workers. A separate 1,000-game catalog produced unique IDs even with matching prefixes.
- Last played used launch order even when timestamps disagreed. Recently added and alphabetical order handled ties, folded titles, undated rows and full game keys. Reopening kept each console's sort, selection and scroll. Search text did not persist. A failed preference write remained visible and allowed retry or escape.
- At 64 × 20 and 80 × 24 the selected row, footer and Enter dispatch agreed for Details, Retry, Locate, Recover, Adopt save, Resume, Open and Play. Unverified resume data and an unknown action both led to Recover. The compact footer tests also covered shortened and Esc-only hints.
- A title with only manual saves opened its occupied slots. The player rechecked a stale confirmation. Conflicting saves led to recovery. Damage to a locked second slot left the fourth slot writable. Loading a locked older fourth slot left Undo Load available.

## Leaving and coming back

The installed import sequence saved four distinct named slots at one frame. It checked the frame hash in each, removed and re-added the game, switched to a second title via Home, then restored the first under the other launcher. Both games kept independent automatic positions. Both launcher orders preserved the frame and battery hashes across detach and resume.

Library and Pause each restarted the same title-free SRAM game. Both checked the seed before stepping, the first complete picture and a boot counter change from 1 to 2. Pause also tested two-bank flash and a clock. Library covered a battery-free game. With an existing backup, cancelling from either menu left the save directory byte-for-byte intact. The tests checked the displayed time, a copy to a free slot, all four slots full or locked and restoration of both positions. After three autosaves and a restart, Undo Load worked after either restoration or dismissal. Failed saves, bad readback, boot and restore failures left the prior positions usable.

Pause search kept text, paste and held keys until Esc closed the field. Collisions with Esc, F1, ? and Ctrl+D opened settings recovery. Temporary defaults left the settings file unchanged. Bare D and Q kept play active by default and detached when explicitly assigned. The installed runs also exercised Home, Ctrl+D, forwarded Command+D and detach in an 11 × 4 pane. The simulated console without snapshots exercised both loss confirmations and a failed cartridge write followed by retry.

## Failure checks

| Interruption | Observed result |
| --- | --- |
| Game save fails on return Home (S6) | Both launchers kept play available. Retry completed the durable save before Home opened. |
| Catalog damaged after launch (S7) | Home and Detach both reported the saved game and the failed shortcut. The game lock could be reacquired. Opening by path restored frame 15 with the damaged catalog still present. Restoring the catalog and opening by ID gave frame 15 again. |
| Delayed Home or Detach from A10 | The newer A11 and B11 targets each survived. Order 9 could not reclaim a cleared target. Opposite switches did not wait on each other. |
| Recovery interrupted after rename | Changing the journal, primary index, previous index or selected generation blocked both retries in each case. Restoring the original bytes completed the selected recovery. Each presented picture matched the chosen frame byte for byte. The other history, slot, undo and reset backup retained their payloads. |
| Interrupted upgrades | See [storage and rollback](storage.md) for publication failures, two retries, 10,000 saves and the separate writable three-slot rollback. |

## Reproduction

Use the [release procedure](source.md) and run the following checks serially from the built checkout with isolated homes.

```sh
python3 -B tests/fixtures/library-pty.py
python3 -B tests/fixtures/candidate-pty.py
python3 -B tests/fixtures/import-pty.py
python3 -B tests/fixtures/matrix-pty.py
node --experimental-ffi --test --test-concurrency=1 tests/ui/{library,pause,ui}.test.mjs tests/data/{catalog,library}.test.mjs tests/data/storage/{reset,recovery,slots}.test.mjs tests/app/{host,launch,switch}.test.mjs
```

Additional checks ran from standard input without changing the build.

1. Repeat the first action table in `tests/ui/library.test.mjs` at 80 columns and 24 rows.
2. In the two-retry recovery test, call `assertRestoredOlder(c)` after checking `done.ref` for each altered file. Compare the single presented pixel buffer with `c.older.moment.payloads.frame`.
3. For Home and Detach, advance the generated animated keypad game 245 ms on a silent scripted clock with a memory presenter. Retain the catalog bytes and replace the catalog with malformed text. Check the receipt, lock and both reopen paths above. Restore the catalog only before the ID check.
4. In `reset.test.mjs`, pass `cartridgeRom('sram')` to `pausedGame`, advance five frames holding A, reset, advance 14 frames to read the boot counter, then restore. Compare directory snapshots across cancelled resets in `librarySlots` and `restartWithCopy`. In the latter dismiss the backup, use Undo Load and compare the live position.
5. In the `matrix-pty.py` controls fixture, assign each fixed shortcut to A. Select temporary defaults, press D and Q, open Pause and detach. Verify the original configuration bytes. Then assign D to detach under `tames` and Q under `termgba` and verify each saved generation.
