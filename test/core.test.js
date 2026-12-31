import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { Readable } from 'node:stream';
import {
  deriveMasterKey,
  createKeyVerifier,
  verifyMasterKey,
  generateFileKey,
  wrapFileKey,
  unwrapFileKey,
  encryptBytes,
  decryptBytes,
  chunkAad,
  randomBytes
} from '../src/crypto.js';
import { VaultDB } from '../src/db.js';
import { TeleVaultEngine } from '../src/engine.js';
import { createWebDavServer } from '../src/webdav.js';

function createTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'televault-test-'));
}

test('AES-256-GCM crypto roundtrip, tamper detection, and AAD binding', () => {
  const salt = randomBytes(32);
  const masterKey = deriveMasterKey('SuperSecret#2026', salt);
  const verifier = createKeyVerifier(masterKey);
  assert.equal(verifyMasterKey(masterKey, verifier), true);

  const wrongKey = deriveMasterKey('WrongPassword!', salt);
  assert.equal(verifyMasterKey(wrongKey, verifier), false);

  const fileKey = generateFileKey();
  const wrapped = wrapFileKey(fileKey, masterKey, 'file-123');
  assert.deepEqual(unwrapFileKey(wrapped, masterKey, 'file-123'), fileKey);
  assert.throws(() => unwrapFileKey(wrapped, masterKey, 'file-999'));

  const payload = Buffer.from('Top secret financial PDF bytes!');
  const aad = chunkAad('file-123', 0, payload.length, false);
  const enc = encryptBytes(payload, fileKey, aad);
  assert.equal(enc.includes(payload), false);
  assert.deepEqual(decryptBytes(enc, fileKey, aad), payload);

  // Tamper single byte -> must throw
  const tampered = Buffer.from(enc);
  tampered[tampered.length - 1] ^= 0xff;
  assert.throws(() => decryptBytes(tampered, fileKey, aad));

  // Wrong chunk index AAD -> must throw
  const wrongAad = chunkAad('file-123', 1, payload.length, false);
  assert.throws(() => decryptBytes(enc, fileKey, wrongAad));
});

