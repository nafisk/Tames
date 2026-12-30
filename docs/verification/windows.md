# Windows offline player checks

**Private Windows QA.** Use one private build and a disposable standard account on fixed NTFS. The launcher uses the account’s Known LocalAppData folder. Stop if it contains an existing Tames library.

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

- [x] Record revision, OS and terminal builds, preflight receipts, inventory, launcher and DLL hashes. Require the original `terminal.mjs`, all eight `playerImages` pins, both enabled core IDs, gamepad ABI 1 and audio ABI 3 with `sound_endpoint`. Stop on any mismatch.
- [x] Keep `-KeyboardGba` and `-KeyboardBoth` device-free. Reject mixed modes and incomplete inputs. Linking both cores and audio alone must leave the adapter-only entry inert.

## Verified private build

WIN32A used revision `1b6408fc326ccb15f507c08f4943d273aa087fed` on Windows 11 x64 build 26300 with Windows Terminal 1.25.3551.0 installed. Windows PowerShell 5.1 parsed the wrapper. Its Restricted execution policy stayed in effect. The direct Node build above exited 0 after 135.324 seconds with two compiler warnings. The build used verified common, GBA and NES reports, 435 LF source files, 602 dependency files and 11 package archives. The protected 789-file stage passed `verifyWindowsStage` and all eight image pins matched. The audio registration has ABI 3 and `sound_endpoint`. The gamepad registration has ABI 1.

| Artifact | SHA256 or build ID |
| --- | --- |
| Registration | `f9abd9d53529d9253ee75a3576a565a49ed58c3eb2977ddd8951617a408653e8` |
| Launcher | `11b4bfcd6eb635c549cf7345718cfab8aed8b8b0b4c0a5cf403ffc63d5a8622a` |
| Original terminal entry | `0070540304a6dadd10bcad63bdce09c0427ac665e33d46f1a5512f2fe2725c6a` |
| Inventory | `7211579530642fe4c409f1c0cce2fb4e41dbe3ba78121cef1193d57e1c4288a9` |
| GBA | `778d41518caac133fd5fb02ce37a4f3ebefd180bab12bdd85cd0e9cf81462dd3` |
| NES | `5eee9acf9219a201234a40d374656d4362a6a65dbf83463069fa197024964bf8` |
| audio.dll | `c214ef10b6b7f950593e8d8f9c09953f4a309287ca33c318bda25f436489949d` |
| bridge.dll | `6a40a5f59e9ebc62613a1563ef3870c311966ed0bc22859321d307a9ffee1e5b` |
| fceumm.dll | `125ab0d18754d689509da857fa9df141cebbb142fd340a393f2ff4b455ab72e2` |
| files.dll | `2c247491d1f6c00b0d5b645b611d17dca2354a28a50b433e9cf00d1ac1aa2e47` |
| gamepad.dll | `5c094845e2fedfc8035cfed860166c70423eb97964e4914a967983590457794e` |
| images.dll | `e0fdd303fa7530f0e82bc291ef772f437affbaf00934d62b8b407260a7554cd7` |
| libretro-host.dll | `0f485da30c51bf2ee106694ae6652ca6cbb3c975003a463027d949f4cd194387` |
| restrict.dll | `16e7c9e3f8d0d86cf86b73acb0f4a79a4951191b1cb8fd9315944ae65b76b9be` |

Both warnings came from the pinned GBA libretro source, an unused rate parameter and a possible switch fallthrough. Neither changed the expected image. The initial redirected PowerShell call returned before the launcher result was available. A fresh PowerShell process started the launcher directly using `System.Diagnostics.ProcessStartInfo` with redirected streams, drained both streams and waited for the launcher. `doctor --json` exited 0 in 467 ms with empty standard error. The restricted mGBA probe reported Ready (ABI 4, serialization 11), as did FCEUmm (ABI 1, serialization 1). Storage was new and the diagnostic created no library. The default audio endpoint was available. Redirection left graphics, pixel measurements, focus and keyboard releases untested.

## Q1 and keyboard Q2

