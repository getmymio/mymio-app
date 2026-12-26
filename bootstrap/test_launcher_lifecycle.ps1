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

$cold = New-MymioLaunchState -Repair
Assert-Lifecycle ((Get-MymioConnectionAction $cold $false) -eq 'Start') 'A fresh stopped installation should start once.'
Assert-Lifecycle (Request-MymioStart $cold -Repair) 'The cold start should launch its bootstrap.'
Assert-Lifecycle ((Get-MymioConnectionAction $cold $false) -eq 'Waiting') 'A repeated health failure must wait for the existing startup.'
Assert-Lifecycle (-not (Request-MymioStart $cold)) 'An active bootstrap must not be launched twice.'
Assert-Lifecycle ($bootstrapCalls.Count -eq 1) 'Cold startup should own exactly one bootstrap.'
$cold.Bootstrap.HasExited = $true
Assert-Lifecycle ((Get-MymioConnectionAction $cold $true) -eq 'Ready') 'A completed startup should become ready.'
Assert-Lifecycle (-not $cold.RepairRequested) 'A successful first setup must not ask users to quit their new installation.'
Assert-Lifecycle ((Get-MymioConnectionAction $cold $false) -eq 'Stopped') 'An intentionally stopped Heart must stay stopped.'
Assert-Lifecycle (-not $cold.StartRequested) 'A disconnected Heart must wait for a human action.'
Assert-Lifecycle (Request-MymioStart $cold) 'The explicit Start Mymio action should recover a stopped Heart.'
Assert-Lifecycle ($bootstrapCalls.Count -eq 2) 'Explicit recovery should launch one new bootstrap.'
Assert-Lifecycle ((Get-MymioConnectionAction $cold $false) -eq 'Starting') 'Explicit recovery should show that it is starting.'

$attached = New-MymioLaunchState -Repair
Assert-Lifecycle ((Get-MymioConnectionAction $attached $true) -eq 'Ready') 'An already-running Heart should attach without a bootstrap.'
Assert-Lifecycle $attached.RepairRequested 'An existing service must still ask users to quit before repair.'
Assert-Lifecycle (-not $attached.Started) 'Attaching must not claim ownership of an external startup.'
for ($index = 0; $index -lt 3; $index++) {
    Assert-Lifecycle ((Get-MymioConnectionAction $attached $false) -eq 'Stopped') 'Quitting an attached Heart must never trigger automatic restart.'
}
Assert-Lifecycle ($bootstrapCalls.Count -eq 2) 'Losing an attached Heart must not create any process.'
Assert-Lifecycle (Request-MymioStart $attached -Repair) 'Setup / repair must be available after an attached Heart quits.'
Assert-Lifecycle ($bootstrapCalls.Count -eq 3 -and $bootstrapCalls[2].Repair) 'Repair must explicitly pass the setup flag.'

$smoke = New-MymioLaunchState
Assert-Lifecycle ((Get-MymioConnectionAction $smoke $false -AllowAutoStart $false) -eq 'Waiting') 'GUI smoke checks must not bootstrap missing engines.'

$otherRoot = 'D:\Sandbox\Mymio Portable'
$script:knownRoots = @($root, $otherRoot)
function Test-MymioInstallRoot([string]$Candidate) { return $Candidate -in $script:knownRoots }
function New-ProcessFixture([int]$Id, [int]$Parent, [string]$Name, [string]$Command, [DateTime]$Birth = [DateTime]::UtcNow) {
    return [pscustomobject]@{ ProcessId = $Id; ParentProcessId = $Parent; Name = $Name; CommandLine = $Command; CreationDate = $Birth }
}

$snapshot = @(
    (New-ProcessFixture 91001 0 'powershell.exe' "powershell.exe -NoProfile -STA -WindowStyle Hidden -ExecutionPolicy RemoteSigned -File `"$root\Start Mymio.ps1`""),
    (New-ProcessFixture 91002 0 'pythonw.exe' "pythonw.exe `"$otherRoot\bootstrap\tray.py`""),
    (New-ProcessFixture 91003 91002 'pythonw.exe' 'pythonw.exe -m uvicorn mymio_heart.app:app --host 127.0.0.1 --port 8765'),
    (New-ProcessFixture 91004 91003 'ffmpeg.exe' 'ffmpeg.exe -nostdin'),
    (New-ProcessFixture 91005 91002 'msedge.exe' 'msedge.exe http://127.0.0.1:8765/live/'),
    (New-ProcessFixture 91006 91002 'obs64.exe' 'obs64.exe'),
    (New-ProcessFixture 91007 0 'python.exe' 'C:\Other\.venv\Scripts\python.exe -m uvicorn other.app:app'),
    (New-ProcessFixture 91008 0 'powershell.exe' 'powershell.exe -File "D:\Other\Start Mymio.ps1"'),
    (New-ProcessFixture 91009 0 'powershell.exe' "powershell.exe -Command echo -File `"$root\Start Mymio.ps1`""),
    (New-ProcessFixture $PID 0 'powershell.exe' "powershell.exe -File `"$root\Start Mymio.ps1`""),
    (New-ProcessFixture 91010 91002 'python.exe' 'python.exe unrelated.py' ([DateTime]::UtcNow.AddMinutes(-1))),
    (New-ProcessFixture 91011 0 'node.exe' "node.exe `"$otherRoot\node_modules\.bin\..\next\dist\bin\next`" dev"),
    (New-ProcessFixture 91012 0 'python.exe' 'python.exe -m mymio_heart.normalization_worker')
)
$owned = @(Get-MymioInstances -Processes $snapshot)
Assert-Lifecycle ((($owned.ProcessId | Sort-Object) -join ',') -eq '91001,91002,91003,91004,91011,91012') 'Process discovery should match both Mymio roots and real workers only.'
$orphan = $snapshot | Where-Object ProcessId -eq 91004
Assert-Lifecycle ((@(Get-MymioInstances -Processes @($orphan) -PreviouslyOwned $owned)).Count -eq 1) 'A verified child must remain targeted after its parent exits.'
$orphan.CreationDate = $orphan.CreationDate.AddMinutes(1)
Assert-Lifecycle ((@(Get-MymioInstances -Processes @($orphan) -PreviouslyOwned $owned)).Count -eq 0) 'A reused child PID must not inherit ownership.'
Write-Output 'PowerShell lifecycle checks passed, including explicit restart, cross-install process discovery and process identity checks.'
