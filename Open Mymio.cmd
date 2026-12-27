@echo off
setlocal DisableDelayedExpansion
set "PS=%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe"
set "MYMIO_DIR=%~dp0launcher"
if not exist "%~dp0launcher\core.ps1" goto incomplete
"%PS%" -NoProfile -NonInteractive -Command "foreach ($name in 'core.ps1','packages.ps1') { $path = Join-Path $env:MYMIO_DIR $name; if (!(Test-Path -LiteralPath $path) -or ((Get-Content -LiteralPath $path -Stream Zone.Identifier -ErrorAction SilentlyContinue) -match '^ZoneId=[34]$')) { exit 1 } }; exit 0"
if errorlevel 1 goto incomplete
start "" "%PS%" -NoProfile -STA -ExecutionPolicy RemoteSigned -WindowStyle Hidden -File "%~dp0launcher\core.ps1"
exit /b 0
:incomplete
echo Extract the whole Mymio ZIP first. If Windows blocked an official ZIP you trust,
echo choose Properties, select Unblock if shown, then extract it again.
pause
exit /b 1
