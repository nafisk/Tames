# The proposed terminal experience

This is a design for the [roadmap](../ROADMAP.md). See the [README](../README.md) for commands available today.

## The first minute

1. Launch `termgba` in a fresh install. A small home screen offers **Open game**, **Try the demo**, **Controls**, **Settings** and **Check setup**. One line says what files work and where saves live. The demo uses the original test program. The art studies remain an explicit preview.
2. Paste a path or browse a directory. Accept spaces and conventional dropped-file quoting without executing a shell command. Import means remembering a path. Nothing gets copied or scanned unless requested. Show what a rejected file needs, keeping the picker open.
3. Play immediately. The default is Daylight, Sharp, aspect-preserving Fit, stereo at 60%, and the familiar X/Z and A/S keys. Show a first-run hint for the menu. Press **D** to save and return to the shell with a short resume command.
4. Launch `termgba` again to continue. A long gap, different terminal or a missing screen size must not advance unattended frames during setup. `--resume-paused` always waits for a fresh press, which is consumed by the player.

### Command behavior

| Proposed invocation | Result |
| --- | --- |
| `termgba` | Resume the last real game. On first run, show Home. If a previous game needs attention, show Recovery. |
| `termgba "path/to/game.gba"` | Open by content identity. Update its path only after successful load. |
| `termgba --menu` | Always open Home. Search recents with `/`. Never guess between similar titles. |
| `termgba list` and `termgba resume <id>` | Select a specific local session. Display short unique IDs and reject ambiguous prefixes. |
| `termgba --video blocks --resume` | Recover from a blank image for this attachment without editing settings. |
| `termgba doctor` | Show detected image support, pixel size, key events, host audio, state directory and build compatibility. Explain the chosen fallback and one corrective action. |
| `termgba config show` and `termgba config check` | Report effective settings and their sources, or validate without opening a game. |
| `termgba --help`, `termgba list --json`, `termgba doctor --json` | Allow redirected output without taking over the terminal. Never print ROM contents, save data or cheat values. Redact full paths by default. |

Keep `--preview`, `--test-rom`, `--resume` and `--resume-paused`. Reject unknown flags, extra arguments and conflicting launch modes before opening a session. Separate command parsing from native initialization so diagnostics can explain a missing build.

## Playing and pausing

Gameplay always gets the full available rectangle. Use a single status row. Show the detailed controls in the menu, with hints generated from active bindings. Example layouts for an original demo game follow.

```text
Narrow     1×  ? Menu  D Detach
80 cols    Riverbend    1×    Vol 60%    Fit    ? Menu    D Detach
Wide       Riverbend    1×    Vol 60%    Kitty Sharp    Fit 1320×880    ? Menu    D Detach
```

**?** or **F1** pauses and opens the same searchable menu. Give it keyboard focus before global game shortcuts run. On legacy terminals, accept the actual question-mark character. Use a recovery binding independent of user remaps. Keep **D**, **Ctrl+D**, **Q** and **Esc** for detach during ordinary gameplay through the compatibility release. Within a menu, **Esc** goes back. Within a text field, letters enter text. Display the active meaning of Escape. Require confirmation for irreversible actions. Keep routine detach to one key.

```text
Riverbend     Paused                             / Find
> Resume             Enter    Last save     2 minutes ago
  Save or load                Audio         60% on this Mac
  Controls                    Display       Fit · 1320×880
  Video                       Input         Full key releases
  Audio
  Sessions                    Enter selects     Esc goes back
  Settings
  Detach
```

At 80 × 24 use one column and scroll to the highlighted row. In wide panes add a details column with the saved frame when available. Make list selection explicit with text and an arrow, independent of color. In small splits always keep pause, recovery and detach reachable. Hidden HUD changes get a short confirmation without resizing the game. Persistent errors remain visible. Use a text-only version of each menu and label image previews. Gameplay itself remains visual.

## Settings and controls

Proposed schema for a user-editable JSON file, with the same validation in the UI and CLI. Write only changed values. A game override is keyed by the ROM digest and survives a rename. Resetting a setting removes its override. It never deletes a checkpoint.

```json
{
  "version": 1,
  "video": { "mode": "auto", "layout": "fit", "smooth": false },
  "audio": { "volume": 60, "muted": false },
  "input": { "a": "x", "b": "z", "l": "a", "r": "s", "fastForward": "space" },
  "speed": { "fastForward": 4, "activation": "hold" }
}
```

Apply defaults → system profile → user defaults → per-game overrides → command flags → temporary session changes. Capabilities constrain what can run. Show both the request and effective value, for example “Sharp requested. Using Blocks because this tmux session cannot place Kitty images.” Never persist a negotiated downgrade. Retain the last valid settings after a parse error and identify the field to fix.

**Remap** by choosing an action, pressing a new key and resolving conflicts with **Swap** or **Cancel**. Test held combos in a live pad diagram before saving globally or for this game. Reject a binding that removes the last route to the menu. Treat unmodified letters, modifiers and host shortcuts separately. Offer a deliberate toggle for fast-forward on terminals without release events. Default to hold.

## Recovery and cheats

- If the game moved, **Locate** verifies its content before updating the path. Changed content gets a different identity. If someone else owns a live session, show its location and last save time without taking the lock.
- When a checkpoint cannot load, show dated recovery choices, the expected core build and the difference between a checkpoint and the last in-game save. Offer **Previous checkpoint**, **Start from cartridge save**, **Export backup** or **Cancel** only when applicable. Never repair over the only copy.
- After a failed detach, freeze gameplay and mute output. Offer **Retry**, **Save a copy**, **Return to game**, and an explicit confirmed **Exit without saving**.
- In the final milestone, add **Cheats** to the paused menu on supported cores. Paste a named group, see validation per line and enable it with **Apply**. Display an active count even when navigating away. Make **Disable all** and **Restore before cheats** distinct actions.
