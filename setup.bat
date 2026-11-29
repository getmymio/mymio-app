@echo off
setlocal
rem A brief console may be shown by Windows when a .bat file is double-clicked.
rem The desktop Mymio shortcut opens the readable PowerShell launcher.
start "" powershell.exe -NoProfile -STA -WindowStyle Hidden -ExecutionPolicy RemoteSigned -File "%~dp0Start Mymio.ps1" -Setup
exit /b
