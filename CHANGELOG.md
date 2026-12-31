# Changelog

All notable changes to **Aster TeleDrive** are documented in this file.

## [1.0.0] - 2026-12-31
### Added
- Zero-knowledge **AES-256-GCM** encryption engine with `scrypt` KDF, per-file random keys, and per-chunk AAD integrity binding.
- Lightweight pure Node.js architecture (**~78 MB RAM RSS**, zero Electron bloat, only 2 npm packages).
- Parallel chunking engine (configurable `4 MB`–`64 MB`, default `16 MB`) with automatic retry and Telegram `FloodWaitError` backoff.
- Local write-back cache for instant File Explorer responsiveness and optional deflate auto-compression before encryption.
- Built-in `node:sqlite` metadata index with instant cross-folder search.
- RFC 4918 WebDAV server (`127.0.0.1:49200`) with `206 Range` video streaming and Windows `T:` mount helpers (`mount-drive.bat` auto-detects `WinFsp + rclone`).
- Dark browser dashboard (`127.0.0.1:49201`) with drag-and-drop streaming uploads, live SSE progress telemetry, media preview, and QR Code + 2FA Telegram login.
- Cross-PC portable **Encrypted Manifest v2** backup/restore (bundles KDF salt so any fresh machine restores with only the master password).
- Offline simulated Telegram channel mode + automated test suite (`node --test`).
