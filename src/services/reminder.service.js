import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { sessionSyncStore } from './session.sync.js';
import { getSessionsRoot, sanitizeTenantId, ValidationError } from './whatsapp.helpers.js';

const DEFAULT_TZ_OFFSET_MINUTES = Number(process.env.WA_TZ_OFFSET_MINUTES ?? 330); // Asia/Kolkata +05:30

/**
 * Parse natural time expressions from `/remind <when> <message>` (e.g. `10m call mom`, `2h check build`, `21:30 sleep`).
 */
export const parseReminderInput = (rawArg, options = {}) => {
  const trimmed = String(rawArg ?? '').trim();
  const nowMs = options.nowMs ?? Date.now();
  const tzOffsetMinutes = options.tzOffsetMinutes ?? DEFAULT_TZ_OFFSET_MINUTES;

  if (!trimmed) {
    throw new ValidationError('Usage: /remind <10m | 2h | 1d | HH:MM> <reminder note>');
  }

  // Relative format: e.g. "in 10m ...", "10m ...", "2h ...", "45s ...", "1d ..."
  const relMatch = trimmed.match(/^(?:in\s+)?(\d+)\s*(s|sec|secs|m|min|mins|h|hr|hrs|d|day|days)\b\s*([\s\S]*)$/i);
  if (relMatch) {
    const qty = Number(relMatch[1]);
    const unit = relMatch[2].toLowerCase();
    const note = String(relMatch[3] ?? '').trim();
    if (!note) {
      throw new ValidationError('Please include a reminder message after the duration.');
    }
    if (qty <= 0) {
      throw new ValidationError('Reminder delay must be greater than zero.');
    }

    let multiplierMs = 60 * 1000;
    if (unit.startsWith('s')) multiplierMs = 1000;
    else if (unit.startsWith('h')) multiplierMs = 60 * 60 * 1000;
    else if (unit.startsWith('d')) multiplierMs = 24 * 60 * 60 * 1000;

    return {
      dueAtMs: nowMs + qty * multiplierMs,
      message: note,
      delayLabel: `${qty}${unit[0]}`,
    };
  }

  // Clock time format: e.g. "21:30 Call dad" or "9:15am Submit form" or "8pm Gym"
  const clockMatch = trimmed.match(/^(\d{1,2})(?::(\d{2}))?\s*(am|pm)?\b\s+([\s\S]+)$/i);
  if (clockMatch && (clockMatch[2] !== undefined || clockMatch[3] !== undefined)) {
    let hour = Number(clockMatch[1]);
    const minute = Number(clockMatch[2] ?? 0);
    const meridiem = clockMatch[3]?.toLowerCase() || null;
    const note = String(clockMatch[4] ?? '').trim();

    if (meridiem) {
      if (hour < 1 || hour > 12 || minute > 59) {
        throw new ValidationError('Invalid reminder clock time.');
      }
      if (meridiem === 'pm' && hour < 12) hour += 12;
      if (meridiem === 'am' && hour === 12) hour = 0;
    } else if (hour > 23 || minute > 59) {
      throw new ValidationError('Invalid 24-hour reminder time (use HH:MM).');
    }

    // Compute target timestamp in configured local offset (default IST +05:30)
    const offsetMs = tzOffsetMinutes * 60 * 1000;
    const shiftedNow = new Date(nowMs + offsetMs);
    const targetShifted = new Date(
      Date.UTC(
        shiftedNow.getUTCFullYear(),
        shiftedNow.getUTCMonth(),
        shiftedNow.getUTCDate(),
        hour,
        minute,
        0,
        0
      )
    );
    let dueAtMs = targetShifted.getTime() - offsetMs;
    if (dueAtMs <= nowMs) {
      dueAtMs += 24 * 60 * 60 * 1000; // Roll forward to next day cleanly
    }

    return {
      dueAtMs,
      message: note,
      delayLabel: `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`,
    };
  }

  throw new ValidationError('Could not parse reminder time. Try `/remind 15m check oven` or `/remind 21:30 call mom`.');
};

export class ReminderService {
  constructor(options = {}) {
    this.sessionsBaseDir = options.sessionsBaseDir ?? process.cwd();
    this.sessionsDirName = options.sessionsDirName ?? (process.env.WA_SESSIONS_DIR || '.wa_sessions');
    this.tzOffsetMinutes = options.tzOffsetMinutes ?? DEFAULT_TZ_OFFSET_MINUTES;
    this.tickIntervalMs = options.tickIntervalMs ?? 15000;
    this.onStateMutated =
      options.onStateMutated ??
      (options.sessionsBaseDir || options.sessionsDirName ? null : () => sessionSyncStore.scheduleSync());
    this.onDueHandler = null;
    this.remindersByTenant = new Map();
    this.tickTimer = null;
    this.processingIds = new Set();
  }

