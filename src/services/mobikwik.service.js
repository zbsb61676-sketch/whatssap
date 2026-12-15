import crypto from 'node:crypto';
import fs from 'node:fs';
import https from 'node:https';
import path from 'node:path';
import { HttpsProxyAgent } from 'https-proxy-agent';
import { SocksProxyAgent } from 'socks-proxy-agent';
import { getSessionsRoot, sanitizeTenantId, ValidationError } from './whatsapp.helpers.js';

function createHttpFetchWithProxy(proxyUrl) {
  const cleanProxy = String(proxyUrl || '').trim();
  if (!cleanProxy) return (url, init) => fetch(url, init);
  const agent = /^socks/i.test(cleanProxy) ? new SocksProxyAgent(cleanProxy) : new HttpsProxyAgent(cleanProxy);
  return (url, init = {}) =>
    new Promise((resolve, reject) => {
      const parsed = new URL(url);
      const req = https.request(
        {
          protocol: parsed.protocol,
          hostname: parsed.hostname,
          port: parsed.port || 443,
          path: parsed.pathname + parsed.search,
          method: init.method || 'GET',
          headers: init.headers || {},
          agent,
          timeout: 15000,
        },
        (res) => {
          const chunks = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => {
            const bodyText = Buffer.concat(chunks).toString('utf8');
            const headersMap = new Map(
              Object.entries(res.headers).map(([k, v]) => [k.toLowerCase(), Array.isArray(v) ? v.join(', ') : String(v || '')])
            );
            resolve({
              ok: res.statusCode >= 200 && res.statusCode < 300,
              status: res.statusCode || 0,
              headers: {
                get: (k) => headersMap.get(String(k).toLowerCase()) || null,
                getSetCookie: () => (Array.isArray(res.headers['set-cookie']) ? res.headers['set-cookie'] : res.headers['set-cookie'] ? [res.headers['set-cookie']] : []),
              },
              text: async () => bodyText,
            });
          });
        }
      );
      req.on('error', reject);
      req.on('timeout', () => {
        req.destroy(new Error('MobiKwik request timed out'));
      });
      if (init.body) req.write(init.body);
      req.end();
    });
}

const DEFAULT_MOBIKWIK_API_BASE = process.env.MOBIKWIK_API_BASE || 'https://webapi.mobikwik.com';
const MOBIKWIK_LOGIN_PUBKEY_B64 =
  'MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEA8ZQ1xafwImhvjVeJZmPVCXjG8k5A63j9t3NzEn0TIfzI0ZJCYJ87TQWXTG7c7ODu/lloyQ/gUMJw8hdCmG6J+mbuVRCBghg90Wecbp54lfOswH4xALJ1CBJN+1eAvvcjogadRMCSb0RuoJTSEZ6wzS23W46agvLIt8yhAo4Qkkpc2vSpvtgqZ7kz63Mp61Fl+1QnpNdpQx9RdDpNiuyH2q+I3/EMbDf8y4saEwKEjJKbfn/qZPjZeiownsKmAJ1LGTMwDeHPpJXTSGsku+I7I50fhBjODXQ5ArmpAtc8iz4rEpWuhtMV2R/a+1GZcbnqHBeOvDQhPAA9tlRn322+lwIDAQAB';

function parseSetCookieHeader(rawSetCookie) {
  if (!rawSetCookie) return '';
  const parts = String(rawSetCookie).split(/,(?=\s*[A-Za-z0-9_.-]+=)/);
  return parts
    .map((c) => c.split(';')[0].trim())
    .filter((kv) => kv.includes('='))
    .join('; ');
}

function encryptMobiKwikPayload(obj) {
  const pem = `-----BEGIN PUBLIC KEY-----\n${MOBIKWIK_LOGIN_PUBKEY_B64.match(/.{1,64}/g).join('\n')}\n-----END PUBLIC KEY-----`;
  return crypto
    .publicEncrypt({ key: pem, padding: crypto.constants.RSA_PKCS1_PADDING }, Buffer.from(JSON.stringify(obj), 'utf8'))
    .toString('base64');
}

/**
 * Parse MobiKwik transaction history JSON or HTML/text into normalized credit records
 * containing 12-digit UTR / RRN, amount, date, and status.
 */
