<div align="center">

<img src="./assets/hero-banner.jpg" alt="Aster TeleDrive — Zero-Knowledge Encrypted Telegram Virtual Drive" width="100%" />

<br />

# Aster TeleDrive

**Ultra-lightweight, zero-knowledge encrypted virtual cloud drive backed by Telegram.**  
Built on pure Node.js built-ins (`node:sqlite`, `node:crypto`, `node:http`, `node:zlib`) — **no Electron bloat (~78 MB RAM)**.

[![CI](https://github.com/John-Doe-writes/Aster-TeleDrive/actions/workflows/ci.yml/badge.svg)](https://github.com/John-Doe-writes/Aster-TeleDrive/actions/workflows/ci.yml)
![Node.js](https://img.shields.io/badge/Node.js-%3E%3D22.5-339933?logo=node.js&logoColor=white)
![Encryption](https://img.shields.io/badge/Encryption-AES--256--GCM-4f8cff)
![RAM](https://img.shields.io/badge/Idle%20RAM-~78%20MB-f5b942)
![License](https://img.shields.io/badge/License-MIT-1ec997)

[Easy Setup Guide](./SETUP_GUIDE.md) • [Quick Start](#quick-start) • [Security Model](./SECURITY.md) • [Terms & Disclaimer](./TERMS.md) • [Contributing](./CONTRIBUTING.md) • [Changelog](./CHANGELOG.md)

</div>

---

## Why Aster TeleDrive?

| Feature | Typical Electron Wrappers | **Aster TeleDrive** |
| :--- | :---: | :---: |
| Memory footprint | 400–600 MB | **~78 MB RSS** (~23 MB heap) |
| Encryption by default | Often optional / OFF | **Mandatory AES-256-GCM + AAD** |
| Large files (5 GB, 10 GB+) | Single big uploads / fragile | **Parallel 16 MB encrypted chunks** |
| Video streaming / seek | Full download often needed | **HTTP `206 Range` per-chunk streaming** |
| Metadata index | Remote / slow / Postgres | **Built-in `node:sqlite` (instant search)** |
| Cross-PC recovery | Manual / complex | **Encrypted Manifest v2 (salt bundled)** |
| Telemetry / relay servers | Sometimes present | **Zero — 100% local loopback only** |
| Dependencies | Heavy frameworks | **Only 2 packages (`telegram`, `qrcode`)** |

---

## Architecture

```mermaid
flowchart LR
    A["Windows File Explorer (T: Drive)"] -->|WebDAV / rclone+WinFsp| B["Aster TeleDrive Engine (127.0.0.1:49200)"]
    U["Web Dashboard (127.0.0.1:49201)"] -->|REST + SSE| B
    B --> C["Local Write-Back Cache"]
    B --> D["SQLite Metadata Index"]
    C --> E["Auto-Compress + AES-256-GCM Chunker"]
    E -->|Parallel Workers + FloodWait Retry| F["Private Telegram Channel (Opaque .bin Blobs)"]
```

---

## Key Features

- **Zero-Knowledge Encryption (`AES-256-GCM`):** Random per-file keys wrapped with your `scrypt`-derived master key, fresh random 12-byte IV per chunk, and AAD integrity binding (`fileId:chunkIndex:origSize:compressed`). Telegram only sees opaque `.bin` blobs.
- **Pen-Drive Instant Feel:** Uploads stream into a local write-back cache (never buffering multi-GB files in RAM), while background parallel workers compress, encrypt, and upload chunks.
- **Smart Auto-Compression:** Text, logs, JSON, CSV, and code automatically compress before encryption; videos and archives auto-skip.
- **Live Telemetry & Media Preview:** Real-time SSE transfer queue with upload speed, chunk progress, compression savings, `FloodWaitError` countdown, and HTTP Range inline video/image/audio preview.
- **QR Code + 2FA Login:** Connect directly using your own `my.telegram.org` API keys — credentials and session strings are encrypted in local SQLite (`data/televault.db`, gitignored).
- **Portable Encrypted Manifest v2:** Back up your entire folder tree and wrapped keys to your Telegram channel and restore on a fresh PC with only your master password.
- **Offline Test Mode:** Test 100% of encryption, chunking, Range streaming, and WebDAV mount locally without Telegram credentials.

---

## Quick Start

```bash
git clone https://github.com/John-Doe-writes/Aster-TeleDrive.git
cd Aster-TeleDrive
npm install
npm start
```

Or on Windows, double-click **`start-televault.bat`**.

1. Open **`http://127.0.0.1:49201`** *(Dashboard UI — note port `49201`, NOT `49200`)*.
2. Create your **Master Password** *(keep it safe — zero-knowledge encryption means lost passwords cannot be recovered)*.
3. Use **Offline Test Mode** right away, or connect Telegram:
   - Create your own `api_id` and `api_hash` at [my.telegram.org](https://my.telegram.org) → **API development tools**.
   - Open **Telegram Login** tab → paste your keys → **Generate QR Login Code** → scan via phone (*Settings → Devices → Link Desktop Device*).

---

## Mount as Windows Drive (`T:`)

- **WebDAV Endpoint:** `http://127.0.0.1:49200`
- Click **Mount T:** in the dashboard or run `mount-drive.bat`.
- **Recommended for 5 GB+ files in File Explorer:** Windows' built-in WebClient displays your local `C:` disk size (`DavWWWRoot`) and caps single downloads at 50 MB. Install **WinFsp** and **rclone**, then remount — `mount-drive.bat` auto-detects them for full high-speed VFS caching:
  ```powershell
  winget install WinFsp.WinFsp
  winget install Rclone.Rclone
  ```

---

## Testing & Verification

```bash
npm test
```

Automated suite verifies:
- `scrypt` key derivation, verifier pass/fail, AES-256-GCM tamper detection, and AAD chunk-swap rejection.
- Multi-chunk parallel encrypted upload, zero-knowledge disk check (no plaintext bytes in stored blobs), cross-chunk Range reads, auto-compression, instant SQLite search, and cross-PC Manifest v2 restore.
- RFC 4918 WebDAV CRUD (`OPTIONS`, `MKCOL`, `PROPFIND`, `PUT`, `MOVE`, `GET 206 Range`, `DELETE`, `423 Locked`).

---

## Security, Privacy & Terms

- **Localhost Only:** Dashboard (`127.0.0.1:49201`) and WebDAV (`127.0.0.1:49200`) bind strictly to loopback.
- **Zero Secrets Committed:** `.gitignore` strictly excludes `data/`, `*.db`, `.env`, `*.enc`, `*.session`, and credentials.
- **Unofficial Client Notice:** Not affiliated with Telegram FZ-LLC. Never use official Telegram app API keys, test with a secondary account, and keep separate backups for irreplaceable files.
- **Dependency Note:** Uses `telegram` (GramJS), which is archived upstream; future migration to its maintained fork [`teleproto`](https://npmjs.com/package/teleproto) is planned.

Read the full [Security Policy](./SECURITY.md) • [Terms of Use & Disclaimer](./TERMS.md) • [Code of Conduct](./CODE_OF_CONDUCT.md) • [MIT License](./LICENSE).
