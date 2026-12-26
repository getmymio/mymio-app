# Only the generated fixture is touched. No desktop, hosts or elevation calls.
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'desktop_alias.ps1') -FunctionsOnly
$fixture = [IO.Path]::GetTempFileName()
$entry = '127.0.0.1 mymio.local # MyMio Core desktop alias v1'
function Assert-DesktopAlias([bool]$Condition, [string]$Message) {
    if (!$Condition) { throw $Message }
}
function Test-DesktopAliasBytes([byte[]]$Expected) {
    $actual = [IO.File]::ReadAllBytes($fixture)
    Assert-DesktopAlias ([Convert]::ToBase64String($actual) -ceq [Convert]::ToBase64String($Expected)) 'Unexpected fixture contents.'
}
function Test-DesktopAliasRefusal([string]$Operation) {
    $before = [IO.File]::ReadAllBytes($fixture)
    $failed = $false
    try { Update-DesktopAlias -Path $fixture -Operation $Operation } catch { $failed = $true }
    Assert-DesktopAlias $failed "Expected refusal of $Operation"
    Test-DesktopAliasBytes $before
}
foreach ($setup in @('Enable','Remove')) {
    $initial = if ($setup -eq 'Enable') { '127.0.0.1 localhost' } else { $entry }
    $bytes = [Text.Encoding]::ASCII.GetBytes($initial)
    [IO.File]::WriteAllBytes($fixture, $bytes)
    $cancelled = Request-DesktopAliasChange $fixture { $false }
    Assert-DesktopAlias ($null -eq $cancelled) 'Cancelling must not request elevation.'
    $approved = Request-DesktopAliasChange $fixture {
        param($question)
        Assert-DesktopAlias ($question.Contains('127.0.0.1 mymio.local')) 'Explain the local mapping before approval.'
        $true
    }
    Assert-DesktopAlias ($approved -ceq $setup) 'Only the applicable operation can be approved.'
    Test-DesktopAliasBytes $bytes
}
foreach ($encoding in @([Text.UTF8Encoding]::new($false), [Text.Encoding]::UTF8,
        [Text.Encoding]::Unicode, [Text.Encoding]::BigEndianUnicode, [Text.Encoding]::GetEncoding(1252))) {
    foreach ($text in @('', "127.0.0.1 unrelated", "# mymio.local café`n127.0.0.1 localhost`n",
            "127.0.0.1 mymio.localhost`r`n# untouched`r`n")) {
        $before = [byte[]]($encoding.GetPreamble() + $encoding.GetBytes($text))
        [IO.File]::WriteAllBytes($fixture, $before)
        Assert-DesktopAlias ((Update-DesktopAlias $fixture Inspect) -eq 'Enable') 'Expected an enable prompt.'
        Test-DesktopAliasBytes $before
        Test-DesktopAliasRefusal Remove
        Update-DesktopAlias $fixture Enable
        $ending = if ($text.Contains("`n") -and !$text.Contains("`r`n")) { "`n" } else { "`r`n" }
        Test-DesktopAliasBytes ([byte[]]($encoding.GetPreamble() + $encoding.GetBytes($entry + $ending + $text)))
        Test-DesktopAliasRefusal Enable
        Assert-DesktopAlias ((Update-DesktopAlias $fixture Inspect) -eq 'Remove') 'Expected a removal prompt.'
        Update-DesktopAlias $fixture Remove
        Test-DesktopAliasBytes $before
    }
}
foreach ($text in @('10.0.0.2 MYMIO.LOCAL', '127.0.0.1 mymio.local', "::1`tlocalhost`tmymio.local.",
        "$entry`r`n$entry", "$entry edited", "broken`0data", "127.0.0.1 different # MyMio Core desktop alias v1",
        "$entry`n10.1.2.3 mymio.local", "broken`rdata")) {
    [IO.File]::WriteAllBytes($fixture, [Text.Encoding]::UTF8.GetBytes($text))
    foreach ($operation in @('Inspect','Enable','Remove')) { Test-DesktopAliasRefusal $operation }
}
Test-DesktopAliasRefusal Unexpected
Write-Output 'Desktop alias byte preservation, reversible edits and conflict checks passed.'
