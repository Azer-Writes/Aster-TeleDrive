# Security Policy

## Cryptographic Design
- **Key Derivation:** Master password is never stored on disk. A 256-bit master key is derived in RAM using `crypto.scryptSync` (`N=16384, r=8, p=1`) with a random 32-byte salt.
- **Per-File Keys:** Every uploaded file generates a unique random 256-bit `fileKey`, wrapped with the master key via `AES-256-GCM` and bound to `fileId` via AAD.
- **Per-Chunk Encryption:** Every chunk uses a fresh 12-byte random IV and `AES-256-GCM` with AAD binding `fileId:chunkIndex:origSize:compressed`, preventing silent tampering, truncation, or chunk reordering.
- **Opaque Remote Storage:** Telegram only receives random `.bin` blobs inside your private channel (`TeleVault-Storage`).
- **Encrypted Session Storage:** Telegram `api_id`, `api_hash`, and `sessionString` are encrypted with `AES-256-GCM` in local SQLite (`data/televault.db`).
- **Localhost Only:** Both the Dashboard (`127.0.0.1:49201`) and WebDAV (`127.0.0.1:49200`) servers bind strictly to loopback.

## Important User Warnings
1. **Master Password Loss:** Because encryption is zero-knowledge, losing your master password makes all encrypted files and manifests permanently unrecoverable.
2. **Never Share `api_hash` or Official Keys:** Always generate your own API credentials at [my.telegram.org](https://my.telegram.org). Never hardcode them in source files or commit `data/` to Git.
3. **Unofficial Client Risk:** Automated/bulk uploading to Telegram may trigger rate limits (`FloodWaitError`) or Terms of Service enforcement. Always test with a secondary account and maintain separate backups for irreplaceable data.
4. **Software Status:** TeleVault is an independent open-source project and has not undergone a formal third-party cryptographic audit.

## Reporting a Vulnerability
Please **do not** open a public issue with exploit details or sensitive data. Open a private security advisory on GitHub (Security → Report a vulnerability) or contact the maintainer privately.
