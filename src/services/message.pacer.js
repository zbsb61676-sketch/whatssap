import fs from 'node:fs';
import path from 'node:path';
import dayjs from 'dayjs';
import { getSessionsRoot, ValidationError } from './whatsapp.helpers.js';

const DEFAULT_MIN_DELAY_MS = Number(process.env.WA_SEND_MIN_DELAY_MS ?? 3000);
const DEFAULT_MAX_DELAY_MS = Number(process.env.WA_SEND_MAX_DELAY_MS ?? 8000);
const DEFAULT_QUIET_START = Number(process.env.WA_QUIET_HOURS_START ?? 22);
const DEFAULT_QUIET_END = Number(process.env.WA_QUIET_HOURS_END ?? 7);
const DEFAULT_DAILY_CAP = Number(process.env.WA_DAILY_MESSAGE_CAP ?? 200);
const DEFAULT_DAILY_IMAGE_CAP = Number(process.env.WA_DAILY_IMAGE_CAP ?? 20);
const DEFAULT_QUIET_ENABLED = process.env.WA_QUIET_HOURS_ENABLED !== 'false';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Production safety pacer for WhatsApp sends:
 * - Random delay between consecutive sends per tenant
 * - Quiet hours guard (default 22:00 to 07:00) using dayjs
 * - Per-tenant / per-user persistent daily message and image burst caps
 */
export class MessagePacer {
  constructor(options = {}) {
    this.minDelayMs = options.minDelayMs ?? DEFAULT_MIN_DELAY_MS;
    this.maxDelayMs = options.maxDelayMs ?? DEFAULT_MAX_DELAY_MS;
    this.quietHoursStart = options.quietHoursStart ?? DEFAULT_QUIET_START;
    this.quietHoursEnd = options.quietHoursEnd ?? DEFAULT_QUIET_END;
    this.dailyCap = options.dailyCap ?? DEFAULT_DAILY_CAP;
    this.dailyImageCap = options.dailyImageCap ?? DEFAULT_DAILY_IMAGE_CAP;
    this.enforceQuietHours = options.enforceQuietHours ?? DEFAULT_QUIET_ENABLED;
    this.nowProvider = options.nowProvider ?? (() => dayjs());
    this.randomProvider = options.randomProvider ?? Math.random;
    this.sleepFn = options.sleepFn ?? sleep;
    this.persistUsage = Boolean(options.persistUsage);
    this.sessionsBaseDir = options.sessionsBaseDir ?? process.cwd();
    this.sessionsDirName = options.sessionsDirName ?? (process.env.WA_SESSIONS_DIR || '.wa_sessions');
    this.onStateMutated = options.onStateMutated ?? null;

    this.tenantQueues = new Map();
    this.lastSentAt = new Map();
    this.dailyCounts = new Map();
    this.dailyImageCounts = new Map();

    if (this.persistUsage) {
      this.loadPersistedUsage();
    }
  }

  getUsageFilePath() {
    const root = getSessionsRoot(this.sessionsBaseDir, this.sessionsDirName);
    return { root, filePath: path.resolve(root, 'usage_counters.json') };
  }

  loadPersistedUsage() {
    const { filePath } = this.getUsageFilePath();
    if (!fs.existsSync(filePath)) return;
    try {
      const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      if (parsed?.dailyCounts && typeof parsed.dailyCounts === 'object') {
        for (const [k, v] of Object.entries(parsed.dailyCounts)) {
          if (v && typeof v.date === 'string' && typeof v.count === 'number') {
            this.dailyCounts.set(k, v);
          }
        }
      }
      if (parsed?.dailyImageCounts && typeof parsed.dailyImageCounts === 'object') {
        for (const [k, v] of Object.entries(parsed.dailyImageCounts)) {
          if (v && typeof v.date === 'string' && typeof v.count === 'number') {
            this.dailyImageCounts.set(k, v);
          }
        }
      }
    } catch {
      // Ignore corrupt usage counters file
    }
  }

  savePersistedUsage() {
    if (!this.persistUsage) return;
    try {
      const { root, filePath } = this.getUsageFilePath();
      fs.mkdirSync(root, { recursive: true });
      fs.writeFileSync(
        filePath,
        JSON.stringify(
          {
            dailyCounts: Object.fromEntries(this.dailyCounts),
            dailyImageCounts: Object.fromEntries(this.dailyImageCounts),
          },
          null,
          2
        ),
        'utf8'
      );
      this.onStateMutated?.();
    } catch {
      // Ignore disk write issues
    }
  }

  getNow() {
    return dayjs(this.nowProvider());
  }

  isWithinQuietHours(now = this.getNow()) {
    const hour = now.hour();
    if (this.quietHoursStart === this.quietHoursEnd) return false;
    if (this.quietHoursStart > this.quietHoursEnd) {
      return hour >= this.quietHoursStart || hour < this.quietHoursEnd;
    }
    return hour >= this.quietHoursStart && hour < this.quietHoursEnd;
  }

  getDailyUsage(tenantId, now = this.getNow()) {
    const todayKey = now.format('YYYY-MM-DD');
    const entry = this.dailyCounts.get(tenantId);
    if (!entry || entry.date !== todayKey) {
      return { date: todayKey, count: 0 };
    }
    return entry;
  }

