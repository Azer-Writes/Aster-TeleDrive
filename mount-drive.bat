@echo off
setlocal
set LETTER=%~1
if "%LETTER%"=="" set LETTER=T:
set PORT=%~2
if "%PORT%"=="" set PORT=49200
set DAV_URL=http://127.0.0.1:%PORT%

echo Mounting TeleVault (%DAV_URL%) as %LETTER% ...

where rclone >nul 2>nul
if %ERRORLEVEL%==0 (
  if exist "C:\Program Files (x86)\WinFsp" set HAS_WINFSP=1
  if exist "C:\Program Files\WinFsp" set HAS_WINFSP=1
)

if defined HAS_WINFSP (
  echo Found rclone + WinFsp! Mounting high-speed VFS drive (no 50MB limit^)...
  start "TeleVault Mount (%LETTER%)" rclone mount :webdav: %LETTER% ^
    --webdav-url %DAV_URL% ^
    --vfs-cache-mode full ^
    --vfs-write-back 2s ^
    --vfs-cache-max-size 2G ^
    --volname "TeleVault (Encrypted)"
  echo Mounted %LETTER% via rclone + WinFsp!
  exit /b 0
)

echo [INFO] rclone/WinFsp not found. Using built-in Windows WebDAV (zero extra drivers)...
net use %LETTER% /delete /y >nul 2>nul
net use %LETTER% %DAV_URL% /persistent:no
if %ERRORLEVEL%==0 (
  echo Mounted %LETTER% via Windows WebDAV!
  echo Note: Built-in WebClient caps single downloads at 50 MB by default.
  echo For 5 GB+ files directly in File Explorer, install WinFsp + rclone.
  exit /b 0
) else (
  echo [FAILED] Could not mount %LETTER%. Make sure:
  echo   1. TeleVault is running and UNLOCKED in browser
  echo   2. Windows "WebClient" service is started (services.msc)
  echo   OR install WinFsp + rclone for the best pen-drive experience.
  exit /b 1
)
