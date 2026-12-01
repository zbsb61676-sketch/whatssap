import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { sessionSyncStore } from './session.sync.js';
import { getSessionsRoot } from './whatsapp.helpers.js';

const MAX_ALERTS = 100;
const DEFAULT_ALERT_COOLDOWN_MS = 10 * 60 * 1000;

/**
 * Tracks gateway health, session disconnects, capacity warnings, and plan upgrade requests,
 * emitting real-time Admin alerts + optional WhatsApp Self-Chat alerts.
 */
export class AlertService {
  constructor(options = {}) {
    this.sessionsBaseDir = options.sessionsBaseDir ?? process.cwd();
    this.sessionsDirName = options.sessionsDirName ?? (process.env.WA_SESSIONS_DIR || '.wa_sessions');
    this.cooldownMs = options.cooldownMs ?? DEFAULT_ALERT_COOLDOWN_MS;
    this.onStateMutated =
      options.onStateMutated ??
      (options.sessionsBaseDir || options.sessionsDirName ? null : () => sessionSyncStore.scheduleSync());
    this.emitAdminEvent = options.emitAdminEvent ?? null;
    this.notifyAdminWhatsApp = options.notifyAdminWhatsApp ?? null;
    this.alerts = null;
    this.recentDedup = new Map();
  }

  getFilePath() {
    const root = getSessionsRoot(this.sessionsBaseDir, this.sessionsDirName);
    return { root, filePath: path.resolve(root, 'admin_alerts.json') };
  }

  ensureLoaded() {
    if (Array.isArray(this.alerts)) return this.alerts;
    const { filePath } = this.getFilePath();
    let loaded = [];
    if (fs.existsSync(filePath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
        if (Array.isArray(parsed)) loaded = parsed;
      } catch {
        loaded = [];
      }
    }
    this.alerts = loaded.slice(0, MAX_ALERTS);
    return this.alerts;
  }

  persist() {
    const { root, filePath } = this.getFilePath();
    fs.mkdirSync(root, { recursive: true });
    fs.writeFileSync(filePath, JSON.stringify((this.alerts || []).slice(0, MAX_ALERTS), null, 2), 'utf8');
    this.onStateMutated?.();
  }

  listAlerts(limit = 30) {
    return this.ensureLoaded().slice(0, limit);
  }

  clearAlerts() {
    this.alerts = [];
    this.persist();
    return { cleared: true };
  }

  recordAlert({ type = 'info', severity = 'warn', tenantId = null, userId = null, message, dedupeKey = '' } = {}) {
    if (!message) return null;
    const nowMs = Date.now();

    if (dedupeKey) {
      const lastMs = this.recentDedup.get(dedupeKey);
      if (lastMs && nowMs - lastMs < this.cooldownMs) {
        return null;
      }
      this.recentDedup.set(dedupeKey, nowMs);
      if (this.recentDedup.size > 500) {
        const oldest = this.recentDedup.keys().next().value;
        this.recentDedup.delete(oldest);
      }
    }

    const list = this.ensureLoaded();
    const entry = {
      id: crypto.randomUUID().slice(0, 8),
      type,
      severity,
      tenantId,
      userId,
      message: String(message).slice(0, 320),
      timestamp: new Date().toISOString(),
    };

    list.unshift(entry);
    if (list.length > MAX_ALERTS) {
      list.length = MAX_ALERTS;
    }
    this.persist();

    try {
      this.emitAdminEvent?.('admin:alert', entry);
    } catch {
      // Ignore socket emit errors
    }

    if (process.env.ADMIN_ALERT_WHATSAPP !== 'false' && this.notifyAdminWhatsApp) {
      Promise.resolve(this.notifyAdminWhatsApp(entry)).catch(() => {});
    }

    return entry;
  }
}

export const alertService = new AlertService();
