# Contributing to TeleVault

Contributions are welcome! Whether it's improving chunk streaming performance, migrating from archived GramJS to `teleproto`, tightening security, or refining the Web UI:

## Local Development
```bash
npm install
npm test      # Runs crypto, chunking, manifest restore, and WebDAV tests
npm run dev   # Starts local server with live reload
```

## Guidelines
- Keep dependencies minimal — prefer Node.js built-ins (`node:sqlite`, `node:crypto`, `node:http`, `node:zlib`).
- Never commit `data/`, `*.db`, `.env`, API credentials, or session files.
- Include automated tests in `test/core.test.js` for new storage, encryption, or WebDAV behavior.
- Maintain strict localhost binding (`127.0.0.1`) by default.
