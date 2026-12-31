import http from 'node:http';
import crypto from 'node:crypto';
import { Readable } from 'node:stream';
import { VaultDB } from './db.js';

function escapeXml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function encodeDavPath(normPath) {
  if (!normPath || normPath === '/') return '/';
  return '/' + normPath.split('/').filter(Boolean).map((seg) => encodeURIComponent(seg)).join('/');
}

function decodeRequestPath(rawUrl) {
  const urlPath = (rawUrl || '/').split('?')[0];
  let decoded;
  try {
    decoded = decodeURIComponent(urlPath);
  } catch {
    decoded = urlPath;
  }
  return VaultDB.normalizePath(decoded);
}

function parseDestinationHeader(destHeader) {
  if (!destHeader) return null;
  try {
    const u = new URL(destHeader);
    return VaultDB.normalizePath(decodeURIComponent(u.pathname));
  } catch {
    return decodeRequestPath(destHeader);
  }
}

function parseRangeHeader(rangeHeader, totalSize) {
  if (!rangeHeader || !rangeHeader.startsWith('bytes=')) return null;
  const spec = rangeHeader.slice(6).split(',')[0].trim();
  const [startStr, endStr] = spec.split('-');
  if (startStr === '' && endStr !== '') {
    const suffix = Number(endStr);
    if (!Number.isFinite(suffix) || suffix <= 0) return null;
    const start = Math.max(0, totalSize - suffix);
    return { start, end: totalSize - 1 };
  }
  const start = Number(startStr);
  const end = endStr === '' ? totalSize - 1 : Number(endStr);
  if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start > end || start >= totalSize) {
    return null;
  }
  return { start, end: Math.min(end, totalSize - 1) };
}

function buildPropResponse(node, fakeTotalBytes, usedBytes) {
  const isFolder = node.type === 'folder';
  let href = encodeDavPath(node.path);
  if (isFolder && !href.endsWith('/')) href += '/';
  const lastMod = new Date(node.updated_at || Date.now()).toUTCString();
  const created = new Date(node.created_at || Date.now()).toISOString();
  const etag = `"${node.id}-${node.updated_at}-${node.size}"`;

  const quotaXml = node.path === '/'
    ? `<D:quota-available-bytes>${Math.max(0, fakeTotalBytes - usedBytes)}</D:quota-available-bytes>
       <D:quota-used-bytes>${usedBytes}</D:quota-used-bytes>`
    : '';

  return `<D:response>
  <D:href>${escapeXml(href)}</D:href>
  <D:propstat>
    <D:prop>
      <D:displayname>${escapeXml(node.path === '/' ? 'TeleVault' : node.name)}</D:displayname>
      <D:creationdate>${created}</D:creationdate>
      <D:getlastmodified>${lastMod}</D:getlastmodified>
      <D:getetag>${escapeXml(etag)}</D:getetag>
      ${isFolder
        ? `<D:resourcetype><D:collection/></D:resourcetype>
           <D:getcontenttype>httpd/unix-directory</D:getcontenttype>`
        : `<D:resourcetype/>
           <D:getcontentlength>${node.size}</D:getcontentlength>
           <D:getcontenttype>${escapeXml(node.mime || 'application/octet-stream')}</D:getcontenttype>`}
      ${quotaXml}
    </D:prop>
    <D:status>HTTP/1.1 200 OK</D:status>
  </D:propstat>
</D:response>`;
}

