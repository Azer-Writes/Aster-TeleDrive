import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import {
  DEFAULT_CONFIG,
  PENDING_DIR,
  CHUNK_CACHE_DIR,
  MOCK_STORAGE_DIR,
  isCompressible,
  ensureDataDirs
} from './config.js';
import {
  deriveMasterKey,
  createKeyVerifier,
  verifyMasterKey,
  generateFileKey,
  wrapFileKey,
  unwrapFileKey,
  encryptBytes,
  decryptBytes,
  encryptString,
  decryptString,
  chunkAad,
  sha256Hex,
  opaqueBlobName,
  randomBytes
} from './crypto.js';
import { VaultDB } from './db.js';
import { LocalMockDriver } from './storage/local-driver.js';
import { TelegramDriver, extractFloodWaitSeconds } from './storage/telegram-driver.js';

const MIME_MAP = {
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.mp4': 'video/mp4',
  '.mkv': 'video/x-matroska',
  '.webm': 'video/webm',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.pdf': 'application/pdf',
  '.zip': 'application/zip',
  '.7z': 'application/x-7z-compressed',
  '.rar': 'application/vnd.rar',
  '.csv': 'text/csv; charset=utf-8'
};

export function guessMime(fileName) {
  return MIME_MAP[path.extname(fileName || '').toLowerCase()] || 'application/octet-stream';
}

export class TeleVaultEngine extends EventEmitter {
  constructor(db, options = {}) {
    super();
    this.db = db;
    this.config = { ...DEFAULT_CONFIG, ...options };
    this.pendingDir = options.pendingDir || PENDING_DIR;
    this.chunkCacheDir = options.chunkCacheDir || CHUNK_CACHE_DIR;
    this.mockStorageDir = options.mockStorageDir || MOCK_STORAGE_DIR;

    this.masterKey = null;
    this.driver = new LocalMockDriver(this.mockStorageDir);
    this.jobs = new Map(); // jobId -> transfer status object
    this._uploadQueue = [];
    this._activeJobs = 0;
    this._chunkCacheIndex = new Map(); // cacheKey -> { path, size, lastUsed }
    this._chunkCacheBytes = 0;
    this._loadStoredSettings();
    ensureDataDirs();
  }

  _loadStoredSettings() {
    const chunkSize = Number(this.db.getSetting('chunkSizeBytes', this.config.chunkSizeBytes));
    const concurrency = Number(this.db.getSetting('uploadConcurrency', this.config.uploadConcurrency));
    const autoCompress = this.db.getSetting('autoCompress', String(this.config.autoCompress));
    const backend = this.db.getSetting('backend', this.config.backend);
    const channelTitle = this.db.getSetting('channelTitle', this.config.channelTitle);
    const mountLetter = this.db.getSetting('mountLetter', this.config.mountLetter);
    if (Number.isFinite(chunkSize) && chunkSize >= 1024 * 64) this.config.chunkSizeBytes = chunkSize;
    if (Number.isFinite(concurrency) && concurrency >= 1 && concurrency <= 12) this.config.uploadConcurrency = concurrency;
    this.config.autoCompress = autoCompress === 'true';
    this.config.backend = backend === 'telegram' ? 'telegram' : 'mock';
    this.config.channelTitle = channelTitle || DEFAULT_CONFIG.channelTitle;
    this.config.mountLetter = mountLetter || DEFAULT_CONFIG.mountLetter;
  }

  // --- Auth / Vault Lock ---
  isInitialized() {
    return Boolean(this.db.getSetting('kdf_salt') && this.db.getSetting('key_verifier'));
  }

  isUnlocked() {
    return Buffer.isBuffer(this.masterKey);
  }

  setupVault(password) {
    if (this.isInitialized()) {
      throw new Error('Vault is already initialized');
    }
    if (!password || String(password).length < 6) {
      throw new Error('Master password must be at least 6 characters');
    }
    const salt = randomBytes(32);
    const key = deriveMasterKey(password, salt);
    const verifier = createKeyVerifier(key);
    this.db.setSetting('kdf_salt', salt.toString('base64'));
    this.db.setSetting('key_verifier', verifier);
    this.masterKey = key;
    this.emit('state');
    return { ok: true, unlocked: true };
  }

