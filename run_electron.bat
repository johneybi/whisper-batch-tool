@echo off
setlocal EnableExtensions
title Whisper Studio
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\run_desktop_dev_windows.ps1" %*
set "EXIT_CODE=%ERRORLEVEL%"
if not "%EXIT_CODE%"=="0" (
    echo.
    echo [ERROR] Whisper Studio could not start. See the message above.
    pause
)
exit /b %EXIT_CODE%
