const state = {
  initialized: false,
  unlocked: false,
  currentPath: '/',
  searchQuery: '',
  jobs: new Map(),
  qrPollTimer: null
};

const $ = (id) => document.getElementById(id);

function formatBytes(bytes) {
  const n = Number(bytes || 0);
  if (n === 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'];
  const i = Math.min(units.length - 1, Math.floor(Math.log(n) / Math.log(1024)));
  return `${(n / (1024 ** i)).toFixed(i === 0 ? 0 : 1)} ${units[i]}`;
}

function toast(msg, ms = 3000) {
  const el = $('toast');
  el.textContent = msg;
  el.classList.remove('hidden');
  clearTimeout(el._t);
  el._t = setTimeout(() => el.classList.add('hidden'), ms);
}

async function api(url, opts = {}) {
  const res = await fetch(url, {
    headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
    ...opts
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

// --- Init & Auth ---
async function boot() {
  bindEvents();
  connectSSE();
  await refreshStatus();
}

async function refreshStatus() {
  const status = await api('/api/status');
  state.initialized = status.initialized;
  state.unlocked = status.unlocked;

  if (!status.unlocked) {
    $('appShell').classList.add('hidden');
    $('authScreen').classList.remove('hidden');
    const setup = !status.initialized;
    $('authModeTitle').textContent = setup ? 'Create Master Password' : 'Unlock your Vault';
    $('authModeDesc').textContent = setup
      ? 'First-time setup: choose a strong password. We derive a 256-bit key using scrypt and never save the password.'
      : 'Enter your master password to unlock the encrypted SQLite index and Telegram session.';
    $('authConfirmWrap').classList.toggle('hidden', !setup);
    $('authSubmitBtn').textContent = setup ? 'Create Encrypted Vault' : 'Unlock Vault';
    return;
  }

  $('authScreen').classList.add('hidden');
  $('appShell').classList.remove('hidden');
  updateSidebar(status.stats, status.settings, status.webdavUrl);
  await loadFolder(state.currentPath);
  await loadJobs();
}

function updateSidebar(stats, settings, webdavUrl) {
  if (stats) {
    $('ramStat').textContent = `${stats.memoryRssMb} MB`;
    $('fileCountStat').textContent = stats.fileCount;
    $('savedStat').textContent = `${stats.savedPct}%`;
    $('quotaText').textContent = `${formatBytes(stats.totalBytes)} used of 1 PB*`;
    const pct = Math.min(100, Math.max(0.6, (stats.totalBytes / stats.fakeTotalBytes) * 100));
    $('quotaFill').style.width = `${pct}%`;
  }
  if (settings) {
    const isLive = settings.backend === 'telegram' && settings.telegram?.connected;
    const badge = $('backendBadge');
    badge.textContent = isLive ? 'TELEGRAM LIVE' : 'OFFLINE TEST';
    badge.className = `badge ${isLive ? 'badge-live' : 'badge-mock'}`;
    $('setChunkSize').value = String(settings.chunkSizeBytes);
    $('setConcurrency').value = String(settings.uploadConcurrency);
    $('setAutoCompress').checked = Boolean(settings.autoCompress);
    $('setChannelTitle').value = settings.channelTitle || 'TeleVault-Storage';
    $('setMountLetter').value = settings.mountLetter || 'T:';
    $('mountQuickBtn').textContent = `Mount ${settings.mountLetter || 'T:'}`;
  }
  if (webdavUrl) {
    $('webdavUrlText').textContent = webdavUrl;
  }
}

function bindEvents() {
  // Auth
  $('authForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const errEl = $('authError');
    errEl.classList.add('hidden');
    const pw = $('authPassword').value;
    if (!state.initialized) {
      if (pw !== $('authPasswordConfirm').value) {
        errEl.textContent = 'Passwords do not match';
        errEl.classList.remove('hidden');
        return;
      }
      try {
        await api('/api/auth/setup', { method: 'POST', body: JSON.stringify({ password: pw }) });
        $('authPassword').value = '';
        $('authPasswordConfirm').value = '';
        await refreshStatus();
      } catch (err) {
        errEl.textContent = err.message;
        errEl.classList.remove('hidden');
      }
    } else {
      try {
        await api('/api/auth/unlock', { method: 'POST', body: JSON.stringify({ password: pw }) });
        $('authPassword').value = '';
        await refreshStatus();
      } catch (err) {
        errEl.textContent = err.message;
        errEl.classList.remove('hidden');
      }
    }
  });

  $('lockBtn').addEventListener('click', async () => {
    await api('/api/auth/lock', { method: 'POST' });
    await refreshStatus();
  });

  // Nav tabs
  document.querySelectorAll('.nav-btn').forEach((btn) => {
    btn.addEventListener('click', () => switchView(btn.dataset.view));
  });

  // Search
  let searchTimer;
  $('searchInput').addEventListener('input', (e) => {
    clearTimeout(searchTimer);
    const q = e.target.value.trim();
    searchTimer = setTimeout(() => {
      state.searchQuery = q;
      if (q) {
        switchView('files');
        runSearch(q);
      } else {
        loadFolder(state.currentPath);
      }
    }, 150);
  });

  // New folder
  $('newFolderBtn').addEventListener('click', async () => {
    const name = prompt('New folder name:');
    if (!name) return;
    const target = joinPath(state.currentPath, name.trim());
    try {
      await api('/api/folder', { method: 'POST', body: JSON.stringify({ path: target }) });
      toast(`Folder created: ${name}`);
      await loadFolder(state.currentPath);
    } catch (err) {
      toast(err.message);
    }
  });

  // Upload picker
  $('fileInput').addEventListener('change', async (e) => {
    const files = Array.from(e.target.files || []);
    e.target.value = '';
    for (const file of files) {
      await uploadFile(file, state.currentPath);
    }
  });

  // Drag & drop
  const dz = $('dropZone');
  dz.addEventListener('dragover', (e) => { e.preventDefault(); dz.classList.add('drag-over'); });
  dz.addEventListener('dragleave', () => dz.classList.remove('drag-over'));
  dz.addEventListener('drop', async (e) => {
    e.preventDefault();
    dz.classList.remove('drag-over');
    const files = Array.from(e.dataTransfer?.files || []);
    for (const file of files) {
      await uploadFile(file, state.currentPath);
    }
  });

  // Mount quick & settings buttons
  const doMount = async () => {
    const letter = $('setMountLetter').value.trim().toUpperCase() || 'T:';
    const res = await api('/api/mount', { method: 'POST', body: JSON.stringify({ letter }) });
    showMountOut(res);
  };
  const doUnmount = async () => {
    const letter = $('setMountLetter').value.trim().toUpperCase() || 'T:';
    const res = await api('/api/unmount', { method: 'POST', body: JSON.stringify({ letter }) });
    showMountOut(res);
  };
  $('mountQuickBtn').addEventListener('click', doMount);
  $('mountDriveBtn').addEventListener('click', doMount);
  $('unmountDriveBtn').addEventListener('click', doUnmount);

  // Settings save
  $('saveSettingsBtn').addEventListener('click', async () => {
    try {
      const res = await api('/api/settings', {
        method: 'POST',
        body: JSON.stringify({
          chunkSizeBytes: Number($('setChunkSize').value),
          uploadConcurrency: Number($('setConcurrency').value),
          autoCompress: $('setAutoCompress').checked,
          channelTitle: $('setChannelTitle').value.trim(),
          mountLetter: $('setMountLetter').value.trim().toUpperCase()
        })
      });
      updateSidebar(null, res.settings);
      toast('Settings saved!');
    } catch (err) {
      toast(err.message);
    }
  });

  // Telegram QR Login
  $('tgQrStartBtn').addEventListener('click', async () => {
    try {
      const apiId = $('tgApiId').value.trim();
      const apiHash = $('tgApiHash').value.trim();
      await api('/api/telegram/qr/start', {
        method: 'POST',
        body: JSON.stringify({ apiId, apiHash })
      });
      $('tgStatusBox').classList.remove('hidden');
      $('tgStatusBox').textContent = 'Connecting to Telegram MTProto...';
      startQrPolling();
    } catch (err) {
      $('tgStatusBox').classList.remove('hidden');
      $('tgStatusBox').textContent = `Error: ${err.message}`;
    }
  });

  $('tg2FASubmitBtn').addEventListener('click', async () => {
    try {
      await api('/api/telegram/2fa', {
        method: 'POST',
        body: JSON.stringify({ password: $('tg2FAPassword').value })
      });
      $('tg2FAPassword').value = '';
      $('tg2FABox').classList.add('hidden');
      toast('2FA submitted, finishing login...');
    } catch (err) {
      toast(err.message);
    }
  });

  $('useMockBtn').addEventListener('click', async () => {
    stopQrPolling();
    const res = await api('/api/backend/mock', { method: 'POST' });
    updateSidebar(null, res.settings);
    $('tgQrBox').classList.add('hidden');
    $('tg2FABox').classList.add('hidden');
    $('tgStatusBox').classList.remove('hidden');
    $('tgStatusBox').textContent = 'Switched to Offline Local Test Channel.';
    toast('Offline test mode enabled');
  });

  // Manifest backup/restore
  $('exportManifestBtn').addEventListener('click', async () => {
    try {
      const res = await api('/api/manifest/export', { method: 'POST' });
      $('manifestStatus').textContent = `Backup saved (${res.nodes} nodes, ${formatBytes(res.bytes)} encrypted). Remote ID: ${res.remoteId}`;
      toast('Encrypted manifest backed up!');
    } catch (err) {
      $('manifestStatus').textContent = `Error: ${err.message}`;
    }
  });

  $('importManifestBtn').addEventListener('click', async () => {
    try {
      const res = await api('/api/manifest/import', { method: 'POST', body: JSON.stringify({}) });
      $('manifestStatus').textContent = `Restored ${res.restoredNodes} nodes and ${res.restoredChunks} chunk refs.`;
      await loadFolder(state.currentPath);
      toast('Manifest restored!');
    } catch (err) {
      $('manifestStatus').textContent = `Error: ${err.message}`;
    }
  });

  // Preview close
  $('previewCloseBtn').addEventListener('click', () => {
    $('previewModal').classList.add('hidden');
    $('previewBody').innerHTML = '';
  });
}

function showMountOut(res) {
  const pre = $('mountOutput');
  pre.classList.remove('hidden');
  pre.textContent = [res.stdout, res.stderr, res.error].filter(Boolean).join('\n') || (res.ok ? 'OK' : 'Failed');
  switchView('settings');
  toast(res.ok ? 'Drive command completed' : 'Check Mount output in Settings');
}

function switchView(name) {
  document.querySelectorAll('.nav-btn').forEach((b) => b.classList.toggle('active', b.dataset.view === name));
  document.querySelectorAll('.view').forEach((v) => v.classList.add('hidden'));
  $(`view-${name}`).classList.remove('hidden');
  if (name === 'transfers') loadJobs();
}

function joinPath(base, name) {
  const b = base === '/' ? '' : base.replace(/\/$/, '');
  return `${b}/${name}`.replace(/\/+/g, '/');
}

// --- Files & Search ---
async function loadFolder(folderPath) {
  state.currentPath = folderPath || '/';
  $('searchBanner').classList.add('hidden');
  renderBreadcrumbs(state.currentPath);
  const res = await api(`/api/list?path=${encodeURIComponent(state.currentPath)}`);
  updateSidebar(res.stats);
  renderRows(res.items, false);
}

async function runSearch(q) {
  renderBreadcrumbs('/');
  const res = await api(`/api/search?q=${encodeURIComponent(q)}`);
  $('searchBanner').textContent = `Search: "${q}" (${res.items.length} matches)`;
  $('searchBanner').classList.remove('hidden');
  renderRows(res.items, true);
}

function renderBreadcrumbs(p) {
  const wrap = $('breadcrumbs');
  wrap.innerHTML = '';
  const root = document.createElement('span');
  root.className = `crumb ${p === '/' ? 'current' : ''}`;
  root.textContent = 'TeleVault:/';
  root.onclick = () => { $('searchInput').value = ''; loadFolder('/'); };
  wrap.appendChild(root);

  const parts = p.split('/').filter(Boolean);
  let acc = '';
  parts.forEach((part, idx) => {
    acc += '/' + part;
    const sep = document.createElement('span');
    sep.textContent = '/';
    sep.className = 'muted';
    wrap.appendChild(sep);

    const el = document.createElement('span');
    el.className = `crumb ${idx === parts.length - 1 ? 'current' : ''}`;
    el.textContent = part;
    const target = acc;
    el.onclick = () => { $('searchInput').value = ''; loadFolder(target); };
    wrap.appendChild(el);
  });
}

function renderRows(items, showFullPath) {
  const tbody = $('fileTableBody');
  tbody.innerHTML = '';
  $('emptyState').classList.toggle('hidden', items.length > 0);

  for (const item of items) {
    const tr = document.createElement('tr');
    const isDir = item.type === 'folder';

    const nameTd = document.createElement('td');
    const nameWrap = document.createElement('div');
    nameWrap.className = 'file-name-cell';
    nameWrap.innerHTML = `<span>${isDir ? '📁' : fileIcon(item.name)}</span><div><div>${esc(item.name)}</div>${showFullPath ? `<div class="muted" style="font-size:0.75rem">${esc(item.path)}</div>` : ''}</div>`;
    nameWrap.onclick = () => {
      if (isDir) { $('searchInput').value = ''; loadFolder(item.path); }
      else previewFile(item);
    };
    nameTd.appendChild(nameWrap);

    const sizeTd = document.createElement('td');
    sizeTd.textContent = isDir ? '—' : formatBytes(item.size);

    const chunkTd = document.createElement('td');
    chunkTd.textContent = isDir ? '—' : item.chunk_count;

    const statusTd = document.createElement('td');
    const stClass = item.status === 'ready' ? 'badge-ready' : item.status === 'syncing' ? 'badge-sync' : 'badge-err';
    statusTd.innerHTML = `<span class="badge ${stClass}">${item.status.toUpperCase()}</span>`;

    const actTd = document.createElement('td');
    actTd.className = 'actions-cell';
    if (!isDir) {
      const dl = document.createElement('a');
      dl.className = 'btn btn-ghost';
      dl.textContent = '⬇';
      dl.title = 'Download';
      dl.href = `/api/download?path=${encodeURIComponent(item.path)}`;
      actTd.appendChild(dl);
    }
    const ren = document.createElement('button');
    ren.className = 'btn btn-ghost';
    ren.textContent = '✏️';
    ren.title = 'Rename';
    ren.onclick = async () => {
      const next = prompt('New name:', item.name);
      if (!next || next.trim() === item.name) return;
      const parent = item.path.slice(0, item.path.lastIndexOf('/')) || '/';
      await api('/api/move', { method: 'POST', body: JSON.stringify({ from: item.path, to: joinPath(parent, next.trim()) }) });
      state.searchQuery ? runSearch(state.searchQuery) : loadFolder(state.currentPath);
    };
    actTd.appendChild(ren);

    const del = document.createElement('button');
    del.className = 'btn btn-ghost btn-danger';
    del.textContent = '🗑';
    del.title = 'Delete';
    del.onclick = async () => {
      if (!confirm(`Delete "${item.name}"?`)) return;
      await api(`/api/delete?path=${encodeURIComponent(item.path)}`, { method: 'DELETE' });
      state.searchQuery ? runSearch(state.searchQuery) : loadFolder(state.currentPath);
      toast(`Deleted ${item.name}`);
    };
    actTd.appendChild(del);

    tr.append(nameTd, sizeTd, chunkTd, statusTd, actTd);
    tbody.appendChild(tr);
  }
}

function fileIcon(name) {
  const ext = (name.split('.').pop() || '').toLowerCase();
  if (['mp4', 'mkv', 'webm', 'mov'].includes(ext)) return '🎬';
  if (['jpg', 'jpeg', 'png', 'gif', 'webp', 'svg'].includes(ext)) return '🖼️';
  if (['mp3', 'wav', 'ogg', 'flac'].includes(ext)) return '🎵';
  if (['zip', '7z', 'rar', 'tar'].includes(ext)) return '🗜️';
  if (['pdf', 'txt', 'md', 'json', 'csv'].includes(ext)) return '📄';
  return '📦';
}

function esc(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

// --- Upload ---
async function uploadFile(file, folderPath) {
  const target = joinPath(folderPath, file.name);
  toast(`Streaming "${file.name}" (${formatBytes(file.size)}) into write-back cache...`);
  try {
    const res = await fetch(`/api/upload?path=${encodeURIComponent(target)}`, {
      method: 'POST',
      headers: { 'Content-Type': file.type || 'application/octet-stream' },
      body: file // Native browser File stream — never buffers whole file in JS heap!
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Upload failed');
    await loadFolder(state.currentPath);
    if (data.job) {
      state.jobs.set(data.job.id, data.job);
      renderJobs();
    }
    toast(`Queued "${file.name}" — encrypting & uploading in background!`);
  } catch (err) {
    toast(`Upload failed: ${err.message}`, 5000);
  }
}

// --- Preview ---
async function previewFile(item) {
  const url = `/api/download?path=${encodeURIComponent(item.path)}&inline=1`;
  $('previewTitle').textContent = `${item.name} (${formatBytes(item.size)})`;
  const body = $('previewBody');
  body.innerHTML = '';

  const mime = item.mime || '';
  if (mime.startsWith('image/')) {
    const img = document.createElement('img');
    img.src = url;
    body.appendChild(img);
  } else if (mime.startsWith('video/')) {
    const v = document.createElement('video');
    v.src = url;
    v.controls = true;
    v.autoplay = true;
    body.appendChild(v);
  } else if (mime.startsWith('audio/')) {
    const a = document.createElement('audio');
    a.src = url;
    a.controls = true;
    body.appendChild(a);
  } else if (mime.startsWith('text/') || mime.includes('json') || mime.includes('xml')) {
    const text = await (await fetch(url)).text();
    const pre = document.createElement('pre');
    pre.textContent = text.slice(0, 64000);
    body.appendChild(pre);
  } else {
    body.innerHTML = `<div style="text-align:center"><p class="muted">No inline preview for this file type.</p><a class="btn btn-primary" href="/api/download?path=${encodeURIComponent(item.path)}">Download Decrypted File</a></div>`;
  }
  $('previewModal').classList.remove('hidden');
}

// --- Jobs & SSE ---
async function loadJobs() {
  const res = await api('/api/jobs');
  state.jobs.clear();
  for (const j of res.jobs) state.jobs.set(j.id, j);
  renderJobs();
}

function renderJobs() {
  const list = $('jobsList');
  const jobs = Array.from(state.jobs.values()).sort((a, b) => b.startedAt - a.startedAt);
  const activeCount = jobs.filter((j) => j.status === 'uploading' || j.status === 'queued').length;
  const badge = $('activeJobsBadge');
  badge.textContent = String(activeCount);
  badge.classList.toggle('hidden', activeCount === 0);

  if (jobs.length === 0) {
    list.innerHTML = '<div class="empty-state muted">No transfers yet. Drop a file to see parallel encrypted chunking in action!</div>';
    return;
  }

  list.innerHTML = jobs.map((j) => `
    <div class="job-card">
      <div class="job-top">
        <span>${esc(j.name)}</span>
        <span>${j.floodWaitSeconds > 0 ? `FloodWait ${j.floodWaitSeconds}s` : j.status.toUpperCase()} (${j.percent}%)</span>
      </div>
      <div class="progress-bar"><div class="progress-fill" style="width:${j.percent}%"></div></div>
      <div class="job-meta">
        <span>Chunks: ${j.chunksDone}/${j.chunkCount} • ${formatBytes(j.bytesUploaded)} / ${formatBytes(j.fileSize)}</span>
        <span>${j.speedBps ? formatBytes(j.speedBps) + '/s' : '--'} ${j.savedPct > 0 ? `• Saved ${j.savedPct}%` : ''}</span>
      </div>
      ${j.error ? `<div class="error-text">${esc(j.error)}</div>` : ''}
    </div>
  `).join('');
}

function connectSSE() {
  const es = new EventSource('/api/events');
  es.addEventListener('job', (e) => {
    const job = JSON.parse(e.data);
    state.jobs.set(job.id, job);
    renderJobs();
  });
  es.addEventListener('fs', () => {
    if (!state.unlocked) return;
    if (state.searchQuery) runSearch(state.searchQuery);
    else loadFolder(state.currentPath);
  });
}

// --- Telegram QR Polling ---
function startQrPolling() {
  stopQrPolling();
  const tick = async () => {
    try {
      const s = await api('/api/telegram/qr/status');
      if (s.status === 'pending' && s.qrDataUrl) {
        $('tgStatusBox').textContent = 'Scan this QR code in your Telegram mobile app...';
        $('tgQrImg').src = s.qrDataUrl;
        $('tgQrBox').classList.remove('hidden');
        $('tg2FABox').classList.add('hidden');
      } else if (s.status === 'needs_2fa') {
        $('tgStatusBox').textContent = `2FA password required${s.hint ? ` (Hint: ${s.hint})` : ''}`;
        $('tgQrBox').classList.add('hidden');
        $('tg2FABox').classList.remove('hidden');
      } else if (s.status === 'authenticated') {
        stopQrPolling();
        $('tgQrBox').classList.add('hidden');
        $('tg2FABox').classList.add('hidden');
        $('tgStatusBox').textContent = `Connected as ${s.telegram?.user || 'Telegram user'}! Channel: ${s.telegram?.channelTitle}`;
        await refreshStatus();
        toast('Telegram connected! Private storage channel ready.');
      } else if (s.status === 'error') {
        stopQrPolling();
        $('tgStatusBox').textContent = `Login error: ${s.error}`;
      }
    } catch {}
  };
  tick();
  state.qrPollTimer = setInterval(tick, 1800);
}

function stopQrPolling() {
  if (state.qrPollTimer) {
    clearInterval(state.qrPollTimer);
    state.qrPollTimer = null;
  }
}

boot();