  async unlockVault(password) {
    const saltB64 = this.db.getSetting('kdf_salt');
    const verifier = this.db.getSetting('key_verifier');
    if (!saltB64 || !verifier) {
      throw new Error('Vault is not initialized yet');
    }
    const key = deriveMasterKey(password, Buffer.from(saltB64, 'base64'));
    if (!verifyMasterKey(key, verifier)) {
      throw new Error('Incorrect master password');
    }
    this.masterKey = key;

    // Auto-reconnect Telegram backend if configured
    if (this.config.backend === 'telegram') {
      await this._initTelegramFromSaved().catch(() => {});
    }
    this.emit('state');
    return { ok: true, unlocked: true };
  }

  lockVault() {
    if (this.masterKey) this.masterKey.fill(0);
    this.masterKey = null;
    this.emit('state');
    return { ok: true, unlocked: false };
  }

  _requireUnlocked() {
    if (!this.isUnlocked()) {
      const err = new Error('Vault is locked');
      err.statusCode = 423;
      throw err;
    }
  }

  // --- Settings & Backend Switching ---
  getPublicSettings() {
    return {
      backend: this.config.backend,
      chunkSizeBytes: this.config.chunkSizeBytes,
      uploadConcurrency: this.config.uploadConcurrency,
      autoCompress: this.config.autoCompress,
      channelTitle: this.config.channelTitle,
      mountLetter: this.config.mountLetter,
      maxChunkCacheBytes: this.config.maxChunkCacheBytes,
      hasTelegramCreds: Boolean(this.db.getSetting('tg_creds_enc')),
      telegram: this.driver?.getStatus?.() || { backend: 'mock', connected: true }
    };
  }

  updateSettings(patch = {}) {
    this._requireUnlocked();
    if (patch.chunkSizeBytes !== undefined) {
      const n = Number(patch.chunkSizeBytes);
      if (Number.isFinite(n) && n >= 1 * 1024 * 1024 && n <= 64 * 1024 * 1024) {
        this.config.chunkSizeBytes = Math.floor(n);
        this.db.setSetting('chunkSizeBytes', this.config.chunkSizeBytes);
      }
    }
    if (patch.uploadConcurrency !== undefined) {
      const c = Number(patch.uploadConcurrency);
      if (Number.isFinite(c) && c >= 1 && c <= 8) {
        this.config.uploadConcurrency = Math.floor(c);
        this.db.setSetting('uploadConcurrency', this.config.uploadConcurrency);
      }
    }
    if (patch.autoCompress !== undefined) {
      this.config.autoCompress = Boolean(patch.autoCompress);
      this.db.setSetting('autoCompress', String(this.config.autoCompress));
    }
    if (patch.channelTitle) {
      this.config.channelTitle = String(patch.channelTitle).trim().slice(0, 64);
      this.db.setSetting('channelTitle', this.config.channelTitle);
    }
    if (patch.mountLetter && /^[A-Z]:$/i.test(String(patch.mountLetter).trim())) {
      this.config.mountLetter = String(patch.mountLetter).trim().toUpperCase();
      this.db.setSetting('mountLetter', this.config.mountLetter);
    }
    this.emit('state');
    return this.getPublicSettings();
  }

  async switchToMockBackend() {
    this._requireUnlocked();
    if (this.driver?.name === 'telegram') {
      await this.driver.disconnect();
    }
    this.driver = new LocalMockDriver(this.mockStorageDir);
    await this.driver.init();
    this.config.backend = 'mock';
    this.db.setSetting('backend', 'mock');
    this.emit('state');
    return this.getPublicSettings();
  }

  _saveTelegramCreds(obj) {
    this._requireUnlocked();
    const enc = encryptString(JSON.stringify(obj), this.masterKey, 'tg_creds');
    this.db.setSetting('tg_creds_enc', enc);
  }

  _loadTelegramCreds() {
    const enc = this.db.getSetting('tg_creds_enc');
    if (!enc) return null;
    try {
      return JSON.parse(decryptString(enc, this.masterKey, 'tg_creds'));
    } catch {
      return null;
    }
  }

  async _initTelegramFromSaved() {
    const saved = this._loadTelegramCreds();
    if (!saved?.apiId || !saved?.apiHash || !saved?.sessionString) return false;
    const tg = new TelegramDriver({
      apiId: saved.apiId,
      apiHash: saved.apiHash,
      sessionString: saved.sessionString,
      channelTitle: this.config.channelTitle,
      channelId: saved.channelId || null,
      onSessionUpdate: async ({ sessionString, channelId }) => {
        this._saveTelegramCreds({ ...saved, sessionString, channelId });
      }
    });
    const ok = await tg.connectExistingSession();
    if (ok) {
      this.driver = tg;
      this.config.backend = 'telegram';
      this.db.setSetting('backend', 'telegram');
      this.emit('state');
    }
    return ok;
  }

