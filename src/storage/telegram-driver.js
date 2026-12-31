import { TelegramClient, Api } from 'telegram';
import { StringSession } from 'telegram/sessions/index.js';
import { CustomFile } from 'telegram/client/uploads.js';

/**
 * Real Telegram MTProto driver built on GramJS.
 * - Uses ONLY user-supplied api_id / api_hash from https://my.telegram.org
 * - Supports QR code login + 2FA password
 * - Creates/reuses a private channel for opaque encrypted .bin chunks
 * - Handles FloodWaitError cleanly by exposing wait seconds to the engine retry loop
 */
export class TelegramDriver {
  constructor({ apiId, apiHash, sessionString = '', channelTitle = 'TeleVault-Storage', channelId = null, onSessionUpdate = null }) {
    this.name = 'telegram';
    this.apiId = Number(apiId);
    this.apiHash = String(apiHash || '');
    this.sessionString = sessionString || '';
    this.channelTitle = channelTitle;
    this.channelId = channelId ? String(channelId) : null;
    this.onSessionUpdate = onSessionUpdate;
    this.client = null;
    this.channelEntity = null;
    this.connected = false;
    this.user = null;
    this.qrState = { status: 'idle', url: null, expires: 0, error: null };
    this._pending2FA = null;
  }

  getStatus() {
    return {
      backend: 'telegram',
      connected: this.connected && Boolean(this.user),
      channelTitle: this.channelTitle,
      channelId: this.channelId,
      user: this.user ? `${this.user.firstName || ''} ${this.user.username ? '@' + this.user.username : ''}`.trim() : null,
      qrState: this.qrState
    };
  }

  _createClient() {
    const session = new StringSession(this.sessionString);
    return new TelegramClient(session, this.apiId, this.apiHash, {
      connectionRetries: 5,
      autoReconnect: true,
      useWSS: false,
      floodSleepThreshold: 0 // Let engine control FloodWait retries & show UI countdown
    });
  }

  async connectExistingSession() {
    if (!this.apiId || !this.apiHash || !this.sessionString) {
      return false;
    }
    this.client = this._createClient();
    await this.client.connect();
    const authorized = await this.client.checkAuthorization();
    if (!authorized) {
      return false;
    }
    this.user = await this.client.getMe();
    await this._ensureChannel();
    this.connected = true;
    return true;
  }

  async startQrLogin() {
    if (!this.apiId || !this.apiHash) {
      throw new Error('api_id and api_hash from my.telegram.org are required');
    }
    if (this.client) {
      try { await this.client.disconnect(); } catch {}
    }
    this.qrState = { status: 'starting', url: null, expires: 0, error: null };
    this.client = this._createClient();
    await this.client.connect();

    // Run QR login asynchronously so HTTP call returns right away
    this.client.signInUserWithQrCode(
      { apiId: this.apiId, apiHash: this.apiHash },
      {
        qrCode: async (code) => {
          const b64url = Buffer.from(code.token).toString('base64url');
          this.qrState = {
            status: 'pending',
            url: `tg://login?token=${b64url}`,
            expires: Number(code.expires || 0) * 1000,
            error: null
          };
        },
        password: async (hint) => {
          this.qrState = {
            status: 'needs_2fa',
            url: null,
            expires: 0,
            hint: hint || '',
            error: null
          };
          return await new Promise((resolve, reject) => {
            this._pending2FA = { resolve, reject };
          });
        },
        onError: async (err) => {
          this.qrState = {
            status: 'error',
            url: null,
            expires: 0,
            error: err?.message || String(err)
          };
          return true; // stop loop
        }
      }
    ).then(async (user) => {
      this.user = user;
      this.sessionString = this.client.session.save();
      await this._ensureChannel();
      this.connected = true;
      this.qrState = { status: 'authenticated', url: null, expires: 0, error: null };
      if (typeof this.onSessionUpdate === 'function') {
        await this.onSessionUpdate({
          sessionString: this.sessionString,
          channelId: this.channelId
        });
      }
    }).catch((err) => {
      this.qrState = {
        status: 'error',
        url: null,
        expires: 0,
        error: err?.message || String(err)
      };
    });

    return this.qrState;
  }