export function extractMobiKwikHistoryAll(payload) {
  const rows = [];
  const seen = new Set();

  if (payload && typeof payload === 'object') {
    const candidateArrays = [];
    const visited = new Set();
    const collectArrays = (node, depth = 0) => {
      if (!node || typeof node !== 'object' || depth > 5 || visited.has(node)) return;
      visited.add(node);
      if (Array.isArray(node)) {
        if (node.length > 0 && typeof node[0] === 'object') candidateArrays.push(node);
        return;
      }
      for (const val of Object.values(node)) {
        if (val && typeof val === 'object') collectArrays(val, depth + 1);
      }
    };
    collectArrays(payload);

    for (const arr of candidateArrays) {
      for (const item of arr) {
        if (!item || typeof item !== 'object') continue;
        const rawText = JSON.stringify(item);
        const typeStr = String(item.mode || item.category || item.type || item.txnType || item.drCr || item.direction || '').toLowerCase();
        const isDebit = /\b(debit|dr|sent|paid|out)\b/i.test(typeStr) && !/\b(credit|cr|received|in)\b/i.test(typeStr);
        const statusStr = String(item.status || item.txnStatus || item.state || 'success').toLowerCase();

        const utrField =
          item.utr ||
          item.rrn ||
          item.refNo ||
          item.referenceId ||
          item.upiRefNo ||
          item.bankRefNo ||
          item.bankReferenceNo ||
          item.txnRef ||
          rawText.match(/\b(\d{12})\b/)?.[1] ||
          '';
        const cleanUtr = String(utrField || '').replace(/\D/g, '');
        const valid12Utr = /^\d{12}$/.test(cleanUtr) ? cleanUtr : '';
        const txnId = String(item.transactionId || item.txnId || item.id || '');
        const amtRaw = item.amount ?? item.txnAmount ?? item.creditAmount ?? item.value ?? item.txAmount ?? null;
        const amtNum = amtRaw !== null ? Number(String(amtRaw).replace(/[^\d.]/g, '')) : null;

        let dateStr = item.date || item.createdAt || item.txnDate || item.timestamp || item.txDate || '';
        if (typeof dateStr === 'number' || /^\d{12,13}$/.test(String(dateStr))) {
          const ms = Number(dateStr);
          if (Number.isFinite(ms)) dateStr = new Date(ms).toISOString();
        }

        const dedupeKey = `${txnId}:${valid12Utr}:${amtNum ?? ''}:${dateStr}`;
        if (seen.has(dedupeKey)) continue;
        seen.add(dedupeKey);

        rows.push({
          transactionId: txnId,
          utr: valid12Utr,
          mode: isDebit ? 'debit' : 'credit',
          amount: Number.isFinite(amtNum) ? amtNum : null,
          date: String(dateStr || ''),
          status: statusStr || 'success',
          raw: String(item.description || item.narration || item.title || item.remarks || rawText).slice(0, 240),
        });
      }
    }
  }

  return rows;
}

export function extractMobiKwikTransactions(payload) {
  const results = [];
  const seen = new Set();

  for (const row of extractMobiKwikHistoryAll(payload)) {
    if (row.mode === 'debit') continue;
    if (/\b(fail|failed|pending|cancel|rejected)\b/i.test(row.status)) continue;
    if (!/^\d{12}$/.test(row.utr)) continue;
    const key = `${row.utr}:${row.amount ?? ''}`;
    if (seen.has(key)) continue;
    seen.add(key);
    results.push({
      utr: row.utr,
      amount: row.amount,
      date: row.date,
      status: row.status,
      raw: row.raw,
    });
  }

  // Fallback: scan raw HTML/text lines (for scraped history page HTML)
  if (typeof payload === 'string' && payload.trim()) {
    const lines = payload
      .replace(/<\/(?:div|tr|li|p|section|article)>|<br\s*\/?>/gi, '\n')
      .replace(/<[^>]+>/g, ' ')
      .split(/\r?\n/);
    for (const line of lines) {
      const utrMatch = line.match(/\b(\d{12})\b/);
      if (!utrMatch) continue;
      if (/\b(debited|paid to|sent to|failed)\b/i.test(line) && !/\b(credited|received|added)\b/i.test(line)) {
        continue;
      }
      const amtMatch = line.match(/(?:rs\.?|inr|₹)\s*([\d,]+(?:\.\d{1,2})?)/i);
      const amtNum = amtMatch ? Number(amtMatch[1].replace(/,/g, '')) : null;
      const cleanUtr = utrMatch[1];
      const key = `${cleanUtr}:${amtNum ?? ''}`;
      if (seen.has(key)) continue;
      seen.add(key);
      results.push({
        utr: cleanUtr,
        amount: Number.isFinite(amtNum) && amtNum > 0 ? amtNum : null,
        date: '',
        status: 'success',
        raw: line.trim().slice(0, 240),
      });
    }
  }

  return results;
}

