# Tames backlog

The [roadmap](ROADMAP.md) gives the order of work, dependencies and release checks.

## Windows support

- [ ] **T250 · Bring the player to Windows** is the next workstream, separate from Milestone 2. Start with a private source build on Windows 11 x64, Windows Terminal 1.25 or later and local NTFS. Reuse the console registry, input actions and save formats. Adapt terminal focus and drawing, native core loading, audio, controller detection and user storage at the platform boundary.
  - Verify a local build with generated GBA and NES samples. Import, play by keyboard, pause, save, exit and resume the same frame. Check graphics fallback and audio.
  - On an Xbox controller, verify the prompts, stick, D-pad and 4× trigger. Losing focus or disconnecting must clear held input and restore normal speed.
  - Record build instructions and limitations. Keep packaging and public release separate.

## Save safety

- [x] Block a blank launch when only the cartridge save survives.
- [ ] Keep the previous good checkpoint, support validated battery-only recovery and make failed detach recoverable.

## Final task

- [ ] Add optional cheat support for GBA games after the controls, audio and display work. Keep cheats off by default and separate for each game.
