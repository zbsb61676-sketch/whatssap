import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { sessionSyncStore } from './session.sync.js';
import {
  assertDirectChatJid,
  cleanPhoneNumber,
  getSessionsRoot,
  isBlockedGroupOrBroadcastJid,
  sanitizeTenantId,
  toWhatsAppChatId,
  ValidationError,
} from './whatsapp.helpers.js';

/**
 * Parse lines of `phone` or `phone,name` (or `phone | name`) into validated direct 1-on-1 recipients.
 * Strictly blocks any WhatsApp group, broadcast, or newsletter IDs.
 */
export const parseCampaignRecipients = (rawInput, maxRecipients = 500) => {
  const lines = Array.isArray(rawInput)
    ? rawInput
    : String(rawInput ?? '')
        .split(/\r?\n+/)
        .map((l) => l.trim())
        .filter(Boolean);

  const seenPhones = new Set();
  const recipients = [];

  for (const line of lines) {
    let rawPhone = '';
    let name = '';
    if (typeof line === 'object' && line !== null) {
      rawPhone = String(line.phone || '').trim();
      name = String(line.name || '').trim();
    } else {
      const parts = String(line).split(/[,\t|;]+/).map((p) => p.trim());
      rawPhone = parts[0] || '';
      name = parts.slice(1).join(' ').trim();
    }

    if (!rawPhone) continue;
    if (isBlockedGroupOrBroadcastJid(rawPhone)) {
      throw new ValidationError('Campaigns only support 1-on-1 numbers; WhatsApp groups/broadcasts are blocked.', 403);
    }

    const phone = cleanPhoneNumber(rawPhone);
    const chatId = assertDirectChatJid(toWhatsAppChatId(phone));
    if (seenPhones.has(phone)) continue;
    seenPhones.add(phone);
    recipients.push({
      phone,
      chatId,
      name: name.slice(0, 60) || '',
    });

    if (recipients.length > maxRecipients) {
      throw new ValidationError(
        `Campaign exceeds your plan limit of ${maxRecipients} recipients per campaign.`,
        403
      );
    }
  }

  if (recipients.length === 0) {
    throw new ValidationError('Provide at least one valid phone number (one per line, optionally "phone, name").');
  }

  return recipients;
};

export const renderCampaignMessage = (template, recipient = {}) => {
  const cleanName = recipient.name || recipient.phone || 'there';
  return String(template ?? '')
    .replace(/\{\{\s*name\s*\}\}|\{\s*name\s*\}/gi, cleanName)
    .replace(/\{\{\s*phone\s*\}\}|\{\s*phone\s*\}/gi, recipient.phone || '');
};

export class CampaignService {
  constructor(options = {}) {
    this.sessionsBaseDir = options.sessionsBaseDir ?? process.cwd();
    this.sessionsDirName = options.sessionsDirName ?? (process.env.WA_SESSIONS_DIR || '.wa_sessions');
    this.tickIntervalMs = options.tickIntervalMs ?? 8000;
    this.onStateMutated =
      options.onStateMutated ??
      (options.sessionsBaseDir || options.sessionsDirName ? null : () => sessionSyncStore.scheduleSync());
    this.campaignsByTenant = new Map();
    this.runningIds = new Set();
    this.tickTimer = null;
    this.onSendRecipient = null;
    this.onCampaignUpdate = null;
  }

  getFilePath(tenantId) {
    const cleanTenantId = sanitizeTenantId(tenantId);
    const root = getSessionsRoot(this.sessionsBaseDir, this.sessionsDirName);
    const dir = path.resolve(root, 'ai_campaigns');
    const filePath = path.resolve(dir, `campaigns_${cleanTenantId}.json`);
    if (!filePath.startsWith(dir + path.sep)) {
      throw new ValidationError('Unsafe campaign storage path detected');
    }
    return { dir, filePath, cleanTenantId };
  }

  ensureLoaded(tenantId) {
    const { filePath, cleanTenantId } = this.getFilePath(tenantId);
    if (this.campaignsByTenant.has(cleanTenantId)) {
      return { cleanTenantId, items: this.campaignsByTenant.get(cleanTenantId) };
    }
    let items = [];
    if (fs.existsSync(filePath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
        if (Array.isArray(parsed)) items = parsed;
      } catch {
        items = [];
      }
    }
    this.campaignsByTenant.set(cleanTenantId, items);
    return { cleanTenantId, items };
  }

  persist(tenantId) {
    const { dir, filePath, cleanTenantId } = this.getFilePath(tenantId);
    const items = (this.campaignsByTenant.get(cleanTenantId) ?? []).slice(-40);
    this.campaignsByTenant.set(cleanTenantId, items);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(filePath, JSON.stringify(items, null, 2), 'utf8');
    this.onStateMutated?.();
  }

