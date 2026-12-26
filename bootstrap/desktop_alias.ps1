# Optional desktop shortcut. Only this script's exact tagged line is managed.
[CmdletBinding(PositionalBinding=$false, DefaultParameterSetName='Prompt')]
param(
    [Parameter(ParameterSetName='Library')][switch]$FunctionsOnly,
    [Parameter(ParameterSetName='Apply')][ValidateSet('Enable','Remove')][string]$Change
)
$ErrorActionPreference = 'Stop'

function Update-DesktopAlias {
    param([Parameter(Mandatory)][string]$Path,
          [Parameter(Mandatory)][ValidateSet('Inspect','Enable','Remove')][string]$Operation)
    $tag = 'MyMio Core desktop alias v1'
    $entry = "127.0.0.1 mymio.local # $tag"
    if ([IO.File]::GetAttributes($Path) -band [IO.FileAttributes]::ReparsePoint) {
        throw 'The hosts file is a link. No changes were made.'
    }
    $access = if ($Operation -eq 'Inspect') { [IO.FileAccess]::Read } else { [IO.FileAccess]::ReadWrite }
    $file = [IO.File]::Open($Path, [IO.FileMode]::Open, $access, [IO.FileShare]::Read)
    try {
        if ($file.Length -gt 4MB) { throw 'The hosts file is unusually large. Check it manually.' }
        $bytes = [IO.BinaryReader]::new($file).ReadBytes([int]$file.Length)
        $prefix = [BitConverter]::ToString($bytes, 0, [Math]::Min(4, $bytes.Length))
        # Latin-1 maps each byte 1:1 so UTF-8 and ANSI comments round-trip unchanged.
        $encoding = [Text.Encoding]::GetEncoding(28591)
        $skip = 0
        if ($prefix -match '^(FF-FE-00-00|00-00-FE-FF)') { throw 'Unsupported hosts encoding.' }
        if ($prefix -match '^(FF-FE|FE-FF)') {
            $encoding = [Text.UnicodeEncoding]::new($prefix.StartsWith('FE-FF'), $false, $true)
            $skip = 2
        } elseif ($prefix.StartsWith('EF-BB-BF')) { $skip = 3 }
        $text = $encoding.GetString($bytes, $skip, $bytes.Length - $skip)
        if ($text -match '[\x00-\x08\x0B\x0C\x0E-\x1F]|\r(?!\n)') { throw 'Unexpected hosts file format.' }
        $managed = [regex]::Matches($text, '(?m)^' + [regex]::Escape($entry) + '(?:\r?\n|\z)')
        if ($managed.Count -gt 1) { throw 'Duplicate MyMio entries. Check the hosts file manually.' }
        $other = $text
        if ($managed.Count) { $other = $text.Remove($managed[0].Index, $managed[0].Length) }
        $active = $other -replace '(?m)#.*$', ''
        if ($other -match 'MyMio Core desktop alias' -or $active -match '(?<![a-z0-9_.-])mymio\.local(?![a-z0-9_-]|\.[a-z0-9_-])') {
            throw 'A separate or edited entry for mymio.local exists. No changes were made.'
        }
        $expected = if ($managed.Count) { 'Remove' } else { 'Enable' }
        if ($Operation -eq 'Inspect') { return $expected }
        if ($Operation -ne $expected) { throw 'The file changed. Reopen setup and check the proposed change.' }
        # Prepend after the BOM. The original final newline (or lack of one) stays intact.
        $ending = if ($text.Contains("`n") -and !$text.Contains("`r`n")) { "`n" } else { "`r`n" }
        $next = if ($Operation -eq 'Enable') { $entry + $ending + $text } else { $other }
        $result = $encoding.GetBytes($next)
        try {
            $file.Position = $skip
            $file.Write($result, 0, $result.Length)
            $file.SetLength($skip + $result.Length)
            $file.Flush($true)
        } catch {
            $file.Position = 0
            $file.Write($bytes, 0, $bytes.Length)
            $file.SetLength($bytes.Length)
            $file.Flush($true)
            throw
        }
    } finally { $file.Dispose() }
}

function Request-DesktopAliasChange([string]$Path, [scriptblock]$Confirm) {
    $action = Update-DesktopAlias $Path Inspect
    $question = if ($action -eq 'Enable') {
        'Add one marked entry to the Windows hosts file so mymio.local always opens this PC, even with sharing off? This overrides other devices using the name. Use this menu again to remove it.'
    } else { 'Remove only the entry added by MyMio Core from the Windows hosts file? This restores normal name lookup.' }
    $question += "`r`n`r`n127.0.0.1 mymio.local`r`n`r`nOnly this PC is affected. Windows will ask for administrator approval."
    if (& $Confirm $question) { return $action }
}

if ($FunctionsOnly) { return }
Add-Type -AssemblyName System.Windows.Forms
$title = 'MyMio Core - mymio.local on this PC'
$hostsFile = Join-Path ([Environment]::SystemDirectory) 'drivers\etc\hosts'
try {
    if ($Change) {
        $user = [Security.Principal.WindowsPrincipal]::new([Security.Principal.WindowsIdentity]::GetCurrent())
        if (!$user.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) { throw 'Administrator approval is required.' }
        Update-DesktopAlias $hostsFile $Change
        $message = if ($Change -eq 'Enable') { 'Desktop shortcut enabled.' } else { 'Desktop shortcut removed.' }
        [void][Windows.Forms.MessageBox]::Show("$message Reopen the site in your browser.", $title)
        return
    }
    $action = Request-DesktopAliasChange $hostsFile {
        param($question)
        [Windows.Forms.MessageBox]::Show($question, $title, 'YesNo', 'Question', 'Button2') -eq 'Yes'
    }
    if (!$action) { return }
    $shell = Join-Path ([Environment]::SystemDirectory) 'WindowsPowerShell\v1.0\powershell.exe'
    Start-Process -FilePath $shell -Verb RunAs -WindowStyle Hidden -ArgumentList @(
        '-NoProfile', '-ExecutionPolicy', 'RemoteSigned', '-File', ('"{0}"' -f $PSCommandPath), '-Change', $action)
} catch {
    [void][Windows.Forms.MessageBox]::Show($_.Exception.Message, $title, 'OK', 'Warning')
}
