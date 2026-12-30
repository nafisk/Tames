# WIN33 recovery under a standard account

This procedure covers the Windows protection and recovery checks (Q5) on the private WIN30D keyboard GBA stage. It uses generated cartridges, the real launcher, restricted children and a disposable NTFS store. The controller acknowledges game pictures in memory. The shell case also uses a separate native console. The checks exercise process interruption, with no claim about hardware power loss.

## Inputs and isolation

Use the retained WIN30D stage from tree `2096ead626a11139d079ca535133a979a32c244a` and the matching WIN30 merge `f26c8d241c4c9eab4bf5e0c75723e66914914248` plus the two QA fixtures. Record the exact source revision or patch hashes, Windows 11 x64 build, account integrity, filesystem, Node and toolchain identity. Keep the source, installed dependencies, toolchain and copied stages in checked, owner-only local directories with no redirects. Use short canonical absolute paths. Run offline as a standard user. No NES, controller, sound component or real game is needed.

| WIN30D input | SHA256 |
| --- | --- |
| tames.exe | `c6c750c05450dc599cd00f1b4a4ff3ee3e600c32fb25256baabcba3065281d68` |
| registration.json | `786ead99a1e2da1028c6b220695eff02575707e7e512fd5716bd76939d73df0a` |
| Registered inventory | `ea9584d719f8dea86095164ff7d1c57ceedf355eb272cb409b2416bf264bcb9e` |
| bridge.dll | `6a40a5f59e9ebc62613a1563ef3870c311966ed0bc22859321d307a9ffee1e5b` |
| files.dll | `2c247491d1f6c00b0d5b645b611d17dca2354a28a50b433e9cf00d1ac1aa2e47` |
| images.dll | `e0fdd303fa7530f0e82bc291ef772f437affbaf00934d62b8b407260a7554cd7` |
| restrict.dll | `16e7c9e3f8d0d86cf86b73acb0f4a79a4951191b1cb8fd9315944ae65b76b9be` |

Start in the verified source directory with the checked Node 26.13.0 executable in `$Node`, the retained stage in `$env:Win30D` and the pinned UCRT64 bin directory in `$env:UcrtBin`. Set USERPROFILE and HOME to the new private profile and TEMP and TMP to its private scratch folder. Omit LOCALAPPDATA, TAMES_HOME and TERMGBA_HOME. For **readers** and **import** use a separate fresh disposable profile for each. Independently confirm the current token's Local AppData is inside that disposable profile and its Tames child is absent. Check the canonical path matches `$env:USERPROFILE\AppData\Local` from a fresh process with only these four variables, SystemRoot and the System32 PATH. Assign that exact Known Folder path to `$env:KnownLocal`. The launcher resolves the token's folder independently. Setting HOME, USERPROFILE or LOCALAPPDATA alone is insufficient. Stop on any mismatch. All other groups store data under their own copy's inputs directory.

## One PC invocation per group

Use the following function in Windows PowerShell 5.1. Run a single invocation at a time. Preserve private failure output before retrying only affected cases with fresh paths. Never run these copies as a player.

```powershell
function Invoke-Win33Group([string]$Group) {
    $parent = Split-Path -Parent $env:Win30D
    $env:Stage = Join-Path $parent ("q5-" + [guid]::NewGuid().ToString("N").Substring(0,8))
    if (Test-Path -LiteralPath $env:Stage) { throw "Expected a fresh path" }
    $acl = [IO.Directory]::GetAccessControl($env:Win30D)
    if (!$acl.AreAccessRulesProtected) { throw "Unprotected baseline" }
    $copy = [IO.Directory]::CreateDirectory($env:Stage, $acl)
    $actual = $copy.GetAccessControl()
    if (!$actual.AreAccessRulesProtected -or $actual.Sddl -ne $acl.Sddl) {
        throw "Stage permissions differ from the verified baseline"
    }
    & $Node --experimental-ffi --no-global-search-paths tests/fixtures/windows-save.mjs $Group
    if ($LASTEXITCODE -ne 0) { throw "WIN33 $Group stopped" }
    $prefix = $env:Stage + '\'
    $remaining = Get-Process -Name tames,node,console -ErrorAction SilentlyContinue |
        Where-Object { $_.Path -and $_.Path.StartsWith($prefix,[StringComparison]::OrdinalIgnoreCase) }
    if ($remaining) { throw "WIN33 $Group left a staged process" }
}
```

