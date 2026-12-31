import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const ROOT_DIR = path.resolve(__dirname, '..');
export const DATA_DIR = process.env.TELEVAULT_DATA_DIR
  ? path.resolve(process.env.TELEVAULT_DATA_DIR)
  : path.join(ROOT_DIR, 'data');

export const CACHE_DIR = path.join(DATA_DIR, 'cache');
export const PENDING_DIR = path.join(CACHE_DIR, 'pending');
export const CHUNK_CACHE_DIR = path.join(CACHE_DIR, 'chunks');
export const MOCK_STORAGE_DIR = path.join(DATA_DIR, 'mock-telegram');
export const DB_PATH = path.join(DATA_DIR, 'televault.db');
export const PUBLIC_DIR = path.join(ROOT_DIR, 'public');

export const DEFAULT_CONFIG = {
  host: '127.0.0.1',
  uiPort: Number(process.env.TELEVAULT_UI_PORT || 49201),
  webdavPort: Number(process.env.TELEVAULT_WEBDAV_PORT || 49200),
  chunkSizeBytes: 16 * 1024 * 1024, // 16 MB default: tiny RAM + parallel friendly + fast seek
  uploadConcurrency: 3,              // Parallel chunk workers
  downloadConcurrency: 3,
  maxRetries: 5,
  autoCompress: true,                // Deflate compressible files before encryption
  maxChunkCacheBytes: 256 * 1024 * 1024, // 256 MB LRU read cache
  fakeTotalBytes: 1024 * 1024 * 1024 * 1024 * 1024, // 1 PB cosmetic quota reported to Explorer
  channelTitle: 'TeleVault-Storage',
  mountLetter: 'T:',
  backend: 'mock' // 'mock' (local test channel) or 'telegram' (real MTProto)
};

export const COMPRESSIBLE_EXTS = new Set([
  '.txt', '.log', '.md', '.markdown', '.json', '.jsonl', '.csv', '.tsv',
  '.xml', '.yaml', '.yml', '.toml', '.ini', '.conf', '.cfg', '.env',
  '.sql', '.html', '.htm', '.css', '.scss', '.js', '.mjs', '.cjs',
  '.ts', '.tsx', '.jsx', '.py', '.go', '.rs', '.java', '.c', '.cpp',
  '.h', '.hpp', '.cs', '.php', '.rb', '.sh', '.ps1', '.bat', '.cmd',
  '.svg', '.bmp', '.wav', '.tiff', '.tif', '.ico'
]);

export function ensureDataDirs() {
  for (const dir of [DATA_DIR, CACHE_DIR, PENDING_DIR, CHUNK_CACHE_DIR, MOCK_STORAGE_DIR]) {
    fs.mkdirSync(dir, { recursive: true });
  }
}

export function isCompressible(fileName) {
  const ext = path.extname(fileName || '').toLowerCase();
  return COMPRESSIBLE_EXTS.has(ext);
}
