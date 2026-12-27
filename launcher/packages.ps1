# SPDX-License-Identifier: MIT
# This catalog is local. A release can provide package bytes, never a startup command.
Add-Type -AssemblyName System.IO.Compression
Add-Type -AssemblyName System.IO.Compression.FileSystem
Add-Type -AssemblyName System.Net.Http
$products = @{
    yap = @{
        name='Yap!'; package='mymio'; repo='mymio-app'; asset='Yap-desktop.zip'; minimum='0.2.3'
        required=@('Open Yap!.cmd','Start Mymio.ps1','bootstrap/tray.py','bootstrap/desktop_home.py','core/mymio_heart/app.py')
        keep=@('data','.runtime','.venv')
    }
    lyv = @{
        name='Lyv!'; package='lyv-by-mymio'; repo='lyv'; asset='Lyv-Windows-x64.zip'; minimum='0.2.1'
        required=@('Open Lyv!.cmd','Open Lyv!.ps1','server.mjs','mymio-core/agent.py','tools/start-desktop.mjs')
        keep=@('.local')
    }
}

function Get-MymioHome { [IO.Path]::Combine($env:LOCALAPPDATA,'Mymio') }
function Start-MymioTransfer([ValidateSet('lyv','yap')]$Id, $Build=$null, $Library="$PSScriptRoot\packages.ps1") {
    $status = [hashtable]::Synchronized(@{Stage='Checking releases'; Value=0})
    $worker = [PowerShell]::Create()
    [void]$worker.AddScript({
        param($Library,$Id,$Build,$JobStatus)
        $ErrorActionPreference='Stop'
        . $Library
        if (!$Build) { return Get-MymioRelease $Id }
        Install-MymioPackage $Id $Build { param($stage,$value) $JobStatus.Stage=$stage; $JobStatus.Value=$value }
    }).AddArgument($Library).AddArgument($Id).AddArgument($Build).AddArgument($status)
    return @{Id=$Id; Install=[bool]$Build; Worker=$worker; Result=$worker.BeginInvoke(); Progress=$status}
}
function Get-MymioEntry([ValidateSet('lyv','yap')]$Id, [string]$Folder) {
    try {
        if ($Folder -notmatch '^[A-Za-z]:[\\/]' -or $Folder -match '["\r\n]') { return }
        $Folder = [IO.Path]::GetFullPath($Folder).TrimEnd('\')
        $info = [IO.FileInfo]::new([IO.Path]::Combine($Folder,'package.json'))
        if (!$info.Exists -or $info.Length -gt 1MB) { return }
        $package = [IO.File]::ReadAllText($info.FullName) | ConvertFrom-Json
        if ($package.name -cne $products[$Id].package -or $package.version -notmatch '^\d{1,6}\.\d{1,6}\.\d{1,6}$') { return }
        foreach ($relative in $products[$Id].required) {
            if (![IO.File]::Exists([IO.Path]::Combine($Folder,$relative))) { return }
        }
        [pscustomobject]@{Root=$Folder;Version=$package.version}
    } catch { return }
}

function Get-MymioInstall([ValidateSet('lyv','yap')]$Id) {
    $override = [Environment]::GetEnvironmentVariable("MYMIO_$($Id.ToUpperInvariant())_ROOT")
    if ($override) { return Get-MymioEntry $Id $override }
    $file = [IO.Path]::Combine((Get-MymioHome),'Core',"$Id.json")
    try {
        if ([IO.File]::Exists($file)) {
            $record = [IO.File]::ReadAllText($file) | ConvertFrom-Json
            return Get-MymioEntry $Id $record.root
        }
    } catch { return }
}
function Set-MymioInstall([ValidateSet('lyv','yap')]$Id, [string]$Folder) {
    $entry = Get-MymioEntry $Id $Folder
    if (!$entry) { throw "Choose the complete $($products[$Id].name) folder containing its Open command." }
    $dir = [IO.Directory]::CreateDirectory([IO.Path]::Combine((Get-MymioHome),'Core'))
    $target = [IO.Path]::Combine($dir.FullName,"$Id.json")
    $tmp = "$target.$([guid]::NewGuid()).tmp"
    [IO.File]::WriteAllText($tmp,(@{root=$entry.Root} | ConvertTo-Json -Compress))
    try {
        if ([IO.File]::Exists($target)) { [IO.File]::Replace($tmp,$target,"$tmp.bak"); [IO.File]::Delete("$tmp.bak") }
        else { [IO.File]::Move($tmp,$target) }
    } finally { [IO.File]::Delete($tmp) }
}
function Select-MymioRelease([ValidateSet('lyv','yap')]$Id, $Releases) {
    $app = $products[$Id]
    $builds = foreach ($item in $Releases) {
        $tag = $item.tag_name
        if ($item.draft -or ($item.prerelease -and $Id -ne 'yap') -or
            $tag -cnotmatch '^v\d{1,6}\.\d{1,6}\.\d{1,6}$' -or [version]$tag.Substring(1) -lt [version]$app.minimum) { continue }
        $url = "https://github.com/getmymio/$($app.repo)/releases/download/$tag/$($app.asset)"
        foreach ($asset in $item.assets) {
            if ($asset.name -ceq $app.asset -and $asset.browser_download_url -ceq $url -and
                $asset.digest -cmatch '^sha256:[a-f0-9]{64}$' -and $asset.size -gt 0 -and $asset.size -le 1GB) {
                [pscustomobject]@{Version=$tag.Substring(1);Preview=[bool]$item.prerelease;Url=$url;
                    Digest=$asset.digest.Substring(7);Size=[long]$asset.size}
            }
        }
    }
    $chosen = $builds | Sort-Object Preview,@{Expression={[version]$_.Version};Descending=$true} | Select-Object -First 1
    if (!$chosen) { throw "No compatible $($app.name) desktop ZIP is available yet. Try again later or locate your existing folder." }
    $chosen
}

function Receive-MymioBytes([string]$Url, [IO.Stream]$Output, [long]$Limit, [scriptblock]$Progress) {
    $handler = [Net.Http.HttpClientHandler]::new()
    $handler.AllowAutoRedirect = $false
    $client = [Net.Http.HttpClient]::new($handler)
    $client.DefaultRequestHeaders.UserAgent.ParseAdd('Mymio-Core/1.0')
    $timeout = [Threading.CancellationTokenSource]::new([TimeSpan]::FromMinutes(15))
    try {
        for ($i=0; $i -lt 5; $i++) {
            $location = [uri]$Url
            if ($location.Scheme -ne 'https' -or !$location.IsDefaultPort -or $location.UserInfo -or
                $location.Host -notin @('api.github.com','github.com','release-assets.githubusercontent.com','objects.githubusercontent.com')) {
                throw 'Unexpected download location.'
            }
            $response = $client.GetAsync($location,[Net.Http.HttpCompletionOption]::ResponseHeadersRead,$timeout.Token).GetAwaiter().GetResult()
            try {
                if ([int]$response.StatusCode -in @(301,302,303,307,308)) {
                    $Url = $response.Headers.Location.AbsoluteUri
                    continue
                }
                if (!$response.IsSuccessStatusCode) { throw "GitHub returned $([int]$response.StatusCode). Try again later." }
                $stream = $response.Content.ReadAsStreamAsync().GetAwaiter().GetResult()
                $buffer = [byte[]]::new(256KB)
                $next = 0
                while (($count=$stream.ReadAsync($buffer,0,$buffer.Length,$timeout.Token).GetAwaiter().GetResult()) -gt 0) {
                    if ($Output.Length + $count -gt $Limit) { throw 'Download exceeded the expected size.' }
                    $Output.Write($buffer,0,$count)
                    if ($Progress -and $Output.Length -ge $next) { & $Progress "Downloading" ([int](90*$Output.Length/$Limit)); $next=$Output.Length+512KB }
                }
                return
            } finally { $response.Dispose() }
        }
        throw 'Too many redirects from GitHub.'
    } finally { $client.Dispose(); $timeout.Dispose() }
}
function Get-MymioRelease([ValidateSet('lyv','yap')]$Id) {
    $buffer = [IO.MemoryStream]::new()
    try {
        Receive-MymioBytes "https://api.github.com/repos/getmymio/$($products[$Id].repo)/releases?per_page=30" $buffer 8MB
        Select-MymioRelease $Id ([Text.Encoding]::UTF8.GetString($buffer.ToArray()) | ConvertFrom-Json)
    } finally { $buffer.Dispose() }
}
function Expand-MymioPackage([string]$Archive,[string]$Destination) {
    $zip = [IO.Compression.ZipFile]::OpenRead($Archive)
    $names = [Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
    $prefix = $null
    $total = 0L
    try {
        if ($zip.Entries.Count -gt 60000) { throw 'Too many files in the package.' }
        foreach ($entry in $zip.Entries) {
            $name = $entry.FullName.TrimEnd('/')
            if (!$name -or ($entry.ExternalAttributes -band 0xf0000000) -eq 0xa0000000 -or ($entry.ExternalAttributes -band 1024) -or
                $name -match '[\\:*?"<>|\x00-\x1f]|(^|/)(\.{1,2}|con|prn|aux|nul|com[0-9]|lpt[0-9])(\.|/|$)|[. ](/|$)|//|^/') {
                throw 'Unsafe ZIP path.'
            }
            if (!$names.Add($name)) { throw 'Duplicate ZIP path.' }
            $parts = $name.Split('/',2)
            if (!$prefix) { $prefix = $parts[0] }
            if ($prefix -cne $parts[0] -or ($parts.Count -ne 2 -and $entry.Name)) { throw 'Unsafe package layout.' }
            if (!$entry.Name) { continue }
            $total += $entry.Length
            if ($total -gt 3GB -or $entry.Length -gt 1GB) { throw 'Package expands beyond the allowed size.' }
            $target = [IO.Path]::GetFullPath([IO.Path]::Combine($Destination,$parts[1]))
            if (!$target.StartsWith($Destination+'\',[StringComparison]::OrdinalIgnoreCase)) { throw 'Unsafe path.' }
            [void][IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($target))
            [IO.Compression.ZipFileExtensions]::ExtractToFile($entry,$target,$false)
        }
    } finally { $zip.Dispose() }
}

function Install-MymioPackage([ValidateSet('lyv','yap')]$Id, $Release, [scriptblock]$Progress) {
    $apps = [IO.Directory]::CreateDirectory([IO.Path]::Combine((Get-MymioHome),'Apps'))
    $target = [IO.Path]::Combine($apps.FullName,$Id)
    $old = Get-MymioInstall $Id
    if ($old -and $old.Root -ne $target) { throw 'This is a manual installation. Use its own update procedure to keep your files safe.' }
    if (!$old -and [Environment]::GetEnvironmentVariable("MYMIO_$($Id.ToUpperInvariant())_ROOT")) {
        throw "The saved environment override for $Id points to an incomplete installation. Correct the folder path first."
    }
    if ($old -and [version]$old.Version -ge [version]$Release.Version) { throw 'This or a newer version is already installed.' }
    if (!$old -and [IO.Directory]::Exists($target)) { throw 'The destination is in use. Locate that installation first.' }
    $area = $apps.CreateSubdirectory('.install-'+[guid]::NewGuid())
    $stage = [IO.Path]::Combine($area.FullName,'app')
    $backup = $target+'.previous-'+[guid]::NewGuid()
    try {
        $archive = $Release.Path
        if (!$archive) {
            $archive = [IO.Path]::Combine($area.FullName,'desktop.zip')
            $output = [IO.File]::Open($archive,'CreateNew','Write','None')
            try { Receive-MymioBytes $Release.Url $output $Release.Size $Progress }
            finally { $output.Dispose() }
        }
        if ($Progress) { & $Progress 'Verifying' 91 }
        if (([IO.FileInfo]$archive).Length -ne $Release.Size -or (Get-FileHash -LiteralPath $archive -Algorithm SHA256).Hash -ne $Release.Digest) {
            throw 'ZIP checksum mismatch. Please retry the download.'
        }
        if ($Progress) { & $Progress 'Unpacking' 94 }
        Expand-MymioPackage $archive $stage
        $entry = Get-MymioEntry $Id $stage
        if (!$entry -or $entry.Version -cne $Release.Version -or ![IO.File]::Exists("$stage\launcher\core.ps1")) { throw 'Incomplete package or wrong product version.' }
        if ($old -and (Get-MymioInstall $Id).Root -ne $old.Root) { throw 'The installation changed. Check again.' }
        if ($Progress) { & $Progress 'Finishing' 99 }
        if ($old) {
            if ($Id -eq 'lyv' -and [IO.Directory]::Exists($target+'\.local') -and [IO.Directory]::GetFiles($target+'\.local','*.desktop').Count) { throw 'Stop Lyv! before updating.' }
            if ($Id -eq 'yap') {
                try { $worker = [Threading.EventWaitHandle]::OpenExisting('Local\Mymio.Yap.Quit.v1') } catch [Threading.WaitHandleCannotBeOpenedException] { $worker=$null }
                if ($worker) { $worker.Dispose(); throw 'Stop Yap! before updating.' }
            }
            [IO.Directory]::Move($target,$backup)
        }
        $moved = @()
        try {
            if ($old) {
                foreach ($name in $products[$Id].keep) {
                    if ([IO.Directory]::Exists("$backup\$name")) {
                        [IO.Directory]::Move("$backup\$name","$stage\$name")
                        $moved += $name
                    }
                }
            }
            [IO.Directory]::Move($stage,$target)
            Set-MymioInstall $Id $target
        } catch {
            if (![IO.Directory]::Exists($stage)) { [IO.Directory]::Move($target,$stage) }
            foreach ($name in $moved) { [IO.Directory]::Move("$stage\$name","$backup\$name") }
            if ($old) { [IO.Directory]::Move($backup,$target) }
            throw
        }
        Get-MymioInstall $Id
    } finally {
        # Never remove a staging folder that might still contain user data.
        if ($area.Parent.FullName -eq $apps.FullName -and $area.Name -match '^\.install-[0-9a-f-]+$' -and
            !($products[$Id].keep | Where-Object { [IO.Directory]::Exists("$stage\$_") })) { $area.Delete($true) }
    }
}