[The driver](../../tests/fixtures/windows-save.mjs) requires a new empty sibling directory with the same protected owner-only permissions as the verified stage. It checks the complete baseline against the registration and launcher pins, copies it, verifies the copy, composes the selected fixture and reseals its modules with the original launcher source and flags. Only the shell group also compiles the WIN07 console harness. Runtime children receive the launcher's restricted environment. The original stage supplies the pristine list command and is verified again on success. No product file or player flag selects a fault.

| Command | Required observation |
| --- | --- |
| `Invoke-Win33Group protect` | Inert bridge and dependency decoys beside the generated game, in the caller's working directory and on PATH. A valid restricted GBA probe can open the medium-integrity canary for reading and cannot open it for writing. Confirm the original PATH was stripped, play and save, refuse a junction root and UNC and alternate stream paths in Add and Backup. Substitute a different registered DLL at the bridge name and require a digest rejection. Remove both generated game and bridge from their original names. Require failed file identity admission, an unverified backup matching every game file except the lock, refusal to overwrite it and unchanged source bytes. |
| `Invoke-Win33Group import` | Stop with exit 73 before publishing the catalog primary after the managed import decision. Require the ready journal and pending decision digests. Pristine list refuses the unresolved decision. A fresh owner runs the restricted probe, recovers one managed copy, clears both journals and preserves the source. A new list shows one unplayed game. |
| `Invoke-Win33Group readers` | A second exclusive game lease returns EBUSY in under one second. Keep passive readers through manual save, Home and the next launch through detach. The old handles must retain the original bytes, fail current-name validation and differ in identity from new opens. Pause Home while its catalog decision is live. Pristine list must refuse it. Release publication, verify Home cleared the shortcut, resume the frozen frame, detach with the shortcut kept and retry list. Require one played game, a matching predecessor and advanced revisions. |
| `Invoke-Win33Group receipt` | Block fallback replacement with a writable handle. Require EBUSY, unchanged pair, paused position, busy game and no receipt. Release the blocker, retry, then drop only the committed worker response. Require EWORKER and uncertainty. Reacquire with the publication proof, confirm the original ticket once with shortcut unconfirmed, reject duplicate retry, verify both indexes remain unchanged and restore the saved picture in a new process. |
| `Invoke-Win33Group play` | After the initial capture, allow five active steps and block step six. Require progress and the step marker. From the last completed frame, check forced exit and rejected input, recover the committed picture, advance the game and play a second generated game. |
| `Invoke-Win33Group load` | Save slot one, resume, advance, pause and dispatch Load. Require a source trial followed by a verified load reply whose child stalls before exit. Check the shared deadline, unavailable result, paused source frame and pixels, retained lease, explicit resume, clean save and another game advancing. |
| `Invoke-Win33Group shell` | In a new private console, observe raw input with echo off, the alternate screen marker and a live runner. Explicitly hide the cursor with SetConsoleCursorInfo and verify it with GetConsoleCursorInfo before interruption. Interrupt only the fixture controller. Require controller and runner handles signaled, launcher exit 1, restored input and output modes, cursor and original screen marker. Reopen the last automatic position and verify the independent manual slot. |

The list command exposes short IDs and play status. The controller reads revisions separately. Home changes the shortcut. Detach can legitimately keep the catalog byte-for-byte unchanged, so the second catalog reader opens before the launch that replaces it and stays open until detach finishes.

## Four distinct cut points

Run each command separately. The new game already has a committed automatic position. Save a newer manual slot to establish two different indexes. Call the resulting primary revision N. Attempt a detach at the frozen manual frame. The worker observes the detach proof and records the old and staged hashes immediately adjacent to the actual native publication call for an existing target. It blocks at that point. The controller requires the marker, busy lock and absent receipt, then exits 73. The launcher drains the job before a fresh controller verifies the pair. The original automatic position and the independent slot must still verify.

| Command | Reopened primary | Reopened fallback | First restored position |
| --- | --- | --- | --- |
| `Invoke-Win33Group before-fallback` | N | N minus 1 | Original |
| `Invoke-Win33Group after-fallback` | N | N | Original |
| `Invoke-Win33Group before-primary` | N | N | Original |
| `Invoke-Win33Group after-primary` | N plus 1 | N | Frozen detach frame |

The two middle results need distinct markers even though the durable contents agree. A pass requires the expected pair hashes, generation validation, restored frame number and pixel digest, further progress and a confirmed Home save. Any missed marker, early crash, watchdog escape, process timeout, or missing final `passed:true` result fails the group.

