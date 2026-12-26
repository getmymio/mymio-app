@echo off
setlocal DisableDelayedExpansion
set "YAP_ROOT=%~dp0"
set "YAP_PS=%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe"
for %%F in ("Start Mymio.ps1" "bootstrap\windows.ps1" "bootstrap\launcher-processes.ps1" "bootstrap\setup_gui.py" "bootstrap\tray.py" "bootstrap\desktop_core.py" "bootstrap\desktop_home.py" "bootstrap\release_ui.py" "core\pyproject.toml") do if not exist "%YAP_ROOT%%%~F" goto incomplete
rem Keep Windows policy intact. Explain a blocked ZIP before opening the hidden launcher.
"%YAP_PS%" -NoProfile -NonInteractive -ExecutionPolicy RemoteSigned -Command "foreach ($file in 'Start Mymio.ps1','bootstrap\windows.ps1','bootstrap\launcher-processes.ps1') { $zone = Get-Content -LiteralPath (Join-Path $env:YAP_ROOT $file) -Stream Zone.Identifier -ErrorAction SilentlyContinue; if ($zone -match '^ZoneId=[34]$') { exit 21 } }; try { [void][IO.Directory]::CreateDirectory((Join-Path $env:YAP_ROOT '.runtime\logs')) } catch { exit 22 }; exit 0"
if "%errorlevel%"=="21" goto blocked
if "%errorlevel%"=="22" goto readonly
if errorlevel 1 goto error
set "YAP_SETUP="
if /i "%~1"=="-Setup" set "YAP_SETUP=-Setup"
start "" "%YAP_PS%" -NoProfile -STA -WindowStyle Hidden -ExecutionPolicy RemoteSigned -File "%YAP_ROOT%Start Mymio.ps1" %YAP_SETUP%
if errorlevel 1 goto error
exit /b 0

:incomplete
echo Some Yap! files are missing. Right-click the ZIP, choose Extract All, then open setup.bat in the extracted folder.
goto fail
:blocked
echo Windows marked these scripts as downloaded. Check that you trust the original ZIP before continuing.
echo For the official ZIP, choose Properties, select Unblock if shown, then Extract All into a new folder and open setup.bat.
goto fail
:readonly
echo Yap! needs a writable folder. Extract the ZIP to a folder in Documents and open setup.bat there.
goto fail
:error
echo Windows PowerShell could not start Yap!. Check that PowerShell is available and your computer allows local scripts.
:fail
pause
exit /b 1
