# Windows offline player checks

**WIN32 is pending PC verification.** Use one private build and a disposable standard account on fixed NTFS. The launcher uses the account’s Known LocalAppData folder. Stop if it contains an existing Tames library.

## Build once

Use a clean LF checkout, Windows 11 x64, Windows Terminal 1.25+ and x64 Windows PowerShell 5.1. Work offline with absolute paths to verified inputs.

- `$NodeExe` points to Node 26.13.0 x64 with bundled npm 11.20.0. `$Packages` holds the original lockfile tarballs. Restore their checked Windows dependency tree in `node_modules` including OpenTUI 0.9.19 for win32-x64.
- `$UcrtBin` contains MSYS2 UCRT64 GCC 16.2.0 Rev9, binutils 2.47.20260726, Make 4.4.1 and CMake 4.5.2. Use the approved `$Recipe` JSON described in [preflight.ps1](../../scripts/windows/preflight.ps1).
- `$MgbaTar` and `$FceummTar` are unprefixed Git tar archives at `0756cfb071bf1031b60777cfa02efa360a015c32` and `61d40c753596cea0895701c3a8d27c50714b21b3` respectively.

```powershell
$inputs = @{
    Core = 'all'
    NodeExe = $NodeExe
    UcrtBin = $UcrtBin
    Packages = $Packages
    MgbaTar = $MgbaTar
    FceummTar = $FceummTar
    Recipe = $Recipe
    RecipeSha256 = '9deaf9878fe78e8ead255d0b99d954f746c80dc0188acffa2a8870700753a161'
}
$player = & .\scripts\windows\build.ps1 @inputs -CombinedPlayer
$player
Get-FileHash -LiteralPath "$player\tames.exe","$player\registration.json"
Get-ChildItem -LiteralPath "$player\images" -File | Get-FileHash
```

If execution policy blocks the wrapper, record it and leave policy intact. For direct QA staging use [build.ps1](../../scripts/windows/build.ps1)’s clean Node environment, owner-only empty stage, verified common/GBA/NES reports in order and `Core=all Gba=1 Nes=1 Audio=1 CombinedPlayer=1`. Omit both keyboard flags. Call `stageWindows(process.env.Stage, process.env, process.execPath)` from [inputs.mjs](../../scripts/inputs.mjs). Move only a verified stage to a fresh private sibling.

- [ ] Record revision, OS and terminal builds, preflight receipts, inventory, launcher and DLL hashes. Require the original `terminal.mjs`, all eight `playerImages` pins, both enabled core IDs, gamepad ABI 1 and audio ABI 3 with `sound_endpoint`. Stop on any mismatch.
- [ ] Keep `-KeyboardGba` and `-KeyboardBoth` device-free. Reject mixed modes and incomplete inputs. Linking both cores and audio alone must leave the adapter-only entry inert.

## Q1 and keyboard Q2

Use [generated cartridges](../../tests/fixtures/cartridges.mjs) outside the build and library. With Apple Clang on the fixture host, generate `sram.gba` and `rtc.gba` via `cartridgeRom('sram')` and `clockRom()`. Pass both as `{name,data}` entries in that order to [archive](../../tests/fixtures/archive.mjs) for `games.zip` (`.bytes`). Generate playable `nesRom({chrRam:true})` and unsupported `nesRom({mmc3:true})`. Verify each SHA-256 after copying.

Disconnect the network and pad. Open fresh PowerShell in Windows Terminal without build tools, MSYS, WSL or npm. Set `$player` to the recorded absolute directory.

```powershell
$env:Path = [Environment]::SystemDirectory
& "$player\tames.exe" doctor
& "$player\tames.exe"
```

- [ ] Require two Ready probes and clean restricted exits. Record storage, renderer, pane size, focus, keyboard mode and audio status. For `no-output`, record the device gap and verify the silent notice, play, save and Retry audio.
- [ ] Drop a quoted SRAM path like `"C:\Games\Forest Quest\森.gba"` into Add across focus return. Require editable text, review and separate confirmation. Import the ZIP duplicate and verify one game with preserved progress. Cancel a choice and reject a changed source. Import CHR RAM NES. Reject mapper 4 with a mapper 0 hint. Verify no writes on refusal.
- [ ] On each console remap a key, play, press Esc, save a slot and resume. Switch GBA to NES and back. Verify separate settings and progress, one Resume per game and Right/Left to expand/collapse slots and backup. Save and return home clears auto-launch and keeps Resume.
- [ ] With releases, hold B + Right and Space. Verify independent releases and Hold 4× returning to 1× on Space release. In repeat mode check guidance, 150 ms expiry without repeats and Toggle 4× on/off. Distinguish simulated fallback from actual key delivery.
- [ ] On each console press Ctrl+D. Check save confirmation, runner exit and shell recovery. Relaunch without arguments in another window. Verify automatic resume, remap and slot. Check `tames.exe list` and helper cleanup.

## Evidence from disposable QA copies

Preserve the original candidate. Label resealed harnesses and synthetic results separately. Match registration, DLLs and role checks.

- [ ] For each system interrupt import at the [decided cut](../../tests/data/import.test.mjs) before replacing `library.json`. Reopen under lock. Require a fresh restricted `probeImport(system)` matching the build ID, one commit and intact unrelated saves.
- [ ] Check inert DLL decoys beside a game, in the caller directory and on PATH never map. Reject a changed registered DLL.
- [ ] Start storage before audio loads. After audio binds, exit the worker between publication and receipt. Retry paused. Require replacement to confirm the same revision once with the pinned audio mapping. Reject wrong handles, paths, bytes and extra images. Storage must refuse audio binding.
- [ ] For both detaches match all decoded XRGB8888-LE pixels before stepping. Match the next B + Right picture and state markers against uninterrupted play. Fixed counts below apply only to the controlled [GBA](../../tests/systems/windows-gba.test.mjs) and [NES](../../tests/systems/windows-nes.test.mjs) sequences.
- [ ] GBA after 12 neutral steps and one A has LE16 boot, frame and keys at state offsets `0x1000`, `0x1002`, `0x1004` of `1,12,1`. Next expect `1,13,0x12`. Compare live `readMemory()` with all 32768 saved bytes. Seed a fresh machine with only those bytes via `seedMemory`. After 12 neutral steps require `2,11,0`, battery byte 1 still `0x3c` and last byte `0x6d`.
- [ ] Restore the RTC game separately. Advance injected civil time across a minute. Check seven BCD bytes at `0x21000` against local time and the RTC1 offset and latch. Leave the PC clock unchanged.
- [ ] CHR RAM NES after 12 neutral steps, A and two neutral steps has count 11 and pad 0. Next expect 12 and `0x82`. Verify RAM and CHRR tags and lengths first. Tile 3's high plane stays all `ff` and pixel (40,40) stays red through restore and the next input.

Keep live output and timing for WIN34 and physical Xbox and pane focus for WIN35. Record blocked observations as pending.
