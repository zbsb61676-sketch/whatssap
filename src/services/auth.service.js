import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { sessionSyncStore } from './session.sync.js';
import { getSessionsRoot, ValidationError } from './whatsapp.helpers.js';

const TOKEN_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days
export const AUTH_COOKIE_NAME = 'wa_owner_session';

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
    this.onStateMutated =
      options.onStateMutated ??
      (options.sessionsBaseDir || options.sessionsDirName ? null : () => sessionSyncStore.scheduleSync());
    this.cachedFileAuth = null;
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

    const stored = this.loadStoredAuth();
    const record = {
      passwordHash: hashPasswordWithSalt(raw),
      hmacSecret: stored?.hmacSecret || crypto.randomBytes(32).toString('hex'),
      createdAt: new Date().toISOString(),
    };
    this.persistStoredAuth(record);
    return this.issueToken();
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

  issueToken() {
    const payload = {
      sub: 'owner',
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

  verifyToken(token) {
    if (!token || typeof token !== 'string' || !this.isConfigured()) return false;
    const parts = token.split('.');
    if (parts.length !== 2) return false;
    const [encodedPayload, sig] = parts;
    if (!encodedPayload || !sig) return false;

    const expectedSig = crypto
      .createHmac('sha256', this.getSigningSecret())
      .update(encodedPayload)
      .digest('base64url');

    if (!safeEqualStrings(sig, expectedSig)) return false;

    try {
      const payload = JSON.parse(base64UrlDecode(encodedPayload));
      if (payload?.sub !== 'owner') return false;
      if (typeof payload.exp !== 'number' || Date.now() > payload.exp) return false;
      return true;
    } catch {
      return false;
    }
  }

  isRequestAuthenticated(req) {
    if (!this.isConfigured()) return false;
    const token = extractAuthTokenFromHeaders(req?.headers);
    return this.verifyToken(token);
  }

  getPublicStatus(req) {
    return {
      configured: this.isConfigured(),
      authenticated: this.isRequestAuthenticated(req),
      source: this.getSource(),
    };
  }
}

export const ownerAuthService = new OwnerAuthService();
