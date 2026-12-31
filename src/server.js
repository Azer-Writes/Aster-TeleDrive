import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import QRCode from 'qrcode';
import { PUBLIC_DIR, ROOT_DIR } from './config.js';
import { VaultDB } from './db.js';
import { guessMime } from './engine.js';

const STATIC_MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon'
};

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store'
  });
  res.end(body);
}

async function readJsonBody(req, maxBytes = 2 * 1024 * 1024) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > maxBytes) throw new Error('Request body too large');
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString('utf8');
  return raw ? JSON.parse(raw) : {};
}

function parseRange(rangeHeader, totalSize) {
  if (!rangeHeader || !rangeHeader.startsWith('bytes=')) return null;
  const spec = rangeHeader.slice(6).split(',')[0].trim();
  const [s, e] = spec.split('-');
  const start = Number(s || 0);
  const end = e === '' || e === undefined ? totalSize - 1 : Math.min(totalSize - 1, Number(e));
  if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start > end || start >= totalSize) {
    return null;
  }
  return { start, end };
}

function runScript(scriptName, args = []) {
  return new Promise((resolve) => {
    const scriptPath = path.join(ROOT_DIR, scriptName);
    if (!fs.existsSync(scriptPath)) {
      resolve({ ok: false, error: `${scriptName} not found` });
      return;
    }
    execFile('cmd.exe', ['/c', scriptPath, ...args], { timeout: 15000 }, (err, stdout, stderr) => {
      resolve({
        ok: !err,
        stdout: (stdout || '').trim(),
        stderr: (stderr || '').trim(),
        error: err ? err.message : null
      });
    });
  });
}

