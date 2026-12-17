import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { sessionSyncStore } from './session.sync.js';
import { getSessionsRoot, sanitizeTenantId, ValidationError } from './whatsapp.helpers.js';

const DEFAULT_ATTRIBUTION_RULES = [
  { pattern: /\b(ig|insta|instagram|reel|reels)\b/i, source: 'Instagram' },
  { pattern: /\b(fb|facebook|meta\s*ad)\b/i, source: 'Facebook Ad' },
  { pattern: /\b(google|gmb|maps|search)\b/i, source: 'Google' },
  { pattern: /\b(yt|youtube|shorts)\b/i, source: 'YouTube' },
  { pattern: /\b(website|widget|web)\b/i, source: 'Website' },
];

/**
 * Validate an external webhook URL (HTTPS required, blocks localhost/private IPs).
 */
export const isSafeHttpsWebhookUrl = (rawUrl) => {
  try {
    const parsed = new URL(String(rawUrl ?? '').trim());
    if (parsed.protocol !== 'https:') return false;
    const host = parsed.hostname.toLowerCase();
    if (
      host === 'localhost' ||
      host === '127.0.0.1' ||
      host === '::1' ||
      host.startsWith('10.') ||
      host.startsWith('192.168.') ||
      /^172\.(1[6-9]|2\d|3[01])\./.test(host) ||
      host.endsWith('.internal')
    ) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
};

/**
 * Parse custom attribution rules (`keyword=Source Name` per line) and detect source from message text.
 */
export const detectLeadSource = (text = '', customRulesText = '') => {
  const input = String(text ?? '').trim();
  if (!input) return '';

  const lines = String(customRulesText ?? '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  for (const line of lines) {
    const sepIdx = line.indexOf('=') !== -1 ? line.indexOf('=') : line.indexOf(':');
    if (sepIdx <= 0) continue;
    const keyword = line.slice(0, sepIdx).trim().toLowerCase();
    const label = line.slice(sepIdx + 1).trim().slice(0, 40);
    if (keyword && label && input.toLowerCase().includes(keyword)) {
      return label;
    }
  }

  for (const rule of DEFAULT_ATTRIBUTION_RULES) {
    if (rule.pattern.test(input)) {
      return rule.source;
    }
  }
  return '';
};

/**
 * Parse numeric price from catalog price strings like "₹499", "Rs. 1,200", "250".
 */
export const parsePriceAmount = (priceStr = '') => {
  const cleaned = String(priceStr ?? '').replace(/,/g, '');
  const match = cleaned.match(/(\d+(?:\.\d{1,2})?)/);
  return match ? Number(match[1]) : 0;
};

/**
 * Build a crisp 3-bullet extractive handoff summary from recent chat messages.
 */
export const buildExtractiveHandoffSummary = ({ pushName = '', jid = '', messages = [], reason = '' } = {}) => {
  const recent = Array.isArray(messages) ? messages.slice(-6) : [];
  const userMsgs = recent.filter((m) => m.role === 'user').map((m) => String(m.content || '').trim()).filter(Boolean);
  const lastUser = userMsgs[userMsgs.length - 1] || 'No recent message';
  const firstUser = userMsgs[0] || lastUser;
  const who = pushName || jid || 'Customer';

  const bullets = [
    `• *Customer:* ${who} (${jid})`,
    `• *Trigger:* ${reason || 'Human takeover'}`,
    `• *Topic:* ${firstUser.slice(0, 110)}`,
  ];
  if (lastUser !== firstUser) {
    bullets.push(`• *Latest msg:* ${lastUser.slice(0, 120)}`);
  }
  return `🤝 *Smart Handoff Summary*\n${bullets.join('\n')}`;
};

export class GrowthService {
  constructor(options = {}) {
    this.sessionsBaseDir = options.sessionsBaseDir ?? process.cwd();
    this.sessionsDirName = options.sessionsDirName ?? (process.env.WA_SESSIONS_DIR || '.wa_sessions');
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.onStateMutated =
      options.onStateMutated ??
      (options.sessionsBaseDir || options.sessionsDirName ? null : () => sessionSyncStore.scheduleSync());
    this.byTenant = new Map();
    this.sendMessageFn = null;
    this.getConfigFn = null;
    this.getDashboardFn = null;
    this.ticker = null;
  }

  bindRuntime({ sendMessageFn, getConfigFn, getDashboardFn } = {}) {
    if (sendMessageFn) this.sendMessageFn = sendMessageFn;
    if (getConfigFn) this.getConfigFn = getConfigFn;
    if (getDashboardFn) this.getDashboardFn = getDashboardFn;
  }

  getFilePath(tenantId) {
    const cleanTenantId = sanitizeTenantId(tenantId);
    const root = getSessionsRoot(this.sessionsBaseDir, this.sessionsDirName);
    const dir = path.resolve(root, 'ai_growth');
    const filePath = path.resolve(dir, `growth_${cleanTenantId}.json`);
    if (!filePath.startsWith(dir + path.sep)) {
      throw new ValidationError('Unsafe growth storage path detected');
    }
    return { dir, filePath, cleanTenantId };
  }

  ensureLoaded(tenantId) {
    const { filePath, cleanTenantId } = this.getFilePath(tenantId);
    if (this.byTenant.has(cleanTenantId)) {
      return { cleanTenantId, state: this.byTenant.get(cleanTenantId) };
    }
    let state = {
      carts: {},
      reviews: {},
      nudges: {},
      feeReminders: [],
    };
    if (fs.existsSync(filePath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
        if (parsed && typeof parsed === 'object') {
          state = {
            carts: parsed.carts && typeof parsed.carts === 'object' ? parsed.carts : {},
            reviews: parsed.reviews && typeof parsed.reviews === 'object' ? parsed.reviews : {},
            nudges: parsed.nudges && typeof parsed.nudges === 'object' ? parsed.nudges : {},
            feeReminders: Array.isArray(parsed.feeReminders) ? parsed.feeReminders : [],
          };
        }
      } catch {
        // Keep clean defaults on parse error
      }
    }
    this.byTenant.set(cleanTenantId, state);
    return { cleanTenantId, state };
  }

  persist(tenantId) {
    const { dir, filePath, cleanTenantId } = this.getFilePath(tenantId);
    const state = this.byTenant.get(cleanTenantId);
    if (!state) return;
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(filePath, JSON.stringify(state, null, 2), 'utf8');
    this.onStateMutated?.();
  }

  // ==================== 1. Google Sheets Lead Sync ====================

  async syncLeadToGoogleSheets(webhookUrl, payload = {}) {
    const url = String(webhookUrl ?? '').trim();
    if (!url || !isSafeHttpsWebhookUrl(url) || typeof this.fetchImpl !== 'function') {
      return { synced: false, reason: 'invalid_or_missing_url' };
    }
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 5000);
      const res = await this.fetchImpl(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          event: 'lead_upsert',
          syncedAt: new Date().toISOString(),
          ...payload,
        }),
        signal: controller.signal,
      });
      clearTimeout(timer);
      return { synced: res.ok, status: res.status };
    } catch (err) {
      return { synced: false, error: err?.message || 'request_failed' };
    }
  }

  // ==================== 4. Interactive Order Cart ====================

  handleCartMessage(tenantId, jid, text, products = [], config = {}) {
    if (!config.cartEnabled || !Array.isArray(products) || products.length === 0) {
      return null;
    }
    const raw = String(text ?? '').trim();
    const lower = raw.toLowerCase();
    const { cleanTenantId, state } = this.ensureLoaded(tenantId);
    const cart = Array.isArray(state.carts[jid]) ? state.carts[jid] : [];

    // 1. Show numbered menu
    if (/^(menu|catalog|catalogue|products|items|shop)$/i.test(lower)) {
      const lines = products.slice(0, 20).map((p, idx) => `${idx + 1}. *${p.name}* — ${p.price}`);
      return {
        handled: true,
        replyText: [
          '🛍️ *Our Catalog:*',
          ...lines,
          '',
          'Reply with item number(s) like *1* or *1, 2* or *1x2* to add to your cart.',
          'Reply *cart* to view or *checkout* to order.',
        ].join('\n'),
      };
    }

    // 2. Clear cart
    if (/^(clear\s*cart|empty\s*cart|reset\s*cart)$/i.test(lower)) {
      state.carts[jid] = [];
      this.persist(cleanTenantId);
      return { handled: true, replyText: '🗑️ Your cart has been cleared. Reply *menu* to browse products.' };
    }

    // 3. View cart
    if (/^(cart|my\s*cart|view\s*cart)$/i.test(lower)) {
      if (cart.length === 0) {
        return { handled: true, replyText: '🛒 Your cart is empty. Reply *menu* to see our products.' };
      }
      return { handled: true, replyText: this.formatCartSummary(cart, false) };
    }

    // 4. Checkout
    if (/^(checkout|order\s*now|buy\s*now|place\s*order|confirm\s*order)$/i.test(lower)) {
      if (cart.length === 0) {
        return { handled: true, replyText: '🛒 Your cart is empty! Reply *menu* first to add items.' };
      }
      const total = cart.reduce((sum, item) => sum + parsePriceAmount(item.price) * item.qty, 0);
      const summary = this.formatCartSummary(cart, true);
      let paymentLine = '';
      if (config.upiId && total > 0) {
        const upiUrl = `upi://pay?pa=${encodeURIComponent(config.upiId)}&pn=${encodeURIComponent(config.merchantName || 'Store')}&am=${total.toFixed(2)}&cu=INR`;
        paymentLine = `\n\n💳 *Pay ₹${total.toFixed(2)} via UPI:*\n${upiUrl}\nReply with your payment screenshot or UTR once paid!`;
      }
      state.carts[jid] = [];
      this.persist(cleanTenantId);
      return {
        handled: true,
        checkedOut: true,
        totalAmount: total,
        replyText: `${summary}${paymentLine}`,
      };
    }

    // 5. Add item(s) by number: e.g. "1", "1, 2", "add 2", "1x3", "2 x 2"
    if (/^(?:add\s+)?(\d+(?:\s*[x×*]\s*\d+)?)(?:\s*,\s*\d+(?:\s*[x×*]\s*\d+)?)*$/i.test(lower)) {
      const tokens = lower.replace(/^add\s+/i, '').split(',').map((t) => t.trim());
      const added = [];
      for (const token of tokens) {
        const m = token.match(/^(\d+)(?:\s*[x×*]\s*(\d+))?$/);
        if (!m) continue;
        const idx = Number(m[1]) - 1;
        const qty = Math.min(20, Math.max(1, Number(m[2] || 1)));
        const prod = products[idx];
        if (!prod) continue;
        const existing = cart.find((c) => c.id === prod.id);
        if (existing) existing.qty += qty;
        else cart.push({ id: prod.id, name: prod.name, price: prod.price, qty });
        added.push(`${prod.name} ×${qty}`);
      }
      if (added.length > 0) {
        state.carts[jid] = cart;
        this.persist(cleanTenantId);
        return {
          handled: true,
          replyText: `✅ Added: *${added.join(', ')}*\n\n${this.formatCartSummary(cart, false)}`,
        };
      }
    }

    return null;
  }

  formatCartSummary(cart = [], isCheckout = false) {
    let total = 0;
    const lines = cart.map((item, i) => {
      const unit = parsePriceAmount(item.price);
      const sub = unit * item.qty;
      total += sub;
      return `${i + 1}. ${item.name} ×${item.qty} — ₹${sub.toFixed(2)}`;
    });
    const header = isCheckout ? '🧾 *Order Confirmed — Summary:*' : '🛒 *Your Cart:*';
    const footer = isCheckout
      ? `\n*Total Payable: ₹${total.toFixed(2)}*`
      : `\n*Total: ₹${total.toFixed(2)}*\nReply *checkout* to place order, or *clear cart* to reset.`;
    return `${header}\n${lines.join('\n')}${footer}`;
  }

  // ==================== 5. Auto Google-Review Collector ====================

  scheduleReviewRequest(tenantId, jid, { delayHours = 0, googleReviewUrl = '' } = {}) {
    if (!googleReviewUrl) return null;
    const { cleanTenantId, state } = this.ensureLoaded(tenantId);
    const existing = state.reviews[jid];
    if (existing && (existing.status === 'sent' || existing.status === 'rated')) {
      return existing;
    }
    const dueAtMs = Date.now() + Math.max(0, Number(delayHours) || 0) * 3600 * 1000;
    const entry = {
      jid,
      status: 'pending_send',
      dueAtMs,
      googleReviewUrl,
      createdAt: new Date().toISOString(),
    };
    state.reviews[jid] = entry;
    this.persist(cleanTenantId);
    return entry;
  }

  handleReviewRatingReply(tenantId, jid, text, googleReviewUrl = '') {
    const { cleanTenantId, state } = this.ensureLoaded(tenantId);
    const entry = state.reviews[jid];
    if (!entry || entry.status !== 'awaiting_rating') return null;
    const m = String(text ?? '').trim().match(/^([1-5])(?:\s*(?:star|stars|\/5))?$/i);
    if (!m) return null;

    const rating = Number(m[1]);
    entry.status = 'rated';
    entry.rating = rating;
    entry.ratedAt = new Date().toISOString();
    this.persist(cleanTenantId);

    const url = entry.googleReviewUrl || googleReviewUrl;
    if (rating >= 4 && url) {
      return {
        handled: true,
        rating,
        replyText: `Thank you so much for the ${rating}⭐ rating! 🙏 It would mean a lot if you could share a quick Google review here:\n${url}`,
      };
    }
    return {
      handled: true,
      rating,
      lowRating: true,
      replyText: `Thank you for your honest ${rating}/5 feedback! 🙏 Our team has been notified and will reach out shortly to make things right.`,
    };
  }

  async processDueReviews(nowMs = Date.now()) {
    if (!this.sendMessageFn) return 0;
    let sentCount = 0;
    for (const [tenantId, state] of this.byTenant.entries()) {
      const cfg = this.getConfigFn ? this.getConfigFn(tenantId) : null;
      if (!cfg?.reviewCollectorEnabled || !cfg?.googleReviewUrl) continue;
      let dirty = false;
      for (const [jid, entry] of Object.entries(state.reviews || {})) {
        if (entry.status === 'pending_send' && entry.dueAtMs <= nowMs) {
          try {
            await this.sendMessageFn(tenantId, {
              phone: jid,
              message: '🙏 Thank you for choosing us! How was your experience? Please reply with a rating from *1 to 5*.',
            });
            entry.status = 'awaiting_rating';
            entry.sentAt = new Date().toISOString();
            dirty = true;
            sentCount += 1;
          } catch {
            // Will retry on next tick
          }
        }
      }
      if (dirty) this.persist(tenantId);
    }
    return sentCount;
  }

  // ==================== 3. Smart Unanswered-Lead Nudge ====================

  trackNudgeCandidate(tenantId, jid, { fromCustomer = false } = {}) {
    const { cleanTenantId, state } = this.ensureLoaded(tenantId);
    const existing = state.nudges[jid] || { jid, nudgedAt: null };
    if (fromCustomer) {
      existing.lastCustomerAt = Date.now();
      existing.nudgedAt = null; // Customer replied, reset nudge cycle
    } else {
      existing.lastBotAt = Date.now();
    }
    state.nudges[jid] = existing;
    this.persist(cleanTenantId);
  }

  async processDueNudges(nowMs = Date.now()) {
    if (!this.sendMessageFn || !this.getConfigFn) return 0;
    let sentCount = 0;
    for (const [tenantId, state] of this.byTenant.entries()) {
      const cfg = this.getConfigFn(tenantId);
      if (!cfg?.autoNudgeEnabled) continue;
      const delayMs = Math.min(48, Math.max(1, Number(cfg.autoNudgeHours) || 3)) * 3600 * 1000;
      const nudgeText =
        String(cfg.autoNudgeMessage || '').trim() ||
        'Hi! Just checking in—let us know if you have any questions or would like to proceed. 😊';
      let dirty = false;
      for (const [jid, item] of Object.entries(state.nudges || {})) {
        if (item.nudgedAt || !item.lastBotAt) continue;
        if (item.lastCustomerAt && item.lastCustomerAt > item.lastBotAt) continue;
        if (nowMs - item.lastBotAt >= delayMs) {
          try {
            await this.sendMessageFn(tenantId, { phone: jid, message: nudgeText });
            item.nudgedAt = new Date().toISOString();
            dirty = true;
            sentCount += 1;
          } catch {
            // Skip until next tick
          }
        }
      }
      if (dirty) this.persist(tenantId);
    }
    return sentCount;
  }

  // ==================== 6. Fee / Renewal Reminder Scheduler ====================

  listFeeReminders(tenantId) {
    return [...this.ensureLoaded(tenantId).state.feeReminders].sort((a, b) =>
      String(a.dueDate).localeCompare(String(b.dueDate))
    );
  }

  createFeeReminder(tenantId, { customerName = '', phone = '', amount = '', dueDate = '', note = '' } = {}) {
    const cleanPhone = String(phone ?? '').replace(/\D/g, '');
    const cleanDue = String(dueDate ?? '').trim();
    if (!cleanPhone || cleanPhone.length < 10) throw new ValidationError('Valid phone number is required.');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(cleanDue)) throw new ValidationError('Due date must be YYYY-MM-DD.');

    const { cleanTenantId, state } = this.ensureLoaded(tenantId);
    const entry = {
      id: crypto.randomUUID().slice(0, 8),
      customerName: String(customerName ?? '').trim().slice(0, 80) || cleanPhone,
      phone: cleanPhone,
      amount: String(amount ?? '').trim().slice(0, 32),
      dueDate: cleanDue,
      note: String(note ?? '').trim().slice(0, 160),
      status: 'pending',
      remindedBeforeAt: null,
      remindedDueAt: null,
      createdAt: new Date().toISOString(),
    };
    state.feeReminders.push(entry);
    this.persist(cleanTenantId);
    return entry;
  }

  markFeeReminderPaid(tenantId, reminderId) {
    const { cleanTenantId, state } = this.ensureLoaded(tenantId);
    const item = state.feeReminders.find((r) => r.id === reminderId);
    if (!item) throw new ValidationError('Fee reminder not found.', 404);
    item.status = 'paid';
    item.paidAt = new Date().toISOString();
    this.persist(cleanTenantId);
    return item;
  }

  deleteFeeReminder(tenantId, reminderId) {
    const { cleanTenantId, state } = this.ensureLoaded(tenantId);
    const next = state.feeReminders.filter((r) => r.id !== reminderId);
    const deleted = next.length !== state.feeReminders.length;
    state.feeReminders = next;
    if (deleted) this.persist(cleanTenantId);
    return { id: reminderId, deleted };
  }

  async processDueFeeReminders(nowMs = Date.now()) {
    if (!this.sendMessageFn) return 0;
    const todayStr = new Date(nowMs + 330 * 60 * 1000).toISOString().slice(0, 10);
    const plus3Str = new Date(nowMs + (330 + 3 * 1440) * 60 * 1000).toISOString().slice(0, 10);
    let sentCount = 0;

    for (const [tenantId, state] of this.byTenant.entries()) {
      let dirty = false;
      for (const item of state.feeReminders || []) {
        if (item.status === 'paid') continue;
        const amtText = item.amount ? ` of *₹${item.amount}*` : '';
        const noteText = item.note ? ` (${item.note})` : '';
        if (!item.remindedDueAt && item.dueDate <= todayStr) {
          try {
            await this.sendMessageFn(tenantId, {
              phone: item.phone,
              message: `⏰ *Payment Due Today:* Hi ${item.customerName}, your fee/renewal${amtText}${noteText} is due today (${item.dueDate}). Please pay at your earliest convenience.`,
            });
            item.remindedDueAt = new Date().toISOString();
            item.status = 'reminded_due';
            dirty = true;
            sentCount += 1;
          } catch {}
        } else if (!item.remindedBeforeAt && item.dueDate <= plus3Str && item.dueDate > todayStr) {
          try {
            await this.sendMessageFn(tenantId, {
              phone: item.phone,
              message: `📅 *Upcoming Renewal Reminder:* Hi ${item.customerName}, your fee/renewal${amtText}${noteText} is due on *${item.dueDate}*.`,
            });
            item.remindedBeforeAt = new Date().toISOString();
            item.status = 'reminded_before';
            dirty = true;
            sentCount += 1;
          } catch {}
        }
      }
      if (dirty) this.persist(tenantId);
    }
    return sentCount;
  }

  startScheduler(intervalMs = 60000) {
    if (this.ticker) return;
    this.ticker = setInterval(() => {
      this.processDueReviews().catch(() => {});
      this.processDueNudges().catch(() => {});
      this.processDueFeeReminders().catch(() => {});
    }, intervalMs);
    this.ticker.unref?.();
  }

  stopScheduler() {
    if (this.ticker) {
      clearInterval(this.ticker);
      this.ticker = null;
    }
  }
}

export const growthService = new GrowthService();
