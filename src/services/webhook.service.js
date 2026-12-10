import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { assertSafePublicUrl } from './link.service.js';
import { sessionSyncStore } from './session.sync.js';
import { getSessionsRoot, sanitizeTenantId, ValidationError } from './whatsapp.helpers.js';

export const WEBHOOK_EVENTS = Object.freeze([
  'incoming_message',
  'autoreply_sent',
  'session_status',
]);

function sha256(text) {
  return crypto.createHash('sha256').update(String(text), 'utf8').digest('hex');
}

function maskSecret(val, prefixLen = 7) {
  const s = String(val ?? '').trim();
  if (!s) return '';
  if (s.length <= prefixLen + 4) return '••••••••';
  return `${s.slice(0, prefixLen)}••••${s.slice(-4)}`;
}

export class WebhookService {
  constructor(options = {}) {
    this.sessionsBaseDir = options.sessionsBaseDir ?? process.cwd();
    this.sessionsDirName = options.sessionsDirName ?? (process.env.WA_SESSIONS_DIR || '.wa_sessions');
    this.fetchFn = options.fetchFn ?? fetch;
    this.timeoutMs = options.timeoutMs ?? 5000;
    this.skipSsrfCheck = Boolean(options.skipSsrfCheck);
    this.onStateMutated =
      options.onStateMutated ??
      (options.sessionsBaseDir || options.sessionsDirName ? null : () => sessionSyncStore.scheduleSync());
    this.configs = new Map();
    this.apiKeyIndex = new Map(); // apiKeyHash -> tenantId
    this.indexLoaded = false;
  }

  getFilePath(tenantId) {
    const cleanTenantId = sanitizeTenantId(tenantId);
    const root = getSessionsRoot(this.sessionsBaseDir, this.sessionsDirName);
    const dir = path.resolve(root, 'ai_webhooks');
    const filePath = path.resolve(dir, `webhook_${cleanTenantId}.json`);
    if (!filePath.startsWith(dir + path.sep)) {
      throw new ValidationError('Unsafe webhook storage path detected');
    }
    return { dir, filePath, cleanTenantId };
  }

  defaultRecord() {
    return {
      apiKeyHash: '',
      apiKeyMasked: '',
      webhookUrl: '',
      webhookSecret: '',
      events: [...WEBHOOK_EVENTS],
      enabled: false,
      lastStatus: null,
      lastError: null,
      lastDeliveredAt: null,
      sheetsSyncUrl: '',
      sheetsSyncEnabled: false,
      lastSheetsSyncAt: null,
      lastSheetsError: null,
    };
  }

  loadConfig(tenantId) {
    const { filePath, cleanTenantId } = this.getFilePath(tenantId);
    if (this.configs.has(cleanTenantId)) {
      return this.configs.get(cleanTenantId);
    }
    let rec = this.defaultRecord();
    if (fs.existsSync(filePath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
        if (parsed && typeof parsed === 'object') {
          rec = { ...rec, ...parsed };
        }
      } catch {
        // Ignore corrupt webhook config
      }
    }
    this.configs.set(cleanTenantId, rec);
    if (rec.apiKeyHash) {
      this.apiKeyIndex.set(rec.apiKeyHash, cleanTenantId);
    }
    return rec;
  }

  ensureApiKeyIndexLoaded() {
    if (this.indexLoaded) return;
    this.indexLoaded = true;
    const root = getSessionsRoot(this.sessionsBaseDir, this.sessionsDirName);
    const dir = path.resolve(root, 'ai_webhooks');
    if (!fs.existsSync(dir)) return;
    for (const file of fs.readdirSync(dir)) {
      if (!file.startsWith('webhook_') || !file.endsWith('.json')) continue;
      const tid = file.slice('webhook_'.length, -'.json'.length);
      try {
        this.loadConfig(tid);
      } catch {
        // Ignore invalid filename
      }
    }
  }

  persist(tenantId, rec) {
    const { dir, filePath, cleanTenantId } = this.getFilePath(tenantId);
    this.configs.set(cleanTenantId, rec);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(filePath, JSON.stringify(rec, null, 2), 'utf8');
    this.onStateMutated?.();
  }