/**
 * Per-tenant MobiKwik login (OTP or session token/cookie) and transaction history UTR extractor.
 */
export class MobiKwikService {
  constructor({ sessionsRoot = getSessionsRoot(), baseUrl = DEFAULT_MOBIKWIK_API_BASE, fetchFn = null, proxyUrl = process.env.WA_PROXY_URL || '' } = {}) {
    this.rootDir = sessionsRoot;
    this.baseUrl = String(baseUrl || DEFAULT_MOBIKWIK_API_BASE).replace(/\/+$/, '');
    this.fetchFn = fetchFn || createHttpFetchWithProxy(proxyUrl);
  }

  getFilePath(tenantId) {
    const clean = sanitizeTenantId(tenantId);
    return path.join(this.rootDir, `mobikwik_${clean}.json`);
  }

  readSession(tenantId) {
    const filePath = this.getFilePath(tenantId);
    if (!fs.existsSync(filePath)) {
      return { phone: '', token: '', cookies: '', connectedAt: null, lastSyncAt: null, recentCredits: [], recentHistory: [], lastRawPreview: '' };
    }
    try {
      const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      return {
        phone: String(parsed?.phone || ''),
        token: String(parsed?.token || ''),
        cookies: String(parsed?.cookies || ''),
        connectedAt: parsed?.connectedAt || null,
        lastSyncAt: parsed?.lastSyncAt || null,
        recentCredits: Array.isArray(parsed?.recentCredits) ? parsed.recentCredits : [],
        recentHistory: Array.isArray(parsed?.recentHistory) ? parsed.recentHistory : [],
        lastRawPreview: String(parsed?.lastRawPreview || ''),
        lastEndpointDebug: Array.isArray(parsed?.lastEndpointDebug) ? parsed.lastEndpointDebug : [],
      };
    } catch {
      return { phone: '', token: '', cookies: '', connectedAt: null, lastSyncAt: null, recentCredits: [], recentHistory: [], lastRawPreview: '' };
    }
  }

  writeSession(tenantId, data) {
    fs.mkdirSync(this.rootDir, { recursive: true });
    fs.writeFileSync(this.getFilePath(tenantId), JSON.stringify(data, null, 2), 'utf8');
  }

  getPublicStatus(tenantId) {
    const s = this.readSession(tenantId);
    return {
      connected: Boolean(s.token || s.cookies),
      phone: s.phone,
      connectedAt: s.connectedAt,
      lastSyncAt: s.lastSyncAt,
      recentCreditCount: (s.recentCredits || []).length,
      recentCredits: (s.recentCredits || []).slice(0, 50),
      recentHistory: (s.recentHistory || []).slice(0, 100),
      lastRawPreview: s.lastRawPreview || '',
      lastEndpointDebug: Array.isArray(s.lastEndpointDebug) ? s.lastEndpointDebug : [],
    };
  }

  setManualSession(tenantId, { phone = '', token = '', cookies = '' } = {}) {
    const cleanToken = String(token || '').trim();
    const cleanCookies = String(cookies || '').trim();
    if (!cleanToken && !cleanCookies) {
      throw new ValidationError('Provide a MobiKwik session token or cookie string');
    }
    const existing = this.readSession(tenantId);
    const next = {
      ...existing,
      phone: String(phone || existing.phone || '').replace(/\D/g, '').slice(-10),
      token: cleanToken || existing.token,
      cookies: cleanCookies || existing.cookies,
      connectedAt: new Date().toISOString(),
    };
    this.writeSession(tenantId, next);
    return this.getPublicStatus(tenantId);
  }

  clearSession(tenantId) {
    const filePath = this.getFilePath(tenantId);
    if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
    return { connected: false };
  }