export function createDashboardServer(engine) {
  const sseClients = new Set();

  const broadcast = (event, payload) => {
    const msg = `event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const res of sseClients) {
      if (res.destroyed) {
        sseClients.delete(res);
      } else {
        res.write(msg);
      }
    }
  };

  engine.on('job', (job) => broadcast('job', job));
  engine.on('fs', (ev) => broadcast('fs', ev));
  engine.on('state', () => broadcast('state', { initialized: engine.isInitialized(), unlocked: engine.isUnlocked() }));

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`);
    const pathname = url.pathname;
    const method = (req.method || 'GET').toUpperCase();

    try {
      // --- SSE live updates ---
      if (method === 'GET' && pathname === '/api/events') {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive'
        });
        res.write(': connected\n\n');
        sseClients.add(res);
        req.on('close', () => sseClients.delete(res));
        return;
      }

      // --- Status & Auth ---
      if (method === 'GET' && pathname === '/api/status') {
        return sendJson(res, 200, {
          initialized: engine.isInitialized(),
          unlocked: engine.isUnlocked(),
          webdavUrl: `http://${engine.config.host}:${engine.config.webdavPort}`,
          uiUrl: `http://${engine.config.host}:${engine.config.uiPort}`,
          stats: engine.getDashboardStats(),
          settings: engine.getPublicSettings()
        });
      }

      if (method === 'POST' && pathname === '/api/auth/setup') {
        const body = await readJsonBody(req);
        const result = engine.setupVault(body.password);
        return sendJson(res, 200, result);
      }

      if (method === 'POST' && pathname === '/api/auth/unlock') {
        const body = await readJsonBody(req);
        const result = await engine.unlockVault(body.password);
        return sendJson(res, 200, result);
      }

      if (method === 'POST' && pathname === '/api/auth/lock') {
        return sendJson(res, 200, engine.lockVault());
      }

      // --- Files API (requires unlocked vault) ---
      if (pathname.startsWith('/api/')) {
        if (!engine.isUnlocked()) {
          return sendJson(res, 423, { error: 'Vault is locked. Please unlock first.' });
        }

        if (method === 'GET' && pathname === '/api/list') {
          const folderPath = VaultDB.normalizePath(url.searchParams.get('path') || '/');
          const items = engine.listFolder(folderPath);
          return sendJson(res, 200, { path: folderPath, items, stats: engine.getDashboardStats() });
        }

        if (method === 'GET' && pathname === '/api/search') {
          const q = url.searchParams.get('q') || '';
          return sendJson(res, 200, { query: q, items: engine.search(q) });
        }

        if (method === 'POST' && pathname === '/api/folder') {
          const body = await readJsonBody(req);
          const folder = engine.createFolder(body.path);
          return sendJson(res, 201, { ok: true, folder });
        }

        if (method === 'POST' && pathname === '/api/move') {
          const body = await readJsonBody(req);
          const node = engine.move(body.from, body.to);
          return sendJson(res, 200, { ok: true, node });
        }

        if (method === 'DELETE' && pathname === '/api/delete') {
          const targetPath = url.searchParams.get('path');
          if (!targetPath) return sendJson(res, 400, { error: 'Missing path query param' });
          const out = await engine.delete(targetPath);
          return sendJson(res, 200, out);
        }

        // Streaming raw upload: supports 5 GB, 10 GB+ with tiny RAM footprint!
        if (method === 'POST' && pathname === '/api/upload') {
          const targetPath = url.searchParams.get('path');
          if (!targetPath) return sendJson(res, 400, { error: 'Missing path query parameter' });
          const awaitUpload = url.searchParams.get('await') === '1';
          const out = await engine.ingestStream(targetPath, req, {
            mime: req.headers['content-type'] || guessMime(targetPath),
            awaitUpload
          });
          return sendJson(res, 201, { ok: true, ...out });
        }

        // Streaming download / media preview with HTTP Range support
        if (method === 'GET' && pathname === '/api/download') {
          const targetPath = url.searchParams.get('path');
          const inline = url.searchParams.get('inline') === '1';
          const node = engine.getNodeByPath(targetPath || '');
          if (!node || node.type !== 'file') {
            return sendJson(res, 404, { error: 'File not found' });
          }

          const disposition = `${inline ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(node.name)}`;
          const headers = {
            'Content-Type': node.mime || 'application/octet-stream',
            'Content-Disposition': disposition,
            'Accept-Ranges': 'bytes'
          };

          const range = parseRange(req.headers.range, node.size);
          if (range) {
            res.writeHead(206, {
              ...headers,
              'Content-Range': `bytes ${range.start}-${range.end}/${node.size}`,
              'Content-Length': range.end - range.start + 1
            });
            await engine.pipeFileRange(node, res, range.start, range.end);
            return;
          }

          res.writeHead(200, { ...headers, 'Content-Length': node.size });
          await engine.pipeFileRange(node, res, 0, node.size > 0 ? node.size - 1 : 0);
          return;
        }

        if (method === 'GET' && pathname === '/api/jobs') {
          return sendJson(res, 200, { jobs: engine.getJobs() });
        }

        // --- Settings ---
        if (method === 'POST' && pathname === '/api/settings') {
          const body = await readJsonBody(req);
          const settings = engine.updateSettings(body);
          return sendJson(res, 200, { ok: true, settings });
        }

        if (method === 'POST' && pathname === '/api/backend/mock') {
          const settings = await engine.switchToMockBackend();
          return sendJson(res, 200, { ok: true, settings });
        }

        // --- Telegram QR Login ---
        if (method === 'POST' && pathname === '/api/telegram/qr/start') {
          const body = await readJsonBody(req);
          const qrState = await engine.startTelegramQrLogin({
            apiId: body.apiId,
            apiHash: body.apiHash
          });
          return sendJson(res, 200, { ok: true, qrState });
        }

        if (method === 'GET' && pathname === '/api/telegram/qr/status') {
          const qrState = engine.getTelegramQrState();
          let qrDataUrl = null;
          if (qrState?.url) {
            qrDataUrl = await QRCode.toDataURL(qrState.url, { width: 260, margin: 2 });
          }
          return sendJson(res, 200, { ...qrState, qrDataUrl, telegram: engine.driver?.getStatus?.() });
        }

        if (method === 'POST' && pathname === '/api/telegram/2fa') {
          const body = await readJsonBody(req);
          return sendJson(res, 200, engine.submitTelegram2FA(body.password));
        }

        // --- Encrypted Manifest Backup/Restore ---
        if (method === 'POST' && pathname === '/api/manifest/export') {
          return sendJson(res, 200, await engine.exportEncryptedManifest());
        }

        if (method === 'POST' && pathname === '/api/manifest/import') {
          const body = await readJsonBody(req);
          return sendJson(res, 200, await engine.importEncryptedManifest(body.remoteId || null, body.password || null));
        }

        // --- Windows Explorer Drive Mount Helpers ---
        if (method === 'POST' && pathname === '/api/mount') {
          const body = await readJsonBody(req);
          const letter = body.letter || engine.config.mountLetter || 'T:';
          const out = await runScript('mount-drive.bat', [letter, String(engine.config.webdavPort)]);
          return sendJson(res, 200, out);
        }

        if (method === 'POST' && pathname === '/api/unmount') {
          const body = await readJsonBody(req);
          const letter = body.letter || engine.config.mountLetter || 'T:';
          const out = await runScript('unmount-drive.bat', [letter]);
          return sendJson(res, 200, out);
        }

        return sendJson(res, 404, { error: 'Unknown API endpoint' });
      }

      // --- Static UI ---
      const safeRel = pathname === '/' ? 'index.html' : path.normalize(pathname).replace(/^(\.\.[/\\])+/, '').replace(/^[/\\]+/, '');
      const fullPath = path.join(PUBLIC_DIR, safeRel);
      if (fullPath.startsWith(PUBLIC_DIR) && fs.existsSync(fullPath) && fs.statSync(fullPath).isFile()) {
        const ext = path.extname(fullPath).toLowerCase();
        res.writeHead(200, { 'Content-Type': STATIC_MIME[ext] || 'application/octet-stream' });
        fs.createReadStream(fullPath).pipe(res);
        return;
      }

      res.writeHead(404);
      res.end('Not Found');
    } catch (err) {
      if (!res.headersSent) {
        sendJson(res, err?.statusCode || 500, { error: err?.message || 'Internal Server Error' });
      } else {
        res.end();
      }
    }
  });

  return server;
}