  getFilePath(tenantId) {
    const cleanTenantId = sanitizeTenantId(tenantId);
    const root = getSessionsRoot(this.sessionsBaseDir, this.sessionsDirName);
    const dir = path.resolve(root, 'ai_reminders');
    const filePath = path.resolve(dir, `reminders_${cleanTenantId}.json`);
    if (!filePath.startsWith(dir + path.sep)) {
      throw new ValidationError('Unsafe reminder storage path detected');
    }
    return { dir, filePath, cleanTenantId };
  }

  ensureLoaded(tenantId) {
    const { filePath, cleanTenantId } = this.getFilePath(tenantId);
    if (this.remindersByTenant.has(cleanTenantId)) {
      return { cleanTenantId, items: this.remindersByTenant.get(cleanTenantId) };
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

    this.remindersByTenant.set(cleanTenantId, items);
    return { cleanTenantId, items };
  }

  persist(tenantId) {
    const { dir, filePath, cleanTenantId } = this.getFilePath(tenantId);
    const items = (this.remindersByTenant.get(cleanTenantId) ?? []).slice(-100);
    this.remindersByTenant.set(cleanTenantId, items);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(filePath, JSON.stringify(items, null, 2), 'utf8');
    this.onStateMutated?.();
  }

  loadAllFromDisk() {
    const root = getSessionsRoot(this.sessionsBaseDir, this.sessionsDirName);
    const dir = path.resolve(root, 'ai_reminders');
    if (!fs.existsSync(dir)) return;

    for (const file of fs.readdirSync(dir)) {
      if (!file.startsWith('reminders_') || !file.endsWith('.json')) continue;
      const tenantId = file.slice('reminders_'.length, -'.json'.length);
      try {
        this.ensureLoaded(tenantId);
      } catch {
        // Ignore invalid filename
      }
    }
  }

  startScheduler(onDueHandler) {
    this.onDueHandler = onDueHandler;
    this.loadAllFromDisk();
    if (this.tickTimer) clearInterval(this.tickTimer);
    this.tickTimer = setInterval(() => {
      this.processDueReminders().catch(() => {});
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

  createReminder(tenantId, { targetJid, when, dueAtMs, message, kind = 'reminder' }) {
    const { cleanTenantId, items } = this.ensureLoaded(tenantId);
    if (!targetJid) {
      throw new ValidationError('Reminder recipient JID is required');
    }

    let resolvedDue = dueAtMs;
    let resolvedMessage = String(message ?? '').trim();

    if (when && !resolvedDue) {
      const parsed = parseReminderInput(`${when} ${resolvedMessage}`, {
        tzOffsetMinutes: this.tzOffsetMinutes,
      });
      resolvedDue = parsed.dueAtMs;
      resolvedMessage = parsed.message;
    }

    if (!resolvedDue || Number.isNaN(Number(resolvedDue))) {
      throw new ValidationError('Valid dueAtMs or duration/time expression is required');
    }
    if (!resolvedMessage) {
      throw new ValidationError('Reminder message cannot be empty');
    }

    const entry = {
      id: crypto.randomUUID().slice(0, 8),
      tenantId: cleanTenantId,
      targetJid,
      kind: kind === 'followup' ? 'followup' : 'reminder',
      message: resolvedMessage,
      dueAtMs: Number(resolvedDue),
      createdAt: new Date().toISOString(),
      sentAt: null,
      status: 'pending',
    };

    items.push(entry);
    this.persist(cleanTenantId);
    return entry;
  }

  listReminders(tenantId) {
    const { items } = this.ensureLoaded(tenantId);
    return [...items].sort((a, b) => a.dueAtMs - b.dueAtMs);
  }

  cancelReminder(tenantId, reminderId) {
    const { cleanTenantId, items } = this.ensureLoaded(tenantId);
    const target = items.find((r) => r.id === reminderId);
    if (!target) return { id: reminderId, cancelled: false };
    target.status = 'cancelled';
    this.persist(cleanTenantId);
    return { id: reminderId, cancelled: true };
  }

  deleteTenant(tenantId) {
    const { filePath, cleanTenantId } = this.getFilePath(tenantId);
    this.remindersByTenant.delete(cleanTenantId);
    if (fs.existsSync(filePath)) {
      fs.rmSync(filePath, { force: true });
      this.onStateMutated?.();
    }
    return { deleted: true, tenantId: cleanTenantId };
  }

  async processDueReminders(nowMs = Date.now()) {
    this.loadAllFromDisk();
    if (!this.onDueHandler) return [];

    const dispatched = [];
    for (const [tenantId, items] of this.remindersByTenant.entries()) {
      for (const item of items) {
        if (item.status !== 'pending' || item.dueAtMs > nowMs) continue;
        if (this.processingIds.has(item.id)) continue;

        this.processingIds.add(item.id);
        try {
          const ok = await this.onDueHandler(item);
          if (ok !== false) {
            item.status = 'sent';
            item.sentAt = new Date().toISOString();
            this.persist(tenantId);
            dispatched.push(item);
          }
        } catch {
          // Leave pending for retry on next tick
        } finally {
          this.processingIds.delete(item.id);
        }
      }
    }
    return dispatched;
  }
}

export const reminderService = new ReminderService();