  getPublicConfig(tenantId) {
    const rec = this.loadConfig(tenantId);
    return {
      hasApiKey: Boolean(rec.apiKeyHash),
      apiKeyMasked: rec.apiKeyMasked || '',
      webhookUrl: rec.webhookUrl || '',
      hasWebhookSecret: Boolean(rec.webhookSecret),
      webhookSecretMasked: maskSecret(rec.webhookSecret, 6),
      events: Array.isArray(rec.events) ? rec.events : [...WEBHOOK_EVENTS],
      enabled: Boolean(rec.enabled),
      lastStatus: rec.lastStatus ?? null,
      lastError: rec.lastError || null,
      lastDeliveredAt: rec.lastDeliveredAt || null,
      sheetsSyncUrl: rec.sheetsSyncUrl || '',
      sheetsSyncEnabled: Boolean(rec.sheetsSyncEnabled),
      lastSheetsSyncAt: rec.lastSheetsSyncAt || null,
      lastSheetsError: rec.lastSheetsError || null,
    };
  }

  generateApiKey(tenantId) {
    const rec = this.loadConfig(tenantId);
    if (rec.apiKeyHash) {
      this.apiKeyIndex.delete(rec.apiKeyHash);
    }
    const rawKey = `wh_${crypto.randomBytes(20).toString('hex')}`;
    const hash = sha256(rawKey);
    rec.apiKeyHash = hash;
    rec.apiKeyMasked = maskSecret(rawKey, 7);
    this.apiKeyIndex.set(hash, sanitizeTenantId(tenantId));
    this.persist(tenantId, rec);
    return {
      apiKey: rawKey,
      ...this.getPublicConfig(tenantId),
    };
  }

  revokeApiKey(tenantId) {
    const rec = this.loadConfig(tenantId);
    if (rec.apiKeyHash) {
      this.apiKeyIndex.delete(rec.apiKeyHash);
    }
    rec.apiKeyHash = '';
    rec.apiKeyMasked = '';
    this.persist(tenantId, rec);
    return this.getPublicConfig(tenantId);
  }

  resolveTenantByApiKey(rawKey) {
    const clean = String(rawKey ?? '').trim();
    if (!clean.startsWith('wh_')) return null;
    this.ensureApiKeyIndexLoaded();
    return this.apiKeyIndex.get(sha256(clean)) || null;
  }

  async updateWebhookConfig(tenantId, updates = {}) {
    const rec = this.loadConfig(tenantId);
    let nextUrl = rec.webhookUrl;
    if (updates.webhookUrl !== undefined) {
      const trimmed = String(updates.webhookUrl ?? '').trim();
      if (trimmed) {
        if (!this.skipSsrfCheck) {
          try {
            await assertSafePublicUrl(trimmed);
          } catch (err) {
            throw new ValidationError(`Invalid webhook URL: ${err.message}`, 400);
          }
        } else {
          const u = new URL(trimmed);
          if (u.protocol !== 'http:' && u.protocol !== 'https:') {
            throw new ValidationError('Webhook URL must use http:// or https://', 400);
          }
        }
      }
      nextUrl = trimmed;
    }

    let nextSecret = rec.webhookSecret;
    if (updates.clearWebhookSecret === true) {
      nextSecret = '';
    } else if (typeof updates.webhookSecret === 'string' && updates.webhookSecret.trim()) {
      nextSecret = updates.webhookSecret.trim();
    }

    const nextEvents = Array.isArray(updates.events)
      ? updates.events.filter((e) => WEBHOOK_EVENTS.includes(e))
      : rec.events;

    const nextEnabled =
      updates.enabled !== undefined ? Boolean(updates.enabled) && Boolean(nextUrl) : rec.enabled && Boolean(nextUrl);

    let nextSheetsUrl = rec.sheetsSyncUrl || '';
    if (updates.sheetsSyncUrl !== undefined) {
      const trimmedSheets = String(updates.sheetsSyncUrl ?? '').trim();
      if (trimmedSheets) {
        if (!this.skipSsrfCheck) {
          try {
            await assertSafePublicUrl(trimmedSheets);
          } catch (err) {
            throw new ValidationError(`Invalid Google Sheets sync URL: ${err.message}`, 400);
          }
        } else {
          const u = new URL(trimmedSheets);
          if (u.protocol !== 'http:' && u.protocol !== 'https:') {
            throw new ValidationError('Google Sheets sync URL must use http:// or https://', 400);
          }
        }
      }
      nextSheetsUrl = trimmedSheets;
    }

    const nextSheetsEnabled =
      updates.sheetsSyncEnabled !== undefined
        ? Boolean(updates.sheetsSyncEnabled) && Boolean(nextSheetsUrl)
        : Boolean(rec.sheetsSyncEnabled) && Boolean(nextSheetsUrl);

    const updated = {
      ...rec,
      webhookUrl: nextUrl,
      webhookSecret: nextSecret,
      events: nextEvents.length > 0 ? nextEvents : [...WEBHOOK_EVENTS],
      enabled: nextEnabled,
      sheetsSyncUrl: nextSheetsUrl,
      sheetsSyncEnabled: nextSheetsEnabled,
    };
    this.persist(tenantId, updated);
    return this.getPublicConfig(tenantId);
  }

