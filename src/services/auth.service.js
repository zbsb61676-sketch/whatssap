import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { sessionSyncStore } from './session.sync.js';
import { cleanPhoneNumber, getSessionsRoot, sanitizeTenantId, ValidationError } from './whatsapp.helpers.js';
import { ZAPUPI_DEFAULT_GATEWAY_IP } from './zapupi.service.js';

const TOKEN_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days
export const AUTH_COOKIE_NAME = 'wa_owner_session';

const DEFAULT_MAX_TENANTS_PER_USER = Number(process.env.WA_MAX_TENANTS_PER_USER ?? 3);
const DEFAULT_USER_DAILY_MSG_CAP = Number(process.env.WA_DAILY_MESSAGE_CAP ?? 200);
const DEFAULT_USER_DAILY_IMAGE_CAP = Number(process.env.WA_DAILY_IMAGE_CAP ?? 20);
const DEFAULT_ALLOW_SHARED_AI_KEY = process.env.ALLOW_SHARED_AI_KEY !== 'false';
const RESERVED_USERNAMES = new Set(['owner', 'admin', 'root', 'system', 'all', 'default', 'public']);

export const SUBSCRIPTION_PLANS = Object.freeze({
  free: {
    id: 'free',
    name: 'Unpaid / Base',
    billingCycle: 'free',
    durationDays: null,
    priceInr: 0,
    priceUsd: 0,
    badge: 'Base',
    audience: 'Preview workspace before activating a plan',
    public: false,
    maxTenants: 1,
    dailyMessageCap: 50,
    dailyImageCap: 5,
    campaignMaxRecipients: 25,
    allowSharedAiKey: true,
    allowedFeatures: {
      campaigns: false,
      workflows: false,
      developerApi: false,
    },
    features: [
      '1 WhatsApp workspace',
      '50 AI messages / day',
      '5 AI images / day',
      'Up to 25 campaign contacts',
    ],
  },
  starter_15d: {
    id: 'starter_15d',
    name: '15-Day Starter',
    billingCycle: '15 days',
    durationDays: 15,
    priceInr: 79,
    priceUsd: 1,
    badge: '15 Days',
    audience: 'Solo sellers, freelancers & local shops',
    maxTenants: 1,
    dailyMessageCap: 150,
    dailyImageCap: 15,
    campaignMaxRecipients: 100,
    allowSharedAiKey: true,
    allowedFeatures: {
      campaigns: true,
      workflows: false,
      developerApi: false,
    },
    features: [
      '1 WhatsApp workspace',
      '150 AI messages / day & 15 AI images / day',
      '1-on-1 Campaigns (up to 100 contacts)',
      'Media Vault & Chats Viewer',
    ],
  },
  weekly_pro: {
    id: 'weekly_pro',
    name: 'Weekly Pro',
    billingCycle: 'weekly',
    durationDays: 7,
    priceInr: 149,
    priceUsd: 2,
    badge: '7 Days',
    audience: 'Event promoters & short-campaign sellers',
    maxTenants: 2,
    dailyMessageCap: 250,
    dailyImageCap: 25,
    campaignMaxRecipients: 150,
    allowSharedAiKey: true,
    allowedFeatures: {
      campaigns: true,
      workflows: true,
      developerApi: false,
    },
    features: [
      '2 WhatsApp workspaces',
      '250 AI messages / day & 25 AI images / day',
      'Visual Flow Builder + Quick Menus',
      '1-on-1 Campaigns (up to 150 contacts)',
    ],
  },
  monthly_pro: {
    id: 'monthly_pro',
    name: 'Monthly Pro',
    billingCycle: 'monthly',
    durationDays: 30,
    priceInr: 499,
    priceUsd: 6,
    badge: 'Popular · 30 Days',
    audience: 'Growing businesses, clinics & online stores',
    maxTenants: 3,
    dailyMessageCap: 500,
    dailyImageCap: 60,
    campaignMaxRecipients: 500,
    allowSharedAiKey: true,
    allowedFeatures: {
      campaigns: true,
      workflows: true,
      developerApi: true,
    },
    features: [
      '3 WhatsApp workspaces',
      '500 AI messages / day & 60 AI images / day',
      'Visual Flow Builder + Campaigns (500 contacts)',
      'Developer API & Outbound Webhooks',
    ],
  },
  monthly_business: {
    id: 'monthly_business',
    name: 'Monthly Business',
    billingCycle: 'monthly',
    durationDays: 30,
    priceInr: 1299,
    priceUsd: 15,
    badge: 'Scale · 30 Days',
    audience: 'Marketing agencies & multi-branch teams',
    maxTenants: 10,
    dailyMessageCap: 2000,
    dailyImageCap: 250,
    campaignMaxRecipients: 2000,
    allowSharedAiKey: true,
    allowedFeatures: {
      campaigns: true,
      workflows: true,
      developerApi: true,
    },
    features: [
      '10 WhatsApp workspaces',
      '2,000 AI messages / day & 250 AI images / day',
      'All Flow Builder, Campaigns (2,000) & API access',
      'Priority scale headroom',
    ],
  },
});

function base64UrlEncode(input) {
  return Buffer.from(input).toString('base64url');
}

function base64UrlDecode(str) {
  return Buffer.from(str, 'base64url').toString('utf8');
}

function hashPasswordWithSalt(password, saltHex = crypto.randomBytes(16).toString('hex')) {
  const derived = crypto.scryptSync(String(password), saltHex, 64).toString('hex');
  return `${saltHex}:${derived}`;
}

function verifyScryptHash(password, stored) {
  const [saltHex, expectedHex] = String(stored ?? '').split(':');
  if (!saltHex || !expectedHex) return false;
  const derived = crypto.scryptSync(String(password), saltHex, 64);
  const expected = Buffer.from(expectedHex, 'hex');
  if (derived.length !== expected.length) return false;
  return crypto.timingSafeEqual(derived, expected);
}

