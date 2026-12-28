# Choosing a console and finding a game

27 December 2026 · P128 · [Three-system build](source.md) `cd4d9316d838`

**The player could reach a game through the console picker or Home search.** All three supported profiles opened their own libraries. Selecting NES kept its library closed. All 14 illustrated systems without a core remained unavailable.

## What the player saw

- From an empty Home, select each supported console, open Add game and back out. Try NES and return to Home. Check that Home search returns to the appropriate library, with no write to that library during navigation.
- Change consoles and open Controls. GBA offers shoulders, while GB and GBC use eight buttons. The [handheld checks](../../../tests/ui/handhelds.test.mjs) verified that per-console bindings, sort order, selection and settings stayed with the selected console. A bad inactive map did not overwrite the healthy ones.
- Open a plain file or ZIP, pause, search for an action, clear search and save. The [six import runs](import.md) verified the selected game in the other launcher.

## Console picker

The installed application ran in pseudo-terminals. Each walk went from the first console to the seventeenth and back. Each view kept one process and had no blank frame, full clear or alternate-screen switch during navigation. Times measure the key send to the terminal reader, excluding any physical display latency.

| Renderer | Columns | Moves | p95 read, ms |
| --- | ---: | ---: | ---: |
| Blocks | 209 | 32 | 2.87 |
| Kitty | 209 | 32 | 15.37 |
| Kitty | 21 | 32 | 3.10 |
| Kitty | 64 | 32 | 3.82 |
| Kitty | 80 | 32 | 3.04 |
| Kitty | 93 | 32 | 13.36 |
| Kitty | 94 | 32 | 47.26 |
| Plain text | 209 | 32 | 1.42 |
| Plain text | 64 | 32 | 2.00 |

One initial run overlapped a second launch and correctly refused to open a possibly busy library. Running the picker separately completed all nine walks. The per-setting edit budget and real terminal timing remain release checks.
