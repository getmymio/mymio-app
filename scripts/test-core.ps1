# Isolated end-to-end test. No real tray, shortcuts, network or app launches.
$ErrorActionPreference='Stop'
$root = Split-Path -Parent $PSScriptRoot
$area = [IO.DirectoryInfo]::new([IO.Path]::GetTempPath()).CreateSubdirectory("Mymio-core-$([guid]::NewGuid())")
$env:LOCALAPPDATA = $area.FullName
$env:MYMIO_YAP_ROOT = $env:MYMIO_LYV_ROOT = $null
$ps = Join-Path $PSHOME 'powershell.exe'
function Start-TestCore($Id) {
    $file = Join-Path $area.FullName "$Id\launcher\core.ps1"
    $child = Start-Process -FilePath $ps -WindowStyle Hidden -ArgumentList "-NoProfile -STA -File ""$file"" -Register $Id -Background -SelfTest" -PassThru -RedirectStandardError "$file.err"
    [void]$child.Handle # Retain ExitCode after WaitForExit on Windows PowerShell.
    return $child
}
try {
    . "$root\launcher\packages.ps1"
    foreach ($id in @('lyv','yap')) {
        $base = Join-Path $area.FullName $id
        foreach ($f in $products[$id].required) {
            $path=[IO.Path]::Combine($base,$f)
            [void][IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($path))
            [IO.File]::WriteAllText($path,'ignore')
        }
        [IO.File]::WriteAllText("$base\package.json",(@{name=$products[$id].package; version='1.3.0'}|ConvertTo-Json))
        Copy-Item -LiteralPath "$root\launcher" -Destination $base -Recurse
    }
    foreach ($first in 'lyv','yap') {
        $second=if ($first -eq 'lyv') {'yap'} else {'lyv'}
        $a=Start-TestCore $first
        $statusFile=Join-Path $area.FullName 'state.json'
        for($i=0; $i -lt 100 -and ![IO.File]::Exists($statusFile) -and !$a.HasExited; $i++){Start-Sleep -Milliseconds 100}
        if (![IO.File]::Exists($statusFile)) { throw "Start failed. $(Get-Content -LiteralPath "$area\$first\launcher\core.ps1.err" -Raw)" }
        $report=[IO.File]::ReadAllText($statusFile)|ConvertFrom-Json
        if ($report.pid -ne $a.Id -or $report.$first -ne '1.3.0' -or $report.$second) { throw "First registration failed. $report" }
        $b=Start-TestCore $second
        if (!$b.WaitForExit(10000) -or $b.ExitCode -ne 0) { throw "Second launcher did not join. B=$($b.ExitCode) A=$($a.HasExited) $(Get-Content -LiteralPath "$area\$second\launcher\core.ps1.err" -Raw) $(Get-Content -LiteralPath "$area\$first\launcher\core.ps1.err" -Raw) $(Get-Content -LiteralPath $statusFile -Raw)" }
        Start-Sleep -Milliseconds 800
        $report=[IO.File]::ReadAllText($statusFile)|ConvertFrom-Json
        if ($report.pid -ne $a.Id -or $report.lyv -ne '1.3.0' -or $report.yap -ne '1.3.0') { throw "Attach failed. $report" }
        foreach ($label in 'Start Yap!','Open My Voices','Open Live alerts','Open Studio','Setup / repair','Stop all Yap! instances','Open logs','View launcher source','Create desktop shortcut','Quit Mymio Core') {
            if ($label -notin $report.commands) { throw "Missing action $label" }
        }
        if (![IO.File]::Exists("$area\preview.png")) { throw 'Missing layout capture' }
        if ($env:MYMIO_TEST_PREVIEW) { [IO.File]::Copy("$area\preview.png",$env:MYMIO_TEST_PREVIEW,$true) }
        [IO.File]::WriteAllText("$area\done",'1')
        if (!$a.WaitForExit(8000) -or $a.ExitCode -ne 0) { throw 'Test core did not close.' }
        foreach($f in 'done','state.json','Mymio\Core\yap.json','Mymio\Core\lyv.json') { [IO.File]::Delete("$area\$f") }
        Write-Host "Passed $first then $second with a single Core."
    }
} finally {
    if ($area.Parent.FullName.TrimEnd('\') -eq [IO.Path]::GetTempPath().TrimEnd('\') -and $area.Name -match '^Mymio-core-[0-9a-f-]+$') {
        [IO.File]::WriteAllText("$area\done",'1')
        if (!$a -or $a.HasExited -or $a.WaitForExit(4000)) { $area.Delete($true) }
    }
}
