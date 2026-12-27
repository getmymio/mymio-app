# Run in a clean Windows PowerShell process. No network, desktop writes or child applications.
$ErrorActionPreference = 'Stop'
$repo = Split-Path -Parent $PSScriptRoot
. (Join-Path $repo 'launcher\packages.ps1')
function Assert-Mymio($Condition, $Message) { if (!$Condition) { throw $Message } }
function Assert-MymioReject([scriptblock]$Test, $Pattern) {
    try { & $Test } catch { if ($_.Exception.Message -match $Pattern) {return}; throw }
    throw "Expected rejection matching $Pattern"
}
$area = [IO.DirectoryInfo]::new([IO.Path]::GetTempPath()).CreateSubdirectory("Mymio-test-$([guid]::NewGuid())")
$env:LOCALAPPDATA = $area.FullName
$env:MYMIO_YAP_ROOT = $env:MYMIO_LYV_ROOT = $null
function New-ExampleZip($Name, $Version, $Extra) {
    $file = Join-Path $area.FullName ($Name + '.zip')
    $zip = [IO.Compression.ZipFile]::Open($file,'Create')
    try {
        foreach ($entry in @('package.json','launcher/core.ps1') + $products.yap.required + @($Extra)) {
            if (!$entry) { continue }
            $writer = [IO.StreamWriter]::new($zip.CreateEntry("yap/$entry").Open())
            if ($entry -eq 'package.json') { $writer.Write((@{name='mymio'; version=$Version} | ConvertTo-Json)) }
            else { $writer.Write('fixture') }
            $writer.Dispose()
        }
    } finally { $zip.Dispose() }
    return [pscustomobject]@{Path=$file;Version=$Version;Digest=(Get-FileHash -LiteralPath $file).Hash;Size=([IO.FileInfo]$file).Length}
}
function New-ExampleRelease($Tag, $Preview, $File='Yap-desktop.zip') {
    return @{tag_name=$Tag; prerelease=$Preview; draft=$false; assets=@(@{name=$File; digest='sha256:'+('a'*64);size=240;browser_download_url="https://github.com/getmymio/mymio-app/releases/download/$Tag/$File"})}
}
try {
    $releases = @((New-ExampleRelease v1.3.0 $true),(New-ExampleRelease v1.2.0 $false Source.zip),(New-ExampleRelease v1.1.0 $false))
    Assert-Mymio ((Select-MymioRelease yap $releases).Version -eq '1.1.0') 'Prefer a packaged stable build'
    $releases[2].draft=$true
    Assert-Mymio ((Select-MymioRelease yap $releases).Preview) 'Show preview if only packaged choice'
    $releases[0].assets[0].browser_download_url='https://example.com/file'
    Assert-MymioReject { Select-MymioRelease yap $releases } 'no compatible'
    Assert-Mymio (!$([bool](Get-MymioInstall yap))) 'Empty installation'
    $valid=New-ExampleZip happy 1.1.1
    $bad=New-ExampleZip unsafe 1.1.1 '../escape'
    Assert-MymioReject { Install-MymioPackage yap $bad } 'unsafe'
    $bad=New-ExampleZip badcase 1.1.1 'PACKAGE.JSON'
    Assert-MymioReject { Install-MymioPackage yap $bad } 'duplicate'
    $bad=New-ExampleZip suspect 1.1.1
    $bad.Digest='a'*64
    Assert-MymioReject { Install-MymioPackage yap $bad } 'checksum'
    Assert-Mymio (!(Get-MymioInstall yap)) 'Invalid ZIP cannot make an install'
    $job = Start-MymioTransfer yap $valid
    try {
        $active = $job.Worker.EndInvoke($job.Result)[0]
        Assert-Mymio ($job.Progress.Stage -eq 'Finishing' -and $job.Progress.Value -eq 99) 'Worker progress'
    } finally { $job.Worker.Dispose() }
    Assert-Mymio ((Get-MymioInstall yap).Version -eq '1.1.1') 'Register after installation'
    Assert-MymioReject { Set-MymioInstall lyv $active.Root } 'complete'
    Assert-MymioReject { Install-MymioPackage yap $valid } 'already'
    Assert-MymioReject { Install-MymioPackage yap (New-ExampleZip old 1.0.0) } 'already'
    Assert-MymioReject { Install-MymioPackage yap (New-ExampleZip traversal 1.1.2 'a/../../escape') } 'unsafe'
    $data = [IO.Directory]::CreateDirectory((Join-Path $active.Root 'data'))
    [IO.File]::WriteAllText((Join-Path $data.FullName 'personal.txt'),'local')
    $updated=Install-MymioPackage yap (New-ExampleZip newer 1.1.2)
    Assert-Mymio ([IO.File]::Exists((Join-Path $updated.Root 'data\personal.txt'))) 'Preserve data files'
    Assert-Mymio ((Get-MymioInstall yap).Version -eq '1.1.2') 'activate update'
    $external=Join-Path $area.FullName 'other folder [dev]!'
    [IO.Directory]::Move($updated.Root,$external)
    Assert-Mymio (!(Get-MymioInstall yap)) 'Revalidate moved location'
    Set-MymioInstall yap $external
    Assert-Mymio ((Get-MymioInstall yap).Root -eq $external) 'Locate pre-existing copies'
    Assert-MymioReject { Install-MymioPackage yap (New-ExampleZip external 1.1.3) } 'manual'
    Write-Host 'Mymio package and folder checks passed.'
} finally {
    if ($area.Parent.FullName.TrimEnd('\') -eq [IO.Path]::GetTempPath().TrimEnd('\') -and $area.Name -match '^Mymio-test-[a-f0-9-]+$') { $area.Delete($true) }
}
