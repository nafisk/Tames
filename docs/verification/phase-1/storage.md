# Saving and reopening a game

27 December 2026 · P129 · [Three-system build](source.md) `cd4d9316d838`

**All 17 cartridge cases reopened with their saved data.** Each test saved an initial position, protected slot 4, made four more automatic saves and reopened the game. The runner compared the latest three saved payloads and the original slot against the expected bytes.

| System | Cartridge | Peak bytes | Bound, bytes | First commit, ms | Last commit, ms |
| --- | --- | ---: | ---: | ---: | ---: |
| GBA | none | 18,269 | 3,623,184 | 48.3 | 64.5 |
| GBA | eeprom512 | 21,414 | 3,628,384 | 43.9 | 69.3 |
| GBA | eeprom8k | 52,273 | 3,705,184 | 46.7 | 74.2 |
| GBA | sram | 150,575 | 3,950,944 | 40.0 | 77.8 |
| GBA | flash64 | 282,260 | 4,278,624 | 42.3 | 74.0 |
| GBA | flash128 | 545,563 | 4,933,984 | 39.1 | 74.0 |
| GBA | clock | 282,949 | 4,278,724 | 46.1 | 72.6 |
| GBC | none | 16,320 | 1,687,584 | 46.0 | 62.1 |
| GBC | mbc1 | 148,677 | 1,851,424 | 39.9 | 59.3 |
| GBC | mbc3-rtc | 149,558 | 1,851,554 | 39.7 | 79.3 |
| GBC | mbc5 | 541,902 | 2,342,944 | 39.9 | 60.8 |
| GBC | mbc5-volatile | 19,776 | 2,342,944 | 33.0 | 64.1 |
| GB | none | 15,305 | 1,687,584 | 39.0 | 93.4 |
| GB | mbc1 | 147,435 | 1,851,424 | 42.3 | 68.5 |
| GB | mbc3-rtc | 148,135 | 1,851,554 | 45.2 | 77.0 |
| GB | mbc5 | 540,714 | 2,342,944 | 41.9 | 75.8 |
| GB | mbc5-volatile | 18,434 | 2,342,944 | 34.4 | 65.0 |

Commit times measure local writes on this Mac and include storage synchronization. They do not measure input response. Each entry stayed within the calculated limit for its state, frame, battery, clock, indexes and manifests.

The GB and GBC cases checked bank contents, halted time, volatile memory and portable save data. The tests also tried a damaged or overlong payload before loading it. The [library checks](library.md) cover retry and cancellation.

## Repeat

Run `node --experimental-ffi --test tests/data/storage/profile-storage.test.mjs` from the built [candidate](source.md) with the stress switches unset.

The longer retention and sealed rollback runs were stopped intentionally. They remain open for release. Run the profile and fixed-size retention tests with `TAMES_RETENTION_STRESS=1` and the archived rollback test with `TAMES_ROLLBACK_STRESS=1` when qualifying the build. Verify all profiles, the protected slot and the sealed copy before enabling either additional system.
