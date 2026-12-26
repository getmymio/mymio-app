# Exercise only the installation-marker routing block. No app or installer starts.
$ErrorActionPreference = 'Stop'
$source = Get-Content -LiteralPath (Join-Path $PSScriptRoot 'windows.ps1') -Raw -Encoding UTF8
$begin = $source.IndexOf('    $compatibleInstallation = $false')
$end = $source.IndexOf('    $launchDirectly = ', $begin)
if ($begin -lt 0 -or $end -le $begin) { throw 'Cannot find installation routing block.' }
$route = [scriptblock]::Create($source.Substring($begin, $end - $begin))
$entryEnd = $source.IndexOf('    $launchId = ', $end)
$entry = [scriptblock]::Create($source.Substring($end, $entryEnd - $end))
$runtimePath = Join-Path ([IO.Path]::GetTempPath()) ('Mymio-marker-' + [Guid]::NewGuid().ToString('N'))
[IO.Directory]::CreateDirectory($runtimePath) | Out-Null
$marker = Join-Path $runtimePath 'installed.json'
$live = $page = $installedWindowless = $null
try {
    $cases = @(
        @{ Name = 'old speech installation'; Json = '{"version":1,"engine":true}'; Ready = $false },
        @{ Name = 'workspace only'; Json = '{"version":1,"engine":false}'; Ready = $true },
        @{ Name = 'OmniVoice installed'; Json = '{"version":2,"engine":true,"engine_id":"omnivoice"}'; Ready = $true },
        @{ Name = 'other engine'; Json = '{"version":2,"engine":true,"engine_id":"other"}'; Ready = $false },
        @{ Name = 'invalid string boolean'; Json = '{"engine":"false"}'; Ready = $false },
        @{ Name = 'unfinished marker'; Json = '{incomplete'; Ready = $false }
    )
    foreach ($case in $cases) {
        [IO.File]::WriteAllText($marker, $case.Json, [Text.UTF8Encoding]::new($false))
        . $route
        if ($compatibleInstallation -ne $case.Ready) { throw ('Wrong launch route for ' + $case.Name) }
    }
    Remove-Item -LiteralPath $marker
    . $route
    if ($compatibleInstallation) { throw 'A missing marker must run setup.' }
    $mymioRoot = Join-Path $runtimePath 'Yap! first run'
    $installedWindowless = Join-Path $runtimePath 'pythonw.exe'
    $pythonWindowless = $installedWindowless
    $live = Join-Path $mymioRoot 'apps\live\out\voices'
    $page = Join-Path $live 'index.html'
    [IO.Directory]::CreateDirectory($live) | Out-Null
    [IO.File]::WriteAllText($installedWindowless, '')
    [IO.File]::WriteAllText($page, '')
    $compatibleInstallation = $true
    $Setup = $false
    . $entry
    if ($entryScript -ne 'tray.py') { throw 'The Live-only desktop build must work without Studio.' }
    $Setup = $true
    . $entry
    if ($entryScript -ne 'setup_gui.py') { throw 'Explicit repair must still open the installer.' }
    $Setup = $false
    $pythonWindowless = Join-Path $runtimePath 'another-pythonw.exe'
    . $entry
    if ($entryScript -ne 'setup_gui.py') { throw 'Do not reopen a stale environment that failed the Python probe.' }
    $pythonWindowless = $installedWindowless
    Remove-Item -LiteralPath $page
    . $entry
    if ($entryScript -ne 'setup_gui.py') { throw 'A missing Live export requires repair.' }
    Write-Output 'Eleven installation routing checks passed; no runtime started.'
} finally {
    if (Test-Path -LiteralPath $marker) { Remove-Item -LiteralPath $marker }
    if ($page -and (Test-Path -LiteralPath $page)) { Remove-Item -LiteralPath $page }
    if ($installedWindowless -and (Test-Path -LiteralPath $installedWindowless)) { Remove-Item -LiteralPath $installedWindowless }
    while ($live -and $live.StartsWith($runtimePath + '\')) {
        if ([IO.Directory]::Exists($live)) { [IO.Directory]::Delete($live) }
        $live = Split-Path -Parent $live
    }
    Remove-Item -LiteralPath $runtimePath
}
