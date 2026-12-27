# Phase 0 save recovery and compatibility

27 December 2026 · P108 · GBA

**Two independent runs each completed 10,000 saves.** One bounded disk use with pinned history. The other exercised the archived three-slot writer on a writable rollback copy. Both used the [frozen build and fingerprints](source.md) at `4f35c835a421abab2d5be01b2295d24c16537c30` on an Apple M1 Pro with macOS 27.2.1. These are offline, generated fixtures and pseudo-terminal runs with isolated homes. The compatibility run used the pinned ABI 3 native fixture with the v2 storage code. Installed gameplay used ABI 4.

## What survived

- The fixed-size v2 run committed every revision. It retained at most four generations after cleanup and saw five including staging. The byte ceiling of **3,624,946** allows five complete uncompressed generations, three index files, lock metadata and the initial protected files. The largest settled sample was **2,212,714 bytes**, measured every 100 commits. Staging was checked separately at creation. This is a bound for this fixture, independent of elapsed play.
- On cold reopen the current and previous indexes resolved the last three positions and the original locked fourth slot. All four payload sets matched. The settings, backup and legacy bytes and the migration record remained unchanged. Separate pin tests protected all manual slots, Undo Load, the pre-reset backup, active readers and copies.
- The compatibility run killed the owner after guarding, sealing and converting. The archived writer could not modify the guarded home. After 10,000 v2 commits, the sealed snapshot matched its original bytes. The archived writer resumed a writable duplicate, loaded slots 1, 2 and 3 with matching pictures and battery bytes, autosaved, detached and reopened the exact result. The live v2 tree did not change. A second run with five commits explicitly opened the duplicate's old catalog before and after archived play, found the expected game and compared equal records without repair.

## Interruptions and upgrades

The worker matrix killed the writer **198 times** with flash and clock data. Each cut was followed by two restarts.

| Cut series | Kills | Restarts |
| --- | ---: | ---: |
| First save | 64 | 128 |
| Later save | 50 | 100 |
| Undo | 84 | 168 |

The release and focused runs also interrupted catalog and game conversion, branch changes and cleanup. Interrupting syncs and renames on the first three v2 saves covered 124 boundaries. Retry checks covered failed sync after publication, low space, missing and empty locks, stale guards, concurrent owners, invalid builds and damaged indexes. A corrupt newest generation left its predecessor available. Unreadable indexes did not authorize a blank start. Both readers rejected a valid first history superseded by a newer one. The installed confirmation reopened the chosen earlier picture.

The installed tests reopened an empty v2 home. Both command names exercised in-place and stale-PID copy upgrades. The paused position was verified before play. Each path wrote changed SRAM, checked the rollback and retried twice without rewinding later progress. All four paths advanced by at least 29 frames. The legacy single-file and v1 indexed fixtures preserved conflicting sources. The upgrade PTY included Kitty graphics and key releases at 120 × 36 for empty Home, 90 × 36 for Library and 80 × 24 for playback.

The first separate upgrade PTY timed out at process exit while the long writers were active. The same check passed in isolation and in the complete release run.

## Storage limits

Values are bytes. The first column applies separately to stored and decoded data. The adapter also checks exact decoded lengths, including the 240 × 160 four-byte picture. Injecting an extra byte into each bounded part, forged lengths and excessive expansion failed without replacing committed progress.

| Payload | Storage ceiling | Adapter maximum | Largest stored | Largest decoded |
| --- | ---: | ---: | ---: | ---: |
| Core state | 16,777,216 | 528,448 | 2,631 | 528,448 |
| Picture | 16,777,216 | 153,600 | 772 | 153,600 |
| Cartridge | 1,048,576 | 131,072 | 131,072 | 131,072 |
| Clock | 65,536 | 20 | 20 | 20 |

Each writer probe captured after 20 steps, measured submit to durable receipt and checked the reopened payloads against the capture. Each cell below is one observation in milliseconds. The log timings place the schema probe during the rollback run, v2 A during both stress runs and v2 B after both stress runs. These samples do not establish a speed comparison.

| Fixture | Schema | v2 A | v2 B |
| --- | ---: | ---: | ---: |
| No battery | 68.04 | 478.24 | 141.74 |
| EEPROM 512 B | 64.80 | 192.07 | 100.62 |
| EEPROM 8 KiB | 125.75 | 231.09 | 73.58 |
| SRAM 32 KiB | 124.02 | 152.39 | 71.73 |
| Flash 64 KiB | 128.99 | 321.81 | 77.34 |
| Flash 128 KiB | 112.44 | 287.84 | 67.25 |
| Clock | 108.71 | 185.92 | 90.78 |

At 1× and 4×, continuous and restored play matched the picture, next inputs and cartridge data across the six cartridge fixtures. Separate tests covered both large flash banks and clock changes. A battery-only recovery on a copy accepted a new in-game write and reopened it. Wrong-game, unknown, ambiguous and incomplete clock inputs preserved the original bytes. Restarting a branch did not reset the autosave deadline until admission. At 4,999 ms of active time no save fired. At 5,000 ms it committed.

## Reproduction

Use the [release suite](source.md) for the complete fault and upgrade coverage. Run the focused checks in disposable homes from the built checkout with both native fixtures available.

```sh
python3 -B tests/fixtures/upgrade-pty.py
TAMES_RETENTION_STRESS=1 node --experimental-ffi --test --test-concurrency=1 --test-name-pattern='^v2 fixed-size' tests/data/storage/retention.test.mjs
TAMES_ROLLBACK_STRESS=1 node --experimental-ffi --test --test-concurrency=1 tests/data/upgrade/rollback.test.mjs
node --experimental-ffi --test --test-concurrency=1 tests/data/storage/schema.test.mjs tests/systems/cartridge.test.mjs tests/data/storage/writer.test.mjs
node --experimental-ffi --test --test-concurrency=1 --test-name-pattern='worker crash matrix|resume evidence rejects|kill at every' tests/data/storage/transition.test.mjs tests/app/startup.test.mjs tests/data/storage/storage.test.mjs
```

The additional checks ran through standard input. For both v2 measurements use `saveWriterV2` with compression and `positionReader(expectedBuild)`, then read `ownedIndexesV2(lock).current.automatic.ref`. For the duplicate catalog check, compare `archive.catalog.peekCatalog(duplicate.dir)` around `exerciseOld` in the sealed rollback test. Both checks leave the checkout unchanged.
