# Phase 0 local game import

27 December 2026 · P111 · GBA

**The GBA importer read the same game from all three Mac ZIP producers.** Each archive offered one candidate and decoded to the original bytes. The largest isolated importer memory increase was **72.78 MiB**, below the 96 MiB ceiling. The [source build](source.md) at `d9551ac8098b16121eb8f35ea30b7f8137b6b9e3` ran on an Apple M1 Pro with macOS 27.2.1. All file operations used temporary directories and generated fixtures.

## From an empty library to play

- The first launch contained no games or managed ROMs. Both launcher orders imported two games, switched between them, created four independent manual slots, removed and re-added one game, detached, resumed, restarted, restored and undid a load. Library checks used a 90 × 36 pane. The navigator was also exercised at 100 × 30 in Blocks.
- The caller directory and extensions were above the editable prompt. Typing I did not trigger folder import. Tab completed `sub/PL` to `sub/plain.gba`. Literal directories, names beginning with command prefixes, quotes, escaped spaces and ampersands, trailing Finder whitespace, Unicode spelling and missing paths were checked. Rejected commands remained editable. Unreadable folders and link loops left the previous directory intact.
- A warm 10,000-entry directory took **35.9 ms** including worker startup and transfer, within the 200 ms budget. Browsing consumed metadata only. The instrumented test counted zero content reads, hashes or emulator loads.
- Zero and ambiguous matches produced nonzero exits with guidance under redirected input. With a terminal the player could select a nested game, cancel, confirm or skip invalid content. The managed copy reopened after removing its source ZIP. Both aliases rejected plain and zipped GB and GBC filenames in a terminal and with redirected input. All 16 refusal checks left the disposable data files unchanged. The picker and Home search checks for unavailable systems are in the [menu report](menus.md).

## Mac archive producers

Generate `Cartridge/game.gba` with `testRom()` and set a test attribute with `xattr -w com.tames.fixture tames Cartridge/game.gba`. Use Finder's Compress action on the directory. For the other two archives run the following inside that directory.

```sh
ditto -c -k . ../ditto.zip
zip -rq ../recursive.zip .
unzip -Z1 ../ditto.zip
```

Finder included `__MACOSX/._Cartridge` and `__MACOSX/Cartridge/._game.gba`. Plain ditto produced the required sibling `._game.gba` beside `game.gba`. Recursive zip contained the game alone. For each file, open with `withSource`, require exactly one GBA result from `zipCandidates`, and use its directory index with `readZipGame`. The decoded SHA-256 was `2d1035594c096ab2c2e0e646afd01df54daa1d7fa8cdcf4a5c2b736f1e16133e` in every case. Each archive remained byte-identical.

## Memory and rejection

Each row ran in a fresh Node child. Growth is the difference in peak resident memory before and after reading the selection. The 512 MiB neighbor was a sparse stored member. Both over-limit probes inflated to 32 MiB plus one byte with headers describing a valid shorter prefix.

| ZIP fixture | MiB above idle | Outcome |
| --- | ---: | --- |
| Small game | 5.03 | Exact digest |
| Same game beside 512 MiB | 6.06 | Exact digest |
| Stored at 32 MiB | 58.14 | Exact digest |
| Padded at 32 MiB, over 100:1 | 65.28 | Exact digest |
| Large DEFLATE input at 32 MiB | 72.78 | Exact digest |
| Excess claiming 32 KiB | 5.63 | Rejected |
| Excess claiming 32 MiB | 64.28 | Rejected |

The directory, name and stream cases covered stored and deflated members, data descriptors, both UTF-8 flag states, CP437 and Unicode path checks. They rejected ZIP64, encryption, unsupported methods, too many entries, absolute or escaping names, normalized collisions, overlap, nested archives, links, special files, conflicting headers, bad CRC and excess output. Unrelated members still counted toward the entry cap.

## Protecting the original

Both new and reused copies went through two retries at every import publication boundary. Cancellation and validation failures published no unconfirmed game. Recovery preserved replaced stages or destinations and blocked unsafe cleanup. Tests also covered duplicate and linked files, promotion, moved originals, busy locks, cancellation after one confirmed item, removal and re-add with damaged saves. A newer hide remained in force. The installed locate flow left a damaged private copy and the prior save intact.

Starter conversion covered unused, missing, changed, unreadable, hidden and materialized media, legacy progress and verified personal copies. The release scanner rejected raw and encoded games, appended generator payloads, a changed replacement firmware digest and unknown firmware in source, native and archive fixtures. Reviewed inputs and the pinned core passed.

## Reproduction and interference

```sh
python3 -B tests/fixtures/import-pty.py
python3 -B tests/fixtures/library-pty.py
node --experimental-ffi --test --test-concurrency=1 tests/data/zip-*.test.mjs tests/data/import*.test.mjs tests/data/source.test.mjs tests/data/upgrade/starters.test.mjs tests/app/cli.test.mjs tests/build/content.test.mjs tests/data/directory.test.mjs tests/data/paths.test.mjs tests/ui/picker.test.mjs
```

The initial import PTY encountered the running-player guard. A concurrent launcher from a different checkout also caused 11 failures in an overlapping unit run. The guard was left enabled. With launchers serialized, both PTY orders and all 182 focused tests passed without skips. For the additional refusal checks, open the same generated bytes as `.gb` and `.gbc` directly and in single-member ZIPs with both names at 80 × 24 and with empty redirected input. Check status, supported-format guidance and every data file after each attempt.
