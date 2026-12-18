import fs from 'node:fs';
import https from 'node:https';
import path from 'node:path';
import cors from 'cors';
import express from 'express';
import { createAdminMiddleware, createAuthMiddleware } from './middleware/auth.middleware.js';
import { createTenantMiddleware } from './middleware/tenant.middleware.js';
import { createWhatsAppRouter } from './routes/whatsapp.routes.js';
import { AUTH_COOKIE_NAME, ownerAuthService as defaultAuthService } from './services/auth.service.js';
import { buildInvoicePdfBuffer } from './services/invoice.service.js';
import { sanitizeTenantId, ValidationError } from './services/whatsapp.helpers.js';
import { whatsappService as defaultService } from './services/whatsapp.service.js';
import { extractClientIp, zapUpiService as defaultZapUpiService } from './services/zapupi.service.js';

function setAuthCookie(req, res, token) {
  const isHttps = Boolean(req.secure || req.headers['x-forwarded-proto'] === 'https');
  res.cookie(AUTH_COOKIE_NAME, token, {
    httpOnly: true,
    sameSite: 'lax',
    secure: isHttps,
    path: '/',
    maxAge: 7 * 24 * 60 * 60 * 1000,
  });
}

function parseDeviceLabel(uaRaw = '') {
  const ua = String(uaRaw || '');
  if (!ua) return 'Unknown device';
  let browser = 'Browser';
  if (/Edg\//i.test(ua)) browser = 'Edge';
  else if (/OPR\//i.test(ua)) browser = 'Opera';
  else if (/Chrome\//i.test(ua)) browser = 'Chrome';
  else if (/Firefox\//i.test(ua)) browser = 'Firefox';
  else if (/Safari\//i.test(ua) && !/Chrome\//i.test(ua)) browser = 'Safari';
  else if (/curl/i.test(ua)) browser = 'cURL';
  else if (/node|undici/i.test(ua)) browser = 'Node.js Client';

  let os = 'Unknown OS';
  if (/Windows/i.test(ua)) os = 'Windows';
  else if (/Android/i.test(ua)) os = 'Android';
  else if (/iPhone|iPad|iPod/i.test(ua)) os = 'iOS';
  else if (/Mac OS X|Macintosh/i.test(ua)) os = 'macOS';
  else if (/Linux/i.test(ua)) os = 'Linux';

  return `${browser} on ${os}`;
}

async function resolveClientLocation(req, ip, fetchFn = globalThis.fetch) {
  const gps = req.body?.clientLocation;
  const hasGps =
    gps &&
    Number.isFinite(Number(gps.lat)) &&
    Number.isFinite(Number(gps.lon)) &&
    Math.abs(Number(gps.lat)) <= 90 &&
    Math.abs(Number(gps.lon)) <= 180;
  const gpsMapUrl = hasGps ? `https://maps.google.com/?q=${Number(gps.lat).toFixed(6)},${Number(gps.lon).toFixed(6)}` : null;

  const cleanIp = String(ip || '').replace(/^::ffff:/, '').trim();
  if (
    !cleanIp ||
    cleanIp === 'unknown' ||
    cleanIp === '127.0.0.1' ||
    cleanIp === '::1' ||
    cleanIp.startsWith('10.') ||
    cleanIp.startsWith('192.168.') ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(cleanIp)
  ) {
    return {
      label: hasGps ? `Exact GPS (±${Math.round(Number(gps.accuracy) || 0)}m)` : 'Localhost / Private Network',
      isp: '',
      mapUrl: gpsMapUrl,
    };
  }

  const cfCity = req.headers?.['cf-ipcity'];
  const cfRegion = req.headers?.['cf-region'];
  const cfCountry = req.headers?.['cf-ipcountry'];
  const cfPostal = req.headers?.['cf-postal-code'];
  const cfLat = req.headers?.['cf-iplatitude'];
  const cfLon = req.headers?.['cf-iplongitude'];

  let label = '';
  let isp = '';
  let mapUrl = gpsMapUrl;

  if (typeof fetchFn === 'function') {
    try {
      const resp = await fetchFn(`https://ipwho.is/${encodeURIComponent(cleanIp)}`, {
        signal: AbortSignal.timeout(2500),
      });
      if (resp.ok) {
        const geo = await resp.json();
        if (geo?.success !== false && (geo?.city || geo?.country)) {
          label = [geo.city, geo.region, geo.country, geo.postal].filter(Boolean).join(', ');
          isp = geo.connection?.isp || geo.connection?.org || '';
          if (!mapUrl && Number.isFinite(geo.latitude) && Number.isFinite(geo.longitude)) {
            mapUrl = `https://maps.google.com/?q=${geo.latitude},${geo.longitude}`;
          }
        }
      }
    } catch {
      // Try fallback below
    }
    if (!label) {
      try {
        const resp2 = await fetchFn(`https://ipapi.co/${encodeURIComponent(cleanIp)}/json/`, {
          signal: AbortSignal.timeout(2500),
        });
        if (resp2.ok) {
          const geo2 = await resp2.json();
          if (!geo2?.error && (geo2?.city || geo2?.country_name)) {
            label = [geo2.city, geo2.region, geo2.country_name, geo2.postal].filter(Boolean).join(', ');
            isp = geo2.org || '';
            if (!mapUrl && Number.isFinite(geo2.latitude) && Number.isFinite(geo2.longitude)) {
              mapUrl = `https://maps.google.com/?q=${geo2.latitude},${geo2.longitude}`;
            }
          }
        }
      } catch {
        // Fall through to Cloudflare headers
      }
    }
  }

  if (!label && (cfCity || cfCountry)) {
    label = [cfCity, cfRegion, cfCountry, cfPostal].filter(Boolean).join(', ');
  }
  if (!mapUrl && cfLat && cfLon) {
    mapUrl = `https://maps.google.com/?q=${cfLat},${cfLon}`;
  }

  return {
    label: label || (hasGps ? `Exact GPS (±${Math.round(Number(gps.accuracy) || 0)}m)` : 'Unknown location'),
    isp,
    mapUrl,
  };
}

function createAuthRateLimiter({ windowMs = 10 * 60 * 1000, maxAttempts = 40, maxBuckets = 10000 } = {}) {
  const buckets = new Map();
  return (req, res, next) => {
    const ip = req.ip || req.socket?.remoteAddress || 'unknown';
    const now = Date.now();
    if (buckets.size > 2000) {
      for (const [k, v] of buckets.entries()) {
        if (now >= v.resetAt) buckets.delete(k);
      }
    }
    if (buckets.size >= maxBuckets && !buckets.has(ip)) {
      const oldestKey = buckets.keys().next().value;
      if (oldestKey !== undefined) buckets.delete(oldestKey);
    }
    let entry = buckets.get(ip);
    if (!entry || now >= entry.resetAt) {
      entry = { count: 0, resetAt: now + windowMs };
      buckets.set(ip, entry);
    }
    entry.count += 1;
    if (entry.count > maxAttempts) {
      return res.status(429).json({
        status: false,
        code: 'RATE_LIMITED',
        error: 'Too many authentication attempts. Please wait a few minutes and try again.',
      });
    }
    return next();
  };
}

export const createApp = (options = {}) => {
  const service = options.service ?? defaultService;
  const authService = options.authService === undefined ? defaultAuthService : options.authService;
  const zapUpi = options.zapUpiService ?? defaultZapUpiService;
  const rawCorsOrigin = options.corsOrigin ?? process.env.CORS_ORIGIN ?? '';
  const allowedOrigins = Array.isArray(rawCorsOrigin)
    ? rawCorsOrigin
    : typeof rawCorsOrigin === 'string' && rawCorsOrigin.trim()
    ? rawCorsOrigin.split(',').map((s) => s.trim()).filter(Boolean)
    : null;
  const corsOrigin =
    rawCorsOrigin === true || rawCorsOrigin === false
      ? rawCorsOrigin
      : allowedOrigins
      ? allowedOrigins
      : (origin, cb) => {
          if (!origin || /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(origin)) {
            return cb(null, true);
          }
          return cb(null, false);
        };

  if (authService && typeof service?.setQuotaResolver === 'function') {
    service.setQuotaResolver((tenantId) => authService.getQuotaForTenant(tenantId));
  }

  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 1);
  app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
    if (req.secure || req.headers['x-forwarded-proto'] === 'https') {
      res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    }
    next();
  });
  app.use(cors({ origin: corsOrigin, credentials: true }));
  const largeJsonParser = express.json({ limit: '7mb' });
  const defaultJsonParser = express.json({ limit: '256kb' });
  app.use((req, res, next) =>
    /\/(messages|send|campaigns|media-vault|restore|verify-screenshot|documents|templates)(\/|$)/.test(req.path)
      ? largeJsonParser(req, res, next)
      : defaultJsonParser(req, res, next)
  );

  const authRateLimit = options.disableAuthRateLimit
    ? (_req, _res, next) => next()
    : createAuthRateLimiter({ maxAttempts: options.authRateLimitMax ?? 40 });
  const probeRateLimit = options.disableAuthRateLimit
    ? (_req, _res, next) => next()
    : createAuthRateLimiter({ windowMs: 60 * 1000, maxAttempts: 6 });
  const globalApiRateLimit = options.disableAuthRateLimit
    ? (_req, _res, next) => next()
    : createAuthRateLimiter({ windowMs: 60 * 1000, maxAttempts: options.apiRateLimitMax ?? 120 });

  app.use('/api', (req, res, next) => {
    const p = String(req.path || '');
    if (
      p === '/health' ||
      p === '/billing/zapupi/webhook' ||
      p.startsWith('/public/payments/bank-sms/') ||
      p.startsWith('/public/zapupi/')
    ) {
      return next();
    }
    return globalApiRateLimit(req, res, next);
  });

  app.get('/api/health', async (req, res) => {
    let proxyHost = null;
    if (service?.proxyUrl) {
      try {
        proxyHost = new URL(service.proxyUrl).host || 'invalid';
      } catch {
        proxyHost = 'invalid';
      }
    }
    let proxyProbe = undefined;
    if (req.query?.probe === '1' && service?.proxyUrl) {
      let probeBlocked = false;
      probeRateLimit(req, res, () => {
        probeBlocked = false;
      });
      if (res.headersSent) return;
      proxyProbe = await new Promise((resolve) => {
        try {
          const agent = service.createProxyAgent();
          const request = https.get(
            'https://api.ipify.org?format=json',
            { agent, timeout: 4000 },
            (resp) => {
              let body = '';
              resp.on('data', (c) => (body += c));
              resp.on('end', () => {
                try {
                  const parsed = JSON.parse(body);
                  resolve({ ok: resp.statusCode === 200, statusCode: resp.statusCode, ip: parsed.ip || null });
                } catch {
                  resolve({ ok: false, statusCode: resp.statusCode, error: body.slice(0, 120) });
                }
              });
            }
          );
          request.on('timeout', () => {
            request.destroy(new Error('timeout'));
          });
          request.on('error', (err) => {
            resolve({ ok: false, error: err?.message || 'Proxy request failed' });
          });
        } catch (err) {
          resolve({ ok: false, error: err?.message || 'Proxy agent error' });
        }
      });
    }
    res.json({
      status: true,
      service: 'whatsapp-multi-tenant',
      uptimeSec: Math.round(process.uptime()),
      postgresAuth: Boolean(service?.pgAuthPool),
      proxyEnabled: Boolean(service?.proxyUrl),
      proxyHost,
      ...(proxyProbe !== undefined ? { proxyProbe } : {}),
    });
  });

  app.get('/ads.txt', (_req, res) => {
    res.type('text/plain').send('google.com, pub-7010170331010948, DIRECT, f08c47fec0942fa0\n');
  });

  app.get('/robots.txt', (_req, res) => {
    res.type('text/plain').send('User-agent: *\nAllow: /\nSitemap: https://www.whatsaapapiservice.in/sitemap.xml\n');
  });

  app.get('/sitemap.xml', (_req, res) => {
    res
      .type('application/xml; charset=utf-8')
      .send(
        [
          '<?xml version="1.0" encoding="UTF-8"?>',
          '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">',
          '  <url>',
          '    <loc>https://www.whatsaapapiservice.in/</loc>',
          '    <changefreq>weekly</changefreq>',
          '    <priority>1.0</priority>',
          '  </url>',
          '  <url>',
          '    <loc>https://www.whatsaapapiservice.in/docs</loc>',
          '    <changefreq>weekly</changefreq>',
          '    <priority>0.8</priority>',
          '  </url>',
          '  <url>',
          '    <loc>https://www.whatsaapapiservice.in/use-cases</loc>',
          '    <changefreq>weekly</changefreq>',
          '    <priority>0.8</priority>',
          '  </url>',
          '</urlset>',
          '',
        ].join('\n')
      );
  });

  app.get('/llms.txt', (_req, res) => {
    res
      .type('text/markdown; charset=utf-8')
      .send(
        [
          '# WhatsApp AI Studio',
          '',
          '> Multi-tenant WhatsApp Business API & AI Automation Gateway with n8n-style visual flows, Quick Menus, Google Sheets sync, and passwordless WhatsApp OTP sign-in.',
          '',
          '## Core Resources',
          '- [WhatsApp AI Studio](https://www.whatsaapapiservice.in/): Main portal, features, and WhatsApp OTP sign-in.',
          '- [Documentation](https://www.whatsaapapiservice.in/docs): Setup guide for WhatsApp OTP login, Visual Flow Builder, Quick Menus, Self-Chat Copilot, and APIs.',
          '- [Use Cases](https://www.whatsaapapiservice.in/use-cases): Automation examples for E-Commerce, Clinics, Real Estate, and SaaS.',
          '- [Public Plans API](https://www.whatsaapapiservice.in/api/plans): Weekly and Monthly subscription plans.',
          '- [Service Health](https://www.whatsaapapiservice.in/api/health): Live service health status.',
          '',
        ].join('\n')
      );
  });

  app.get('/.well-known/ard.json', (_req, res) => {
    res.json({
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      specVersion: '0.91',
      host: 'www.whatsaapapiservice.in',
      entries: [
        {
          identifier: 'urn:air:www.whatsaapapiservice.in:content:llms',
          displayName: 'WhatsApp AI Studio Documentation',
          type: 'text/markdown',
          url: 'https://www.whatsaapapiservice.in/llms.txt',
          representativeQueries: [
            'WhatsApp AI Studio features and capabilities',
            'How to sign in with WhatsApp OTP and automate chats',
          ],
        },
        {
          identifier: 'urn:air:www.whatsaapapiservice.in:api:plans',
          displayName: 'WhatsApp AI Studio Plans API',
          type: 'application/json',
          url: 'https://www.whatsaapapiservice.in/api/plans',
          representativeQueries: [
            'List WhatsApp AI Studio subscription plans',
            'Check weekly and monthly plan pricing',
          ],
        },
      ],
    });
  });

  app.get('/widget.js', (req, res) => {
    const baseOrigin = `${req.protocol}://${req.get('host')}`;
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Cache-Control', 'public, max-age=300');
    res.type('application/javascript; charset=utf-8').send(`(function(){
  if (window.__waAiWidgetLoaded) return;
  window.__waAiWidgetLoaded = true;
  var s = document.currentScript;
  var tenant = (s && s.getAttribute('data-tenant')) || 'default';
  var phone = ((s && s.getAttribute('data-phone')) || '').replace(/\\D/g, '');
  var title = (s && s.getAttribute('data-title')) || 'Chat with AI';
  var color = (s && s.getAttribute('data-color')) || '#0f766e';
  var origin = (s && s.src ? new URL(s.src).origin : '${baseOrigin}');
  var visitorId = 'web_' + Math.random().toString(36).slice(2, 10);

  var btn = document.createElement('button');
  btn.textContent = '💬 ' + title;
  btn.style.cssText = 'position:fixed;right:20px;bottom:20px;z-index:99999;background:' + color + ';color:#fff;border:none;border-radius:999px;padding:12px 18px;font:600 14px system-ui,sans-serif;cursor:pointer;box-shadow:0 8px 24px rgba(0,0,0,.22)';

  var box = document.createElement('div');
  box.style.cssText = 'display:none;position:fixed;right:20px;bottom:76px;width:330px;max-width:calc(100vw - 32px);background:#fff;color:#0f172a;border:1px solid #e2e8f0;border-radius:14px;box-shadow:0 16px 40px rgba(0,0,0,.2);z-index:99999;font:14px/1.45 system-ui,sans-serif;overflow:hidden';
  box.innerHTML = '<div style="background:' + color + ';color:#fff;padding:12px 14px;font-weight:700;display:flex;justify-content:space-between;align-items:center"><span>' + title + '</span><button type="button" id="wa-w-close" style="background:none;border:none;color:#fff;font-size:18px;cursor:pointer">&times;</button></div>'
    + '<div id="wa-w-log" style="height:230px;overflow-y:auto;padding:12px;background:#f8fafc;display:flex;flex-direction:column;gap:8px"><div style="background:#e2e8f0;padding:8px 10px;border-radius:10px;align-self:flex-start;max-width:85%">Hi! Ask me anything or tap WhatsApp below.</div></div>'
    + '<form id="wa-w-form" style="display:flex;gap:6px;padding:10px;border-top:1px solid #e2e8f0;background:#fff"><input id="wa-w-in" placeholder="Type a message..." style="flex:1;padding:8px 10px;border:1px solid #cbd5e1;border-radius:8px;font:13px system-ui" /><button type="submit" style="background:' + color + ';color:#fff;border:none;border-radius:8px;padding:8px 12px;font-weight:600;cursor:pointer">Send</button></form>'
    + (phone ? '<div style="padding:0 10px 10px;text-align:center"><a id="wa-w-link" href="https://wa.me/' + phone + '" target="_blank" rel="noreferrer" style="font-size:12px;font-weight:600;color:' + color + ';text-decoration:none">Continue on WhatsApp →</a></div>' : '');

  document.body.appendChild(btn);
  document.body.appendChild(box);
  btn.onclick = function(){ box.style.display = box.style.display === 'none' ? 'block' : 'none'; };
  box.querySelector('#wa-w-close').onclick = function(){ box.style.display = 'none'; };

  var log = box.querySelector('#wa-w-log');
  var input = box.querySelector('#wa-w-in');
  box.querySelector('#wa-w-form').onsubmit = function(e){
    e.preventDefault();
    var text = (input.value || '').trim();
    if (!text) return;
    input.value = '';
    var u = document.createElement('div');
    u.textContent = text;
    u.style.cssText = 'background:' + color + ';color:#fff;padding:8px 10px;border-radius:10px;align-self:flex-end;max-width:85%';
    log.appendChild(u);
    log.scrollTop = log.scrollHeight;
    var waLink = box.querySelector('#wa-w-link');
    if (waLink && phone) waLink.href = 'https://wa.me/' + phone + '?text=' + encodeURIComponent(text);
    fetch(origin + '/api/public/widget/' + encodeURIComponent(tenant) + '/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: text, visitorId: visitorId })
    }).then(function(r){ return r.json(); }).then(function(j){
      var b = document.createElement('div');
      b.textContent = (j && j.data && j.data.reply) || (j && j.error) || 'Thanks! Please continue on WhatsApp.';
      b.style.cssText = 'background:#e2e8f0;padding:8px 10px;border-radius:10px;align-self:flex-start;max-width:85%';
      log.appendChild(b);
      log.scrollTop = log.scrollHeight;
    }).catch(function(){});
  };
})();`);
  });

  app.options('/api/public/widget/:tenantId/chat', (_req, res) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    res.sendStatus(204);
  });

  app.post('/api/public/widget/:tenantId/chat', probeRateLimit, async (req, res) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    try {
      const cleanId = sanitizeTenantId(req.params.tenantId);
      const message = String(req.body?.message || '').trim().slice(0, 500);
      if (!message) {
        return res.status(400).json({ status: false, error: 'Message is required' });
      }
      const visitorId = String(req.body?.visitorId || 'visitor').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 24) || 'visitor';
      const widgetJid = `widget_${visitorId}@s.whatsapp.net`;
      const result = await service.nemotron.generateReply(cleanId, widgetJid, message, {
        pushName: 'Website Visitor',
        isSelfChat: false,
      });
      return res.json({ status: true, data: { reply: result?.replyText || '' } });
    } catch (err) {
      return res.status(err?.statusCode || 400).json({
        status: false,
        error: err?.message || 'Unable to process widget message',
      });
    }
  });

  app.get('/api/plans', (_req, res) => {
    res.json({
      status: true,
      data: authService ? authService.listPlans() : [],
    });
  });

  // Authentication & registration routes
  app.get('/api/auth/status', (req, res) => {
    if (!authService) {
      return res.json({
        status: true,
        data: {
          configured: true,
          authenticated: true,
          source: 'disabled',
          signupEnabled: false,
          user: { id: 'owner', username: 'admin', displayName: 'Owner Admin', role: 'admin' },
        },
      });
    }
    return res.json({ status: true, data: authService.getPublicStatus(req) });
  });

  app.post('/api/auth/setup', authRateLimit, (req, res, next) => {
    try {
      if (!authService) {
        return res.json({ status: true, data: { authenticated: true } });
      }
      const token = authService.setupPassword(req.body?.password);
      setAuthCookie(req, res, token);
      return res.json({
        status: true,
        data: {
          authenticated: true,
          token,
          user: authService.toPublicUser({ id: 'owner' }),
        },
      });
    } catch (error) {
      return next(error);
    }
  });

  app.post('/api/auth/register', authRateLimit, (req, res, next) => {
    try {
      if (!authService) {
        throw new ValidationError('User registration is unavailable when auth is disabled.', 400);
      }
      const { user, defaultTenantId, token } = authService.registerUser(req.body ?? {});
      setAuthCookie(req, res, token);
      return res.status(201).json({
        status: true,
        data: { authenticated: true, token, user, defaultTenantId },
      });
    } catch (error) {
      return next(error);
    }
  });

  const deliverWhatsAppOtp = async (phone, text, preferredUserId = null) => {
    if (!service?.sessions) return false;
    const owned = preferredUserId && authService ? authService.listOwnedTenantIds({ id: preferredUserId }) : [];
    const preferredTid = owned.find((tid) => service.sessions.get(tid)?.status === 'CONNECTED');
    const anyConnected = Array.from(service.sessions.entries()).find(([, s]) => s?.status === 'CONNECTED')?.[0];
    const targetTid = preferredTid || anyConnected;
    if (!targetTid) return false;
    await service.sendMessage(targetTid, { phone, message: text, skipQuietHours: true });
    return true;
  };

  const trackAndNotifyLogin = async (req, user, token, { sendAlert = true } = {}) => {
    try {
      const forwarded = String(req.headers?.['x-forwarded-for'] || '').split(',')[0].trim();
      const rawIp =
        req.headers?.['cf-connecting-ip'] ||
        req.headers?.['true-client-ip'] ||
        forwarded ||
        extractClientIp(req) ||
        req.ip ||
        req.socket?.remoteAddress ||
        'unknown';
      const ip = String(rawIp).replace(/^::ffff:/, '').trim();
      const device = parseDeviceLabel(req.headers?.['user-agent']);
      const geo = await resolveClientLocation(req, ip, options.geoFetchFn);

      authService?.recordLoginSession?.({
        user,
        token,
        ip,
        location: geo.label,
        device,
      });

      if (!sendAlert) return;
      const recoveryPhone = authService?.getVerifiedRecoveryPhone?.(user?.id);
      if (!recoveryPhone) return;
      const timeStr = new Date().toISOString().replace('T', ' ').slice(0, 19) + ' UTC';
      const lines = [
        '🛡️ *New Login Alert — WhatsApp AI Studio*',
        `• *Account:* @${user.username || 'admin'}`,
        `• *IP:* ${ip}`,
        `• *Location:* ${geo.label}`,
        ...(geo.isp ? [`• *ISP:* ${geo.isp}`] : []),
        ...(geo.mapUrl ? [`• *Map:* ${geo.mapUrl}`] : []),
        `• *Device:* ${device}`,
        `• *Time:* ${timeStr}`,
        '',
        "If this wasn't you, change or reset your password immediately.",
      ];
      await deliverWhatsAppOtp(recoveryPhone, lines.join('\n'), user.id).catch(() => {});
    } catch {
      // Never fail login on alert/session tracking error
    }
  };

  app.post('/api/auth/login', authRateLimit, (req, res) => {
    if (!authService) {
      return res.json({ status: true, data: { authenticated: true } });
    }
    try {
      const { user, token } = authService.loginUser(req.body ?? {});
      setAuthCookie(req, res, token);
      void trackAndNotifyLogin(req, user, token, { sendAlert: true });
      return res.json({ status: true, data: { authenticated: true, token, user } });
    } catch (error) {
      return res.status(error?.statusCode || 401).json({
        status: false,
        code: error?.code || 'INVALID_CREDENTIALS',
        error: error?.message || 'Incorrect login credentials.',
      });
    }
  });

  app.post('/api/auth/otp/request', authRateLimit, async (req, res, next) => {
    try {
      if (!authService) throw new ValidationError('Auth is unavailable.', 400);
      const { otp, phone, isNewAccount } = authService.createWhatsAppLoginOtp(req.body?.phone);
      const delivered = await deliverWhatsAppOtp(
        phone,
        `🔐 *WhatsApp AI Studio Sign-In*\nYour 6-digit login OTP is: *${otp}*\nValid for 10 minutes. Do not share this code.`
      ).catch(() => false);
      if (!delivered) {
        throw new ValidationError(
          'WhatsApp gateway is not connected right now to deliver OTP. Use Password login or connect WhatsApp first.',
          409
        );
      }
      return res.json({
        status: true,
        data: {
          sent: true,
          isNewAccount,
          phoneMasked: `+${phone.slice(0, 2)}••••${phone.slice(-4)}`,
        },
      });
    } catch (error) {
      return next(error);
    }
  });

  app.post('/api/auth/otp/verify', authRateLimit, (req, res, next) => {
    try {
      if (!authService) throw new ValidationError('Auth is unavailable.', 400);
      const { user, token, isNewAccount } = authService.verifyWhatsAppLoginOtp(req.body ?? {});
      setAuthCookie(req, res, token);
      void trackAndNotifyLogin(req, user, token, { sendAlert: !isNewAccount });
      return res.json({ status: true, data: { authenticated: true, token, user, isNewAccount } });
    } catch (error) {
      return next(error);
    }
  });

  app.post('/api/auth/logout', (req, res) => {
    if (authService) {
      const u = authService.resolveRequestUser(req);
      const sid = authService.extractSessionIdFromRequest(req);
      if (u && sid) authService.revokeSession(u, sid);
    }
    const isHttps = Boolean(req.secure || req.headers['x-forwarded-proto'] === 'https');
    res.clearCookie(AUTH_COOKIE_NAME, {
      httpOnly: true,
      sameSite: 'lax',
      secure: isHttps,
      path: '/',
    });
    return res.json({ status: true, data: { authenticated: false } });
  });

  const requireAuth = createAuthMiddleware(authService);
  const requireAdmin = createAdminMiddleware();
  const tenantGuard = createTenantMiddleware(authService);

  const sendPaymentReceiptWhatsApp = (order) => {
    if (!order || !service?.sessions) return;
    const text = `Payment Confirmed!\nPlan: ${order.planName}\nAmount: ₹${order.paidAmount ?? order.expectedAmountInr}\nOrder ID: ${order.orderId}${order.utr ? `\nUTR: ${order.utr}` : ''}\nThank you for upgrading WhatsApp AI Studio!`;
    const owned = authService ? authService.listOwnedTenantIds({ id: order.userId }) : [];
    const targetTid = owned.find((tid) => service.sessions.get(tid)?.status === 'CONNECTED');
    if (targetTid && order.mobile) {
      service.sendMessage(targetTid, { phone: order.mobile, message: text, skipQuietHours: true }).catch(() => {});
    }
  };

  app.get('/api/billing/orders', requireAuth, (req, res) => {
    const orders = authService && req.user?.role === 'admin' ? authService.listBillingOrdersForUser(req.user) : [];
    res.json({ status: true, data: orders });
  });

  app.get('/api/billing/orders/:orderId/invoice', requireAuth, (req, res, next) => {
    try {
      if (!authService) throw new ValidationError('Billing is unavailable when auth is disabled.', 400);
      const order = authService.getBillingOrder(req.params.orderId);
      if (!order) throw new ValidationError('Billing order not found.', 404);
      if (req.user.role !== 'admin' && order.userId !== req.user.id) {
        throw new ValidationError('Access denied for this invoice.', 403);
      }
      if (order.status !== 'paid') {
        throw new ValidationError('Invoice is only available for paid orders.', 400);
      }
      const owned = authService ? authService.listOwnedTenantIds(req.user) : [];
      const brandTid = owned[0] || 'tenant-101';
      const brandCfg = service?.nemotron?.getConfig ? service.nemotron.getConfig(brandTid) : {};
      const pdfBuffer = buildInvoicePdfBuffer(order, req.user, brandCfg);
      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Content-Disposition', `attachment; filename="invoice_${order.orderId}.pdf"`);
      return res.send(pdfBuffer);
    } catch (error) {
      return next(error);
    }
  });

  app.post('/api/auth/change-password', authRateLimit, requireAuth, (req, res, next) => {
    try {
      if (!authService) {
        throw new ValidationError('Password change is unavailable when auth is disabled.', 400);
      }
      const { user, token } = authService.changePassword(req.user, req.body ?? {});
      setAuthCookie(req, res, token);
      return res.json({ status: true, data: { authenticated: true, token, user } });
    } catch (error) {
      return next(error);
    }
  });

  app.post('/api/auth/recovery/send-otp', authRateLimit, requireAuth, async (req, res, next) => {
    try {
      if (!authService) throw new ValidationError('Auth is unavailable.', 400);
      const { otp, phone } = authService.createPhoneVerificationOtp(req.user, req.body?.phone);
      const delivered = await deliverWhatsAppOtp(
        phone,
        `🔐 *WhatsApp AI Studio Verification*\nYour 6-digit verification code is: *${otp}*\nValid for 10 minutes. Do not share this code.`,
        req.user.id
      ).catch(() => false);
      if (!delivered) {
        throw new ValidationError(
          'No connected WhatsApp gateway session available to deliver the OTP. Connect WhatsApp first or generate Backup Codes.',
          409
        );
      }
      return res.json({ status: true, data: { sent: true, phoneMasked: `+${phone.slice(0, 2)}••••${phone.slice(-4)}` } });
    } catch (error) {
      return next(error);
    }
  });

  app.post('/api/auth/recovery/verify-phone', authRateLimit, requireAuth, (req, res, next) => {
    try {
      if (!authService) throw new ValidationError('Auth is unavailable.', 400);
      const user = authService.confirmPhoneVerification(req.user, req.body?.code);
      return res.json({ status: true, data: { user } });
    } catch (error) {
      return next(error);
    }
  });

  app.post('/api/auth/recovery/backup-codes', authRateLimit, requireAuth, (req, res, next) => {
    try {
      if (!authService) throw new ValidationError('Auth is unavailable.', 400);
      const result = authService.generateBackupCodes(req.user);
      return res.json({ status: true, data: result });
    } catch (error) {
      return next(error);
    }
  });

  app.post('/api/auth/recovery/request', authRateLimit, async (req, res, next) => {
    try {
      if (!authService) throw new ValidationError('Auth is unavailable.', 400);
      const info = authService.createPasswordRecoveryOtp(req.body?.username);
      if (info.deliverable && info.phone && info.otp) {
        await deliverWhatsAppOtp(
          info.phone,
          `🔑 *Password Recovery Code*\nYour 6-digit reset OTP is: *${info.otp}*\nValid for 10 minutes. If you did not request this, ignore this message.`,
          info.userKey
        ).catch(() => false);
      }
      return res.json({
        status: true,
        data: {
          message: 'If this account has a verified WhatsApp recovery number, a 6-digit code has been sent.',
        },
      });
    } catch (error) {
      return next(error);
    }
  });

  app.post('/api/auth/recovery/reset', authRateLimit, (req, res, next) => {
    try {
      if (!authService) throw new ValidationError('Auth is unavailable.', 400);
      const { user, token } = authService.resetPasswordWithRecovery(req.body ?? {});
      setAuthCookie(req, res, token);
      void trackAndNotifyLogin(req, user, token, { sendAlert: false });
      return res.json({ status: true, data: { authenticated: true, token, user } });
    } catch (error) {
      return next(error);
    }
  });

  app.get('/api/auth/sessions', requireAuth, (req, res) => {
    if (!authService) return res.json({ status: true, data: { sessions: [], currentSid: null } });
    const currentSid = authService.extractSessionIdFromRequest(req);
    const sessions = authService.listSessionsForUser(req.user, currentSid);
    return res.json({ status: true, data: { sessions, currentSid } });
  });

  app.post('/api/auth/sessions/revoke-others', requireAuth, (req, res) => {
    if (!authService) return res.json({ status: true, data: { revokedCount: 0 } });
    const currentSid = authService.extractSessionIdFromRequest(req);
    const result = authService.revokeOtherSessions(req.user, currentSid);
    return res.json({ status: true, data: result });
  });

  app.delete('/api/auth/sessions/:sid', requireAuth, (req, res) => {
    if (!authService) return res.json({ status: true, data: { revoked: false } });
    const currentSid = authService.extractSessionIdFromRequest(req);
    const result = authService.revokeSession(req.user, req.params.sid);
    if (req.params.sid === currentSid) {
      const isHttps = Boolean(req.secure || req.headers['x-forwarded-proto'] === 'https');
      res.clearCookie(AUTH_COOKIE_NAME, { httpOnly: true, sameSite: 'lax', secure: isHttps, path: '/' });
    }
    return res.json({ status: true, data: result });
  });

  app.post('/api/billing/request-plan', requireAuth, (req, res, next) => {
    try {
      if (!authService) throw new ValidationError('Billing is unavailable when auth is disabled.', 400);
      const result = authService.requestPlanUpgrade(req.user, req.body ?? {});
      service?.alerts?.recordAlert?.({
        type: 'plan_request',
        severity: 'info',
        userId: req.user.id,
        message: `@${req.user.username} requested ${result.planRequest.planName} (${result.planRequest.billingCycle})${result.planRequest.note ? `: "${result.planRequest.note}"` : ''}`,
      });
      return res.json({ status: true, data: result });
    } catch (error) {
      return next(error);
    }
  });

  // ZapUPI Automated Checkout, Order Polling, and Verified Webhook
  app.post('/api/billing/zapupi/create-order', requireAuth, async (req, res, next) => {
    try {
      if (!authService) throw new ValidationError('Billing is unavailable when auth is disabled.', 400);
      if (req.user.role === 'admin') {
        throw new ValidationError('Administrator account already has unlimited access.', 400);
      }
      const planId = String(req.body?.planId || '').trim();
      const plan = authService.listPlans().find((p) => p.id === planId);
      if (!plan || plan.id === 'free' || plan.priceInr <= 0) {
        throw new ValidationError('Select a paid Weekly or Monthly plan to pay via ZapUPI.', 400);
      }

      let finalAmountInr = plan.priceInr;
      let appliedCoupon = null;
      const rawCoupon = String(req.body?.couponCode || '').trim();
      if (rawCoupon) {
        appliedCoupon = authService.applyCoupon(rawCoupon, plan.priceInr);
        finalAmountInr = appliedCoupon.finalAmountInr;
      }

      const zapCfg = authService.getZapUpiConfig();
      if (!zapCfg.configured) {
        throw new ValidationError('ZapUPI payment gateway is not configured yet. Use Request Plan or contact admin.', 400);
      }

      const orderId = `ZAP_${req.user.id.slice(0, 10).toUpperCase()}_${Date.now()}`;
      const baseUrl =
        String(process.env.PUBLIC_BASE_URL || '').replace(/\/+$/, '') ||
        `${req.protocol}://${req.get('host')}`;

      const created = await zapUpi.createOrder({
        zapKey: zapCfg.zapKey,
        orderId,
        amount: finalAmountInr,
        customerMobile: req.body?.customerMobile,
        remark: `${plan.name}${appliedCoupon ? ` (${appliedCoupon.code})` : ''} | @${req.user.username}`,
        webhookUrl: `${baseUrl}/api/billing/zapupi/webhook`,
        successUrl: `${baseUrl}/?payment=success&order_id=${encodeURIComponent(orderId)}`,
        failedUrl: `${baseUrl}/?payment=failed&order_id=${encodeURIComponent(orderId)}`,
      });

      const orderRecord = authService.saveBillingOrder({
        orderId: created.orderId,
        userId: req.user.id,
        username: req.user.username,
        planId: plan.id,
        planName: plan.name,
        billingCycle: plan.billingCycle,
        expectedAmountInr: finalAmountInr,
        couponCode: appliedCoupon?.code || '',
        discountPercent: appliedCoupon?.discountPercent || 0,
        txnId: created.txnId,
        environment: created.environment,
        paymentUrl: created.paymentUrl,
        status: 'pending',
        createdAt: new Date().toISOString(),
      });

      return res.status(201).json({
        status: true,
        data: {
          orderId: orderRecord.orderId,
          paymentUrl: orderRecord.paymentUrl,
          amountInr: orderRecord.expectedAmountInr,
          environment: orderRecord.environment,
          planName: orderRecord.planName,
        },
      });
    } catch (error) {
      return next(error);
    }
  });

  app.get('/api/billing/zapupi/order/:orderId', requireAuth, async (req, res, next) => {
    try {
      if (!authService) throw new ValidationError('Billing is unavailable when auth is disabled.', 400);
      const order = authService.getBillingOrder(req.params.orderId);
      if (!order) {
        throw new ValidationError('Payment order not found.', 404);
      }
      if (req.user.role !== 'admin' && order.userId !== req.user.id) {
        throw new ValidationError('You do not have permission to view this order.', 403);
      }

      if (order.status !== 'paid') {
        const zapCfg = authService.getZapUpiConfig();
        if (zapCfg.configured) {
          const check = await zapUpi.checkOrderStatus({ zapKey: zapCfg.zapKey, orderId: order.orderId }).catch(() => null);
          const paidAmt = check?.payAmount ?? check?.amount;
          const isPaid = check ? (check.isPaid !== undefined ? check.isPaid === true : check.status.toLowerCase() === 'success') : false;
          if (
            isPaid &&
            (paidAmt === null || paidAmt >= order.expectedAmountInr)
          ) {
            const paid = authService.markBillingOrderPaid(order.orderId, {
              txnId: check.txnId,
              utr: check.utr,
              paidAmount: check.amount ?? order.expectedAmountInr,
            });
            service?.alerts?.recordAlert?.({
              type: 'payment_success',
              severity: 'info',
              userId: order.userId,
              message: `@${order.username} paid ₹${order.expectedAmountInr} for ${order.planName} (Order ${order.orderId}${check.utr ? `, UTR ${check.utr}` : ''}).`,
            });
            sendPaymentReceiptWhatsApp(paid.order);
            return res.json({ status: true, data: { order: paid.order, user: paid.user } });
          }
        }
      }

      const freshUser = authService.resolveRequestUser(req);
      return res.json({ status: true, data: { order, user: freshUser } });
    } catch (error) {
      return next(error);
    }
  });

  app.post('/api/public/payments/bank-sms/:tenantId', async (req, res, next) => {
    try {
      const secret = req.headers['x-bank-sms-secret'] || req.body?.secret || '';
      const result = await service.handleBankSmsWebhook(req.params.tenantId, {
        secret,
        smsText: req.body?.sms || req.body?.text || req.body?.message || '',
        utr: req.body?.utr || '',
        amount: req.body?.amount ?? null,
        source: req.body?.source || '',
        packageName: req.body?.packageName || '',
      });
      return res.json({ status: true, data: result });
    } catch (error) {
      return next(error);
    }
  });

  app.post('/api/public/zapupi/customer-webhook/:tenantId', async (req, res) => {
    try {
      const zapCfg = authService?.getZapUpiConfig?.();
      if (zapCfg?.enforceWebhookIp && zapCfg?.allowedIp) {
        const clientIp = extractClientIp(req);
        if (clientIp !== zapCfg.allowedIp) {
          return res.status(403).json({
            status: false,
            error: `Webhook source IP ${clientIp || 'unknown'} is not authorized.`,
          });
        }
      }
      const body = req.body ?? {};
      const orderId = String(body.order_id || '').trim();
      if (!orderId) {
        return res.status(200).json({ status: 'ignored' });
      }
      const result = await service.handleCustomerZapUpiWebhook(req.params.tenantId, {
        orderId,
        status: String(body.status || '').trim(),
        txnId: String(body.txn_id || '').trim(),
        utr: String(body.utr || '').trim(),
        amount: body.amount,
      });
      return res.json({ status: true, data: result });
    } catch (err) {
      return res.status(err?.statusCode || 400).json({ status: false, error: err?.message || 'Webhook error' });
    }
  });

  app.post('/api/billing/zapupi/webhook', async (req, res) => {
    if (!authService) {
      return res.status(200).json({ status: 'ignored' });
    }
    const body = req.body ?? {};
    const orderId = String(body.order_id || '').trim();
    const webhookStatus = String(body.status || '').trim();
    const txnId = String(body.txn_id || '').trim();
    const utr = String(body.utr || '').trim();
    const environment = String(body.environment || '').trim().toLowerCase();
    const amountNum = body.amount !== undefined ? Number(body.amount) : null;

    if (!orderId) {
      return res.status(200).json({ status: 'ignored' });
    }

    const zapCfg = authService.getZapUpiConfig();
    if (zapCfg.enforceWebhookIp && zapCfg.allowedIp) {
      const clientIp = extractClientIp(req);
      if (clientIp !== zapCfg.allowedIp) {
        return res.status(403).json({
          status: false,
          error: `Webhook source IP ${clientIp || 'unknown'} is not authorized.`,
        });
      }
    }

    const order = authService.getBillingOrder(orderId);
    if (!order) {
      return res.status(200).json({ status: 'ignored' });
    }
    if (order.status === 'paid') {
      return res.status(200).json({ status: 'ok', alreadyProcessed: true });
    }

    if (webhookStatus.toLowerCase() !== 'success') {
      authService.saveBillingOrder({
        ...order,
        lastWebhookStatus: webhookStatus || 'Failed',
        updatedAt: new Date().toISOString(),
      });
      return res.status(200).json({ status: 'ok' });
    }

    if (amountNum !== null && (!Number.isFinite(amountNum) || amountNum < order.expectedAmountInr)) {
      return res.status(400).json({ status: false, error: 'Paid amount is less than expected plan price.' });
    }

    // In live mode, also confirm via ZapUPI order-status API
    const isTestOrder = order.environment === 'test';
    if (!isTestOrder && zapCfg.configured) {
      const verified = await zapUpi.checkOrderStatus({ zapKey: zapCfg.zapKey, orderId }).catch(() => null);
      const verifiedPaid = verified ? (verified.isPaid !== undefined ? verified.isPaid === true : verified.status.toLowerCase() === 'success') : false;
      if (!verifiedPaid) {
        return res.status(400).json({ status: false, error: 'Order status could not be verified with ZapUPI.' });
      }
      const verifiedAmt = verified.payAmount ?? verified.amount;
      if (verifiedAmt !== null && verifiedAmt < order.expectedAmountInr) {
        return res.status(400).json({ status: false, error: 'Verified order amount mismatch.' });
      }
    }

    const paid = authService.markBillingOrderPaid(orderId, {
      txnId,
      utr,
      paidAmount: amountNum ?? order.expectedAmountInr,
      environment: environment || order.environment,
    });

    if (paid && !paid.alreadyPaid) {
      service?.alerts?.recordAlert?.({
        type: 'payment_success',
        severity: 'info',
        userId: order.userId,
        message: `@${order.username} paid ₹${order.expectedAmountInr} via ZapUPI (${isTestOrder ? 'test' : 'live'}) for ${order.planName}${utr ? ` · UTR ${utr}` : ''}.`,
      });
      sendPaymentReceiptWhatsApp(paid.order);
    }

    return res.status(200).json({ status: 'ok', activated: true });
  });

  // Scoped tenant / workspace listing (only caller's workspaces for regular users; full fleet for admin)
  app.get('/api/sessions', requireAuth, (req, res) => {
    const rawList = service.listSessions();
    const byId = new Map(rawList.map((item) => [item.tenantId, item]));

    if (authService) {
      const visibleOwned =
        req.user.role === 'admin'
          ? Object.keys(authService.ensureStateShape().tenantOwners || {})
          : authService.listOwnedTenantIds(req.user);

      for (const tid of visibleOwned) {
        if (!byId.has(tid)) {
          const status = service.getStatus(tid);
          byId.set(tid, {
            tenantId: tid,
            status: status.status,
            phoneNumber: status.phoneNumber,
            name: status.name,
            aiEnabled: status.ai?.enabled ?? false,
            hasApiKey: status.ai?.hasApiKey ?? false,
            dailySent: status.pacing?.dailySent ?? 0,
            dailyCap: status.pacing?.dailyCap ?? 200,
            dailyImages: status.pacing?.dailyImages ?? 0,
            dailyImageCap: status.pacing?.dailyImageCap ?? 20,
          });
        }
      }
    }

    const enriched = [];
    for (const item of byId.values()) {
      if (authService && !authService.canAccessTenant(req.user, item.tenantId)) {
        continue;
      }
      enriched.push({
        ...item,
        ownerId: authService ? authService.getTenantOwnerId(item.tenantId) : 'owner',
        label: authService ? authService.getTenantLabel(item.tenantId) || item.tenantId : item.tenantId,
      });
    }

    enriched.sort((a, b) => a.tenantId.localeCompare(b.tenantId));
    res.json({ status: true, data: enriched });
  });

  // Self-service Workspace Management (Create, Rename, Delete)
  app.post('/api/tenants', requireAuth, (req, res, next) => {
    try {
      if (!authService) {
        const cleanId = sanitizeTenantId(req.body?.tenantId || `ws_${Date.now()}`);
        return res.status(201).json({ status: true, data: { tenantId: cleanId, label: cleanId, ownerId: 'owner' } });
      }
      const created = authService.createWorkspaceForUser(req.user, req.body ?? {});
      return res.status(201).json({ status: true, data: created });
    } catch (error) {
      return next(error);
    }
  });

  app.patch('/api/tenants/:tenantId', requireAuth, (req, res, next) => {
    try {
      const cleanId = sanitizeTenantId(req.params.tenantId);
      if (!authService) {
        return res.json({ status: true, data: { tenantId: cleanId, label: String(req.body?.label || cleanId) } });
      }
      const updated = authService.renameWorkspaceForUser(req.user, cleanId, req.body?.label);
      return res.json({ status: true, data: updated });
    } catch (error) {
      return next(error);
    }
  });

  app.delete('/api/tenants/:tenantId', requireAuth, async (req, res, next) => {
    try {
      const cleanId = sanitizeTenantId(req.params.tenantId);
      if (authService) {
        if (!authService.canAccessTenant(req.user, cleanId)) {
          return res.status(403).json({ status: false, error: 'You do not have permission to delete this workspace.' });
        }
        const owned = authService.listOwnedTenantIds(req.user);
        if (req.user.role !== 'admin' && owned.length <= 1 && owned.includes(cleanId)) {
          return res.status(400).json({
            status: false,
            error: 'Cannot delete your only remaining workspace. Create another workspace first.',
          });
        }
        authService.deleteWorkspaceOwnership(cleanId);
      }

      const deleted = await service.deleteTenant(cleanId);
      return res.json({ status: true, data: deleted });
    } catch (error) {
      return next(error);
    }
  });

  // Workspace Team Seats (Invite / List / Remove Agents)
  app.get('/api/tenants/:tenantId/seats', requireAuth, (req, res, next) => {
    try {
      const cleanId = sanitizeTenantId(req.params.tenantId);
      const data = authService ? authService.listTenantSeats(req.user, cleanId) : [];
      return res.json({ status: true, data });
    } catch (error) {
      return next(error);
    }
  });

  app.post('/api/tenants/:tenantId/seats', requireAuth, (req, res, next) => {
    try {
      if (!authService) throw new ValidationError('Team seats require authentication enabled.', 400);
      const cleanId = sanitizeTenantId(req.params.tenantId);
      const data = authService.addTenantSeat(req.user, cleanId, req.body ?? {});
      return res.status(201).json({ status: true, data });
    } catch (error) {
      return next(error);
    }
  });

  app.delete('/api/tenants/:tenantId/seats/:username', requireAuth, (req, res, next) => {
    try {
      if (!authService) throw new ValidationError('Team seats require authentication enabled.', 400);
      const cleanId = sanitizeTenantId(req.params.tenantId);
      const data = authService.removeTenantSeat(req.user, cleanId, req.params.username);
      return res.json({ status: true, data });
    } catch (error) {
      return next(error);
    }
  });

  // Administrator User Management & Quota Routes
  app.get('/api/admin/users', requireAuth, requireAdmin, (_req, res) => {
    if (!authService) {
      return res.json({ status: true, data: { signupEnabled: false, users: [], activeSessions: 0 } });
    }
    const fleet = service.listSessions();
    const fleetById = new Map(fleet.map((s) => [s.tenantId, s]));
    const users = authService.listUsers().map((u) => {
      let dailySent = 0;
      let dailyImages = 0;
      let connectedCount = 0;
      const workspaces = u.workspaces.map((ws) => {
        const s = fleetById.get(ws.tenantId);
        if (s) {
          dailySent += s.dailySent || 0;
          dailyImages += s.dailyImages || 0;
          if (s.status === 'CONNECTED') connectedCount += 1;
        }
        return {
          ...ws,
          status: s?.status || 'DISCONNECTED',
          phoneNumber: s?.phoneNumber || null,
          dailySent: s?.dailySent || 0,
        };
      });
      return {
        ...u,
        workspaces,
        connectedCount,
        dailySent,
        dailyImages,
      };
    });

    const activeSessions = fleet.filter((s) => s.status === 'CONNECTED').length;
    res.json({
      status: true,
      data: {
        signupEnabled: authService.isSignupEnabled(),
        maxActiveSessions: service.maxActiveSessions,
        totalWorkspaces: fleet.length,
        activeSessions,
        users,
      },
    });
  });

  app.post('/api/admin/users', requireAuth, requireAdmin, (req, res, next) => {
    try {
      if (!authService) throw new ValidationError('Auth service disabled', 400);
      const { username, password, displayName, planId, maxTenants, dailyMessageCap, dailyImageCap, allowSharedAiKey } =
        req.body ?? {};
      const created = authService.adminCreateUser({
        username,
        password,
        displayName,
        quotas: { planId, maxTenants, dailyMessageCap, dailyImageCap, allowSharedAiKey },
      });
      return res.status(201).json({ status: true, data: created });
    } catch (error) {
      return next(error);
    }
  });

  app.patch('/api/admin/users/:userId', requireAuth, requireAdmin, async (req, res, next) => {
    try {
      if (!authService) throw new ValidationError('Auth service disabled', 400);
      const updated = authService.adminUpdateUser(req.params.userId, req.body ?? {});
      if (updated.suspended) {
        const ownedIds = authService.listOwnedTenantIds(updated);
        for (const tid of ownedIds) {
          await service.disconnect(tid, false).catch(() => {});
        }
      }
      return res.json({ status: true, data: updated });
    } catch (error) {
      return next(error);
    }
  });

  app.delete('/api/admin/users/:userId', requireAuth, requireAdmin, async (req, res, next) => {
    try {
      if (!authService) throw new ValidationError('Auth service disabled', 400);
      const result = authService.adminDeleteUser(req.params.userId);
      for (const tid of result.removedTenantIds) {
        await service.deleteTenant(tid).catch(() => {});
      }
      return res.json({ status: true, data: result });
    } catch (error) {
      return next(error);
    }
  });

  app.patch('/api/admin/settings', requireAuth, requireAdmin, (req, res, next) => {
    try {
      if (!authService) throw new ValidationError('Auth service disabled', 400);
      let result = { signupEnabled: authService.isSignupEnabled(), ...authService.getAnalyticsConfig() };
      if (typeof req.body?.signupEnabled === 'boolean') {
        result = { ...result, ...authService.setSignupEnabled(req.body.signupEnabled) };
      }
      if (req.body?.metaPixelId !== undefined || req.body?.gaMeasurementId !== undefined) {
        result = {
          ...result,
          ...authService.updateAnalyticsConfig({
            metaPixelId: req.body.metaPixelId,
            gaMeasurementId: req.body.gaMeasurementId,
          }),
        };
      }
      return res.json({ status: true, data: result });
    } catch (error) {
      return next(error);
    }
  });

  app.get('/api/admin/alerts', requireAuth, requireAdmin, (_req, res) => {
    const alerts = service?.alerts?.listAlerts?.(40) ?? [];
    res.json({
      status: true,
      data: {
        alerts,
        runtime: {
          uptimeSec: Math.round(process.uptime()),
          memoryRssMb: Math.round(process.memoryUsage().rss / 1048576),
          postgresAuth: Boolean(service?.pgAuthPool),
          keepAliveConfigured: Boolean(String(process.env.KEEP_ALIVE_URL || '').trim()),
        },
      },
    });
  });

  app.delete('/api/admin/alerts', requireAuth, requireAdmin, (_req, res) => {
    res.json({ status: true, data: service?.alerts?.clearAlerts?.() ?? { cleared: true } });
  });

  app.post('/api/billing/validate-coupon', requireAuth, (req, res, next) => {
    try {
      if (!authService) throw new ValidationError('Billing is unavailable when auth is disabled.', 400);
      const planId = String(req.body?.planId || '').trim();
      const plan = authService.listPlans().find((p) => p.id === planId) || { priceInr: 79 };
      const result = authService.applyCoupon(req.body?.code, plan.priceInr);
      return res.json({ status: true, data: result });
    } catch (error) {
      return next(error);
    }
  });

  app.get('/api/admin/coupons', requireAuth, requireAdmin, (_req, res) => {
    res.json({ status: true, data: authService ? authService.listCoupons() : [] });
  });

  app.post('/api/admin/coupons', requireAuth, requireAdmin, (req, res, next) => {
    try {
      if (!authService) throw new ValidationError('Auth service disabled', 400);
      const created = authService.upsertCoupon(req.body ?? {});
      return res.status(201).json({ status: true, data: created });
    } catch (error) {
      return next(error);
    }
  });

  app.delete('/api/admin/coupons/:code', requireAuth, requireAdmin, (req, res, next) => {
    try {
      if (!authService) throw new ValidationError('Auth service disabled', 400);
      return res.json({ status: true, data: authService.deleteCoupon(req.params.code) });
    } catch (error) {
      return next(error);
    }
  });

  app.get('/api/admin/billing', requireAuth, requireAdmin, (_req, res) => {
    if (!authService) {
      return res.json({ status: true, data: { configured: false, orders: [] } });
    }
    const zap = authService.getZapUpiConfig();
    return res.json({
      status: true,
      data: {
        configured: zap.configured,
        zapKeyMasked: zap.zapKeyMasked,
        allowedIp: zap.allowedIp,
        enforceWebhookIp: zap.enforceWebhookIp,
        orders: authService.listBillingOrders(30),
        summary: authService.getAdminAnalyticsSummary(),
      },
    });
  });

  app.patch('/api/admin/billing', requireAuth, requireAdmin, (req, res, next) => {
    try {
      if (!authService) throw new ValidationError('Auth service disabled', 400);
      const updated = authService.updateZapUpiConfig(req.body ?? {});
      return res.json({
        status: true,
        data: {
          configured: updated.configured,
          zapKeyMasked: updated.zapKeyMasked,
          allowedIp: updated.allowedIp,
          enforceWebhookIp: updated.enforceWebhookIp,
        },
      });
    } catch (error) {
      return next(error);
    }
  });

  app.use('/api/whatsapp', requireAuth, tenantGuard, createWhatsAppRouter(service));

  // Public Developer REST API v1 authenticated via Workspace API Key (Bearer wh_...)
  const requireWorkspaceApiKey = (req, res, next) => {
    const authHeader = String(req.headers.authorization || '');
    const bearer = authHeader.toLowerCase().startsWith('bearer ') ? authHeader.slice(7).trim() : '';
    const apiKey = bearer || String(req.headers['x-api-key'] || '').trim();
    const resolvedTenant = service?.webhooks?.resolveTenantByApiKey?.(apiKey);
    if (!resolvedTenant) {
      return res.status(401).json({ status: false, error: 'Invalid or missing workspace API key.' });
    }
    if (authService) {
      const quota = authService.getQuotaForTenant(resolvedTenant);
      if (quota?.suspended) {
        return res.status(403).json({ status: false, error: 'Workspace is suspended by administrator.' });
      }
    }
    req.tenantId = resolvedTenant;
    return next();
  };

  app.get('/api/v1/status', requireWorkspaceApiKey, (req, res) => {
    const s = service.getStatus(req.tenantId);
    res.json({
      status: true,
      data: {
        tenantId: s.tenantId,
        status: s.status,
        phoneNumber: s.phoneNumber,
        name: s.name,
        pacing: s.pacing,
      },
    });
  });

  app.post('/api/v1/send', requireWorkspaceApiKey, async (req, res, next) => {
    try {
      const { phone, message, attachments, skipQuietHours } = req.body ?? {};
      const result = await service.sendMessage(req.tenantId, {
        phone,
        message,
        attachments,
        skipQuietHours: skipQuietHours === true,
      });
      return res.json({ status: true, data: result });
    } catch (error) {
      return next(error);
    }
  });

  app.get('/api/v1/contacts', requireWorkspaceApiKey, (req, res) => {
    res.json({ status: true, data: service.getChatDashboard(req.tenantId).contacts });
  });

  app.post('/api/v1/leads/capture', requireWorkspaceApiKey, async (req, res, next) => {
    try {
      const result = await service.captureInboundLead(req.tenantId, req.body ?? {});
      return res.status(201).json({ status: true, data: result });
    } catch (error) {
      return next(error);
    }
  });

  const desktopHtml = options.desktopHtmlOverride;
  const frontendDist = options.frontendDistOverride || path.join(process.cwd(), 'frontend', 'dist');
  if (desktopHtml && fs.existsSync(desktopHtml)) {
    app.get(/^\/(?!api|socket\.io|\.well-known).*/, (_req, res) => {
      res.setHeader('Cache-Control', 'no-cache');
      res.sendFile(desktopHtml);
    });
  } else if (fs.existsSync(frontendDist)) {
    app.use(
      '/assets',
      express.static(path.join(frontendDist, 'assets'), {
        maxAge: '365d',
        immutable: true,
      })
    );
    const setHtmlHeaders = (res) => {
      res.setHeader('Cache-Control', 'no-cache');
      res.setHeader(
        'Content-Security-Policy',
        "default-src 'self'; script-src 'self' 'unsafe-inline' https://www.googletagmanager.com https://www.google-analytics.com https://pagead2.googlesyndication.com https://*.googlesyndication.com https://*.adtrafficquality.google https://connect.facebook.net; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' data: https://fonts.gstatic.com; img-src 'self' data: blob: https:; media-src 'self' data: blob: https:; connect-src 'self' ws: wss: https:; frame-src 'self' https://googleads.g.doubleclick.net https://tpc.googlesyndication.com https://*.adtrafficquality.google; object-src 'none'; base-uri 'self'"
      );
    };
    app.use(
      express.static(frontendDist, {
        setHeaders: (res, filePath) => {
          if (filePath.endsWith('index.html')) {
            setHtmlHeaders(res);
          }
        },
      })
    );
    app.get(/^\/(?!api|socket\.io|\.well-known).*/, (_req, res) => {
      setHtmlHeaders(res);
      res.sendFile(path.join(frontendDist, 'index.html'));
    });
  }

  // Centralized error handler
  app.use((err, _req, res, _next) => {
    const statusCode = err?.statusCode || 500;
    res.status(statusCode).json({
      status: false,
      error: err?.message || 'Internal server error',
    });
  });

  return app;
};