  loadAllFromDisk() {
    const root = getSessionsRoot(this.sessionsBaseDir, this.sessionsDirName);
    const dir = path.resolve(root, 'ai_campaigns');
    if (!fs.existsSync(dir)) return;
    for (const file of fs.readdirSync(dir)) {
      if (!file.startsWith('campaigns_') || !file.endsWith('.json')) continue;
      const tid = file.slice('campaigns_'.length, -'.json'.length);
      try {
        this.ensureLoaded(tid);
      } catch {
        // Ignore invalid filename
      }
    }
  }

  startScheduler({ onSendRecipient, onCampaignUpdate } = {}) {
    this.onSendRecipient = onSendRecipient ?? this.onSendRecipient;
    this.onCampaignUpdate = onCampaignUpdate ?? this.onCampaignUpdate;
    this.loadAllFromDisk();
    if (this.tickTimer) clearInterval(this.tickTimer);
    this.tickTimer = setInterval(() => {
      this.processDueCampaigns().catch(() => {});
    }, this.tickIntervalMs);
    if (typeof this.tickTimer.unref === 'function') {
      this.tickTimer.unref();
    }
  }

  stopScheduler() {
    if (this.tickTimer) {
      clearInterval(this.tickTimer);
      this.tickTimer = null;
    }
  }

  toPublicCampaign(c) {
    const repliedCount = Array.isArray(c.repliedPhones) ? c.repliedPhones.length : Number(c.repliedCount || 0);
    const replyRatePct = c.sentCount > 0 ? Math.round((repliedCount / c.sentCount) * 100) : 0;
    return {
      id: c.id,
      tenantId: c.tenantId,
      name: c.name,
      message: c.message,
      status: c.status,
      totalRecipients: c.recipients.length,
      sentCount: c.sentCount,
      failedCount: c.failedCount,
      repliedCount,
      replyRatePct,
      cursor: c.cursor,
      scheduledAtMs: c.scheduledAtMs,
      lastError: c.lastError || null,
      createdAt: c.createdAt,
      updatedAt: c.updatedAt,
      completedAt: c.completedAt || null,
    };
  }

  recordRecipientReply(tenantId, senderJid) {
    const cleanPhone = String(senderJid ?? '').replace(/@.*/, '').replace(/\D/g, '');
    if (!cleanPhone) return 0;
    const { cleanTenantId, items } = this.ensureLoaded(tenantId);
    const cutoffMs = Date.now() - 7 * 86400 * 1000;
    let updated = 0;

    for (const c of items) {
      if (Date.parse(c.createdAt || '') < cutoffMs) continue;
      if (!Array.isArray(c.repliedPhones)) c.repliedPhones = [];
      if (c.repliedPhones.includes(cleanPhone)) continue;
      const sentSlice = c.recipients.slice(0, c.cursor);
      const matched = sentSlice.some((r) => r.phone === cleanPhone || r.chatId === senderJid);
      if (matched) {
        c.repliedPhones.push(cleanPhone);
        c.updatedAt = new Date().toISOString();
        updated += 1;
        this.onCampaignUpdate?.(cleanTenantId, this.toPublicCampaign(c));
      }
    }
    if (updated > 0) this.persist(cleanTenantId);
    return updated;
  }

  listCampaigns(tenantId) {
    const { items } = this.ensureLoaded(tenantId);
    return [...items].reverse().map((c) => this.toPublicCampaign(c));
  }

  createCampaign(tenantId, { name, message, recipients, scheduledAt, maxRecipients = 500 } = {}) {
    const { cleanTenantId, items } = this.ensureLoaded(tenantId);
    const cleanName = String(name ?? '').trim().slice(0, 64) || `Campaign ${items.length + 1}`;
    const cleanMessage = String(message ?? '').trim();
    if (!cleanMessage) {
      throw new ValidationError('Campaign message cannot be empty.');
    }

    const parsedRecipients = parseCampaignRecipients(recipients, maxRecipients);
    let scheduledAtMs = Date.now();
    if (scheduledAt) {
      const parsedMs = typeof scheduledAt === 'number' ? scheduledAt : Date.parse(String(scheduledAt));
      if (!Number.isFinite(parsedMs)) {
        throw new ValidationError('Invalid scheduled time.');
      }
      scheduledAtMs = parsedMs;
    }

    const now = new Date().toISOString();
    const campaign = {
      id: crypto.randomUUID().slice(0, 8),
      tenantId: cleanTenantId,
      name: cleanName,
      message: cleanMessage,
      recipients: parsedRecipients,
      cursor: 0,
      sentCount: 0,
      failedCount: 0,
      status: scheduledAtMs > Date.now() + 2000 ? 'scheduled' : 'running',
      scheduledAtMs,
      lastError: null,
      createdAt: now,
      updatedAt: now,
      completedAt: null,
    };

    items.push(campaign);
    this.persist(cleanTenantId);
    return this.toPublicCampaign(campaign);
  }

