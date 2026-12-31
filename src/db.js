import { DatabaseSync } from 'node:sqlite';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export class VaultDB {
  constructor(dbPath) {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    this.dbPath = dbPath;
    this.db = new DatabaseSync(dbPath);
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec('PRAGMA foreign_keys = ON;');
    this.db.exec('PRAGMA synchronous = NORMAL;');
    this.initSchema();
  }

  initSchema() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS nodes (
        id TEXT PRIMARY KEY,
        parent_id TEXT,
        name TEXT NOT NULL,
        path TEXT NOT NULL UNIQUE,
        type TEXT NOT NULL CHECK(type IN ('file','folder')),
        size INTEGER NOT NULL DEFAULT 0,
        mime TEXT NOT NULL DEFAULT 'application/octet-stream',
        file_key_enc TEXT,
        chunk_size INTEGER NOT NULL DEFAULT 0,
        chunk_count INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'ready' CHECK(status IN ('ready','syncing','error')),
        pending_path TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        FOREIGN KEY (parent_id) REFERENCES nodes(id) ON DELETE CASCADE
      );

      CREATE INDEX IF NOT EXISTS idx_nodes_parent ON nodes(parent_id);
      CREATE INDEX IF NOT EXISTS idx_nodes_name ON nodes(name COLLATE NOCASE);
      CREATE INDEX IF NOT EXISTS idx_nodes_status ON nodes(status);

      CREATE TABLE IF NOT EXISTS chunks (
        file_id TEXT NOT NULL,
        chunk_index INTEGER NOT NULL,
        orig_size INTEGER NOT NULL,
        stored_size INTEGER NOT NULL,
        compressed INTEGER NOT NULL DEFAULT 0,
        remote_id TEXT NOT NULL,
        blob_name TEXT NOT NULL,
        checksum TEXT NOT NULL,
        backend TEXT NOT NULL,
        uploaded_at INTEGER NOT NULL,
        PRIMARY KEY (file_id, chunk_index),
        FOREIGN KEY (file_id) REFERENCES nodes(id) ON DELETE CASCADE
      );
    `);

    const root = this.getNodeByPath('/');
    if (!root) {
      const now = Date.now();
      this.db.prepare(`
        INSERT INTO nodes (id, parent_id, name, path, type, size, mime, status, created_at, updated_at)
        VALUES (?, NULL, '', '/', 'folder', 0, 'inode/directory', 'ready', ?, ?)
      `).run('root', now, now);
    }
  }

  close() {
    this.db.close();
  }

  // --- Settings ---
  getSetting(key, fallback = null) {
    const row = this.db.prepare('SELECT value FROM settings WHERE key = ?').get(key);
    return row ? row.value : fallback;
  }

  setSetting(key, value) {
    this.db.prepare(`
      INSERT INTO settings (key, value) VALUES (?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value
    `).run(key, String(value));
  }

  deleteSetting(key) {
    this.db.prepare('DELETE FROM settings WHERE key = ?').run(key);
  }

  // --- Path helpers ---
  static normalizePath(raw) {
    if (!raw || raw === '/') return '/';
    let p = String(raw).replace(/\\/g, '/').trim();
    if (!p.startsWith('/')) p = '/' + p;
    p = p.replace(/\/+/g, '/');
    if (p.length > 1 && p.endsWith('/')) p = p.slice(0, -1);
    // Reject path traversal
    const parts = p.split('/').filter(Boolean);
    const safe = [];
    for (const part of parts) {
      if (part === '.' || part === '') continue;
      if (part === '..') {
        safe.pop();
      } else {
        safe.push(part);
      }
    }
    return safe.length ? '/' + safe.join('/') : '/';
  }

  static parentPath(normPath) {
    const p = VaultDB.normalizePath(normPath);
    if (p === '/') return null;
    const idx = p.lastIndexOf('/');
    return idx <= 0 ? '/' : p.slice(0, idx);
  }

  static baseName(normPath) {
    const p = VaultDB.normalizePath(normPath);
    if (p === '/') return '';
    return p.slice(p.lastIndexOf('/') + 1);
  }

  // --- Node CRUD ---
  getNodeById(id) {
    return this.db.prepare('SELECT * FROM nodes WHERE id = ?').get(id) || null;
  }

  getNodeByPath(rawPath) {
    const p = VaultDB.normalizePath(rawPath);
    return this.db.prepare('SELECT * FROM nodes WHERE path = ?').get(p) || null;
  }

  listChildren(parentIdOrPath) {
    let node = this.getNodeById(parentIdOrPath);
    if (!node) node = this.getNodeByPath(parentIdOrPath);
    if (!node || node.type !== 'folder') return [];
    return this.db.prepare(`
      SELECT * FROM nodes
      WHERE parent_id = ?
      ORDER BY type DESC, name COLLATE NOCASE ASC
    `).all(node.id);
  }

  ensureFolder(rawPath) {
    const norm = VaultDB.normalizePath(rawPath);
    if (norm === '/') return this.getNodeByPath('/');
    const existing = this.getNodeByPath(norm);
    if (existing) {
      if (existing.type !== 'folder') {
        throw new Error(`Path exists as a file: ${norm}`);
      }
      return existing;
    }
    const parent = this.ensureFolder(VaultDB.parentPath(norm));
    const now = Date.now();
    const id = crypto.randomUUID();
    const name = VaultDB.baseName(norm);
    this.db.prepare(`
      INSERT INTO nodes (id, parent_id, name, path, type, size, mime, status, created_at, updated_at)
      VALUES (?, ?, ?, ?, 'folder', 0, 'inode/directory', 'ready', ?, ?)
    `).run(id, parent.id, name, norm, now, now);
    return this.getNodeById(id);
  }

  upsertFileNode({ parentId, name, fullPath, size, mime, fileKeyEnc, chunkSize, chunkCount, status, pendingPath }) {
    const norm = VaultDB.normalizePath(fullPath);
    const existing = this.getNodeByPath(norm);
    const now = Date.now();
    if (existing && existing.type === 'file') {
      this.db.prepare(`
        UPDATE nodes
        SET size = ?, mime = ?, file_key_enc = ?, chunk_size = ?, chunk_count = ?,
            status = ?, pending_path = ?, updated_at = ?
        WHERE id = ?
      `).run(size, mime, fileKeyEnc, chunkSize, chunkCount, status, pendingPath ?? null, now, existing.id);
      return this.getNodeById(existing.id);
    }
    const id = crypto.randomUUID();
    this.db.prepare(`
      INSERT INTO nodes (id, parent_id, name, path, type, size, mime, file_key_enc, chunk_size, chunk_count, status, pending_path, created_at, updated_at)
      VALUES (?, ?, ?, ?, 'file', ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, parentId, name, norm, size, mime, fileKeyEnc, chunkSize, chunkCount, status, pendingPath ?? null, now, now);
    return this.getNodeById(id);
  }

  updateFileStatus(id, { status, size, chunkCount, pendingPath, fileKeyEnc, chunkSize }) {
    const node = this.getNodeById(id);
    if (!node) return null;
    this.db.prepare(`
      UPDATE nodes
      SET status = ?,
          size = ?,
          chunk_count = ?,
          pending_path = ?,
          file_key_enc = ?,
          chunk_size = ?,
          updated_at = ?
      WHERE id = ?
    `).run(
      status ?? node.status,
      size ?? node.size,
      chunkCount ?? node.chunk_count,
      pendingPath === undefined ? node.pending_path : pendingPath,
      fileKeyEnc ?? node.file_key_enc,
      chunkSize ?? node.chunk_size,
      Date.now(),
      id
    );
    return this.getNodeById(id);
  }

  renameOrMoveNode(oldPath, newPath) {
    const srcNorm = VaultDB.normalizePath(oldPath);
    const dstNorm = VaultDB.normalizePath(newPath);
    if (srcNorm === '/') throw new Error('Cannot move root folder');
    if (srcNorm === dstNorm) return this.getNodeByPath(srcNorm);

    const node = this.getNodeByPath(srcNorm);
    if (!node) throw new Error(`Not found: ${srcNorm}`);

    const dstParent = this.ensureFolder(VaultDB.parentPath(dstNorm));
    const newName = VaultDB.baseName(dstNorm);

    // If destination exists as file, remove it first (WebDAV overwrite semantics)
    const existingDst = this.getNodeByPath(dstNorm);
    if (existingDst && existingDst.id !== node.id) {
      this.deleteNode(existingDst.id);
    }

    const now = Date.now();
    this.db.prepare(`
      UPDATE nodes SET parent_id = ?, name = ?, path = ?, updated_at = ? WHERE id = ?
    `).run(dstParent.id, newName, dstNorm, now, node.id);

    if (node.type === 'folder') {
      const prefix = srcNorm + '/';
      const descendants = this.db.prepare('SELECT id, path FROM nodes WHERE path LIKE ?').all(prefix + '%');
      const updateStmt = this.db.prepare('UPDATE nodes SET path = ?, updated_at = ? WHERE id = ?');
      for (const child of descendants) {
        const updatedPath = dstNorm + child.path.slice(srcNorm.length);
        updateStmt.run(updatedPath, now, child.id);
      }
    }
    return this.getNodeById(node.id);
  }

  deleteNode(idOrPath) {
    let node = this.getNodeById(idOrPath);
    if (!node) node = this.getNodeByPath(idOrPath);
    if (!node) return [];
    if (node.path === '/') throw new Error('Cannot delete root folder');

    // Collect remote chunks to delete before cascading
    let remoteChunks = [];
    if (node.type === 'file') {
      remoteChunks = this.getChunks(node.id);
    } else {
      const prefix = node.path + '/';
      const subFiles = this.db.prepare(`SELECT id FROM nodes WHERE type = 'file' AND (path LIKE ?)`).all(prefix + '%');
      for (const f of subFiles) {
        remoteChunks.push(...this.getChunks(f.id));
      }
    }

    this.db.prepare('DELETE FROM nodes WHERE id = ?').run(node.id);
    return remoteChunks;
  }

  // --- Chunks ---
  saveChunk({ fileId, chunkIndex, origSize, storedSize, compressed, remoteId, blobName, checksum, backend }) {
    this.db.prepare(`
      INSERT INTO chunks (file_id, chunk_index, orig_size, stored_size, compressed, remote_id, blob_name, checksum, backend, uploaded_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(file_id, chunk_index) DO UPDATE SET
        orig_size = excluded.orig_size,
        stored_size = excluded.stored_size,
        compressed = excluded.compressed,
        remote_id = excluded.remote_id,
        blob_name = excluded.blob_name,
        checksum = excluded.checksum,
        backend = excluded.backend,
        uploaded_at = excluded.uploaded_at
    `).run(fileId, chunkIndex, origSize, storedSize, compressed ? 1 : 0, String(remoteId), blobName, checksum, backend, Date.now());
  }

  getChunks(fileId) {
    return this.db.prepare('SELECT * FROM chunks WHERE file_id = ? ORDER BY chunk_index ASC').all(fileId);
  }

  deleteChunks(fileId) {
    const old = this.getChunks(fileId);
    this.db.prepare('DELETE FROM chunks WHERE file_id = ?').run(fileId);
    return old;
  }

  // --- Instant search & stats ---
  search(query, limit = 100) {
    const q = String(query || '').trim();
    if (!q) return [];
    return this.db.prepare(`
      SELECT * FROM nodes
      WHERE id != 'root' AND (name LIKE ? ESCAPE '\\' OR path LIKE ? ESCAPE '\\')
      ORDER BY type DESC, name COLLATE NOCASE ASC
      LIMIT ?
    `).all(
      `%${escapeLike(q)}%`,
      `%${escapeLike(q)}%`,
      limit
    );
  }

  getStats() {
    const files = this.db.prepare(`SELECT COUNT(*) AS cnt, COALESCE(SUM(size), 0) AS bytes FROM nodes WHERE type = 'file'`).get();
    const folders = this.db.prepare(`SELECT COUNT(*) AS cnt FROM nodes WHERE type = 'folder' AND id != 'root'`).get();
    const chunks = this.db.prepare(`SELECT COUNT(*) AS cnt, COALESCE(SUM(orig_size), 0) AS orig, COALESCE(SUM(stored_size), 0) AS stored FROM chunks`).get();
    const syncing = this.db.prepare(`SELECT COUNT(*) AS cnt FROM nodes WHERE status = 'syncing'`).get();
    return {
      fileCount: Number(files.cnt),
      folderCount: Number(folders.cnt),
      totalBytes: Number(files.bytes),
      chunkCount: Number(chunks.cnt),
      storedEncryptedBytes: Number(chunks.stored),
      originalChunkBytes: Number(chunks.orig),
      syncingCount: Number(syncing.cnt)
    };
  }

  getAllNodes() {
    return this.db.prepare('SELECT * FROM nodes ORDER BY path ASC').all();
  }

  getAllChunks() {
    return this.db.prepare('SELECT * FROM chunks ORDER BY file_id ASC, chunk_index ASC').all();
  }
}

function escapeLike(s) {
  return s.replace(/[\\%_]/g, '\\$&');
}
