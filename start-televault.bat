@echo off
title TeleVault - Zero-Knowledge Telegram Virtual Drive
cd /d "%~dp0"
echo Starting TeleVault (No Electron, ultra-low RAM)...
start "" "http://127.0.0.1:49201"
node src\index.js
pause
