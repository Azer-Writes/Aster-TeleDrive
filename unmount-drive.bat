@echo off
setlocal
set LETTER=%~1
if "%LETTER%"=="" set LETTER=T:
echo Unmounting %LETTER% ...
net use %LETTER% /delete /y >nul 2>nul
powershell -NoProfile -Command "Get-Process rclone -ErrorAction SilentlyContinue | Stop-Process -Force" >nul 2>nul
echo Done.
