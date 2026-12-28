# Phase 0 installation and upgrade

27 December 2026 · P114 · GBA

**The prepared Mac passed. The clean Apple silicon check remains open for release.** The [reference build](source.md) used an existing toolchain, cached npm packages and a local copy of the pinned mGBA source. No clean Mac or clean macOS VM was available.

## What the prepared Mac proved

- The [install test](../../../tests/build/install.test.mjs) unpacked the committed source into a folder containing spaces, installed offline and built the audio probe and GBA bridge. Both `tames` and `termgba` worked from outside that folder. Help and doctor left the data directory empty.
- A stale build archive forced a rebuild. A modified native patch and modified audio source were rejected. Interruptions during compilation and promotion preserved the working bridge, audio library and probe with identical checksums and file identities. No staging directory survived.
- The [installed player](../../../tests/fixtures/candidate-pty.py) ran the diagnostic separately from personal games. Both names supported local play, Pause, detach and resume. With the GBA bridge missing, passive commands still worked and play offered repair guidance.
- The [upgrade checks](storage.md#interruptions-and-upgrades) covered both launcher orders, direct conversion and recovery from a copy. The paused picture matched before play. Each path wrote changed cartridge memory, detached and reopened. Two retries preserved newer progress. The archived writer used a separate writable duplicate for rollback. The sealed original and live progress stayed intact.

To repeat the installation check with prepared inputs, run `npm run core` and `npm run test:install` in a disposable full clone. The [offline release procedure](source.md#repeat-the-run) also runs the launcher and upgrade tests.

## Final release checklist

Run this separately on clean supported Apple silicon. Record the OS, architecture, tool versions, commits, fingerprints, commands and observed outcomes. Keep actual game data out of the record.

- [ ] Start without a prior checkout, installation or build cache. Follow the [source instructions](../../../README.md) at `4f35c835a421abab2d5be01b2295d24c16537c30`. Verify both commands outside the repository and match the [build identity](source.md#build-identity).
- [ ] Open an empty library, run the explicit diagnostic and play a local generated cartridge offline. Confirm the diagnostic created no personal game entry.
- [ ] Upgrade disposable homes from the [archived writers](../../../scripts/history.mjs) at `93782b6` and `e75ec53`. Save in the game and detach before upgrade. Compare the restored picture, slots and memory, make a new in-game save, detach, restart and verify the change.
- [ ] Interrupt an update and recheck the previous install. Reject an incompatible save before native load. Use a separate writable rollback copy with the original writer. Verify the sealed originals and all newer progress remain unchanged.
- [ ] Repeat on the three-system candidate, including a direct upgrade from this GBA build.
