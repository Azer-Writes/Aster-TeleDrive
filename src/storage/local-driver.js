import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';

/**
 * Local simulated Telegram channel driver.
 * Stores opaque encrypted .bin blobs on disk so you can test 100% of encryption,
 * chunking, parallel upload, retry, compression, SQLite search, and WebDAV mount
 * offline without needing Telegram API keys.
 */
export class LocalMockDriver {
  constructor(storageDir) {
    this.name = 'mock';
    this.storageDir = storageDir;
    this.connected = true;
    this.counter = 0;
  }

  async init() {
    await fs.mkdir(this.storageDir, { recursive: true });
    this.connected = true;
    return { ok: true, mode: 'mock', channel: 'Local Simulated Channel' };
  }

  getStatus() {
    return {
      backend: 'mock',
      connected: this.connected,
      channelTitle: 'Local Simulated Channel (Offline Test Mode)',
      user: 'Demo Mode'
    };
  }

  async uploadChunk(buffer, blobName) {
    await fs.mkdir(this.storageDir, { recursive: true });
    const remoteId = `mock_${Date.now()}_${++this.counter}_${crypto.randomBytes(3).toString('hex')}`;
    const safeName = path.basename(blobName);
    const fullPath = path.join(this.storageDir, `${remoteId}__${safeName}`);
    await fs.writeFile(fullPath, buffer);
    return { remoteId: `${remoteId}__${safeName}`, blobName: safeName, size: buffer.length };
  }

  async downloadChunk(remoteId) {
    const safe = path.basename(String(remoteId));
    const fullPath = path.join(this.storageDir, safe);
    return await fs.readFile(fullPath);
  }

  async deleteChunk(remoteId) {
    const safe = path.basename(String(remoteId));
    const fullPath = path.join(this.storageDir, safe);
    try {
      await fs.unlink(fullPath);
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
    }
  }

  async uploadManifest(buffer, name = 'televault-manifest.enc') {
    const fullPath = path.join(this.storageDir, name);
    await fs.writeFile(fullPath, buffer);
    return { remoteId: name };
  }

  async downloadManifest(name = 'televault-manifest.enc') {
    const fullPath = path.join(this.storageDir, name);
    try {
      return await fs.readFile(fullPath);
    } catch (err) {
      if (err.code === 'ENOENT') return null;
      throw err;
    }
  }

  async disconnect() {
    this.connected = false;
  }
}
