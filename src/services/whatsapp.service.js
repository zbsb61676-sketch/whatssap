import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import dayjs from 'dayjs';
import { HttpsProxyAgent } from 'https-proxy-agent';
import pino from 'pino';
import qrcode from 'qrcode';
import { SocksProxyAgent } from 'socks-proxy-agent';
import makeWASocket, {
  Browsers,
  DEFAULT_CONNECTION_CONFIG,
  DisconnectReason,
  downloadMediaMessage,
  fetchLatestBaileysVersion,
  fetchLatestWaWebVersion,
  makeCacheableSignalKeyStore,
  useMultiFileAuthState,
} from '@whiskeysockets/baileys';
import { emitToAdmin as defaultEmitToAdmin, emitToTenant as defaultEmitToTenant } from '../core/socket.js';
import {
  assertDirectChatJid,
  cleanPhoneNumber,
  extractIncomingMediaInfo,
  extractIncomingMessageText,
  extractPhoneFromJid,
  extractQuotedMessageText,
  formatPairingCode,
  getSessionPath,
  getSessionsRoot,
  isBlockedGroupOrBroadcastJid,
  isDirectChatJid,
  isImageAttachment,
  sanitizeTenantId,
  stripDeviceFromJid,
  toWhatsAppChatId,
  ValidationError,
} from './whatsapp.helpers.js';
import { AlertService, alertService } from './alert.service.js';
import { BookingService, bookingService, extractBookingTag } from './booking.service.js';
import { CampaignService, campaignService } from './campaign.service.js';
import { CatalogService, catalogService } from './catalog.service.js';
import {
  GrowthService,
  growthService,
  detectLeadSource,
  buildExtractiveHandoffSummary,
} from './growth.service.js';
import { OrderLookupService, orderLookupService, extractOrderQueryId } from './order.service.js';
import { documentService } from './document.service.js';
import { imageGenerationService } from './image.service.js';
import { buildPaymentBillPdfBuffer, buildPaymentReceiptPdfBuffer } from './invoice.service.js';
import { linkService } from './link.service.js';
import { MediaVaultService } from './media.vault.service.js';
import { MessagePacer } from './message.pacer.js';
import { calculatePaymentAmounts, inspectPaymentImageBuffer, PaymentVerifyService } from './payment.verify.service.js';
import { MobiKwikService, mobikwikService } from './mobikwik.service.js';
import { ZapUpiService } from './zapupi.service.js';
import {
  BUSY_PRESETS,
  extractGeneratedImageTag,
  NemotronService,
  nemotronService,
  parseSlashCommand,
  pickReactionEmoji,
  SLASH_HELP_TEXT,
} from './nemotron.service.js';
import {
  deletePostgresAuthState,
  listPostgresLinkedTenants,
  usePostgresAuthState,
} from './postgres.auth.js';
import { parseReminderInput, ReminderService, reminderService } from './reminder.service.js';
import { SequenceService, sequenceService } from './sequence.service.js';
import { sessionSyncStore } from './session.sync.js';
import { TemplateService, templateService } from './template.service.js';
import { ttsService } from './tts.service.js';
import { WebhookService, webhookService } from './webhook.service.js';
import {
  WORKFLOW_NODE_CATALOG,
  WORKFLOW_PRESETS,
  WorkflowService,
  workflowService,
} from './workflow.service.js';

export const SESSION_STATUS = Object.freeze({
  DISCONNECTED: 'DISCONNECTED',
  INITIALIZING: 'INITIALIZING',
  QR_READY: 'QR_READY',
  CODE_READY: 'CODE_READY',
  AUTHENTICATING: 'AUTHENTICATING',
  CONNECTED: 'CONNECTED',
  FAILED: 'FAILED',
});

/**
 * Normalizes WA_PROXY_URL from standard URLs, quoted strings, or Webshare `host:port:user:pass` lines.
 */
