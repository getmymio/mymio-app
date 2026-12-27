<#
The readable Windows launcher for Yap! by Mymio.

The desktop shortcut opens this file in Windows PowerShell. This script shows
a normal Windows window and starts the existing, local bootstrapper as needed.
It does not change the machine's execution policy or download launcher code.
Inspect this file and bootstrap/windows.ps1 to review the Windows launch flow.
#>
[CmdletBinding()]
param(
    [ValidateSet('Live', 'Studio')][string]$Application = 'Live',
    [switch]$Setup,
    [switch]$CreateShortcuts,
    [switch]$ShortcutOnly,
    [string]$ShortcutDirectory,
    [switch]$NoOpen,
    [switch]$FromCore,
    [switch]$SmokeTest,
    [switch]$FunctionsOnly
)

$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
Add-Type -AssemblyName System.Net.Http
$script:MymioRoot = $PSScriptRoot
$script:MymioScript = $PSCommandPath
$script:MymioPowerShell = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
$script:MymioLogs = Join-Path $MymioRoot '.runtime\logs'
$script:MymioHeartOrigin = 'http://127.0.0.1:8765'
$script:MymioNamedOrigin = 'http://mymio.localhost:8765'
$script:MymioFriendlyOrigin = 'https://mymio.local'
$script:MymioHealthReport = $null
. (Join-Path $MymioRoot 'bootstrap\launcher-processes.ps1')

function New-MymioIcon {
    $path = Join-Path $MymioRoot '.runtime\mymio.ico'
    if (Test-Path -LiteralPath $path) { return $path }
    [IO.Directory]::CreateDirectory((Split-Path -Parent $path)) | Out-Null
    $bitmap = New-Object Drawing.Bitmap(64, 64)
    $graphics = [Drawing.Graphics]::FromImage($bitmap)
    $brush = New-Object Drawing.SolidBrush([Drawing.ColorTranslator]::FromHtml('#ef957f'))
    $png = New-Object IO.MemoryStream
    try {
        $graphics.Clear([Drawing.ColorTranslator]::FromHtml('#1b1d21'))
        $graphics.SmoothingMode = [Drawing.Drawing2D.SmoothingMode]::AntiAlias
        $heights = @(18, 30, 42, 25, 14)
        for ($index = 0; $index -lt $heights.Count; $index++) {
            $x = 14 + $index * 8
            $y = [int]((64 - $heights[$index]) / 2)
            $graphics.FillRectangle($brush, $x, $y, 4, $heights[$index])
            $graphics.FillEllipse($brush, $x, $y - 2, 4, 4)
            $graphics.FillEllipse($brush, $x, $y + $heights[$index] - 2, 4, 4)
        }
        $bitmap.Save($png, [Drawing.Imaging.ImageFormat]::Png)
        $payload = $png.ToArray()
        $file = [IO.File]::Create($path)
        $writer = New-Object IO.BinaryWriter($file)
        try {
            $writer.Write([uint16]0); $writer.Write([uint16]1); $writer.Write([uint16]1)
            $writer.Write([byte]64); $writer.Write([byte]64); $writer.Write([byte]0); $writer.Write([byte]0)
            $writer.Write([uint16]1); $writer.Write([uint16]32)
            $writer.Write([uint32]$payload.Length); $writer.Write([uint32]22)
            $writer.Write([byte[]]$payload)
        } finally { $writer.Dispose(); $file.Dispose() }
    } finally { $png.Dispose(); $brush.Dispose(); $graphics.Dispose(); $bitmap.Dispose() }
    return $path
}