  pauseCampaign(tenantId, campaignId) {
    const { cleanTenantId, items } = this.ensureLoaded(tenantId);
    const c = items.find((item) => item.id === campaignId);
    if (!c) throw new ValidationError('Campaign not found', 404);
    if (c.status === 'completed' || c.status === 'cancelled') {
      return this.toPublicCampaign(c);
    }
    c.status = 'paused';
    c.updatedAt = new Date().toISOString();
    this.persist(cleanTenantId);
    return this.toPublicCampaign(c);
  }

  resumeCampaign(tenantId, campaignId) {
    const { cleanTenantId, items } = this.ensureLoaded(tenantId);
    const c = items.find((item) => item.id === campaignId);
    if (!c) throw new ValidationError('Campaign not found', 404);
    if (c.status === 'completed' || c.status === 'cancelled') {
      throw new ValidationError(`Cannot resume a ${c.status} campaign.`, 400);
    }
    c.status = 'running';
    c.lastError = null;
    c.scheduledAtMs = Math.min(c.scheduledAtMs, Date.now());
    c.updatedAt = new Date().toISOString();
    this.persist(cleanTenantId);
    return this.toPublicCampaign(c);
  }

  deleteCampaign(tenantId, campaignId) {
    const { cleanTenantId, items } = this.ensureLoaded(tenantId);
    const idx = items.findIndex((item) => item.id === campaignId);
    if (idx === -1) return { deleted: false, id: campaignId };
    items[idx].status = 'cancelled';
    items.splice(idx, 1);
    this.persist(cleanTenantId);
    return { deleted: true, id: campaignId };
  }

  deleteTenant(tenantId) {
    const { filePath, cleanTenantId } = this.getFilePath(tenantId);
    this.campaignsByTenant.delete(cleanTenantId);
    if (fs.existsSync(filePath)) {
      fs.rmSync(filePath, { force: true });
      this.onStateMutated?.();
    }
    return { deleted: true, tenantId: cleanTenantId };
  }

  async runSingleCampaignStep(campaign) {
    if (!this.onSendRecipient) return null;
    if (this.runningIds.has(campaign.id)) return null;
    this.runningIds.add(campaign.id);

    try {
      while (campaign.status === 'running' && campaign.cursor < campaign.recipients.length) {
        const recipient = campaign.recipients[campaign.cursor];
        const bodyText = renderCampaignMessage(campaign.message, recipient);

        try {
          await this.onSendRecipient(campaign.tenantId, {
            phone: recipient.phone,
            message: bodyText,
            skipQuietHours: false,
          });
          campaign.sentCount += 1;
          campaign.cursor += 1;
          campaign.lastError = null;
          campaign.updatedAt = new Date().toISOString();
          this.persist(campaign.tenantId);
          this.onCampaignUpdate?.(campaign.tenantId, this.toPublicCampaign(campaign));
        } catch (err) {
          const code = err?.statusCode;
          // Pause gracefully on quiet-hours / daily cap / disconnected so user can resume later without data loss
          if (code === 429 || code === 409 || code === 403) {
            campaign.status = 'paused';
            campaign.lastError = err?.message || 'Paused by safety pacer';
            campaign.updatedAt = new Date().toISOString();
            this.persist(campaign.tenantId);
            this.onCampaignUpdate?.(campaign.tenantId, this.toPublicCampaign(campaign));
            return this.toPublicCampaign(campaign);
          }

          campaign.failedCount += 1;
          campaign.cursor += 1;
          campaign.lastError = err?.message || 'Send failed';
          campaign.updatedAt = new Date().toISOString();
          this.persist(campaign.tenantId);
          this.onCampaignUpdate?.(campaign.tenantId, this.toPublicCampaign(campaign));
        }
      }

      if (campaign.status === 'running' && campaign.cursor >= campaign.recipients.length) {
        campaign.status = 'completed';
        campaign.completedAt = new Date().toISOString();
        campaign.updatedAt = campaign.completedAt;
        this.persist(campaign.tenantId);
        this.onCampaignUpdate?.(campaign.tenantId, this.toPublicCampaign(campaign));
      }
      return this.toPublicCampaign(campaign);
    } finally {
      this.runningIds.delete(campaign.id);
    }
  }

  async processDueCampaigns(nowMs = Date.now()) {
    this.loadAllFromDisk();
    const processed = [];

    for (const [, items] of this.campaignsByTenant.entries()) {
      for (const c of items) {
        if (c.status === 'scheduled' && c.scheduledAtMs <= nowMs) {
          c.status = 'running';
          c.updatedAt = new Date().toISOString();
          this.persist(c.tenantId);
        }
        if (c.status === 'running' && c.cursor < c.recipients.length) {
          const out = await this.runSingleCampaignStep(c);
          if (out) processed.push(out);
        }
      }
    }
    return processed;
  }
}

export const campaignService = new CampaignService();
