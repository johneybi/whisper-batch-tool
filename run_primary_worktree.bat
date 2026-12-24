@echo off
setlocal EnableExtensions
title Whisper Studio - primary worktree
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0services\native-capture\run-worktree.ps1" -Primary %*
set "EXIT_CODE=%ERRORLEVEL%"
if not "%EXIT_CODE%"=="0" (
    echo.
    echo [ERROR] The primary worktree could not start. See the message above.
    pause
)
exit /b %EXIT_CODE%
