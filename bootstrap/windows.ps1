param([switch]$Setup, [ValidateSet('Live', 'Studio')][string]$Application = 'Live')
$env:MYMIO_LAUNCH_APP = $Application.ToLowerInvariant()
# Do not pick up imports or a Python installation from another active project.
Remove-Item -LiteralPath Env:PYTHONHOME, Env:PYTHONPATH -ErrorAction SilentlyContinue
# Apply before the first Python process; hidden/redirected output must support
# multilingual speech even when the Windows system code page is not UTF-8.
$env:PYTHONUTF8 = '1'
$env:PYTHONIOENCODING = 'utf-8:backslashreplace'
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Net.Http
$mymioRoot = Split-Path -Parent $PSScriptRoot
$runtimePath = Join-Path $mymioRoot '.runtime'
$pythonRoot = Join-Path $runtimePath 'python'
$progressForm = $null
try {
    New-Item -ItemType Directory -Path $runtimePath -Force | Out-Null
    # Prefer a compatible installed Python, without changing PATH or file associations.
    $pythonPath = $null
    $candidates = @(
        (Join-Path $mymioRoot '.venv\Scripts\python.exe'),
        (Join-Path $pythonRoot 'python.exe'),
        (Join-Path $env:LOCALAPPDATA 'Programs\Python\Python311\python.exe'),
        (Join-Path $env:ProgramFiles 'Python311\python.exe'),
        (Join-Path $env:SystemDrive 'Python311\python.exe')
    )
    if (Get-Command py.exe -ErrorAction SilentlyContinue) {
        try {
            $launcherPython = & py.exe -3.11 -c 'import sys; print(sys.executable)' 2>$null
            if ($LASTEXITCODE -eq 0) { $candidates += $launcherPython }
        } catch { <# A missing 3.11 runtime is expected on first launch. #> }
    }
    foreach ($candidate in $candidates) {
        if ($candidate -and (Test-Path -LiteralPath $candidate -PathType Leaf) -and
                (Test-Path -LiteralPath (Join-Path (Split-Path -Parent $candidate) 'pythonw.exe') -PathType Leaf)) {
            try {
                $version = & $candidate -c 'import sys, tkinter; assert sys.maxsize > 2**32; print(sys.version_info.major, sys.version_info.minor, sep=chr(46))' 2>$null
                if ($LASTEXITCODE -eq 0 -and $version -eq '3.11') { $pythonPath = $candidate; break }
            } catch { <# Try the next runtime, or install the private runtime. #> }
        }
    }
    if (-not $pythonPath) {
        $progressForm = New-Object System.Windows.Forms.Form
        $progressForm.Text = 'Yap! by Mymio - Setup'
        $progressForm.Width = 470
        $progressForm.Height = 150
        $progressForm.StartPosition = 'CenterScreen'
        $progressForm.ControlBox = $false
        $label = New-Object System.Windows.Forms.Label
        $label.Text = 'Preparing a private Python runtime. This can take a few minutes.'
        $label.AutoSize = $true
        $label.Location = New-Object System.Drawing.Point(22, 22)
        $progressForm.Controls.Add($label)
        $bar = New-Object System.Windows.Forms.ProgressBar
        $bar.Style = 'Marquee'
        $bar.Width = 410
        $bar.Location = New-Object System.Drawing.Point(22, 60)
        $progressForm.Controls.Add($bar)
        $progressForm.Show()
        [System.Windows.Forms.Application]::DoEvents()
        if ($env:PROCESSOR_ARCHITECTURE -eq 'ARM64') { throw 'This installer currently supports Windows x64. Install a compatible Python 3.11 x64 runtime, then run setup again under x64 emulation.' }
        $installer = Join-Path $runtimePath 'python-3.11.9-amd64.exe'
        [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
        $client = New-Object Net.Http.HttpClient
        $client.Timeout = [TimeSpan]::FromMinutes(5)
        try {
            $download = $client.GetByteArrayAsync('https://www.python.org/ftp/python/3.11.9/python-3.11.9-amd64.exe')
            while (-not $download.IsCompleted) { [System.Windows.Forms.Application]::DoEvents(); Start-Sleep -Milliseconds 100 }
            [IO.File]::WriteAllBytes($installer, $download.GetAwaiter().GetResult())
        } finally { $client.Dispose() }
        $signature = Get-AuthenticodeSignature -LiteralPath $installer
        if ($signature.Status -ne 'Valid' -or $signature.SignerCertificate.Subject -notmatch 'Python Software Foundation') { throw 'The official Python installer signature could not be verified. Setup stopped before running it.' }
        $installArgs = @('/quiet', 'InstallAllUsers=0', "TargetDir=`"$pythonRoot`"", 'Include_launcher=0', 'AssociateFiles=0', 'Shortcuts=0', 'PrependPath=0', 'Include_test=0', 'Include_doc=0', 'Include_tcltk=1')
        $installerProcess = Start-Process -FilePath $installer -ArgumentList $installArgs -WindowStyle Hidden -PassThru
        while (-not $installerProcess.HasExited) { [System.Windows.Forms.Application]::DoEvents(); Start-Sleep -Milliseconds 100 }
        if ($installerProcess.ExitCode -notin @(0, 3010)) { throw "Python installation failed (code $($installerProcess.ExitCode))." }
        $pythonPath = Join-Path $pythonRoot 'python.exe'
        $progressForm.Close()
    }
    $pythonWindowless = Join-Path (Split-Path -Parent $pythonPath) 'pythonw.exe'
    $logFolder = Join-Path $runtimePath 'logs'
    New-Item -ItemType Directory -Path $logFolder -Force | Out-Null
    $installedWindowless = Join-Path $mymioRoot '.venv\Scripts\pythonw.exe'
    $compatibleInstallation = $false
    $installationMarker = Join-Path $runtimePath 'installed.json'
    if (Test-Path -LiteralPath $installationMarker) {
        try {
            $installed = Get-Content -LiteralPath $installationMarker -Raw -Encoding UTF8 | ConvertFrom-Json
            # An old speech environment needs the OmniVoice repair path. A
            # workspace-only installation remains an intentional valid choice.
            $compatibleInstallation = ($installed.engine -is [bool]) -and (($installed.engine -eq $false) -or ($installed.engine -eq $true -and $installed.engine_id -eq 'omnivoice'))
        } catch { <# Corrupt installation metadata is repaired by setup. #> }
    }
    # The core desktop build ships Live. Studio is an optional add-on.
    $launchDirectly = -not $Setup -and $compatibleInstallation -and ($pythonWindowless -eq $installedWindowless) -and
        (Test-Path -LiteralPath $installedWindowless -PathType Leaf) -and
        (Test-Path -LiteralPath (Join-Path $mymioRoot 'apps\live\out\voices\index.html') -PathType Leaf)
    $entryScript = if ($launchDirectly) { 'tray.py' } else { 'setup_gui.py' }
    if ($pythonWindowless -ne $installedWindowless -and (Test-Path -LiteralPath (Join-Path $mymioRoot '.venv\Scripts\python.exe'))) {
        throw 'This folder has a Python environment that no longer works here. Close Yap!, rename its .venv folder to .venv-backup, then run setup.bat. Leave the data folder in place to keep your voices and models.'
    }
    $launchId = [Guid]::NewGuid().ToString('N')
    $stdoutLog = Join-Path $logFolder ("launcher-$launchId.stdout.log")
    $stderrLog = Join-Path $logFolder ("launcher-$launchId.stderr.log")
    $guiProcess = Start-Process -FilePath $pythonWindowless -ArgumentList @("`"$(Join-Path $PSScriptRoot $entryScript)`"") -WorkingDirectory $mymioRoot -WindowStyle Hidden -RedirectStandardOutput $stdoutLog -RedirectStandardError $stderrLog -PassThru
    Start-Sleep -Milliseconds 1000
    $guiProcess.Refresh()
    if ($guiProcess.HasExited -and $guiProcess.ExitCode -ne 0) { throw "Yap! could not start. Details are saved in $stderrLog" }
} catch {
    if ($progressForm) { $progressForm.Close() }
    $_ | Out-String | Set-Content -LiteralPath (Join-Path $runtimePath 'bootstrap-error.log')
    [System.Windows.Forms.MessageBox]::Show("Yap! could not finish preparing Python.`n`n$($_.Exception.Message)`n`nDetails: .runtime\bootstrap-error.log", 'Yap! setup', 'OK', 'Error') | Out-Null
    exit 1
}