export function normalizeProxyUrl(rawValue) {
  const cleaned = String(rawValue ?? '')
    .trim()
    .replace(/^['"]+|['"]+$/g, '')
    .trim();
  if (!cleaned) return '';
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(cleaned)) {
    return cleaned;
  }
  const webshareMatch = cleaned.match(/^([^:\s]+):(\d+):([^:\s]+):(.+)$/);
  if (webshareMatch) {
    const [, host, port, user, pass] = webshareMatch;
    return `http://${encodeURIComponent(user)}:${encodeURIComponent(pass)}@${host}:${port}`;
  }
  return `http://${cleaned}`;
}

const WATCHDOG_TIMEOUT_MS = Number(process.env.WA_WATCHDOG_TIMEOUT_MS ?? 45000);
const RECONNECT_DELAY_MS = Number(process.env.WA_RECONNECT_DELAY_MS ?? 1000);
const VERSION_FETCH_TIMEOUT_MS = Number(process.env.WA_VERSION_TIMEOUT_MS ?? 8000);
const FALLBACK_WA_VERSION = [2, 3000, 1058888057];

/**
 * Determine whether persisted `creds.json` belongs to a linked WhatsApp account.
 */
export const isCredsLinked = (creds) => {
  if (!creds || typeof creds !== 'object') return false;
  if (creds.registered === true) return true;
  return Boolean(creds.me?.id && creds.account);
};

/**
 * Check if a tenant session directory contains a valid linked `creds.json`.
 */
export const hasValidSavedCreds = (sessionPath) => {
  const credsFile = path.join(sessionPath, 'creds.json');
  if (!fs.existsSync(credsFile)) return false;
  try {
    const raw = fs.readFileSync(credsFile, 'utf8');
    const parsed = JSON.parse(raw);
    return isCredsLinked(parsed);
  } catch {
    return false;
  }
};

export class WhatsAppService {
  constructor(options = {}) {
    this.sessions = new Map();
    this.sessionsBaseDir = options.sessionsBaseDir ?? process.cwd();
    this.sessionsDirName = options.sessionsDirName ?? (process.env.WA_SESSIONS_DIR || '.wa_sessions');
    this.emitToTenant = options.emitToTenant ?? defaultEmitToTenant;
    this.emitToAdmin = options.emitToAdmin ?? defaultEmitToAdmin;
    this.watchdogTimeoutMs = options.watchdogTimeoutMs ?? WATCHDOG_TIMEOUT_MS;
    this.reconnectDelayMs = options.reconnectDelayMs ?? RECONNECT_DELAY_MS;
    this.versionTimeoutMs = options.versionTimeoutMs ?? VERSION_FETCH_TIMEOUT_MS;
    this.presenceRefreshMs = options.presenceRefreshMs ?? Number(process.env.WA_PRESENCE_REFRESH_MS ?? 5000);
    this.maxActiveSessions = options.maxActiveSessions ?? Number(process.env.WA_MAX_ACTIVE_SESSIONS ?? 50);
    this.reconnectConcurrency = options.reconnectConcurrency ?? Number(process.env.WA_RECONNECT_CONCURRENCY ?? 3);
    this.reconnectStaggerMs = options.reconnectStaggerMs ?? Number(process.env.WA_RECONNECT_STAGGER_MS ?? 200);
    this.proxyUrl = normalizeProxyUrl(options.proxyUrl ?? process.env.WA_PROXY_URL ?? '');
    this.quotaResolver = options.quotaResolver ?? null;
    this.hasCustomMultiFileAuth = Boolean(options.useMultiFileAuthState);
    this.pgAuthPool =
      options.pgAuthPool !== undefined
        ? options.pgAuthPool
        : !(options.sessionsBaseDir || options.sessionsDirName) && sessionSyncStore.isEnabled()
        ? sessionSyncStore.getPool()
        : null;
    this.onStateMutated =
      options.onStateMutated ??
      (options.sessionsBaseDir || options.sessionsDirName ? null : () => sessionSyncStore.scheduleSync());
    this.pacer =
      options.pacer ??
      new MessagePacer({
        ...(options.pacerOptions || {}),
        persistUsage: options.persistUsage ?? !(options.sessionsBaseDir || options.sessionsDirName),
        sessionsBaseDir: this.sessionsBaseDir,
        sessionsDirName: this.sessionsDirName,
        onStateMutated: this.onStateMutated,
      });
    this.nemotron =
      options.nemotron ??
      (options.sessionsBaseDir || options.sessionsDirName
        ? new NemotronService({
            sessionsBaseDir: this.sessionsBaseDir,
            sessionsDirName: this.sessionsDirName,
            quotaResolver: this.quotaResolver,
          })
        : nemotronService);
    if (this.quotaResolver && typeof this.nemotron.setQuotaResolver === 'function') {
      this.nemotron.setQuotaResolver(this.quotaResolver);
    }
    this.processedMessageIds = new Set();
    this.botSentMessageIds = new Set();
    this.inflightBotTargets = new Map();
    this.incomingBatches = new Map();
    this.floodTracker = new Map();
    this.lastMenus = new Map();
    this.presenceControllers = new Set();
    this.subscribedPresenceJids = new Set();
    this.tts = options.tts ?? ttsService;
    this.documentService = options.documentService ?? documentService;
    this.imageService = options.imageService ?? imageGenerationService;
    this.linkService = options.linkService ?? linkService;
    this.mediaVault =
      options.mediaVault ??
      new MediaVaultService({
        sessionsRoot: getSessionsRoot(this.sessionsBaseDir, this.sessionsDirName),
      });
    this.paymentVerify =
      options.paymentVerify ??
      new PaymentVerifyService({
        sessionsRoot: getSessionsRoot(this.sessionsBaseDir, this.sessionsDirName),
      });
    this.zapupi = options.zapupi ?? new ZapUpiService();
    this.publicBaseUrl = String(
      options.publicBaseUrl || process.env.PUBLIC_BASE_URL || 'https://www.whatsaapapiservice.in'
    ).replace(/\/+$/, '');
    this.reminders =
      options.reminders ??
      (options.sessionsBaseDir || options.sessionsDirName
        ? new ReminderService({
            sessionsBaseDir: this.sessionsBaseDir,
            sessionsDirName: this.sessionsDirName,
          })
        : reminderService);
    const schedulersAllowed = process.env.RUN_SCHEDULERS !== 'false';
    if (schedulersAllowed && !options.disableReminderScheduler) {
      this.reminders.startScheduler((reminder) => this.handleDueReminder(reminder));
    }
    this.campaigns =
      options.campaigns ??
      (options.sessionsBaseDir || options.sessionsDirName
        ? new CampaignService({
            sessionsBaseDir: this.sessionsBaseDir,
            sessionsDirName: this.sessionsDirName,
            onStateMutated: this.onStateMutated,
          })
        : campaignService);
    if (schedulersAllowed && !options.disableCampaignScheduler && !options.disableReminderScheduler) {
      this.campaigns.startScheduler({
        onSendRecipient: async (tid, payload) => {
          if (this.nemotron.isOptedOut(tid, payload.phone)) {
            throw new ValidationError('Contact opted out (STOP)', 400);
          }
          return this.sendMessage(tid, payload);
        },
        onCampaignUpdate: (tid, camp) => this.emitToTenant(tid, 'whatsapp:campaign_update', camp),
      });
    }
    this.alerts =
      options.alerts ??
      (options.sessionsBaseDir || options.sessionsDirName
        ? new AlertService({
            sessionsBaseDir: this.sessionsBaseDir,
            sessionsDirName: this.sessionsDirName,
            onStateMutated: this.onStateMutated,
            emitAdminEvent: (ev, payload) => this.emitToAdmin(ev, payload),
            notifyAdminWhatsApp: (entry) => this.notifyAdminWhatsApp(entry),
          })
        : alertService);
    if (!options.alerts && !(options.sessionsBaseDir || options.sessionsDirName)) {
      this.alerts.emitAdminEvent = (ev, payload) => this.emitToAdmin(ev, payload);
      this.alerts.notifyAdminWhatsApp = (entry) => this.notifyAdminWhatsApp(entry);
    }
    this.webhooks =
      options.webhooks ??
      (options.sessionsBaseDir || options.sessionsDirName
        ? new WebhookService({
            sessionsBaseDir: this.sessionsBaseDir,
            sessionsDirName: this.sessionsDirName,
            onStateMutated: this.onStateMutated,
          })
        : webhookService);
    this.templates =
      options.templates ??
      (options.sessionsBaseDir || options.sessionsDirName
        ? new TemplateService({
            sessionsBaseDir: this.sessionsBaseDir,
            sessionsDirName: this.sessionsDirName,
            onStateMutated: this.onStateMutated,
          })
        : templateService);
    this.sequences =
      options.sequences ??
      (options.sessionsBaseDir || options.sessionsDirName
        ? new SequenceService({
            sessionsBaseDir: this.sessionsBaseDir,
            sessionsDirName: this.sessionsDirName,
            onStateMutated: this.onStateMutated,
          })
        : sequenceService);
    this.sequences.onStepDueHandler = (due) => this.handleDueSequenceStep(due);
    if (schedulersAllowed && !options.disableReminderScheduler && !options.disableSequenceScheduler) {
      this.sequences.startScheduler((due) => this.handleDueSequenceStep(due));
    }
    this.paymentPollerTimer = null;
    if (schedulersAllowed && !options.disablePaymentPoller && !options.disableReminderScheduler) {
      const pollMs = Math.max(15_000, Number(process.env.WA_PAYMENT_POLL_MS ?? 45_000) || 45_000);
      this.paymentPollerTimer = setInterval(() => {
        for (const [tid] of this.sessions.entries()) {
          this.runPaymentMaintenanceCycle(tid).catch(() => {});
        }
      }, pollMs);
      if (typeof this.paymentPollerTimer.unref === 'function') this.paymentPollerTimer.unref();
    }
    this.mobikwik =
      options.mobikwik ??
      (options.sessionsBaseDir || options.sessionsDirName
        ? new MobiKwikService({
            sessionsRoot: getSessionsRoot(this.sessionsBaseDir, this.sessionsDirName),
          })
        : mobikwikService);
    this.workflows =
      options.workflows ??
      (options.sessionsBaseDir || options.sessionsDirName
        ? new WorkflowService({
            sessionsBaseDir: this.sessionsBaseDir,
            onStateMutated: this.onStateMutated,
          })
        : workflowService);
    this.bookings =
      options.bookings ??
      (options.sessionsBaseDir || options.sessionsDirName
        ? new BookingService({
            sessionsBaseDir: this.sessionsBaseDir,
            sessionsDirName: this.sessionsDirName,
            onStateMutated: this.onStateMutated,
          })
        : bookingService);
    this.orders = options.orders ?? orderLookupService;
    this.catalog =
      options.catalog ??
      (options.sessionsBaseDir || options.sessionsDirName
        ? new CatalogService({
            sessionsBaseDir: this.sessionsBaseDir,
            sessionsDirName: this.sessionsDirName,
            onStateMutated: this.onStateMutated,
          })
        : catalogService);
    this.growth =
      options.growth ??
      (options.sessionsBaseDir || options.sessionsDirName
        ? new GrowthService({
            sessionsBaseDir: this.sessionsBaseDir,
            sessionsDirName: this.sessionsDirName,
            onStateMutated: this.onStateMutated,
          })
        : growthService);
    this.growth.bindRuntime({
      sendMessageFn: (tid, payload) => this.sendMessage(tid, payload),
      getConfigFn: (tid) => this.nemotron.getPublicConfig(tid),
      getDashboardFn: (tid) => this.nemotron.getChatDashboard(tid),
    });
    if (process.env.RUN_SCHEDULERS !== 'false' && !options.disableBackgroundSchedulers && process.env.NODE_ENV !== 'test') {
      this.growth.startScheduler();
    }
    this.digestSentDates = new Map(); // tenantId -> YYYY-MM-DD
    this.logger = options.logger ?? pino({ level: 'silent' });
    this.qrcodeLib = options.qrcodeLib ?? qrcode;

    this.hasCustomDefaultVersion = Boolean(options.defaultVersion);
    this.baileys = {
      makeWASocket: options.makeWASocket ?? makeWASocket,
      useMultiFileAuthState: options.useMultiFileAuthState ?? useMultiFileAuthState,
      makeCacheableSignalKeyStore: options.makeCacheableSignalKeyStore ?? makeCacheableSignalKeyStore,
      fetchLatestWaWebVersion: options.fetchLatestWaWebVersion ?? fetchLatestWaWebVersion,
      fetchLatestBaileysVersion: options.fetchLatestBaileysVersion ?? fetchLatestBaileysVersion,
      downloadMediaMessage: options.downloadMediaMessage ?? downloadMediaMessage,
      Browsers: options.Browsers ?? Browsers,
      DisconnectReason: options.DisconnectReason ?? DisconnectReason,
      defaultVersion: options.defaultVersion ?? FALLBACK_WA_VERSION ?? DEFAULT_CONNECTION_CONFIG.version,
    };
  }

  setQuotaResolver(fn) {
    this.quotaResolver = typeof fn === 'function' ? fn : null;
    if (typeof this.nemotron?.setQuotaResolver === 'function') {
      this.nemotron.setQuotaResolver(this.quotaResolver);
    }
  }

  getQuota(tenantId) {
    if (!this.quotaResolver) return null;
    try {
      return this.quotaResolver(sanitizeTenantId(tenantId)) || null;
    } catch {
      return null;
    }
  }

  assertNotSuspended(tenantId) {
    const quota = this.getQuota(tenantId);
    if (quota?.suspended) {
      throw new ValidationError('This workspace is suspended by the administrator.', 403);
    }
    return quota;
  }

  cleanupTenantRuntime(cleanTenantId) {
    const prefix = `${cleanTenantId}:`;
    for (const key of Array.from(this.floodTracker.keys())) {
      if (key.startsWith(prefix)) this.floodTracker.delete(key);
    }
    for (const key of Array.from(this.inflightBotTargets.keys())) {
      if (key.startsWith(prefix)) this.inflightBotTargets.delete(key);
    }
    for (const key of Array.from(this.subscribedPresenceJids)) {
      if (key.startsWith(prefix)) this.subscribedPresenceJids.delete(key);
    }
    for (const [batchKey, batch] of Array.from(this.incomingBatches.entries())) {
      if (batchKey.startsWith(prefix)) {
        clearTimeout(batch.timer);
        this.incomingBatches.delete(batchKey);
        batch.thinking?.stop?.(false);
        for (const waiter of batch.waiters || []) {
          waiter({ skipped: true, reason: 'tenant_removed', remoteJid: batch.primaryRemoteJid });
        }
      }
    }
    for (const ctrl of Array.from(this.presenceControllers)) {
      if (ctrl.tenantId === cleanTenantId) {
        ctrl.stop(false);
      }
    }
  }

  async deleteTenant(tenantId) {
    const cleanTenantId = sanitizeTenantId(tenantId);
    await this.disconnect(cleanTenantId, true);
    this.cleanupTenantRuntime(cleanTenantId);
    this.nemotron.deleteTenant(cleanTenantId);
    this.reminders.deleteTenant(cleanTenantId);
    this.campaigns.deleteTenant(cleanTenantId);
    this.webhooks.deleteTenant(cleanTenantId);
    this.templates.deleteTenant(cleanTenantId);
    this.sequences.deleteTenant(cleanTenantId);
    this.bookings.deleteTenant(cleanTenantId);
    this.catalog.deleteTenant(cleanTenantId);
    this.mediaVault.deleteTenant(cleanTenantId);
    this.paymentVerify.deleteTenant(cleanTenantId);
    this.pacer.clearTenant(cleanTenantId);
    this.emitToTenant(cleanTenantId, 'whatsapp:tenant_deleted', {
      tenantId: cleanTenantId,
      timestamp: this.formatTimestamp(),
    });
    return { deleted: true, tenantId: cleanTenantId };
  }

  trackBotSentId(messageId) {
    if (!messageId) return;
    this.botSentMessageIds.add(messageId);
    if (this.botSentMessageIds.size > 1000) {
      const oldest = this.botSentMessageIds.values().next().value;
      this.botSentMessageIds.delete(oldest);
    }
  }

  formatTimestamp(date = dayjs()) {
    return dayjs(date).format('YYYY-MM-DD HH:mm:ss');
  }

  getStatus(tenantId) {
    const cleanTenantId = sanitizeTenantId(tenantId);
    const session = this.sessions.get(cleanTenantId);
    const dashboard = this.nemotron.getChatDashboard(cleanTenantId);
    const quota = this.getQuota(cleanTenantId);

    return {
      tenantId: cleanTenantId,
      status: session?.status ?? SESSION_STATUS.DISCONNECTED,
      qrCode: session?.qrCode ?? null,
      pairingCode: session?.pairingCode ?? null,
      phoneNumber: session?.phoneNumber ?? null,
      name: session?.name ?? null,
      error: session?.error ?? null,
      updatedAt: session?.updatedAt ?? null,
      pacing: this.pacer.getTenantStats(cleanTenantId, quota || {}),
      ai: this.nemotron.getPublicConfig(cleanTenantId),
      contacts: dashboard.contacts,
      stats: dashboard.stats,
      busyMode: dashboard.busyMode,
      catchupDigest: dashboard.catchupDigest,
      reminders: this.reminders.listReminders(cleanTenantId),
      campaigns: this.campaigns.listCampaigns(cleanTenantId),
    };
  }

  async notifyAdminWhatsApp(entry) {
    if (!entry) return false;
    for (const [tid, session] of this.sessions.entries()) {
      if (session?.status !== SESSION_STATUS.CONNECTED || !session?.sock?.user?.id) continue;
      const quota = this.getQuota(tid);
      if (quota && quota.id && quota.id !== 'owner') continue;
      const selfJid = stripDeviceFromJid(session.sock.user.id);
      if (!isDirectChatJid(selfJid)) continue;
      const icon = entry.severity === 'error' ? '🚨' : entry.severity === 'warn' ? '⚠️' : 'ℹ️';
      await session.sock
        .sendMessage(selfJid, { text: `${icon} *Gateway Alert [${entry.type}]:* ${entry.message}` })
        .catch(() => {});
      return true;
    }
    return false;
  }

  listCampaigns(tenantId) {
    return this.campaigns.listCampaigns(sanitizeTenantId(tenantId));
  }

  createCampaign(tenantId, payload = {}) {
    const cleanTenantId = sanitizeTenantId(tenantId);
    const quota = this.assertNotSuspended(cleanTenantId);
    const created = this.campaigns.createCampaign(cleanTenantId, {
      ...payload,
      maxRecipients: quota?.campaignMaxRecipients ?? 500,
    });
    this.emitStatus(cleanTenantId);
    if (created.status === 'running') {
      this.campaigns.processDueCampaigns().catch(() => {});
    }
    return created;
  }

  pauseCampaign(tenantId, campaignId) {
    const res = this.campaigns.pauseCampaign(sanitizeTenantId(tenantId), campaignId);
    this.emitStatus(tenantId);
    return res;
  }

  resumeCampaign(tenantId, campaignId) {
    const cleanTenantId = sanitizeTenantId(tenantId);
    this.assertNotSuspended(cleanTenantId);
    const res = this.campaigns.resumeCampaign(cleanTenantId, campaignId);
    this.emitStatus(cleanTenantId);
    this.campaigns.processDueCampaigns().catch(() => {});
    return res;
  }

  deleteCampaign(tenantId, campaignId) {
    const res = this.campaigns.deleteCampaign(sanitizeTenantId(tenantId), campaignId);
    this.emitStatus(tenantId);
    return res;
  }

  getDeveloperConfig(tenantId) {
    return this.webhooks.getPublicConfig(sanitizeTenantId(tenantId));
  }

  generateDeveloperApiKey(tenantId) {
    return this.webhooks.generateApiKey(sanitizeTenantId(tenantId));
  }

  revokeDeveloperApiKey(tenantId) {
    return this.webhooks.revokeApiKey(sanitizeTenantId(tenantId));
  }

  updateDeveloperWebhook(tenantId, updates) {
    return this.webhooks.updateWebhookConfig(sanitizeTenantId(tenantId), updates);
  }

  testDeveloperWebhook(tenantId) {
    const cleanId = sanitizeTenantId(tenantId);
    return this.webhooks.dispatchEvent(
      cleanId,
      'session_status',
      { test: true, status: this.getStatus(cleanId).status },
      { force: true }
    );
  }

  listTemplates(tenantId) {
    return this.templates.listTemplates(sanitizeTenantId(tenantId));
  }

  createTemplate(tenantId, payload = {}) {
    return this.templates.createTemplate(sanitizeTenantId(tenantId), payload);
  }

  updateTemplate(tenantId, templateId, payload = {}) {
    return this.templates.updateTemplate(sanitizeTenantId(tenantId), templateId, payload);
  }

  deleteTemplate(tenantId, templateId) {
    return this.templates.deleteTemplate(sanitizeTenantId(tenantId), templateId);
  }

  listSequences(tenantId) {
    return this.sequences.listSequences(sanitizeTenantId(tenantId));
  }

  createSequence(tenantId, payload = {}) {
    return this.sequences.createSequence(sanitizeTenantId(tenantId), payload);
  }

  deleteSequence(tenantId, sequenceId) {
    return this.sequences.deleteSequence(sanitizeTenantId(tenantId), sequenceId);
  }

  getWorkflowCatalog() {
    return WORKFLOW_NODE_CATALOG;
  }

  listWorkflowPresets() {
    return WORKFLOW_PRESETS;
  }

  unblockSpamSender(tenantId, sender) {
    const cleanTenantId = sanitizeTenantId(tenantId);
    const target = String(sender || '').trim();
    if (!target) throw new ValidationError('Sender phone or JID is required');
    const cfg = this.nemotron.getConfig(cleanTenantId);
    const current = Array.isArray(cfg.spamBlockedSenders) ? cfg.spamBlockedSenders : [];
    const next = current.filter((s) => s !== target && !s.includes(target));
    this.nemotron.updateConfig(cleanTenantId, { spamBlockedSenders: next });
    this.floodTracker.delete(`${cleanTenantId}:${target}`);
    this.onStateMutated?.();
    return { unblocked: true, spamBlockedSenders: next };
  }

  buildUpiPaymentPayload(tenantId, { amount = '499', note = 'Order Payment', upiId = '', merchantName = '', mode = '', checkoutUrl = '', zapError = '' } = {}) {
    const cfg = this.nemotron.getConfig(tenantId);
    const effectiveMode = (mode || cfg.upiMode) === 'test' ? 'test' : 'real';
    const isTest = effectiveMode === 'test';
    const pa = isTest ? 'test@upi' : String(upiId || cfg.upiId || '').trim();
    const pn = isTest ? 'Test Merchant (Sandbox)' : String(merchantName || cfg.merchantName || 'WhatsApp AI Studio').trim();
    const { baseAmount, manualFee, manualTotal } = calculatePaymentAmounts(amount);
    const tn = String(note || 'Order Payment').trim().slice(0, 80);
    if (!pa) {
      return {
        upiUrl: null,
        mode: effectiveMode,
        baseAmount,
        manualFee,
        manualTotal,
        pn,
        tn,
        text: `💳 *Payment Request*\nBase Amount: ₹${baseAmount}\nManual Review (+2%): ₹${manualTotal}\nNote: ${tn}\n_(Set your UPI ID in AI & Automation settings to generate a scannable UPI QR code.)_`,
      };
    }
    const upiUrl = `upi://pay?pa=${pa}&pn=${encodeURIComponent(pn)}&am=${encodeURIComponent(String(manualTotal))}&cu=INR&tn=${encodeURIComponent(tn)}`;
    const autoLine = checkoutUrl
      ? `1️⃣ *Instant Auto-Verified Checkout (0% Fee):* ₹${baseAmount}\n${checkoutUrl}`
      : zapError
        ? `1️⃣ *Instant Auto-Verified (0% Fee):* ₹${baseAmount} _(${zapError})_`
        : `1️⃣ *Instant Auto-Verified (ZapUPI / 0% Fee):* ₹${baseAmount} _(Add your ZapUPI Key in AI & Automation for instant links)_`;
    const manualLine = `2️⃣ *Manual UPI QR Review (+2% Fee):* Base ₹${baseAmount} + ₹${manualFee} (2% fee) = *₹${manualTotal}*\nPayee: ${pn} · UPI ID: \`${pa}\``;
    const text = isTest
      ? `🧪 *[TEST PAYMENT MODE — Sandbox]*\nNote: ${tn}\n\n${autoLine}\n\n${manualLine}\n\n_(Test mode is ON: switch Payment Mode to Real/Live in AI & Automation for actual payments.)_`
      : `💳 *Payment Options*\nNote: ${tn}\n\n${autoLine}\n\n${manualLine}\n\nScan the QR code below with GPay, PhonePe, Paytm, or BHIM, then send your *12-digit UTR* or *payment screenshot*.`;
    return { upiUrl, text, pa, pn, am: String(manualTotal), baseAmount, manualFee, manualTotal, tn, mode: effectiveMode };
  }

  buildUpiPaymentMessage(tenantId, opts = {}) {
    const { text, upiUrl } = this.buildUpiPaymentPayload(tenantId, opts);
    return upiUrl ? `${text}\n${upiUrl}` : text;
  }

  listPayments(tenantId) {
    return this.paymentVerify.listPayments(sanitizeTenantId(tenantId));
  }

  async verifyPaymentScreenshot(tenantId, { paymentId = '', orderId = '', dataBase64, mimeType = 'image/jpeg' } = {}) {
    const cleanTenantId = sanitizeTenantId(tenantId);
    const rawB64 = String(dataBase64 || '').trim();
    if (!rawB64) {
      throw new ValidationError('Payment screenshot image is required');
    }
    const stripped = rawB64.replace(/^data:[^;]+;base64,/, '');
    const buffer = Buffer.from(stripped, 'base64');
    if (!buffer.length || buffer.length > 4 * 1024 * 1024) {
      throw new ValidationError('Screenshot must be between 1 byte and 4 MB');
    }

    const targetPayment =
      (paymentId || orderId ? this.paymentVerify.getByOrderId(cleanTenantId, paymentId || orderId) : null) || null;
    const forensics = inspectPaymentImageBuffer(buffer);
    if (forensics.editorDetected) {
      const fraudRes = this.paymentVerify.submitPaymentProof(cleanTenantId, {
        jid: targetPayment?.jid || '',
        imageHash: forensics.imageHash,
        editorDetected: true,
        editorTool: forensics.editorTool,
      });
      if (targetPayment?.jid) {
        this.notifyPaymentFraud(cleanTenantId, targetPayment.jid, fraudRes);
      }
      return {
        verified: false,
        flaggedFraud: true,
        riskScore: fraudRes.riskScore,
        riskLevel: fraudRes.riskLevel,
        riskSignals: fraudRes.riskSignals,
        extracted: { statusText: '', amount: '', utr: '', upiId: '', editedSuspected: true, fraudReason: fraudRes.fraudReason },
        payment: fraudRes.payment,
        message: fraudRes.message,
      };
    }

    const expectedAmt = targetPayment ? targetPayment.manualTotal || targetPayment.baseAmount : 'any';
    const expectedUpi = targetPayment?.upiId || this.nemotron.getConfig(cleanTenantId).upiId || '';

    const prompt = [
      'Analyze this UPI payment screenshot strictly.',
      `Expected amount: ${expectedAmt}. Expected payee UPI: ${expectedUpi || 'any'}.`,
      'Check for any signs of Photoshop editing, misaligned fonts, pasted UTR digits, or AI generation.',
      'Respond ONLY with: [[VERIFY_PAYMENT:<status>|<amount>|<12_digit_utr>|<payee_upi>|<edited_yes_or_no>|<short_fraud_reason>|<iso_or_date_if_visible>]]',
    ].join(' ');

    const aiRes = await this.nemotron.generateReply(
      cleanTenantId,
      targetPayment?.jid || 'upi_screenshot_verify@s.whatsapp.net',
      prompt,
      {
        media: { kind: 'image', buffer, mimetype: String(mimeType || 'image/jpeg').split(';')[0].trim() },
        isSelfChat: false,
      }
    );

    const rawReply = String(aiRes?.replyText || '');
    const tagMatch = rawReply.match(/\[\[VERIFY_PAYMENT:([^\]]+)\]\]/i);
    const parts = tagMatch ? tagMatch[1].split('|').map((s) => s.trim()) : [];
    const fallbackUtr = rawReply.match(/\b(\d{12})\b/)?.[1] || '';

    const extracted = {
      statusText: parts[0] || (/success|paid|completed/i.test(rawReply) ? 'paid' : ''),
      amount: parts[1] || '',
      utr: (parts[2] || fallbackUtr).replace(/\D/g, ''),
      upiId: parts[3] || '',
      editedSuspected: /^(yes|true|edited|fake|ai|tampered)$/i.test(parts[4] || ''),
      fraudReason: parts[5] || '',
      screenshotTimestamp: parts[6] || '',
    };

    if (extracted.editedSuspected) {
      const fraudRes = this.paymentVerify.submitPaymentProof(cleanTenantId, {
        jid: targetPayment?.jid || '',
        utr: extracted.utr,
        amount: extracted.amount,
        upiId: extracted.upiId,
        statusText: extracted.statusText,
        editedSuspected: true,
        fraudReason: extracted.fraudReason || 'Edited/AI screenshot detected by Vision AI',
        imageHash: forensics.imageHash,
      });
      if (targetPayment?.jid) {
        this.notifyPaymentFraud(cleanTenantId, targetPayment.jid, fraudRes);
      }
      return {
        verified: false,
        flaggedFraud: true,
        riskScore: fraudRes.riskScore,
        riskLevel: fraudRes.riskLevel,
        riskSignals: fraudRes.riskSignals,
        extracted,
        payment: fraudRes.payment,
        message: fraudRes.message,
      };
    }

    const fullCfg = this.nemotron.getConfig(cleanTenantId);
    const zapOrderId = targetPayment?.orderId || orderId;
    if (zapOrderId && fullCfg.zapUpiKey) {
      const zCheck = await this.zapupi.checkOrderStatus({
        zapKey: fullCfg.zapUpiKey,
        orderId: zapOrderId,
      });
      const zapStatus = String(zCheck.status || '').toLowerCase();
      const zapUtr = String(zCheck.utr || '').replace(/\D/g, '');
      const utrMatched = Boolean(extracted.utr && zapUtr && extracted.utr === zapUtr);
      const zapIsPaid = zCheck.isPaid !== undefined ? zCheck.isPaid === true : zapStatus === 'success';

      if (zapIsPaid && (!zapUtr || utrMatched)) {
        const marked = this.paymentVerify.markZapUpiVerified(cleanTenantId, zapOrderId, {
          utr: zapUtr || extracted.utr,
          txnId: zCheck.txnId,
          paidAmount: zCheck.amount ?? zCheck.payAmount ?? null,
        });
        if (marked && !marked.alreadyVerified && marked.payment?.jid) {
          this.handleVerifiedPayment(cleanTenantId, marked.payment.jid, {
            verified: true,
            utr: marked.payment.utr,
            payment: marked.payment,
          });
          await this.deliverPaidReceiptAndFulfillment(cleanTenantId, marked.payment);
        }
        return {
          verified: true,
          zapUpiMatched: true,
          extracted,
          zapUpiCheck: { status: zCheck.status, utr: zapUtr, amount: zCheck.amount, utrMatched },
          payment: marked?.payment || targetPayment,
          message: `Verified! Screenshot UTR ${extracted.utr || zapUtr} matches ZapUPI (${zCheck.status}).`,
        };
      }

      return {
        verified: false,
        zapUpiMatched: false,
        extracted,
        zapUpiCheck: { status: zCheck.status, utr: zapUtr, amount: zCheck.amount, utrMatched },
        payment: targetPayment,
        message: `ZapUPI status is "${zCheck.status || 'unknown'}" (ZapUPI UTR: ${zapUtr || 'none'}, Screenshot UTR: ${extracted.utr || 'none'}).`,
      };
    }

    const proof = this.paymentVerify.submitPaymentProof(cleanTenantId, {
      jid: targetPayment?.jid || '',
      utr: extracted.utr,
      amount: extracted.amount,
      upiId: extracted.upiId,
      statusText: extracted.statusText || 'paid',
      autoConfirm: Boolean(fullCfg.paymentAutoConfirm),
      imageHash: forensics.imageHash,
      screenshotTimestamp: extracted.screenshotTimestamp,
    });
    if (proof.flaggedFraud) {
      if (targetPayment?.jid) {
        this.notifyPaymentFraud(cleanTenantId, targetPayment.jid, proof);
      }
      return {
        verified: false,
        flaggedFraud: true,
        riskScore: proof.riskScore,
        riskLevel: proof.riskLevel,
        riskSignals: proof.riskSignals,
        extracted,
        payment: proof.payment || targetPayment,
        message: proof.message,
      };
    }

    const mkCheck = await this.tryAutoVerifyWithMobiKwik(cleanTenantId, proof, targetPayment);
    if (mkCheck) return { ...mkCheck, extracted };
    if (proof.verified && proof.payment?.jid) {
      this.handleVerifiedPayment(cleanTenantId, proof.payment.jid, {
        verified: true,
        utr: proof.utr,
        payment: proof.payment,
      });
      await this.deliverPaidReceiptAndFulfillment(cleanTenantId, proof.payment);
      return {
        verified: true,
        autoConfirmed: true,
        bankSmsMatched: Boolean(proof.bankSmsMatched),
        awaitingApproval: false,
        riskScore: proof.riskScore,
        riskLevel: proof.riskLevel,
        riskSignals: proof.riskSignals,
        extracted,
        payment: proof.payment,
        message: proof.bankSmsMatched
          ? `Verified via Real Bank Credit SMS (UTR ${proof.utr}).`
          : `Auto-confirmed safe manual UPI payment (UTR ${proof.utr}).`,
      };
    }
    return {
      verified: false,
      awaitingApproval: Boolean(proof.awaitingApproval),
      riskScore: proof.riskScore,
      riskLevel: proof.riskLevel,
      riskSignals: proof.riskSignals,
      extracted,
      payment: proof.payment || targetPayment,
      message: proof.awaitingApproval
        ? `Extracted UTR ${proof.utr} (Risk: ${proof.riskScore}/100 ${String(proof.riskLevel || 'low').toUpperCase()}). Moved to Awaiting Approval.`
        : proof.message,
    };
  }

  notifyPaymentFraud(cleanTenantId, safeJid, proofResult) {
    const customerPhone = extractPhoneFromJid(safeJid) || safeJid;
    const reason = proofResult?.fraudReason || 'Possible edited or AI-generated screenshot detected';
    if (proofResult?.autoBlocked && safeJid) {
      const cfg = this.nemotron.getConfig(cleanTenantId);
      const blocked = Array.isArray(cfg.spamBlockedSenders) ? cfg.spamBlockedSenders : [];
      if (!blocked.includes(customerPhone)) {
        this.nemotron.updateConfig(cleanTenantId, { spamBlockedSenders: [...blocked, customerPhone] });
      }
    }
    this.alerts?.recordAlert?.({
      type: 'payment_fraud_suspected',
      severity: 'critical',
      tenantId: cleanTenantId,
      message: `Suspected edited/AI payment screenshot from +${customerPhone} (UTR: ${proofResult?.utr || 'N/A'}): ${reason}`,
    });
    this.emitToTenant(cleanTenantId, 'whatsapp:payment_fraud', {
      tenantId: cleanTenantId,
      sender: customerPhone,
      utr: proofResult?.utr || '',
      reason,
      timestamp: this.formatTimestamp(),
    });
    const session = this.sessions.get(cleanTenantId);
    const ownerNum = session?.phoneNumber;
    if (session?.sock && ownerNum) {
      session.sock
        .sendMessage(toWhatsAppChatId(ownerNum), {
          text: `🚨 *FRAUD ALERT: Suspected Edited/AI Payment Screenshot*\nFrom: +${customerPhone}\nUTR: ${proofResult?.utr || 'N/A'}\nAI Analysis: ${reason}\n\nDo NOT deliver order unless bank credit is confirmed.`,
        })
        .catch(() => null);
    }
  }

  notifyOwnerPaymentProof(cleanTenantId, safeJid, proofResult) {
    const session = this.sessions.get(cleanTenantId);
    const ownerNum = session?.phoneNumber;
    if (session?.sock && ownerNum && proofResult?.payment) {
      const p = proofResult.payment;
      const customerPhone = extractPhoneFromJid(safeJid) || safeJid;
      session.sock
        .sendMessage(toWhatsAppChatId(ownerNum), {
          text: `⏳ *Manual Payment Proof Received*\nFrom: +${customerPhone}\nAmount: ₹${p.manualTotal || p.amount}\nUTR: \`${proofResult.utr}\`\nNote: ${p.note}\n\nCheck your UPI app & reply:\n\`/approve ${proofResult.utr}\`\nor\n\`/reject ${proofResult.utr}\``,
        })
        .catch(() => null);
    }
  }

  async deliverPaidReceiptAndFulfillment(cleanTenantId, payment) {
    if (!payment?.jid) return;
    const session = this.sessions.get(cleanTenantId);
    if (!session?.sock) return;
    const fullCfg = this.nemotron.getConfig(cleanTenantId);
    const safeJid = assertDirectChatJid(payment.jid);

    try {
      const receiptPdf = buildPaymentReceiptPdfBuffer(payment, fullCfg.merchantName || 'WhatsApp AI Studio');
      const sentPdf = await session.sock.sendMessage(safeJid, {
        document: receiptPdf,
        fileName: `receipt_${payment.id}.pdf`,
        mimetype: 'application/pdf',
        caption: `🧾 *PAID Receipt #${payment.id}*\nUTR: \`${payment.utr || payment.id}\` · Amount: ₹${payment.amount || payment.manualTotal}`,
      });
      this.trackBotSentId(sentPdf?.key?.id);
    } catch {
      // Ignore PDF send failure and still deliver fulfillment text
    }

    if (fullCfg.paymentDeliveryText) {
      await this.dispatchWhatsAppReply(cleanTenantId, {
        safeJid,
        replyText: `🎁 *Order Fulfillment:*\n${fullCfg.paymentDeliveryText}`,
        skipQuietHours: true,
      }).catch(() => null);
    }
    this.paymentVerify.markDelivered(cleanTenantId, payment.id);
    this.onStateMutated?.();
  }

  async approvePayment(tenantId, utrOrId) {
    const cleanTenantId = sanitizeTenantId(tenantId);
    const res = this.paymentVerify.approvePayment(cleanTenantId, utrOrId);
    this.handleVerifiedPayment(cleanTenantId, res.payment.jid, {
      verified: true,
      utr: res.payment.utr || res.payment.id,
      payment: res.payment,
    });
    const session = this.sessions.get(cleanTenantId);
    if (session?.sock && res.payment.jid) {
      await this.dispatchWhatsAppReply(cleanTenantId, {
        safeJid: assertDirectChatJid(res.payment.jid),
        replyText: `✅ *Payment Confirmed!*\nAmount: ₹${res.payment.manualTotal || res.payment.amount}\nUTR: \`${res.payment.utr || res.payment.id}\`\nNote: ${res.payment.note}\n\nThank you for your payment!`,
        skipQuietHours: true,
      }).catch(() => null);
      await this.deliverPaidReceiptAndFulfillment(cleanTenantId, res.payment);
    }
    return res;
  }

  async handleBankSmsWebhook(tenantId, { secret = '', smsText = '', utr = '', amount = null, source = '', packageName = '' } = {}) {
    const cleanTenantId = sanitizeTenantId(tenantId);
    const fullCfg = this.nemotron.getConfig(cleanTenantId);
    if (!fullCfg.bankSmsSecret || String(secret || '').trim() !== fullCfg.bankSmsSecret) {
      throw new ValidationError('Invalid or missing Bank SMS webhook secret', 401);
    }
    const res = this.paymentVerify.recordAndMatchBankSms(cleanTenantId, { smsText, utr, amount, source, packageName });
    if (res.matched && res.payment?.jid) {
      this.handleVerifiedPayment(cleanTenantId, res.payment.jid, {
        verified: true,
        utr: res.utr,
        payment: res.payment,
      });
      const session = this.sessions.get(cleanTenantId);
      if (session?.sock) {
        await this.dispatchWhatsAppReply(cleanTenantId, {
          safeJid: assertDirectChatJid(res.payment.jid),
          replyText: `✅ *Bank Credit Confirmed!*\nAmount: ₹${res.payment.manualTotal || res.payment.amount}\nUTR: \`${res.utr}\`\n\nThank you for your payment!`,
          skipQuietHours: true,
        }).catch(() => null);
        await this.deliverPaidReceiptAndFulfillment(cleanTenantId, res.payment);
      }
    }
    this.onStateMutated?.();
    return res;
  }

  async refundPayment(tenantId, utrOrId, reason = 'Refunded by merchant') {
    const cleanTenantId = sanitizeTenantId(tenantId);
    const res = this.paymentVerify.refundPayment(cleanTenantId, utrOrId, reason);
    this.onStateMutated?.();
    this.emitToTenant(cleanTenantId, 'whatsapp:payment_refunded', {
      tenantId: cleanTenantId,
      payment: res.payment,
      timestamp: this.formatTimestamp(),
    });
    const session = this.sessions.get(cleanTenantId);
    if (session?.sock && res.payment.jid) {
      await this.dispatchWhatsAppReply(cleanTenantId, {
        safeJid: assertDirectChatJid(res.payment.jid),
        replyText: `↩️ *Payment Refunded*\nOrder / Payment: \`${res.payment.id}\`\nAmount: ₹${res.payment.amount || res.payment.manualTotal}\nUTR: \`${res.payment.utr || 'N/A'}\`\nReason: ${res.payment.refundReason}`,
        skipQuietHours: true,
      }).catch(() => null);
    }
    return res;
  }

  async tryAutoVerifyWithMobiKwik(cleanTenantId, proof, targetPayment = null) {
    if (!proof || proof.verified || !proof.utr) return null;
    if (!this.mobikwik?.getPublicStatus?.(cleanTenantId)?.connected) return null;
    try {
      const mkMatch = await this.mobikwik.matchUtr(cleanTenantId, {
        utr: proof.utr,
        minAmount: targetPayment ? Number(targetPayment.baseAmount || 0) : null,
      });
      if (!mkMatch?.matched) return null;
      const mkMarked = this.paymentVerify.markMobiKwikVerified(cleanTenantId, proof.payment?.id || proof.utr, {
        utr: proof.utr,
        paidAmount: mkMatch.transaction?.amount ?? null,
      });
      const verifiedPay = mkMarked?.payment || proof.payment;
      if (verifiedPay?.jid) {
        this.handleVerifiedPayment(cleanTenantId, verifiedPay.jid, {
          verified: true,
          utr: proof.utr,
          payment: verifiedPay,
        });
        await this.deliverPaidReceiptAndFulfillment(cleanTenantId, verifiedPay);
      }
      return {
        verified: true,
        mobikwikMatched: true,
        awaitingApproval: false,
        riskScore: 0,
        riskLevel: 'low',
        riskSignals: ['mobikwik_history_verified'],
        payment: verifiedPay,
        utr: proof.utr,
        message: `Verified via MobiKwik Transaction History (UTR ${proof.utr}).`,
      };
    } catch {
      return null;
    }
  }

  async syncMobiKwikHistory(tenantId) {
    const cleanTenantId = sanitizeTenantId(tenantId);
    const credits = await this.mobikwik.fetchHistory(cleanTenantId);
    const list = this.paymentVerify.listPayments(cleanTenantId);
    let matchedCount = 0;

    for (const p of list) {
      if (p.status !== 'pending' && p.status !== 'awaiting_approval') continue;
      const byUtr = p.utr ? credits.find((c) => c.utr === p.utr) : null;
      const byAmt =
        !byUtr && p.status === 'pending'
          ? credits.find(
              (c) =>
                c.amount !== null &&
                Math.abs(c.amount - Number(p.manualTotal || p.baseAmount || 0)) <= 0.05
            )
          : null;
      const hit = byUtr || byAmt;
      if (!hit) continue;
      if (hit.amount !== null && hit.amount < Number(p.baseAmount || 0) - 0.01) continue;

      const marked = this.paymentVerify.markMobiKwikVerified(cleanTenantId, p.id, {
        utr: hit.utr,
        paidAmount: hit.amount,
      });
      if (marked && !marked.alreadyVerified) {
        matchedCount += 1;
        if (marked.payment?.jid) {
          this.handleVerifiedPayment(cleanTenantId, marked.payment.jid, {
            verified: true,
            utr: hit.utr,
            payment: marked.payment,
          });
          const session = this.sessions.get(cleanTenantId);
          if (session?.sock) {
            await this.dispatchWhatsAppReply(cleanTenantId, {
              safeJid: assertDirectChatJid(marked.payment.jid),
              replyText: `✅ *MobiKwik Payment Confirmed!*\nAmount: ₹${marked.payment.amount || marked.payment.manualTotal}\nUTR: \`${hit.utr}\`\n\nThank you for your payment!`,
              skipQuietHours: true,
            }).catch(() => null);
            await this.deliverPaidReceiptAndFulfillment(cleanTenantId, marked.payment);
          }
        }
      }
    }

    if (matchedCount > 0) this.onStateMutated?.();
    return {
      synced: true,
      historyCount: credits.length,
      matchedCount,
      recentCredits: credits.slice(0, 15),
    };
  }

  async runPaymentMaintenanceCycle(tenantId, nowMs = Date.now()) {
    const cleanTenantId = sanitizeTenantId(tenantId);
    const fullCfg = this.nemotron.getConfig(cleanTenantId);
    const list = this.paymentVerify.listPayments(cleanTenantId);
    const results = { zapChecked: 0, zapVerified: 0, mobikwikMatched: 0, remindersSent: 0, expiredCount: 0 };

    if (this.mobikwik?.getPublicStatus?.(cleanTenantId)?.connected) {
      try {
        const mk = await this.syncMobiKwikHistory(cleanTenantId);
        results.mobikwikMatched = mk.matchedCount || 0;
      } catch {
        // Ignore transient MobiKwik history errors
      }
    }

    if (fullCfg.zapUpiKey && fullCfg.upiMode !== 'test') {
      for (const p of list) {
        if (p.status !== 'pending' || !p.orderId || p.mode === 'test') continue;
        results.zapChecked += 1;
        try {
          const res = await this.handleCustomerZapUpiWebhook(cleanTenantId, { orderId: p.orderId });
          if (res?.verified && !res.alreadyVerified) results.zapVerified += 1;
        } catch {
          // Continue polling remaining orders
        }
      }
    }

    const { expired, reminders } = this.paymentVerify.processExpiriesAndReminders(cleanTenantId, nowMs);
    results.expiredCount = expired.length;
    const session = this.sessions.get(cleanTenantId);

    for (const p of reminders) {
      if (session?.sock && p.jid) {
        await this.dispatchWhatsAppReply(cleanTenantId, {
          safeJid: assertDirectChatJid(p.jid),
          replyText: `⏰ *Payment Reminder*\nYour payment request for *${p.note}* (₹${p.baseAmount || p.amount}) is still pending and will expire soon.${p.checkoutUrl ? `\n\n⚡ Pay instantly: ${p.checkoutUrl}` : ''}\n\nReply with your 12-digit UTR or screenshot once paid.`,
          skipQuietHours: true,
        }).catch(() => null);
        results.remindersSent += 1;
      }
    }

    for (const p of expired) {
      if (session?.sock && p.jid) {
        await this.dispatchWhatsAppReply(cleanTenantId, {
          safeJid: assertDirectChatJid(p.jid),
          replyText: `⌛ *Payment Link Expired*\nYour payment request \`${p.id}\` for *${p.note}* has expired. Send "pay" anytime to generate a fresh link.`,
          skipQuietHours: true,
        }).catch(() => null);
      }
    }

    if (expired.length > 0 || reminders.length > 0 || results.zapVerified > 0) {
      this.onStateMutated?.();
    }
    return results;
  }

  async rejectPayment(tenantId, utrOrId, reason = 'Payment not received in bank') {
    const cleanTenantId = sanitizeTenantId(tenantId);
    const res = this.paymentVerify.rejectPayment(cleanTenantId, utrOrId, reason);
    this.onStateMutated?.();
    const session = this.sessions.get(cleanTenantId);
    if (session?.sock && res.payment.jid) {
      await this.dispatchWhatsAppReply(cleanTenantId, {
        safeJid: assertDirectChatJid(res.payment.jid),
        replyText: `❌ *Payment Not Approved*\nUTR: \`${res.payment.utr || res.payment.id}\`\nReason: ${res.payment.fraudReason || reason}\n\nPlease verify your transaction and send a valid screenshot/UTR.`,
        skipQuietHours: true,
      }).catch(() => null);
    }
    return res;
  }

  handleVerifiedPayment(cleanTenantId, safeJid, proofResult) {
    if (!proofResult?.verified || !proofResult.payment) return;
    const p = proofResult.payment;
    this.setContactTag(cleanTenantId, safeJid, 'converted');
    this.emitToTenant(cleanTenantId, 'whatsapp:payment_verified', {
      tenantId: cleanTenantId,
      payment: p,
      timestamp: this.formatTimestamp(),
    });
    const session = this.sessions.get(cleanTenantId);
    const ownerNum = session?.phoneNumber;
    if (session?.sock && ownerNum) {
      const customerPhone = extractPhoneFromJid(safeJid) || safeJid;
      session.sock
        .sendMessage(toWhatsAppChatId(ownerNum), {
          text: `✅ *UPI Payment Approved*\nFrom: +${customerPhone}\nAmount: ₹${p.manualTotal || p.amount}\nUTR: \`${proofResult.utr}\`\nNote: ${p.note || 'Order Payment'}`,
        })
        .catch(() => null);
    }
    this.onStateMutated?.();
  }

  async handleCustomerZapUpiWebhook(tenantId, { orderId, status = '', txnId = '', utr = '', amount = null } = {}) {
    const cleanTenantId = sanitizeTenantId(tenantId);
    const existing = this.paymentVerify.getByOrderId(cleanTenantId, orderId);
    if (!existing) {
      return { ignored: true, reason: 'order_not_found' };
    }
    if (existing.status === 'verified') {
      return { verified: true, alreadyVerified: true, payment: existing };
    }

    const fullCfg = this.nemotron.getConfig(cleanTenantId);
    if (!fullCfg.zapUpiKey) {
      return { ignored: true, reason: 'missing_zap_key' };
    }

    const verified = await this.zapupi.checkOrderStatus({
      zapKey: fullCfg.zapUpiKey,
      orderId: existing.orderId || orderId,
    });
    const finalStatus = String(verified.status || status || '').toLowerCase();
    const paidAmt = verified.payAmount ?? verified.amount ?? (amount !== null ? Number(amount) : Number(existing.baseAmount));
    const isVerifiedPaid = verified.isPaid !== undefined ? verified.isPaid === true : finalStatus === 'success';
    if (!isVerifiedPaid || Number(paidAmt) < Number(existing.baseAmount) - 0.01) {
      return { verified: false, status: finalStatus, paidAmt };
    }

    const marked = this.paymentVerify.markZapUpiVerified(cleanTenantId, existing.orderId || orderId, {
      utr: verified.utr || utr,
      txnId: verified.txnId || txnId,
      paidAmount: paidAmt,
    });
    if (marked && !marked.alreadyVerified) {
      this.handleVerifiedPayment(cleanTenantId, marked.payment.jid, {
        verified: true,
        utr: marked.payment.utr,
        payment: marked.payment,
      });
      const session = this.sessions.get(cleanTenantId);
      if (session?.sock && marked.payment.jid) {
        await this.dispatchWhatsAppReply(cleanTenantId, {
          safeJid: assertDirectChatJid(marked.payment.jid),
          replyText: `✅ *Instant ZapUPI Payment Confirmed!*\nOrder: \`${marked.payment.orderId || marked.payment.id}\`\nAmount: ₹${paidAmt}\nUTR: \`${marked.payment.utr}\`\n\nThank you for your payment!`,
          skipQuietHours: true,
        }).catch(() => null);
        await this.deliverPaidReceiptAndFulfillment(cleanTenantId, marked.payment);
      }
    }
    return { verified: true, alreadyVerified: Boolean(marked?.alreadyVerified), payment: marked?.payment || existing };
  }

  async sendUpiPayment(tenantId, jidOrPhone, opts = {}) {
    const cleanTenantId = sanitizeTenantId(tenantId);
    const safeJid = String(jidOrPhone || '').includes('@')
      ? assertDirectChatJid(stripDeviceFromJid(jidOrPhone))
      : assertDirectChatJid(toWhatsAppChatId(jidOrPhone));

    const fullCfg = this.nemotron.getConfig(tenantId);
    if (!opts.mode && fullCfg.upiMode === 'off') {
      return { disabled: true, reason: 'Payment services are turned off for this workspace.' };
    }
    const effectiveMode = (opts.mode || fullCfg.upiMode) === 'test' ? 'test' : 'real';
    const isTest = effectiveMode === 'test';
    let checkoutUrl = String(opts.checkoutUrl || '').trim();
    let zapError = '';
    let orderId = String(opts.orderId || '').trim();

    if (!checkoutUrl && isTest) {
      orderId = orderId || `TEST_${crypto.randomBytes(4).toString('hex').toUpperCase()}`;
      checkoutUrl = `${this.publicBaseUrl}/?payment=sandbox&order_id=${encodeURIComponent(orderId)}&amount=${encodeURIComponent(String(calculatePaymentAmounts(opts.amount).baseAmount))}`;
    } else if (!checkoutUrl && !isTest && fullCfg.zapUpiKey) {
      const calc = calculatePaymentAmounts(opts.amount);
      const genOrderId = `CUST_${crypto.randomBytes(6).toString('hex').toUpperCase()}`;
      try {
        const zOrder = await this.zapupi.createOrder({
          zapKey: fullCfg.zapUpiKey,
          orderId: genOrderId,
          amount: calc.baseAmount,
          customerMobile: extractPhoneFromJid(safeJid),
          remark: opts.note || 'Order Payment',
          webhookUrl: `${this.publicBaseUrl}/api/public/zapupi/customer-webhook/${cleanTenantId}`,
          successUrl: `${this.publicBaseUrl}/?payment=success&order_id=${encodeURIComponent(genOrderId)}`,
          failedUrl: `${this.publicBaseUrl}/?payment=failed&order_id=${encodeURIComponent(genOrderId)}`,
        });
        if (zOrder?.paymentUrl) {
          checkoutUrl = zOrder.paymentUrl;
          orderId = zOrder.orderId || genOrderId;
        }
      } catch (err) {
        zapError = err?.message || 'ZapUPI order error';
      }
    }

    const { upiUrl, text, pa, pn, baseAmount, manualFee, manualTotal, tn, mode } = this.buildUpiPaymentPayload(
      cleanTenantId,
      { ...opts, checkoutUrl, zapError }
    );
    const fullCfgPay = this.nemotron.getConfig(cleanTenantId);
    const pending = this.paymentVerify.recordPendingPayment(cleanTenantId, {
      orderId,
      jid: safeJid,
      baseAmount,
      manualFee,
      manualTotal,
      note: tn,
      upiId: pa,
      mode,
      checkoutUrl,
      expiryMinutes: fullCfgPay.paymentExpiryMinutes,
    });
    this.onStateMutated?.();

    const session = this.sessions.get(cleanTenantId);
    // 1. Send itemized PDF Bill first
    if (session?.sock) {
      try {
        const billPdf = buildPaymentBillPdfBuffer({
          ...pending,
          merchantName: pn,
          customerLabel: `+${extractPhoneFromJid(safeJid) || safeJid}`,
        });
        const sentBill = await session.sock.sendMessage(safeJid, {
          document: billPdf,
          fileName: `bill_${pending.id}.pdf`,
          mimetype: 'application/pdf',
          caption: `📄 *Bill #${pending.id}*\nInstant (0% fee): ₹${baseAmount} · Manual Review (+2%): ₹${manualTotal}`,
        });
        this.trackBotSentId(sentBill?.key?.id);
      } catch {
        // Continue to payment link/QR if PDF send fails
      }
    }

    // 2. Then send Payment QR + both payment options + payment link
    if (upiUrl && session?.sock) {
      try {
        const qrBuffer = await qrcode.toBuffer(upiUrl, { width: 512, margin: 2 });
        const sent = await session.sock.sendMessage(safeJid, {
          image: qrBuffer,
          mimetype: 'image/png',
          caption: `${text}\n\n🔗 *UPI Payment Link:*\n${upiUrl}`,
        });
        this.trackBotSentId(sent?.key?.id);
        return { qrSent: true, billSent: true, paymentId: pending.id, orderId, checkoutUrl, upiUrl, baseAmount, manualFee, manualTotal };
      } catch {
        // Fallback to text message below
      }
    }
    await this.dispatchWhatsAppReply(cleanTenantId, {
      safeJid,
      targetKey: opts.targetKey,
      replyText: upiUrl ? `${text}\n${upiUrl}` : text,
    });
    return { qrSent: false, billSent: true, paymentId: pending.id, orderId, checkoutUrl, upiUrl, baseAmount, manualFee, manualTotal };
  }

  listWorkflows(tenantId) {
    return this.workflows.listWorkflows(sanitizeTenantId(tenantId));
  }

  saveWorkflow(tenantId, payload = {}) {
    return this.workflows.saveWorkflow(sanitizeTenantId(tenantId), payload);
  }

  deleteWorkflow(tenantId, workflowId) {
    return this.workflows.deleteWorkflow(sanitizeTenantId(tenantId), workflowId);
  }

  buildWorkflowHandlers(cleanTenantId, { canonicalRemote, targetKey } = {}) {
    return {
      generateAiReply: async (ctx, nodeConfig = {}) => {
        const res = await this.nemotron.generateReply(
          cleanTenantId,
          canonicalRemote || `${ctx.sender}@s.whatsapp.net`,
          ctx.message,
          {
            pushName: ctx.name,
            extraSystemPrompt: nodeConfig.systemPrompt || undefined,
          }
        );
        return res?.replyText || res?.text || '';
      },
      sendMessage: async (_ctx, text) => {
        if (!canonicalRemote) return;
        await this.dispatchWhatsAppReply(cleanTenantId, {
          safeJid: assertDirectChatJid(canonicalRemote),
          targetKey,
          replyText: text,
          skipQuietHours: true,
        });
      },
      sendPoll: async (_ctx, { question, options, mode, selectableCount }) => {
        if (!canonicalRemote) return;
        await this.sendPoll(cleanTenantId, {
          jid: canonicalRemote,
          question,
          options,
          mode,
          selectableCount,
          skipQuietHours: true,
        });
      },
      sendVoiceNote: async (_ctx, text) => {
        if (!canonicalRemote) return;
        const safeJid = assertDirectChatJid(canonicalRemote);
        const session = this.sessions.get(cleanTenantId);
        if (session?.sock && this.tts?.synthesize) {
          const audio = await this.tts.synthesize(text).catch(() => null);
          if (audio?.buffer) {
            await session.sock.sendMessage(safeJid, {
              audio: audio.buffer,
              mimetype: audio.mimetype || 'audio/ogg; codecs=opus',
              ptt: true,
            });
            return;
          }
        }
        await this.dispatchWhatsAppReply(cleanTenantId, { safeJid, targetKey, replyText: text });
      },
      generateAiImage: async (_ctx, prompt) => {
        if (!canonicalRemote || !this.images?.generateImage) return;
        const safeJid = assertDirectChatJid(canonicalRemote);
        const session = this.sessions.get(cleanTenantId);
        const img = await this.images.generateImage(prompt).catch(() => null);
        if (session?.sock && img?.buffer) {
          await session.sock.sendMessage(safeJid, { image: img.buffer, caption: prompt.slice(0, 120) });
        }
      },
      sendMedia: async (_ctx, { mediaId, caption } = {}) => {
        if (!canonicalRemote || !mediaId) return;
        const safeJid = assertDirectChatJid(canonicalRemote);
        await this.sendVaultMedia(cleanTenantId, safeJid, mediaId, caption);
      },
      sendPaymentLink: async (_ctx, { amount, note, upiId, merchantName } = {}) => {
        if (!canonicalRemote) return;
        const safeJid = assertDirectChatJid(canonicalRemote);
        await this.sendUpiPayment(cleanTenantId, safeJid, { amount, note, upiId, merchantName, targetKey });
      },
      tagLead: async (_ctx, stage) => {
        if (!canonicalRemote) return;
        this.setContactTag(cleanTenantId, canonicalRemote, stage);
      },
      recordAlert: async (_ctx, message) => {
        this.alerts?.recordAlert?.({
          type: 'workflow_alert',
          severity: 'warn',
          tenantId: cleanTenantId,
          message,
        });
      },
      syncSheets: async (ctx, { url, sheetTag } = {}) => {
        const row = {
          event: sheetTag || 'whatsapp_flow',
          phone: ctx.sender,
          name: ctx.name,
          message: ctx.message,
          aiReply: ctx.aiReply || '',
          orderStatus: ctx.orderStatus || '',
        };
        if (url) {
          await fetch(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ timestamp: new Date().toISOString(), tenantId: cleanTenantId, ...row }),
            signal: AbortSignal.timeout(5000),
          }).catch(() => {});
          return;
        }
        await this.webhooks.syncLeadToSheets(cleanTenantId, row);
      },
      lookupOrder: async (ctx, { url, orderId } = {}) => {
        const cfg = this.nemotron.getConfig(cleanTenantId);
        const endpoint = url || cfg.orderLookupUrl || '';
        const extracted = extractOrderQueryId(orderId || ctx.message) || orderId;
        if (!endpoint || !extracted) return { found: false };
        try {
          const res = await this.orders.lookupOrder({
            url: endpoint,
            authHeader: cfg.orderLookupHeader || '',
            orderId: extracted,
            customerPhone: ctx.sender,
          });
          if (!res || res.found === false) return { found: false };
          return {
            found: true,
            status: res.status || res.fulfillmentStatus || 'Confirmed',
            tracking: res.trackingNumber || res.tracking || '',
            summary: res.summary || `Order ${extracted}: ${res.status || 'Confirmed'}`,
          };
        } catch {
          return { found: false };
        }
      },
    };
  }

  async testWorkflow(tenantId, workflowId, payload = {}) {
    const cleanId = sanitizeTenantId(tenantId);
    const wf = this.workflows.getWorkflow(cleanId, workflowId);
    if (!wf) {
      throw new ValidationError('Workflow not found.');
    }
    const event = {
      manual: true,
      dryRun: payload.dryRun !== false,
      message: String(payload.message || 'Hello! What is your price?'),
      sender: String(payload.sender || '919876543210'),
      name: String(payload.name || 'Test Lead'),
      isNewLead: Boolean(payload.isNewLead),
      hour: payload.hour,
    };
    const handlers = this.buildWorkflowHandlers(cleanId, {});
    return this.workflows.executeWorkflow(cleanId, wf, event, handlers);
  }

  enrollSequence(tenantId, sequenceId, { target, contactName = '' } = {}) {
    const cleanId = sanitizeTenantId(tenantId);
    const rawTarget = String(target ?? '').trim();
    const targetJid = rawTarget.includes('@')
      ? assertDirectChatJid(stripDeviceFromJid(rawTarget))
      : toWhatsAppChatId(rawTarget);
    return this.sequences.enrollContact(cleanId, sequenceId, { targetJid, contactName });
  }

  async handleDueSequenceStep({ tenantId, enrollment, message }) {
    const cleanTenantId = sanitizeTenantId(tenantId);
    const session = this.sessions.get(cleanTenantId);
    if (!session || session.status !== SESSION_STATUS.CONNECTED || !session.sock) {
      return false;
    }
    const safeJid = assertDirectChatJid(enrollment.targetJid);
    if (this.nemotron.isOptedOut(cleanTenantId, safeJid)) {
      return true; // Skip opted-out contact cleanly
    }
    await this.dispatchWhatsAppReply(cleanTenantId, {
      safeJid,
      targetKey: null,
      reactionEmoji: null,
      voiceAudio: null,
      replyText: message,
      skipQuietHours: false,
    });
    this.emitStatus(cleanTenantId);
    return true;
  }

  getBookingsOverview(tenantId, dateStr) {
    const cleanId = sanitizeTenantId(tenantId);
    return {
      config: this.bookings.getConfig(cleanId),
      bookings: this.bookings.listBookings(cleanId),
      availableToday: this.bookings.getAvailableSlots(cleanId, dateStr),
    };
  }

  updateBookingConfig(tenantId, updates) {
    const cleanId = sanitizeTenantId(tenantId);
    const config = this.bookings.updateConfig(cleanId, updates);
    this.emitStatus(cleanId);
    return config;
  }

  createBooking(tenantId, payload) {
    const cleanId = sanitizeTenantId(tenantId);
    const booking = this.bookings.createBooking(cleanId, payload);
    this.emitStatus(cleanId);
    return booking;
  }

  cancelBooking(tenantId, bookingId) {
    const cleanId = sanitizeTenantId(tenantId);
    const res = this.bookings.cancelBooking(cleanId, bookingId);
    this.emitStatus(cleanId);
    return res;
  }

  async testOrderLookup(tenantId, { orderId = '1001', phone = '' } = {}) {
    const cleanId = sanitizeTenantId(tenantId);
    const cfg = this.nemotron.getConfig(cleanId);
    return this.orders.lookupOrder({
      url: cfg.orderLookupUrl,
      authHeader: cfg.orderLookupHeader,
      orderId,
      customerPhone: phone,
    });
  }

  listCatalogProducts(tenantId) {
    return this.catalog.listProducts(sanitizeTenantId(tenantId));
  }

  createCatalogProduct(tenantId, payload) {
    const cleanId = sanitizeTenantId(tenantId);
    const created = this.catalog.createProduct(cleanId, payload);
    this.emitStatus(cleanId);
    return created;
  }

  deleteCatalogProduct(tenantId, productId) {
    const cleanId = sanitizeTenantId(tenantId);
    const res = this.catalog.deleteProduct(cleanId, productId);
    this.emitStatus(cleanId);
    return res;
  }

  isWithinBusinessHours(cfg, nowMs = Date.now()) {
    if (!cfg?.businessHoursEnabled) return true;
    const tzOffsetMin = Number(process.env.WA_TZ_OFFSET_MINUTES ?? 330);
    const shifted = new Date(nowMs + tzOffsetMin * 60000);
    const hour = shifted.getUTCHours();
    const start = Number(cfg.businessStartHour ?? 9);
    const end = Number(cfg.businessEndHour ?? 19);
    if (start <= end) {
      return hour >= start && hour < end;
    }
    return hour >= start || hour < end;
  }

  buildMorningDigest(tenantId, nowMs = Date.now()) {
    const cleanId = sanitizeTenantId(tenantId);
    const dashboard = this.nemotron.getChatDashboard(cleanId);
    const funnel = dashboard.leadFunnel || {};
    const today = new Date(nowMs + Number(process.env.WA_TZ_OFFSET_MINUTES ?? 330) * 60000)
      .toISOString()
      .slice(0, 10);
    const bookingsToday = this.bookings
      .listBookings(cleanId)
      .filter((b) => b.status === 'confirmed' && b.date === today);
    const campaigns = this.campaigns.listCampaigns(cleanId);

    const lines = [
      `☀️ *Daily Business Digest (${today})*`,
      `Workspace: *${cleanId}*`,
      `• Total AI Replies: ${dashboard.stats?.totalReplies ?? 0}`,
      `• Leads: ${funnel.total ?? 0} total (${funnel.interested ?? 0} Interested, ${funnel.follow_up ?? 0} Follow-Up, ${funnel.converted ?? 0} Converted)`,
      `• Today's Bookings: ${bookingsToday.length}${bookingsToday.length ? ` (${bookingsToday.map((b) => `${b.time} ${b.contactName || ''}`.trim()).join(', ')})` : ''}`,
      `• Campaigns: ${campaigns.filter((c) => c.status === 'running').length} running, ${campaigns.filter((c) => c.status === 'completed').length} completed`,
    ];
    return lines.join('\n');
  }

  async sendMorningDigest(tenantId, targetPhone = '') {
    const cleanId = sanitizeTenantId(tenantId);
    const session = this.sessions.get(cleanId);
    if (!session || session.status !== SESSION_STATUS.CONNECTED || !session.sock) {
      throw new ValidationError('Connect WhatsApp before sending the Morning Digest.', 400);
    }
    const cfg = this.nemotron.getConfig(cleanId);
    const phone = String(targetPhone || cfg.digestPhone || session.phoneNumber || '').trim();
    if (!phone) {
      throw new ValidationError('Provide a target phone number or connect WhatsApp first.', 400);
    }
    const text = this.buildMorningDigest(cleanId);
    const res = await this.sendMessage(cleanId, { phone, message: text, skipQuietHours: true });
    return { sent: true, phone, text, messageId: res?.messageId || null };
  }

  setContactOptOut(tenantId, target, optedOut = true) {
    const cleanId = sanitizeTenantId(tenantId);
    const res = this.nemotron.setContactOptOut(cleanId, target, optedOut);
    this.emitStatus(cleanId);
    return res;
  }

  async simulateAiReply(tenantId, { message = '', contactName = 'Test Customer', phone = '919999999999' } = {}) {
    const cleanId = sanitizeTenantId(tenantId);
    const cleanMsg = String(message ?? '').trim();
    if (!cleanMsg) {
      throw new ValidationError('Enter a sample customer message to simulate.', 400);
    }

    const simJid = toWhatsAppChatId(phone);
    const fullAiConfig = this.nemotron.getConfig(cleanId);
    const contextParts = [];

    const catalogCtx = this.catalog.buildCatalogContext(cleanId);
    if (catalogCtx) contextParts.push(catalogCtx);

    const bookingCfg = this.bookings.getConfig(cleanId);
    if (bookingCfg.enabled) {
      const today = new Date().toISOString().slice(0, 10);
      const slots = this.bookings.getAvailableSlots(cleanId, today).slice(0, 8);
      contextParts.push(
        `[APPOINTMENT_BOOKING_ENABLED: "${bookingCfg.bookingTitle}", today=${today}, available_today=${slots.join(', ') || 'none'}.]`
      );
    }

    if (fullAiConfig.businessHoursEnabled && !this.isWithinBusinessHours(fullAiConfig)) {
      contextParts.push(
        `[AFTER_HOURS_NOTICE: Business is currently closed (${fullAiConfig.businessStartHour}:00-${fullAiConfig.businessEndHour}:00).]`
      );
    }

    const linkContext = contextParts.length > 0 ? { enrichedContext: contextParts.join('\n\n') } : null;
    const res = await this.nemotron.generateReply(cleanId, simJid, cleanMsg, {
      pushName: contactName,
      linkContext,
      dryRun: true,
    });

    const urgentKeyword = this.nemotron.detectUrgentSentiment(cleanMsg);
    const detectedStage = this.nemotron.classifyLeadIntent(cleanMsg, res.replyText);
    return {
      replyText: res.replyText,
      model: res.model,
      toneMode: res.toneMode,
      urgentKeyword,
      detectedStage,
      catalogIncluded: Boolean(catalogCtx),
      bookingIncluded: Boolean(bookingCfg.enabled),
    };
  }

  exportWorkspaceBackup(tenantId) {
    const cleanId = sanitizeTenantId(tenantId);
    const cfg = this.nemotron.getPublicConfig(cleanId);
    return {
      version: 1,
      exportedAt: new Date().toISOString(),
      tenantId: cleanId,
      aiConfig: {
        personaName: cfg.personaName,
        systemPrompt: cfg.systemPrompt,
        knowledgeBase: cfg.knowledgeBase,
        keywordTriggers: cfg.keywordTriggers,
        ignoreKeywords: cfg.ignoreKeywords,
        autoQualifyLeads: cfg.autoQualifyLeads,
        businessHoursEnabled: cfg.businessHoursEnabled,
        businessStartHour: cfg.businessStartHour,
        businessEndHour: cfg.businessEndHour,
        afterHoursMessage: cfg.afterHoursMessage,
        orderLookupEnabled: cfg.orderLookupEnabled,
        orderLookupUrl: cfg.orderLookupUrl,
      },
      bookingConfig: this.bookings.getConfig(cleanId),
      templates: this.templates.listTemplates(cleanId),
      catalog: this.catalog.listProducts(cleanId),
      sequences: this.sequences.listSequences(cleanId),
    };
  }

  importWorkspaceBackup(tenantId, backup = {}) {
    const cleanId = sanitizeTenantId(tenantId);
    if (!backup || typeof backup !== 'object') {
      throw new ValidationError('Valid workspace backup JSON is required.', 400);
    }
    const counts = { templates: 0, catalog: 0, sequences: 0 };

    if (backup.aiConfig && typeof backup.aiConfig === 'object') {
      this.nemotron.updateConfig(cleanId, backup.aiConfig);
    }
    if (backup.bookingConfig && typeof backup.bookingConfig === 'object') {
      this.bookings.updateConfig(cleanId, backup.bookingConfig);
    }
    if (Array.isArray(backup.templates)) {
      for (const t of backup.templates.slice(0, 50)) {
        if (t?.name && t?.body) {
          this.templates.createTemplate(cleanId, t);
          counts.templates += 1;
        }
      }
    }
    if (Array.isArray(backup.catalog)) {
      for (const p of backup.catalog.slice(0, 50)) {
        if (p?.name && p?.price) {
          this.catalog.createProduct(cleanId, p);
          counts.catalog += 1;
        }
      }
    }
    if (Array.isArray(backup.sequences)) {
      for (const s of backup.sequences.slice(0, 20)) {
        if (s?.name && Array.isArray(s.steps) && s.steps.length > 0) {
          this.sequences.createSequence(cleanId, s);
          counts.sequences += 1;
        }
      }
    }

    this.emitStatus(cleanId);
    return { restored: true, tenantId: cleanId, counts };
  }

  async importKnowledgeBase(tenantId, { mode = 'url', url = '', fileName = 'notes.txt', contentBase64 = '', append = true } = {}) {
    const cleanId = sanitizeTenantId(tenantId);
    let extractedText = '';
    let sourceLabel = '';

    if (mode === 'url') {
      const cleanUrl = String(url ?? '').trim();
      if (!cleanUrl) throw new ValidationError('Website URL is required.', 400);
      const summary = await this.linkService.fetchUrlSummary(cleanUrl);
      if (!summary) {
        throw new ValidationError('Could not extract readable text from that URL.', 400);
      }
      extractedText = [summary.title, summary.excerpt].filter(Boolean).join('\n');
      sourceLabel = cleanUrl;
    } else {
      const rawB64 = String(contentBase64 ?? '').replace(/^data:[^;]+;base64,/i, '').trim();
      if (!rawB64) throw new ValidationError('File content is required.', 400);
      const buffer = Buffer.from(rawB64, 'base64');
      if (buffer.length > 4 * 1024 * 1024) {
        throw new ValidationError('Knowledge base file must be 4 MB or smaller.', 400);
      }
      const res = await this.documentService.extractDocumentText(buffer, { fileName });
      extractedText = res?.text || '';
      sourceLabel = fileName;
    }

    if (!extractedText.trim()) {
      throw new ValidationError('No readable text found in the provided source.', 400);
    }

    const current = this.nemotron.getConfig(cleanId);
    const header = `[Imported from ${sourceLabel}]`;
    const nextKb =
      append && current.knowledgeBase
        ? `${current.knowledgeBase.trim()}\n\n${header}\n${extractedText.trim()}`.slice(0, 12000)
        : `${header}\n${extractedText.trim()}`.slice(0, 12000);

    const updated = this.nemotron.updateConfig(cleanId, { knowledgeBase: nextKb });
    this.emitStatus(cleanId);
    return {
      knowledgeBase: updated.knowledgeBase,
      importedChars: extractedText.trim().length,
      source: sourceLabel,
    };
  }

  async captureInboundLead(tenantId, { phone, name = '', source = 'webhook', stage = 'new', welcomeMessage = '' } = {}) {
    const cleanId = sanitizeTenantId(tenantId);
    const jid = toWhatsAppChatId(phone);
    const cleanName = String(name ?? '').trim();
    const tagRes = this.nemotron.setContactTag(cleanId, jid, stage || 'new');
    this.sequences.autoEnrollByStage(cleanId, tagRes.leadStage, {
      targetJid: jid,
      contactName: cleanName,
    });

    let welcomeResult = null;
    const rawWelcome = String(welcomeMessage ?? '').trim();
    if (rawWelcome) {
      const rendered = rawWelcome
        .replace(/\{\{?\s*name\s*\}\}?/gi, cleanName || 'there')
        .replace(/\{\{?\s*source\s*\}\}?/gi, String(source || 'website'));
      welcomeResult = await this.sendMessage(cleanId, {
        phone,
        message: rendered,
      });
    }

    this.webhooks
      .dispatchEvent(cleanId, 'lead_captured', {
        jid,
        phone: extractPhoneFromJid(jid),
        name: cleanName || null,
        source: String(source || 'webhook'),
        leadStage: tagRes.leadStage,
        welcomeSent: Boolean(welcomeResult),
      })
      .catch(() => {});

    this.emitStatus(cleanId);
    return {
      jid,
      name: cleanName || null,
      source: String(source || 'webhook'),
      leadStage: tagRes.leadStage,
      welcomeSent: Boolean(welcomeResult),
      messageId: welcomeResult?.messageId || null,
    };
  }

  exportContactsCsv(tenantId) {
    const cleanId = sanitizeTenantId(tenantId);
    const dashboard = this.nemotron.getChatDashboard(cleanId);
    const csvEscape = (v) => {
      const s = String(v ?? '').replace(/\r?\n/g, ' ');
      return /[",]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
    };
    const header = ['Name', 'JID', 'Messages', 'VIP', 'Tone', 'Last Modality', 'Paused', 'Last Message', 'Updated At', 'Lead Stage', 'Opted Out'];
    const rows = (dashboard.contacts || []).map((c) => [
      c.pushName || '',
      c.jid || '',
      c.messageCount ?? 0,
      c.isVip ? 'yes' : 'no',
      c.toneOverride || 'default',
      c.lastModality || 'text',
      c.paused ? 'yes' : 'no',
      c.lastMessage || '',
      c.updatedAt || '',
      c.leadStage || '',
      c.optedOut ? 'yes' : 'no',
    ]);
    return [header, ...rows].map((r) => r.map(csvEscape).join(',')).join('\n');
  }

  async notifyExpiringPlanUsers(expiringList = []) {
    for (const item of expiringList) {
      this.alerts.recordAlert({
        type: 'plan_expiring',
        severity: 'warn',
        userId: item.userId,
        message: `@${item.username}'s ${item.planName} expires in ~${item.hoursRemaining}h.`,
      });
      for (const tid of item.ownedTenantIds || []) {
        const session = this.sessions.get(tid);
        if (session?.status === SESSION_STATUS.CONNECTED && session?.sock?.user?.id) {
          const selfJid = stripDeviceFromJid(session.sock.user.id);
          if (isDirectChatJid(selfJid)) {
            await session.sock
              .sendMessage(selfJid, {
                text: `⏰ *Plan Expiry Reminder:* Your *${item.planName}* expires in ~${item.hoursRemaining}h. Open *Plans & Billing* on your dashboard to renew!`,
              })
              .catch(() => {});
            break;
          }
        }
      }
    }
  }

  getAiConfig(tenantId) {
    return this.nemotron.getPublicConfig(tenantId);
  }

  updateAiConfig(tenantId, updates) {
    const updated = this.nemotron.updateConfig(tenantId, updates);
    this.emitStatus(tenantId);
    return updated;
  }

  testAiConnection(tenantId, prompt) {
    return this.nemotron.testConnection(tenantId, prompt);
  }

  clearAiHistory(tenantId, senderJid = null) {
    this.nemotron.clearHistory(tenantId, senderJid);
    this.emitStatus(tenantId);
    return { cleared: true };
  }

  listContacts(tenantId) {
    const cleanTenantId = sanitizeTenantId(tenantId);
    const ai = this.nemotron.getPublicConfig(cleanTenantId);
    return {
      filterMode: ai.contactFilterMode,
      whitelist: ai.whitelistContacts,
      blacklist: ai.blacklistContacts,
      humanTakeoverEnabled: ai.humanTakeoverEnabled,
      humanTakeoverMinutes: ai.humanTakeoverMinutes,
      contacts: this.nemotron.listContacts(cleanTenantId),
    };
  }

  pauseContact(tenantId, target, options = {}) {
    const cleanTenantId = sanitizeTenantId(tenantId);
    const entry = this.nemotron.pauseContact(cleanTenantId, target, options);
    this.emitToTenant(cleanTenantId, 'whatsapp:contact_paused', {
      tenantId: cleanTenantId,
      ...entry,
    });
    this.emitStatus(cleanTenantId);
    if (options.reason === 'phone_reply' || options.reason === 'urgent_escalation') {
      this.sendHandoffSummary(cleanTenantId, entry.jid || target, options.reason, options.label).catch(() => {});
    }
    return entry;
  }

  async sendHandoffSummary(tenantId, targetJid, reason = 'Human takeover', pushName = '') {
    const cleanTenantId = sanitizeTenantId(tenantId);
    const cfg = this.nemotron.getPublicConfig(cleanTenantId);
    if (!cfg.handoffSummaryEnabled) return null;
    const hist = this.nemotron.getChatHistory(cleanTenantId, targetJid);
    const summary = buildExtractiveHandoffSummary({
      pushName: pushName || hist.pushName || '',
      jid: hist.jid || targetJid,
      messages: hist.messages,
      reason,
    });
    const session = this.sessions.get(cleanTenantId);
    const destPhone = cfg.ownerAlertPhone || (session?.sock?.user?.id ? stripDeviceFromJid(session.sock.user.id) : '');
    if (!destPhone) return null;
    await this.sendMessage(cleanTenantId, { phone: destPhone, message: summary }).catch(() => {});
    return { sent: true, to: destPhone };
  }

  resumeContact(tenantId, target) {
    const cleanTenantId = sanitizeTenantId(tenantId);
    const res = this.nemotron.resumeContact(cleanTenantId, target);
    this.emitToTenant(cleanTenantId, 'whatsapp:contact_resumed', {
      tenantId: cleanTenantId,
      ...res,
    });
    this.emitStatus(cleanTenantId);
    return res;
  }

  setContactTone(tenantId, target, mode) {
    const cleanTenantId = sanitizeTenantId(tenantId);
    const res = this.nemotron.setContactTone(cleanTenantId, target, mode);
    this.emitStatus(cleanTenantId);
    return res;
  }

  setContactTag(tenantId, target, stage) {
    const cleanTenantId = sanitizeTenantId(tenantId);
    const res = this.nemotron.setContactTag(cleanTenantId, target, stage);
    this.emitStatus(cleanTenantId);
    const cfg = this.nemotron.getPublicConfig(cleanTenantId);
    if (cfg.googleSheetsWebhookUrl) {
      this.growth
        .syncLeadToGoogleSheets(cfg.googleSheetsWebhookUrl, {
          tenantId: cleanTenantId,
          jid: res?.jid || target,
          phone: extractPhoneFromJid(res?.jid || target) || target,
          stage: res?.leadStage || stage,
          source: res?.leadSource || '',
          assignedTo: res?.assignedTo || '',
        })
        .catch(() => {});
    }
    if ((res?.leadStage || stage) === 'converted' && cfg.reviewCollectorEnabled && cfg.googleReviewUrl) {
      this.growth.scheduleReviewRequest(cleanTenantId, res.jid, {
        delayHours: cfg.reviewDelayHours,
        googleReviewUrl: cfg.googleReviewUrl,
      });
      if (!cfg.reviewDelayHours) {
        this.growth.processDueReviews().catch(() => {});
      }
    }
    this.webhooks
      .syncLeadToSheets(cleanTenantId, {
        event: 'lead_stage',
        phone: extractPhoneFromJid(res?.jid || target) || target,
        stage: res?.leadStage || stage,
      })
      .catch(() => {});
    return res;
  }

  assignContactSeat(tenantId, target, assignedTo = '') {
    const cleanTenantId = sanitizeTenantId(tenantId);
    const res = this.nemotron.setContactMeta(cleanTenantId, target, { assignedTo });
    this.emitStatus(cleanTenantId);
    return res;
  }

  getAnalytics(tenantId) {
    return this.nemotron.getAnalytics(sanitizeTenantId(tenantId));
  }

  getChatDashboard(tenantId) {
    return this.nemotron.getChatDashboard(sanitizeTenantId(tenantId));
  }

  getChatHistory(tenantId, target) {
    return this.nemotron.getChatHistory(sanitizeTenantId(tenantId), target);
  }

  listControllableChats(cleanTenantId) {
    return this.nemotron
      .listContacts(cleanTenantId)
      .filter((c) => c?.jid && !this.isSelfChatTarget(cleanTenantId, c.jid));
  }

  resolveSelfChatTarget(cleanTenantId, rawTarget, { allowNewPhone = false } = {}) {
    const query = String(rawTarget ?? '').trim();
    if (!query) return null;
    const contacts = this.listControllableChats(cleanTenantId);

    const indexMatch = query.match(/^#?(\d{1,3})$/);
    if (indexMatch) {
      const idx = Number(indexMatch[1]) - 1;
      if (idx >= 0 && idx < contacts.length) {
        return contacts[idx];
      }
      return null;
    }

    const digits = query.replace(/[^\d]/g, '');
    if (digits.length >= 7) {
      const byPhone = contacts.find((c) => {
        const cDigits = (extractPhoneFromJid(c.jid) || c.jid).replace(/[^\d]/g, '');
        return cDigits.endsWith(digits) || digits.endsWith(cDigits);
      });
      if (byPhone) return byPhone;
      if (allowNewPhone) {
        return { jid: toWhatsAppChatId(digits), pushName: `+${digits}` };
      }
    }

    const lower = query.toLowerCase();
    return (
      contacts.find(
        (c) =>
          String(c.pushName || '').toLowerCase().includes(lower) ||
          String(c.jid || '').toLowerCase().includes(lower)
      ) || null
    );
  }

  async executeSelfChatControlCommand(cleanTenantId, slashCmd, { safeJid = null } = {}) {
    const contacts = this.listControllableChats(cleanTenantId);
    const formatContactLabel = (c) => {
      const phone = extractPhoneFromJid(c.jid) || c.jid;
      return c.pushName ? `${c.pushName} (+${phone})` : `+${phone}`;
    };

    if (slashCmd.name === 'chats') {
      if (contacts.length === 0) {
        return '📭 No customer chats recorded yet.';
      }
      const lines = contacts.slice(0, 15).map((c, i) => {
        const status = c.paused ? '⏸️ PAUSED' : '🤖 AI ON';
        const stage = c.leadStage ? ` [${c.leadStage}]` : '';
        const preview = String(c.lastMessage || '').replace(/\s+/g, ' ').slice(0, 38);
        return `*#${i + 1}* ${formatContactLabel(c)} — ${status}${stage}${preview ? `\n   _${preview}_` : ''}`;
      });
      return [
        `💬 *Recent Chats (${contacts.length}):*`,
        ...lines,
        '',
        'Tip: Use `/pause #1`, `/resume #1`, `/history #1`, or `/send #1 Hello!`',
      ].join('\n');
    }

    if (slashCmd.name === 'chat_history') {
      const target = this.resolveSelfChatTarget(cleanTenantId, slashCmd.arg);
      if (!target) {
        return '❓ Chat not found. Run `/chats` first, then `/history #1` or `/history <name|phone>`.';
      }
      const hist = this.nemotron.getChatHistory(cleanTenantId, target.jid);
      const msgs = (hist?.messages || []).slice(-6);
      if (msgs.length === 0) {
        return `📭 No saved messages for *${formatContactLabel(target)}*.`;
      }
      const lines = msgs.map((m) => `${m.role === 'user' ? '👤' : '🤖'} ${String(m.content || '').slice(0, 140)}`);
      return [`📜 *Last ${msgs.length} messages with ${formatContactLabel(target)}:*`, ...lines].join('\n');
    }

    if (slashCmd.name === 'send_chat') {
      const arg = String(slashCmd.arg || '').trim();
      let rawTarget = '';
      let text = '';
      if (arg.includes('|')) {
        const pipeIdx = arg.indexOf('|');
        rawTarget = arg.slice(0, pipeIdx).trim();
        text = arg.slice(pipeIdx + 1).trim();
      } else {
        const m = arg.match(/^(\S+)\s+([\s\S]+)$/);
        if (m) {
          rawTarget = m[1];
          text = m[2].trim();
        }
      }
      if (!rawTarget || !text) {
        return 'Usage: `/send #1 Hello!` or `/send John | Hello!` or `/send 919876543210 Hello!`';
      }
      const target = this.resolveSelfChatTarget(cleanTenantId, rawTarget, { allowNewPhone: true });
      if (!target) {
        return `❓ Could not find chat "${rawTarget}". Run \`/chats\` or use \`/send <phone> <message>\`.`;
      }
      const sent = await this.sendMessage(cleanTenantId, {
        jid: target.jid,
        message: text,
        skipQuietHours: true,
      });
      return `✅ *Sent to ${formatContactLabel(target)}:*\n"${text}"${sent?.queued ? ' (paced queue)' : ''}`;
    }

    if (slashCmd.name === 'pause_chat') {
      const parts = String(slashCmd.arg || '').trim().split(/\s+/).filter(Boolean);
      if (parts.length === 0) return 'Usage: `/pause #1 [minutes]` or `/pause <name|phone> [minutes]`';
      const maybeMins = parts.length > 1 && /^\d+$/.test(parts[parts.length - 1]) ? Number(parts.pop()) : 60;
      const target = this.resolveSelfChatTarget(cleanTenantId, parts.join(' '));
      if (!target) return '❓ Chat not found. Run `/chats` first.';
      this.pauseContact(cleanTenantId, target.jid, { durationMinutes: Math.max(1, maybeMins), reason: 'self_chat' });
      return `⏸️ *AI Paused* for *${formatContactLabel(target)}* (${maybeMins}m). Use \`/resume ${parts.join(' ')}\` anytime.`;
    }

    if (slashCmd.name === 'resume_chat') {
      const target = this.resolveSelfChatTarget(cleanTenantId, slashCmd.arg);
      if (!target) return '❓ Chat not found. Run `/chats` first.';
      this.resumeContact(cleanTenantId, target.jid);
      return `▶️ *AI Resumed* for *${formatContactLabel(target)}*.`;
    }

    if (slashCmd.name === 'tone_chat') {
      const parts = String(slashCmd.arg || '').trim().split(/\s+/).filter(Boolean);
      const mode = (parts.pop() || '').toLowerCase();
      if (!['normal', 'polite', 'savage'].includes(mode) || parts.length === 0) {
        return 'Usage: `/tone #1 <normal|polite|savage>`';
      }
      const target = this.resolveSelfChatTarget(cleanTenantId, parts.join(' '));
      if (!target) return '❓ Chat not found. Run `/chats` first.';
      this.setContactTone(cleanTenantId, target.jid, mode);
      return `🎭 *Tone updated* for *${formatContactLabel(target)}* → \`${mode}\`.`;
    }

    if (slashCmd.name === 'tag_chat') {
      const parts = String(slashCmd.arg || '').trim().split(/\s+/).filter(Boolean);
      const stage = (parts.pop() || '').toLowerCase();
      const allowedStages = ['new', 'interested', 'follow_up', 'converted', 'archived'];
      if (!allowedStages.includes(stage) || parts.length === 0) {
        return 'Usage: `/tag #1 <new|interested|follow_up|converted|archived>`';
      }
      const target = this.resolveSelfChatTarget(cleanTenantId, parts.join(' '));
      if (!target) return '❓ Chat not found. Run `/chats` first.';
      this.setContactTag(cleanTenantId, target.jid, stage);
      return `🏷️ *CRM Stage updated* for *${formatContactLabel(target)}* → \`${stage}\`.`;
    }

    if (slashCmd.name === 'ai_toggle') {
      const mode = String(slashCmd.arg || '').trim().toLowerCase();
      if (mode === 'on' || mode === 'enable') {
        this.updateAiConfig(cleanTenantId, { enabled: true });
        return '🤖 *AI Auto-Reply is now ON* for this workspace.';
      }
      if (mode === 'off' || mode === 'disable') {
        this.updateAiConfig(cleanTenantId, { enabled: false });
        return '🛑 *AI Auto-Reply is now OFF* for this workspace.';
      }
      const cfg = this.nemotron.getPublicConfig(cleanTenantId);
      return `🤖 AI Auto-Reply is currently *${cfg.enabled ? 'ON' : 'OFF'}* (${cfg.model}). Use \`/ai on\` or \`/ai off\`.`;
    }

    if (slashCmd.name === 'pay') {
      const parts = String(slashCmd.arg || '').trim().split(/\s+/).filter(Boolean);
      const amount = parts[0] && /^\d+(?:\.\d+)?$/.test(parts[0]) ? parts.shift() : '499';
      const note = parts.join(' ') || 'Order Payment';
      if (safeJid) {
        const res = await this.sendUpiPayment(cleanTenantId, safeJid, { amount, note });
        if (res.qrSent) return '';
      }
      return this.buildUpiPaymentMessage(cleanTenantId, { amount, note });
    }

    if (slashCmd.name === 'approve_payment') {
      const utrOrId = String(slashCmd.arg || '').trim();
      if (!utrOrId) return 'Usage: `/approve <12-digit-utr-or-pay-id>`';
      try {
        const res = await this.approvePayment(cleanTenantId, utrOrId);
        return `✅ Approved payment *${res.payment.id}* (₹${res.payment.manualTotal || res.payment.amount}, UTR: \`${res.payment.utr || '-'}\`). Customer notified!`;
      } catch (err) {
        return `⚠️ ${err?.message || 'Could not approve payment'}`;
      }
    }

    if (slashCmd.name === 'reject_payment') {
      const parts = String(slashCmd.arg || '').trim().split(/\s+/).filter(Boolean);
      const utrOrId = parts.shift() || '';
      const reason = parts.join(' ') || 'Payment not received in bank';
      if (!utrOrId) return 'Usage: `/reject <12-digit-utr-or-pay-id> [reason]`';
      try {
        const res = await this.rejectPayment(cleanTenantId, utrOrId, reason);
        return `❌ Rejected payment *${res.payment.id}* (UTR: \`${res.payment.utr || '-'}\`). Customer notified.`;
      } catch (err) {
        return `⚠️ ${err?.message || 'Could not reject payment'}`;
      }
    }

    if (slashCmd.name === 'flows_ctrl') {
      const flows = this.workflows.listWorkflows(cleanTenantId);
      const parts = String(slashCmd.arg || '').trim().split(/\s+/).filter(Boolean);
      if (parts.length >= 2) {
        const action = parts.pop().toLowerCase();
        const query = parts.join(' ');
        const idxMatch = query.match(/^#?(\d+)$/);
        const targetFlow = idxMatch
          ? flows[Number(idxMatch[1]) - 1]
          : flows.find((f) => f.id === query || f.name.toLowerCase().includes(query.toLowerCase()));
        if (!targetFlow) return '❓ Workflow not found. Send `/flows` to list them.';
        const enabled = action === 'on' || action === 'enable' || action === 'start';
        const updated = this.workflows.saveWorkflow(cleanTenantId, { ...targetFlow, enabled });
        return `⚡ Workflow *${updated.name}* is now *${updated.enabled ? 'ACTIVE' : 'PAUSED'}*.`;
      }
      if (flows.length === 0) {
        return '📭 No Flow Builder workflows saved yet. Create one in the *Flow Builder* tab.';
      }
      return [
        `⚡ *Flow Builder Workflows (${flows.length}):*`,
        ...flows.map((f, i) => `*#${i + 1}* ${f.name} — ${f.enabled ? '🟢 ACTIVE' : '⏸️ PAUSED'} (${f.nodes?.length || 0} nodes)`),
        '',
        'Tip: `/flow #1 on` or `/flow #1 off`',
      ].join('\n');
    }

    return SLASH_HELP_TEXT;
  }

  setBusyMode(tenantId, opts = {}) {
    const cleanTenantId = sanitizeTenantId(tenantId);
    const updated = this.nemotron.setBusyMode(cleanTenantId, opts);
    this.emitStatus(cleanTenantId);
    return updated;
  }

  getCatchupDigest(tenantId) {
    return this.nemotron.getCatchupDigest(sanitizeTenantId(tenantId));
  }

  clearCatchupDigest(tenantId) {
    const cleanTenantId = sanitizeTenantId(tenantId);
    const res = this.nemotron.clearCatchupDigest(cleanTenantId);
    this.emitStatus(cleanTenantId);
    return res;
  }

  listReminders(tenantId) {
    return this.reminders.listReminders(sanitizeTenantId(tenantId));
  }

  createReminder(tenantId, { target, when, dueAtMs, message, kind = 'reminder' } = {}) {
    const cleanTenantId = sanitizeTenantId(tenantId);
    const session = this.sessions.get(cleanTenantId);
    let targetJid = null;
    const rawTarget = String(target ?? '').trim();

    if (!rawTarget || rawTarget.toLowerCase() === 'self') {
      if (session?.sock?.user?.id) {
        targetJid = stripDeviceFromJid(session.sock.user.id);
      } else if (session?.phoneNumber) {
        targetJid = toWhatsAppChatId(session.phoneNumber);
      } else {
        throw new ValidationError('Connect WhatsApp or specify a recipient phone number for the reminder.', 400);
      }
    } else {
      targetJid = rawTarget.includes('@') ? assertDirectChatJid(stripDeviceFromJid(rawTarget)) : toWhatsAppChatId(rawTarget);
    }

    const entry = this.reminders.createReminder(cleanTenantId, {
      targetJid,
      when,
      dueAtMs,
      message,
      kind,
    });
    this.emitStatus(cleanTenantId);
    return entry;
  }

  cancelReminder(tenantId, reminderId) {
    const cleanTenantId = sanitizeTenantId(tenantId);
    const res = this.reminders.cancelReminder(cleanTenantId, reminderId);
    this.emitStatus(cleanTenantId);
    return res;
  }

  async synthesizeVoicePreview(tenantId, { text, voice, autoLanguageVoice, isVip } = {}) {
    const cleanTenantId = sanitizeTenantId(tenantId);
    const aiPublic = this.nemotron.getPublicConfig(cleanTenantId);
    const sample = String(text || 'Hey! Your bilingual WhatsApp AI voice note is working live.').slice(0, 250);
    const audio = await this.tts.synthesizeVoiceNote(sample, {
      voice: voice || aiPublic.voiceName,
      vipVoiceName: aiPublic.vipVoiceName,
      isVip: Boolean(isVip),
      autoLanguageVoice: autoLanguageVoice !== undefined ? Boolean(autoLanguageVoice) : aiPublic.autoLanguageVoice,
    });
    if (!audio?.buffer) {
      throw new ValidationError('TTS returned empty audio preview', 502);
    }
    return {
      audioBase64: audio.buffer.toString('base64'),
      mimetype: audio.mimetype,
      voice: audio.voice,
      format: audio.format,
    };
  }

  /**
   * Reserve daily image quota, resolve tenant/shared API key policy, and generate a WhatsApp-safe image.
   */
  async generateQuotaCheckedImage(cleanTenantId, prompt, mode = 'imagine', existingAiPublic = null) {
    const quota = this.assertNotSuspended(cleanTenantId);
    const rawConfig = this.nemotron.getConfig(cleanTenantId);
    const { apiKey } = this.nemotron.resolveTenantApiKey(cleanTenantId, rawConfig);
    const aiPublic = existingAiPublic || this.nemotron.getPublicConfig(cleanTenantId);
    this.pacer.reserveImageQuota(cleanTenantId, quota?.dailyImageCap);

    const generated = await this.imageService.generateImage(prompt, {
      mode,
      apiKey,
      provider: aiPublic.provider,
      baseUrl: aiPublic.baseUrl,
      model: aiPublic.imageGenModel,
      endpoint: aiPublic.imageGenEndpoint,
    });

    return { generated, quota };
  }

  async generateImagePreview(tenantId, { prompt, mode = 'imagine' } = {}) {
    const cleanTenantId = sanitizeTenantId(tenantId);
    const { generated, quota } = await this.generateQuotaCheckedImage(cleanTenantId, prompt, mode);

    return {
      imageBase64: generated.buffer.toString('base64'),
      mimetype: generated.mimetype,
      model: generated.model,
      prompt: generated.prompt,
      mode: generated.mode,
      latencyMs: generated.latencyMs,
      pacing: this.pacer.getTenantStats(cleanTenantId, quota || {}),
    };
  }

  async handleDueReminder(reminder) {
    const cleanTenantId = sanitizeTenantId(reminder.tenantId);
    const session = this.sessions.get(cleanTenantId);
    if (!session || session.status !== SESSION_STATUS.CONNECTED || !session.sock) {
      return false;
    }
    const safeJid = assertDirectChatJid(reminder.targetJid);
    const isFollowUp = reminder.kind === 'followup';
    await this.dispatchWhatsAppReply(cleanTenantId, {
      safeJid,
      targetKey: null,
      reactionEmoji: null,
      voiceAudio: null,
      replyText: isFollowUp ? reminder.message : `⏰ *Reminder:* ${reminder.message}`,
      skipQuietHours: !isFollowUp,
    });
    this.emitToTenant(cleanTenantId, 'whatsapp:reminder_sent', {
      tenantId: cleanTenantId,
      reminder,
      timestamp: this.formatTimestamp(),
    });
    this.emitStatus(cleanTenantId);
    return true;
  }

  listSessions() {
    const tenantIds = new Set(this.sessions.keys());
    const sessionsRoot = getSessionsRoot(this.sessionsBaseDir, this.sessionsDirName);

    if (fs.existsSync(sessionsRoot)) {
      for (const entry of fs.readdirSync(sessionsRoot, { withFileTypes: true })) {
        if (entry.isDirectory() && entry.name.startsWith('session_')) {
          const id = entry.name.slice('session_'.length);
          if (id) tenantIds.add(id);
        }
      }
      const aiDir = path.join(sessionsRoot, 'ai_configs');
      if (fs.existsSync(aiDir)) {
        for (const entry of fs.readdirSync(aiDir, { withFileTypes: true })) {
          if (entry.isFile() && entry.name.startsWith('ai_') && entry.name.endsWith('.json')) {
            const id = entry.name.slice('ai_'.length, -'.json'.length);
            if (id) tenantIds.add(id);
          }
        }
      }
    }

    const list = [];
    for (const rawId of tenantIds) {
      try {
        const cleanId = sanitizeTenantId(rawId);
        const session = this.sessions.get(cleanId);
        const ai = this.nemotron.getPublicConfig(cleanId);
        const quota = this.getQuota(cleanId);
        const pacing = this.pacer.getTenantStats(cleanId, quota || {});
        list.push({
          tenantId: cleanId,
          status: session?.status ?? SESSION_STATUS.DISCONNECTED,
          phoneNumber: session?.phoneNumber ?? null,
          name: session?.name ?? null,
          aiEnabled: ai.enabled,
          hasApiKey: ai.hasApiKey,
          dailySent: pacing.dailySent,
          dailyCap: pacing.dailyCap,
          dailyImages: pacing.dailyImages,
          dailyImageCap: pacing.dailyImageCap,
        });
      } catch {
        // Ignore invalid folders
      }
    }

    return list.sort((a, b) => a.tenantId.localeCompare(b.tenantId));
  }

  emitStatus(tenantId) {
    const statusPayload = this.getStatus(tenantId);
    this.emitToTenant(tenantId, 'whatsapp:status', statusPayload);
    return statusPayload;
  }

  clearSessionTimers(session) {
    if (!session) return;
    if (session.watchdogTimer) {
      clearTimeout(session.watchdogTimer);
      session.watchdogTimer = null;
    }
    if (session.reconnectTimer) {
      clearTimeout(session.reconnectTimer);
      session.reconnectTimer = null;
    }
  }

  closeSocketQuietly(sock) {
    if (!sock) return;
    try {
      sock.end?.();
    } catch {
      // Ignore socket close errors
    }
  }

  createProxyAgent() {
    if (!this.proxyUrl) return null;
    if (/^socks/i.test(this.proxyUrl)) {
      return new SocksProxyAgent(this.proxyUrl);
    }
    return new HttpsProxyAgent(this.proxyUrl);
  }

  async resolveWebVersion() {
    const agent = this.createProxyAgent();
    let timeoutHandle = null;
    try {
      const controller = new AbortController();
      const timeoutPromise = new Promise((_, reject) => {
        timeoutHandle = setTimeout(() => {
          controller.abort();
          reject(new Error('Version fetch timed out'));
        }, this.versionTimeoutMs);
      });

      const result = await Promise.race([
        this.baileys.fetchLatestWaWebVersion({
          signal: controller.signal,
          ...(agent ? { agent } : {}),
        }),
        timeoutPromise,
      ]);

      if (Array.isArray(result?.version) && result.version.length === 3) {
        if (
          this.hasCustomDefaultVersion ||
          (result?.isLatest !== false && result.version[2] >= this.baileys.defaultVersion[2])
        ) {
          return result.version;
        }
        return this.baileys.defaultVersion;
      }
    } catch {
      // Try Baileys GitHub/CDN version next
    } finally {
      if (timeoutHandle) clearTimeout(timeoutHandle);
    }

    if (typeof this.baileys.fetchLatestBaileysVersion === 'function' && !this.hasCustomDefaultVersion) {
      try {
        const fallbackRes = await Promise.race([
          this.baileys.fetchLatestBaileysVersion(),
          new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), 3000)),
        ]);
        if (
          fallbackRes?.isLatest !== false &&
          Array.isArray(fallbackRes?.version) &&
          fallbackRes.version.length === 3 &&
          fallbackRes.version[2] >= this.baileys.defaultVersion[2]
        ) {
          return fallbackRes.version;
        }
      } catch {
        // Fall through to defaultVersion
      }
    }

    return this.baileys.defaultVersion;
  }

  startWatchdog(cleanTenantId, session) {
    if (session.watchdogTimer) {
      clearTimeout(session.watchdogTimer);
    }
    session.watchdogTimer = setTimeout(() => {
      const current = this.sessions.get(cleanTenantId);
      if (!current || current !== session) return;
      if (
        current.status !== SESSION_STATUS.INITIALIZING &&
        current.status !== SESSION_STATUS.AUTHENTICATING
      ) {
        return;
      }

      this.closeSocketQuietly(current.sock);
      current.sock = null;
      current.status = SESSION_STATUS.FAILED;
      current.error = 'Connection initialization timed out after 45 seconds. Click Retry to try again.';
      current.updatedAt = this.formatTimestamp();
      this.clearSessionTimers(current);
      this.alerts.recordAlert({
        type: 'session_timeout',
        severity: 'error',
        tenantId: cleanTenantId,
        userId: this.getQuota(cleanTenantId)?.id || null,
        message: `Workspace ${cleanTenantId} timed out during initialization (45s).`,
        dedupeKey: `timeout:${cleanTenantId}`,
      });
      this.emitStatus(cleanTenantId);
    }, this.watchdogTimeoutMs);

    if (typeof session.watchdogTimer.unref === 'function') {
      session.watchdogTimer.unref();
    }
  }

  /**
   * Initialize a per-tenant WhatsApp connection following the 7-step flow.
   */
  async initializeSession(tenantId, forceNew = false, options = {}) {
    const keepAuthenticating = options.keepAuthenticating === true;
    const isReconnect = options.isReconnect === true;

    // 1. Clean tenant ID and verify account quota & capacity
    const cleanTenantId = sanitizeTenantId(tenantId);
    const quota = this.assertNotSuspended(cleanTenantId);
    const sessionPath = getSessionPath(cleanTenantId, this.sessionsBaseDir, this.sessionsDirName);
    const existing = this.sessions.get(cleanTenantId);

    if (!existing && this.maxActiveSessions > 0) {
      let activeCount = 0;
      for (const s of this.sessions.values()) {
        if (s.status !== SESSION_STATUS.DISCONNECTED && s.status !== SESSION_STATUS.FAILED) {
          activeCount += 1;
        }
      }
      if (activeCount >= this.maxActiveSessions) {
        this.alerts.recordAlert({
          type: 'capacity_reached',
          severity: 'warn',
          tenantId: cleanTenantId,
          userId: quota?.id || null,
          message: `Gateway hit active session cap (${activeCount}/${this.maxActiveSessions}) when connecting ${cleanTenantId}.`,
          dedupeKey: `cap:${this.maxActiveSessions}`,
        });
        throw new ValidationError(
          `Gateway concurrent session capacity reached (${activeCount}/${this.maxActiveSessions}). Please try again later.`,
          503
        );
      }
    }

    // 2. If already connected or QR/code/startup already active (when not forcing new or reconnecting), avoid duplicate work
    if (existing) {
      if (existing.status === SESSION_STATUS.CONNECTED) {
        return this.getStatus(cleanTenantId);
      }
      if (
        !forceNew &&
        !isReconnect &&
        !existing.awaitingReconnect &&
        (existing.status === SESSION_STATUS.QR_READY ||
          existing.status === SESSION_STATUS.CODE_READY ||
          existing.status === SESSION_STATUS.AUTHENTICATING ||
          existing.status === SESSION_STATUS.INITIALIZING)
      ) {
        return this.getStatus(cleanTenantId);
      }

      // 3. Previous attempt is stuck, failed, reconnecting, or forceNew requested: close old socket and timers
      this.clearSessionTimers(existing);
      const oldSock = existing.sock;
      existing.sock = null;
      this.closeSocketQuietly(oldSock);
    }

    // 4. If forceNew is used (and not already CONNECTED), wipe stale creds on disk & Postgres for a guaranteed fresh QR
    if (forceNew) {
      if (fs.existsSync(sessionPath)) {
        fs.rmSync(sessionPath, { recursive: true, force: true });
      }
      if (this.pgAuthPool && !this.hasCustomMultiFileAuth) {
        await deletePostgresAuthState(this.pgAuthPool, cleanTenantId).catch(() => {});
      }
    }

    fs.mkdirSync(sessionPath, { recursive: true });

    const session = {
      tenantId: cleanTenantId,
      sessionPath,
      sock: null,
      status: keepAuthenticating ? SESSION_STATUS.AUTHENTICATING : SESSION_STATUS.INITIALIZING,
      qrCode: null,
      pairingCode: null,
      phoneNumber: forceNew ? null : existing?.phoneNumber ?? null,
      name: forceNew ? null : existing?.name ?? null,
      error: isReconnect ? (existing?.error ?? null) : null,
      updatedAt: this.formatTimestamp(),
      watchdogTimer: null,
      reconnectTimer: null,
      awaitingReconnect: false,
      reconnectAttempts: isReconnect ? (existing?.reconnectAttempts ?? 0) : 0,
      generation: (existing?.generation ?? 0) + 1,
    };

    const activeGeneration = session.generation;
    this.sessions.set(cleanTenantId, session);
    this.emitStatus(cleanTenantId);

    // 7. Start the 45-second watchdog immediately so stalled initialization always times out
    this.startWatchdog(cleanTenantId, session);

    try {
      // 5. Load saved credentials from Postgres (when enabled) or local `.wa_sessions/` disk
      const { state, saveCreds } =
        this.pgAuthPool && !this.hasCustomMultiFileAuth
          ? await usePostgresAuthState(this.pgAuthPool, cleanTenantId, { sessionPath })
          : await this.baileys.useMultiFileAuthState(sessionPath);

      // Guard if another initializeSession or disconnect replaced this attempt while awaiting disk/network
      if (this.sessions.get(cleanTenantId)?.generation !== activeGeneration) {
        return this.getStatus(cleanTenantId);
      }

      const version = await this.resolveWebVersion();

      if (this.sessions.get(cleanTenantId)?.generation !== activeGeneration) {
        return this.getStatus(cleanTenantId);
      }

      // 6. Create the WhatsApp socket and start listening for events
      const browserChoices = [
        this.baileys.Browsers.macOS?.('Chrome'),
        this.baileys.Browsers.ubuntu?.('Chrome'),
        this.baileys.Browsers.windows?.('Chrome'),
      ].filter(Boolean);
      const selectedBrowser = browserChoices[(session.reconnectAttempts || 0) % Math.max(1, browserChoices.length)] || ['Mac OS', 'Chrome', '14.0'];
      const proxyAgent = this.createProxyAgent();
      console.log(`[WA-Connect] ${cleanTenantId}`, {
        version,
        hasProxy: Boolean(proxyAgent),
        registered: Boolean(state?.creds?.registered),
        browser: selectedBrowser,
      });

      const sock = this.baileys.makeWASocket({
        version,
        auth: {
          creds: state.creds,
          keys: this.baileys.makeCacheableSignalKeyStore(state.keys, this.logger),
        },
        logger: this.logger,
        printQRInTerminal: false,
        browser: selectedBrowser,
        ...(proxyAgent ? { agent: proxyAgent, fetchAgent: proxyAgent } : {}),
        syncFullHistory: false,
        shouldSyncHistoryMessage: () => true,
        markOnlineOnConnect: true,
        connectTimeoutMs: 60000,
        keepAliveIntervalMs: 25000,
      });

      session.sock = sock;

      const isCurrentSocket = () => {
        const current = this.sessions.get(cleanTenantId);
        return Boolean(current && current.generation === activeGeneration && current.sock === sock);
      };

      sock.ev.on('creds.update', async () => {
        try {
          await saveCreds();
          this.onStateMutated?.();
        } catch {
          // Ignore transient credential save errors
        }

        if (!isCurrentSocket()) return;

        if (
          isCredsLinked(state.creds) &&
          session.status !== SESSION_STATUS.CONNECTED &&
          session.status !== SESSION_STATUS.AUTHENTICATING
        ) {
          if (session.watchdogTimer) {
            clearTimeout(session.watchdogTimer);
            session.watchdogTimer = null;
          }
          session.status = SESSION_STATUS.AUTHENTICATING;
          session.qrCode = null;
          session.pairingCode = null;
          session.updatedAt = this.formatTimestamp();
          this.emitToTenant(cleanTenantId, 'whatsapp:authenticated', {
            tenantId: cleanTenantId,
            status: SESSION_STATUS.AUTHENTICATING,
          });
          this.emitStatus(cleanTenantId);
        }
      });

      sock.ev.on('connection.update', async (update) => {
        if (!isCurrentSocket()) return;

        if (update.qr) {
          if (session.watchdogTimer) {
            clearTimeout(session.watchdogTimer);
            session.watchdogTimer = null;
          }
          try {
            session.qrCode = await this.qrcodeLib.toDataURL(update.qr);
          } catch {
            session.qrCode = update.qr;
          }
          if (!isCurrentSocket()) return;

          session.status = SESSION_STATUS.QR_READY;
          session.pairingCode = null;
          session.error = null;
          session.updatedAt = this.formatTimestamp();
          this.emitToTenant(cleanTenantId, 'whatsapp:qr', {
            tenantId: cleanTenantId,
            qrCode: session.qrCode,
          });
          this.emitStatus(cleanTenantId);
        }

        if (update.isNewLogin && session.status !== SESSION_STATUS.CONNECTED) {
          if (session.watchdogTimer) {
            clearTimeout(session.watchdogTimer);
            session.watchdogTimer = null;
          }
          session.status = SESSION_STATUS.AUTHENTICATING;
          session.qrCode = null;
          session.pairingCode = null;
          session.updatedAt = this.formatTimestamp();
          this.emitToTenant(cleanTenantId, 'whatsapp:authenticated', {
            tenantId: cleanTenantId,
            status: SESSION_STATUS.AUTHENTICATING,
          });
          this.emitStatus(cleanTenantId);
        }

        if (update.connection === 'open') {
          this.clearSessionTimers(session);
          const phoneNumber =
            extractPhoneFromJid(sock.user?.id) ?? extractPhoneFromJid(state.creds?.me?.id);
          const name = sock.user?.name || sock.user?.verifiedName || state.creds?.me?.name || null;

          session.status = SESSION_STATUS.CONNECTED;
          session.qrCode = null;
          session.pairingCode = null;
          session.error = null;
          session.reconnectAttempts = 0;
          session.phoneNumber = phoneNumber;
          session.name = name;
          session.updatedAt = this.formatTimestamp();

          this.emitToTenant(cleanTenantId, 'whatsapp:ready', {
            tenantId: cleanTenantId,
            phoneNumber,
            name,
            status: SESSION_STATUS.CONNECTED,
          });
          this.webhooks.dispatchEvent(cleanTenantId, 'session_status', {
            status: SESSION_STATUS.CONNECTED,
            phoneNumber,
            name,
          }).catch(() => {});
          this.emitStatus(cleanTenantId);
          this.onStateMutated?.();
          sock.sendPresenceUpdate?.('available')?.catch?.(() => {});
          this.reminders.processDueReminders().catch(() => {});
        }

        if (update.connection === 'close') {
          this.clearSessionTimers(session);
          const statusCode =
            update.lastDisconnect?.error?.output?.statusCode ??
            update.lastDisconnect?.error?.statusCode;
          const rawMsg = update.lastDisconnect?.error?.message || 'Connection closed';
          const errorMessage = statusCode ? `${rawMsg} (code ${statusCode})` : rawMsg;
          console.log(`[WA-Close] ${cleanTenantId}`, { statusCode, errorMessage });

          if (statusCode === this.baileys.DisconnectReason.loggedOut) {
            session.sock = null;
            this.sessions.delete(cleanTenantId);
            fs.rmSync(sessionPath, { recursive: true, force: true });
            if (this.pgAuthPool) {
              deletePostgresAuthState(this.pgAuthPool, cleanTenantId).catch(() => {});
            }
            this.onStateMutated?.();

            this.alerts.recordAlert({
              type: 'session_logged_out',
              severity: 'error',
              tenantId: cleanTenantId,
              userId: this.getQuota(cleanTenantId)?.id || null,
              message: `Workspace ${cleanTenantId} was logged out (401) from WhatsApp on phone.`,
              dedupeKey: `loggedout:${cleanTenantId}`,
            });

            this.emitToTenant(cleanTenantId, 'whatsapp:disconnected', {
              tenantId: cleanTenantId,
              loggedOut: true,
              reason: 'Logged out from WhatsApp',
              status: SESSION_STATUS.DISCONNECTED,
            });
            this.emitStatus(cleanTenantId);
            return;
          }

          if (statusCode === this.baileys.DisconnectReason.restartRequired) {
            // Normal 515 restart right after QR/pairing scan: reconnect automatically after 1 second
            session.sock = null;
            session.status = SESSION_STATUS.AUTHENTICATING;
            session.awaitingReconnect = true;
            session.qrCode = null;
            session.pairingCode = null;
            session.error = null;
            session.updatedAt = this.formatTimestamp();
            this.emitStatus(cleanTenantId);

            session.reconnectTimer = setTimeout(() => {
              const latest = this.sessions.get(cleanTenantId);
              if (!latest || latest.generation !== activeGeneration) return;
              latest.awaitingReconnect = false;
              this.initializeSession(cleanTenantId, false, {
                isReconnect: true,
                keepAuthenticating: true,
              }).catch(() => {});
            }, this.reconnectDelayMs);
            if (typeof session.reconnectTimer.unref === 'function') {
              session.reconnectTimer.unref();
            }
            return;
          }

          const isReplaced =
            this.baileys.DisconnectReason.connectionReplaced &&
            statusCode === this.baileys.DisconnectReason.connectionReplaced;
          const isLinked = isCredsLinked(state.creds) || hasValidSavedCreds(sessionPath);

          if (
            !isReplaced &&
            !isLinked &&
            (statusCode === 405 || /connection failure/i.test(errorMessage)) &&
            session.reconnectAttempts < 2
          ) {
            session.reconnectAttempts += 1;
            fs.rmSync(sessionPath, { recursive: true, force: true });
            const wipePromise =
              this.pgAuthPool && !this.hasCustomMultiFileAuth
                ? deletePostgresAuthState(this.pgAuthPool, cleanTenantId).catch(() => {})
                : Promise.resolve();
            session.sock = null;
            session.status = SESSION_STATUS.INITIALIZING;
            session.awaitingReconnect = true;
            session.qrCode = null;
            session.pairingCode = null;
            session.error = `Retrying WhatsApp handshake (${errorMessage})...`;
            session.updatedAt = this.formatTimestamp();
            this.emitStatus(cleanTenantId);

            session.reconnectTimer = setTimeout(async () => {
              await wipePromise;
              const latest = this.sessions.get(cleanTenantId);
              if (!latest || latest.generation !== activeGeneration) return;
              latest.awaitingReconnect = false;
              this.initializeSession(cleanTenantId, false, { isReconnect: true }).catch(() => {});
            }, 1200);
            if (typeof session.reconnectTimer.unref === 'function') {
              session.reconnectTimer.unref();
            }
            return;
          }

          if (!isReplaced && isLinked && session.reconnectAttempts < 10) {
            session.reconnectAttempts += 1;
            if (session.reconnectAttempts >= 3) {
              this.alerts.recordAlert({
                type: 'session_flapping',
                severity: 'warn',
                tenantId: cleanTenantId,
                userId: this.getQuota(cleanTenantId)?.id || null,
                message: `Workspace ${cleanTenantId} dropped ${session.reconnectAttempts} times (${errorMessage}).`,
                dedupeKey: `flap:${cleanTenantId}`,
              });
            }
            const backoffDelay = Math.min(
              this.reconnectDelayMs * Math.pow(2, session.reconnectAttempts - 1),
              60000
            );
            session.sock = null;
            session.status = SESSION_STATUS.INITIALIZING;
            session.awaitingReconnect = true;
            session.qrCode = null;
            session.pairingCode = null;
            session.error = `Connection dropped (${errorMessage}). Auto-reconnecting...`;
            session.updatedAt = this.formatTimestamp();
            this.emitStatus(cleanTenantId);

            session.reconnectTimer = setTimeout(() => {
              const latest = this.sessions.get(cleanTenantId);
              if (!latest || latest.generation !== activeGeneration) return;
              latest.awaitingReconnect = false;
              this.initializeSession(cleanTenantId, false, { isReconnect: true }).catch(() => {});
            }, backoffDelay);
            if (typeof session.reconnectTimer.unref === 'function') {
              session.reconnectTimer.unref();
            }
            return;
          }

          session.sock = null;
          session.status = SESSION_STATUS.DISCONNECTED;
          session.qrCode = null;
          session.pairingCode = null;
          session.error = errorMessage;
          session.updatedAt = this.formatTimestamp();

          this.emitToTenant(cleanTenantId, 'whatsapp:disconnected', {
            tenantId: cleanTenantId,
            loggedOut: false,
            error: errorMessage,
            status: SESSION_STATUS.DISCONNECTED,
          });
          this.emitStatus(cleanTenantId);
        }
      });

      sock.ev.on('messages.upsert', async (upsert) => {
        if (!isCurrentSocket()) return;
        if (upsert?.type !== 'notify' || !Array.isArray(upsert.messages)) return;

        for (const msg of upsert.messages) {
          this.handleIncomingMessage(cleanTenantId, msg).catch(() => {});
        }
      });

      return this.getStatus(cleanTenantId);
    } catch (error) {
      if (this.sessions.get(cleanTenantId)?.generation === activeGeneration) {
        this.clearSessionTimers(session);
        session.sock = null;
        session.status = SESSION_STATUS.FAILED;
        session.error = error?.message || 'Failed to initialize WhatsApp session';
        session.updatedAt = this.formatTimestamp();
        this.emitStatus(cleanTenantId);
      }
      throw error;
    }
  }

  /**
   * Request an 8-character pairing code (ABCD-1234) as an alternative to scanning QR.
   */
  async requestPairingCode(tenantId, phoneNumber) {
    const cleanTenantId = sanitizeTenantId(tenantId);
    const cleanPhone = cleanPhoneNumber(phoneNumber);

    let session = this.sessions.get(cleanTenantId);
    if (session?.status === SESSION_STATUS.CONNECTED) {
      throw new ValidationError('WhatsApp is already connected for this tenant', 409);
    }

    if (!session || session.status === SESSION_STATUS.DISCONNECTED || session.status === SESSION_STATUS.FAILED) {
      await this.initializeSession(cleanTenantId, true);
      session = this.sessions.get(cleanTenantId);
    }

    // Wait briefly if socket is still spinning up or its WebSocket handshake hasn't opened yet
    const deadline = Date.now() + 10000;
    while (
      session &&
      Date.now() < deadline &&
      ((!session.sock && session.status === SESSION_STATUS.INITIALIZING) ||
        (session.sock && session.sock.ws && session.sock.ws.isOpen === false && session.status !== SESSION_STATUS.DISCONNECTED && session.status !== SESSION_STATUS.FAILED))
    ) {
      await new Promise((r) => setTimeout(r, 100));
      session = this.sessions.get(cleanTenantId);
    }

    if (!session?.sock || typeof session.sock.requestPairingCode !== 'function') {
      throw new ValidationError('WhatsApp socket is not ready for pairing code. Please try again.', 503);
    }

    const rawCode = await session.sock.requestPairingCode(cleanPhone);
    const formatted = formatPairingCode(rawCode);

    if (session.watchdogTimer) {
      clearTimeout(session.watchdogTimer);
      session.watchdogTimer = null;
    }

    session.status = SESSION_STATUS.CODE_READY;
    session.pairingCode = formatted;
    session.qrCode = null;
    session.error = null;
    session.updatedAt = this.formatTimestamp();

    this.emitToTenant(cleanTenantId, 'whatsapp:code', {
      tenantId: cleanTenantId,
      pairingCode: formatted,
    });
    this.emitStatus(cleanTenantId);

    return {
      code: formatted,
      ...this.getStatus(cleanTenantId),
    };
  }

  /**
   * Send a WhatsApp text message and optional attachments with production pacing.
   */
  async sendMessage(tenantId, { phone, jid, message = '', attachments = [], skipQuietHours = false } = {}) {
    const cleanTenantId = sanitizeTenantId(tenantId);
    const quota = this.assertNotSuspended(cleanTenantId);
    const session = this.sessions.get(cleanTenantId);

    if (!session || session.status !== SESSION_STATUS.CONNECTED || !session.sock) {
      throw new ValidationError('WhatsApp is not connected. Please link your device first.', 409);
    }

    const rawTarget = String(jid || phone || '').trim();
    const chatId = rawTarget.includes('@')
      ? assertDirectChatJid(stripDeviceFromJid(rawTarget))
      : assertDirectChatJid(toWhatsAppChatId(rawTarget));
    const trimmedMessage = String(message ?? '').trim();
    const attachmentList = Array.isArray(attachments) ? attachments : [];

    if (!trimmedMessage && attachmentList.length === 0) {
      throw new ValidationError('Provide a message or at least one attachment to send');
    }

    for (const attachment of attachmentList) {
      if (!attachment || typeof attachment.url !== 'string' || !attachment.url.trim()) {
        throw new ValidationError('Each attachment must include a valid url');
      }
    }

    return this.pacer.scheduleSend(
      cleanTenantId,
      async () => {
        const currentSession = this.sessions.get(cleanTenantId);
        if (!currentSession || currentSession.status !== SESSION_STATUS.CONNECTED || !currentSession.sock) {
          throw new ValidationError('WhatsApp disconnected before message could be sent', 409);
        }

        let textSent = false;
        if (trimmedMessage) {
          const sent = await currentSession.sock.sendMessage(chatId, { text: trimmedMessage });
          this.trackBotSentId(sent?.key?.id);
          textSent = true;
        }

        let attachmentsSent = 0;
        for (const attachment of attachmentList) {
          const url = attachment.url.trim();
          const name = attachment.name || attachment.fileName || 'attachment';
          const isImage = isImageAttachment(attachment);

          const payload = isImage
            ? { image: { url }, caption: attachment.caption ?? name }
            : {
                document: { url },
                fileName: name,
                mimetype: attachment.mimetype || 'application/pdf',
              };

          const sent = await currentSession.sock.sendMessage(chatId, payload);
          this.trackBotSentId(sent?.key?.id);
          attachmentsSent += 1;
        }

        const aiConfig = this.nemotron.getConfig(cleanTenantId);
        if (aiConfig.humanTakeoverEnabled !== false) {
          const pauseEntry = this.nemotron.pauseContact(cleanTenantId, chatId, {
            reason: 'manual_send',
          });
          this.emitToTenant(cleanTenantId, 'whatsapp:contact_paused', {
            tenantId: cleanTenantId,
            ...pauseEntry,
          });
          this.emitStatus(cleanTenantId);
        }

        return {
          tenantId: cleanTenantId,
          chatId,
          phone: extractPhoneFromJid(chatId),
          textSent,
          attachmentsSent,
          sentAt: this.formatTimestamp(),
          pacing: this.pacer.getTenantStats(cleanTenantId, quota || {}),
        };
      },
      { skipQuietHours, dailyCap: quota?.dailyMessageCap }
    ).then((res) => {
      this.onStateMutated?.();
      return res;
    });
  }

  listMediaVault(tenantId) {
    return this.mediaVault.listItems(tenantId);
  }

  addMediaVaultItem(tenantId, payload) {
    const entry = this.mediaVault.addItem(tenantId, payload);
    this.onStateMutated?.();
    return entry;
  }

  deleteMediaVaultItem(tenantId, itemId) {
    const res = this.mediaVault.deleteItem(tenantId, itemId);
    this.onStateMutated?.();
    return res;
  }

  getMediaVaultFile(tenantId, itemId) {
    return this.mediaVault.getItemBuffer(tenantId, itemId);
  }

  async sendVaultMedia(tenantId, jidOrPhone, itemIdOrQuery, captionOverride = '') {
    const cleanTenantId = sanitizeTenantId(tenantId);
    const session = this.sessions.get(cleanTenantId);
    if (!session || session.status !== SESSION_STATUS.CONNECTED || !session.sock) {
      return null;
    }
    const safeJid = String(jidOrPhone || '').includes('@')
      ? assertDirectChatJid(stripDeviceFromJid(jidOrPhone))
      : assertDirectChatJid(toWhatsAppChatId(jidOrPhone));

    let found = this.mediaVault.getItemBuffer(cleanTenantId, itemIdOrQuery);
    if (!found) {
      const matched = this.mediaVault.findMatchingItem(cleanTenantId, itemIdOrQuery);
      if (matched) found = this.mediaVault.getItemBuffer(cleanTenantId, matched.id);
    }
    if (!found) return null;

    const { item, buffer } = found;
    const caption = String(captionOverride || item.caption || item.title || '').trim();
    const mime = String(item.mimeType || '').toLowerCase();
    let payload;
    if (mime.startsWith('image/')) {
      payload = { image: buffer, mimetype: item.mimeType, ...(caption ? { caption } : {}) };
    } else if (mime.startsWith('audio/')) {
      payload = { audio: buffer, mimetype: item.mimeType, ptt: false };
    } else {
      payload = {
        document: buffer,
        fileName: item.fileName || `${item.title}.pdf`,
        mimetype: item.mimeType || 'application/pdf',
        ...(caption ? { caption } : {}),
      };
    }

    const sent = await session.sock.sendMessage(safeJid, payload);
    this.trackBotSentId(sent?.key?.id);
    return item;
  }

  formatMenuMessage(question, options = []) {
    const emojis = ['1️⃣', '2️⃣', '3️⃣', '4️⃣', '5️⃣', '6️⃣', '7️⃣', '8️⃣', '9️⃣', '🔟'];
    const lines = options.map((opt, idx) => `${emojis[idx] || `${idx + 1}.`} ${opt}`);
    return [`*${question}*`, '', ...lines, '', '_Reply with the option number or name._'].join('\n');
  }

  async sendPoll(
    tenantId,
    { phone, jid, question = '', options = [], mode = 'poll', selectableCount = 1, skipQuietHours = false } = {}
  ) {
    const cleanTenantId = sanitizeTenantId(tenantId);
    const quota = this.assertNotSuspended(cleanTenantId);
    const session = this.sessions.get(cleanTenantId);

    if (!session || session.status !== SESSION_STATUS.CONNECTED || !session.sock) {
      throw new ValidationError('WhatsApp is not connected. Please link your device first.', 409);
    }

    const rawTarget = String(jid || phone || '').trim();
    const chatId = rawTarget.includes('@')
      ? assertDirectChatJid(stripDeviceFromJid(rawTarget))
      : assertDirectChatJid(toWhatsAppChatId(rawTarget));
    const cleanQuestion = String(question ?? '').trim().slice(0, 255);
    const cleanOptions = (Array.isArray(options) ? options : String(options ?? '').split(/[\n,]+/))
      .map((o) => String(o ?? '').trim())
      .filter(Boolean)
      .slice(0, 12);

    if (!cleanQuestion) {
      throw new ValidationError('Provide a poll or menu question.');
    }
    if (cleanOptions.length < 2) {
      throw new ValidationError('Provide at least 2 poll/menu options.');
    }

    const normalizedMode = ['menu', 'buttons', 'list', 'poll'].includes(mode) ? mode : 'poll';
    const count = Math.max(1, Math.min(cleanOptions.length, Number(selectableCount) || 1));

    return this.pacer.scheduleSend(
      cleanTenantId,
      async () => {
        const currentSession = this.sessions.get(cleanTenantId);
        if (!currentSession || currentSession.status !== SESSION_STATUS.CONNECTED || !currentSession.sock) {
          throw new ValidationError('WhatsApp disconnected before poll could be sent', 409);
        }

        let payload;
        if (normalizedMode === 'menu') {
          payload = { text: this.formatMenuMessage(cleanQuestion, cleanOptions) };
        } else if (normalizedMode === 'buttons') {
          payload = {
            text: cleanQuestion,
            footer: 'Tap an option below',
            buttons: cleanOptions.slice(0, 3).map((opt, idx) => ({
              buttonId: `btn_${idx + 1}`,
              buttonText: { displayText: opt.slice(0, 20) },
              type: 1,
            })),
            headerType: 1,
          };
        } else if (normalizedMode === 'list') {
          payload = {
            text: cleanQuestion,
            footer: 'Select an option from the menu',
            title: 'Quick Menu',
            buttonText: 'View Options',
            sections: [
              {
                title: 'Options',
                rows: cleanOptions.slice(0, 10).map((opt, idx) => ({
                  title: opt.slice(0, 24),
                  rowId: `list_${idx + 1}`,
                })),
              },
            ],
          };
        } else {
          payload = { poll: { name: cleanQuestion, values: cleanOptions, selectableCount: count } };
        }

        let sent;
        try {
          sent = await currentSession.sock.sendMessage(chatId, payload);
        } catch (err) {
          if (normalizedMode === 'buttons' || normalizedMode === 'list') {
            sent = await currentSession.sock.sendMessage(chatId, {
              poll: { name: cleanQuestion, values: cleanOptions, selectableCount: count },
            });
          } else {
            throw err;
          }
        }
        this.trackBotSentId(sent?.key?.id);

        const canonical = stripDeviceFromJid(chatId);
        this.lastMenus.set(`${cleanTenantId}:${canonical}`, cleanOptions);

        this.emitToTenant(cleanTenantId, 'whatsapp:sent', {
          tenantId: cleanTenantId,
          to: chatId,
          message: `[${normalizedMode === 'menu' ? 'Menu' : 'Poll'}] ${cleanQuestion}`,
          timestamp: this.formatTimestamp(),
        });
        this.webhooks
          .syncLeadToSheets(cleanTenantId, {
            event: normalizedMode === 'menu' ? 'menu_sent' : 'poll_sent',
            phone: extractPhoneFromJid(chatId) || chatId,
            question: cleanQuestion,
            options: cleanOptions.join(', '),
          })
          .catch(() => {});
        this.emitStatus(cleanTenantId);

        return {
          tenantId: cleanTenantId,
          chatId,
          phone: extractPhoneFromJid(chatId),
          mode: normalizedMode,
          question: cleanQuestion,
          options: cleanOptions,
          sentAt: this.formatTimestamp(),
          pacing: this.pacer.getTenantStats(cleanTenantId, quota || {}),
        };
      },
      { skipQuietHours, dailyCap: quota?.dailyMessageCap }
    ).then((res) => {
      this.onStateMutated?.();
      return res;
    });
  }

  clearPendingBatch(tenantId, targetJid, reason = 'cancelled') {
    const cleanTenantId = sanitizeTenantId(tenantId);
    const canonical = stripDeviceFromJid(targetJid);
    const batchKey = `${cleanTenantId}:${canonical}`;
    const batch = this.incomingBatches.get(batchKey);
    if (!batch) return;

    clearTimeout(batch.timer);
    batch.thinking?.stop(true);
    this.incomingBatches.delete(batchKey);
    for (const resolve of batch.waiters) {
      resolve({ skipped: true, reason, remoteJid: canonical });
    }
  }

  clearTenantBatches(tenantId, reason = 'disconnected') {
    const prefix = `${sanitizeTenantId(tenantId)}:`;
    for (const [batchKey, batch] of this.incomingBatches.entries()) {
      if (!batchKey.startsWith(prefix)) continue;
      clearTimeout(batch.timer);
      batch.thinking?.stop(false);
      this.incomingBatches.delete(batchKey);
      for (const resolve of batch.waiters) {
        resolve({ skipped: true, reason, remoteJid: batch.primaryRemoteJid });
      }
    }
  }

  isSelfChatTarget(tenantId, remoteJid, altJid = null) {
    const session = this.sessions.get(tenantId);
    const ownCandidates = [session?.sock?.user?.id, session?.sock?.user?.lid]
      .filter(Boolean)
      .map((id) => stripDeviceFromJid(id));
    if (ownCandidates.length === 0) return false;
    const targets = [remoteJid, altJid]
      .filter(Boolean)
      .map((id) => stripDeviceFromJid(id));
    return targets.some((t) => ownCandidates.includes(t));
  }

  /**
   * Handle incoming live WhatsApp messages:
   * - Routes owner "Message Yourself" self-chats to AI Copilot (never auto-pausing)
   * - Detects manual `fromMe` phone replies to friends/clients for human-takeover auto-pause
   * - Strictly blocks all group/broadcast/channel messages
   * - Supports slash commands (/help, /voice, /roast, /tldr, /translate, /ask), PDF/doc text, stickers,
   *   batch debouncing, reactions, and voice note replies
   */
  async handleIncomingMessage(tenantId, msg) {
    const cleanTenantId = sanitizeTenantId(tenantId);
    if (!msg) return null;

    const remoteJid = msg.key?.remoteJid;
    const altJid = msg.key?.remoteJidAlt || null;
    if (!remoteJid) return null;

    const msgId = msg.key?.id;
    let isSelfChat = false;

    // Handle outbound `fromMe` echoes: ignore our own bot replies, route self-chat to Copilot, or pause takeover
    if (msg.key?.fromMe) {
      if (msgId && this.botSentMessageIds.has(msgId)) return null;
      const canonical = stripDeviceFromJid(remoteJid);
      const inflightAt = this.inflightBotTargets.get(`${cleanTenantId}:${canonical}`);
      if (inflightAt && Date.now() - inflightAt < 5000) return null;

      if (isDirectChatJid(remoteJid) && !msg.key?.participant) {
        if (this.isSelfChatTarget(cleanTenantId, remoteJid, altJid)) {
          const aiConfig = this.nemotron.getConfig(cleanTenantId);
          if (aiConfig.selfCopilotEnabled === false) {
            return { skipped: true, reason: 'self_copilot_disabled', remoteJid: canonical };
          }
          isSelfChat = true;
        } else {
          const aiConfig = this.nemotron.getConfig(cleanTenantId);
          if (aiConfig.humanTakeoverEnabled !== false) {
            this.clearPendingBatch(cleanTenantId, canonical, 'phone_reply');
            const pauseEntry = this.nemotron.pauseContact(cleanTenantId, remoteJid, {
              reason: 'phone_reply',
              label: msg.pushName || canonical,
            });
            this.emitToTenant(cleanTenantId, 'whatsapp:contact_paused', {
              tenantId: cleanTenantId,
              ...pauseEntry,
            });
            this.emitStatus(cleanTenantId);
            return { paused: true, reason: 'phone_reply', remoteJid: canonical };
          }
          return null;
        }
      } else {
        return null;
      }
    }

    if (msgId) {
      const dedupeKey = `${cleanTenantId}:${msgId}`;
      if (this.processedMessageIds.has(dedupeKey)) return null;
      this.processedMessageIds.add(dedupeKey);
      if (this.processedMessageIds.size > 1000) {
        const oldest = this.processedMessageIds.values().next().value;
        this.processedMessageIds.delete(oldest);
      }
    }

    // Strict no-group guard: never auto-reply to groups, broadcasts, statuses, or channels
    if (
      isBlockedGroupOrBroadcastJid(remoteJid) ||
      !isDirectChatJid(remoteJid) ||
      Boolean(msg.key?.participant)
    ) {
      this.emitToTenant(cleanTenantId, 'whatsapp:autoreply_skipped', {
        tenantId: cleanTenantId,
        remoteJid,
        reason: 'group_blocked',
        timestamp: this.formatTimestamp(),
      });
      return { skipped: true, reason: 'group_blocked', remoteJid };
    }

    const incomingText = extractIncomingMessageText(msg.message);
    const canonicalRemote = stripDeviceFromJid(remoteJid);
    this.sequences.pauseOnReply(cleanTenantId, canonicalRemote);
    this.campaigns.recordRecipientReply(cleanTenantId, canonicalRemote);

    if (!isSelfChat && incomingText) {
      this.growth.trackNudgeCandidate(cleanTenantId, canonicalRemote, { fromCustomer: true });
      const aiPublicCfg = this.nemotron.getPublicConfig(cleanTenantId);
      const detectedSource = detectLeadSource(incomingText, aiPublicCfg.adAttributionRules);
      if (detectedSource) {
        const dashContact = this.nemotron.listContacts(cleanTenantId).find((c) => c.jid === canonicalRemote);
        if (!dashContact?.leadSource) {
          this.nemotron.setContactMeta(cleanTenantId, canonicalRemote, { source: detectedSource });
        }
      }

      const reviewReply = this.growth.handleReviewRatingReply(
        cleanTenantId,
        canonicalRemote,
        incomingText,
        aiPublicCfg.googleReviewUrl
      );
      if (reviewReply?.handled) {
        await this.dispatchWhatsAppReply(cleanTenantId, {
          safeJid: assertDirectChatJid(canonicalRemote),
          targetKey: msg.key,
          replyText: reviewReply.replyText,
          skipQuietHours: true,
        }).catch(() => {});
        if (reviewReply.lowRating) {
          this.alerts?.recordAlert?.({
            type: 'low_review_rating',
            severity: 'warn',
            tenantId: cleanTenantId,
            message: `Low rating (${reviewReply.rating}/5) from ${msg.pushName || canonicalRemote}`,
          });
        }
        return { replied: true, reason: 'review_rating_handled', remoteJid };
      }

      const cartReply = this.growth.handleCartMessage(
        cleanTenantId,
        canonicalRemote,
        incomingText,
        this.catalog.listProducts(cleanTenantId),
        aiPublicCfg
      );
      if (cartReply?.handled) {
        await this.dispatchWhatsAppReply(cleanTenantId, {
          safeJid: assertDirectChatJid(canonicalRemote),
          targetKey: msg.key,
          replyText: cartReply.replyText,
          skipQuietHours: true,
        }).catch(() => {});
        if (cartReply.checkedOut) {
          this.setContactTag(cleanTenantId, canonicalRemote, 'interested');
        }
        return { replied: true, reason: 'cart_handled', remoteJid };
      }

      const cmdClean = incomingText.trim().toLowerCase();
      if (cmdClean === 'stop' || cmdClean === 'unsubscribe' || cmdClean === 'opt out') {
        this.nemotron.setContactOptOut(cleanTenantId, canonicalRemote, true, 'user_stop');
        await this.dispatchWhatsAppReply(cleanTenantId, {
          safeJid: assertDirectChatJid(canonicalRemote),
          targetKey: msg.key,
          replyText: 'You have been unsubscribed from automated updates. Reply START anytime to re-subscribe.',
          skipQuietHours: true,
        }).catch(() => {});
        this.emitStatus(cleanTenantId);
        return { skipped: true, reason: 'opted_out_confirmed', remoteJid };
      }
      if (cmdClean === 'start' || cmdClean === 'subscribe') {
        this.nemotron.setContactOptOut(cleanTenantId, canonicalRemote, false);
        await this.dispatchWhatsAppReply(cleanTenantId, {
          safeJid: assertDirectChatJid(canonicalRemote),
          targetKey: msg.key,
          replyText: 'Welcome back! You are re-subscribed to updates.',
          skipQuietHours: true,
        }).catch(() => {});
        this.emitStatus(cleanTenantId);
        return { skipped: true, reason: 'opted_in_confirmed', remoteJid };
      }
      if (this.nemotron.isOptedOut(cleanTenantId, canonicalRemote)) {
        return { skipped: true, reason: 'opted_out', remoteJid };
      }
      const urgentReason = this.nemotron.detectUrgentSentiment(incomingText);
      if (urgentReason) {
        this.nemotron.markContactUrgent(cleanTenantId, canonicalRemote, urgentReason);
        this.alerts?.recordAlert?.({
          type: 'urgent_dm',
          severity: 'warn',
          tenantId: cleanTenantId,
          message: `Urgent/escalation DM on ${cleanTenantId} from ${msg.pushName || canonicalRemote} (keyword: "${urgentReason}")`,
        });
      }
    }
    const quotedText = extractQuotedMessageText(msg.message);
    const mediaInfo = extractIncomingMediaInfo(msg.message);
    if (!incomingText && !mediaInfo) return null;

    const previewLabelMap = {
      audio: `[Voice note${mediaInfo?.seconds ? ` ${mediaInfo.seconds}s` : ''}]`,
      sticker: '[Sticker]',
      document: `[File: ${mediaInfo?.fileName || 'document'}]`,
      image: '[Image]',
    };
    const previewText = incomingText || previewLabelMap[mediaInfo?.kind] || '[Media]';

    this.emitToTenant(cleanTenantId, 'whatsapp:incoming', {
      tenantId: cleanTenantId,
      remoteJid,
      pushName: msg.pushName || (isSelfChat ? 'Self Copilot' : null),
      text: previewText,
      mediaKind: mediaInfo?.kind || null,
      isSelfChat,
      timestamp: this.formatTimestamp(),
    });
    this.webhooks.dispatchEvent(cleanTenantId, 'incoming_message', {
      remoteJid,
      pushName: msg.pushName || null,
      text: previewText,
      mediaKind: mediaInfo?.kind || null,
      isSelfChat,
    }).catch(() => {});

    const quota = this.getQuota(cleanTenantId);
    if (quota?.suspended) {
      return { skipped: true, reason: 'account_suspended', remoteJid };
    }

    const aiPublic = this.nemotron.getPublicConfig(cleanTenantId);
    const canonicalFlood = stripDeviceFromJid(remoteJid);
    if (!isSelfChat && aiPublic.spamShieldEnabled !== false) {
      const blockedList = Array.isArray(aiPublic.spamBlockedSenders) ? aiPublic.spamBlockedSenders : [];
      const senderPhone = extractPhoneFromJid(canonicalFlood);
      if (blockedList.includes(canonicalFlood) || (senderPhone && blockedList.includes(senderPhone))) {
        this.emitToTenant(cleanTenantId, 'whatsapp:autoreply_skipped', {
          tenantId: cleanTenantId,
          remoteJid,
          reason: 'spam_shield_blocked',
          timestamp: this.formatTimestamp(),
        });
        return { skipped: true, reason: 'spam_shield_blocked', remoteJid };
      }

      const lowerMsg = String(incomingText || '').toLowerCase();
      const hasSuspiciousLink =
        aiPublic.spamBlockLinks !== false &&
        /(bit\.ly|tinyurl\.com|t\.me\/|wa\.me\/|rb\.gy|cutt\.ly|free\s*crypto|claim\s*prize|lottery\s*winner)/i.test(lowerMsg);
      const hasAbuse = /\b(fuck\s*you|motherfucker|bitch|scammer|chutiya|madarchod|bhosdike)\b/i.test(lowerMsg);
      if (hasSuspiciousLink || hasAbuse) {
        const nextBlocked = Array.from(new Set([...blockedList, senderPhone || canonicalFlood])).slice(0, 200);
        this.nemotron.updateConfig(cleanTenantId, { spamBlockedSenders: nextBlocked });
        this.emitToTenant(cleanTenantId, 'whatsapp:spam_blocked', {
          tenantId: cleanTenantId,
          sender: senderPhone || canonicalFlood,
          reason: hasSuspiciousLink ? 'suspicious_link' : 'abusive_language',
          timestamp: this.formatTimestamp(),
        });
        const session = this.sessions.get(cleanTenantId);
        const ownerNum = session?.phoneNumber;
        if (session?.sock && ownerNum) {
          const ownerJid = toWhatsAppChatId(ownerNum);
          session.sock
            .sendMessage(ownerJid, {
              text: `🛡️ *Spam Shield Auto-Blocked*\nSender: ${senderPhone || canonicalFlood}\nReason: ${hasSuspiciousLink ? 'Suspicious link / spam' : 'Abusive language'}\nSnippet: "${String(incomingText || '').slice(0, 100)}"`,
            })
            .catch(() => null);
        }
        return { skipped: true, reason: 'spam_shield_blocked', remoteJid };
      }
    }

    const slashCmd = aiPublic.slashCommandsEnabled ? parseSlashCommand(incomingText) : null;
    const ownerOnlyCommands = new Set([
      'busy',
      'back',
      'catchup',
      'remind',
      'reminders',
      'chats',
      'chat_history',
      'send_chat',
      'pause_chat',
      'resume_chat',
      'tone_chat',
      'tag_chat',
      'ai_toggle',
      'flows_ctrl',
      'pay',
      'approve_payment',
      'reject_payment',
    ]);
    const isDirectCommand =
      slashCmd &&
      (slashCmd.name === 'help' || slashCmd.name === 'voice' || ownerOnlyCommands.has(slashCmd.name));

    if (!isSelfChat && slashCmd && ownerOnlyCommands.has(slashCmd.name)) {
      return { skipped: true, reason: 'owner_command_only', remoteJid };
    }

    if (!isSelfChat && !isDirectCommand && this.workflows.listWorkflows(cleanTenantId).some((w) => w.enabled)) {
      const wfRun = await this.workflows
        .runMatchingWorkflows(
          cleanTenantId,
          {
            message: incomingText || previewText,
            sender: extractPhoneFromJid(canonicalRemote) || canonicalRemote,
            name: msg.pushName || 'Customer',
            isNewLead: false,
          },
          this.buildWorkflowHandlers(cleanTenantId, { canonicalRemote, targetKey: msg.key })
        )
        .catch(() => ({ handledReply: false, runs: [] }));
      if (wfRun.runs?.length) {
        this.emitToTenant(cleanTenantId, 'whatsapp:workflow_run', {
          tenantId: cleanTenantId,
          runs: wfRun.runs.map((r) => ({ workflowId: r.workflowId, name: r.name, handledReply: r.handledReply })),
        });
      }
      if (wfRun.handledReply) {
        return { handledByWorkflow: true, runs: wfRun.runs, remoteJid };
      }
    }

    if (!isSelfChat && !aiPublic.enabled) {
      return { skipped: true, reason: 'disabled', remoteJid };
    }
    if (!aiPublic.hasApiKey && !isDirectCommand) {
      return { skipped: true, reason: 'missing_api_key', remoteJid };
    }

    // Anti-spam Flood Shield check for non-self-chat DMs (with expired-entry pruning for multi-user scaling)
    if (!isSelfChat && aiPublic.floodShieldEnabled) {
      const floodKey = `${cleanTenantId}:${canonicalFlood}`;
      const nowMs = Date.now();
      const windowMs = Math.max(5000, Number(aiPublic.floodWindowSeconds ?? 30) * 1000);
      const maxMsgs = Math.max(2, Number(aiPublic.floodMaxMessages ?? 8));
      const cooldownMs = Math.max(60000, Number(aiPublic.floodCooldownMinutes ?? 5) * 60 * 1000);

      if (this.floodTracker.size > 1000) {
        for (const [k, v] of this.floodTracker.entries()) {
          if (nowMs >= v.mutedUntil && (!v.timestamps.length || nowMs - v.timestamps.at(-1) > 300000)) {
            this.floodTracker.delete(k);
          }
        }
      }

      let entry = this.floodTracker.get(floodKey);
      if (!entry) {
        entry = { timestamps: [], mutedUntil: 0 };
        this.floodTracker.set(floodKey, entry);
      }

      if (nowMs < entry.mutedUntil) {
        this.emitToTenant(cleanTenantId, 'whatsapp:autoreply_skipped', {
          tenantId: cleanTenantId,
          remoteJid,
          reason: 'flood_shield_muted',
          timestamp: this.formatTimestamp(),
        });
        return { skipped: true, reason: 'flood_shield_muted', remoteJid };
      }

      entry.timestamps = entry.timestamps.filter((ts) => nowMs - ts <= windowMs);
      entry.timestamps.push(nowMs);
      if (entry.timestamps.length > maxMsgs) {
        entry.mutedUntil = nowMs + cooldownMs;
        entry.timestamps = [];
        this.clearPendingBatch(cleanTenantId, canonicalFlood, 'flood_shield_muted');
        this.nemotron.incrementFloodBlocked(cleanTenantId);
        this.emitToTenant(cleanTenantId, 'whatsapp:autoreply_skipped', {
          tenantId: cleanTenantId,
          remoteJid,
          reason: 'flood_shield_muted',
          detail: `Cooldown ${aiPublic.floodCooldownMinutes}m`,
          timestamp: this.formatTimestamp(),
        });
        this.emitStatus(cleanTenantId);
        return { skipped: true, reason: 'flood_shield_muted', remoteJid };
      }
    }

    if (mediaInfo && !incomingText) {
      if (mediaInfo.kind === 'document' && !aiPublic.documentRepliesEnabled) {
        return { skipped: true, reason: 'document_replies_disabled', remoteJid };
      }
      if (mediaInfo.kind === 'sticker' && !aiPublic.stickerRepliesEnabled) {
        return { skipped: true, reason: 'sticker_replies_disabled', remoteJid };
      }
      if ((mediaInfo.kind === 'image' || mediaInfo.kind === 'audio') && !aiPublic.mediaRepliesEnabled) {
        return { skipped: true, reason: 'media_replies_disabled', remoteJid };
      }
    }

    const debounceMs = slashCmd || isSelfChat ? 0 : Math.max(0, Number(aiPublic.debounceMs ?? 0));

    if (!isSelfChat) {
      const prePolicy = this.nemotron.evaluateIncomingPolicy(
        cleanTenantId,
        remoteJid,
        altJid,
        incomingText,
        { skipKeywordTrigger: debounceMs > 0 }
      );
      if (!prePolicy.allowed) {
        this.emitToTenant(cleanTenantId, 'whatsapp:autoreply_skipped', {
          tenantId: cleanTenantId,
          remoteJid,
          reason: prePolicy.reason,
          detail: prePolicy.detail || null,
          timestamp: this.formatTimestamp(),
        });
        return { skipped: true, reason: prePolicy.reason, remoteJid };
      }
    }

    // Fast path for non-LLM slash commands (/help, /voice, /busy, /back, /catchup, /remind, /reminders)
    if (isDirectCommand) {
      return this.executeDirectSlashCommand(cleanTenantId, {
        msg,
        remoteJid,
        slashCmd,
        quotedText,
        previewText,
        isSelfChat,
        aiPublic,
      });
    }

    if (slashCmd?.name === 'imagine' || slashCmd?.name === 'meme') {
      return this.executeImageSlashCommand(cleanTenantId, {
        msg,
        remoteJid,
        slashCmd,
        quotedText,
        previewText,
        isSelfChat,
        aiPublic,
      });
    }

    let mediaPayload = null;
    const wantsMediaDownload =
      mediaInfo &&
      ((mediaInfo.kind === 'document' && aiPublic.documentRepliesEnabled) ||
        (mediaInfo.kind === 'sticker' && aiPublic.stickerRepliesEnabled) ||
        ((mediaInfo.kind === 'image' || mediaInfo.kind === 'audio') && aiPublic.mediaRepliesEnabled));

    if (wantsMediaDownload) {
      if (mediaInfo.fileLength > aiPublic.maxMediaBytes) {
        this.emitToTenant(cleanTenantId, 'whatsapp:autoreply_skipped', {
          tenantId: cleanTenantId,
          remoteJid,
          reason: 'media_too_large',
          timestamp: this.formatTimestamp(),
        });
        return { skipped: true, reason: 'media_too_large', remoteJid };
      }

      try {
        const activeSock = this.sessions.get(cleanTenantId)?.sock;
        const buffer = await this.baileys.downloadMediaMessage(
          msg,
          'buffer',
          {},
          {
            logger: this.logger,
            reuploadRequest: activeSock?.updateMediaMessage,
          }
        );

        if (Buffer.isBuffer(buffer) && buffer.length > 0) {
          if (buffer.length > aiPublic.maxMediaBytes) {
            this.emitToTenant(cleanTenantId, 'whatsapp:autoreply_skipped', {
              tenantId: cleanTenantId,
              remoteJid,
              reason: 'media_too_large',
              timestamp: this.formatTimestamp(),
            });
            return { skipped: true, reason: 'media_too_large', remoteJid };
          }
          if (mediaInfo.kind === 'document') {
            const docRes = await this.documentService.extractDocumentText(buffer, mediaInfo);
            mediaPayload = { ...mediaInfo, buffer, ...docRes };
          } else if (mediaInfo.kind === 'sticker') {
            const normalized = await this.documentService.normalizeStickerForVision(buffer);
            mediaPayload = {
              ...mediaInfo,
              buffer: normalized?.buffer ?? buffer,
              mimetype: normalized?.mimetype ?? mediaInfo.mimetype,
            };
          } else {
            mediaPayload = { ...mediaInfo, buffer };
          }
        }
      } catch (error) {
        this.emitToTenant(cleanTenantId, 'whatsapp:autoreply_error', {
          tenantId: cleanTenantId,
          remoteJid,
          error: error?.message || 'Media download failed',
          timestamp: this.formatTimestamp(),
        });
        return { replied: false, error: error?.message };
      }
    }

    if (!incomingText && !mediaPayload) {
      return { skipped: true, reason: 'empty_media', remoteJid };
    }

    const commandText = slashCmd
      ? slashCmd.arg || quotedText || incomingText
      : incomingText;

    const item = {
      msg,
      remoteJid,
      altJid,
      pushName: msg.pushName || null,
      incomingText: commandText,
      previewText,
      mediaPayload,
      command: slashCmd,
      isSelfChat,
    };

    if (debounceMs <= 0) {
      return this.processIncomingBatch(cleanTenantId, [item]);
    }

    const canonical = stripDeviceFromJid(remoteJid);
    const batchKey = `${cleanTenantId}:${canonical}`;
    let batch = this.incomingBatches.get(batchKey);
    if (!batch) {
      const initialVoiceLikely =
        aiPublic.voiceReplyMode === 'always' ||
        (aiPublic.voiceReplyMode === 'match_voice' && mediaPayload?.kind === 'audio');
      batch = {
        timer: null,
        primaryRemoteJid: remoteJid,
        entries: [],
        waiters: [],
        thinking: this.startThinkingPresence(
          cleanTenantId,
          remoteJid,
          initialVoiceLikely ? 'recording' : 'composing',
          { enabled: aiPublic.typingWhileThinking !== false, altJid }
        ),
      };
      this.incomingBatches.set(batchKey, batch);
    } else {
      clearTimeout(batch.timer);
      batch.primaryRemoteJid = remoteJid;
    }

    batch.entries.push(item);

    return new Promise((resolve) => {
      batch.waiters.push(resolve);

      const flushNow = async () => {
        const current = this.incomingBatches.get(batchKey);
        if (!current) return;
        clearTimeout(current.timer);
        this.incomingBatches.delete(batchKey);
        const result = await this.processIncomingBatch(cleanTenantId, current.entries, current.thinking);
        for (const waiter of current.waiters) {
          waiter(result);
        }
      };

      if (batch.entries.length >= 15) {
        flushNow();
        return;
      }

      batch.timer = setTimeout(flushNow, debounceMs);
    });
  }

  async dispatchWhatsAppReply(cleanTenantId, { safeJid, altJid = null, targetKey, reactionEmoji, voiceAudio, imagePayload, replyText, skipQuietHours }) {
    const canonical = stripDeviceFromJid(safeJid);
    const quota = this.assertNotSuspended(cleanTenantId);
    await this.pacer.scheduleSend(
      cleanTenantId,
      async () => {
        const currentSession = this.sessions.get(cleanTenantId);
        if (!currentSession || currentSession.status !== SESSION_STATUS.CONNECTED || !currentSession.sock) {
          throw new ValidationError('WhatsApp disconnected before auto-reply could be sent', 409);
        }
        this.inflightBotTargets.set(`${cleanTenantId}:${canonical}`, Date.now());
        try {
          if (reactionEmoji && targetKey) {
            const reactSent = await currentSession.sock
              .sendMessage(safeJid, { react: { text: reactionEmoji, key: targetKey } })
              .catch(() => null);
            this.trackBotSentId(reactSent?.key?.id);
          }

          const presence = voiceAudio?.buffer ? 'recording' : 'composing';
          await currentSession.sock.sendPresenceUpdate?.(presence, safeJid).catch(() => {});

          let sent;
          if (voiceAudio?.buffer) {
            sent = await currentSession.sock.sendMessage(safeJid, {
              audio: voiceAudio.buffer,
              mimetype: voiceAudio.mimetype || 'audio/ogg; codecs=opus',
              ptt: voiceAudio.ptt !== false,
            });
          } else if (imagePayload?.buffer) {
            sent = await currentSession.sock.sendMessage(safeJid, {
              image: imagePayload.buffer,
              mimetype: imagePayload.mimetype || 'image/jpeg',
              caption: imagePayload.caption || undefined,
            });
          } else {
            sent = await currentSession.sock.sendMessage(safeJid, { text: replyText });
          }

          this.trackBotSentId(sent?.key?.id);
          const pauseTargets = [...new Set([safeJid, altJid].filter((j) => j && isDirectChatJid(j)))];
          for (const target of pauseTargets) {
            await currentSession.sock.sendPresenceUpdate?.('paused', target).catch(() => {});
          }
        } finally {
          this.inflightBotTargets.delete(`${cleanTenantId}:${canonical}`);
        }
      },
      { skipQuietHours, dailyCap: quota?.dailyMessageCap }
    );
  }

  /**
   * Maintain a live WhatsApp "typing..." or "recording audio..." presence indicator while AI thinks,
   * subscribing to target JIDs (both PN and LID if present) and refreshing periodically before timeout.
   */
  startThinkingPresence(cleanTenantId, safeJid, initialMode = 'composing', optionsOrEnabled = true) {
    const opts = typeof optionsOrEnabled === 'object' && optionsOrEnabled !== null
      ? optionsOrEnabled
      : { enabled: Boolean(optionsOrEnabled) };
    if (opts.enabled === false) {
      return { setMode() {}, stop() {} };
    }

    const targets = [...new Set([safeJid, opts.altJid].filter((j) => j && isDirectChatJid(j)))];
    if (targets.length === 0) {
      return { setMode() {}, stop() {} };
    }

    let currentMode = initialMode === 'recording' ? 'recording' : 'composing';
    let stopped = false;

    const sendPresence = (state) => {
      const currentSession = this.sessions.get(cleanTenantId);
      const sock = currentSession?.sock;
      if (!currentSession || currentSession.status !== SESSION_STATUS.CONNECTED || !sock) {
        return;
      }
      for (const target of targets) {
        sock.sendPresenceUpdate?.(state, target)?.catch?.(() => {});
      }
    };

    // Subscribe presence once per target so WhatsApp delivers chatstate frames reliably on PN & LID chats
    const initialSession = this.sessions.get(cleanTenantId);
    const initialSock = initialSession?.sock;
    if (initialSession?.status === SESSION_STATUS.CONNECTED && initialSock) {
      for (const target of targets) {
        const subKey = `${cleanTenantId}:${stripDeviceFromJid(target)}`;
        if (!this.subscribedPresenceJids.has(subKey) && typeof initialSock.presenceSubscribe === 'function') {
          this.subscribedPresenceJids.add(subKey);
          if (this.subscribedPresenceJids.size > 2000) {
            const oldestSub = this.subscribedPresenceJids.values().next().value;
            this.subscribedPresenceJids.delete(oldestSub);
          }
          Promise.resolve(initialSock.presenceSubscribe(target))
            .then(() => {
              if (!stopped) initialSock.sendPresenceUpdate?.(currentMode, target)?.catch?.(() => {});
            })
            .catch(() => {});
        }
      }
    }

    sendPresence(currentMode);

    const interval = setInterval(() => {
      if (stopped) return;
      sendPresence(currentMode);
    }, Math.max(1000, this.presenceRefreshMs));
    if (typeof interval.unref === 'function') {
      interval.unref();
    }

    const controller = {
      tenantId: cleanTenantId,
      setMode: (nextMode) => {
        if (stopped) return;
        const normalized = nextMode === 'recording' ? 'recording' : 'composing';
        if (normalized !== currentMode) {
          currentMode = normalized;
          sendPresence(currentMode);
        }
      },
      stop: (sendPaused = true) => {
        if (stopped) return;
        stopped = true;
        clearInterval(interval);
        this.presenceControllers.delete(controller);
        if (sendPaused) {
          sendPresence('paused');
        }
      },
    };

    this.presenceControllers.add(controller);
    return controller;
  }

  async executeImageSlashCommand(cleanTenantId, { msg, remoteJid, slashCmd, quotedText, previewText, isSelfChat, aiPublic }) {
    if (!aiPublic.imageGenEnabled) {
      return { skipped: true, reason: 'image_gen_disabled', remoteJid };
    }

    const safeJid = assertDirectChatJid(remoteJid);
    const prompt = slashCmd.arg || quotedText;
    if (!prompt) {
      try {
        const hint = `Send */${slashCmd.name}* followed by an idea (or swipe-reply to a message). Example: \`/${slashCmd.name} astronaut drinking chai on Mars\``;
        await this.dispatchWhatsAppReply(cleanTenantId, {
          safeJid,
          targetKey: msg?.key,
          reactionEmoji: null,
          replyText: hint,
          skipQuietHours: isSelfChat || aiPublic.skipQuietHours,
        });
        return { replied: true, replyText: hint, replyFormat: 'text', isSelfChat };
      } catch (error) {
        return { replied: false, error: error?.message };
      }
    }

    const thinking = this.startThinkingPresence(
      cleanTenantId,
      safeJid,
      'composing',
      { enabled: aiPublic.typingWhileThinking !== false, altJid: msg?.key?.remoteJidAlt }
    );
    let delivered = false;

    try {
      const { generated, quota } = await this.generateQuotaCheckedImage(
        cleanTenantId,
        prompt,
        slashCmd.name,
        aiPublic
      );

      const reactionEmoji = aiPublic.reactionsEnabled && !isSelfChat ? '🎨' : null;
      const caption = `🎨 *${slashCmd.name === 'meme' ? 'AI Meme' : 'AI Image'}:* ${prompt}`;

      await this.dispatchWhatsAppReply(cleanTenantId, {
        safeJid,
        altJid: msg?.key?.remoteJidAlt || null,
        targetKey: msg?.key,
        reactionEmoji,
        imagePayload: {
          buffer: generated.buffer,
          mimetype: generated.mimetype,
          caption,
        },
        replyText: caption,
        skipQuietHours: isSelfChat || aiPublic.skipQuietHours,
      });
      delivered = true;

      this.nemotron.recordGeneratedImageReply(cleanTenantId, safeJid, {
        prompt,
        model: generated.model,
        mode: slashCmd.name,
        pushName: msg.pushName || (isSelfChat ? 'Self Copilot' : null),
        rawText: previewText,
      });

      const payload = {
        tenantId: cleanTenantId,
        to: safeJid,
        incomingText: previewText,
        replyText: caption,
        model: generated.model,
        toneMode: isSelfChat ? 'copilot' : 'normal',
        modality: slashCmd.name === 'meme' ? 'command_meme' : 'command_imagine',
        replyFormat: 'image',
        reactionEmoji,
        batchedCount: 1,
        isSelfChat,
        timestamp: this.formatTimestamp(),
        pacing: this.pacer.getTenantStats(cleanTenantId, quota || {}),
      };
      this.emitToTenant(cleanTenantId, 'whatsapp:autoreply', payload);
      this.webhooks.dispatchEvent(cleanTenantId, 'autoreply_sent', {
        to: payload.to,
        replyText: payload.replyText,
        model: payload.model,
        replyFormat: payload.replyFormat,
      }).catch(() => {});
      this.emitStatus(cleanTenantId);
      this.onStateMutated?.();
      return { replied: true, ...payload };
    } catch (error) {
      const errorMsg = error?.message || 'Image generation failed';
      this.emitToTenant(cleanTenantId, 'whatsapp:autoreply_error', {
        tenantId: cleanTenantId,
        remoteJid,
        error: errorMsg,
        timestamp: this.formatTimestamp(),
      });
      try {
        const notice = `⚠️ Couldn't generate image for "${prompt}" right now (${errorMsg}). Please try again in a moment!`;
        await this.dispatchWhatsAppReply(cleanTenantId, {
          safeJid,
          altJid: msg?.key?.remoteJidAlt || null,
          targetKey: msg?.key,
          reactionEmoji: null,
          replyText: notice,
          skipQuietHours: isSelfChat || aiPublic.skipQuietHours,
        });
        delivered = true;
      } catch {
        // Ignore secondary notice delivery error when socket is disconnected
      }
      return { replied: false, error: errorMsg };
    } finally {
      thinking.stop(!delivered);
    }
  }

  async executeDirectSlashCommand(cleanTenantId, { msg, remoteJid, slashCmd, quotedText, previewText, isSelfChat, aiPublic }) {
    const safeJid = assertDirectChatJid(remoteJid);
    const spokenInput = slashCmd.name === 'voice' ? slashCmd.arg || quotedText : '';
    const thinking = spokenInput
      ? this.startThinkingPresence(cleanTenantId, safeJid, 'recording', {
          enabled: aiPublic.typingWhileThinking !== false,
          altJid: msg?.key?.remoteJidAlt,
        })
      : { setMode() {}, stop() {} };
    let delivered = false;

    try {
      let replyText = SLASH_HELP_TEXT;
      let voiceAudio = null;

      if (slashCmd.name === 'voice') {
        if (!spokenInput) {
          replyText = 'Send */voice* followed by the message to speak (or swipe-reply to a message with /voice).';
        } else {
          replyText = spokenInput;
          if (this.tts) {
            voiceAudio = await this.tts
              .synthesizeVoiceNote(spokenInput, {
                voice: aiPublic.voiceName,
                autoLanguageVoice: aiPublic.autoLanguageVoice,
              })
              .catch(() => null);
          }
        }
      } else if (slashCmd.name === 'busy') {
        const parts = slashCmd.arg.split(/\s+/).filter(Boolean);
        const firstLower = (parts[0] || '').toLowerCase();
        let profile = 'custom';
        let customNote = slashCmd.arg;

        if (!firstLower || firstLower === 'sleep' || firstLower === 'sleeping') {
          profile = 'sleeping';
          customNote = parts.slice(1).join(' ');
        } else if (firstLower === 'meeting' || firstLower === 'class') {
          profile = 'meeting';
          customNote = parts.slice(1).join(' ');
        } else if (firstLower === 'driving' || firstLower === 'drive') {
          profile = 'driving';
          customNote = parts.slice(1).join(' ');
        }

        const updated = this.setBusyMode(cleanTenantId, {
          enabled: true,
          profile,
          message: customNote || undefined,
        });
        const label = BUSY_PRESETS[updated.busyProfile]?.label || 'Busy Mode';
        replyText = `🌙 *Busy Mode ON* (${label})\nNote: _${updated.busyMessage}_\nSend */back* when you return to view your Catch-Up Digest.`;
      } else if (slashCmd.name === 'back') {
        this.setBusyMode(cleanTenantId, { enabled: false });
        replyText = `✅ *Back Online!* Busy Mode disabled.\n\n${this.nemotron.formatCatchupText(cleanTenantId)}`;
      } else if (slashCmd.name === 'catchup') {
        if (slashCmd.arg.toLowerCase() === 'clear') {
          this.clearCatchupDigest(cleanTenantId);
          replyText = '🧹 *Catch-Up Digest cleared.*';
        } else {
          replyText = this.nemotron.formatCatchupText(cleanTenantId);
        }
      } else if (slashCmd.name === 'remind') {
        const parsed = parseReminderInput(slashCmd.arg, {
          tzOffsetMinutes: this.reminders.tzOffsetMinutes,
        });
        const created = this.reminders.createReminder(cleanTenantId, {
          targetJid: safeJid,
          dueAtMs: parsed.dueAtMs,
          message: parsed.message,
        });
        const dueLabel = dayjs(created.dueAtMs).format('YYYY-MM-DD HH:mm');
        replyText = `⏰ *Reminder #${created.id} set!*\nI'll ping you (${dueLabel}): "${created.message}"`;
      } else if (slashCmd.name === 'reminders') {
        const pending = this.reminders.listReminders(cleanTenantId).filter((r) => r.status === 'pending');
        if (pending.length === 0) {
          replyText = '📭 No pending reminders scheduled. Try `/remind 15m check notes`.';
        } else {
          replyText = [
            `⏰ *Pending Reminders (${pending.length}):*`,
            ...pending.slice(0, 10).map((r) => `• *#${r.id}* (${dayjs(r.dueAtMs).format('MMM D HH:mm')}): ${r.message}`),
          ].join('\n');
        }
      } else if (
        [
          'chats',
          'chat_history',
          'send_chat',
          'pause_chat',
          'resume_chat',
          'tone_chat',
          'tag_chat',
          'ai_toggle',
          'flows_ctrl',
          'pay',
          'approve_payment',
          'reject_payment',
        ].includes(slashCmd.name)
      ) {
        replyText = await this.executeSelfChatControlCommand(cleanTenantId, slashCmd, { safeJid });
        if (!replyText) return { handled: true, command: slashCmd.name, remoteJid };
      }

      const replyFormat = voiceAudio?.buffer
        ? voiceAudio.ptt
          ? 'voice_note'
          : 'audio'
        : 'text';

      await this.dispatchWhatsAppReply(cleanTenantId, {
        safeJid,
        altJid: msg?.key?.remoteJidAlt || null,
        targetKey: msg?.key,
        reactionEmoji: null,
        voiceAudio,
        replyText,
        skipQuietHours: isSelfChat || aiPublic.skipQuietHours,
      });
      delivered = true;

      const payload = {
        tenantId: cleanTenantId,
        to: safeJid,
        incomingText: previewText,
        replyText,
        model: `command:/${slashCmd.name}`,
        toneMode: isSelfChat ? 'copilot' : 'normal',
        modality: slashCmd.name === 'voice' ? 'command_voice' : 'command_help',
        replyFormat,
        reactionEmoji: null,
        batchedCount: 1,
        isSelfChat,
        timestamp: this.formatTimestamp(),
        pacing: this.pacer.getTenantStats(cleanTenantId),
      };
      this.emitToTenant(cleanTenantId, 'whatsapp:autoreply', payload);
      this.webhooks.dispatchEvent(cleanTenantId, 'autoreply_sent', {
        to: payload.to,
        replyText: payload.replyText,
        model: payload.model,
        replyFormat: payload.replyFormat,
      }).catch(() => {});
      this.emitStatus(cleanTenantId);
      return { replied: true, ...payload };
    } catch (error) {
      this.emitToTenant(cleanTenantId, 'whatsapp:autoreply_error', {
        tenantId: cleanTenantId,
        remoteJid,
        error: error?.message || 'Slash command failed',
        timestamp: this.formatTimestamp(),
      });
      return { replied: false, error: error?.message };
    } finally {
      thinking.stop(!delivered);
    }
  }

  async processIncomingBatch(cleanTenantId, entries, existingThinking = null) {
    if (!Array.isArray(entries) || entries.length === 0) {
      existingThinking?.stop(true);
      return null;
    }

    const latest = entries[entries.length - 1];
    const remoteJid = latest.remoteJid;
    const altJid = latest.altJid || entries.find((e) => e.altJid)?.altJid || null;
    const pushName = latest.pushName || entries.find((e) => e.pushName)?.pushName || null;
    const isSelfChat = entries.some((e) => e.isSelfChat);
    const command = latest.command || null;
    const combinedText = entries.map((e) => e.incomingText).filter(Boolean).join('\n');
    const previewText =
      combinedText || entries.map((e) => e.previewText).filter(Boolean).join('\n');
    const mediaPayload = [...entries].reverse().find((e) => e.mediaPayload)?.mediaPayload || null;

    const aiPublic = this.nemotron.getPublicConfig(cleanTenantId);
    if ((!isSelfChat && !aiPublic.enabled) || !aiPublic.hasApiKey) {
      existingThinking?.stop(true);
      return {
        skipped: true,
        reason: aiPublic.hasApiKey ? 'disabled' : 'missing_api_key',
        remoteJid,
      };
    }

    if (!isSelfChat) {
      const policy = this.nemotron.evaluateIncomingPolicy(
        cleanTenantId,
        remoteJid,
        altJid,
        combinedText
      );
      if (!policy.allowed) {
        existingThinking?.stop(true);
        this.emitToTenant(cleanTenantId, 'whatsapp:autoreply_skipped', {
          tenantId: cleanTenantId,
          remoteJid,
          reason: policy.reason,
          detail: policy.detail || null,
          timestamp: this.formatTimestamp(),
        });
        return { skipped: true, reason: policy.reason, remoteJid };
      }
    }

    const safeJid = assertDirectChatJid(remoteJid);
    const initialVoiceLikely =
      aiPublic.voiceReplyMode === 'always' ||
      (aiPublic.voiceReplyMode === 'match_voice' && mediaPayload?.kind === 'audio');
    const thinking = existingThinking ?? this.startThinkingPresence(
      cleanTenantId,
      safeJid,
      initialVoiceLikely ? 'recording' : 'composing',
      { enabled: aiPublic.typingWhileThinking !== false, altJid }
    );
    if (existingThinking && initialVoiceLikely) {
      thinking.setMode('recording');
    }
    let delivered = false;

    try {
      let linkContext = null;
      if (!mediaPayload && aiPublic.linkReaderEnabled && this.linkService) {
        linkContext = await this.linkService.enrichPromptWithLinks(combinedText).catch(() => null);
      }
      const contextParts = [];

      const fullAiConfig = this.nemotron.getConfig(cleanTenantId);
      const pendingPayment = !isSelfChat ? this.paymentVerify.getLatestPendingPayment(cleanTenantId, safeJid) : null;
      if (pendingPayment && !mediaPayload) {
        const utrMatch = String(combinedText || '').match(/\b(\d{12})\b/);
        if (utrMatch) {
          const proof = this.paymentVerify.submitPaymentProof(cleanTenantId, {
            jid: safeJid,
            utr: utrMatch[1],
            statusText: 'paid',
            autoConfirm: Boolean(fullAiConfig.paymentAutoConfirm),
          });
          const mkRes = await this.tryAutoVerifyWithMobiKwik(cleanTenantId, proof, pendingPayment);
          const finalVerified = Boolean(mkRes?.verified || proof.verified);
          const finalPayment = mkRes?.payment || proof.payment;
          let replyMsg = `⚠️ *Payment Verification Issue:* ${proof.message}`;
          if (mkRes?.verified) {
            replyMsg = `✅ *MobiKwik Payment Confirmed!*\nAmount: ₹${finalPayment.amount || finalPayment.manualTotal}\nUTR: \`${proof.utr}\`\n\nSending your PAID receipt now!`;
          } else if (proof.verified) {
            this.handleVerifiedPayment(cleanTenantId, safeJid, { verified: true, utr: proof.utr, payment: proof.payment });
            replyMsg = `✅ *Payment Auto-Confirmed!*\nAmount: ₹${proof.payment.manualTotal || proof.payment.amount}\nUTR: \`${proof.utr}\`\n\nSending your PAID receipt now!`;
          } else if (proof.awaitingApproval) {
            this.notifyOwnerPaymentProof(cleanTenantId, safeJid, proof);
            replyMsg = `⏳ *Payment Proof Received!*\nUTR: \`${proof.utr}\`\nAmount: ₹${proof.payment.manualTotal || proof.payment.amount} (includes 2% manual review fee)\n\nOur team is verifying the bank credit and will confirm shortly.`;
          }
          await this.dispatchWhatsAppReply(cleanTenantId, {
            safeJid,
            altJid,
            targetKey: latest.msg?.key,
            replyText: replyMsg,
            skipQuietHours: aiPublic.skipQuietHours,
          });
          if (proof.verified && !mkRes?.verified) {
            await this.deliverPaidReceiptAndFulfillment(cleanTenantId, proof.payment);
          }
          delivered = true;
          return { replied: true, verified: finalVerified, mobikwikMatched: Boolean(mkRes?.verified), awaitingApproval: !finalVerified && Boolean(proof.awaitingApproval), utr: proof.utr };
        }
      }
      let imageForensics = { imageHash: '', editorDetected: false, editorTool: '' };
      if (pendingPayment && mediaPayload?.kind === 'image') {
        if (Buffer.isBuffer(mediaPayload.buffer)) {
          imageForensics = inspectPaymentImageBuffer(mediaPayload.buffer);
        }
        contextParts.push(
          `[PAYMENT_PROOF_CHECK: Customer has a pending ₹${pendingPayment.manualTotal || pendingPayment.amount} manual-review UPI payment to ${pendingPayment.upiId}. Inspect this image carefully for ANY signs of Photoshop editing, pasted/misaligned fonts, AI-generated artifacts, or altered UTR/amount. Include [[VERIFY_PAYMENT:<status>|<amount>|<12_digit_utr>|<payee_upi>|<edited_yes_or_no>|<short_fraud_reason>|<iso_or_date_if_visible>]] once in your reply.]`
        );
      }
      if (fullAiConfig.orderLookupEnabled && fullAiConfig.orderLookupUrl && !mediaPayload) {
        const orderId = extractOrderQueryId(combinedText);
        if (orderId) {
          const orderRes = await this.orders
            .lookupOrder({
              url: fullAiConfig.orderLookupUrl,
              authHeader: fullAiConfig.orderLookupHeader,
              orderId,
              customerPhone: extractPhoneFromJid(safeJid),
            })
            .catch(() => null);
          if (orderRes?.summary) {
            contextParts.push(`[LIVE_ORDER_STATUS: ${orderRes.summary}]`);
          }
        }
      }

      const bookingCfg = this.bookings.getConfig(cleanTenantId);
      if (bookingCfg.enabled && !isSelfChat) {
        const today = new Date().toISOString().slice(0, 10);
        const slots = this.bookings.getAvailableSlots(cleanTenantId, today).slice(0, 8);
        contextParts.push(
          `[APPOINTMENT_BOOKING_ENABLED: "${bookingCfg.bookingTitle}", today=${today}, available_today=${slots.join(', ') || 'none'}. If the user confirms a date & time, include [[BOOK_SLOT: YYYY-MM-DD | HH:MM | ${pushName || 'Customer'}]] in your reply.]`
        );
      }

      const catalogCtx = !isSelfChat ? this.catalog.buildCatalogContext(cleanTenantId) : '';
      if (catalogCtx) {
        contextParts.push(catalogCtx);
      }

      if (!isSelfChat && fullAiConfig.businessHoursEnabled && !this.isWithinBusinessHours(fullAiConfig)) {
        contextParts.push(
          `[AFTER_HOURS_NOTICE: Business is currently closed (${fullAiConfig.businessStartHour}:00-${fullAiConfig.businessEndHour}:00). Politely mention: "${fullAiConfig.afterHoursMessage || 'We are currently offline and will respond during business hours.'}"]`
        );
      }

      const vaultCtx = this.mediaVault.buildAiPromptContext(cleanTenantId);
      if (vaultCtx) {
        contextParts.push(vaultCtx);
      }

      if (!isSelfChat && fullAiConfig.autoLanguageMatch !== false) {
        contextParts.push(
          '[LANGUAGE_POLICY: Automatically detect the language of the customer message (e.g., English, Hindi, Odia, Bengali, Tamil, Arabic, Spanish) and reply naturally in that same language.]'
        );
      }
      if (fullAiConfig.upiId) {
        contextParts.push(
          `[UPI_PAYMENT: If the customer asks to pay or checkout, you can include [[PAYMENT_LINK:<amount>|<short note>]] once to send a UPI payment link for ${fullAiConfig.upiId}.]`
        );
      }

      if (contextParts.length > 0) {
        linkContext = {
          ...(linkContext && typeof linkContext === 'object' ? linkContext : {}),
          enrichedContext: [linkContext?.enrichedContext, ...contextParts].filter(Boolean).join('\n\n'),
        };
      }

      const aiResult = await this.nemotron.generateReply(cleanTenantId, remoteJid, combinedText, {
        pushName,
        altJid,
        media: mediaPayload,
        linkContext,
        command,
        isSelfChat,
      });

      const mediaTagMatch = String(aiResult.replyText || '').match(/\[\[SEND_MEDIA:([^\]]+)\]\]/i);
      let vaultMediaTarget = mediaTagMatch ? mediaTagMatch[1].trim() : null;
      if (mediaTagMatch) {
        aiResult.replyText = aiResult.replyText.replace(/\[\[SEND_MEDIA:[^\]]+\]\]/gi, '').trim();
        if (!aiResult.replyText) {
          aiResult.replyText = 'Here is the file you requested.';
        }
      } else if (!isSelfChat) {
        const kwMatch = this.mediaVault.findMatchingItem(cleanTenantId, previewText);
        if (kwMatch) vaultMediaTarget = kwMatch.id;
      }

      const payTagMatch = String(aiResult.replyText || '').match(/\[\[PAYMENT_LINK:([^|\]]+)(?:\|([^\]]*))?\]\]/i);
      const upiPaymentReq = payTagMatch
        ? { amount: payTagMatch[1].trim(), note: (payTagMatch[2] || 'Order Payment').trim() }
        : null;
      if (payTagMatch) {
        aiResult.replyText = aiResult.replyText.replace(/\[\[PAYMENT_LINK:[^\]]+\]\]/gi, '').trim();
        if (!aiResult.replyText) {
          aiResult.replyText = `Please scan the UPI QR code below to pay ₹${upiPaymentReq.amount}.`;
        }
      }

      const verifyMatch = String(aiResult.replyText || '').match(/\[\[VERIFY_PAYMENT:([^\]]+)\]\]/i);
      if (verifyMatch) {
        aiResult.replyText = aiResult.replyText.replace(/\[\[VERIFY_PAYMENT:[^\]]+\]\]/gi, '').trim();
        const parts = verifyMatch[1].split('|').map((s) => s.trim());
        const editedFlag = /^(yes|true|edited|fake|ai|tampered)$/i.test(parts[4] || '');
        const proof = this.paymentVerify.submitPaymentProof(cleanTenantId, {
          jid: safeJid,
          statusText: parts[0] || '',
          amount: parts[1] || '',
          utr: parts[2] || '',
          upiId: parts[3] || '',
          editedSuspected: editedFlag,
          fraudReason: parts[5] || '',
          screenshotTimestamp: parts[6] || '',
          imageHash: imageForensics.imageHash,
          editorDetected: imageForensics.editorDetected,
          editorTool: imageForensics.editorTool,
          autoConfirm: Boolean(fullAiConfig.paymentAutoConfirm),
        });
        if (proof.flaggedFraud) {
          this.notifyPaymentFraud(cleanTenantId, safeJid, proof);
          aiResult.replyText = `🚨 *Verification Flagged:* ${proof.message}`;
        } else {
          const mkRes = await this.tryAutoVerifyWithMobiKwik(cleanTenantId, proof, pendingPayment);
          if (mkRes?.verified) {
            aiResult.replyText = `✅ *MobiKwik Payment Confirmed!*\nAmount: ₹${mkRes.payment.amount || mkRes.payment.manualTotal}\nUTR: \`${proof.utr}\`\n\nYour PAID receipt is on the way!`;
          } else if (proof.verified) {
            this.handleVerifiedPayment(cleanTenantId, safeJid, { verified: true, utr: proof.utr, payment: proof.payment });
            aiResult.replyText = `✅ *Payment Auto-Confirmed!*\nAmount: ₹${proof.payment.manualTotal || proof.payment.amount}\nUTR: \`${proof.utr}\`\n\nYour PAID receipt is on the way!`;
            setTimeout(() => {
              this.deliverPaidReceiptAndFulfillment(cleanTenantId, proof.payment).catch(() => {});
            }, 50);
          } else if (proof.awaitingApproval) {
            this.notifyOwnerPaymentProof(cleanTenantId, safeJid, proof);
            aiResult.replyText = `⏳ *Payment Screenshot Received!*\nUTR: \`${proof.utr}\`\nAmount: ₹${proof.payment.manualTotal || proof.payment.amount}\n\nWaiting for owner confirmation.`;
          } else {
            aiResult.replyText = `⚠️ *Payment Verification Issue:* ${proof.message}`;
          }
        }
      }

      const bookingCmd = bookingCfg.enabled ? extractBookingTag(aiResult.replyText) : null;
      if (bookingCmd) {
        try {
          const createdBooking = this.bookings.createBooking(cleanTenantId, {
            targetJid: safeJid,
            contactName: bookingCmd.contactName || pushName || '',
            date: bookingCmd.date,
            time: bookingCmd.time,
          });
          if (bookingCfg.autoRemindMinutes > 0) {
            const slotTs = Date.parse(`${createdBooking.date}T${createdBooking.time}:00Z`);
            if (Number.isFinite(slotTs)) {
              const dueAtMs = Math.max(Date.now() + 60000, slotTs - bookingCfg.autoRemindMinutes * 60000);
              this.reminders.createReminder(cleanTenantId, {
                targetJid: safeJid,
                dueAtMs,
                message: `Reminder: Your ${createdBooking.title} is scheduled at ${createdBooking.time} on ${createdBooking.date}.`,
                kind: 'followup',
              });
            }
          }
          aiResult.replyText = bookingCmd.extraText
            ? `${bookingCmd.extraText}\n\n✅ Confirmed *${createdBooking.title}* for ${createdBooking.date} at ${createdBooking.time}.`
            : `✅ Confirmed *${createdBooking.title}* for ${createdBooking.date} at ${createdBooking.time}.`;
        } catch (err) {
          aiResult.replyText = bookingCmd.extraText || err?.message || 'That slot is unavailable. Please pick another time.';
        }
      }

      const inlineImageCmd = aiPublic.imageGenEnabled
        ? extractGeneratedImageTag(aiResult.replyText)
        : null;

      if (inlineImageCmd?.prompt) {
        thinking.setMode('composing');
        const reactionEmoji = aiPublic.reactionsEnabled && !isSelfChat ? '🎨' : null;
        try {
          const { generated, quota: imgQuota } = await this.generateQuotaCheckedImage(
            cleanTenantId,
            inlineImageCmd.prompt,
            inlineImageCmd.mode,
            aiPublic
          );
          const caption =
            inlineImageCmd.extraText ||
            `🎨 *AI ${inlineImageCmd.mode === 'meme' ? 'Meme' : 'Image'}:* ${inlineImageCmd.prompt}`;

          await this.dispatchWhatsAppReply(cleanTenantId, {
            safeJid,
            altJid,
            targetKey: latest.msg?.key,
            reactionEmoji,
            imagePayload: {
              buffer: generated.buffer,
              mimetype: generated.mimetype,
              caption,
            },
            replyText: caption,
            skipQuietHours: isSelfChat || aiPublic.skipQuietHours,
          });
          delivered = true;

          this.nemotron.recordReplyDelivery(cleanTenantId, safeJid, {
            reactionEmoji,
            imageGenerated: true,
            replacementContent: caption,
            generatedModel: generated.model,
          });

          const imgPayload = {
            tenantId: cleanTenantId,
            to: safeJid,
            incomingText: previewText,
            replyText: caption,
            model: generated.model,
            toneMode: aiResult.toneMode,
            modality: inlineImageCmd.mode === 'meme' ? 'command_meme' : 'command_imagine',
            replyFormat: 'image',
            reactionEmoji,
            batchedCount: entries.length,
            isSelfChat,
            timestamp: this.formatTimestamp(),
            pacing: this.pacer.getTenantStats(cleanTenantId, imgQuota || {}),
          };
          this.emitToTenant(cleanTenantId, 'whatsapp:autoreply', imgPayload);
          this.emitStatus(cleanTenantId);
          this.onStateMutated?.();
          return { replied: true, ...imgPayload };
        } catch (imgErr) {
          const fallbackMsg =
            inlineImageCmd.extraText ||
            `Couldn't generate that image right now (${imgErr?.message || 'image service error'}). Try \`/imagine ${inlineImageCmd.prompt}\` shortly!`;
          await this.dispatchWhatsAppReply(cleanTenantId, {
            safeJid,
            altJid,
            targetKey: latest.msg?.key,
            reactionEmoji: null,
            replyText: fallbackMsg,
            skipQuietHours: isSelfChat || aiPublic.skipQuietHours,
          });
          delivered = true;
          this.nemotron.recordReplyDelivery(cleanTenantId, safeJid, { replacementContent: fallbackMsg });
          return { replied: true, replyText: fallbackMsg, replyFormat: 'text', isSelfChat };
        }
      }

      const reactionEmoji =
        aiPublic.reactionsEnabled && !isSelfChat && !command
          ? pickReactionEmoji({
              text: combinedText,
              toneMode: aiResult.toneMode,
              modality: aiResult.modality,
              isVip: aiResult.isVip,
            })
          : null;

      const wantsVoiceReply =
        aiPublic.voiceReplyMode === 'always' ||
        (aiPublic.voiceReplyMode === 'match_voice' && aiResult.modality === 'audio');

      let voiceAudio = null;
      if (wantsVoiceReply && this.tts) {
        thinking.setMode('recording');
        try {
          voiceAudio = await this.tts.synthesizeVoiceNote(aiResult.replyText, {
            voice: aiPublic.voiceName,
            vipVoiceName: aiPublic.vipVoiceName,
            isVip: aiResult.isVip,
            autoLanguageVoice: aiPublic.autoLanguageVoice,
          });
        } catch {
          voiceAudio = null;
          thinking.setMode('composing');
        }
      }

      const replyFormat = voiceAudio?.buffer
        ? voiceAudio.ptt
          ? 'voice_note'
          : 'audio'
        : 'text';

      await this.dispatchWhatsAppReply(cleanTenantId, {
        safeJid,
        altJid,
        targetKey: latest.msg?.key,
        reactionEmoji,
        voiceAudio,
        replyText: aiResult.replyText,
        skipQuietHours: isSelfChat || aiPublic.skipQuietHours,
      });
      delivered = true;

      if (vaultMediaTarget) {
        await this.sendVaultMedia(cleanTenantId, safeJid, vaultMediaTarget).catch(() => null);
      }

      if (upiPaymentReq) {
        await this.sendUpiPayment(cleanTenantId, safeJid, upiPaymentReq).catch(() => null);
      }

      if (aiPublic.busyModeEnabled && !isSelfChat) {
        this.nemotron.recordCatchupItem(cleanTenantId, {
          jid: safeJid,
          pushName,
          snippet: previewText,
          isVip: aiResult.isVip,
        });
      }

      this.nemotron.recordReplyDelivery(cleanTenantId, safeJid, {
        voiceOut: Boolean(voiceAudio?.buffer),
        reactionEmoji,
      });

      const payload = {
        tenantId: cleanTenantId,
        to: safeJid,
        incomingText: previewText,
        replyText: aiResult.replyText,
        model: aiResult.model,
        toneMode: aiResult.toneMode,
        modality: aiResult.modality,
        replyFormat,
        reactionEmoji,
        batchedCount: entries.length,
        isSelfChat,
        timestamp: this.formatTimestamp(),
        pacing: this.pacer.getTenantStats(cleanTenantId),
      };
      this.emitToTenant(cleanTenantId, 'whatsapp:autoreply', payload);
      this.webhooks.dispatchEvent(cleanTenantId, 'autoreply_sent', {
        to: payload.to,
        replyText: payload.replyText,
        model: payload.model,
        replyFormat: payload.replyFormat,
      }).catch(() => {});
      if (!isSelfChat) {
        this.growth.trackNudgeCandidate(cleanTenantId, safeJid, { fromCustomer: false });
        const qual = this.nemotron.autoQualifyContact(cleanTenantId, safeJid, combinedText, aiResult.replyText);
        if (qual?.updated) {
          this.sequences.autoEnrollByStage(cleanTenantId, qual.leadStage, {
            targetJid: qual.jid,
          });
          if (aiPublic.googleSheetsWebhookUrl) {
            this.growth
              .syncLeadToGoogleSheets(aiPublic.googleSheetsWebhookUrl, {
                tenantId: cleanTenantId,
                jid: qual.jid,
                phone: extractPhoneFromJid(qual.jid) || qual.jid,
                stage: qual.leadStage,
              })
              .catch(() => {});
          }
          if (qual.leadStage === 'converted' && aiPublic.reviewCollectorEnabled && aiPublic.googleReviewUrl) {
            this.growth.scheduleReviewRequest(cleanTenantId, qual.jid, {
              delayHours: aiPublic.reviewDelayHours,
              googleReviewUrl: aiPublic.googleReviewUrl,
            });
          }
          this.webhooks.dispatchEvent(cleanTenantId, 'lead_qualified', {
            jid: qual.jid,
            leadStage: qual.leadStage,
            triggerText: combinedText.slice(0, 200),
          }).catch(() => {});
        }
      }
      this.emitStatus(cleanTenantId);
      this.onStateMutated?.();
      return { replied: true, ...payload };
    } catch (error) {
      this.emitToTenant(cleanTenantId, 'whatsapp:autoreply_error', {
        tenantId: cleanTenantId,
        remoteJid,
        error: error?.message || 'Auto-reply failed',
        timestamp: this.formatTimestamp(),
      });
      return { replied: false, error: error?.message };
    } finally {
      thinking.stop(!delivered);
    }
  }

  /**
   * Disconnect a tenant's WhatsApp socket and optionally wipe saved auth credentials.
   */
  async disconnect(tenantId, wipeAuth = false) {
    const cleanTenantId = sanitizeTenantId(tenantId);
    this.clearTenantBatches(cleanTenantId, 'disconnected');
    for (const ctrl of Array.from(this.presenceControllers)) {
      if (ctrl.tenantId === cleanTenantId) {
        ctrl.stop(false);
      }
    }
    for (const subKey of Array.from(this.subscribedPresenceJids)) {
      if (subKey.startsWith(`${cleanTenantId}:`)) {
        this.subscribedPresenceJids.delete(subKey);
      }
    }
    const sessionPath = getSessionPath(cleanTenantId, this.sessionsBaseDir, this.sessionsDirName);
    const session = this.sessions.get(cleanTenantId);

    if (session) {
      this.clearSessionTimers(session);
      const sock = session.sock;
      session.sock = null;
      this.sessions.delete(cleanTenantId);

      if (sock) {
        if (wipeAuth && typeof sock.logout === 'function') {
          try {
            await sock.logout();
          } catch {
            // Ignore logout error if socket was not fully open
          }
        }
        this.closeSocketQuietly(sock);
      }
    }

    if (wipeAuth) {
      if (fs.existsSync(sessionPath)) {
        fs.rmSync(sessionPath, { recursive: true, force: true });
        this.onStateMutated?.();
      }
      if (this.pgAuthPool) {
        await deletePostgresAuthState(this.pgAuthPool, cleanTenantId).catch(() => {});
      }
    }

    this.emitToTenant(cleanTenantId, 'whatsapp:disconnected', {
      tenantId: cleanTenantId,
      loggedOut: Boolean(wipeAuth),
      status: SESSION_STATUS.DISCONNECTED,
    });

    return this.emitStatus(cleanTenantId);
  }

  /**
   * Scan `.wa_sessions/` for previously linked accounts and reconnect them with staggered concurrency
   * so startup doesn't stampede CPU, RAM, or WhatsApp WebSockets when scaling to many users.
   */
  async reconnectSavedSessions() {
    const sessionsRoot = getSessionsRoot(this.sessionsBaseDir, this.sessionsDirName);
    const candidates = new Set();

    if (fs.existsSync(sessionsRoot)) {
      for (const entry of fs.readdirSync(sessionsRoot, { withFileTypes: true })) {
        if (!entry.isDirectory() || !entry.name.startsWith('session_')) continue;
        const rawTenantId = entry.name.slice('session_'.length);
        if (!rawTenantId) continue;
        try {
          const cleanTenantId = sanitizeTenantId(rawTenantId);
          if (cleanTenantId !== rawTenantId) continue;
          const sessionPath = path.join(sessionsRoot, entry.name);
          if (hasValidSavedCreds(sessionPath)) {
            candidates.add(cleanTenantId);
          }
        } catch {
          // Ignore invalid folder
        }
      }
    }

    if (this.pgAuthPool && !this.hasCustomMultiFileAuth) {
      try {
        const pgLinked = await listPostgresLinkedTenants(this.pgAuthPool);
        for (const rawId of pgLinked) {
          try {
            candidates.add(sanitizeTenantId(rawId));
          } catch {
            // Ignore invalid ID
          }
        }
      } catch {
        // Ignore transient Postgres read errors
      }
    }

    const reconnected = [];
    for (const cleanTenantId of candidates) {
      const quota = this.getQuota(cleanTenantId);
      if (quota?.suspended) continue;
      reconnected.push(cleanTenantId);
    }

    if (reconnected.length === 0) {
      return reconnected;
    }

    const concurrency = Math.max(1, Number(this.reconnectConcurrency) || 3);
    const staggerMs = Math.max(0, Number(this.reconnectStaggerMs) || 0);
    let cursor = 0;

    const runWorker = async () => {
      while (cursor < reconnected.length) {
        const idx = cursor;
        cursor += 1;
        const cleanTenantId = reconnected[idx];
        if (idx > 0 && staggerMs > 0) {
          await new Promise((r) => setTimeout(r, staggerMs));
        }
        await this.initializeSession(cleanTenantId, false).catch(() => {});
      }
    };

    const workerCount = Math.min(concurrency, reconnected.length);
    const poolPromise = Promise.all(Array.from({ length: workerCount }, () => runWorker()));
    // Trigger initial batch synchronously on first tick while staggering overflow sessions safely in background
    void poolPromise;
    return reconnected;
  }

  /**
   * Gracefully close all active sockets without wiping saved auth on disk.
   */
  async shutdown() {
    this.reminders.stopScheduler();
    this.campaigns.stopScheduler();
    if (this.paymentPollerTimer) {
      clearInterval(this.paymentPollerTimer);
      this.paymentPollerTimer = null;
    }
    this.subscribedPresenceJids.clear();
    for (const ctrl of Array.from(this.presenceControllers)) {
      ctrl.stop(false);
    }
    for (const batchKey of Array.from(this.incomingBatches.keys())) {
      const batch = this.incomingBatches.get(batchKey);
      if (batch) {
        clearTimeout(batch.timer);
        this.incomingBatches.delete(batchKey);
        for (const waiter of batch.waiters) {
          waiter({ skipped: true, reason: 'shutdown', remoteJid: batch.primaryRemoteJid });
        }
      }
    }
    for (const [, session] of this.sessions) {
      this.clearSessionTimers(session);
      this.closeSocketQuietly(session.sock);
      session.sock = null;
    }
    this.sessions.clear();
  }
}

export const whatsappService = new WhatsAppService();