  async sendOtp(tenantId, { phone } = {}) {
    const cleanPhone = String(phone || '').replace(/\D/g, '').slice(-10);
    if (!/^\d{10}$/.test(cleanPhone)) {
      throw new ValidationError('Enter a valid 10-digit MobiKwik mobile number');
    }
    const encryptedData = encryptMobiKwikPayload({
      cell: cleanPhone,
      module: 'LOGIN',
      otpTime: Date.now(),
    });
    const res = await this.fetchFn(`${this.baseUrl}/p/otp/v1/generate`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        'X-MClient': '0',
        Origin: 'https://www.mobikwik.com',
        Referer: 'https://www.mobikwik.com/',
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
      },
      body: JSON.stringify({ data: encryptedData }),
    });
    const text = await res.text();
    let json = {};
    try {
      json = JSON.parse(text);
    } catch {
      json = {};
    }
    if (!res.ok || json?.success === false) {
      const errDetail = json?.message?.text || json?.message?.code || json?.error || `HTTP ${res.status}`;
      throw new ValidationError(`MobiKwik OTP send failed (${errDetail})`, 502);
    }
    const existing = this.readSession(tenantId);
    this.writeSession(tenantId, { ...existing, phone: cleanPhone });
    return {
      sent: true,
      phone: cleanPhone,
      otpRef: json?.data?.requestProcessTimeId || json?.data?.otpRef || json?.otpRef || '',
      message: json?.data?.generalMessage || json?.message?.text || 'OTP sent to your MobiKwik number.',
    };
  }

  async verifyOtp(tenantId, { phone, otp, otpRef = '' } = {}) {
    const existing = this.readSession(tenantId);
    const cleanPhone = String(phone || existing.phone || '').replace(/\D/g, '').slice(-10);
    const cleanOtp = String(otp || '').replace(/\D/g, '');
    if (!/^\d{10}$/.test(cleanPhone) || cleanOtp.length < 4) {
      throw new ValidationError('Valid 10-digit phone and OTP are required');
    }

    const res = await this.fetchFn(`${this.baseUrl}/p/account/onboard/verify/v3`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        'X-MClient': '0',
        Origin: 'https://www.mobikwik.com',
        Referer: 'https://www.mobikwik.com/',
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
      },
      body: JSON.stringify({
        v: 3,
        cell: cleanPhone,
        otp: cleanOtp,
        generateOtpRequestTimeId: otpRef,
        module: 'LOGIN',
        otpTime: Date.now(),
      }),
    });
    const text = await res.text();
    let json = {};
    try {
      json = JSON.parse(text);
    } catch {
      json = {};
    }
    const hdrToken = res.headers?.get?.('token') || '';
    const hdrHashId = res.headers?.get?.('hashid') || '';
    const combinedHeaderToken = hdrToken && hdrHashId ? `${hdrHashId}.${hdrToken}` : hdrToken;
    const token =
      combinedHeaderToken ||
      json?.data?.loginResponse?.token ||
      json?.data?.token ||
      json?.token ||
      json?.authToken ||
      res.headers?.get?.('authorization')?.replace(/^Bearer\s+/i, '') ||
      '';
    const rawSetCookie =
      typeof res.headers?.getSetCookie === 'function'
        ? res.headers.getSetCookie().join(', ')
        : res.headers?.get?.('set-cookie') || '';
    const setCookie = parseSetCookieHeader(rawSetCookie);
    if (!res.ok || json?.success === false || (!token && !setCookie)) {
      throw new ValidationError(json?.message?.text || json?.error || `MobiKwik OTP verification failed (HTTP ${res.status})`, 401);
    }

    this.writeSession(tenantId, {
      ...existing,
      phone: cleanPhone,
      token,
      cookies: setCookie,
      connectedAt: new Date().toISOString(),
    });
    return this.getPublicStatus(tenantId);
  }

  async fetchHistory(tenantId, { limit = 30 } = {}) {
    const s = this.readSession(tenantId);
    if (!s.token && !s.cookies) {
      throw new ValidationError('MobiKwik is not connected. Login with OTP or set a session token first.', 400);
    }

    const buildHeaders = (useBearer) => {
      const h = {
        Accept: 'application/json, text/html',
        'X-MClient': '0',
        Origin: 'https://www.mobikwik.com',
        Referer: 'https://www.mobikwik.com/',
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
      };
      if (s.token) h.Authorization = useBearer ? `Bearer ${s.token}` : s.token;
      if (s.cookies) h.Cookie = parseSetCookieHeader(s.cookies) || s.cookies;
      return h;
    };

    const fetchPage = async (url) => {
      let res = await this.fetchFn(url, { method: 'GET', headers: buildHeaders(false) });
      let rawBody = await res.text();
      let parsed = rawBody;
      try {
        parsed = JSON.parse(rawBody);
      } catch {
        // keep raw HTML/text
      }
      if ((res.status === 401 || parsed?.success === false) && s.token) {
        res = await this.fetchFn(url, { method: 'GET', headers: buildHeaders(true) });
        rawBody = await res.text();
        parsed = rawBody;
        try {
          parsed = JSON.parse(rawBody);
        } catch {
          // keep raw HTML/text
        }
      }
      return { res, parsed };
    };

    const pageLimit = Math.min(100, Math.max(10, Number(limit) || 50));
    const endpoints = [
      `${this.baseUrl}/p/upi/history`,
      `${this.baseUrl}/p/wallet/history?page=1&limit=${pageLimit}`,
    ];

    const allHistory = [];
    const credits = [];
    const seenHist = new Set();
    const seenCred = new Set();
    const endpointDebug = [];
    let anyOk = false;
    let lastError = null;
    let firstRaw = '';

    for (const url of endpoints) {
      const shortPath = url.replace(this.baseUrl, '');
      try {
        const { res, parsed } = await fetchPage(url);
        const preview = typeof parsed === 'string' ? parsed.slice(0, 180) : JSON.stringify(parsed).slice(0, 180);
        if (!res.ok) {
          lastError = `HTTP ${res.status}`;
          endpointDebug.push({ path: shortPath, status: res.status, ok: false, preview });
          continue;
        }
        if (parsed && typeof parsed === 'object' && parsed.success === false) {
          lastError = parsed?.message?.text || parsed?.message?.code || 'History access denied';
          endpointDebug.push({ path: shortPath, status: res.status, ok: false, preview });
          continue;
        }
        anyOk = true;
        if (!firstRaw) {
          firstRaw = typeof parsed === 'string' ? parsed.slice(0, 300) : JSON.stringify(parsed).slice(0, 300);
        }
        const rows = extractMobiKwikHistoryAll(parsed);
        const creds = extractMobiKwikTransactions(parsed);
        endpointDebug.push({ path: shortPath, status: res.status, ok: true, rows: rows.length, creds: creds.length, preview });
        for (const r of rows) {
          const k = `${r.transactionId}:${r.utr}:${r.amount ?? ''}:${r.date}`;
          if (!seenHist.has(k)) {
            seenHist.add(k);
            allHistory.push(r);
          }
        }
        for (const c of creds) {
          const k = `${c.utr}:${c.amount ?? ''}`;
          if (!seenCred.has(k)) {
            seenCred.add(k);
            credits.push(c);
          }
        }
      } catch (err) {
        lastError = err?.message || 'Fetch error';
        endpointDebug.push({ path: shortPath, status: 0, ok: false, preview: lastError });
      }
    }

    if (!anyOk && lastError) {
      throw new ValidationError(`MobiKwik history failed (${lastError})`, 401);
    }

    allHistory.sort((a, b) => (Date.parse(b.date || '') || 0) - (Date.parse(a.date || '') || 0));
    const rawPreview = allHistory.length === 0 && credits.length === 0 ? firstRaw : '';
    this.writeSession(tenantId, {
      ...s,
      lastSyncAt: new Date().toISOString(),
      recentCredits: credits.slice(0, 100),
      recentHistory: allHistory.slice(0, 100),
      lastRawPreview: rawPreview,
      lastEndpointDebug: endpointDebug,
    });
    return credits;
  }

  async matchUtr(tenantId, { utr, minAmount = null } = {}) {
    const cleanUtr = String(utr || '').replace(/\D/g, '');
    if (!/^\d{12}$/.test(cleanUtr)) {
      return { matched: false, reason: 'invalid_utr' };
    }
    const s = this.readSession(tenantId);
    if (!s.token && !s.cookies) {
      return { matched: false, reason: 'not_connected' };
    }

    const credits = await this.fetchHistory(tenantId);
    const found = credits.find((c) => c.utr === cleanUtr) || null;
    if (!found) {
      return { matched: false, reason: 'utr_not_in_history', checkedCount: credits.length };
    }
    if (minAmount !== null && found.amount !== null && found.amount < Number(minAmount) - 0.01) {
      return { matched: false, reason: 'amount_mismatch', transaction: found };
    }
    return { matched: true, transaction: found };
  }

  deleteTenant(tenantId) {
    this.clearSession(tenantId);
  }
}

export const mobikwikService = new MobiKwikService();