function New-MymioShortcuts {
    param([string]$Directory)
    $icon = New-MymioIcon
    $destinations = if ($Directory) { @([IO.Path]::GetFullPath($Directory)) } else {
        @([Environment]::GetFolderPath('DesktopDirectory'), (Join-Path ([Environment]::GetFolderPath('Programs')) 'Yap! by Mymio'))
    }
    # This Windows COM object writes ordinary .lnk files. No .vbs is involved.
    $shell = New-Object -ComObject WScript.Shell
    try {
        foreach ($folder in $destinations) {
            [IO.Directory]::CreateDirectory($folder) | Out-Null
          foreach ($shortcutApp in @('', 'Live', 'Studio')) {
            $shortcutName = if ($shortcutApp) { 'Yap! ' + $shortcutApp } else { 'Yap!' }
            $path = Join-Path $folder ($shortcutName + '.lnk')
            $link = $shell.CreateShortcut($path)
            try {
                if ((Test-Path -LiteralPath $path) -and $link.Arguments -notlike ('*' + $MymioScript + '*')) {
                    throw "A different shortcut already exists at $path. It has been kept."
                }
                $link.TargetPath = $MymioPowerShell
                $link.Arguments = '-NoProfile -STA -WindowStyle Hidden -ExecutionPolicy RemoteSigned -File "' + $MymioScript + '"'
                if ($shortcutApp) { $link.Arguments += ' -Application ' + $shortcutApp }
                $link.WorkingDirectory = $MymioRoot
                $link.Description = 'Open ' + $shortcutName + ' with the readable PowerShell launcher. Voices and models are shared.'
                $link.IconLocation = $icon + ',0'
                $link.WindowStyle = 7
                $link.Save()
                [pscustomobject]@{ Path = $path; Script = $MymioScript; Target = $MymioPowerShell }
            } finally { [Runtime.InteropServices.Marshal]::FinalReleaseComObject($link) | Out-Null }
          }
        }
    } finally { [Runtime.InteropServices.Marshal]::FinalReleaseComObject($shell) | Out-Null }
}

function Test-MymioHealth {
    param($Report)
    return $null -ne $Report -and $Report.status -eq 'ok' -and $Report.version -is [string] -and $Report.engine_available -is [bool] -and $Report.training_available -is [bool]
}

function Get-MymioReadyMessage {
    param($Report)
    if (-not $Report.engine_available) {
        $reason = if ($Report.message -is [string] -and $Report.message.Trim()) { $Report.message.Trim() } else { 'The speech engine is not installed.' }
        return 'Workspace connected; speech needs setup. ' + $reason + ' Select Quit MyMio Core in the tray menu, then choose Setup / repair.'
    }
    if ($null -ne $Report.ffmpeg_available -and -not $Report.ffmpeg_available) {
        return 'Workspace connected; speech audio tools need repair. Select Quit MyMio Core in the tray menu, then choose Setup / repair.'
    }
    return 'Workspace ready. Open My Voices to choose your voice, or Streamer to set up your stream.'
}

function Test-MymioFriendlyOrigin {
    try {
        $hostname = ([Uri]$MymioFriendlyOrigin).Host
        $resolution = [Net.Dns]::GetHostAddressesAsync($hostname)
        if (-not $resolution.Wait(1000)) { return $false }
        $addresses = $resolution.GetAwaiter().GetResult()
        if (-not $addresses -or ($addresses | Where-Object { -not [Net.IPAddress]::IsLoopback($_) })) { return $false }

        $handler = New-Object Net.Http.HttpClientHandler
        $handler.AllowAutoRedirect = $false
        $handler.UseProxy = $false
        $probe = New-Object Net.Http.HttpClient($handler)
        try {
            $probe.Timeout = [TimeSpan]::FromSeconds(2)
            $report = $probe.GetStringAsync($MymioFriendlyOrigin + '/api/health').GetAwaiter().GetResult() | ConvertFrom-Json
            return (Test-MymioHealth $report) -and $report.desktop_browser_origin -ceq $MymioFriendlyOrigin
        } finally { $probe.Dispose() }
    } catch { return $false }
}

function Get-MymioBrowserOrigin {
    param($Report)
    $origin = $Report.desktop_browser_origin
    if ($origin -ceq $MymioFriendlyOrigin -and (Test-MymioFriendlyOrigin)) { return $MymioFriendlyOrigin }
    if ($origin -ceq $MymioNamedOrigin -or $origin -ceq $MymioFriendlyOrigin) { return $MymioNamedOrigin }
    return $MymioHeartOrigin
}

