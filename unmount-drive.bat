@echo off
setlocal
set LETTER=%~1
if "%LETTER%"=="" set LETTER=T:
echo Unmounting %LETTER% ...
net use %LETTER% /delete /y >nul 2>nul
taskkill /FI "WINDOWTITLE eq TeleVault Mount (%LETTER%)*" /F >nul 2>nul
echo Done.
