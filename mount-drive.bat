@echo off
setlocal
set LETTER=%~1
if "%LETTER%"=="" set LETTER=T:
set PORT=%~2
if "%PORT%"=="" set PORT=49200
set DAV_URL=http://127.0.0.1:%PORT%

echo Mounting Astor TeleDrive (%DAV_URL%) as %LETTER% ...

set RCLONE_BIN=
where rclone >nul 2>nul && set RCLONE_BIN=rclone
if not defined RCLONE_BIN if exist "%LOCALAPPDATA%\Microsoft\WinGet\Links\rclone.exe" set RCLONE_BIN=%LOCALAPPDATA%\Microsoft\WinGet\Links\rclone.exe
if not defined RCLONE_BIN (
  for /r "%LOCALAPPDATA%\Microsoft\WinGet\Packages" %%F in (rclone.exe) do set RCLONE_BIN=%%F
)

set HAS_WINFSP=
if exist "C:\Program Files (x86)\WinFsp" set HAS_WINFSP=1
if exist "C:\Program Files\WinFsp" set HAS_WINFSP=1

if defined RCLONE_BIN if defined HAS_WINFSP (
  echo Found rclone + WinFsp! Cleaning old WebDAV mapping...
  net use %LETTER% /delete /y >nul 2>nul
  taskkill /FI "WINDOWTITLE eq Astor TeleDrive Mount (%LETTER%)*" /F >nul 2>nul
  echo Mounting true local VFS drive (no 50MB limit, full ZIP extract and game play support^)...
  start "Astor TeleDrive Mount (%LETTER%)" "%RCLONE_BIN%" mount :webdav: %LETTER% ^
    --webdav-url %DAV_URL% ^
    --vfs-cache-mode full ^
    --vfs-write-back 2s ^
    --vfs-cache-max-size 4G ^
    --volname "Astor TeleDrive"
  echo Mounted %LETTER% via rclone + WinFsp!
  exit /b 0
)

echo [INFO] rclone/WinFsp not found. Using built-in Windows WebDAV (zero extra drivers)...
net use %LETTER% /delete /y >nul 2>nul
net use %LETTER% %DAV_URL% /persistent:no
if %ERRORLEVEL%==0 (
  echo Mounted %LETTER% via Windows WebDAV!
  echo Note: Built-in WebClient blocks direct ZIP extraction and caps downloads at 50 MB.
  echo Install WinFsp + rclone for full local-disk support:
  echo   winget install WinFsp.WinFsp
  echo   winget install Rclone.Rclone
  exit /b 0
) else (
  echo [FAILED] Could not mount %LETTER%. Make sure Astor TeleDrive is running and UNLOCKED.
  exit /b 1
)