function Open-MymioPage {
    param([string]$Path)
    Start-Process ((Get-MymioBrowserOrigin $MymioHealthReport) + $Path)
}

function Open-MymioVoices {
    Open-MymioPage ('/' + $Application.ToLowerInvariant() + '/voices/')
}

function Start-MymioBootstrap {
    param([switch]$Repair)
    [IO.Directory]::CreateDirectory($MymioLogs) | Out-Null
    $id = [Guid]::NewGuid().ToString('N')
    $arguments = '-NoProfile -STA -WindowStyle Hidden -ExecutionPolicy RemoteSigned -File "' + (Join-Path $MymioRoot 'bootstrap\windows.ps1') + '"'
    $arguments += ' -Application ' + $Application
    if ($Repair) { $arguments += ' -Setup' }
    return Start-Process -FilePath $MymioPowerShell -ArgumentList $arguments -WorkingDirectory $MymioRoot -WindowStyle Hidden -RedirectStandardOutput (Join-Path $MymioLogs "powershell-$id.stdout.log") -RedirectStandardError (Join-Path $MymioLogs "powershell-$id.stderr.log") -PassThru
}

function New-MymioLaunchState {
    param([switch]$Repair)
    return @{ Ready = $false; EverReady = $false; Started = $false; StartRequested = $false; Bootstrap = $null; AutoOpened = $false; Failure = $null; StopMessage = $null; RepairRequested = [bool]$Repair; StartedAt = [DateTime]::UtcNow }
}

function Get-MymioConnectionAction {
    param([hashtable]$State, [bool]$Healthy, [bool]$AllowAutoStart = $true)
    $State.Ready = $Healthy
    if ($Healthy) {
        $State.EverReady = $true
        $State.StartRequested = $false
        return 'Ready'
    }
    # Once a running Heart has been observed, a lost connection can be an
    # intentional Quit for repair. Only an explicit button may start it again.
    if ($State.EverReady) {
        if ($State.StartRequested) { return 'Starting' }
        return 'Stopped'
    }
    if (-not $State.Started -and $AllowAutoStart) { return 'Start' }
    return 'Waiting'
}

function Request-MymioStart {
    param([hashtable]$State, [switch]$Repair)
    if ($State.Ready) { return $false }
    if ($State.Bootstrap -and -not $State.Bootstrap.HasExited) { return $false }
    $State.Bootstrap = Start-MymioBootstrap -Repair:$Repair
    # The setup request is now being handled. Show the quit reminder only
    # when setup found an existing service and never opened the installer.
    $State.RepairRequested = $false
    $State.Started = $true
    $State.StartRequested = $true
    $State.StartedAt = [DateTime]::UtcNow
    $State.Failure = $null
    $State.StopMessage = $null
    return $true
}

if ($FunctionsOnly) { return }
if ($CreateShortcuts -or $ShortcutOnly) {
    New-MymioShortcuts -Directory $ShortcutDirectory
    if ($ShortcutOnly) { return }
}

