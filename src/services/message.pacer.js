import dayjs from 'dayjs';
import { ValidationError } from './whatsapp.helpers.js';

const DEFAULT_MIN_DELAY_MS = Number(process.env.WA_SEND_MIN_DELAY_MS ?? 3000);
const DEFAULT_MAX_DELAY_MS = Number(process.env.WA_SEND_MAX_DELAY_MS ?? 8000);
const DEFAULT_QUIET_START = Number(process.env.WA_QUIET_HOURS_START ?? 22);
const DEFAULT_QUIET_END = Number(process.env.WA_QUIET_HOURS_END ?? 7);
const DEFAULT_DAILY_CAP = Number(process.env.WA_DAILY_MESSAGE_CAP ?? 200);
const DEFAULT_QUIET_ENABLED = process.env.WA_QUIET_HOURS_ENABLED !== 'false';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Production safety pacer for WhatsApp sends:
 * - Random 3-8s delay between consecutive sends per tenant
 * - Quiet hours guard (default 22:00 to 07:00) using dayjs
 * - Daily burst cap per tenant using dayjs calendar day keys
 */
export class MessagePacer {
  constructor(options = {}) {
    this.minDelayMs = options.minDelayMs ?? DEFAULT_MIN_DELAY_MS;
    this.maxDelayMs = options.maxDelayMs ?? DEFAULT_MAX_DELAY_MS;
    this.quietHoursStart = options.quietHoursStart ?? DEFAULT_QUIET_START;
    this.quietHoursEnd = options.quietHoursEnd ?? DEFAULT_QUIET_END;
    this.dailyCap = options.dailyCap ?? DEFAULT_DAILY_CAP;
    this.enforceQuietHours = options.enforceQuietHours ?? DEFAULT_QUIET_ENABLED;
    this.nowProvider = options.nowProvider ?? (() => dayjs());
    this.randomProvider = options.randomProvider ?? Math.random;
    this.sleepFn = options.sleepFn ?? sleep;

    this.tenantQueues = new Map();
    this.lastSentAt = new Map();
    this.dailyCounts = new Map();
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
    return updated;
  }

  computeNextDelayMs() {
    const min = Math.max(0, this.minDelayMs);
    const max = Math.max(min, this.maxDelayMs);
    return Math.floor(min + this.randomProvider() * (max - min + 1));
  }

  getTenantStats(tenantId) {
    const now = this.getNow();
    const usage = this.getDailyUsage(tenantId, now);
    return {
      dailySent: usage.count,
      dailyCap: this.dailyCap,
      remainingToday: Math.max(0, this.dailyCap - usage.count),
      quietHoursActive: this.isWithinQuietHours(now),
      quietHoursEnforced: this.enforceQuietHours,
      quietHoursWindow: `${String(this.quietHoursStart).padStart(2, '0')}:00-${String(this.quietHoursEnd).padStart(2, '0')}:00`,
      minDelayMs: this.minDelayMs,
      maxDelayMs: this.maxDelayMs,
      date: usage.date,
    };
  }

  /**
   * Queue a send task for a tenant, enforcing quiet hours, daily burst cap,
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

        const usage = this.getDailyUsage(tenantId, now);
        if (usage.count >= this.dailyCap) {
          throw new ValidationError(
            `Daily message cap reached (${this.dailyCap}/${this.dailyCap}). Please try again tomorrow.`,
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

    this.tenantQueues.set(tenantId, run);
    return run;
  }
}