function safeEqualStrings(a, b) {
  const bufA = Buffer.from(String(a ?? ''), 'utf8');
  const bufB = Buffer.from(String(b ?? ''), 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function normalizeUsername(raw) {
  return String(raw ?? '').trim().toLowerCase();
}

function validateUsername(raw) {
  const clean = normalizeUsername(raw);
  if (!/^[a-z0-9][a-z0-9_-]{2,23}$/.test(clean)) {
    throw new ValidationError('Username must be 3-24 characters using lowercase letters, numbers, _ or -');
  }
  if (RESERVED_USERNAMES.has(clean)) {
    throw new ValidationError(`Username "${clean}" is reserved`, 400);
  }
  return clean;
}

function clampInt(val, min, max, fallback) {
  const num = Number(val);
  if (!Number.isFinite(num)) return fallback;
  return Math.max(min, Math.min(max, Math.round(num)));
}

export function parseCookieHeader(cookieHeader) {
  const cookies = {};
  if (!cookieHeader) return cookies;
  for (const part of String(cookieHeader).split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key) {
      try {
        cookies[key] = decodeURIComponent(val);
      } catch {
        cookies[key] = val;
      }
    }
  }
  return cookies;
}

export function extractAuthTokenFromHeaders(headers = {}) {
  const authHeader = headers.authorization || headers.Authorization;
  if (typeof authHeader === 'string' && authHeader.toLowerCase().startsWith('bearer ')) {
    const token = authHeader.slice(7).trim();
    if (token) return token;
  }
  const cookies = parseCookieHeader(headers.cookie || headers.Cookie);
  return cookies[AUTH_COOKIE_NAME] || null;
}

export class OwnerAuthService {
  constructor(options = {}) {
    this.sessionsBaseDir = options.sessionsBaseDir ?? process.cwd();
    this.sessionsDirName = options.sessionsDirName ?? (process.env.WA_SESSIONS_DIR || '.wa_sessions');
    this.envPassword = options.envPassword ?? process.env.OWNER_PASSWORD ?? '';
    this.envSecret = options.envSecret ?? process.env.AUTH_SECRET ?? '';
    this.tokenTtlMs = options.tokenTtlMs ?? TOKEN_TTL_MS;
    this.defaultMaxTenantsPerUser = options.defaultMaxTenantsPerUser ?? DEFAULT_MAX_TENANTS_PER_USER;
    this.defaultUserDailyMsgCap = options.defaultUserDailyMsgCap ?? DEFAULT_USER_DAILY_MSG_CAP;
    this.defaultUserDailyImageCap = options.defaultUserDailyImageCap ?? DEFAULT_USER_DAILY_IMAGE_CAP;
    this.defaultAllowSharedAiKey = options.defaultAllowSharedAiKey ?? DEFAULT_ALLOW_SHARED_AI_KEY;
    this.defaultSignupEnabled = options.signupEnabled ?? (process.env.ALLOW_SIGNUP !== 'false');
    this.onStateMutated =
      options.onStateMutated ??
      (options.sessionsBaseDir || options.sessionsDirName ? null : () => sessionSyncStore.scheduleSync());
    this.cachedFileAuth = null;
    this.failedLogins = new Map();
    this.pendingOtps = new Map();
    this.maxFailedAttempts = options.maxFailedAttempts ?? 6;
    this.lockoutWindowMs = options.lockoutWindowMs ?? 10 * 60 * 1000;
  }

  assertNotLockedOut(accountKey) {
    const entry = this.failedLogins.get(accountKey);
    if (!entry) return;
    if (Date.now() >= entry.lockedUntil) {
      if (entry.lockedUntil > 0) this.failedLogins.delete(accountKey);
      return;
    }
    const err = new ValidationError('Too many failed login attempts. Account temporarily locked for 10 minutes.', 429);
    err.code = 'ACCOUNT_LOCKED';
    throw err;
  }

  recordFailedLogin(accountKey) {
    const now = Date.now();
    if (this.failedLogins.size > 1000) {
      for (const [k, v] of this.failedLogins.entries()) {
        if (v.lockedUntil && now >= v.lockedUntil) this.failedLogins.delete(k);
      }
    }
    const prev = this.failedLogins.get(accountKey) || { count: 0, lockedUntil: 0 };
    const count = prev.count + 1;
    this.failedLogins.set(accountKey, {
      count,
      lockedUntil: count >= this.maxFailedAttempts ? now + this.lockoutWindowMs : 0,
    });
  }

  clearFailedLogins(accountKey) {
    this.failedLogins.delete(accountKey);
  }

  getAuthFilePath() {
    const root = getSessionsRoot(this.sessionsBaseDir, this.sessionsDirName);
    return {
      root,
      filePath: path.resolve(root, 'owner_auth.json'),
    };
  }

  loadStoredAuth() {
    if (this.cachedFileAuth) return this.cachedFileAuth;
    const { filePath } = this.getAuthFilePath();
    if (!fs.existsSync(filePath)) return null;
    try {
      const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      if (parsed && typeof parsed === 'object') {
        this.cachedFileAuth = parsed;
        return parsed;
      }
    } catch {
      // Ignore malformed auth file
    }
    return null;
  }

  ensureStateShape(stored = null) {
    const raw = stored || this.loadStoredAuth() || {};
    return {
      ...raw,
      users: raw.users && typeof raw.users === 'object' ? { ...raw.users } : {},
      tenantOwners: raw.tenantOwners && typeof raw.tenantOwners === 'object' ? { ...raw.tenantOwners } : {},
      tenantLabels: raw.tenantLabels && typeof raw.tenantLabels === 'object' ? { ...raw.tenantLabels } : {},
      tenantSeats: raw.tenantSeats && typeof raw.tenantSeats === 'object' ? { ...raw.tenantSeats } : {},
      billingOrders: raw.billingOrders && typeof raw.billingOrders === 'object' ? { ...raw.billingOrders } : {},
      zapUpiConfig: raw.zapUpiConfig && typeof raw.zapUpiConfig === 'object' ? { ...raw.zapUpiConfig } : {},
    };
  }

  persistStoredAuth(record) {
    const { root, filePath } = this.getAuthFilePath();
    fs.mkdirSync(root, { recursive: true });
    fs.writeFileSync(filePath, JSON.stringify(record, null, 2), 'utf8');
    this.cachedFileAuth = record;
    this.onStateMutated?.();
  }

  getActiveEnvPassword() {
    return String(this.envPassword || '').trim();
  }

  isConfigured() {
    if (this.getActiveEnvPassword()) return true;
    const stored = this.loadStoredAuth();
    return Boolean(stored?.passwordHash);
  }

  isSignupEnabled() {
    const stored = this.loadStoredAuth();
    if (typeof stored?.signupEnabled === 'boolean') {
      return stored.signupEnabled;
    }
    return this.defaultSignupEnabled;
  }

  setSignupEnabled(enabled) {
    const state = this.ensureStateShape();
    state.signupEnabled = Boolean(enabled);
    state.updatedAt = new Date().toISOString();
    this.persistStoredAuth(state);
    return { signupEnabled: state.signupEnabled };
  }

  getSource() {
    if (this.getActiveEnvPassword()) return 'env';
    if (this.loadStoredAuth()?.passwordHash) return 'file';
    return 'none';
  }

  getSigningSecret() {
    if (String(this.envSecret || '').trim()) {
      return String(this.envSecret).trim();
    }
    const stored = this.loadStoredAuth();
    if (stored?.hmacSecret) {
      return stored.hmacSecret;
    }
    // Persist an auto-generated signing secret so env-password logins survive server restarts
    const hmacSecret = crypto.randomBytes(32).toString('hex');
    this.persistStoredAuth({
      ...(stored || {}),
      hmacSecret,
      updatedAt: new Date().toISOString(),
    });
    return hmacSecret;
  }

  setupPassword(password) {
    if (this.isConfigured()) {
      throw new ValidationError('Owner password is already configured. Please log in.', 409);
    }

    const raw = String(password ?? '');
    if (raw.length < 6) {
      throw new ValidationError('Owner password must be at least 6 characters long');
    }

    const state = this.ensureStateShape();
    const record = {
      ...state,
      passwordHash: hashPasswordWithSalt(raw),
      hmacSecret: state.hmacSecret || crypto.randomBytes(32).toString('hex'),
      createdAt: state.createdAt || new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    this.persistStoredAuth(record);
    return this.issueToken({ id: 'owner', username: 'admin', role: 'admin' });
  }

  verifyPassword(password) {
    const raw = String(password ?? '');
    if (!raw) return false;

    const envPwd = this.getActiveEnvPassword();
    if (envPwd) {
      return safeEqualStrings(raw, envPwd);
    }

    const stored = this.loadStoredAuth();
    if (!stored?.passwordHash) return false;
    return verifyScryptHash(raw, stored.passwordHash);
  }

  toPublicUser(record) {
    if (!record || record.id === 'owner') {
      const state = this.ensureStateShape();
      const adminPrefs = state.users?.owner || {};
      return {
        id: 'owner',
        username: 'admin',
        displayName: adminPrefs.displayName || 'Owner Admin',
        role: 'admin',
        suspended: false,
        planId: 'monthly_business',
        planName: 'Administrator (Unlimited)',
        billingCycle: 'admin',
        planExpiresAt: null,
        planStatus: 'active',
        planRequest: null,
        maxTenants: clampInt(adminPrefs.maxTenants, 1, 100, 25),
        dailyMessageCap: clampInt(adminPrefs.dailyMessageCap, 1, 50000, 2000),
        dailyImageCap: clampInt(adminPrefs.dailyImageCap, 0, 5000, 200),
        campaignMaxRecipients: 5000,
        allowSharedAiKey: true,
        planFeatures: { campaigns: true, workflows: true, developerApi: true },
        phoneVerified: Boolean(adminPrefs.phoneVerified && adminPrefs.recoveryPhone),
        recoveryPhoneMasked: adminPrefs.recoveryPhone ? `+${String(adminPrefs.recoveryPhone).slice(0, 2)}••••${String(adminPrefs.recoveryPhone).slice(-4)}` : '',
        backupCodesRemaining: Array.isArray(adminPrefs.backupCodeHashes) ? adminPrefs.backupCodeHashes.length : 0,
        createdAt: state.createdAt || null,
      };
    }

    const rawPlan = SUBSCRIPTION_PLANS[record.planId] || SUBSCRIPTION_PLANS.free;
    const expiresMs = record.planExpiresAt ? Date.parse(record.planExpiresAt) : null;
    const isExpired = Boolean(rawPlan.id !== 'free' && expiresMs && Number.isFinite(expiresMs) && Date.now() > expiresMs);
    const activePlan = isExpired ? SUBSCRIPTION_PLANS.free : rawPlan;

    return {
      id: record.id,
      username: record.username,
      displayName: record.displayName || record.username,
      role: 'user',
      suspended: Boolean(record.suspended),
      planId: activePlan.id,
      planName: activePlan.name,
      billingCycle: activePlan.billingCycle,
      planStartedAt: record.planStartedAt || null,
      planExpiresAt: isExpired ? null : record.planExpiresAt || null,
      planStatus: isExpired ? 'expired' : activePlan.id === 'free' ? 'free' : 'active',
      expiredFromPlanId: isExpired ? rawPlan.id : null,
      planRequest: record.planRequest || null,
      maxTenants: isExpired
        ? SUBSCRIPTION_PLANS.free.maxTenants
        : clampInt(record.maxTenants, 1, 50, this.defaultMaxTenantsPerUser),
      dailyMessageCap: isExpired
        ? SUBSCRIPTION_PLANS.free.dailyMessageCap
        : clampInt(record.dailyMessageCap, 0, 50000, this.defaultUserDailyMsgCap),
      dailyImageCap: isExpired
        ? SUBSCRIPTION_PLANS.free.dailyImageCap
        : clampInt(record.dailyImageCap, 0, 5000, this.defaultUserDailyImageCap),
      campaignMaxRecipients: isExpired
        ? SUBSCRIPTION_PLANS.free.campaignMaxRecipients
        : clampInt(record.campaignMaxRecipients, 1, 5000, activePlan.campaignMaxRecipients),
      allowSharedAiKey: record.allowSharedAiKey !== false,
      planFeatures: activePlan.allowedFeatures || { campaigns: false, workflows: false, developerApi: false },
      trialExpiresAt: record.trialExpiresAt || null,
      trialActive: Boolean(
        activePlan.id === 'free' && record.trialExpiresAt && Date.now() < Date.parse(record.trialExpiresAt)
      ),
      referralCount: Number(record.referralCount || 0),
      referralBonusDays: Number(record.referralBonusDays || 0),
      referredBy: record.referredBy || null,
      phoneVerified: Boolean(record.phoneVerified && record.recoveryPhone),
      recoveryPhoneMasked: record.recoveryPhone ? `+${String(record.recoveryPhone).slice(0, 2)}••••${String(record.recoveryPhone).slice(-4)}` : '',
      backupCodesRemaining: Array.isArray(record.backupCodeHashes) ? record.backupCodeHashes.length : 0,
      createdAt: record.createdAt || null,
    };
  }

  issueToken(user = null) {
    const identity = user || { id: 'owner', username: 'admin', role: 'admin' };
    const state = this.ensureStateShape();
    const tokenVersion =
      identity.id === 'owner'
        ? Number(state.ownerTokenVersion || 0)
        : Number(state.users?.[identity.id]?.tokenVersion || 0);
    const payload = {
      sub: identity.id || 'owner',
      username: identity.username || 'admin',
      role: identity.role === 'admin' ? 'admin' : 'user',
      ver: tokenVersion,
      sid: crypto.randomBytes(8).toString('hex'),
      iat: Date.now(),
      exp: Date.now() + this.tokenTtlMs,
    };
    const encodedPayload = base64UrlEncode(JSON.stringify(payload));
    const sig = crypto
      .createHmac('sha256', this.getSigningSecret())
      .update(encodedPayload)
      .digest('base64url');
    return `${encodedPayload}.${sig}`;
  }

  verifyTokenData(token) {
    if (!token || typeof token !== 'string' || !this.isConfigured()) return null;
    const parts = token.split('.');
    if (parts.length !== 2) return null;
    const [encodedPayload, sig] = parts;
    if (!encodedPayload || !sig) return null;

    const expectedSig = crypto
      .createHmac('sha256', this.getSigningSecret())
      .update(encodedPayload)
      .digest('base64url');

    if (!safeEqualStrings(sig, expectedSig)) return null;

    try {
      const payload = JSON.parse(base64UrlDecode(encodedPayload));
      if (!payload?.sub) return null;
      if (typeof payload.exp !== 'number' || Date.now() > payload.exp) return null;

      const state = this.ensureStateShape();
      if (payload.sid && Array.isArray(state.revokedSids) && state.revokedSids.includes(payload.sid)) {
        return null;
      }
      if (payload.sub === 'owner') {
        const currentVer = Number(state.ownerTokenVersion || 0);
        if (Number(payload.ver || 0) !== currentVer) return null;
        return this.toPublicUser({ id: 'owner' });
      }

      const userRecord = state.users?.[payload.sub];
      if (!userRecord || userRecord.suspended) {
        return null;
      }
      if (Number(payload.ver || 0) !== Number(userRecord.tokenVersion || 0)) {
        return null;
      }
      return this.toPublicUser(userRecord);
    } catch {
      return null;
    }
  }

  verifyToken(token) {
    return Boolean(this.verifyTokenData(token));
  }

  resolveRequestUser(req) {
    if (!this.isConfigured()) return null;
    const token = extractAuthTokenFromHeaders(req?.headers);
    return this.verifyTokenData(token);
  }

  isRequestAuthenticated(req) {
    return Boolean(this.resolveRequestUser(req));
  }

  extractSessionId(token) {
    if (!token || typeof token !== 'string') return null;
    try {
      const [encodedPayload] = token.split('.');
      if (!encodedPayload) return null;
      const payload = JSON.parse(base64UrlDecode(encodedPayload));
      return payload?.sid || null;
    } catch {
      return null;
    }
  }

  extractSessionIdFromRequest(req) {
    return this.extractSessionId(extractAuthTokenFromHeaders(req?.headers));
  }

  recordLoginSession({ user, token, ip = '', location = '', device = '' } = {}) {
    if (!user?.id || !token) return null;
    const sid = this.extractSessionId(token);
    if (!sid) return null;
    const userKey = user.id === 'owner' ? 'owner' : normalizeUsername(user.id);
    const state = this.ensureStateShape();
    if (!state.sessions || typeof state.sessions !== 'object') state.sessions = {};
    const now = Date.now();
    const existing = Array.isArray(state.sessions[userKey])
      ? state.sessions[userKey].filter((s) => s && s.sid !== sid && (!s.expiresAt || s.expiresAt > now))
      : [];
    const entry = {
      sid,
      device: String(device || 'Unknown device').slice(0, 80),
      ip: String(ip || 'unknown').slice(0, 64),
      location: String(location || 'Unknown location').slice(0, 120),
      createdAt: new Date(now).toISOString(),
      lastSeenAt: new Date(now).toISOString(),
      expiresAt: now + this.tokenTtlMs,
    };
    state.sessions[userKey] = [entry, ...existing].slice(0, 25);
    this.persistStoredAuth(state);
    return entry;
  }

  listSessionsForUser(user, currentSid = null) {
    if (!user?.id) return [];
    const userKey = user.id === 'owner' ? 'owner' : normalizeUsername(user.id);
    const state = this.ensureStateShape();
    const now = Date.now();
    const list = Array.isArray(state.sessions?.[userKey])
      ? state.sessions[userKey].filter((s) => s && (!s.expiresAt || s.expiresAt > now))
      : [];
    return list.map((s) => ({
      ...s,
      isCurrent: Boolean(currentSid && s.sid === currentSid),
    }));
  }

  revokeSession(user, sid) {
    if (!user?.id || !sid) return { revoked: false };
    const userKey = user.id === 'owner' ? 'owner' : normalizeUsername(user.id);
    const state = this.ensureStateShape();
    const list = Array.isArray(state.sessions?.[userKey]) ? state.sessions[userKey] : [];
    const next = list.filter((s) => s.sid !== sid);
    const found = next.length !== list.length;
    if (!state.sessions) state.sessions = {};
    state.sessions[userKey] = next;
    if (!Array.isArray(state.revokedSids)) state.revokedSids = [];
    if (!state.revokedSids.includes(sid)) {
      state.revokedSids.push(sid);
      if (state.revokedSids.length > 500) {
        state.revokedSids = state.revokedSids.slice(-500);
      }
    }
    this.persistStoredAuth(state);
    return { revoked: found, sid };
  }

  revokeOtherSessions(user, currentSid) {
    if (!user?.id) return { revokedCount: 0 };
    const userKey = user.id === 'owner' ? 'owner' : normalizeUsername(user.id);
    const state = this.ensureStateShape();
    const list = Array.isArray(state.sessions?.[userKey]) ? state.sessions[userKey] : [];
    const toRevoke = list.filter((s) => s.sid !== currentSid).map((s) => s.sid);
    if (!state.sessions) state.sessions = {};
    state.sessions[userKey] = list.filter((s) => s.sid === currentSid);
    if (!Array.isArray(state.revokedSids)) state.revokedSids = [];
    for (const sid of toRevoke) {
      if (!state.revokedSids.includes(sid)) state.revokedSids.push(sid);
    }
    if (state.revokedSids.length > 500) {
      state.revokedSids = state.revokedSids.slice(-500);
    }
    this.persistStoredAuth(state);
    return { revokedCount: toRevoke.length };
  }

  findUserByVerifiedPhone(digits) {
    const state = this.ensureStateShape();
    const ownerRec = state.users?.owner;
    if (ownerRec?.phoneVerified && ownerRec.recoveryPhone === digits) {
      return { userKey: 'owner', record: ownerRec };
    }
    for (const [k, rec] of Object.entries(state.users || {})) {
      if (k === 'owner' || !rec) continue;
      if (rec.phoneVerified && rec.recoveryPhone === digits) {
        return { userKey: k, record: rec };
      }
    }
    return null;
  }

  createWhatsAppLoginOtp(rawPhone) {
    if (!this.isConfigured()) {
      throw new ValidationError('Gateway setup is not complete yet.', 401);
    }
    const digits = cleanPhoneNumber(rawPhone);
    const existing = this.findUserByVerifiedPhone(digits);
    if (!existing && !this.isSignupEnabled()) {
      throw new ValidationError('No verified account matches this phone and public signup is disabled.', 403);
    }
    if (existing?.record?.suspended) {
      throw new ValidationError('This account has been suspended by the administrator.', 403);
    }
    const otp = String(crypto.randomInt(100000, 1000000));
    const otpHash = crypto.createHash('sha256').update(otp).digest('hex');
    this.pendingOtps.set(`login_phone:${digits}`, {
      otpHash,
      expiresAt: Date.now() + 10 * 60 * 1000,
      attempts: 0,
    });
    return { otp, phone: digits, isNewAccount: !existing };
  }

  verifyWhatsAppLoginOtp({ phone = '', code = '', displayName = '' } = {}) {
    if (!this.isConfigured()) {
      throw new ValidationError('Gateway setup is not complete yet.', 401);
    }
    const digits = cleanPhoneNumber(phone);
    const key = `login_phone:${digits}`;
    const entry = this.pendingOtps.get(key);
    if (!entry || Date.now() > entry.expiresAt) {
      this.pendingOtps.delete(key);
      throw new ValidationError('OTP expired or not requested. Click Send OTP first.', 400);
    }
    entry.attempts += 1;
    if (entry.attempts > 5) {
      this.pendingOtps.delete(key);
      throw new ValidationError('Too many invalid OTP attempts. Request a new OTP.', 429);
    }
    const cleanCode = String(code ?? '').replace(/\s+/g, '');
    const codeHash = crypto.createHash('sha256').update(cleanCode).digest('hex');
    if (!safeEqualStrings(codeHash, entry.otpHash)) {
      throw new ValidationError('Invalid WhatsApp OTP.', 400);
    }
    this.pendingOtps.delete(key);

    const existing = this.findUserByVerifiedPhone(digits);
    if (existing) {
      if (existing.record?.suspended) {
        throw new ValidationError('This account has been suspended by the administrator.', 403);
      }
      const user = this.toPublicUser(existing.userKey === 'owner' ? { id: 'owner' } : existing.record);
      return { user, token: this.issueToken(user), isNewAccount: false };
    }

    const state = this.ensureStateShape();
    let username = `wa_${digits.slice(-8)}`;
    let suffix = 1;
    while (state.users?.[username]) {
      suffix += 1;
      username = `wa_${digits.slice(-6)}_${suffix}`;
    }
    const created = this.createUserRecord({
      username,
      password: crypto.randomBytes(18).toString('hex'),
      displayName: String(displayName || `+${digits}`).trim().slice(0, 48),
    });
    const updatedState = this.ensureStateShape();
    if (updatedState.users?.[username]) {
      updatedState.users[username].recoveryPhone = digits;
      updatedState.users[username].phoneVerified = true;
      this.persistStoredAuth(updatedState);
    }
    const user = this.toPublicUser(updatedState.users[username]);
    return { user, token: this.issueToken(user), defaultTenantId: created.defaultTenantId, isNewAccount: true };
  }

  tenantExistsOnDisk(cleanTenantId) {
    const root = getSessionsRoot(this.sessionsBaseDir, this.sessionsDirName);
    if (!fs.existsSync(root)) return false;
    return (
      fs.existsSync(path.join(root, `session_${cleanTenantId}`)) ||
      fs.existsSync(path.join(root, 'ai_configs', `ai_${cleanTenantId}.json`)) ||
      fs.existsSync(path.join(root, 'ai_histories', `history_${cleanTenantId}.json`))
    );
  }

  allocateDefaultWorkspaceId(state, username) {
    const baseSlug = `u_${username.replace(/[^a-z0-9_-]/g, '')}_1`;
    let candidate = sanitizeTenantId(baseSlug);
    let idx = 1;
    while (state.tenantOwners[candidate] || this.tenantExistsOnDisk(candidate)) {
      idx += 1;
      candidate = sanitizeTenantId(`u_${username.replace(/[^a-z0-9_-]/g, '')}_${idx}`);
    }
    return candidate;
  }

  createUserRecord({ username, password, displayName, quotas = {}, referralCode = '', ref = '' }, { bypassSignupCheck = false } = {}) {
    if (!this.isConfigured()) {
      throw new ValidationError('Admin password must be configured before registering users.', 401);
    }
    if (!bypassSignupCheck && !this.isSignupEnabled()) {
      throw new ValidationError('Public user signup is currently disabled by the admin.', 403);
    }

    const cleanUsername = validateUsername(username);
    const rawPassword = String(password ?? '');
    if (rawPassword.length < 6) {
      throw new ValidationError('Password must be at least 6 characters long', 400);
    }

    const state = this.ensureStateShape();
    if (state.users[cleanUsername]) {
      throw new ValidationError(`Username "${cleanUsername}" is already taken`, 409);
    }

    const cleanDisplayName = String(displayName ?? '').trim().slice(0, 48) || cleanUsername;
    const now = new Date().toISOString();
    const chosenPlan = SUBSCRIPTION_PLANS[quotas.planId] || SUBSCRIPTION_PLANS.free;
    const planExpiresAt =
      chosenPlan.durationDays && chosenPlan.id !== 'free'
        ? new Date(Date.now() + chosenPlan.durationDays * 86400 * 1000).toISOString()
        : null;
    const trialExpiresAt = chosenPlan.id === 'free' ? new Date(Date.now() + 24 * 3600 * 1000).toISOString() : null;

    const cleanRef = normalizeUsername(referralCode || ref || '');
    const validReferrer = cleanRef && cleanRef !== cleanUsername && state.users[cleanRef] ? state.users[cleanRef] : null;
    const baseDailyCap = chosenPlan.id !== 'free' ? chosenPlan.dailyMessageCap : this.defaultUserDailyMsgCap;

    const record = {
      id: cleanUsername,
      username: cleanUsername,
      displayName: cleanDisplayName,
      role: 'user',
      passwordHash: hashPasswordWithSalt(rawPassword),
      suspended: false,
      planId: chosenPlan.id,
      planStartedAt: now,
      planExpiresAt,
      trialExpiresAt,
      planRequest: null,
      referredBy: validReferrer ? validReferrer.username : null,
      referralCount: 0,
      referralBonusDays: validReferrer ? 7 : 0,
      maxTenants: clampInt(quotas.maxTenants, 1, 50, chosenPlan.id !== 'free' ? chosenPlan.maxTenants : this.defaultMaxTenantsPerUser),
      dailyMessageCap: clampInt(quotas.dailyMessageCap, 0, 50000, baseDailyCap + (validReferrer ? 15 : 0)),
      dailyImageCap: clampInt(quotas.dailyImageCap, 0, 5000, chosenPlan.id !== 'free' ? chosenPlan.dailyImageCap : this.defaultUserDailyImageCap),
      campaignMaxRecipients: clampInt(quotas.campaignMaxRecipients, 1, 5000, chosenPlan.campaignMaxRecipients),
      allowSharedAiKey:
        quotas.allowSharedAiKey === undefined ? this.defaultAllowSharedAiKey : Boolean(quotas.allowSharedAiKey),
      createdAt: now,
      updatedAt: now,
    };

    if (validReferrer) {
      const sevenDaysMs = 7 * 86400 * 1000;
      const extendExpiry = (iso) => {
        const base = iso ? Math.max(Date.now(), Date.parse(iso) || Date.now()) : Date.now();
        return new Date(base + sevenDaysMs).toISOString();
      };
      if (record.planId === 'free') {
        record.trialExpiresAt = extendExpiry(record.trialExpiresAt);
      } else {
        record.planExpiresAt = extendExpiry(record.planExpiresAt);
      }
      validReferrer.referralCount = Number(validReferrer.referralCount || 0) + 1;
      validReferrer.referralBonusDays = Number(validReferrer.referralBonusDays || 0) + 7;
      validReferrer.dailyMessageCap = Math.min(50000, Number(validReferrer.dailyMessageCap || 50) + 25);
      if (validReferrer.planId && validReferrer.planId !== 'free') {
        validReferrer.planExpiresAt = extendExpiry(validReferrer.planExpiresAt);
      } else {
        validReferrer.trialExpiresAt = extendExpiry(validReferrer.trialExpiresAt);
      }
      validReferrer.updatedAt = now;
    }

    const defaultTenantId = this.allocateDefaultWorkspaceId(state, cleanUsername);
    state.users[cleanUsername] = record;
    state.tenantOwners[defaultTenantId] = cleanUsername;
    state.tenantLabels[defaultTenantId] = `${cleanDisplayName} · Main`;
    state.updatedAt = now;
    this.persistStoredAuth(state);

    const publicUser = this.toPublicUser(record);
    return {
      user: publicUser,
      defaultTenantId,
      token: this.issueToken(publicUser),
    };
  }

  registerUser(input) {
    return this.createUserRecord(input, { bypassSignupCheck: false });
  }

  adminCreateUser(input) {
    const created = this.createUserRecord(input, { bypassSignupCheck: true });
    return {
      user: created.user,
      defaultTenantId: created.defaultTenantId,
    };
  }

  loginUser({ username = '', password = '' } = {}) {
    if (!this.isConfigured()) {
      const err = new ValidationError('Owner password is not set yet. Complete first-time setup first.', 401);
      err.code = 'SETUP_REQUIRED';
      throw err;
    }

    const cleanUser = normalizeUsername(username);
    const rawPassword = String(password ?? '');

    if (!cleanUser || cleanUser === 'owner' || cleanUser === 'admin') {
      this.assertNotLockedOut('owner');
      if (!this.verifyPassword(rawPassword)) {
        this.recordFailedLogin('owner');
        const err = new ValidationError('Incorrect password.', 401);
        err.code = 'INVALID_PASSWORD';
        throw err;
      }
      this.clearFailedLogins('owner');
      const adminUser = this.toPublicUser({ id: 'owner' });
      return { user: adminUser, token: this.issueToken(adminUser) };
    }

    this.assertNotLockedOut(cleanUser);
    const state = this.ensureStateShape();
    const record = state.users?.[cleanUser];
    if (!record || !verifyScryptHash(rawPassword, record.passwordHash)) {
      this.recordFailedLogin(cleanUser);
      const err = new ValidationError('Invalid username or password.', 401);
      err.code = 'INVALID_CREDENTIALS';
      throw err;
    }

    if (record.suspended) {
      const err = new ValidationError('This account has been suspended by the administrator.', 403);
      err.code = 'USER_SUSPENDED';
      throw err;
    }

    this.clearFailedLogins(cleanUser);
    const publicUser = this.toPublicUser(record);
    return { user: publicUser, token: this.issueToken(publicUser) };
  }

  changePassword(user, { currentPassword = '', newPassword = '' } = {}) {
    if (!user?.id) {
      throw new ValidationError('Authentication required.', 401);
    }
    const nextPass = String(newPassword ?? '');
    if (nextPass.length < 6) {
      throw new ValidationError('New password must be at least 6 characters long.', 400);
    }

    const currPass = String(currentPassword ?? '');
    if (user.id === 'owner') {
      if (this.envPassword) {
        throw new ValidationError(
          'Primary admin password is managed via OWNER_PASSWORD environment variable.',
          400
        );
      }
      if (!this.verifyPassword(currPass)) {
        throw new ValidationError('Current password is incorrect.', 401);
      }
      const state = this.ensureStateShape();
      state.passwordHash = hashPasswordWithSalt(nextPass);
      state.ownerTokenVersion = Number(state.ownerTokenVersion || 0) + 1;
      state.updatedAt = new Date().toISOString();
      this.persistStoredAuth(state);
      const adminUser = this.toPublicUser({ id: 'owner' });
      return { user: adminUser, token: this.issueToken(adminUser) };
    }

    const state = this.ensureStateShape();
    const record = state.users?.[normalizeUsername(user.id)];
    if (!record) {
      throw new ValidationError('User account not found.', 404);
    }
    if (!verifyScryptHash(currPass, record.passwordHash)) {
      throw new ValidationError('Current password is incorrect.', 401);
    }
    record.passwordHash = hashPasswordWithSalt(nextPass);
    record.tokenVersion = Number(record.tokenVersion || 0) + 1;
    record.updatedAt = new Date().toISOString();
    state.users[record.id] = record;
    state.updatedAt = record.updatedAt;
    this.persistStoredAuth(state);
    const publicUser = this.toPublicUser(record);
    return { user: publicUser, token: this.issueToken(publicUser) };
  }

  getVerifiedRecoveryPhone(userId) {
    if (!userId) return null;
    const userKey = userId === 'owner' ? 'owner' : normalizeUsername(userId);
    const state = this.ensureStateShape();
    const rec = state.users?.[userKey];
    if (!rec || !rec.phoneVerified || !rec.recoveryPhone) return null;
    return rec.recoveryPhone;
  }

  createPhoneVerificationOtp(user, rawPhone) {
    if (!user?.id) throw new ValidationError('Authentication required.', 401);
    const digits = cleanPhoneNumber(rawPhone);
    const userKey = user.id === 'owner' ? 'owner' : normalizeUsername(user.id);
    const otp = String(crypto.randomInt(100000, 1000000));
    const otpHash = crypto.createHash('sha256').update(otp).digest('hex');
    this.pendingOtps.set(`verify:${userKey}`, {
      pendingPhone: digits,
      otpHash,
      expiresAt: Date.now() + 10 * 60 * 1000,
      attempts: 0,
    });
    return { otp, phone: digits };
  }

  confirmPhoneVerification(user, rawCode) {
    if (!user?.id) throw new ValidationError('Authentication required.', 401);
    const userKey = user.id === 'owner' ? 'owner' : normalizeUsername(user.id);
    const key = `verify:${userKey}`;
    const entry = this.pendingOtps.get(key);
    if (!entry || Date.now() > entry.expiresAt) {
      this.pendingOtps.delete(key);
      throw new ValidationError('Verification code expired or not requested. Request a new code.', 400);
    }
    entry.attempts += 1;
    if (entry.attempts > 5) {
      this.pendingOtps.delete(key);
      throw new ValidationError('Too many invalid verification attempts. Request a new code.', 429);
    }
    const cleanCode = String(rawCode ?? '').replace(/\s+/g, '');
    const expectedHash = crypto.createHash('sha256').update(cleanCode).digest('hex');
    if (!safeEqualStrings(expectedHash, entry.otpHash)) {
      throw new ValidationError('Invalid verification code.', 400);
    }
    this.pendingOtps.delete(key);

    const state = this.ensureStateShape();
    if (!state.users[userKey]) {
      state.users[userKey] = { id: userKey, username: userKey === 'owner' ? 'admin' : userKey, role: userKey === 'owner' ? 'admin' : 'user' };
    }
    state.users[userKey].recoveryPhone = entry.pendingPhone;
    state.users[userKey].phoneVerified = true;
    state.users[userKey].updatedAt = new Date().toISOString();
    state.updatedAt = state.users[userKey].updatedAt;
    this.persistStoredAuth(state);
    return this.toPublicUser(user.id === 'owner' ? { id: 'owner' } : state.users[userKey]);
  }

  generateBackupCodes(user) {
    if (!user?.id) throw new ValidationError('Authentication required.', 401);
    const userKey = user.id === 'owner' ? 'owner' : normalizeUsername(user.id);
    const codes = Array.from({ length: 6 }, () => {
      const hex = crypto.randomBytes(4).toString('hex').toUpperCase();
      return `${hex.slice(0, 4)}-${hex.slice(4, 8)}`;
    });
    const hashes = codes.map((c) => crypto.createHash('sha256').update(c.replace(/-/g, '')).digest('hex'));
    const state = this.ensureStateShape();
    if (!state.users[userKey]) {
      state.users[userKey] = { id: userKey, username: userKey === 'owner' ? 'admin' : userKey, role: userKey === 'owner' ? 'admin' : 'user' };
    }
    state.users[userKey].backupCodeHashes = hashes;
    state.users[userKey].updatedAt = new Date().toISOString();
    state.updatedAt = state.users[userKey].updatedAt;
    this.persistStoredAuth(state);
    return {
      codes,
      user: this.toPublicUser(user.id === 'owner' ? { id: 'owner' } : state.users[userKey]),
    };
  }

  createPasswordRecoveryOtp(username = '') {
    if (!this.isConfigured()) return { deliverable: false };
    const cleanUser = normalizeUsername(username);
    const userKey = !cleanUser || cleanUser === 'owner' || cleanUser === 'admin' ? 'owner' : cleanUser;
    const state = this.ensureStateShape();
    const record = state.users?.[userKey];
    if (!record || !record.phoneVerified || !record.recoveryPhone) {
      return { deliverable: false };
    }
    if (userKey === 'owner' && this.envPassword) {
      return { deliverable: false };
    }
    const otp = String(crypto.randomInt(100000, 1000000));
    const otpHash = crypto.createHash('sha256').update(otp).digest('hex');
    this.pendingOtps.set(`reset:${userKey}`, {
      otpHash,
      expiresAt: Date.now() + 10 * 60 * 1000,
      attempts: 0,
    });
    return { deliverable: true, phone: record.recoveryPhone, otp, userKey };
  }

  resetPasswordWithRecovery({ username = '', code = '', newPassword = '' } = {}) {
    if (!this.isConfigured()) {
      throw new ValidationError('Gateway setup is not complete.', 400);
    }
    const nextPass = String(newPassword ?? '');
    if (nextPass.length < 6) {
      throw new ValidationError('New password must be at least 6 characters long.', 400);
    }
    const cleanUser = normalizeUsername(username);
    const userKey = !cleanUser || cleanUser === 'owner' || cleanUser === 'admin' ? 'owner' : cleanUser;
    if (userKey === 'owner' && this.envPassword) {
      throw new ValidationError('Primary admin password is managed via OWNER_PASSWORD environment variable.', 400);
    }

    const state = this.ensureStateShape();
    const record = state.users?.[userKey];
    if (!record && userKey !== 'owner') {
      throw new ValidationError('Invalid username or recovery code.', 400);
    }

    const cleanCode = String(code ?? '').trim().toUpperCase().replace(/[-\s]/g, '');
    if (!cleanCode) {
      throw new ValidationError('Recovery OTP or backup code is required.', 400);
    }
    const codeHash = crypto.createHash('sha256').update(cleanCode).digest('hex');

    let verified = false;
    const otpKey = `reset:${userKey}`;
    const otpEntry = this.pendingOtps.get(otpKey);
    if (otpEntry && Date.now() <= otpEntry.expiresAt) {
      otpEntry.attempts += 1;
      if (otpEntry.attempts > 5) {
        this.pendingOtps.delete(otpKey);
        throw new ValidationError('Too many invalid recovery attempts. Request a new code.', 429);
      }
      if (safeEqualStrings(codeHash, otpEntry.otpHash)) {
        this.pendingOtps.delete(otpKey);
        verified = true;
      }
    }

    if (!verified && Array.isArray(record?.backupCodeHashes)) {
      const idx = record.backupCodeHashes.findIndex((h) => safeEqualStrings(codeHash, h));
      if (idx >= 0) {
        record.backupCodeHashes.splice(idx, 1);
        verified = true;
      }
    }

    if (!verified) {
      throw new ValidationError('Invalid or expired recovery code.', 400);
    }

    this.clearFailedLogins(userKey);
    const now = new Date().toISOString();
    if (userKey === 'owner') {
      state.passwordHash = hashPasswordWithSalt(nextPass);
      state.ownerTokenVersion = Number(state.ownerTokenVersion || 0) + 1;
      state.updatedAt = now;
      this.persistStoredAuth(state);
      const adminUser = this.toPublicUser({ id: 'owner' });
      return { user: adminUser, token: this.issueToken(adminUser) };
    }

    record.passwordHash = hashPasswordWithSalt(nextPass);
    record.tokenVersion = Number(record.tokenVersion || 0) + 1;
    record.updatedAt = now;
    state.users[userKey] = record;
    state.updatedAt = now;
    this.persistStoredAuth(state);
    const publicUser = this.toPublicUser(record);
    return { user: publicUser, token: this.issueToken(publicUser) };
  }

  getTenantOwnerId(tenantId) {
    const cleanId = sanitizeTenantId(tenantId);
    const state = this.ensureStateShape();
    return state.tenantOwners?.[cleanId] || 'owner';
  }

  getTenantLabel(tenantId) {
    const cleanId = sanitizeTenantId(tenantId);
    const state = this.ensureStateShape();
    return state.tenantLabels?.[cleanId] || '';
  }

  canAccessTenant(user, tenantId) {
    if (!user) return false;
    const cleanId = sanitizeTenantId(tenantId);
    if (user.role === 'admin') return true;
    const state = this.ensureStateShape();
    if (state.tenantOwners?.[cleanId] === user.id) return true;
    const seats = state.tenantSeats?.[cleanId];
    return Array.isArray(seats) && seats.some((s) => s.username === user.id);
  }

  listOwnedTenantIds(user) {
    if (!user) return [];
    const state = this.ensureStateShape();
    const result = new Set();
    for (const [tid, ownerId] of Object.entries(state.tenantOwners || {})) {
      if (ownerId === user.id) {
        result.add(tid);
      }
    }
    for (const [tid, seats] of Object.entries(state.tenantSeats || {})) {
      if (Array.isArray(seats) && seats.some((s) => s.username === user.id)) {
        result.add(tid);
      }
    }
    return Array.from(result).sort();
  }

  getQuotaForTenant(tenantId) {
    const ownerId = this.getTenantOwnerId(tenantId);
    if (ownerId === 'owner') {
      return this.toPublicUser({ id: 'owner' });
    }
    const state = this.ensureStateShape();
    const record = state.users?.[ownerId];
    if (!record) {
      return {
        id: ownerId,
        suspended: true,
        dailyMessageCap: 0,
        dailyImageCap: 0,
        allowSharedAiKey: false,
      };
    }
    return this.toPublicUser(record);
  }

  createWorkspaceForUser(user, { tenantId = '', label = '' } = {}) {
    if (!user) {
      throw new ValidationError('Authentication required.', 401);
    }

    const state = this.ensureStateShape();
    const ownedIds = this.listOwnedTenantIds(user);
    if (user.role !== 'admin' && ownedIds.length >= user.maxTenants) {
      throw new ValidationError(
        `Workspace limit reached (${ownedIds.length}/${user.maxTenants}). Delete an unused workspace or ask admin to increase your limit.`,
        403
      );
    }

    const cleanLabel = String(label ?? '').trim().slice(0, 48);
    let cleanId = '';
    if (String(tenantId ?? '').trim()) {
      const requested = sanitizeTenantId(String(tenantId).trim().toLowerCase());
      // Scope custom user tenant names neatly so separate users can use friendly names like "sales" without global collisions
      cleanId =
        user.role === 'admin'
          ? requested
          : requested.startsWith(`u_${user.id}_`)
          ? requested
          : sanitizeTenantId(`u_${user.id}_${requested}`);
    } else {
      const suffix = crypto.randomBytes(2).toString('hex');
      cleanId = sanitizeTenantId(user.role === 'admin' ? `ws_${suffix}` : `u_${user.id}_${suffix}`);
    }

    if (state.tenantOwners[cleanId] || (this.tenantExistsOnDisk(cleanId) && user.role !== 'admin')) {
      throw new ValidationError(`Workspace "${cleanId}" already exists. Choose another name.`, 409);
    }

    state.tenantOwners[cleanId] = user.id;
    state.tenantLabels[cleanId] = cleanLabel || cleanId;
    state.updatedAt = new Date().toISOString();
    this.persistStoredAuth(state);

    return {
      tenantId: cleanId,
      ownerId: user.id,
      label: state.tenantLabels[cleanId],
    };
  }

  renameWorkspaceForUser(user, tenantId, label) {
    if (!this.canAccessTenant(user, tenantId)) {
      throw new ValidationError('You do not have permission to rename this workspace.', 403);
    }
    const cleanId = sanitizeTenantId(tenantId);
    const cleanLabel = String(label ?? '').trim().slice(0, 48);
    if (!cleanLabel) {
      throw new ValidationError('Workspace label cannot be empty.', 400);
    }

    const state = this.ensureStateShape();
    if (!state.tenantOwners[cleanId] && user.role === 'admin') {
      state.tenantOwners[cleanId] = 'owner';
    }
    state.tenantLabels[cleanId] = cleanLabel;
    state.updatedAt = new Date().toISOString();
    this.persistStoredAuth(state);
    return { tenantId: cleanId, label: cleanLabel };
  }

  deleteWorkspaceOwnership(tenantId) {
    const cleanId = sanitizeTenantId(tenantId);
    const state = this.ensureStateShape();
    delete state.tenantOwners[cleanId];
    delete state.tenantLabels[cleanId];
    delete state.tenantSeats[cleanId];
    state.updatedAt = new Date().toISOString();
    this.persistStoredAuth(state);
    return { deleted: true, tenantId: cleanId };
  }

  listTenantSeats(user, tenantId) {
    const cleanId = sanitizeTenantId(tenantId);
    if (!this.canAccessTenant(user, cleanId)) {
      throw new ValidationError('Access denied for this workspace.', 403);
    }
    const state = this.ensureStateShape();
    return Array.isArray(state.tenantSeats?.[cleanId]) ? state.tenantSeats[cleanId] : [];
  }

  addTenantSeat(user, tenantId, { username = '', role = 'agent' } = {}) {
    const cleanId = sanitizeTenantId(tenantId);
    const state = this.ensureStateShape();
    const ownerId = state.tenantOwners?.[cleanId] || 'owner';
    if (user.role !== 'admin' && ownerId !== user.id) {
      throw new ValidationError('Only the workspace owner or admin can manage team seats.', 403);
    }

    const targetUsername = normalizeUsername(username);
    if (!targetUsername || !state.users?.[targetUsername]) {
      throw new ValidationError('User account not found. Ask your teammate to create an account first.', 404);
    }
    if (targetUsername === ownerId) {
      throw new ValidationError('Workspace owner already has full access.', 400);
    }

    const seats = Array.isArray(state.tenantSeats?.[cleanId]) ? [...state.tenantSeats[cleanId]] : [];
    const seatRole = role === 'manager' ? 'manager' : 'agent';
    const maxSeats = user.role === 'admin' ? 25 : Math.max(1, Number(user.maxTenants ?? 3) * 2);

    const existingIdx = seats.findIndex((s) => s.username === targetUsername);
    if (existingIdx >= 0) {
      seats[existingIdx] = { ...seats[existingIdx], role: seatRole };
    } else {
      if (seats.length >= maxSeats) {
        throw new ValidationError(`Team seat limit reached (${maxSeats}) for your current plan.`, 403);
      }
      seats.push({
        username: targetUsername,
        displayName: state.users[targetUsername].displayName || targetUsername,
        role: seatRole,
        addedAt: new Date().toISOString(),
      });
    }

    state.tenantSeats[cleanId] = seats;
    state.updatedAt = new Date().toISOString();
    this.persistStoredAuth(state);
    return seats;
  }

  removeTenantSeat(user, tenantId, targetUsername) {
    const cleanId = sanitizeTenantId(tenantId);
    const state = this.ensureStateShape();
    const ownerId = state.tenantOwners?.[cleanId] || 'owner';
    if (user.role !== 'admin' && ownerId !== user.id) {
      throw new ValidationError('Only the workspace owner or admin can remove team seats.', 403);
    }
    const cleanUser = normalizeUsername(targetUsername);
    const seats = Array.isArray(state.tenantSeats?.[cleanId]) ? state.tenantSeats[cleanId] : [];
    const next = seats.filter((s) => s.username !== cleanUser);
    state.tenantSeats[cleanId] = next;
    state.updatedAt = new Date().toISOString();
    this.persistStoredAuth(state);
    return next;
  }

  listUsers() {
    const state = this.ensureStateShape();
    const list = [this.toPublicUser({ id: 'owner' })];
    for (const [id, record] of Object.entries(state.users || {})) {
      if (id === 'owner') continue;
      list.push(this.toPublicUser(record));
    }

    return list.map((u) => {
      const workspaces = [];
      for (const [tid, ownerId] of Object.entries(state.tenantOwners || {})) {
        if (ownerId === u.id) {
          workspaces.push({ tenantId: tid, label: state.tenantLabels?.[tid] || tid });
        }
      }
      return {
        ...u,
        workspaceCount: workspaces.length,
        workspaces,
      };
    });
  }

  adminUpdateUser(userId, updates = {}) {
    const cleanUserId = normalizeUsername(userId);
    if (!cleanUserId) {
      throw new ValidationError('Invalid userId', 400);
    }
    if (cleanUserId === 'owner') {
      throw new ValidationError('Primary admin account cannot be suspended or modified here.', 400);
    }

    const state = this.ensureStateShape();
    const record = state.users?.[cleanUserId];
    if (!record) {
      throw new ValidationError('User not found', 404);
    }

    if (typeof updates.displayName === 'string' && updates.displayName.trim()) {
      record.displayName = updates.displayName.trim().slice(0, 48);
    }
    if (typeof updates.suspended === 'boolean') {
      record.suspended = updates.suspended;
    }
    if (updates.maxTenants !== undefined) {
      record.maxTenants = clampInt(updates.maxTenants, 1, 50, record.maxTenants);
    }
    if (updates.dailyMessageCap !== undefined) {
      record.dailyMessageCap = clampInt(updates.dailyMessageCap, 0, 50000, record.dailyMessageCap);
    }
    if (updates.dailyImageCap !== undefined) {
      record.dailyImageCap = clampInt(updates.dailyImageCap, 0, 5000, record.dailyImageCap);
    }
    if (updates.campaignMaxRecipients !== undefined) {
      record.campaignMaxRecipients = clampInt(updates.campaignMaxRecipients, 1, 5000, record.campaignMaxRecipients || 25);
    }
    if (typeof updates.planId === 'string' && SUBSCRIPTION_PLANS[updates.planId]) {
      const plan = SUBSCRIPTION_PLANS[updates.planId];
      record.planId = plan.id;
      record.planStartedAt = new Date().toISOString();
      record.planExpiresAt = plan.durationDays
        ? new Date(Date.now() + plan.durationDays * 86400 * 1000).toISOString()
        : null;
      record.maxTenants = plan.maxTenants;
      record.dailyMessageCap = plan.dailyMessageCap;
      record.dailyImageCap = plan.dailyImageCap;
      record.campaignMaxRecipients = plan.campaignMaxRecipients;
      record.allowSharedAiKey = plan.allowSharedAiKey;
      record.planRequest = null;
    }
    if (typeof updates.allowSharedAiKey === 'boolean') {
      record.allowSharedAiKey = updates.allowSharedAiKey;
    }
    if (typeof updates.password === 'string' && updates.password.length > 0) {
      if (updates.password.length < 6) {
        throw new ValidationError('New password must be at least 6 characters long', 400);
      }
      record.passwordHash = hashPasswordWithSalt(updates.password);
    }

    record.updatedAt = new Date().toISOString();
    state.users[cleanUserId] = record;
    state.updatedAt = record.updatedAt;
    this.persistStoredAuth(state);
    return this.toPublicUser(record);
  }

  adminDeleteUser(userId) {
    const cleanUserId = normalizeUsername(userId);
    if (!cleanUserId || cleanUserId === 'owner') {
      throw new ValidationError('Primary admin account cannot be deleted.', 400);
    }
    const state = this.ensureStateShape();
    if (!state.users?.[cleanUserId]) {
      throw new ValidationError('User not found', 404);
    }

    const ownedTenantIds = Object.entries(state.tenantOwners || {})
      .filter(([, oid]) => oid === cleanUserId)
      .map(([tid]) => tid);

    delete state.users[cleanUserId];
    for (const tid of ownedTenantIds) {
      delete state.tenantOwners[tid];
      delete state.tenantLabels[tid];
    }
    state.updatedAt = new Date().toISOString();
    this.persistStoredAuth(state);

    return {
      deleted: true,
      userId: cleanUserId,
      removedTenantIds: ownedTenantIds,
    };
  }

  listPlans() {
    return Object.values(SUBSCRIPTION_PLANS).filter((p) => p.public !== false);
  }

  checkExpiringPlans(windowMs = 24 * 3600 * 1000) {
    const state = this.ensureStateShape();
    const nowMs = Date.now();
    const expiring = [];
    let mutated = false;

    for (const record of Object.values(state.users || {})) {
      if (!record || record.id === 'owner' || record.suspended) continue;
      if (!record.planId || record.planId === 'free' || !record.planExpiresAt) continue;
      const expMs = Date.parse(record.planExpiresAt);
      if (!Number.isFinite(expMs)) continue;
      const remaining = expMs - nowMs;
      if (remaining > 0 && remaining <= windowMs && record.expiryNotifiedFor !== record.planExpiresAt) {
        record.expiryNotifiedFor = record.planExpiresAt;
        mutated = true;
        const plan = SUBSCRIPTION_PLANS[record.planId] || { name: record.planId };
        const ownedTenantIds = Object.entries(state.tenantOwners || {})
          .filter(([, oid]) => oid === record.id)
          .map(([tid]) => tid);
        expiring.push({
          userId: record.id,
          username: record.username,
          planId: record.planId,
          planName: plan.name,
          planExpiresAt: record.planExpiresAt,
          hoursRemaining: Math.max(1, Math.ceil(remaining / 3600000)),
          ownedTenantIds,
        });
      }
    }

    if (mutated) {
      this.persistStoredAuth(state);
    }
    return expiring;
  }

  checkExpiringTrials(windowMs = 2 * 3600 * 1000) {
    const state = this.ensureStateShape();
    const nowMs = Date.now();
    const expiring = [];
    let mutated = false;

    for (const record of Object.values(state.users || {})) {
      if (!record || record.id === 'owner' || record.suspended) continue;
      if ((record.planId && record.planId !== 'free') || !record.trialExpiresAt) continue;
      const expMs = Date.parse(record.trialExpiresAt);
      if (!Number.isFinite(expMs)) continue;
      const remaining = expMs - nowMs;
      if (remaining > 0 && remaining <= windowMs && record.trialExpiryNotifiedFor !== record.trialExpiresAt) {
        record.trialExpiryNotifiedFor = record.trialExpiresAt;
        mutated = true;
        const ownedTenantIds = Object.entries(state.tenantOwners || {})
          .filter(([, oid]) => oid === record.id)
          .map(([tid]) => tid);
        expiring.push({
          userId: record.id,
          username: record.username,
          planId: 'free',
          planName: '24-Hour Free Trial',
          planExpiresAt: record.trialExpiresAt,
          hoursRemaining: Math.max(1, Math.ceil(remaining / 3600000)),
          ownedTenantIds,
          isTrial: true,
        });
      }
    }

    if (mutated) {
      this.persistStoredAuth(state);
    }
    return expiring;
  }

  listCoupons() {
    const state = this.ensureStateShape();
    return Object.values(state.coupons || {}).sort((a, b) =>
      String(b.createdAt || '').localeCompare(String(a.createdAt || ''))
    );
  }

  upsertCoupon({ code = '', discountPercent = 10, maxUses = 100, active = true } = {}) {
    const cleanCode = String(code || '')
      .trim()
      .toUpperCase()
      .replace(/[^A-Z0-9_-]/g, '')
      .slice(0, 20);
    if (cleanCode.length < 3) {
      throw new ValidationError('Coupon code must be at least 3 alphanumeric characters.', 400);
    }
    const pct = clampInt(discountPercent, 1, 90, 10);
    const limit = clampInt(maxUses, 1, 100000, 100);
    const state = this.ensureStateShape();
    state.coupons = state.coupons || {};
    const existing = state.coupons[cleanCode];
    const now = new Date().toISOString();
    const record = {
      code: cleanCode,
      discountPercent: pct,
      maxUses: limit,
      usedCount: Number(existing?.usedCount || 0),
      active: active !== false,
      createdAt: existing?.createdAt || now,
      updatedAt: now,
    };
    state.coupons[cleanCode] = record;
    state.updatedAt = now;
    this.persistStoredAuth(state);
    return record;
  }

  deleteCoupon(code = '') {
    const cleanCode = String(code || '').trim().toUpperCase();
    const state = this.ensureStateShape();
    if (!state.coupons?.[cleanCode]) {
      throw new ValidationError('Coupon code not found.', 404);
    }
    delete state.coupons[cleanCode];
    state.updatedAt = new Date().toISOString();
    this.persistStoredAuth(state);
    return { deleted: true, code: cleanCode };
  }

  applyCoupon(code = '', baseAmountInr = 0) {
    const cleanCode = String(code || '').trim().toUpperCase();
    if (!cleanCode) {
      throw new ValidationError('Enter a coupon code.', 400);
    }
    const state = this.ensureStateShape();
    const coupon = state.coupons?.[cleanCode];
    if (!coupon || coupon.active === false) {
      throw new ValidationError('Invalid or inactive coupon code.', 400);
    }
    if (Number(coupon.usedCount || 0) >= Number(coupon.maxUses || 100)) {
      throw new ValidationError('This coupon has reached its maximum usage limit.', 400);
    }
    const base = Math.max(1, Number(baseAmountInr || 0));
    const discountAmountInr = Math.floor((base * coupon.discountPercent) / 100);
    const finalAmountInr = Math.max(1, base - discountAmountInr);
    return {
      valid: true,
      code: coupon.code,
      discountPercent: coupon.discountPercent,
      discountAmountInr,
      finalAmountInr,
    };
  }

  requestPlanUpgrade(user, { planId, note = '' } = {}) {
    if (!user || user.role === 'admin') {
      throw new ValidationError('Standard user account required.', 400);
    }
    const plan = SUBSCRIPTION_PLANS[planId];
    if (!plan || plan.id === 'free') {
      throw new ValidationError('Please select a valid Weekly or Monthly plan.', 400);
    }
    const state = this.ensureStateShape();
    const record = state.users?.[user.id];
    if (!record) {
      throw new ValidationError('User account not found.', 404);
    }

    const request = {
      planId: plan.id,
      planName: plan.name,
      billingCycle: plan.billingCycle,
      priceInr: plan.priceInr,
      note: String(note ?? '').trim().slice(0, 160),
      requestedAt: new Date().toISOString(),
    };
    record.planRequest = request;
    record.updatedAt = request.requestedAt;
    state.users[user.id] = record;
    this.persistStoredAuth(state);

    return {
      user: this.toPublicUser(record),
      planRequest: request,
    };
  }

  getZapUpiConfig() {
    const state = this.ensureStateShape();
    const cfg = state.zapUpiConfig || {};
    const zapKey = String(cfg.zapKey || process.env.ZAPUPI_KEY || '').trim();
    const allowedIp = String(cfg.allowedIp || process.env.ZAPUPI_WEBHOOK_IP || ZAPUPI_DEFAULT_GATEWAY_IP).trim();
    const enforceWebhookIp =
      cfg.enforceWebhookIp !== undefined
        ? Boolean(cfg.enforceWebhookIp)
        : process.env.ZAPUPI_ENFORCE_IP !== 'false';
    return {
      zapKey,
      configured: Boolean(zapKey),
      zapKeyMasked: zapKey ? `${zapKey.slice(0, 6)}••••${zapKey.slice(-4)}` : '',
      allowedIp,
      enforceWebhookIp,
    };
  }

  updateZapUpiConfig(updates = {}) {
    const state = this.ensureStateShape();
    const current = state.zapUpiConfig || {};
    const next = { ...current };
    if (updates.clearZapKey === true) {
      next.zapKey = '';
    } else if (typeof updates.zapKey === 'string' && updates.zapKey.trim()) {
      next.zapKey = updates.zapKey.trim();
    }
    if (typeof updates.allowedIp === 'string' && updates.allowedIp.trim()) {
      next.allowedIp = updates.allowedIp.trim();
    }
    if (typeof updates.enforceWebhookIp === 'boolean') {
      next.enforceWebhookIp = updates.enforceWebhookIp;
    }
    state.zapUpiConfig = next;
    state.updatedAt = new Date().toISOString();
    this.persistStoredAuth(state);
    return this.getZapUpiConfig();
  }

  saveBillingOrder(order) {
    const state = this.ensureStateShape();
    state.billingOrders[order.orderId] = order;
    // Keep last 200 orders cleanly
    const keys = Object.keys(state.billingOrders);
    if (keys.length > 200) {
      for (const oldKey of keys.slice(0, keys.length - 200)) {
        delete state.billingOrders[oldKey];
      }
    }
    state.updatedAt = new Date().toISOString();
    this.persistStoredAuth(state);
    return order;
  }

  getBillingOrder(orderId) {
    const state = this.ensureStateShape();
    return state.billingOrders?.[String(orderId || '').trim()] || null;
  }

  listBillingOrders(limit = 30) {
    const state = this.ensureStateShape();
    return Object.values(state.billingOrders || {})
      .sort((a, b) => Date.parse(b.createdAt || 0) - Date.parse(a.createdAt || 0))
      .slice(0, limit);
  }

  markBillingOrderPaid(orderId, { txnId = '', utr = '', paidAmount = null, environment = 'live' } = {}) {
    const state = this.ensureStateShape();
    const order = state.billingOrders?.[orderId];
    if (!order) return null;
    if (order.status === 'paid') {
      const userRecord = state.users?.[order.userId];
      return {
        alreadyPaid: true,
        order,
        user: userRecord ? this.toPublicUser(userRecord) : null,
      };
    }

    order.status = 'paid';
    order.txnId = txnId || order.txnId || '';
    order.utr = utr || '';
    order.paidAmount = paidAmount ?? order.expectedAmountInr;
    order.environment = environment || order.environment;
    order.paidAt = new Date().toISOString();
    state.billingOrders[orderId] = order;
    if (order.couponCode && state.coupons?.[order.couponCode]) {
      state.coupons[order.couponCode].usedCount = Number(state.coupons[order.couponCode].usedCount || 0) + 1;
    }
    state.updatedAt = order.paidAt;
    this.persistStoredAuth(state);

    const updatedUser = this.adminUpdateUser(order.userId, { planId: order.planId });
    return {
      alreadyPaid: false,
      order,
      user: updatedUser,
    };
  }

  listBillingOrdersForUser(user, limit = 20) {
    if (!user?.id) return [];
    const state = this.ensureStateShape();
    return Object.values(state.billingOrders || {})
      .filter((o) => o && (user.role === 'admin' || o.userId === user.id))
      .sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')))
      .slice(0, limit);
  }

  getAdminAnalyticsSummary() {
    const state = this.ensureStateShape();
    const todayPrefix = new Date().toISOString().slice(0, 10);
    const orders = Object.values(state.billingOrders || {}).filter(Boolean);
    const paidOrders = orders.filter((o) => o.status === 'paid');
    const totalRevenueInr = paidOrders.reduce((acc, o) => acc + Number(o.paidAmount ?? o.expectedAmountInr ?? 0), 0);
    const todayRevenueInr = paidOrders
      .filter((o) => String(o.paidAt || o.createdAt || '').startsWith(todayPrefix))
      .reduce((acc, o) => acc + Number(o.paidAmount ?? o.expectedAmountInr ?? 0), 0);
    const users = Object.values(state.users || {}).filter((u) => u && u.id !== 'owner');
    const paidUsersCount = users.filter((u) => u.planId && u.planId !== 'free').length;
    const todaySignupsCount = users.filter((u) => String(u.createdAt || '').startsWith(todayPrefix)).length;
    const referralsCount = users.filter((u) => Boolean(u.referredBy)).length;
    const byPlanMap = new Map();
    for (const o of paidOrders) {
      const name = o.planName || o.planId || 'Plan';
      const prev = byPlanMap.get(name) || { planName: name, revenueInr: 0, count: 0 };
      prev.revenueInr += Number(o.paidAmount ?? o.expectedAmountInr ?? 0);
      prev.count += 1;
      byPlanMap.set(name, prev);
    }
    return {
      totalRevenueInr: +totalRevenueInr.toFixed(2),
      todayRevenueInr: +todayRevenueInr.toFixed(2),
      paidOrdersCount: paidOrders.length,
      pendingOrdersCount: orders.filter((o) => o.status !== 'paid').length,
      totalUsersCount: users.length,
      paidUsersCount,
      todaySignupsCount,
      referralsCount,
      revenueByPlan: Array.from(byPlanMap.values()),
    };
  }

  getAnalyticsConfig() {
    const state = this.ensureStateShape();
    const metaPixelId = String(state.settings?.metaPixelId ?? process.env.META_PIXEL_ID ?? '')
      .trim()
      .replace(/[^0-9a-zA-Z_-]/g, '')
      .slice(0, 32);
    const gaMeasurementId = String(state.settings?.gaMeasurementId ?? process.env.GA_MEASUREMENT_ID ?? '')
      .trim()
      .replace(/[^0-9a-zA-Z_-]/g, '')
      .slice(0, 32);
    return { metaPixelId, gaMeasurementId };
  }

  updateAnalyticsConfig({ metaPixelId, gaMeasurementId } = {}) {
    const state = this.ensureStateShape();
    state.settings = state.settings || {};
    if (metaPixelId !== undefined) {
      state.settings.metaPixelId = String(metaPixelId || '')
        .trim()
        .replace(/[^0-9a-zA-Z_-]/g, '')
        .slice(0, 32);
    }
    if (gaMeasurementId !== undefined) {
      state.settings.gaMeasurementId = String(gaMeasurementId || '')
        .trim()
        .replace(/[^0-9a-zA-Z_-]/g, '')
        .slice(0, 32);
    }
    state.updatedAt = new Date().toISOString();
    this.persistStoredAuth(state);
    return this.getAnalyticsConfig();
  }

  getPublicStatus(req) {
    const user = this.resolveRequestUser(req);
    const zap = this.getZapUpiConfig();
    return {
      configured: this.isConfigured(),
      authenticated: Boolean(user),
      source: this.getSource(),
      signupEnabled: this.isSignupEnabled(),
      zapUpiEnabled: zap.configured,
      analytics: this.getAnalyticsConfig(),
      user: user || null,
    };
  }
}

export const ownerAuthService = new OwnerAuthService();