  incrementDailyUsage(tenantId, now = this.getNow()) {
    const usage = this.getDailyUsage(tenantId, now);
    const updated = { date: usage.date, count: usage.count + 1 };
    this.dailyCounts.set(tenantId, updated);
    this.savePersistedUsage();
    return updated;
  }

  getDailyImageUsage(tenantId, now = this.getNow()) {
    const todayKey = now.format('YYYY-MM-DD');
    const entry = this.dailyImageCounts.get(tenantId);
    if (!entry || entry.date !== todayKey) {
      return { date: todayKey, count: 0 };
    }
    return entry;
  }

  reserveImageQuota(tenantId, capOverride = null) {
    const now = this.getNow();
    const effectiveCap =
      capOverride !== null && capOverride !== undefined && Number.isFinite(Number(capOverride))
        ? Math.max(0, Number(capOverride))
        : this.dailyImageCap;
    const usage = this.getDailyImageUsage(tenantId, now);
    if (usage.count >= effectiveCap) {
      throw new ValidationError(
        `Daily AI image limit reached (${usage.count}/${effectiveCap}). Please try again tomorrow or upgrade your plan.`,
        429
      );
    }
    const updated = { date: usage.date, count: usage.count + 1 };
    this.dailyImageCounts.set(tenantId, updated);
    this.savePersistedUsage();
    return updated;
  }

  computeNextDelayMs() {
    const min = Math.max(0, this.minDelayMs);
    const max = Math.max(min, this.maxDelayMs);
    return Math.floor(min + this.randomProvider() * (max - min + 1));
  }

  getTenantStats(tenantId, options = {}) {
    const now = this.getNow();
    const usage = this.getDailyUsage(tenantId, now);
    const imgUsage = this.getDailyImageUsage(tenantId, now);
    const effectiveCap =
      options.dailyCap !== undefined && options.dailyCap !== null && Number.isFinite(Number(options.dailyCap))
        ? Math.max(0, Number(options.dailyCap))
        : this.dailyCap;
    const effectiveImageCap =
      options.dailyImageCap !== undefined &&
      options.dailyImageCap !== null &&
      Number.isFinite(Number(options.dailyImageCap))
        ? Math.max(0, Number(options.dailyImageCap))
        : this.dailyImageCap;

    return {
      dailySent: usage.count,
      dailyCap: effectiveCap,
      remainingToday: Math.max(0, effectiveCap - usage.count),
      dailyImages: imgUsage.count,
      dailyImageCap: effectiveImageCap,
      quietHoursActive: this.isWithinQuietHours(now),
      quietHoursEnforced: this.enforceQuietHours,
      quietHoursWindow: `${String(this.quietHoursStart).padStart(2, '0')}:00-${String(this.quietHoursEnd).padStart(2, '0')}:00`,
      minDelayMs: this.minDelayMs,
      maxDelayMs: this.maxDelayMs,
      date: usage.date,
    };
  }

  clearTenant(tenantId) {
    this.tenantQueues.delete(tenantId);
    this.lastSentAt.delete(tenantId);
    this.dailyCounts.delete(tenantId);
    this.dailyImageCounts.delete(tenantId);
    this.savePersistedUsage();
  }

  /**
   * Queue a send task for a tenant, enforcing quiet hours, per-user daily burst cap,
   * and random pacing delay between sends.
   */
  scheduleSend(tenantId, taskFn, options = {}) {
    const prior = this.tenantQueues.get(tenantId) ?? Promise.resolve();

    const run = prior
      .catch(() => {})
      .then(async () => {
        const now = this.getNow();
        const shouldCheckQuiet = options.skipQuietHours ? false : this.enforceQuietHours;

        if (shouldCheckQuiet && this.isWithinQuietHours(now)) {
          throw new ValidationError(
            `Quiet hours active (${String(this.quietHoursStart).padStart(2, '0')}:00 to ${String(this.quietHoursEnd).padStart(2, '0')}:00). Message blocked to protect your WhatsApp number.`,
            429
          );
        }

        const effectiveCap =
          options.dailyCap !== undefined && options.dailyCap !== null && Number.isFinite(Number(options.dailyCap))
            ? Math.max(0, Number(options.dailyCap))
            : this.dailyCap;

        const usage = this.getDailyUsage(tenantId, now);
        if (usage.count >= effectiveCap) {
          throw new ValidationError(
            `Daily message cap reached (${effectiveCap}/${effectiveCap}). Please try again tomorrow.`,
            429
          );
        }

        const lastSent = this.lastSentAt.get(tenantId);
        if (lastSent !== undefined) {
          const targetDelay = this.computeNextDelayMs();
          const elapsed = Date.now() - lastSent;
          const remaining = targetDelay - elapsed;
          if (remaining > 0) {
            await this.sleepFn(remaining);
          }
        }

        const result = await taskFn();
        this.lastSentAt.set(tenantId, Date.now());
        this.incrementDailyUsage(tenantId, this.getNow());
        return result;
      });

    let settled;
    const cleanup = () => {
      if (this.tenantQueues.get(tenantId) === settled) {
        this.tenantQueues.delete(tenantId);
      }
    };
    settled = run.then(cleanup, cleanup);
    this.tenantQueues.set(tenantId, settled);
    return run;
  }
}
