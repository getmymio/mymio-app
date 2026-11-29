# Exercise the same state transitions and explicit actions used by the real GUI.
# Bootstrap is a controlled fake; no installed Heart or user process is touched.
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
. (Join-Path $root 'Start Mymio.ps1') -FunctionsOnly

function Assert-Lifecycle([bool]$Condition, [string]$Message) {
    if (-not $Condition) { throw $Message }
}
$script:bootstrapCalls = New-Object Collections.ArrayList
function Start-MymioBootstrap {
    param([switch]$Repair)
    $process = [pscustomobject]@{ HasExited = $false; ExitCode = 0; Repair = [bool]$Repair }
    [void]$script:bootstrapCalls.Add($process)
    return $process
}

$cold = New-MymioLaunchState
Assert-Lifecycle ((Get-MymioConnectionAction $cold $false) -eq 'Start') 'A fresh stopped installation should start once.'
Assert-Lifecycle (Request-MymioStart $cold) 'The cold start should launch its bootstrap.'
Assert-Lifecycle ((Get-MymioConnectionAction $cold $false) -eq 'Waiting') 'A repeated health failure must wait for the existing startup.'
Assert-Lifecycle (-not (Request-MymioStart $cold)) 'An active bootstrap must not be launched twice.'
Assert-Lifecycle ($bootstrapCalls.Count -eq 1) 'Cold startup should own exactly one bootstrap.'
$cold.Bootstrap.HasExited = $true
Assert-Lifecycle ((Get-MymioConnectionAction $cold $true) -eq 'Ready') 'A completed startup should become ready.'
Assert-Lifecycle ((Get-MymioConnectionAction $cold $false) -eq 'Stopped') 'An intentionally stopped Heart must stay stopped.'
Assert-Lifecycle (-not $cold.StartRequested) 'A disconnected Heart must wait for a human action.'
Assert-Lifecycle (Request-MymioStart $cold) 'The explicit Start Mymio action should recover a stopped Heart.'
Assert-Lifecycle ($bootstrapCalls.Count -eq 2) 'Explicit recovery should launch one new bootstrap.'
Assert-Lifecycle ((Get-MymioConnectionAction $cold $false) -eq 'Starting') 'Explicit recovery should show that it is starting.'

$attached = New-MymioLaunchState
Assert-Lifecycle ((Get-MymioConnectionAction $attached $true) -eq 'Ready') 'An already-running Heart should attach without a bootstrap.'
Assert-Lifecycle (-not $attached.Started) 'Attaching must not claim ownership of an external startup.'
for ($index = 0; $index -lt 3; $index++) {
    Assert-Lifecycle ((Get-MymioConnectionAction $attached $false) -eq 'Stopped') 'Quitting an attached Heart must never trigger automatic restart.'
}
Assert-Lifecycle ($bootstrapCalls.Count -eq 2) 'Losing an attached Heart must not create any process.'
Assert-Lifecycle (Request-MymioStart $attached -Repair) 'Setup / repair must be available after an attached Heart quits.'
Assert-Lifecycle ($bootstrapCalls.Count -eq 3 -and $bootstrapCalls[2].Repair) 'Repair must explicitly pass the setup flag.'

$smoke = New-MymioLaunchState
Assert-Lifecycle ((Get-MymioConnectionAction $smoke $false -AllowAutoStart $false) -eq 'Waiting') 'GUI smoke checks must not bootstrap missing engines.'
Write-Output 'PowerShell lifecycle checks passed: cold start, duplicate prevention, attached quit, explicit restart, repair handoff, and passive smoke mode.'