test('Multi-chunk parallel encrypted upload, zero-knowledge disk check, Range read, compression, and manifest restore', async () => {
  const tmp = createTempDir();
  const dbPath = path.join(tmp, 'vault.db');
  const mockDir = path.join(tmp, 'mock');
  const db = new VaultDB(dbPath);
  const engine = new TeleVaultEngine(db, {
    chunkSizeBytes: 1024 * 1024, // 1 MB chunks for fast multi-chunk test
    uploadConcurrency: 3,
    autoCompress: true,
    pendingDir: path.join(tmp, 'pending'),
    chunkCacheDir: path.join(tmp, 'chunks'),
    mockStorageDir: mockDir
  });

  try {
    assert.equal(engine.isInitialized(), false);
    engine.setupVault('MyVaultPass123');
    assert.equal(engine.isUnlocked(), true);
    engine.lockVault();
    assert.equal(engine.isUnlocked(), false);
    await assert.rejects(() => engine.unlockVault('badpass'));
    await engine.unlockVault('MyVaultPass123');

    // 1. Upload 3.3 MB random binary file (4 encrypted chunks)
    const secretMarker = Buffer.from('HIDDEN_MARKER_NEVER_VISIBLE_ON_TELEGRAM_987654');
    const bigBuf = crypto.randomBytes(3 * 1024 * 1024 + 300_000);
    secretMarker.copy(bigBuf, 500_000);
    const { node: bigNode, job: bigJob } = await engine.ingestStream(
      '/Movies/sample-4k.bin',
      Readable.from([bigBuf]),
      { awaitUpload: true }
    );
    assert.equal(bigJob.status, 'done');
    assert.equal(bigNode.chunk_count, 4);
    assert.equal(bigNode.status, 'ready');

    // Zero-knowledge check: NO raw blob in mock Telegram dir may contain secretMarker!
    const storedFiles = fs.readdirSync(mockDir);
    assert.equal(storedFiles.length, 4);
    for (const f of storedFiles) {
      const raw = fs.readFileSync(path.join(mockDir, f));
      assert.equal(raw.includes(secretMarker), false, `Plaintext leaked in blob ${f}`);
    }

    // Cross-chunk HTTP Range read verification (spans chunk 0 -> chunk 1 -> chunk 2)
    const start = 900_000;
    const end = 2_200_000;
    const slice = await engine.readRange(bigNode, start, end);
    assert.deepEqual(slice, bigBuf.subarray(start, end + 1));

    // 2. Upload compressible text file and confirm size shrinks
    const repeatedText = 'TeleVault ultra fast encrypted log line 1234567890\n'.repeat(4000);
    const textBuf = Buffer.from(repeatedText, 'utf8');
    const { job: txtJob } = await engine.ingestStream(
      '/Logs/app.log',
      Readable.from([textBuf]),
      { awaitUpload: true }
    );
    assert.equal(txtJob.status, 'done');
    assert.ok(txtJob.storedEncryptedBytes < textBuf.length * 0.2, 'Expected significant compression savings');

    // 3. Instant SQLite search + folder rename
    assert.equal(engine.search('sample-4k').length, 1);
    engine.move('/Movies', '/Archive');
    assert.ok(engine.getNodeByPath('/Archive/sample-4k.bin'));
    assert.equal(engine.getNodeByPath('/Movies/sample-4k.bin'), null);

    // 4. Encrypted Manifest backup -> fresh DB -> restore -> full read match
    const backup = await engine.exportEncryptedManifest();
    assert.equal(backup.ok, true);

    const db2 = new VaultDB(path.join(tmp, 'restored.db'));
    const engine2 = new TeleVaultEngine(db2, {
      chunkSizeBytes: 1024 * 1024,
      pendingDir: path.join(tmp, 'pending2'),
      chunkCacheDir: path.join(tmp, 'chunks2'),
      mockStorageDir: mockDir
    });
    // Cross-PC restore: brand-new empty DB, restores salt/verifier/nodes/chunks using ONLY the master password!
    const restored = await engine2.importEncryptedManifest(backup.remoteId, 'MyVaultPass123');
    assert.equal(engine2.isUnlocked(), true);
    assert.ok(restored.restoredNodes >= 4);
    const restoredNode = engine2.getNodeByPath('/Archive/sample-4k.bin');
    assert.ok(restoredNode);
    const fullCheck = await engine2.readRange(restoredNode, 0, restoredNode.size - 1);
    assert.deepEqual(fullCheck, bigBuf);

    db2.close();
  } finally {
    db.close();
    try { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch {}
  }
});

test('WebDAV server CRUD, 1 PB quota PROPFIND, and 206 Range streaming', async () => {
  const tmp = createTempDir();
  const db = new VaultDB(path.join(tmp, 'dav.db'));
  const engine = new TeleVaultEngine(db, {
    chunkSizeBytes: 256 * 1024,
    pendingDir: path.join(tmp, 'pending'),
    chunkCacheDir: path.join(tmp, 'chunks'),
    mockStorageDir: path.join(tmp, 'mock')
  });
  const server = createWebDavServer(engine);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;

  try {
    // Locked vault returns 423
    const lockedRes = await fetch(`${base}/`, { method: 'PROPFIND' });
    assert.equal(lockedRes.status, 423);

    engine.setupVault('WebDavPass99');

    // OPTIONS advertises DAV 1, 2
    const optRes = await fetch(`${base}/`, { method: 'OPTIONS' });
    assert.equal(optRes.status, 200);
    assert.match(optRes.headers.get('dav') || '', /1,\s*2/);

    // MKCOL folder
    const mkRes = await fetch(`${base}/Docs`, { method: 'MKCOL' });
    assert.equal(mkRes.status, 201);

    // PUT file
    const content = 'Hello Pen Drive World! 0123456789'.repeat(20);
    const putRes = await fetch(`${base}/Docs/hello.txt`, {
      method: 'PUT',
      headers: { 'Content-Type': 'text/plain' },
      body: content
    });
    assert.equal(putRes.status, 201);

    // PROPFIND root includes cosmetic 1 PB quota & Docs folder
    const pfRes = await fetch(`${base}/`, { method: 'PROPFIND', headers: { Depth: '1' } });
    assert.equal(pfRes.status, 207);
    const pfXml = await pfRes.text();
    assert.match(pfXml, /quota-available-bytes/);
    assert.match(pfXml, /Docs/);

    // GET Range 206
    const rangeRes = await fetch(`${base}/Docs/hello.txt`, { headers: { Range: 'bytes=6-14' } });
    assert.equal(rangeRes.status, 206);
    assert.equal(await rangeRes.text(), 'Pen Drive');

    // MOVE rename
    const mvRes = await fetch(`${base}/Docs/hello.txt`, {
      method: 'MOVE',
      headers: { Destination: `${base}/Docs/renamed.txt` }
    });
    assert.equal(mvRes.status, 201);

    // GET renamed full
    const getRes = await fetch(`${base}/Docs/renamed.txt`);
    assert.equal(getRes.status, 200);
    assert.equal(await getRes.text(), content);

    // DELETE
    const delRes = await fetch(`${base}/Docs/renamed.txt`, { method: 'DELETE' });
    assert.equal(delRes.status, 204);
  } finally {
    server.close();
    db.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