  submit2FA(password) {
    if (!this._pending2FA) {
      throw new Error('No 2FA prompt is currently active');
    }
    const { resolve } = this._pending2FA;
    this._pending2FA = null;
    resolve(String(password));
    return { ok: true };
  }

  async _ensureChannel() {
    if (!this.client) throw new Error('Telegram client not connected');

    // 1. Try previously stored channelId
    if (this.channelId) {
      try {
        const dialogs = await this.client.getDialogs({ limit: 100 });
        const found = dialogs.find((d) => String(d.entity?.id) === String(this.channelId));
        if (found) {
          this.channelEntity = found.entity;
          return this.channelEntity;
        }
      } catch {}
    }

    // 2. Search existing private channel matching title
    const dialogs = await this.client.getDialogs({ limit: 100 });
    const match = dialogs.find((d) => d.isChannel && d.title === this.channelTitle);
    if (match) {
      this.channelEntity = match.entity;
      this.channelId = String(match.entity.id);
      return this.channelEntity;
    }

    // 3. Create new private broadcast channel
    const res = await this.client.invoke(
      new Api.channels.CreateChannel({
        title: this.channelTitle,
        about: 'TeleVault zero-knowledge encrypted storage chunks. Do not delete messages manually.',
        broadcast: true,
        megagroup: false
      })
    );
    const created = res.chats?.[0];
    if (!created) throw new Error('Failed to create private Telegram storage channel');
    this.channelEntity = created;
    this.channelId = String(created.id);
    if (typeof this.onSessionUpdate === 'function') {
      await this.onSessionUpdate({
        sessionString: this.sessionString,
        channelId: this.channelId
      });
    }
    return this.channelEntity;
  }

  _requireReady() {
    if (!this.connected || !this.client || !this.channelEntity) {
      throw new Error('Telegram is not connected or storage channel is not ready');
    }
  }

  async uploadChunk(buffer, blobName) {
    this._requireReady();
    const file = new CustomFile(blobName, buffer.length, '', buffer);
    const msg = await this.client.sendFile(this.channelEntity, {
      file,
      forceDocument: true,
      caption: '',
      workers: 2
    });
    return {
      remoteId: String(msg.id),
      blobName,
      size: buffer.length
    };
  }

  async downloadChunk(remoteId) {
    this._requireReady();
    const msgId = Number(remoteId);
    const msgs = await this.client.getMessages(this.channelEntity, { ids: [msgId] });
    const msg = msgs?.[0];
    if (!msg) throw new Error(`Remote chunk message ${remoteId} not found in Telegram channel`);
    const buf = await this.client.downloadMedia(msg, { workers: 2 });
    if (!buf) throw new Error(`Failed to download chunk message ${remoteId}`);
    return Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
  }

  async deleteChunk(remoteId) {
    this._requireReady();
    const msgId = Number(remoteId);
    if (!Number.isFinite(msgId)) return;
    await this.client.deleteMessages(this.channelEntity, [msgId], { revoke: true });
  }

  async uploadManifest(buffer, name = 'televault-manifest.enc') {
    const res = await this.uploadChunk(buffer, name);
    return res;
  }

  async downloadManifest(remoteId) {
    if (!remoteId) return null;
    try {
      return await this.downloadChunk(remoteId);
    } catch {
      return null;
    }
  }

  async disconnect() {
    this.connected = false;
    if (this._pending2FA) {
      this._pending2FA.reject(new Error('Disconnected'));
      this._pending2FA = null;
    }
    if (this.client) {
      try { await this.client.disconnect(); } catch {}
      this.client = null;
    }
  }
}

export function extractFloodWaitSeconds(err) {
  if (!err) return 0;
  if (typeof err.seconds === 'number' && err.seconds > 0) return err.seconds;
  const msg = String(err.errorMessage || err.message || '');
  const m = msg.match(/FLOOD_WAIT_(\d+)/i) || msg.match(/wait of (\d+) seconds/i);
  return m ? Number(m[1]) : 0;
}