if ($FromCore -and -not $SmokeTest -and -not $Setup) {
    # Core already owns the desktop UI. On first launch the bootstrapper
    # opens setup or the worker, which opens the requested page when ready.
    $handler = New-Object Net.Http.HttpClientHandler
    $handler.AllowAutoRedirect = $false
    $handler.UseProxy = $false
    $probe = New-Object Net.Http.HttpClient($handler)
    try {
        $probe.Timeout = [TimeSpan]::FromSeconds(2)
        $report = $probe.GetStringAsync($MymioHeartOrigin + '/api/health').GetAwaiter().GetResult() | ConvertFrom-Json
        if (Test-MymioHealth $report) { $script:MymioHealthReport = $report }
    } catch { <# Cold start or incomplete health response. #> }
    finally { $probe.Dispose() }
    if ($MymioHealthReport) {
        if (-not $NoOpen) {
            if ($env:MYMIO_OPEN_ADDONS -ceq '1') { Open-MymioPage '/live/addons/' }
            elseif ($env:MYMIO_OPEN_PANEL -ceq 'alerts') { Open-MymioPage '/live/streamer/' }
            elseif ($env:MYMIO_OPEN_PANEL -ceq 'studio') { Open-MymioPage '/studio/editor/' }
            else { Open-MymioVoices }
        }
        return
    }
    $bootstrap = Start-MymioBootstrap
    try {
        $bootstrap.WaitForExit()
        if ($bootstrap.ExitCode) { exit $bootstrap.ExitCode }
    } finally { $bootstrap.Dispose() }
    return
}

[Windows.Forms.Application]::EnableVisualStyles()
$form = New-Object Windows.Forms.Form
$form.Text = 'Yap! by Mymio'
$form.Size = New-Object Drawing.Size(700, 720)
$form.MinimumSize = New-Object Drawing.Size(620, 700)
$form.StartPosition = 'CenterScreen'
$form.AutoScaleMode = [Windows.Forms.AutoScaleMode]::Dpi
$form.Font = New-Object Drawing.Font('Segoe UI', 11)
$form.Icon = New-Object Drawing.Icon((New-MymioIcon))
$layout = New-Object Windows.Forms.TableLayoutPanel
$layout.Dock = 'Fill'; $layout.Padding = New-Object Windows.Forms.Padding(28)
$layout.ColumnCount = 1; $layout.RowCount = 6
for ($index = 0; $index -lt 5; $index++) { $layout.RowStyles.Add((New-Object Windows.Forms.RowStyle([Windows.Forms.SizeType]::AutoSize))) | Out-Null }
$layout.RowStyles.Add((New-Object Windows.Forms.RowStyle([Windows.Forms.SizeType]::Percent, 100))) | Out-Null
$form.Controls.Add($layout)
$brand = New-Object Windows.Forms.Label
$brand.Text = 'Yap!'; $brand.AutoSize = $true
$brand.Font = New-Object Drawing.Font('Segoe UI', 26, [Drawing.FontStyle]::Bold)
$layout.Controls.Add($brand, 0, 0)
$intro = New-Object Windows.Forms.Label
$intro.Text = 'Start with My Voices. Add Studio from Manage add-ons when you need it.'; $intro.AutoSize = $true
$intro.Margin = New-Object Windows.Forms.Padding(0, 4, 0, 18)
$layout.Controls.Add($intro, 0, 1)
$status = New-Object Windows.Forms.Label
$status.Text = 'Checking your workspace...'; $status.AutoSize = $true
$status.MaximumSize = New-Object Drawing.Size(590, 0)
$status.AccessibleName = 'Yap! connection status'
$status.Margin = New-Object Windows.Forms.Padding(0, 0, 0, 12)
$layout.Controls.Add($status, 0, 2)
$progress = New-Object Windows.Forms.ProgressBar
$progress.Style = 'Marquee'; $progress.MarqueeAnimationSpeed = 30
$progress.Dock = 'Top'; $progress.Height = 6
$progress.Margin = New-Object Windows.Forms.Padding(0, 0, 0, 20)
$layout.Controls.Add($progress, 0, 3)
$buttons = New-Object Windows.Forms.FlowLayoutPanel
$buttons.Dock = 'Fill'; $buttons.AutoSize = $true; $buttons.WrapContents = $true
$buttons.Add_SizeChanged({
    $buttonWidth = [Math]::Max(230, [Math]::Floor(($buttons.ClientSize.Width - 20) / 2))
    foreach ($control in $buttons.Controls) { $control.Width = $buttonWidth }
})
$layout.Controls.Add($buttons, 0, 4)

function Add-MymioButton {
    param([string]$Text, [scriptblock]$Action)
    $button = New-Object Windows.Forms.Button
    $button.Text = $Text; $button.Size = New-Object Drawing.Size(270, 42)
    $button.Margin = New-Object Windows.Forms.Padding(0, 0, 10, 10)
    $button.UseVisualStyleBackColor = $true; $button.TabIndex = $buttons.Controls.Count
    $button.Add_Click($Action); $buttons.Controls.Add($button)
    return $button
}

$script:MymioState = New-MymioLaunchState -Repair:$Setup
$voices = Add-MymioButton 'Open &My Voices' { Open-MymioVoices }
$live = Add-MymioButton 'Open &Live alerts' { Open-MymioPage '/live/streamer/' }
$studio = Add-MymioButton 'Open S&tudio' { Open-MymioPage '/studio/editor/' }
$extensions = Add-MymioButton 'Manage &add-ons' { Open-MymioPage '/live/addons/' }
$voices.Enabled = $false; $live.Enabled = $false; $studio.Enabled = $false; $extensions.Enabled = $false
$restart = Add-MymioButton '&Start Yap!' {
    try {
        if (Request-MymioStart -State $MymioState) {
            $status.Text = 'Starting Yap! First-time setup opens in a separate window.'
            $progress.Style = 'Marquee'
            $restart.Enabled = $false
        }
    } catch { $status.Text = $_.Exception.Message; $MymioState.StartRequested = $false }
}
$restart.Enabled = $false
$stopAll = Add-MymioButton 'Stop all Yap! instances' {
    $answer = [Windows.Forms.MessageBox]::Show($form, "Stop all Yap! instances in this Windows session? Active jobs and live alerts will be interrupted.`r`n`r`nThis launcher will stay open so you can start Yap! again.", 'Stop all Yap! instances', 'YesNo', 'Warning', 'Button2')
    if ($answer -ne [Windows.Forms.DialogResult]::Yes) { return }
    $timer.Stop()
    $script:MymioHealthTask = $null
    $script:MymioNextCheck = [DateTime]::MinValue
    $stopAll.Enabled = $false; $restart.Enabled = $false; $repair.Enabled = $false
    $voices.Enabled = $false; $live.Enabled = $false; $studio.Enabled = $false
    $MymioState.EverReady = $true
    $MymioState.Started = $false
    $MymioState.StartRequested = $false
    $MymioState.RepairRequested = $false
    $status.Text = 'Stopping Yap! instances...'
    $status.Update()
    try {
        $result = Stop-MymioInstances
        if ($result.Remaining.Count) {
            $MymioState.StopMessage = "Stopped $($result.Stopped) Yap! processes. $($result.Remaining.Count) are still running."
            $details = ($result.Remaining | ForEach-Object { "$($_.Kind) ($($_.Name), PID $($_.ProcessId))" }) -join "`r`n"
            $reason = $result.Errors -join "`r`n"
            [Windows.Forms.MessageBox]::Show($form, "$($MymioState.StopMessage)`r`n`r`n$details`r`n$reason", 'Yap! instances still running', 'OK', 'Warning') | Out-Null
        } else {
            $MymioState.Ready = $false
            $MymioState.Bootstrap = $null
            $summary = if ($result.Stopped -eq 0) { 'No running Yap! instances found.' } else { "Stopped $($result.Stopped) Yap! processes." }
            $MymioState.StopMessage = $summary + ' Choose Start Yap! when you are ready.'
        }
    } catch {
        $MymioState.StopMessage = 'Could not stop all Yap! instances. ' + $_.Exception.Message
    } finally {
        $status.Text = $MymioState.StopMessage
        $progress.Style = 'Blocks'; $progress.Value = 0
        $stopAll.Enabled = $true; $repair.Enabled = $true
        $restart.Enabled = -not $MymioState.Ready
        $timer.Start()
    }
}
$repair = Add-MymioButton 'Setup / &repair' {
    try {
        if ($MymioState.Ready) {
            [Windows.Forms.MessageBox]::Show($form, 'Select Quit MyMio Core in the tray menu before changing the installation. Then choose Setup / repair here.', 'Yap! setup', 'OK', 'Information') | Out-Null
            return
        }
        if (Request-MymioStart -State $MymioState -Repair) {
            $status.Text = 'Finish the setup in the separate window. Yap! will connect when it is ready.'
            $progress.Style = 'Marquee'
            $restart.Enabled = $false
        }
    } catch { $status.Text = $_.Exception.Message }
}
$source = Add-MymioButton '&View launcher source' {
    Start-Process -FilePath (Join-Path $env:SystemRoot 'System32\notepad.exe') -ArgumentList ('"' + $MymioScript + '"')
}
$shortcut = Add-MymioButton 'Create &desktop shortcut' {
    try {
        $created = @(New-MymioShortcuts)
        [Windows.Forms.MessageBox]::Show($form, 'Yap! shortcuts are ready on your desktop and in the Start menu.', 'Yap! by Mymio', 'OK', 'Information') | Out-Null
    } catch { [Windows.Forms.MessageBox]::Show($form, $_.Exception.Message, 'Yap! shortcuts', 'OK', 'Error') | Out-Null }
}
$logs = Add-MymioButton 'Open l&ogs' {
    [IO.Directory]::CreateDirectory($MymioLogs) | Out-Null
    Start-Process -FilePath explorer.exe -ArgumentList ('"' + $MymioLogs + '"')
}
$close = Add-MymioButton '&Close launcher' { $form.Close() }
$footer = New-Object Windows.Forms.Label
$footer.Text = "You can close this window. MyMio Core keeps running in the system tray.`r`n`r`nLaunch source: Start Mymio.ps1. Setup source: bootstrap\windows.ps1."
$footer.AutoSize = $true; $footer.MaximumSize = New-Object Drawing.Size(590, 0)
$footer.Margin = New-Object Windows.Forms.Padding(0, 10, 0, 0)
$layout.Controls.Add($footer, 0, 5)
$form.AcceptButton = $voices; $form.CancelButton = $close

$client = New-Object Net.Http.HttpClient
$client.Timeout = [TimeSpan]::FromSeconds(2)
$script:MymioHealthTask = $null
$script:MymioNextCheck = [DateTime]::MinValue
$timer = New-Object Windows.Forms.Timer
$timer.Interval = 250
$timer.Add_Tick({
    try {
        if ($MymioHealthTask -and $MymioHealthTask.IsCompleted) {
            $healthy = $false
            try { $report = $MymioHealthTask.GetAwaiter().GetResult() | ConvertFrom-Json; $healthy = Test-MymioHealth $report } catch { }
            $script:MymioHealthTask = $null
            $script:MymioHealthReport = if ($healthy) { $report } else { $null }
            $action = Get-MymioConnectionAction -State $MymioState -Healthy $healthy -AllowAutoStart (-not $SmokeTest)
            $voices.Enabled = $healthy; $live.Enabled = $healthy; $studio.Enabled = $healthy; $extensions.Enabled = $healthy
            $restart.Enabled = -not $healthy -and -not $MymioState.StartRequested
            if ($healthy) {
                $status.Text = Get-MymioReadyMessage $report
                $progress.Style = 'Blocks'; $progress.Value = 100
                if (-not $MymioState.AutoOpened) {
                    $MymioState.AutoOpened = $true
                    # The bootstrapper opens My Voices itself after starting Heart.
                    if (-not $NoOpen -and -not $Setup -and -not $SmokeTest -and -not $MymioState.Started) { Open-MymioVoices }
                }
                if ($MymioState.RepairRequested -and -not $SmokeTest) {
                    $MymioState.RepairRequested = $false
                    [Windows.Forms.MessageBox]::Show($form, 'Select Quit MyMio Core in the tray menu before changing the installation. Then choose Setup / repair here.', 'Yap! setup', 'OK', 'Information') | Out-Null
                }
                if ($SmokeTest) {
                    $verification = Join-Path $MymioRoot '.runtime\verification'
                    [IO.Directory]::CreateDirectory($verification) | Out-Null
                    $allVisible = $true
                    foreach ($button in $buttons.Controls) {
                        $bounds = $form.RectangleToClient($button.RectangleToScreen($button.ClientRectangle))
                        if ($bounds.Bottom -gt $form.ClientSize.Height -or $bounds.Right -gt $form.ClientSize.Width) { $allVisible = $false }
                    }
                    $capture = New-Object Drawing.Bitmap($form.Width, $form.Height)
                    try { $form.DrawToBitmap($capture, (New-Object Drawing.Rectangle(0, 0, $form.Width, $form.Height))); $capture.Save((Join-Path $verification 'powershell-launcher.png')) } finally { $capture.Dispose() }
                    @{ Ready = $true; Buttons = $buttons.Controls.Count; ControlsFit = $allVisible; VoicesEnabled = $voices.Enabled; LiveEnabled = $live.Enabled; DefaultButton = $form.AcceptButton.Text; DefaultDestination = ((Get-MymioBrowserOrigin $MymioHealthReport) + '/' + $Application.ToLowerInvariant() + '/voices/'); Source = $MymioScript } | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $verification 'powershell-launcher.json') -Encoding UTF8
                    if (-not $allVisible) { $MymioState.Failure = 'A launcher control is outside the window.' }
                    $form.Close(); return
                }
            } elseif ($action -eq 'Start') {
                [void](Request-MymioStart -State $MymioState -Repair:$Setup)
                $status.Text = 'Starting Yap! First-time setup opens in a separate window.'
                $restart.Enabled = $false
            } elseif ($MymioState.Started -and $MymioState.Bootstrap -and $MymioState.Bootstrap.HasExited -and $MymioState.Bootstrap.ExitCode -ne 0) {
                $MymioState.Failure = 'Yap! could not start. Open logs for details, then choose Setup / repair.'
                $MymioState.StartRequested = $false; $restart.Enabled = $true
                $status.Text = $MymioState.Failure; $progress.Style = 'Blocks'; $progress.Value = 0
            } elseif ($action -eq 'Stopped') {
                $status.Text = if ($MymioState.StopMessage) { $MymioState.StopMessage } else { 'Yap! is stopped. Choose Start Yap! to reconnect, or Setup / repair to change the installation.' }
                $progress.Style = 'Blocks'; $progress.Value = 0
            }
            if (-not $healthy -and $MymioState.StartRequested -and (Test-Path -LiteralPath (Join-Path $MymioRoot '.runtime\installed.json')) -and ([DateTime]::UtcNow - $MymioState.StartedAt).TotalSeconds -gt 75) {
                $status.Text = 'Yap! has not connected yet. Open logs for details, or choose Setup / repair.'
                $MymioState.StartRequested = $false; $restart.Enabled = $true
                $progress.Style = 'Blocks'; $progress.Value = 0
            }
            $script:MymioNextCheck = [DateTime]::UtcNow.AddSeconds(2)
        }
        if ($SmokeTest -and ([DateTime]::UtcNow - $MymioState.StartedAt).TotalSeconds -gt 15) { $MymioState.Failure = 'No running Yap! engine was found during the launcher check.'; $form.Close(); return }
        if (-not $MymioHealthTask -and [DateTime]::UtcNow -ge $MymioNextCheck) { $script:MymioHealthTask = $client.GetStringAsync($MymioHeartOrigin + '/api/health') }
    } catch { $MymioState.Failure = $_.Exception.Message; $status.Text = $MymioState.Failure; if ($SmokeTest) { $form.Close() } }
})

try {
    if ($SmokeTest) { $form.Opacity = 0; $form.ShowInTaskbar = $false }
    $timer.Start()
    [void]$form.ShowDialog()
} finally { $timer.Stop(); $timer.Dispose(); $client.Dispose(); $form.Icon.Dispose(); $form.Dispose() }
if ($SmokeTest -and $MymioState.Failure) { throw $MymioState.Failure }
