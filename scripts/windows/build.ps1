#requires -Version 5.1
<#
Use the same absolute local paths and approved recipe digest as preflight.ps1.
-Core all checks both consoles. Omit one archive to stage the other independently.
-Audio includes the verified shared-mode output and endpoint probe.
-Gba links the private GBA bridge. Without it, the GBA inputs stay unlinked.
-Nes links the private NES host and core. Without it, the NES inputs stay unlinked.
-KeyboardGba publishes the private GBA keyboard player without devices.
-KeyboardBoth requires both archives and publishes the GBA and NES keyboard player.
-CombinedPlayer requires both archives and publishes both consoles with audio and gamepad.
Other stages include tames.exe for private component checks only.
Keep the post-link executable digest outside the pinned registration.
#>
[CmdletBinding()]
param(
    [ValidateSet('common', 'gba', 'nes', 'all')][string]$Core = 'all',
    [string]$NodeExe, [string]$UcrtBin, [string]$Packages,
    [string]$MgbaTar, [string]$FceummTar,
    [string]$Recipe, [string]$RecipeSha256, [switch]$Audio, [switch]$Gba, [switch]$Nes,
    [switch]$KeyboardGba, [switch]$KeyboardBoth, [switch]$CombinedPlayer
)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

if ($CombinedPlayer) {
    if ($KeyboardGba -or $KeyboardBoth -or $Core -ne 'all' -or !$MgbaTar -or !$FceummTar) {
        throw 'Use both console inputs and no keyboard-only switches for -CombinedPlayer.'
    }
    $Gba = $true
    $Nes = $true
    $Audio = $true
} elseif ($KeyboardBoth) {
    if ($KeyboardGba -or $Audio -or $Core -ne 'all' -or !$MgbaTar -or !$FceummTar) {
        throw 'Use both console inputs and no devices for -KeyboardBoth.'
    }
    $Gba = $true
    $Nes = $true
} elseif ($KeyboardGba) {
    if ($Audio -or $Nes -or $FceummTar -or $Core -notin 'gba', 'all') {
        throw 'Use only GBA inputs for private keyboard play.'
    }
    $Core = 'gba'
    $Gba = $true
}
if ($Core -eq 'all') {
    if (!$FceummTar -and $MgbaTar) { $Core = 'gba' }
    if (!$MgbaTar -and $FceummTar) { $Core = 'nes' }
}
if ($Gba -and $Core -notin 'gba', 'all') { throw '-Gba requires GBA inputs.' }
if ($Nes -and $Core -notin 'nes', 'all') { throw '-Nes requires NES inputs.' }
$PSBoundParameters['Core'] = $Core
[void]$PSBoundParameters.Remove('Audio')
[void]$PSBoundParameters.Remove('Gba')
[void]$PSBoundParameters.Remove('Nes')
[void]$PSBoundParameters.Remove('KeyboardGba')
[void]$PSBoundParameters.Remove('KeyboardBoth')
[void]$PSBoundParameters.Remove('CombinedPlayer')
$reports = & (Join-Path $PSScriptRoot 'preflight.ps1') @PSBoundParameters