## Windows observations

WIN33C used the QA fixtures at `e7e61faaba001c0a30e7587d99b2e9a99acf9bfb` (tree `5d77eff8ee0d988e49d9b81184adde1d4fee025e`, 436 LF files) with the WIN30D inputs above. The first attempt stopped at launcher exit 125 because copying the directory inherited permissions at the root. No store was created. Creating each empty sibling with the verified protected ACL fixed the test setup. A separate process checked the disposable Known Folder with exactly the six launcher variables. No production permission check changed.

The restricted probe could read the canary and could not write it. Decoys did not load. Substitution failed at the registered digest and removal failed at file identity. Backup preserved the missing game's files and reported unverified progress. The import exited 73 at the decision. Pristine list exited 1, then 0 after one fresh probe recovered one entry at revision 2.

Each save interruption hit its own marker and exited 73. Each reopen exited 0, matched the expected pixels and slot, advanced and saved to Home.

| Interruption | Primary revision | Fallback revision | Restored frame |
| --- | ---: | ---: | ---: |
| Before fallback | 2 | 1 | 1 |
| After fallback | 2 | 2 | 1 |
| Before primary | 2 | 2 | 1 |
| After primary | 3 | 2 | 6 |

The lost detach response was reconciled once at revision 3, sequence 2. Reopening the 3/2 pair restored frame 6. Passive handles held their old bytes. A second writer returned Busy in 28.060 ms. The game reached revision 5 and the catalog advanced from 3 through 4 to 6. Pristine list returned 1 during publication and 0 afterward.

| Stall | Blocked (ms) | Termination requested (ms) | Exit (ms) | Recovered (ms) |
| --- | ---: | ---: | ---: | ---: |
| Play | 22.285 | 9011.683 | 9040.980 | 9041.188 |
| Paused load | 2009.863 | 8024.629 | 8036.033 | 8281.409 |

Both stalls confirmed ownership through termination and advanced another game. The paused load preserved the source. Both children exited unsuccessfully as expected. The driver checked the failure without recording numeric child exit codes.

The first shell attempt stopped before interruption. WIN33D isolated a visible cursor despite the VT request. WIN33E at `5872278523f815e3fea9a9ce55080c47e2f86a6f` explicitly set and verified the hidden native cursor. On Windows 11 x64 build 26300.10251, fixed NTFS, medium integrity without elevation and Windows PowerShell 5.1.26100.10248, the console harness then interrupted only the generated controller. The launcher exited 1 as expected. The controller and runner exited. Both console modes, cursor size and visibility and the original HOME marker returned. Reopen verified revisions 2/1, automatic frame 1 and independent manual frame 6, then advanced and saved to Home. The console harness, reopen and driver each exited 0. The driver took 8.486 seconds.

All eleven groups passed across WIN33C and WIN33E. The retained 775-file stage matched afterward and no staged process remained. The cursor test establishes native console restoration. It leaves VT-only cursor hiding unverified.

## Evidence and limits

[WIN29's stalls](../../tests/fixtures/windows-stall.mjs) use the real monotonic clock on the PC. Record blocked, kill, exit and recovery milliseconds relative to the last completed frame or the paused load dispatch. Require the game busy at the marker and immediately before termination. Require confirmed exit and recovery within 10,000 ms. A trial exit must leave the source busy and paused. A runner exit must free the lease. The twenty-second escape is a failure. Launching another game is checked separately from the recovery interval.

Retain private traces, markers, profiles and stage paths outside the repository. Record only sanitized revision, input and QA launcher hashes, observed stages, timings, exit codes, shell and process checks, and gaps. Launcher exit 125 is a failure. Confirm the external job and both staged process sets are empty before cleanup. Keep a failed store for diagnosis. No broad process termination.

Review prior component evidence against the checked inputs before crediting it. WIN08E covers native and JS denial in probe and trial. WIN18D covers the earlier managed import boundaries. WIN17A covers failed reflush, ambiguity and Undo. WIN20C covers offline inspection and backup through the command and menu. WIN29 covers controlled-clock quarantine and view loss. WIN10C rejected mapper 4 on the separate Windows NES trial. WIN30D cannot independently qualify an NES mapper. Carry changed or unverified evidence forward.

This automated procedure uses synthetic actions and a memory view. It does not verify visible Windows Terminal warnings, a human typing after interruption, physical input or audible output. Record those observations separately if available. No shared runtime changes are included.
