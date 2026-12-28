# Back up and recover Tames saves

## Make a backup

1. Press <kbd>Ctrl</kbd> + <kbd>D</kbd> in each running game and choose **Quit** in any open Tames menus. In the original TermGBA, press <kbd>D</kbd>.
2. On Linux, open `$XDG_DATA_HOME/tames` or `~/.local/share/tames` if the variable is unset or relative. On macOS, in Finder, press <kbd>Command</kbd> + <kbd>Shift</kbd> + <kbd>G</kbd> and enter `~/Library/Application Support/termgba`. If you set `TAMES_HOME`, use that folder instead. Tames falls back to `TERMGBA_HOME` when `TAMES_HOME` is unset or empty.
3. Copy the entire folder, including legacy files, to a separate location. Keep the original ROMs and the matching player build.

Tames identifies a game by the SHA-256 digest of its contents. A different revision of a game can have the same filename and separate saves. A loose `.srm` file alone cannot establish which game it belongs to.

## Get back to an earlier position

- **Last game.** Run `tames --resume-paused` to open your last game paused. Run `tames list` for game IDs and `tames resume <id>` with an ID from the list to resume a specific game.
- **Autosaves.** Open **Saves** in Pause to browse the last five ten-second checkpoints for this game. Use **Keep in slot** to keep one in a free manual slot. Your latest Resume position still updates when you leave.
- **Manual save.** Press <kbd>Esc</kbd> and choose **Saves**, then press <kbd>Right</kbd> for Manual slots. Each game has four manual slots. Loading one keeps the position you leave under **Undo Load**, even after detaching. Loading another slot replaces the previous undo.
- **Restart.** Choose **Restart…** and confirm **Start fresh** to boot the game with its in-game saves intact. Use **Before Start fresh** in **Saves** to restore the earlier position.
- **Removed game.** Add the same ROM again to reconnect the saved positions. Removing the library copy leaves your original and saves in place.

Automatic checkpoints include emulator state, the picture, cartridge memory and clock data where applicable. Preferences are separate. Play resumes at normal speed. The built-in demos store their progress under `demos/` and don't replace the last game you played.

## Update or roll back

**The first write upgrades the save folder to format 2.** Keep an untouched backup. Never point an older player at the upgraded folder.

1. [Stop all players and copy the save folder](#make-a-backup). Keep your previous checkout.
2. [Build the new version](BUILD.md#install-from-source) in another directory. For a rehearsal, set both `TAMES_HOME` and `TERMGBA_HOME` to the same disposable copy of your backup before starting the player. Check the local launchers before making any permanent PATH change.
3. If you need to roll back, use the old checkout with a fresh, writable copy of its compatible backup. Set both variables again for that copy. The original TermGBA reads `TERMGBA_HOME`. Keep newer progress separate.

If a checkpoint is incompatible, reopen it with the matching build. For a developer rehearsal, `npm run test:install` checks a fresh checkout of the current commit using the local npm cache and mGBA source.

## Recover an interrupted session

If a session marker remains after every player has stopped, leave it in place. Run recovery in an interactive terminal with the original game and a new destination. If you use a custom location, point `TAMES_HOME` at the source folder first.

Replace the game path with the actual file, then run both steps together.

```sh
tames recover "/path/to/game.gba" "$HOME/Tames recovered" &&
  TAMES_HOME="$HOME/Tames recovered" tames --resume-paused
```

Recovery checks the copy and keeps the originals. If it stops early, repeat the same recovery command from the original folder before using the destination. Verify your position in the recovered copy. The inline setting above lasts for one command. To keep playing from that copy in the same shell, run `export TAMES_HOME="$HOME/Tames recovered"`. Both launcher names accept the same recovery commands.

[Back to playing](../README.md#play-and-resume) · [Upgrade rehearsal](verification/upgrade.md)