# Create a new sibling of the library and Temp with an owner-only DACL at birth.
$parent = [Environment]::GetFolderPath('LocalApplicationData')
if ($parent -notmatch '^[A-Za-z]:\\') { throw 'Use local NTFS for Local AppData.' }
$drive = [IO.DriveInfo]::new($parent.Substring(0, 3))
if ($drive.DriveType -ne 'Fixed' -or $drive.DriveFormat -ne 'NTFS') { throw 'Use fixed NTFS for staging.' }
$part = $drive.Name
foreach ($name in $parent.Substring(3).Split('\')) {
    $part = [IO.Path]::Combine($part, $name)
    if ([IO.File]::GetAttributes($part) -band [IO.FileAttributes]::ReparsePoint) {
        throw 'Local AppData must not traverse a reparse point.'
    }
}
$stage = [IO.Path]::Combine($parent, 'Tames-stage-' + [guid]::NewGuid().ToString('N'))
if (Test-Path -LiteralPath $stage) { throw 'Expected a new build directory.' }
$owner = [Security.Principal.WindowsIdentity]::GetCurrent().User
$acl = [Security.AccessControl.DirectorySecurity]::new()
$acl.SetOwner($owner)
$acl.SetAccessRuleProtection($true, $false)
$rule = [Security.AccessControl.FileSystemAccessRule]::new(
    $owner, 'FullControl', 'ContainerInherit, ObjectInherit', 'None', 'Allow')
$acl.AddAccessRule($rule)
$dir = [IO.Directory]::CreateDirectory($stage, $acl)
$actual = $dir.GetAccessControl()
$rules = $actual.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])
if (($dir.Attributes -band [IO.FileAttributes]::ReparsePoint) -or !$actual.AreAccessRulesProtected -or
    $actual.GetOwner([Security.Principal.SecurityIdentifier]) -ne $owner -or $rules.Count -ne 1 -or
    $rules[0].IdentityReference -ne $owner -or $rules[0].AccessControlType -ne $rule.AccessControlType -or
    $rules[0].FileSystemRights -ne $rule.FileSystemRights -or $rules[0].InheritanceFlags -ne $rule.InheritanceFlags -or
    $rules[0].PropagationFlags -ne $rule.PropagationFlags) {
    throw 'Expected a private build directory owned by the current user.'
}

# Only the just-verified Node and the direct preflight output enter this step.
$start = [Diagnostics.ProcessStartInfo]::new()
$start.FileName = [IO.Path]::GetFullPath($NodeExe)
$start.WorkingDirectory = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\..'))
$start.Arguments = '--no-global-search-paths --input-type=module -'
$start.UseShellExecute = $false
$start.RedirectStandardInput = $true
$envMap = $start.EnvironmentVariables
$envMap.Clear()
$envMap['SystemRoot'] = [IO.Path]::GetDirectoryName([Environment]::SystemDirectory)
$envMap['PATH'] = [Environment]::SystemDirectory
$envMap['Stage'] = $stage
if ($Audio) { $envMap['Audio'] = '1' }
if ($Gba) { $envMap['Gba'] = '1' }
if ($Nes) { $envMap['Nes'] = '1' }
if ($KeyboardGba) { $envMap['KeyboardGba'] = '1' }
if ($KeyboardBoth) { $envMap['KeyboardBoth'] = '1' }
if ($CombinedPlayer) { $envMap['CombinedPlayer'] = '1' }
$envMap['Core'] = $Core.ToLowerInvariant()
$envMap['Reports'] = $reports
$envMap['Packages'] = $Packages
$envMap['UcrtBin'] = [IO.Path]::GetFullPath($UcrtBin)
$envMap['Recipe'] = $Recipe
$envMap['MgbaTar'] = $MgbaTar
$envMap['FceummTar'] = $FceummTar
$child = [Diagnostics.Process]::Start($start)
try {
    $child.StandardInput.WriteLine("import {stageWindows} from './scripts/inputs.mjs'")
    $child.StandardInput.WriteLine("stageWindows(process.env.Stage, process.env, process.execPath)")
    $child.StandardInput.Close()
    # Each optional recipe adds its own bounded compiler and build calls.
    $timeoutMs = 90000
    if ($Gba) { $timeoutMs += 510000 }
    if ($Nes) { $timeoutMs += 900000 }
    if (!$child.WaitForExit($timeoutMs)) {
        $child.Kill()
        throw 'Windows staging timed out.'
    }
    if ($child.ExitCode -ne 0) { throw 'Windows staging failed.' }
    $launcher = Get-FileHash -LiteralPath (Join-Path $stage 'tames.exe') -Algorithm SHA256
    Write-Verbose ("Private launcher SHA256 " + $launcher.Hash)
    if ($KeyboardGba -or $KeyboardBoth -or $CombinedPlayer) {
        $private = [IO.Path]::Combine($parent, 'Tames-private-' + [guid]::NewGuid().ToString('N'))
        [IO.Directory]::Move($stage, $private)
        $stage = $private
    }
    Write-Output $stage
} finally {
    $child.Dispose()
}