  async startTelegramQrLogin({ apiId, apiHash }) {
    this._requireUnlocked();
    const parsedId = Number(apiId);
    const cleanHash = String(apiHash || '').trim();
    if (!Number.isInteger(parsedId) || parsedId <= 0 || cleanHash.length < 16) {
      throw new Error('Enter valid api_id and api_hash from my.telegram.org');
    }

    if (this.driver?.name === 'telegram') {
      await this.driver.disconnect();
    }

    const baseCreds = { apiId: parsedId, apiHash: cleanHash, sessionString: '', channelId: null };
    this._saveTelegramCreds(baseCreds);

    const tg = new TelegramDriver({
      apiId: parsedId,
      apiHash: cleanHash,
      sessionString: '',
      channelTitle: this.config.channelTitle,
      onSessionUpdate: async ({ sessionString, channelId }) => {
        this._saveTelegramCreds({ ...baseCreds, sessionString, channelId });
        this.config.backend = 'telegram';
        this.db.setSetting('backend', 'telegram');
        this.emit('state');
      }
    });
    this.driver = tg;
    const qrState = await tg.startQrLogin();
    this.emit('state');
    return qrState;
  }

  submitTelegram2FA(password) {
    this._requireUnlocked();
    if (this.driver?.name !== 'telegram') {
      throw new Error('Telegram login is not active');
    }
    return this.driver.submit2FA(password);
  }

  getTelegramQrState() {
    if (this.driver?.name !== 'telegram') {
      return { status: 'idle', url: null, expires: 0, error: null };
    }
    return this.driver.qrState;
  }

  // --- File / Folder Operations ---
  getNodeByPath(rawPath) {
    this._requireUnlocked();
    return this.db.getNodeByPath(rawPath);
  }

  listFolder(rawPath = '/') {
    this._requireUnlocked();
    const folder = this.db.getNodeByPath(rawPath);
    if (!folder || folder.type !== 'folder') return [];
    return this.db.listChildren(folder.id);
  }

  search(query) {
    this._requireUnlocked();
    return this.db.search(query);
  }

  createFolder(rawPath) {
    this._requireUnlocked();
    const folder = this.db.ensureFolder(rawPath);
    this.emit('fs', { action: 'mkdir', path: folder.path });
    return folder;
  }

  move(oldPath, newPath) {
    this._requireUnlocked();
    const moved = this.db.renameOrMoveNode(oldPath, newPath);
    this.emit('fs', { action: 'move', from: oldPath, to: moved.path });
    return moved;
  }

  async delete(rawPath) {
    this._requireUnlocked();
    const node = this.db.getNodeByPath(rawPath);
    if (!node) return { ok: true, deleted: 0 };
    if (node.pending_path) {
      await fsp.unlink(node.pending_path).catch(() => {});
    }
    const remoteChunks = this.db.deleteNode(node.id);
    // Delete remote blobs best-effort in background
    for (const chunk of remoteChunks) {
      this._deleteChunkCache(chunk.file_id, chunk.chunk_index).catch(() => {});
      if (chunk.backend === this.driver.name) {
        this.driver.deleteChunk(chunk.remote_id).catch(() => {});
      }
    }
    this.emit('fs', { action: 'delete', path: node.path });
    return { ok: true, deletedChunks: remoteChunks.length };
  }