Use [generated cartridges](../../tests/fixtures/cartridges.mjs) outside the build and library. With Apple Clang on the fixture host, generate `sram.gba` and `rtc.gba` via `cartridgeRom('sram')` and `clockRom()`. Pass both as `{name,data}` entries in that order to [archive](../../tests/fixtures/archive.mjs) for `games.zip` (`.bytes`). Generate playable `nesRom({chrRam:true})` and unsupported `nesRom({mmc3:true})`. Verify each SHA-256 after copying.

### Manual checks in Windows Terminal

Complete these five checks in a visible Windows Terminal session with a physical keyboard. Disconnect the network and pad. Open fresh PowerShell in Windows Terminal without build tools, MSYS, WSL or npm. Set `$player` to the recorded absolute directory.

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

### Automated keyboard observations in ConPTY

WIN32A ran in isolated 144 × 52 Windows pseudoconsoles with a fresh PowerShell process per launch. The driver supplied focus and key release reports. These are synthetic terminal events. They do not establish Explorer drag and drop, physical key releases or visible Windows Terminal rendering.

After focus returned, Add displayed an editable quoted path containing a space and `森.gba`. Enter reviewed the copy and a second confirmation added it. GBA played in Blocks. The driver muted audio in Settings, remapped A to V and released B, Right and Space independently. Hold returned from 4× to 1×. Slot 1 saved. Ctrl+D returned exit 0 with no remaining job processes. The driver did not capture a separate detach message.

A fresh launch without arguments resumed GBA with the remap, mute and manual slot intact. Blocks reported an unconfirmed pane size. Save & return home cleared automatic launch. Right expanded the slot and backup actions and Left collapsed them. Cancelling the RTC choice in the ZIP returned to the editable path. The duplicate SRAM choice kept one game and the same game index. Replacing a reviewed RTC copy with SRAM before confirmation produced “Selection changed. Choose it again.” All 26 non-lock files kept their names and bytes.

Mapper 4 was refused with a mapper 0 hint. The same 26 files remained unchanged. The CHR RAM NES game opened in Blocks with its own default Z/X mapping. After remapping A to C, saving slot 1 and detaching, both launcher and PowerShell exited 0 and the job was empty. A fresh no-argument launch resumed NES with C/X, mute and the saved slot. Save & return home cleared the target without changing GBA.

With the keyboard query unanswered, the player explained that holds require repeats and keys expire after 150 ms. B was present at 115 ms and absent by 225 ms. With one repeat at 90 ms it was present 122 ms after the repeat and absent by 214 ms. These observations bracket expiry with scheduling overhead. In Toggle mode successive Space presses selected 4× then 1×.

Each game had one Resume action. Right showed its named slot and backup actions and Left collapsed them. Switching back from NES resumed GBA with V and Hold. NES retained C and Toggle. After Home, a fresh launch showed Select console. The final list showed two games. Catalog revision 19 had no automatic target, GBA was at revision 8 and NES at 11. All four automatic and manual manifest hashes matched their saved references.

All six launcher and PowerShell sessions exited 0 with empty jobs. Both detach results were confirmed by reopening. Neither capture showed a separate Ctrl+D confirmation. The first setup capture included a warning fragment and some wide cells reconstructed imperfectly. The driver exited 0 and the original 789 files matched after testing. The test did not disable networking on the PC. A physically disconnected run, visible rendering and audible output remain unverified.

## Evidence from disposable QA copies

