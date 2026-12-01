function Test-MymioInstallRoot {
    param([string]$Root)
    return (Test-Path -LiteralPath (Join-Path $Root 'Start Mymio.ps1') -PathType Leaf) -and
        (Test-Path -LiteralPath (Join-Path $Root 'bootstrap\tray.py') -PathType Leaf) -and
        (Test-Path -LiteralPath (Join-Path $Root 'core\mymio_heart\app.py') -PathType Leaf)
}

function Get-MymioInstances {
    param([object[]]$Processes, [object[]]$PreviouslyOwned = @())
    if (-not $PSBoundParameters.ContainsKey('Processes')) {
        $session = [Diagnostics.Process]::GetCurrentProcess().SessionId
        $Processes = Get-CimInstance -ClassName Win32_Process -Filter "SessionId = $session" -Property Name,ProcessId,ParentProcessId,CreationDate,CommandLine,ExecutablePath
    }
    $previousById = @{}
    foreach ($instance in $PreviouslyOwned) { $previousById[$instance.ProcessId] = $instance }
    $roots = @{}
    $owned = @{}
    foreach ($process in $Processes) {
        if ($process.ProcessId -eq $PID -or -not $process.CreationDate) { continue }
        $previous = $previousById[$process.ProcessId]
        if ($previous -and $process.CreationDate -eq $previous.CreationDate) {
            $owned[$process.ProcessId] = @{ Process = $process; Kind = $previous.Kind; Rank = $previous.Rank }
            continue
        }
        if (-not $process.CommandLine) { continue }
        $arguments = ($process.CommandLine -replace '^\s*(?:"[^"]+"|\S+)\s*', '').Replace('/', '\')
        $entry = $null
        $kind = $null
        if ($process.Name -in @('powershell.exe', 'pwsh.exe')) {
            if ($arguments -match '^(?:(?:-(?:NoProfile|STA|MTA|NoLogo|NonInteractive)\s+)|(?:-(?:WindowStyle|ExecutionPolicy)\s+\w+\s+))*-File\s+(?:"(?<path>[A-Z]:\\[^"]+)"|(?<path>[A-Z]:\\\S+))(?=\s|$)') {
                $entry = $Matches.path
                if ($entry -match '^(?<root>.+)\\Start Mymio(?: Live| Studio)?\.ps1$') { $kind = 'Launcher' }
                elseif ($entry -match '^(?<root>.+)\\bootstrap\\windows\.ps1$') { $kind = 'Bootstrap' }
            }
        } elseif ($process.Name -in @('python.exe', 'pythonw.exe', 'py.exe')) {
            if ($arguments -match '^(?:-u\s+)?-m\s+(?:uvicorn\s+"?mymio_heart\.app:app"?|mymio_heart\.(?:[a-z_]+_worker|prefetch))(?=\s|$)') {
                $owned[$process.ProcessId] = @{ Process = $process; Kind = 'Heart or worker'; Rank = 2 }
                continue
            }
            if ($arguments -match '^(?:"(?<path>[A-Z]:\\[^"]+)"|(?<path>[A-Z]:\\\S+))(?=\s|$)') {
                $entry = $Matches.path
                if ($entry -match '^(?<root>.+)\\bootstrap\\(?:tray|setup_gui)\.py$') { $kind = 'Tray or setup' }
            }
        } elseif ($process.Name -eq 'node.exe') {
            if ($arguments -match '^(?:"(?<path>[A-Z]:\\[^"]+)"|(?<path>[A-Z]:\\\S+))(?=\s|$)') {
                $entry = [IO.Path]::GetFullPath($Matches.path)
                if ($entry -match '^(?<root>.+)\\node_modules\\next\\dist\\(?:bin\\next(?:\.js)?|server\\lib\\start-server\.js)$') { $kind = 'Web workspace' }
            }
        } elseif ($process.Name -eq 'audiocpp_server.exe' -and $process.ExecutablePath -match '^(?<root>.+)\\\.runtime\\native\\') {
            $kind = 'Speech worker'
        }
        if (-not $kind) { continue }
        $root = [IO.Path]::GetFullPath($Matches.root)
        if (-not $roots.ContainsKey($root)) { $roots[$root] = Test-MymioInstallRoot $root }
        if ($roots[$root]) { $owned[$process.ProcessId] = @{ Process = $process; Kind = $kind; Rank = 0 } }
    }
    # Only follow tool processes Mymio actually starts. A default browser or
    # editor launched by the tray can own tabs and work from other applications.
    $changed = $true
    while ($changed) {
        $changed = $false
        foreach ($process in $Processes) {
            if ($process.ProcessId -eq $PID -or $owned.ContainsKey($process.ProcessId)) { continue }
            $parent = $owned[$process.ParentProcessId]
            if (-not $parent -or -not $process.CreationDate -or $process.CreationDate -lt $parent.Process.CreationDate) { continue }
            if ($process.Name -notmatch '^(?:pythonw?|py|node|cmd|ffmpeg|ffprobe|audiocpp_server|nvidia-smi|python-3\.11\.9-amd64)\.exe$') { continue }
            $owned[$process.ProcessId] = @{ Process = $process; Kind = 'Child worker'; Rank = $parent.Rank + 1 }
            $changed = $true
        }
    }
    $owned.Values | Sort-Object { $_.Rank } | ForEach-Object {
        [pscustomobject]@{ ProcessId = $_.Process.ProcessId; Name = $_.Process.Name; CreationDate = $_.Process.CreationDate; Kind = $_.Kind; Rank = $_.Rank }
    }
}

function Stop-MymioInstances {
    $errors = @{}
    $found = @{}
    $currentOwner = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
    $deadline = [DateTime]::UtcNow.AddSeconds(5)
    do {
        $remaining = @(Get-MymioInstances -PreviouslyOwned @($found.Values))
        foreach ($instance in $remaining) {
            $key = '{0}/{1:o}' -f $instance.ProcessId, $instance.CreationDate
            $found[$key] = $instance
            if ([DateTime]::UtcNow -ge $deadline) { continue }
            $liveProcess = Get-Process -Id $instance.ProcessId -ErrorAction SilentlyContinue
            if (-not $liveProcess) { continue }
            try {
                # Pin the original process handle and check the creation time
                # before stopping, in case Windows has reused the snapshot PID.
                $null = $liveProcess.Handle
                if ([Math]::Abs(($liveProcess.StartTime - $instance.CreationDate).TotalMilliseconds) -gt 1000) { continue }
                $identity = Get-CimInstance -ClassName Win32_Process -Filter "ProcessId = $($instance.ProcessId)"
                if (-not $identity -or $identity.CreationDate -ne $instance.CreationDate) { continue }
                $owner = Invoke-CimMethod -InputObject $identity -MethodName GetOwnerSid
                if ($owner.ReturnValue -ne 0 -or $owner.Sid -ne $currentOwner) {
                    throw 'The Windows account that owns this process could not be confirmed as your account.'
                }
                $wait = [Math]::Min(250, [Math]::Max(0, [int]($deadline - [DateTime]::UtcNow).TotalMilliseconds))
                $closed = $instance.Kind -eq 'Launcher' -and $liveProcess.CloseMainWindow() -and $liveProcess.WaitForExit($wait)
                if (-not $closed) { Stop-Process -InputObject $liveProcess -Force -ErrorAction Stop }
            } catch {
                $errors[$key] = $_.Exception.Message
            } finally {
                $liveProcess.Dispose()
            }
        }
        if (-not $remaining.Count) { break }
        Start-Sleep -Milliseconds 150
    } while ([DateTime]::UtcNow -lt $deadline)
    $remaining = @(Get-MymioInstances -PreviouslyOwned @($found.Values))
    $runningKeys = @($remaining | ForEach-Object { '{0}/{1:o}' -f $_.ProcessId, $_.CreationDate })
    return [pscustomobject]@{
        Stopped = @($found.Keys | Where-Object { $_ -notin $runningKeys }).Count
        Remaining = $remaining
        Errors = @($errors.GetEnumerator() | Where-Object { $_.Key -in $runningKeys } | ForEach-Object { [string]$_.Value })
    }
}
