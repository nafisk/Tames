# Tames

**Games for your Terminal**

Play Game Boy Advance, Game Boy Color and Game Boy games in your terminal on an Apple silicon Mac. The experimental x64 Linux build supports Game Boy Advance. Press <kbd>Ctrl</kbd> + <kbd>D</kbd> mid-game to save and get your shell back. Run `tames` in another terminal on the same computer to pick up at that exact moment.

[![Console picker in the earlier GBA preview](docs/screens/consoles.svg)](docs/screens/consoles.svg)

Choose **Select console**, highlight a handheld and press <kbd>Enter</kbd> to open its library. Each handheld keeps its own games and saves.

## Installation

On an Apple silicon Mac, install the Xcode Command Line Tools and run the following commands. Homebrew builds the player from source.

```sh
brew install nafisk/tap/tames
tames
```

**Linux** · [Build the experimental Linux player](docs/BUILD.md#linux-source-build) with glibc, SDL2 and Node.js 26.13.0.

**macOS** · [Build Tames from source](docs/BUILD.md#install-from-source) on an Apple silicon Mac. You'll need the Xcode Command Line Tools, arm64 Node.js 26.13.0, npm 11.20.0, CMake and Git with `clone --revision` support.

**Upgrading from TermGBA?** [Back up your save folder first](docs/PROGRESS.md#update-or-roll-back). The first write upgrades the folder format.

When `tames doctor` reports **GBA build ready**, you can play offline. Try [Ghostty](https://ghostty.org/) or [Rex](https://www.superlogical.com/rex/docs/what-is-rex) for full-color graphics and key releases.

## Quick start

🎮 Run `tames` and open the library for your handheld. Your library starts empty. You can also [try the built-in demo](#try-it-without-a-game-file) without a game file.

1. Press <kbd>A</kbd> and drag a local file into the terminal. Use `.gba` for Game Boy Advance, `.gbc` for Game Boy Color or `.gb` for Game Boy. ZIP files containing a matching game work too. You can also paste a path or a local `file://` link.
2. Press <kbd>Enter</kbd> to preview the game. If the ZIP contains several games, choose one.
3. Press <kbd>Enter</kbd> to add a copy. When the game appears in your library, press <kbd>Enter</kbd> to play.

Use a game you have permission to play. Tames leaves your original file in place. No BIOS is required.

<details>
<summary>Find a file or import a folder</summary>

In Finder, select the file and press <kbd>Option</kbd> + <kbd>Command</kbd> + <kbd>C</kbd> to copy its path.

**Add game** opens Downloads or the last folder you imported from on this console. Press <kbd>Enter</kbd> to review the highlighted game, then <kbd>Enter</kbd> again to add it. Use <kbd>P</kbd> for Places. Paste a path anywhere in the picker or press <kbd>/</kbd> to type one. Press <kbd>Tab</kbd> to complete a path or type `cd ~/Games` to change folders. Press <kbd>I</kbd> to review a highlighted folder before importing. On a file or `../`, this previews the current folder instead.

In the library, press <kbd>/</kbd> to search, <kbd>S</kbd> to sort, <kbd>Enter</kbd> to resume the game's automatic position, or <kbd>Right</kbd> to expand its occupied manual slots and **Backups & reset** inline (<kbd>Left</kbd> or <kbd>Esc</kbd> collapses back to the game). Press <kbd>R</kbd> and confirm to remove the library copy. Add the same game again to reconnect its saves.

</details>

## Play and resume

Each game keeps its own position. Detaching saves that position and stops the emulator.

| Action | Shortcut or command |
| --- | --- |
| Pause or continue | Press <kbd>Esc</kbd>. |
| Switch games | Press <kbd>Esc</kbd>, then <kbd>H</kbd> for **Save & return home**. |
| Go back to the shell | Press <kbd>Ctrl</kbd> + <kbd>D</kbd> for **Save & detach**. |
| Resume my last game | Run `tames` or `tames --resume-paused`. |
| Choose a different game | Run `tames library` or `tames --menu`. |
| Open a file directly | Run `tames "/path/to/game.gba"`. |

<details>
<summary>See the pause menu and save a second position</summary>

[![Tames paused on Moving Stripe with Resume selected, followed by Save & return home, Save & detach, Save slots, Restart and Settings.](docs/screens/pause.svg)](docs/screens/pause.svg)

Open **Saves** in Pause to browse the last five autosaves. Tames keeps one every ten seconds of play. Press <kbd>Right</kbd> for the four manual slots, or choose **Keep in slot** on an autosave to keep it in an empty slot. **Undo Load** takes you back to the position you left.

</details>

### Controls

| Keyboard | Handheld button |
| --- | --- |
| Arrow keys | D-pad |
| <kbd>Z</kbd> / <kbd>X</kbd> | A / B |
| <kbd>A</kbd> / <kbd>S</kbd> | L / R shoulders (GBA only) |
| <kbd>Enter</kbd> / <kbd>Backspace</kbd> | Start / Select |

Hold <kbd>Space</kbd> for 4× speed. Release it to return to normal. Change bindings in **Settings**. If your terminal forwards <kbd>Command</kbd> + <kbd>D</kbd>, that also detaches.

## Sound

Press <kbd>M</kbd> to mute or unmute. Use <kbd>-</kbd> and <kbd>+</kbd> to change game volume by 10 percentage points. Tames remembers each game's volume and mute settings independently of macOS volume. The volume curve gives you finer control at low levels. At 10% you get 1% of full signal amplitude, at 50% you get 25%, and 100% keeps the original level.

An original chiptune plays while you browse. In **Settings**, switch **Menu music** off to keep just the button sounds, or turn **Menu audio** off to silence both. The theme follows the All games volume and stops when you start playing or leave the terminal focus.

Stereo audio plays on the computer running Tames, even over SSH. If you lose sound, check its default output and press <kbd>M</kbd> to retry.

## Display

The GBA draws at 240 × 160 pixels. Game Boy Color and Game Boy draw at 160 × 144. Tames starts in **Fit**, which keeps the whole picture in its original proportions.

- <kbd>F</kbd> cycles through **Fit**, **Fill** and **Integer**. Fill stretches to the edges. Integer keeps each game pixel a whole number of screen pixels wide.
- <kbd>H</kbd> hides or restores the status bar during play.
- <kbd>G</kbd> cycles through **Sharp**, **Fast** and **Blocks**. Try Fast over a slow connection. Press <kbd>P</kbd> in Sharp mode to toggle Scale2x smoothing.

Seeing blocks instead of graphics? Try a window outside tmux. For a text-only session, run `tames --video blocks --resume`. Menus automatically enlarge their lettering in Kitty graphics panes of at least 160 columns by 44 rows.

## Menu appearance

Choose **Settings → Appearance** to preview nine menu themes. Use the arrows or <kbd>1</kbd> through <kbd>9</kbd>. Press <kbd>Enter</kbd> to apply or <kbd>Esc</kbd> to cancel. To restore Riptide, press <kbd>Backspace</kbd> and then <kbd>Enter</kbd>. The theme applies to every console. Game and save images keep their original colors.

Turn on **Settings → Reduced motion** for instant menus, console changes and save lists. This applies to all games. To try it for one session, run `TAMES_REDUCED_MOTION=1 tames --menu`.

## Try it without a game file

Run this silent GBA demo.

```sh
tames --test-rom
```

A mint stripe moves across a blue screen. Hold <kbd>Z</kbd> to turn it amber. Press <kbd>Ctrl</kbd> + <kbd>D</kbd> to detach, then run the same command to resume the stripe.

For a look at terminal artwork, run `tames --preview` and press <kbd>V</kbd> to switch between the village and battle scenes. Both demos have separate saves. Running `tames` still opens your last personal game, or Home if you haven't played one yet.

## Session storage

Tames saves every five seconds of play, on focus loss and when you detach. A forced quit can lose recent progress. To back up the default save folder, stop all players and copy the [entire data folder](docs/PROGRESS.md#make-a-backup). Keep your original ROMs too.

### Update or roll back

Read [Back up, update and recover saves](docs/PROGRESS.md) before switching versions, restoring an old save folder or recovering an interrupted session.

## Build and verify

Tames uses [mGBA](https://github.com/libretro/mgba) for emulation, [OpenTUI](https://opentui.com/) for the terminal and Core Audio (macOS) or SDL2 (Linux) for sound.

[Build and test](docs/BUILD.md) · [Roadmap](ROADMAP.md) · [Research](docs/RESEARCH.md) · [Terminal design](docs/TERMINAL.md) · [Backlog](BACKLOG.md)
