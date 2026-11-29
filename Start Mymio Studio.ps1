<# Readable entry point for Mymio Studio. Voices and models use the shared Heart. #>
[CmdletBinding()]
param([switch]$Setup, [switch]$CreateShortcuts, [switch]$ShortcutOnly,
      [string]$ShortcutDirectory, [switch]$NoOpen, [switch]$SmokeTest)
& (Join-Path $PSScriptRoot 'Start Mymio.ps1') -Application Studio @PSBoundParameters