  // --- Fast Write-Back Cache Upload Pipeline ---
  /**
   * Accepts an incoming Readable stream (from HTTP/WebDAV PUT or multipart),
   * writes it to disk pending cache (never buffers multi-GB files in RAM!),
   * commits node immediately so Windows Explorer feels instant like a pen drive,
   * then enqueues parallel encrypted chunk uploads to Telegram in background.
   */
  async ingestStream(rawPath, readableStream, { mime = null, awaitUpload = false } = {}) {
    this._requireUnlocked();
    await fsp.mkdir(this.pendingDir, { recursive: true });

    const norm = VaultDB.normalizePath(rawPath);
    const parent = this.db.ensureFolder(VaultDB.parentPath(norm));
    const name = VaultDB.baseName(norm);
    const tempId = crypto.randomUUID();
    const pendingPath = path.join(this.pendingDir, `${tempId}.pending`);

    const writeStream = fs.createWriteStream(pendingPath);
    let writtenBytes = 0;

    await new Promise((resolve, reject) => {
      readableStream.on('data', (chunk) => {
        writtenBytes += chunk.length;
      });
      readableStream.on('error', reject);
      writeStream.on('error', reject);
      writeStream.on('finish', resolve);
      readableStream.pipe(writeStream);
    });

    // If replacing an existing file, clean old remote chunks
    const existing = this.db.getNodeByPath(norm);
    if (existing && existing.type === 'file') {
      const oldChunks = this.db.deleteChunks(existing.id);
      if (existing.pending_path) {
        await fsp.unlink(existing.pending_path).catch(() => {});
      }
      for (const c of oldChunks) {
        this._deleteChunkCache(existing.id, c.chunk_index).catch(() => {});
        if (c.backend === this.driver.name) {
          this.driver.deleteChunk(c.remote_id).catch(() => {});
        }
      }
    }

    const fileId = existing?.type === 'file' ? existing.id : tempId;
    const fileKey = generateFileKey();
    const fileKeyEnc = wrapFileKey(fileKey, this.masterKey, fileId);
    const chunkSize = this.config.chunkSizeBytes;
    const chunkCount = writtenBytes === 0 ? 0 : Math.ceil(writtenBytes / chunkSize);

    const node = existing?.type === 'file'
      ? this.db.updateFileStatus(existing.id, {
          status: writtenBytes === 0 ? 'ready' : 'syncing',
          size: writtenBytes,
          chunkCount,
          chunkSize,
          fileKeyEnc,
          pendingPath: writtenBytes === 0 ? null : pendingPath
        })
      : this._insertNewFileWithId({
          id: fileId,
          parentId: parent.id,
          name,
          fullPath: norm,
          size: writtenBytes,
          mime: mime || guessMime(name),
          fileKeyEnc,
          chunkSize,
          chunkCount,
          status: writtenBytes === 0 ? 'ready' : 'syncing',
          pendingPath: writtenBytes === 0 ? null : pendingPath
        });

    if (writtenBytes === 0) {
      await fsp.unlink(pendingPath).catch(() => {});
      this.emit('fs', { action: 'upload_done', path: norm, size: 0 });
      return { node, job: null };
    }

    const job = {
      id: crypto.randomUUID(),
      fileId: node.id,
      name: node.name,
      path: node.path,
      pendingPath,
      fileSize: writtenBytes,
      chunkSize,
      chunkCount,
      chunksDone: 0,
      bytesUploaded: 0,
      storedEncryptedBytes: 0,
      speedBps: 0,
      status: 'queued',
      error: null,
      floodWaitSeconds: 0,
      startedAt: Date.now(),
      finishedAt: null
    };
    this.jobs.set(job.id, job);
    this._pruneOldJobs();
    this.emit('job', this._serializeJob(job));
    this.emit('fs', { action: 'upload_queued', path: norm, size: writtenBytes });

    const donePromise = this._enqueueUploadJob(job);
    if (awaitUpload) {
      await donePromise;
      return { node: this.db.getNodeById(node.id), job: this._serializeJob(job) };
    }
    return { node, job: this._serializeJob(job) };
  }

