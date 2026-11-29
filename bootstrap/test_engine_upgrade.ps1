# Exercise only the installation-marker routing block. No app or installer starts.
$ErrorActionPreference = 'Stop'
$source = Get-Content -LiteralPath (Join-Path $PSScriptRoot 'windows.ps1') -Raw -Encoding UTF8
$begin = $source.IndexOf('    $compatibleInstallation = $false')
$end = $source.IndexOf('    $launchDirectly = ', $begin)
if ($begin -lt 0 -or $end -le $begin) { throw 'Cannot find installation routing block.' }
$route = [scriptblock]::Create($source.Substring($begin, $end - $begin))
$runtimePath = Join-Path ([IO.Path]::GetTempPath()) ('Mymio-marker-' + [Guid]::NewGuid().ToString('N'))
[IO.Directory]::CreateDirectory($runtimePath) | Out-Null
$marker = Join-Path $runtimePath 'installed.json'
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
    Write-Output 'Seven installation routing checks passed; no runtime started.'
} finally {
    if (Test-Path -LiteralPath $marker) { Remove-Item -LiteralPath $marker }
    # The directory contains only the one marker created above; no recursive deletion.
    Remove-Item -LiteralPath $runtimePath
}
