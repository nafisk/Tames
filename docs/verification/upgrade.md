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