  _insertNewFileWithId({ id, parentId, name, fullPath, size, mime, fileKeyEnc, chunkSize, chunkCount, status, pendingPath }) {
    const now = Date.now();
    this.db.db.prepare(`
      INSERT INTO nodes (id, parent_id, name, path, type, size, mime, file_key_enc, chunk_size, chunk_count, status, pending_path, created_at, updated_at)
      VALUES (?, ?, ?, ?, 'file', ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, parentId, name, fullPath, size, mime, fileKeyEnc, chunkSize, chunkCount, status, pendingPath ?? null, now, now);
    return this.db.getNodeById(id);
  }

  _enqueueUploadJob(job) {
    return new Promise((resolve, reject) => {
      this._uploadQueue.push({ job, resolve, reject });
      this._pumpQueue();
    });
  }

  _pumpQueue() {
    while (this._activeJobs < 2 && this._uploadQueue.length > 0) {
      const item = this._uploadQueue.shift();
      this._activeJobs++;
      this._runUploadJob(item.job)
        .then(item.resolve)
        .catch(item.reject)
        .finally(() => {
          this._activeJobs--;
          this._pumpQueue();
        });
    }
  }

  async _runUploadJob(job) {
    job.status = 'uploading';
    job.startedAt = Date.now();
    this.emit('job', this._serializeJob(job));

    const node = this.db.getNodeById(job.fileId);
    if (!node) {
      job.status = 'cancelled';
      await fsp.unlink(job.pendingPath).catch(() => {});
      return;
    }

    const fileKey = unwrapFileKey(node.file_key_enc, this.masterKey, node.id);
    const shouldTryCompress = this.config.autoCompress && isCompressible(node.name);
    const concurrency = Math.max(1, Math.min(this.config.uploadConcurrency, job.chunkCount));
    let fh = null;

    try {
      fh = await fsp.open(job.pendingPath, 'r');
      let nextIndex = 0;

      const worker = async () => {
        while (true) {
          const idx = nextIndex++;
          if (idx >= job.chunkCount) return;

          // Bail early if file was deleted while uploading
          if (!this.db.getNodeById(job.fileId)) return;

          const offset = idx * job.chunkSize;
          const origSize = Math.min(job.chunkSize, job.fileSize - offset);
          const rawBuf = Buffer.allocUnsafe(origSize);
          await fh.read(rawBuf, 0, origSize, offset);

          const checksum = sha256Hex(rawBuf);
          let payload = rawBuf;
          let compressed = false;

          if (shouldTryCompress && origSize >= 512) {
            const deflated = zlib.deflateRawSync(rawBuf, { level: 3 });
            // Only keep compression if it actually shrinks by >= 8%
            if (deflated.length < origSize * 0.92) {
              payload = deflated;
              compressed = true;
            }
          }

          const aad = chunkAad(job.fileId, idx, origSize, compressed);
          const encrypted = encryptBytes(payload, fileKey, aad);
          const blobName = opaqueBlobName();

          const uploadRes = await this._retryWithBackoff(
            () => this.driver.uploadChunk(encrypted, blobName),
            job
          );

          this.db.saveChunk({
            fileId: job.fileId,
            chunkIndex: idx,
            origSize,
            storedSize: encrypted.length,
            compressed,
            remoteId: uploadRes.remoteId,
            blobName,
            checksum,
            backend: this.driver.name
          });

          job.chunksDone++;
          job.bytesUploaded += origSize;
          job.storedEncryptedBytes += encrypted.length;
          const elapsedSec = Math.max(0.05, (Date.now() - job.startedAt) / 1000);
          job.speedBps = Math.round(job.bytesUploaded / elapsedSec);
          this.emit('job', this._serializeJob(job));
        }
      };

      const workers = Array.from({ length: concurrency }, () => worker());
      await Promise.all(workers);

      await fh.close();
      fh = null;

      if (this.db.getNodeById(job.fileId)) {
        this.db.updateFileStatus(job.fileId, { status: 'ready', pendingPath: null });
      }
      await fsp.unlink(job.pendingPath).catch(() => {});

      job.status = 'done';
      job.finishedAt = Date.now();
      this.emit('job', this._serializeJob(job));
      this.emit('fs', { action: 'upload_done', path: job.path, size: job.fileSize });
    } catch (err) {
      if (fh) await fh.close().catch(() => {});
      job.status = 'error';
      job.error = err?.message || String(err);
      job.finishedAt = Date.now();
      if (this.db.getNodeById(job.fileId)) {
        this.db.updateFileStatus(job.fileId, { status: 'error' });
      }
      this.emit('job', this._serializeJob(job));
      throw err;
    } finally {
      fileKey.fill(0);
    }
  }

  async _retryWithBackoff(fn, job) {
    let attempt = 0;
    while (true) {
      try {
        return await fn();
      } catch (err) {
        attempt++;
        const floodSec = extractFloodWaitSeconds(err);
        if (floodSec > 0) {
          job.floodWaitSeconds = floodSec;
          this.emit('job', this._serializeJob(job));
          await sleep((floodSec + 1) * 1000);
          job.floodWaitSeconds = 0;
          this.emit('job', this._serializeJob(job));
          continue;
        }
        if (attempt >= this.config.maxRetries) throw err;
        await sleep(Math.min(10000, 400 * (2 ** attempt)));
      }
    }
  }

  _serializeJob(job) {
    const pct = job.fileSize > 0 ? Math.min(100, Math.round((job.bytesUploaded / job.fileSize) * 100)) : 100;
    const savedPct = job.bytesUploaded > 0
      ? Math.max(0, Math.round((1 - job.storedEncryptedBytes / job.bytesUploaded) * 100))
      : 0;
    return {
      id: job.id,
      fileId: job.fileId,
      name: job.name,
      path: job.path,
      fileSize: job.fileSize,
      chunksDone: job.chunksDone,
      chunkCount: job.chunkCount,
      bytesUploaded: job.bytesUploaded,
      storedEncryptedBytes: job.storedEncryptedBytes,
      savedPct,
      speedBps: job.speedBps,
      percent: pct,
      status: job.status,
      error: job.error,
      floodWaitSeconds: job.floodWaitSeconds,
      startedAt: job.startedAt,
      finishedAt: job.finishedAt
    };
  }

  getJobs() {
    return Array.from(this.jobs.values())
      .sort((a, b) => b.startedAt - a.startedAt)
      .slice(0, 50)
      .map((j) => this._serializeJob(j));
  }

  _pruneOldJobs() {
    if (this.jobs.size <= 80) return;
    const done = Array.from(this.jobs.entries())
      .filter(([, j]) => j.status === 'done' || j.status === 'cancelled')
      .sort((a, b) => a[1].startedAt - b[1].startedAt);
    while (this.jobs.size > 60 && done.length > 0) {
      const [id] = done.shift();
      this.jobs.delete(id);
    }
  }

  // --- Range-Aware Encrypted Read / Streaming ---
  async readRange(node, start = 0, end = null) {
    this._requireUnlocked();
    if (!node || node.type !== 'file') throw new Error('Not a file');

    const totalSize = node.size;
    if (totalSize === 0) return Buffer.alloc(0);

    const safeStart = Math.max(0, start);
    const safeEnd = end === null ? totalSize - 1 : Math.min(totalSize - 1, end);
    if (safeStart > safeEnd) return Buffer.alloc(0);

    // If still uploading (write-back pending cache exists), serve instantly from local cache!
    if (node.pending_path && fs.existsSync(node.pending_path)) {
      const fh = await fsp.open(node.pending_path, 'r');
      try {
        const len = safeEnd - safeStart + 1;
        const out = Buffer.allocUnsafe(len);
        await fh.read(out, 0, len, safeStart);
        return out;
      } finally {
        await fh.close();
      }
    }

    const chunkSize = node.chunk_size || this.config.chunkSizeBytes;
    const firstIdx = Math.floor(safeStart / chunkSize);
    const lastIdx = Math.floor(safeEnd / chunkSize);
    const chunks = this.db.getChunks(node.id);
    const chunkMap = new Map(chunks.map((c) => [c.chunk_index, c]));
    const fileKey = unwrapFileKey(node.file_key_enc, this.masterKey, node.id);

    try {
      const slices = [];
      for (let idx = firstIdx; idx <= lastIdx; idx++) {
        const meta = chunkMap.get(idx);
        if (!meta) throw new Error(`Missing chunk ${idx} for file ${node.path}`);
        const plainChunk = await this._getDecryptedChunk(node.id, meta, fileKey);
        const chunkStartOffset = idx * chunkSize;
        const sliceStart = Math.max(0, safeStart - chunkStartOffset);
        const sliceEnd = Math.min(plainChunk.length, safeEnd - chunkStartOffset + 1);
        slices.push(plainChunk.subarray(sliceStart, sliceEnd));
      }
      return Buffer.concat(slices);
    } finally {
      fileKey.fill(0);
    }
  }

  async pipeFileRange(node, res, start = 0, end = null) {
    this._requireUnlocked();
    const totalSize = node.size;
    if (totalSize === 0) {
      res.end();
      return;
    }

    const safeStart = Math.max(0, start);
    const safeEnd = end === null ? totalSize - 1 : Math.min(totalSize - 1, end);

    if (node.pending_path && fs.existsSync(node.pending_path)) {
      const rs = fs.createReadStream(node.pending_path, { start: safeStart, end: safeEnd });
      rs.pipe(res);
      await new Promise((resolve, reject) => {
        rs.on('end', resolve);
        rs.on('error', reject);
        res.on('close', resolve);
      });
      return;
    }

    const chunkSize = node.chunk_size || this.config.chunkSizeBytes;
    const firstIdx = Math.floor(safeStart / chunkSize);
    const lastIdx = Math.floor(safeEnd / chunkSize);
    const chunks = this.db.getChunks(node.id);
    const chunkMap = new Map(chunks.map((c) => [c.chunk_index, c]));
    const fileKey = unwrapFileKey(node.file_key_enc, this.masterKey, node.id);

    try {
      for (let idx = firstIdx; idx <= lastIdx; idx++) {
        if (res.destroyed) break;
        const meta = chunkMap.get(idx);
        if (!meta) throw new Error(`Missing chunk ${idx} for ${node.path}`);
        const plainChunk = await this._getDecryptedChunk(node.id, meta, fileKey);
        const chunkStartOffset = idx * chunkSize;
        const sliceStart = Math.max(0, safeStart - chunkStartOffset);
        const sliceEnd = Math.min(plainChunk.length, safeEnd - chunkStartOffset + 1);
        const part = plainChunk.subarray(sliceStart, sliceEnd);
        if (!res.write(part)) {
          await new Promise((resolve) => res.once('drain', resolve));
        }
      }
      res.end();
    } finally {
      fileKey.fill(0);
    }
  }

  async _getDecryptedChunk(fileId, meta, fileKey) {
    const cacheKey = `${fileId}_${meta.chunk_index}`;
    const cachePath = path.join(this.chunkCacheDir, `${cacheKey}.raw`);

    // Hot read from LRU disk cache (only stores active decrypted chunk briefly; optional)
    // For maximum security, we cache the ENCRYPTED blob on disk and decrypt in RAM!
    const encCachePath = path.join(this.chunkCacheDir, `${cacheKey}.enc`);
    let encBuf = null;

    if (fs.existsSync(encCachePath)) {
      encBuf = await fsp.readFile(encCachePath);
      const entry = this._chunkCacheIndex.get(cacheKey);
      if (entry) entry.lastUsed = Date.now();
    } else {
      encBuf = await this.driver.downloadChunk(meta.remote_id);
      await this._writeChunkCache(cacheKey, encCachePath, encBuf).catch(() => {});
    }

    const aad = chunkAad(fileId, meta.chunk_index, meta.orig_size, Boolean(meta.compressed));
    const decrypted = decryptBytes(encBuf, fileKey, aad);
    const plain = meta.compressed ? zlib.inflateRawSync(decrypted) : decrypted;
    if (sha256Hex(plain) !== meta.checksum) {
      await this._deleteChunkCache(fileId, meta.chunk_index).catch(() => {});
      throw new Error(`Checksum mismatch on chunk ${meta.chunk_index}`);
    }
    return plain;
  }

  async _writeChunkCache(cacheKey, cachePath, buf) {
    if (buf.length > this.config.maxChunkCacheBytes) return;
    await fsp.mkdir(this.chunkCacheDir, { recursive: true });
    await fsp.writeFile(cachePath, buf);
    this._chunkCacheIndex.set(cacheKey, { path: cachePath, size: buf.length, lastUsed: Date.now() });
    this._chunkCacheBytes += buf.length;

    // Evict oldest encrypted cache blobs if above budget
    while (this._chunkCacheBytes > this.config.maxChunkCacheBytes && this._chunkCacheIndex.size > 0) {
      let oldestKey = null;
      let oldestTime = Infinity;
      for (const [k, v] of this._chunkCacheIndex.entries()) {
        if (v.lastUsed < oldestTime) {
          oldestTime = v.lastUsed;
          oldestKey = k;
        }
      }
      if (!oldestKey) break;
      const item = this._chunkCacheIndex.get(oldestKey);
      this._chunkCacheIndex.delete(oldestKey);
      this._chunkCacheBytes -= item.size;
      await fsp.unlink(item.path).catch(() => {});
    }
  }

  async _deleteChunkCache(fileId, chunkIndex) {
    const cacheKey = `${fileId}_${chunkIndex}`;
    const entry = this._chunkCacheIndex.get(cacheKey);
    if (entry) {
      this._chunkCacheIndex.delete(cacheKey);
      this._chunkCacheBytes = Math.max(0, this._chunkCacheBytes - entry.size);
      await fsp.unlink(entry.path).catch(() => {});
    }
  }

  // --- Encrypted Metadata Manifest Backup/Restore ---
  /**
   * Wire format: [4 bytes 'TVMF'][1 byte version=2][32 bytes kdf_salt][AES-256-GCM encrypted deflate JSON]
   * Allows restoring on a brand-new PC using ONLY the master password + Telegram channel!
   */
  async exportEncryptedManifest() {
    this._requireUnlocked();
    const kdfSalt = Buffer.from(this.db.getSetting('kdf_salt'), 'base64');
    const keyVerifier = this.db.getSetting('key_verifier');
    const payload = {
      version: 2,
      exportedAt: Date.now(),
      kdfSaltB64: kdfSalt.toString('base64'),
      keyVerifier,
      nodes: this.db.getAllNodes(),
      chunks: this.db.getAllChunks()
    };
    const compressed = zlib.deflateRawSync(Buffer.from(JSON.stringify(payload), 'utf8'));
    const encrypted = encryptBytes(compressed, this.masterKey, Buffer.from('manifest:v2', 'utf8'));
    const header = Buffer.concat([Buffer.from('TVMF', 'ascii'), Buffer.from([2]), kdfSalt]);
    const bundle = Buffer.concat([header, encrypted]);
    const res = await this.driver.uploadManifest(bundle, 'televault-manifest.enc');
    if (res?.remoteId) {
      this.db.setSetting('last_manifest_remote_id', String(res.remoteId));
    }
    return { ok: true, remoteId: res?.remoteId || null, bytes: bundle.length, nodes: payload.nodes.length };
  }

  async importEncryptedManifest(remoteId = null, passwordOverride = null) {
    const target = remoteId || this.db.getSetting('last_manifest_remote_id') || 'televault-manifest.enc';
    const bundle = await this.driver.downloadManifest(target);
    if (!bundle || bundle.length < 37) throw new Error('Manifest backup not found or corrupted');

    let keyToUse = this.masterKey;
    let encrypted = bundle;
    let aadLabel = 'manifest:v1';

    if (bundle.subarray(0, 4).toString('ascii') === 'TVMF' && bundle[4] === 2) {
      const salt = bundle.subarray(5, 37);
      encrypted = bundle.subarray(37);
      aadLabel = 'manifest:v2';
      if (passwordOverride) {
        keyToUse = deriveMasterKey(passwordOverride, salt);
      } else {
        this._requireUnlocked();
      }
    } else {
      this._requireUnlocked();
    }

    const compressed = decryptBytes(encrypted, keyToUse, Buffer.from(aadLabel, 'utf8'));
    const payload = JSON.parse(zlib.inflateRawSync(compressed).toString('utf8'));
    if (!Array.isArray(payload.nodes) || !Array.isArray(payload.chunks)) {
      throw new Error('Invalid manifest format');
    }

    // If restoring on a fresh vault with passwordOverride, adopt original salt/verifier & unlock
    if (payload.kdfSaltB64 && payload.keyVerifier && passwordOverride) {
      this.db.setSetting('kdf_salt', payload.kdfSaltB64);
      this.db.setSetting('key_verifier', payload.keyVerifier);
      this.masterKey = keyToUse;
      this.emit('state');
    }

    const nodeStmt = this.db.db.prepare(`
      INSERT INTO nodes (id, parent_id, name, path, type, size, mime, file_key_enc, chunk_size, chunk_count, status, pending_path, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        parent_id = excluded.parent_id, name = excluded.name, path = excluded.path,
        size = excluded.size, mime = excluded.mime, file_key_enc = excluded.file_key_enc,
        chunk_size = excluded.chunk_size, chunk_count = excluded.chunk_count,
        status = excluded.status, updated_at = excluded.updated_at
    `);
    for (const n of payload.nodes) {
      nodeStmt.run(n.id, n.parent_id, n.name, n.path, n.type, n.size, n.mime, n.file_key_enc, n.chunk_size, n.chunk_count, n.status === 'syncing' ? 'ready' : n.status, null, n.created_at, n.updated_at);
    }

    const chunkStmt = this.db.db.prepare(`
      INSERT INTO chunks (file_id, chunk_index, orig_size, stored_size, compressed, remote_id, blob_name, checksum, backend, uploaded_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(file_id, chunk_index) DO UPDATE SET
        orig_size = excluded.orig_size, stored_size = excluded.stored_size,
        compressed = excluded.compressed, remote_id = excluded.remote_id,
        blob_name = excluded.blob_name, checksum = excluded.checksum,
        backend = excluded.backend, uploaded_at = excluded.uploaded_at
    `);
    for (const c of payload.chunks) {
      chunkStmt.run(c.file_id, c.chunk_index, c.orig_size, c.stored_size, c.compressed, c.remote_id, c.blob_name, c.checksum, c.backend, c.uploaded_at);
    }
    this.emit('fs', { action: 'manifest_restored' });
    return { ok: true, restoredNodes: payload.nodes.length, restoredChunks: payload.chunks.length };
  }

  getDashboardStats() {
    const dbStats = this.db.getStats();
    const mem = process.memoryUsage();
    const savedPct = dbStats.originalChunkBytes > 0
      ? Math.max(0, Math.round((1 - dbStats.storedEncryptedBytes / dbStats.originalChunkBytes) * 100))
      : 0;
    return {
      ...dbStats,
      savedPct,
      fakeTotalBytes: this.config.fakeTotalBytes,
      memoryRssMb: Math.round((mem.rss / 1024 / 1024) * 10) / 10,
      memoryHeapMb: Math.round((mem.heapUsed / 1024 / 1024) * 10) / 10,
      chunkCacheMb: Math.round((this._chunkCacheBytes / 1024 / 1024) * 10) / 10,
      activeJobs: this._activeJobs,
      queuedJobs: this._uploadQueue.length
    };
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
