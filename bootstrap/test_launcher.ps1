# Lightweight checks for the actual PowerShell and Windows shortcut artifacts.
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
. (Join-Path $root 'Start Mymio.ps1') -FunctionsOnly

function Assert-Mymio([bool]$Condition, [string]$Message) {
    if (-not $Condition) { throw $Message }
}
$testFolder = Join-Path $root ('.runtime\verification\shortcut-' + [Guid]::NewGuid().ToString('N'))
$beforePolicy = Get-ExecutionPolicy -Scope CurrentUser
$created = @(New-MymioShortcuts -Directory (Join-Path $testFolder 'Desktop with spaces'))
Assert-Mymio ($created.Count -eq 3) 'Expected three app shortcuts in the requested directory.'
Assert-Mymio ((Split-Path -Leaf $created[0].Path) -eq 'Yap!.lnk') 'The new shortcut must use the Yap! name.'
$shell = New-Object -ComObject WScript.Shell
try {
    $link = $shell.CreateShortcut($created[0].Path)
    try {
        Assert-Mymio ($link.TargetPath -eq $MymioPowerShell) 'Shortcut must target the installed Windows PowerShell.'
        Assert-Mymio ($link.Arguments.Contains('-File "' + $MymioScript + '"')) 'The script filename must be quoted as a file argument.'
        Assert-Mymio ($link.Arguments.Contains('-ExecutionPolicy RemoteSigned')) 'Use a process-only RemoteSigned policy.'
        Assert-Mymio (-not ($link.Arguments -match 'Bypass|EncodedCommand|\.vbs')) 'Shortcut must use the readable PowerShell source.'
        Assert-Mymio ($link.WorkingDirectory -eq $root) 'Shortcut must resolve the workspace independent of the caller directory.'
    } finally { [Runtime.InteropServices.Marshal]::FinalReleaseComObject($link) | Out-Null }
    $conflictFolder = Join-Path $testFolder 'Existing shortcut'
    [IO.Directory]::CreateDirectory($conflictFolder) | Out-Null
    $other = $shell.CreateShortcut((Join-Path $conflictFolder 'Yap!.lnk'))
    try { $other.TargetPath = Join-Path $env:SystemRoot 'System32\notepad.exe'; $other.Save() } finally { [Runtime.InteropServices.Marshal]::FinalReleaseComObject($other) | Out-Null }
    $rejected = $false
    try { New-MymioShortcuts -Directory $conflictFolder | Out-Null } catch { $rejected = $true }
    Assert-Mymio $rejected 'An unrelated existing shortcut must be preserved.'
} finally { [Runtime.InteropServices.Marshal]::FinalReleaseComObject($shell) | Out-Null }
Assert-Mymio ((Get-ExecutionPolicy -Scope CurrentUser) -eq $beforePolicy) 'Shortcut creation must not change the user execution policy.'
$icon = New-Object Drawing.Icon((New-MymioIcon))
try { Assert-Mymio ($icon.Width -eq 64 -and $icon.Height -eq 64) 'The shortcut icon must load as a Windows icon.' } finally { $icon.Dispose() }
Assert-Mymio (Test-MymioHealth ([pscustomobject]@{ status='ok'; version='0.1.0'; engine_available=$true; training_available=$false })) 'Expected a valid Heart response to be recognized.'
Assert-Mymio (-not (Test-MymioHealth ([pscustomobject]@{ status='ok' }))) 'An unrelated local service must not be treated as Mymio.'
Assert-Mymio ((Get-MymioReadyMessage ([pscustomobject]@{ engine_available=$false; message='Selected NVIDIA GPU is unavailable.' })) -match 'Workspace connected; speech needs setup.*Selected NVIDIA GPU is unavailable.*Quit MyMio Core.*Setup / repair') 'A reachable workspace must show the actual repair reason without claiming speech is ready.'
Assert-Mymio ((Get-MymioReadyMessage ([pscustomobject]@{ engine_available=$true; ffmpeg_available=$false })) -match 'audio tools need repair') 'Missing audio tools must remain actionable.'
Assert-Mymio ((Get-MymioReadyMessage ([pscustomobject]@{ engine_available=$true; ffmpeg_available=$true })) -match '^Workspace ready') 'A working speech runtime should show the normal launch guidance.'
$script:openedAddress = $null
function Start-Process { param([string]$FilePath) $script:openedAddress = $FilePath }
Open-MymioVoices
Assert-Mymio ($openedAddress -eq 'http://127.0.0.1:8765/live/voices/') 'The default launcher action must open My Voices.'
$Application = 'Studio'
Open-MymioVoices
Assert-Mymio ($openedAddress -eq 'http://127.0.0.1:8765/studio/voices/') 'The Studio shortcut must open its own My Voices screen.'
$script:MymioHealthReport = [pscustomobject]@{ desktop_browser_origin = 'http://mymio.localhost:8765' }
Open-MymioPage '/live/streamer/'
Assert-Mymio ($openedAddress -ceq 'http://mymio.localhost:8765/live/streamer/') 'New Heart must open the supported named loopback address.'
Open-MymioPage '/live/addons/'
Assert-Mymio ($openedAddress -ceq 'http://mymio.localhost:8765/live/addons/') 'The Add-ons action must open its manager on the same address.'
$script:MymioHealthReport.desktop_browser_origin = 'https://mymio.local'
function Test-MymioFriendlyOrigin { return $false }
Open-MymioVoices
Assert-Mymio ($openedAddress -ceq 'http://mymio.localhost:8765/studio/voices/') 'Untrusted HTTPS must fall back to the named loopback.'
function Test-MymioFriendlyOrigin { return $true }
Open-MymioVoices
Assert-Mymio ($openedAddress -ceq 'https://mymio.local/studio/voices/') 'Trusted HTTPS must open the short address.'
$script:MymioHealthReport.desktop_browser_origin = 'https://mymio.local.example'
Open-MymioVoices
Assert-Mymio ($openedAddress -ceq 'http://127.0.0.1:8765/studio/voices/') 'Unknown origins reported by Heart must use numeric loopback.'
Write-Output 'PowerShell launcher checks passed: shortcuts, Heart identification, My Voices default, named addresses, and fallback.'
