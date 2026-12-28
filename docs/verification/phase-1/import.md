# Adding and resuming local games

27 December 2026 · P128 · [Three-system build](source.md) `cd4d9316d838`

**All six routes resumed the imported game.** The test used generated cartridges and fresh libraries. The first position below is the frame saved on return Home. The second is the frame after reopening, playing briefly and detaching.

| System | File | Added with | Reopened with | Saved frame | Later frame |
| --- | --- | --- | --- | ---: | ---: |
| GBA | .gba | tames | termgba | 21 | 40 |
| GBA | .zip | termgba | tames | 20 | 39 |
| GBC | .gbc | tames | termgba | 20 | 40 |
| GBC | .zip | termgba | tames | 20 | 40 |
| GB | .gb | tames | termgba | 21 | 40 |
| GB | .zip | termgba | tames | 20 | 40 |

## How to repeat

1. Open a supported console with an empty library. Use Places to reach Downloads. Review the folder, cancel, then select a single file. Check that the selected ZIP member appears on the confirmation screen.
2. Confirm. Compare the stored bytes to the uncompressed game. Confirm that the source bytes and change time match their original values. Reopen Add game and check Last import.
3. Play, pause and use H to save and return Home. Quit and run the other command. Use Home search, wait for the Resume action and paste the game title. Resume and detach with Ctrl+D. Confirm that one library entry remains. See [switching](switch.md) for the exact picture comparison.
4. Repeat by opening the file directly in a terminal. A redirected launch refused to play and left the library unchanged. ZIP guidance in that error currently mentions only .gba, even on the three-system candidate.

The early search test pasted before the library finished loading. Waiting for the game row and Resume action made the sequence repeatable. Input during loading remains unverified.

## File limits

The plain-file and archive checks used a 32 MiB game limit on GBA and 8 MiB on GB and GBC. At 8 MiB the two smaller profiles accepted the file and rejected one extra byte. The ZIP tests included stored and compressed data, unrelated members and excess output. The observed peak growth above idle was 69.95, 29.70, 29.55 MiB for GBA, GBC and GB respectively. These samples were inside the 96, 48 and 48 MiB budgets. Repeat the full archive matrix for release.
