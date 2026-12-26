# Library rehearsal

Each launcher opened a separate catalog with 1,000 generated GBA titles. One was hidden, one was missing and two shared a display name. The initial list had 999 visible IDs, all unplayed. Searching for the shared name showed the matching entries.

A folder preview reported two new games, one duplicate, one unsupported file and one skipped directory. Cancel kept the list and original files unchanged. Returning to preview and confirming selected the first new game. Both commands ended with 1,001 distinct visible IDs, no automatic resume target and no save directory. Every original file retained its hash. A process trace confirmed that the installation probe ran and no game worker started.

## Failures and recovery

- A second test saved A and B, hid A, and checked that its full ID was refused. With a damaged primary catalog, the ID led to repair. Opening A by its verified file worked with a warning and left the damage untouched.
- After restoring the original catalog bytes for the next test, the fixture denied directory writes and opened B concurrently. Both sessions warned that the library was unavailable and retained separate game locks. Closing B left A locked. Both games saved and released their locks. The catalog and previous resume target stayed unchanged.
- A stayed hidden until its next successful registration. A subsequent launch by ID resumed it. The other launch tests also reject a failed first picture, a wrong Locate replacement and a stale preview. The switch tests exercise failure before and after saving the source, including rollback.

## Repeat

Run the commands sequentially after building. No downloaded titles are required.

```sh
python3 tests/fixtures/library-pty.py
node --experimental-ffi --test --test-concurrency=1 tests/data/catalog.test.mjs tests/data/library.test.mjs tests/ui/picker.test.mjs tests/app/launch.test.mjs tests/app/switch.test.mjs tests/data/storage/save-failure.test.mjs tests/app/cli.test.mjs tests/ui/ui.test.mjs
```
