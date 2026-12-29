# Upgrade and rollback

## What was tested

The reference Mac was an Apple M1 Pro on macOS 27.2.1. The source install used a clean checkout, temporary home, existing compiler toolchain and cached inputs. The walkthrough invoked both launchers by their paths inside that checkout. Personal launchers remained untouched. The automated test does not provision a new Mac.

The release command builds both local launcher names and runs the demo and a generated cartridge before the upgrade rehearsal. The installation test interrupts an update, substitutes a stale native archive and changes a patch. The last good bridge and both launcher names remain usable after the failed builds.

## Real v1 data

The [historical writer](baseline.md) runs its own archived build. It wrote a 24-frame position, indicator stripe, SRAM, preferences and last-game pointer. The rehearsal opened Library and resumed through both commands. It used two separate homes.

| Path | Original frame | First new detach | After rollback and two retries |
| --- | ---: | ---: | --- |
| Normal conversion | 24 | 57 | Frame 57, identical time, picture and SRAM |
| Stopped writer with a stale PID, separate destination | 24 | 58 | Frame 58, identical time, picture and SRAM |

The exact later frame depends on scheduling. Each run requires a changed cartridge hash, then matching saved bytes on reopening and a verified migration. The old player reopened its original position on a separate writable copy, advanced to frame 25 and saved. The test compared the archived original and source files again. It never writes through the old player into the new store. A stale marker stays at the source.

## Compatibility and interruption

- The decoder accepts the four older display choices and drops the color filter. It rejects unknown builds, unexpected patch or ABI combinations and missing clock evidence. On a historical checkpoint the instrumented bridge boundary counted zero RAM writes, state restores or picture seeds for the unknown build and incomplete clock. The unmodified control reached restore once.
- For each upgrade path the legacy suite kills the converter at nine publication boundaries, retries twice and checks the source files. Newer progress wins. Conflicting originals block conversion. A game without battery memory needs a changed checkpoint.
- Repair of a damaged catalog between conversion and registration reused the converted checkpoint. Registration of a second title kept the first as the resume target. After hiding the first title, two more attempts opened Home with only the second title visible.

## Repeat

Run `npm run verify:release` from a full local clone with the pinned build inputs cached. To repeat only the upgrade checks after building, run the following sequentially with older players stopped.

```sh
node --experimental-ffi --test --test-concurrency=1 tests/build/build.test.mjs tests/data/upgrade/v1.test.mjs tests/data/upgrade/legacy.test.mjs tests/data/upgrade/migration.test.mjs tests/app/launch.test.mjs
python3 tests/fixtures/upgrade-pty.py
```

An older save that needs missing clock data remains a recovery case. Keep the original copy and its matching build. For current games with clocks, retain a complete checkpoint.

## Mixed library after GB and GBC retirement

T234 passed on candidate `69d7b79fd416c3540ed043845852894fd88b2f6b` with GBA as the only playable system. The isolated GBA probe passed. The candidate had no GB bridge.

- GBA ABI 4 build ID `208a0c17c5d339ba4063fbeea73c999f0eb4eac5a3c6289628c0ab299d538341`
- Release inventory SHA-256 `ac9f578114e63fed941627b85819c59ccf25f19916df935a14d9bbce8ceb6ada`

### Repeat the walkthrough

1. Use a private temporary home, offline audio and the archived v0.1.0 player at `3f4094f2e31160a23d034f3746cfc1efcc037aff`. Use its `tests/fixtures/switch-pty.py` setup to add the GBA keypad game and the same dual-mode MBC3 cartridge as both GB and GBC. Follow `save_slots` in the archived `tests/fixtures/import-pty.py` for each ID. Resume each game, set its controls and volume, then play and detach. Open a separate GB file directly to create a link before detaching GBC last. Check the catalog target against the full GBC key.
2. Start the candidate without arguments. Home explained retirement and directed us to **Settings → Back up older games**. Dismiss the notice and open the single ready console to see the original GBA game. Direct launches of both `.gb` and `.gbc` failed without changing any home files.
3. In a new `tames library` session, add a ZIP with a GBC member first and a distinct GBA game second. Only GBA appeared for confirmation and entered the library. Play it, lower volume to 50% and choose **Save & return home**. The driver expected **Select console** to have focus and stopped at this session’s first retirement notice. The save was already complete. We verified frame 30 and the setting on disk, then continued from restart with the same home.
4. Restart with `tames --menu`, dismiss the notice and use **Settings → Back up older games → Save a copy** in a new folder. The GBA save and volume still matched after restart and export. For all subsequent v0.1.0 launches, set both `TAMES_HOME` and `TERMGBA_HOME` to the export under a separate temporary `HOME`. Check `tames config show`, inspect the slots in each library and resume each automatic position.

### Observed results

| Identity | Game button (key) | Mute key | Volume | Active time before and after exported play |
| --- | --- | --- | ---: | ---: |
| GB | A (Z) | A | 50% | 888 to 1,179 ms |
| GBC | B (X) | S | 70% | 893 to 1,180 ms |

Both automatic positions started at frame 54 and advanced to 71. Their first pictures, input histories, 32 KiB batteries and MBC3 clocks were distinct. Each matched its own saved picture and memory on resume. The clocks advanced by the elapsed capture intervals. Playing GB left the GBC position unchanged. All eight named slot references survived. We verified their state, picture, battery and clock payloads and saw all four load choices per game. We resumed the automatic positions only.

The format 3 home retained the original retired records and files. The format 2 export contained only the older games. Both managed copies had independent ownership records pointing into the export. The linked GB game still referenced its unchanged original. All 226 source files matched their pre-export hashes after both archived sessions. This keyboard walkthrough used a private terminal with the offline audio sink and no physical devices.
