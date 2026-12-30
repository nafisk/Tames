#requires -Version 5.1
# Private GBA-only stage. Keep verification, directory protection and registration
# in the common builder. Never change the host's script execution policy.
[CmdletBinding()]
param(
    [string]$NodeExe, [string]$UcrtBin, [string]$Packages, [string]$MgbaTar,
    [string]$Recipe, [string]$RecipeSha256
)
$ErrorActionPreference = 'Stop'
& (Join-Path $PSScriptRoot 'build.ps1') -Core gba -Gba @PSBoundParameters
