<# Readable entry point for Mymio Live. The shared launcher owns setup and Heart. #>
[CmdletBinding()]
param([switch]$Setup, [switch]$CreateShortcuts, [switch]$ShortcutOnly,
      [string]$ShortcutDirectory, [switch]$NoOpen, [switch]$SmokeTest)
& (Join-Path $PSScriptRoot 'Start Mymio.ps1') -Application Live @PSBoundParameters
