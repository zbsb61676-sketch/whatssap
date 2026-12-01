import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../src/app.js';
import { OwnerAuthService } from '../src/services/auth.service.js';
import { MessagePacer } from '../src/services/message.pacer.js';
import { WhatsAppService } from '../src/services/whatsapp.service.js';

function createTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'wa-cat-digest-test-'));
}

test('Product catalog, business hours check, and Morning Digest work end-to-end', async (t) => {
  const baseDir = createTempDir();
  const authService = new OwnerAuthService({
    sessionsBaseDir: baseDir,
    envPassword: '',
    envSecret: '',
  });

  const sent = [];
  let sock;
  const service = new WhatsAppService({
    sessionsBaseDir: baseDir,
    emitToTenant: () => {},
    disableReminderScheduler: true,
    pacer: new MessagePacer({ minDelayMs: 0, maxDelayMs: 0, enforceQuietHours: false, sleepFn: async () => {} }),
    makeWASocket: () => {
      sock = new EventEmitter();
      sock.ev = new EventEmitter();
      sock.user = { id: '919999000055:1@s.whatsapp.net' };
      sock.end = () => {};
      sock.sendPresenceUpdate = async () => {};
      sock.sendMessage = async (jid, payload) => {
        sent.push({ jid, payload });
        return { key: { id: `m_${sent.length}` } };
      };
      return sock;
    },
    useMultiFileAuthState: async (dir) => {
      fs.mkdirSync(dir, { recursive: true });
      return { state: { creds: {}, keys: {} }, saveCreds: async () => {} };
    },
    makeCacheableSignalKeyStore: (k) => k,
    fetchLatestWaWebVersion: async () => ({ version: [2, 3000, 1], isLatest: true }),
    Browsers: { macOS: (b) => ['Mac OS', b, '14.0'] },
    DisconnectReason: { loggedOut: 401, restartRequired: 515 },
  });

  const app = createApp({ service, authService, disableAuthRateLimit: true });
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(baseDir, { recursive: true, force: true });
  });

  await fetch(`${baseUrl}/api/auth/setup`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password: 'adminpassword' }),
  });

  const reg = await (
    await fetch(`${baseUrl}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'biz_cat', displayName: 'Biz Cat', password: 'password123' }),
    })
  ).json();
  const token = reg.data.token;
  const tenantId = reg.data.defaultTenantId;

  await fetch(`${baseUrl}/api/whatsapp/connect`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}`, 'x-tenant-id': tenantId },
    body: JSON.stringify({ method: 'qr' }),
  });
  sock.ev.emit('connection.update', { connection: 'open' });

  // 1. Product Catalog CRUD + prompt context
  const pRes = await fetch(`${baseUrl}/api/whatsapp/catalog`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}`, 'x-tenant-id': tenantId },
    body: JSON.stringify({ name: 'Pro Plan', price: '₹499', description: '30-day access', buyUrl: 'https://pay.example.com/pro' }),
  });
  assert.equal(pRes.status, 201);
  const pJson = await pRes.json();

  const ctx = service.catalog.buildCatalogContext(tenantId);
  assert.match(ctx, /Pro Plan \(₹499\)/);
  assert.match(ctx, /https:\/\/pay\.example\.com\/pro/);

  // 2. Business hours check (10:00 IST open vs 22:00 IST closed)
  const cfg = { businessHoursEnabled: true, businessStartHour: 9, businessEndHour: 19 };
  const ist10AmUtc = Date.UTC(2026, 11, 1, 4, 30, 0); // 10:00 IST (+05:30)
  const ist10PmUtc = Date.UTC(2026, 11, 1, 16, 30, 0); // 22:00 IST (+05:30)
  assert.equal(service.isWithinBusinessHours(cfg, ist10AmUtc), true);
  assert.equal(service.isWithinBusinessHours(cfg, ist10PmUtc), false);

  // 3. Morning Digest send
  const digRes = await fetch(`${baseUrl}/api/whatsapp/digest/send`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}`, 'x-tenant-id': tenantId },
    body: JSON.stringify({ phone: '9876599900' }),
  });
  assert.equal(digRes.status, 200);
  assert.match(sent.at(-1).payload.text, /Daily Business Digest/);

  const delRes = await fetch(`${baseUrl}/api/whatsapp/catalog/${pJson.data.id}`, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${token}`, 'x-tenant-id': tenantId },
  });
  assert.equal(delRes.status, 200);
});