Run each command separately from the verified test checkout with a fresh private profile and empty protected sibling for each. Use the [recovery isolation procedure](windows-recovery.md#inputs-and-isolation) with the combined stage in `Win32A` as the ACL source, the registration and launcher hashes above in `Win32Pin` and `Win32Launcher`, and the new directory in `Stage`. Set `KnownLocal` to the independently verified empty profile's Local AppData. Set `Win03` to the checked fixture directory containing `sram.gba`, `rtc.gba` and `ram.nes`. Set `UcrtBin` to the pinned compiler directory. Use a separate fresh sibling and profile for a failed group retry.

```powershell
& $NodeExe --experimental-ffi --no-global-search-paths tests/fixtures/windows-player.mjs sram rtc nes
```

The combined import and storage driver generates its own games. It loads audio into the offline sink only.

```powershell
& $NodeExe --experimental-ffi --no-global-search-paths tests/fixtures/windows-combined.mjs
```

Preserve the original candidate. Label resealed harnesses and synthetic results separately. Match registration, DLLs and role checks.

- [x] For each system interrupt import at the [decided cut](../../tests/data/import.test.mjs) before replacing `library.json`. Reopen under lock. Require a fresh restricted `probeImport(system)` matching the build ID, one commit and intact input bytes.
- [x] Check inert DLL decoys beside a game, in the caller directory and on PATH never map. Reject a changed registered DLL.
- [x] Start storage before audio loads. After audio binds, exit the worker between publication and receipt. Retry paused. Require replacement to confirm the same revision once with the pinned audio mapping. Storage must refuse audio binding.
- [ ] In a populated library check that interrupted import preserves unrelated saves. The isolated recovery checks each started empty.
- [ ] Negative controls for the replacement worker on native Windows remain open for wrong handles, paths, bytes and extra images.
- [x] For both controlled adapter restores match all decoded XRGB8888-LE pixels before stepping. Match the next B + Right picture and state markers against uninterrupted play. Fixed counts below apply only to the controlled [GBA](../../tests/systems/windows-gba.test.mjs) and [NES](../../tests/systems/windows-nes.test.mjs) sequences.
- [x] GBA after 12 neutral steps and one A has LE16 boot, frame and keys at state offsets `0x1000`, `0x1002`, `0x1004` of `1,12,1`. Next expect `1,13,0x12`. Compare live `readMemory()` with all 32768 saved bytes. Seed a fresh machine with only those bytes via `seedMemory`. After 12 neutral steps require `2,11,0`, battery byte 1 still `0x3c` and last byte `0x6d`.
- [x] Restore the RTC game separately. Advance injected civil time across a minute. Check seven BCD bytes at `0x21000` against local time and the RTC1 offset and latch. Leave the PC clock unchanged.
- [x] CHR RAM NES after 12 neutral steps, A and two neutral steps has count 11 and pad 0. Next expect 12 and `0x82`. Verify RAM and CHRR tags and lengths first. Tile 3's high plane stays all `ff` and pixel (40,40) stays red through restore and the next input.

### Combined recovery results

WIN32C stopped before any player checks because the harness tried to create folders already occupied by source archives. WIN32D at `c6b8c1c8ca044721e35f22f10d8930358d5c2de4` kept generated games under separate folders. All seven invocations completed in 29.699 seconds with driver exit 0 and empty standard error. The resealed QA launcher SHA256 was `e8b2d9f1774e4c12b6a8dbf478b597d72e268ae325af92af47be42f91f591bd9`.

Each isolated import exited 73 intentionally before catalog publication. Reopening ran one restricted probe per console and recovered a single entry at revision 2. The GBA detach lost its reply at sequence 2. Retry confirmed revision 3 once, and reopening restored frame 8 with previous revision 2 intact. The replacement worker verified the inherited audio mapping and refused direct audio access. The output sink was offline. Mapper 4 and the substituted NES DLL were refused. Decoys stayed unused and the write canary was intact. No staged processes or profile library remained. All 789 original files matched.

### Adapter results

WIN32B ran all three groups on Windows from `2f05ad9539e28d58901c70b4860842c66f6f0f7b` in 6.440 seconds. The driver and all three launcher invocations exited 0. The QA launcher SHA256 was `54bd499b673b5c499375d5e4ce03e0fee5c04826bc11b2a4d324e0c93e5452be`. Each restricted restore reproduced the full decoded frame before stepping. The next input matched uninterrupted execution. The clockless game booted again from battery bytes alone. The clocked game crossed the injected minute. CHR RAM retained the modified red tile. The original 789 files matched afterward, and no fixture processes remained.

| Fixture | First picture SHA256 | Next picture SHA256 |
| --- | --- | --- |
| sram | `f3b3bb46834245c67906288ac182a39bcb9ced5349e1e67befb7427f881b638d` | `b1e5733ba1a35fdbd0511be3b2c72ebf41d585532b683713c8a26f126f85eebe` |
| rtc | `be73a03b2e726a11f48307353497207c08bdff589c73a1bd354391019e51483e` | `4f11d7892bd8101c9b1fe0275071d6280341e0a279ef8753b16f4e948d1f79d7` |
| nes | `723c9cf5cd23b5b3dd39c208b99a9407eb25b4d98e359db81cef77aee7b02fbc` | `f74d831153287ac3f9367dfb28f9af6f0aaa313169be28f88b5b624dbfaa7a50` |

These are controlled adapter checks. The keyboard journey separately exercises detaching and relaunching the player.

## Q4 picture, timing and sound

### Manual picture and sound checks

Use the verified private build and a fresh disposable library. Record the terminal build, actual grid and pane pixels, the negotiated mode, fallback message and default audio device. Keep Windows volume and output settings unchanged.

- [ ] Resize from 80 × 24 to 120 × 36 and back in menus, during play and while paused for each console. Check the selection, prompts, color art where it fits and the restored shell for stray probe text.
- [ ] With Fit selected, measure the picture against the cell dimensions. Allow cell rounding around 3:2 for GBA and 128:105 for NES. Force Blocks, then restore automatic graphics. Check the reason for fallback on an oversized frame and verify the preference survives. Count Sixel only if a negotiated, fitting transfer is visible.
- [ ] Listen to menu cues and each game at 1×. Check pitch, the shared cap, a lower game level, menu switches, mute and the 4× mute option. Pause, resume and return Home without hearing stale sound.
- [ ] With a removable output, check real endpoint loss during play. Confirm silent play, input, a successful slot save and a visible retry prompt. Reconnect and retry without restarting or hearing queued samples.

### Controlled checks

Use the [same isolation and pins](#evidence-from-disposable-qa-copies) for each command. Each driver generates its own inputs. Use a new protected sibling and empty profile per invocation. Keep the original stage intact.

```powershell
& $NodeExe --experimental-ffi --no-global-search-paths tests/fixtures/windows-timing.mjs gba nes
& $NodeExe --experimental-ffi --no-global-search-paths tests/fixtures/windows-output.mjs menu
& $NodeExe --experimental-ffi --no-global-search-paths tests/fixtures/windows-output.mjs game
```

The silent [timing driver](../../tests/fixtures/windows-timing.mjs) counts completed emulation steps against elapsed time and the [independent hardware clocks](../../tools/checks/timing.mjs). It samples at least 60 active seconds at 1×, five at 4× and five back at 1×. The stripe and NMI counter check progress between sampled pictures. Memory receipts count accepted test frames only. They cannot measure visible redraws.

The [output driver](../../tests/fixtures/windows-output.mjs) plays a brief menu cue and a generated 512 Hz GBA signal through the default endpoint. It injects one device-change indication in the disposable runner. Native sample counts cannot establish perceived loudness, pitch or physical device recovery.

### Windows measurements

WIN34A ran four isolated PowerShell sessions under ConPTY with the unchanged WIN32A launcher, generated cartridges and synthetic input. At 80 × 24 and 120 × 36, GBA occupied 69 × 23 and 105 × 35 cells. NES occupied 56 × 23 and 85 × 35. With reported 10 × 20 cells both ratios were within half a cell. The HUD used the last row. Play and pause resized, selection persisted, and the console picker retained color artwork. No probe text appeared in captured prompts. All jobs exited 0 with no survivors.

Automatic output used Blocks with “Pane size unconfirmed”. Forced Blocks worked without a retry message. Synthetic pixel and device replies, including oversized dimensions, produced “Graphics unconfirmed”. No Sixel transfer was observed. The separate size-limit fallback passed in the controlled OpenTUI test on Mac. On the original build G after a resize could restore the initial grid. A warning fragment also appeared on the initial Home screen.

WIN34B used two disposable copies of WIN32A with the output driver at `06e4cb3`. The default WASAPI output consumed one 17.11 ms menu cue at 20%. A game request of 40% respected the 20% cap. The cumulative native played counters were 3,277 at 1×, 4,588 after leaving muted 4× and 5,898 after explicit retry. The queue emptied at 4× and on injected loss. The runner reported “Audio off · M Retry”, advanced with input and committed a slot in silence. Retry stayed silent while paused and opened a fresh stream on resume. Returning Home committed revision 3. Both drivers exited 0 and the pristine 789 files matched afterward. These counts alone cannot prove that each reopened stream produced fresh sound.

WIN34C ran the silent timing driver at `f71fb1e` against WIN32A. Error compares steps with elapsed controller time at 59.727501 Hz for GBA and 60.098814 Hz for NES, multiplied by the selected speed. All six windows passed the 1% tolerance. Both consoles committed 15 saves without failure and exited 0 at revision 16. The last saved pictures matched the paused frames at 5,211 for GBA and 5,249 for NES.

| Console | Speed | Active seconds | Steps | Memory receipts | Error |
| --- | --- | --- | --- | --- | --- |
| GBA | 1× | 60.131 | 3,592 | 1,288 | -0.0052% |
| GBA | 4× | 5.115 | 1,222 | 116 | 0.0318% |
| GBA | 1× | 5.107 | 305 | 110 | -0.2024% |
| NES | 1× | 60.142 | 3,615 | 1,289 | 0.0108% |
| NES | 4× | 5.129 | 1,233 | 113 | 0.0167% |
| NES | 1× | 5.108 | 307 | 109 | 0.0934% |

### Rebuilt players

WIN34D at `0cee396` uses the controller's current grid when recreating the Windows view. Only the view, bound registry, registration and launcher changed from WIN32A. Both restricted probes reported Ready and `doctor` exited 0. The registration SHA256 was `73fff7c0015dda1bef58deb28041b382d957b1d6475baff79f17a2f4d2e94499` and the launcher SHA256 was `ef2df49de104b5d391fa37ddb8af9811bc64a16a78da68e34a47a0505c14b4b3`.

WIN34E checked two independent ConPTY jobs using WIN34D. After resizing and pressing G, the observer cleared its own buffer and waited for a new paint. GBA retained 105 × 35 and NES retained 85 × 35 cells with the HUD on row 36. Shrinking restored 69 × 23 and 56 × 23 with the HUD on row 24. Paused round trips kept Saves selected on GBA and Settings on NES. Both used Blocks, exited 0 and left no processes. Neither muted startup showed the warning. Mute prevented the menu worker from starting, so this did not test the warning fix.

WIN34F at `ea394fd` also applies the existing interactive FFI warning filter to the Windows menu worker. Redirected warnings remain available. The offline build took 42.398 seconds. All 789 files were checked against WIN32A. Differences were limited to the view, CLI, menu audio, terminal entry, bound registry, registration and launcher. The two core IDs and all eight DLL hashes in the [WIN32A table](#verified-private-build) were unchanged. Both builds passed verification before and after `doctor`, which exited 0 with both restricted probes Ready and a default audio endpoint available.

For checks on WIN34F set `Win32A` to the pristine WIN34F directory and use the matching pins below. Keep the original WIN32A inputs for the earlier measurements.

| WIN34F artifact | SHA256 |
| --- | --- |
| Registration (`Win32Pin`) | `6878a7fe3e282ac9e5a987d595883cc5391e7a272eb456025d312a78cc5e28fd` |
| Launcher (`Win32Launcher`) | `20e6c2de5d20454bc2c96e37c4c612c597b932af8f2802d571b42de0256340dc` |
| Terminal entry | `7a83354d782f61d5aed3aa3bdd606df5d541d996f28edca2c1734ed576f05b50` |
| Inventory | `a61d7f297cebe21e8b9c3d7acb1e64d8a8676122e35eaacc49922d670fde3c8c` |

WIN34G repeated the output checks on separate disposable copies of WIN34F. The 20% move cue lasted 17.05 ms. The generated GBA signal respected the 20% cap, muted at 4× and allowed a silent slot save after simulated output loss. The initial stream, return from 4× and explicit retry each required the played count to exceed the previous stopped count and a nonzero first sample reading. The cumulative counts were 3,932, 6,554 and 11,797 respectively. Both checks exited 0. Redirected diagnostics retained the FFI warning.

A separate ConPTY session used the unchanged WIN34F launcher with menu cues at 1% and music off. No warning fragment appeared in the 2,798 startup bytes or through exit. The console picker used color. After muting via Settings, GBA retained 105 × 35 cells and the last-row HUD after G at 120 × 36. Save & return home and Quit succeeded. The original files matched after all three checks and no processes remained.

These checks establish automated Blocks output and stream activity. The visible terminal, actual frame presentation, audible levels and pitch, and physical output loss remain open in the [manual checks](#manual-picture-and-sound-checks).