export function createWebDavServer(engine) {
  const server = http.createServer(async (req, res) => {
    const method = (req.method || 'GET').toUpperCase();
    res.setHeader('DAV', '1, 2');
    res.setHeader('MS-Author-Via', 'DAV');
    res.setHeader('Server', 'TeleVault-WebDAV/1.0');

    if (method === 'OPTIONS') {
      res.writeHead(200, {
        Allow: 'OPTIONS, GET, HEAD, PUT, DELETE, MKCOL, PROPFIND, PROPPATCH, COPY, MOVE, LOCK, UNLOCK'
      });
      res.end();
      return;
    }

    if (!engine.isUnlocked()) {
      res.writeHead(423, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('TeleVault is locked. Open the dashboard and unlock your vault first.');
      return;
    }

    try {
      const reqPath = decodeRequestPath(req.url);

      // Ignore noisy Windows Explorer probe files gracefully
      if (method === 'PROPFIND') {
        const depth = String(req.headers.depth ?? '1').toLowerCase();
        const node = engine.getNodeByPath(reqPath);
        if (!node) {
          res.writeHead(404);
          res.end('Not Found');
          return;
        }
        const stats = engine.db.getStats();
        const responses = [buildPropResponse(node, engine.config.fakeTotalBytes, stats.totalBytes)];
        if (node.type === 'folder' && depth !== '0') {
          const children = engine.db.listChildren(node.id);
          for (const child of children) {
            responses.push(buildPropResponse(child, engine.config.fakeTotalBytes, stats.totalBytes));
          }
        }
        const xml = `<?xml version="1.0" encoding="utf-8"?>\n<D:multistatus xmlns:D="DAV:">\n${responses.join('\n')}\n</D:multistatus>`;
        res.writeHead(207, { 'Content-Type': 'application/xml; charset=utf-8' });
        res.end(xml);
        return;
      }

      if (method === 'PROPPATCH') {
        const node = engine.getNodeByPath(reqPath);
        if (!node) {
          res.writeHead(404);
          res.end();
          return;
        }
        const xml = `<?xml version="1.0" encoding="utf-8"?>
<D:multistatus xmlns:D="DAV:">
  <D:response>
    <D:href>${escapeXml(encodeDavPath(node.path))}</D:href>
    <D:propstat><D:prop/><D:status>HTTP/1.1 200 OK</D:status></D:propstat>
  </D:response>
</D:multistatus>`;
        res.writeHead(207, { 'Content-Type': 'application/xml; charset=utf-8' });
        res.end(xml);
        return;
      }

      if (method === 'LOCK') {
        // Minimal WebDAV lock stub so Windows Explorer allows read/write smoothly
        req.resume();
        const token = `opaquelocktoken:${crypto.randomUUID()}`;
        const xml = `<?xml version="1.0" encoding="utf-8"?>
<D:prop xmlns:D="DAV:">
  <D:lockdiscovery>
    <D:activelock>
      <D:locktype><D:write/></D:locktype>
      <D:lockscope><D:exclusive/></D:lockscope>
      <D:depth>0</D:depth>
      <D:timeout>Second-3600</D:timeout>
      <D:locktoken><D:href>${token}</D:href></D:locktoken>
    </D:activelock>
  </D:lockdiscovery>
</D:prop>`;
        res.writeHead(200, {
          'Content-Type': 'application/xml; charset=utf-8',
          'Lock-Token': `<${token}>`
        });
        res.end(xml);
        return;
      }

      if (method === 'UNLOCK') {
        res.writeHead(204);
        res.end();
        return;
      }

      if (method === 'MKCOL') {
        const existing = engine.getNodeByPath(reqPath);
        if (existing) {
          res.writeHead(405);
          res.end('Already exists');
          return;
        }
        engine.createFolder(reqPath);
        res.writeHead(201);
        res.end();
        return;
      }

      if (method === 'PUT') {
        const existing = engine.getNodeByPath(reqPath);
        if (existing && existing.type === 'folder') {
          res.writeHead(409);
          res.end('Cannot overwrite folder with file');
          return;
        }
        const created = !existing;
        await engine.ingestStream(reqPath, req, {
          mime: req.headers['content-type'] || null,
          awaitUpload: false // Write-back cache: instant response for Windows Explorer!
        });
        res.writeHead(created ? 201 : 204);
        res.end();
        return;
      }

      if (method === 'DELETE') {
        const existing = engine.getNodeByPath(reqPath);
        if (!existing) {
          res.writeHead(404);
          res.end('Not Found');
          return;
        }
        await engine.delete(reqPath);
        res.writeHead(204);
        res.end();
        return;
      }

      if (method === 'MOVE') {
        const dstPath = parseDestinationHeader(req.headers.destination);
        if (!dstPath) {
          res.writeHead(400);
          res.end('Missing Destination header');
          return;
        }
        const dstExists = Boolean(engine.getNodeByPath(dstPath));
        engine.move(reqPath, dstPath);
        res.writeHead(dstExists ? 204 : 201);
        res.end();
        return;
      }

      if (method === 'COPY') {
        const dstPath = parseDestinationHeader(req.headers.destination);
        if (!dstPath) {
          res.writeHead(400);
          res.end('Missing Destination header');
          return;
        }
        const src = engine.getNodeByPath(reqPath);
        if (!src) {
          res.writeHead(404);
          res.end('Not Found');
          return;
        }
        if (src.type === 'folder') {
          engine.createFolder(dstPath);
          res.writeHead(201);
          res.end();
          return;
        }
        const data = await engine.readRange(src, 0, src.size - 1);
        await engine.ingestStream(dstPath, Readable.from([data]), { mime: src.mime, awaitUpload: false });
        res.writeHead(201);
        res.end();
        return;
      }

      if (method === 'HEAD' || method === 'GET') {
        const node = engine.getNodeByPath(reqPath);
        if (!node) {
          res.writeHead(404);
          res.end('Not Found');
          return;
        }
        if (node.type === 'folder') {
          res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
          if (method === 'HEAD') { res.end(); return; }
          const items = engine.db.listChildren(node.id).map((c) => `${c.type === 'folder' ? '[DIR] ' : ''}${c.name}`).join('\n');
          res.end(items);
          return;
        }

        const headers = {
          'Content-Type': node.mime || 'application/octet-stream',
          'Accept-Ranges': 'bytes',
          'Last-Modified': new Date(node.updated_at || Date.now()).toUTCString(),
          ETag: `"${node.id}-${node.updated_at}-${node.size}"`
        };

        const range = parseRangeHeader(req.headers.range, node.size);
        if (req.headers.range && !range && node.size > 0) {
          res.writeHead(416, { 'Content-Range': `bytes */${node.size}` });
          res.end();
          return;
        }

        if (range) {
          const len = range.end - range.start + 1;
          res.writeHead(206, {
            ...headers,
            'Content-Range': `bytes ${range.start}-${range.end}/${node.size}`,
            'Content-Length': len
          });
          if (method === 'HEAD') { res.end(); return; }
          await engine.pipeFileRange(node, res, range.start, range.end);
          return;
        }

        res.writeHead(200, { ...headers, 'Content-Length': node.size });
        if (method === 'HEAD') { res.end(); return; }
        await engine.pipeFileRange(node, res, 0, node.size > 0 ? node.size - 1 : 0);
        return;
      }

      res.writeHead(405);
      res.end('Method Not Allowed');
    } catch (err) {
      if (!res.headersSent) {
        res.writeHead(err?.statusCode || 500, { 'Content-Type': 'text/plain; charset=utf-8' });
      }
      res.end(err?.message || 'WebDAV Internal Error');
    }
  });

  return server;
}
