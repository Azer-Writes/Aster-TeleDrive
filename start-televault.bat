@echo off
setlocal
title Aster TeleDrive - Zero-Knowledge Telegram Virtual Drive
cd /d "%~dp0"

echo =========================================================
echo   Aster TeleDrive - Easy One-Click Launcher
echo =========================================================

where node >nul 2>nul
if %ERRORLEVEL% NEQ 0 (
  echo [ERROR] Node.js is not installed!
  echo Please install Node.js LTS (v22+) from https://nodejs.org
  echo After installing, double-click start-televault.bat again.
  pause
  exit /b 1
)

if not exist "node_modules" (
  echo [1/2] First-time setup: Installing 2 tiny dependencies...
  call npm.cmd install --no-audit --no-fund
  if %ERRORLEVEL% NEQ 0 (
    echo [ERROR] npm install failed. Check your internet connection and retry.
    pause
    exit /b 1
  )
)

echo [2/2] Starting Aster TeleDrive (~78 MB RAM, no Electron)...
echo Dashboard : http://127.0.0.1:49201
echo WebDAV    : http://127.0.0.1:49200
start "" "http://127.0.0.1:49201"
node src\index.js
pause
