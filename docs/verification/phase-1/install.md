# Keeping progress across an upgrade

27 December 2026 · P133 · [Three-system build](source.md) `cd4d9316d838`

**Both older GBA libraries resumed offline on the prepared Mac.** On each copy, gameplay changed the in-game save. The other launcher reopened that new save at the same frame and with the same picture.

| Source | Initial frame | After play | Reopened | What stayed intact |
| --- | ---: | ---: | ---: | --- |
| Three-slot player at `e75ec539` | 59 | 92 | 92 | Original library, sealed copy, automatic position and three slots |
| [Phase 0](../phase-0/source.md) at `4f35c835` | 17 | 69 | 69 | Original library and the new GBA save after rollback on a copy |

## The player journey

1. Build each pinned [older player](../../../tests/fixtures/archived-v1.mjs) with local dependencies. Start from a generated cartridge and copy its saved library into a disposable directory.
2. Use `tames --resume-paused` on the candidate. Record the original battery, play, then use Ctrl+D. Reopen with `termgba --resume-paused`. Compare the new battery and picture byte digests and frame number.
3. Reopen the older save from a separate copy. The archived player read every original slot. The Phase 0 player recovered its original battery. The upgraded data retained the later position.
4. In the upgraded Phase 0 copy, use the same dual-mode game bytes as a GBC and a GB game. Play and detach from one launcher and reopen through the other. Both retained their frames and batteries at frame 23. The GBA battery remained unchanged.

The first Phase 0 fixture run passed a standard-input module option to a file-based worker. The worker stopped before setup finished. Rerunning that part from standard input without the module flag completed the checks above. The test used only temporary installations and libraries.

## Before release

This Mac already had development tools, cached dependencies and local core sources. The public GBA installation tests ran as part of the automated suite. The three-profile upgrade checks above used isolated launchers from the pinned build. Neither establishes a clean installation. On a fresh Apple silicon Mac verify the empty library, both names, all three consoles, recovery from a failed update and rollback on a copy using the same build identities.