  async syncLeadToSheets(tenantId, rowData = {}, { force = false } = {}) {
    const cleanTenantId = sanitizeTenantId(tenantId);
    const rec = this.loadConfig(cleanTenantId);
    if (!rec.sheetsSyncUrl) return { skipped: true, reason: 'no_url' };
    if (!force && !rec.sheetsSyncEnabled) return { skipped: true, reason: 'disabled' };

    const body = JSON.stringify({
      timestamp: new Date().toISOString(),
      tenantId: cleanTenantId,
      ...rowData,
    });

    try {
      const res = await this.fetchFn(rec.sheetsSyncUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body,
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      rec.lastSheetsSyncAt = new Date().toISOString();
      rec.lastSheetsError = res.ok ? null : `HTTP ${res.status}`;
      this.persist(cleanTenantId, rec);
      return { synced: res.ok, status: res.status };
    } catch (err) {
      rec.lastSheetsSyncAt = new Date().toISOString();
      rec.lastSheetsError = err?.message || 'Sheets sync failed';
      this.persist(cleanTenantId, rec);
      return { synced: false, status: 0, error: rec.lastSheetsError };
    }
  }

  async dispatchEvent(tenantId, eventType, data = {}, { force = false } = {}) {
    const cleanTenantId = sanitizeTenantId(tenantId);
    const rec = this.loadConfig(cleanTenantId);
    if (!rec.webhookUrl) return { skipped: true, reason: 'no_url' };
    if (!force && (!rec.enabled || !rec.events.includes(eventType))) {
      return { skipped: true, reason: 'disabled' };
    }

    const payload = JSON.stringify({
      event: eventType,
      tenantId: cleanTenantId,
      timestamp: new Date().toISOString(),
      data,
    });

    const headers = {
      'Content-Type': 'application/json',
      'X-WhatsApp-Event': eventType,
    };
    if (rec.webhookSecret) {
      const sig = crypto.createHmac('sha256', rec.webhookSecret).update(payload).digest('hex');
      headers['X-WhatsApp-Signature'] = `sha256=${sig}`;
    }

    try {
      const res = await this.fetchFn(rec.webhookUrl, {
        method: 'POST',
        headers,
        body: payload,
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      rec.lastStatus = res.status;
      rec.lastError = res.ok ? null : `HTTP ${res.status}`;
      rec.lastDeliveredAt = new Date().toISOString();
      this.persist(cleanTenantId, rec);
      return { delivered: res.ok, status: res.status };
    } catch (err) {
      rec.lastStatus = 0;
      rec.lastError = err?.message || 'Webhook delivery failed';
      rec.lastDeliveredAt = new Date().toISOString();
      this.persist(cleanTenantId, rec);
      return { delivered: false, status: 0, error: rec.lastError };
    }
  }

  deleteTenant(tenantId) {
    const { filePath, cleanTenantId } = this.getFilePath(tenantId);
    const existing = this.configs.get(cleanTenantId);
    if (existing?.apiKeyHash) {
      this.apiKeyIndex.delete(existing.apiKeyHash);
    }
    this.configs.delete(cleanTenantId);
    if (fs.existsSync(filePath)) {
      fs.rmSync(filePath, { force: true });
      this.onStateMutated?.();
    }
    return { deleted: true, tenantId: cleanTenantId };
  }
}

export const webhookService = new WebhookService();
