# SPDX-License-Identifier: MIT
# Single user-session supervisor. Direct app shortcuts attach by registering
# their own folder. No arbitrary action, path or download is accepted over IPC.
param([ValidateSet('yap','lyv')][string]$Register, [switch]$Background, [switch]$SelfTest)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'packages.ps1')
$source = Split-Path -Parent $PSScriptRoot
$power = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
$channel = 'Local\Mymio.Core'
if ($SelfTest) { $channel += '.' + (Split-Path -Leaf $env:LOCALAPPDATA) }
$base = [IO.Path]::Combine((Get-MymioHome),'Core')
$runtime = [IO.Path]::Combine($base,'1.0.0')
$members = 'core.ps1','packages.ps1','home.xaml','product.xaml','LICENSE'

function Install-CoreFiles {
    [void][IO.Directory]::CreateDirectory($runtime)
    foreach ($name in $members) {
        $from = [IO.Path]::Combine($PSScriptRoot,$name)
        $to = [IO.Path]::Combine($runtime,$name)
        if ($from -eq $to) { continue }
        if ([IO.File]::Exists($to) -and (Get-FileHash -LiteralPath $from).Hash -eq (Get-FileHash -LiteralPath $to).Hash) { continue }
        $pending = "$to.$([guid]::NewGuid()).tmp"
        [IO.File]::Copy($from,$pending)
        if ([IO.File]::Exists($to)) { [IO.File]::Replace($pending,$to,"$pending.old"); [IO.File]::Delete("$pending.old") }
        else { [IO.File]::Move($pending,$to) }
    }
    if ($SelfTest) { return }
    try { New-CoreShortcut 'Programs' } catch { Write-Warning 'Could not create the Start menu shortcut.' }
}
function New-CoreShortcut([string]$Destination) {
        $shortcut = Join-Path ([Environment]::GetFolderPath($Destination)) 'Mymio Core.lnk'
        $shell = New-Object -ComObject WScript.Shell
        $link = $shell.CreateShortcut($shortcut)
        if ([IO.File]::Exists($shortcut) -and !$link.Arguments.Contains("$base\")) {
            throw 'A different shortcut named Mymio Core already exists. It has been kept.'
        }
        $link.TargetPath = $power
        $link.Arguments = '-NoProfile -STA -ExecutionPolicy RemoteSigned -WindowStyle Hidden -File "' + $runtime + '\core.ps1"'
        $link.WorkingDirectory = $runtime
        $link.Description = 'Open Yap! and Lyv! and manage your apps.'
        $link.Save()
}

function Send-YapEvent([string]$Action) {
    try { $event = [Threading.EventWaitHandle]::OpenExisting("Local\Mymio.Yap.$Action.v1") }
    catch [Threading.WaitHandleCannotBeOpenedException] { return $false }
    try { return $event.Set() } finally { $event.Dispose() }
}
function Stop-MymioDesk {
    $entry = Get-MymioInstall lyv
    if (!$entry) { return }
    $file = $env:LYV_DATA
    if (!$file) { $file = '.local\workspace.json' }
    if (![IO.Path]::IsPathRooted($file)) { $file = [IO.Path]::Combine($entry.Root,$file) }
    $port = if ($env:LYV_PORT) { [int]$env:LYV_PORT } else { 8780 }
    $marker = "$file.$port.desktop"
    $custom = Join-Path $base 'lyv-session.json'
    if ([IO.File]::Exists($custom)) {
        $session = [IO.File]::ReadAllText($custom) | ConvertFrom-Json
        if ($session.root -eq $entry.Root -and $session.marker -match '^[a-z]:\\.+\.\d{1,5}\.desktop$') {
            $marker = $session.marker
        }
    }
    if ([IO.File]::Exists($marker) -and [IO.File]::ReadAllText($marker) -match '^\d+$') { [IO.File]::Delete($marker) }
}
function Open-CoreWindow {
    $window.Show()
    $window.WindowState = 'Normal'
    [void]$window.Activate()
}
function Set-CoreMessage([string]$Message, [bool]$ErrorState=$false) {
    $note.Text = $Message
    $note.Foreground = if ($ErrorState) { '#FFAA98' } else { '#C5CACC' }
}
function Show-CoreError($Problem) {
    Open-CoreWindow
    Set-CoreMessage $Problem.Exception.Message $true
}
function Start-CoreApp($Id, [switch]$Tools, [ValidateSet('voices','alerts','studio','setup','quiz','pad')]$Panel='voices') {
    if ($script:job -and $script:job.Id -eq $Id) { return }
    $app = Get-MymioInstall $Id
    if (!$app) { Open-CoreWindow; Set-CoreMessage "Locate or install $($products[$Id].name) first."; return }
    $command = [Diagnostics.ProcessStartInfo]::new()
    $command.UseShellExecute = $false
    $command.FileName = $power
    $command.WorkingDirectory = $app.Root
    $command.Arguments = '-NoProfile -STA -ExecutionPolicy RemoteSigned -File '
    if ($Id -eq 'yap') {
        $command.CreateNoWindow = $true
        $command.Arguments += '"' + $app.Root + '\Start Mymio.ps1"'
        if ($Panel -eq 'setup') { $command.Arguments += ' -Setup' }
        elseif ([version]$app.Version -ge [version]$products.yap.minimum) { $command.Arguments += ' -FromCore' }
        $command.EnvironmentVariables.Remove('MYMIO_OPEN_ADDONS')
        $command.EnvironmentVariables['MYMIO_OPEN_PANEL']=$Panel
        if ($Tools) { $command.EnvironmentVariables['MYMIO_OPEN_ADDONS']='1' }
    } else {
        $command.Arguments += '"' + $app.Root + '\Open Lyv!.ps1" -Interactive'
        if ($Panel -eq 'quiz') { $command.Arguments += ' -Trivioza' }
        if ($Panel -eq 'pad') { $command.Arguments += ' -Launchpad' }
        if ($Tools -and [version]$app.Version -ge [version]$products.lyv.minimum) { $command.Arguments += ' -Tools' }
    }
    $process = [Diagnostics.Process]::Start($command)
    $script:children[$Id] = $process
    Set-CoreMessage "Opening $($products[$Id].name) on this computer..."
}
function Update-CoreView {
    $report = @{pid=$PID}
    foreach ($id in 'yap','lyv') {
        $app = Get-MymioInstall $id
        $name = $products[$id].name
        $row = $views[$id]
        $row.State.Text = if ($app) { "v$($app.Version)" } elseif ([IO.File]::Exists("$base\$id.json")) { 'Folder missing' } else { 'Not installed' }
        $row.Main.Content = if ($app) { "Open $name" } else { "Install $name" }
        $row.Path.Text = if ($app) { $app.Root } else { 'Already have this app? Locate its extracted folder.' }
        $row.Update.Visibility = $row.Tools.Visibility = if ($app) { 'Visible' } else { 'Collapsed' }
        $row.OpenMenu.Enabled = [bool]$app -and !$script:job
        $row.StopMenu.Enabled = [bool]$app
        $row.Actions.Visible = [bool]$app
        $report[$id] = $app.Version
    }
    if ($SelfTest) {
        $report.commands = @(foreach ($item in $tray.ContextMenuStrip.Items) {
            $item.Text
            foreach ($action in $item.DropDownItems) { $action.Text }
        })
        $panel=$window.Content
        $panel.Measure([Windows.Size]::new(556,720))
        $panel.Arrange([Windows.Rect]::new(0,0,556,$panel.DesiredSize.Height))
        $panel.UpdateLayout()
        $image=[Windows.Media.Imaging.RenderTargetBitmap]::new(556,[int]$panel.ActualHeight,96,96,[Windows.Media.PixelFormats]::Pbgra32)
        $image.Render($panel)
        $encoder=[Windows.Media.Imaging.PngBitmapEncoder]::new()
        $encoder.Frames.Add([Windows.Media.Imaging.BitmapFrame]::Create($image))
        $file=[IO.File]::Create("$env:LOCALAPPDATA\preview.png")
        try { $encoder.Save($file) } finally { $file.Dispose() }
        [IO.File]::WriteAllText("$env:LOCALAPPDATA\state.json", ($report | ConvertTo-Json))
    }
}
function Find-CoreAppFolder($Id) {
    $picker = [Windows.Forms.FolderBrowserDialog]::new()
    try {
        $picker.ShowNewFolderButton = $false
        $picker.Description = "Select the $($products[$Id].name) folder you trust. Core will run the startup script in this folder."
        if ($picker.ShowDialog() -eq 'OK') {
            Set-MymioInstall $Id $picker.SelectedPath
            Update-CoreView
            Set-CoreMessage "$($products[$Id].name) linked. Your files stay in their current folder."
        }
    } finally { $picker.Dispose() }
}

# One installation at a time. Keep the window and tray responsive during
# downloads, hashing and extraction by running them in a separate runspace.
function Start-CoreJob($Id, $Build=$null) {
    if ($script:job) { return }
    $script:job = Start-MymioTransfer $Id $Build "$runtime\packages.ps1"
    $bar.Visibility = 'Visible'
    $bar.IsIndeterminate = $true
    foreach ($row in $views.Values) {
        $row.OpenMenu.Enabled = $false
        foreach ($key in 'Main','Locate','Update','Tools') { $row[$key].IsEnabled = $false }
    }
}
function Update-CoreJob {
    $work = $script:job
    if (!$work) { return }
    $id = $work.Id
    $name = $products[$id].name
    $bar.Value = $work.Progress.Value
    $bar.IsIndeterminate = $bar.Value -eq 0
    Set-CoreMessage "$($work.Progress.Stage) $name..."
    if (!$work.Result.IsCompleted) { return }
    try {
        $result = $work.Worker.EndInvoke($work.Result)
        if ($work.Worker.HadErrors) { throw $work.Worker.Streams.Error[0] }
        $item = $result[0]
    } finally {
        $work.Worker.Dispose()
        $script:job = $null
        $bar.Visibility = 'Collapsed'
        foreach ($row in $views.Values) {
            foreach ($key in 'Main','Locate','Update','Tools') { $row[$key].IsEnabled = $true }
        }
        Update-CoreView
    }
    if ($work.Install) {
        $next = if ($id -eq 'yap') { 'Open Yap! to finish speech setup.' } else { 'Open Lyv! to start rehearsing.' }
        Set-CoreMessage "$name v$($item.Version) installed. $next"
        [void]$views[$id].Main.Focus()
        return
    }
    $current = Get-MymioInstall $id
    if ($current -and [version]$current.Version -ge [version]$item.Version) {
        Set-CoreMessage "$name is up to date."
        return
    }
    if ($current -and $current.Root -ne (Join-Path (Get-MymioHome) "Apps\$id")) {
        Set-CoreMessage "$name v$($item.Version) is available on GitHub. Core leaves manually installed folders unchanged."
        return
    }
    $label = if ($item.Preview) {' preview'} else {''}
    $extra = if ($current) { 'Stop the app first. Core keeps the previous program folder.' } elseif ($id -eq 'yap') { 'Open Yap! after installation to set up speech.' } else { 'Includes the desktop runtimes.' }
    $text = "Install $name v$($item.Version)$label from GitHub?`r`n`r`n$([math]::Ceiling($item.Size/1MB)) MB download to $(Get-MymioHome)\Apps\$id`r`n`r`n$extra"
    Set-CoreMessage 'Ready to install.'
    if ([Windows.MessageBox]::Show($window,$text,'Mymio Core','YesNo','Question') -eq 'Yes') { Start-CoreJob $id $item }
    else { Set-CoreMessage 'Installation cancelled.' }
}

function New-CoreWindow {
    $layout = [IO.File]::ReadAllText("$runtime\home.xaml")
    $part = [IO.File]::ReadAllText("$runtime\product.xaml")
    $yap = $part.Replace('@id@','yap').Replace('@name@','Yap!').Replace('@color@','#FFB296').Replace('@intro@','Make voices, alerts and dubbed videos.').Replace('@expander@','Included tools and add-ons').Replace('@tools@','Revoice comes with Yap! Add Studio, Akustia or Facecast V1 and V2 from Add-ons.').Replace('@link@','Add-ons')
    $lyv = $part.Replace('@id@','lyv').Replace('@name@','Lyv!').Replace('@color@','#B6E6A0').Replace('@intro@','Run a show, bring guests on and play with chat.').Replace('@expander@','Included tools').Replace('@tools@','Launchpad, Guest Room, chat games and Trivioza are included with Lyv!').Replace('@link@','View tools')
    [Windows.Markup.XamlReader]::Parse($layout.Replace('<!-- PRODUCTS -->',$yap+$lyv))
}

function Add-CoreMenu([string]$Label,[scriptblock]$Action) {
    $item=$tray.ContextMenuStrip.Items.Add($Label)
    $item.add_Click($Action)
    $item
}
function New-CoreRow($Id) {
    $row = @{}
    foreach ($key in 'Main','State','Path','Update','Locate','Tools') {
        $row[$key]=$window.FindName("$Id$key")
        $row[$key].Tag=$Id
    }
    $row.Main.add_Click({param($sender,$args)
        try { if (Get-MymioInstall $sender.Tag) { Start-CoreApp $sender.Tag } else { Start-CoreJob $sender.Tag } }
        catch { Show-CoreError $_ }
    })
    $row.Update.add_Click({param($sender,$args) try { Start-CoreJob $sender.Tag } catch { Show-CoreError $_ }})
    $row.Locate.add_Click({param($sender,$args) try { Find-CoreAppFolder $sender.Tag } catch { Show-CoreError $_ }})
    $row.Tools.add_Click({param($sender,$args) try { Start-CoreApp $sender.Tag -Tools } catch { Show-CoreError $_ }})
    $row.OpenMenu=Add-CoreMenu "Start $($products[$Id].name)" {param($sender,$args) try { Start-CoreApp $sender.Tag } catch { Show-CoreError $_ }}
    $row.OpenMenu.Tag=$Id
    $row.StopMenu=Add-CoreMenu "Stop $($products[$Id].name)" {param($sender,$args)
        try {
            if ([Windows.MessageBox]::Show("Stop $($products[$sender.Tag].name) and interrupt its current work?",'Mymio Core','YesNo','Warning','No') -eq 'Yes') {
                if ($sender.Tag -eq 'lyv') { Stop-MymioDesk } else { [void](Send-YapEvent Quit) }
            }
        } catch { Show-CoreError $_ }
    }
    $row.StopMenu.Tag=$Id
    $row.Actions = $tray.ContextMenuStrip.Items.Add("$($products[$Id].name) tools")
    $choices = if ($Id -eq 'yap') {
        'Open My Voices','Open Live alerts','Open Studio','Manage add-ons','Open logs','View Yap! source','Setup / repair','Set up mymio.local','Stop all Yap! instances'
    } else {
        'Open Launchpad','Open Trivioza','Open logs','View Lyv! source'
    }
    foreach ($label in $choices) {
        $choice = $row.Actions.DropDownItems.Add($label)
        $choice.Tag = $Id
        $choice.add_Click({param($sender,$args)
            try { Invoke-CoreAction $sender.Tag $sender.Text } catch { Show-CoreError $_ }
        })
    }
    return $row
}
function Show-CoreSource($Path) {
    Start-Process -FilePath (Join-Path $env:SystemRoot 'System32\notepad.exe') -ArgumentList ('"' + $Path + '"')
}
function Invoke-CoreAction($Id,$Label) {
    $app=Get-MymioInstall $Id
    if (!$app) { throw 'Locate the installation folder first.' }
    switch ($Label) {
        'Open My Voices' { Start-CoreApp yap }
        'Open Live alerts' { Start-CoreApp yap -Panel alerts }
        'Open Studio' { Start-CoreApp yap -Panel studio }
        'Manage add-ons' { Start-CoreApp yap -Tools }
        'Open Trivioza' { Start-CoreApp lyv -Panel quiz }
        'Open Launchpad' { Start-CoreApp lyv -Panel pad }
        'Setup / repair' {
            if ([Windows.MessageBox]::Show('Stop Yap! and open setup? Active jobs and alerts will be interrupted.','Mymio Core','YesNo','Warning','No') -eq 'Yes') {
                if (!(Send-YapEvent Repair)) { Start-CoreApp yap -Panel setup }
            }
        }
        'Set up mymio.local' {
            if (!(Send-YapEvent Alias)) { throw 'Start Yap! first to set up its desktop address.' }
        }
        'Open logs' {
            $dir = if ($Id -eq 'yap') { Join-Path $app.Root '.runtime\logs' }
                   elseif ($env:LYV_DATA) { [IO.Path]::GetDirectoryName([IO.Path]::Combine($app.Root,$env:LYV_DATA)) }
                   else { Join-Path $app.Root '.local' }
            if (![IO.Directory]::Exists($dir)) { throw 'Start the app first to create its logs.' }
            Start-Process -FilePath "$env:SystemRoot\explorer.exe" -ArgumentList ('"'+$dir+'"')
        }
        'View Yap! source' { Show-CoreSource "$($app.Root)\Start Mymio.ps1" }
        'View Lyv! source' { Show-CoreSource "$($app.Root)\Open Lyv!.ps1" }
        'Stop all Yap! instances' {
            if ($script:job) { throw 'Wait for installation to finish before stopping all instances.' }
            $question = 'Force stop all Yap! instances for your account in this session? You will interrupt active jobs and live alerts. Mymio Core stays open.'
            if ([Windows.MessageBox]::Show($question,'Stop all Yap! instances','YesNo','Warning','No') -ne 'Yes') { return }
            . (Join-Path $app.Root 'bootstrap\launcher-processes.ps1')
            $result = Stop-MymioInstances
            Open-CoreWindow
            Set-CoreMessage "Stopped $($result.Stopped) Yap! processes. $($result.Remaining.Count) still running. $($result.Errors -join ' ')" ([bool]$result.Remaining.Count)
        }
    }
}
function Start-CoreSession {
    Add-Type -AssemblyName PresentationFramework,PresentationCore,WindowsBase,System.Windows.Forms,System.Drawing
    $script:window = New-CoreWindow
    $script:note = $window.FindName('Note')
    $script:bar = $window.FindName('Bar')
    $script:tray = [Windows.Forms.NotifyIcon]::new()
    $tray.Text = 'Mymio Core'
    $tray.ContextMenuStrip = [Windows.Forms.ContextMenuStrip]::new()
    $tray.add_DoubleClick({ Open-CoreWindow })
    $bitmap = [Drawing.Bitmap]::new(32,32)
    $g = [Drawing.Graphics]::FromImage($bitmap)
    $g.Clear([Drawing.ColorTranslator]::FromHtml('#202326'))
    $pen = [Drawing.Pen]::new([Drawing.ColorTranslator]::FromHtml('#FFB296'),3)
    foreach ($x in 0..4) { $h=@(5,9,13,8,4)[$x]; $g.DrawLine($pen,(4+$x*6),(16-$h),(4+$x*6),(16+$h)) }
    $tray.Icon = [Drawing.Icon]::FromHandle($bitmap.GetHicon())
    $pen.Dispose(); $g.Dispose(); $bitmap.Dispose()
    $script:children=@{}
    $script:views=@{}
    [void](Add-CoreMenu 'Mymio Core' { Open-CoreWindow })
    $views.yap = New-CoreRow yap
    $views.lyv = New-CoreRow lyv
    $window.FindName('Options').add_Click({
        $point = $window.FindName('Options').PointToScreen([Windows.Point]::new(0,34))
        $tray.ContextMenuStrip.Show([Drawing.Point]::new([int]$point.X,[int]$point.Y))
    })
    [void](Add-CoreMenu 'View launcher source' { Show-CoreSource "$runtime\core.ps1" })
    [void](Add-CoreMenu 'View installer source' { Show-CoreSource "$runtime\packages.ps1" })
    [void](Add-CoreMenu 'Create desktop shortcut' {
        try { New-CoreShortcut 'DesktopDirectory'; Open-CoreWindow; Set-CoreMessage 'Mymio Core shortcut created on your desktop.' }
        catch { Show-CoreError $_ }
    })
    [void](Add-CoreMenu 'Quit Mymio Core' {
        try {
            if ($script:job) { Open-CoreWindow; Set-CoreMessage 'Wait for the current installation to finish before quitting.'; return }
            if ([Windows.MessageBox]::Show('Stop both apps and quit Mymio Core? Active jobs and displays will be interrupted.','Mymio Core','YesNo','Warning','No') -eq 'Yes') {
                [void](Send-YapEvent Quit)
                Stop-MymioDesk
                $script:closing=$true
                $window.Close()
            }
        } catch { Show-CoreError $_ }
    })
    $window.add_Closing({param($sender,$args) if (!$script:closing) { $args.Cancel=$true; $window.Hide() } })
    $window.add_Closed({ [Windows.Threading.Dispatcher]::CurrentDispatcher.InvokeShutdown() })
    Update-CoreView
    $tray.Visible = !$SelfTest
    $script:timer=[Windows.Threading.DispatcherTimer]::new()
    $timer.Interval = [TimeSpan]::FromMilliseconds(240)
    $timer.add_Tick({
        try {
            if ($SelfTest -and [IO.File]::Exists("$env:LOCALAPPDATA\done")) { $script:closing=$true; $window.Close(); return }
            if ($refresh.WaitOne(0)) { Update-CoreView }
            if ($show.WaitOne(0)) { Open-CoreWindow }
            foreach ($id in @($children.Keys)) {
                if ($children[$id].HasExited) {
                    if ($children[$id].ExitCode) { Set-CoreMessage "$($products[$id].name) could not start. Try its Open command for details." $true }
                    $children[$id].Dispose()
                    $children.Remove($id)
                }
            }
            Update-CoreJob
        } catch { Show-CoreError $_ }
    })
    $timer.Start()
    if (!$Background) { Open-CoreWindow }
    [void]$ready.Set()
    [Windows.Threading.Dispatcher]::Run()
}
try {
    $instance = [Threading.Mutex]::new($false,"$channel.Owner.v1")
    $refresh = [Threading.EventWaitHandle]::new($false,'AutoReset',"$channel.Refresh.v1")
    $show = [Threading.EventWaitHandle]::new($false,'AutoReset',"$channel.Show.v1")
    $ready = [Threading.EventWaitHandle]::new($false,'ManualReset',"$channel.Ready.v1")
    if ($Register) {
        Set-MymioInstall $Register $source
        if ($Register -eq 'lyv') {
            $file = if ($env:LYV_DATA) { [IO.Path]::Combine($source,$env:LYV_DATA) } else { "$source\.local\workspace.json" }
            $port = if ($env:LYV_PORT) { [int]$env:LYV_PORT } else { 8780 }
            $session = @{root=$source;marker="$file.$port.desktop"}
            [IO.File]::WriteAllText("$base\lyv-session.json", ($session | ConvertTo-Json -Compress))
        }
    }
    else {
        foreach ($key in 'yap','lyv') {
            if (Get-MymioEntry $key $source) { Set-MymioInstall $key $source }
        }
    }
    try { $owned = $instance.WaitOne(0) } catch [Threading.AbandonedMutexException] { $owned = $true }
    if (!$owned) {
        [void]$refresh.Set()
        if (!$Background) { [void]$show.Set() }
        if (!$ready.WaitOne(10000)) { throw 'Mymio Core did not respond. Try again.' }
        return
    }
    [void]$ready.Reset()
    Install-CoreFiles
    [Environment]::CurrentDirectory = $runtime
    Set-Location -LiteralPath $runtime
    Start-CoreSession
} catch {
    if ($SelfTest) { throw }
    Add-Type -AssemblyName System.Windows.Forms
    [void][Windows.Forms.MessageBox]::Show($_.Exception.Message,'Mymio Core could not start','OK','Error')
    exit 1
} finally {
    if ($owned) {
        if ($ready) { [void]$ready.Reset() }
        if ($timer) { $timer.Stop() }
        if ($tray) { $tray.Visible=$false; $tray.Dispose() }
        $instance.ReleaseMutex()
    }
    foreach ($handle in $instance,$refresh,$show,$ready) { if ($handle) { $handle.Dispose() } }
}
