@echo off
setlocal DisableDelayedExpansion
if exist "%~dp0Open Yap!.cmd" goto launch
echo Setup needs the whole Yap! folder. Right-click the ZIP, choose Extract All, then open setup.bat in the extracted folder.
pause
exit /b 1

:launch
"%~dp0Open Yap!.cmd" -Setup
