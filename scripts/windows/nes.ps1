#requires -Version 5.1
[CmdletBinding()]
param(
    [string]$NodeExe, [string]$UcrtBin, [string]$Packages,
    [string]$FceummTar, [string]$Recipe, [string]$RecipeSha256
)
$ErrorActionPreference = 'Stop'
& (Join-Path $PSScriptRoot 'build.ps1') -Core nes -Nes @PSBoundParameters
