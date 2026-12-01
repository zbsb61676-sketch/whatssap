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
import { OrderLookupService, extractOrderQueryId } from '../src/services/order.service.js';
import { WhatsAppService } from '../src/services/whatsapp.service.js';

function createTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'wa-booking-order-test-'));
}

test('Appointment booking slots and E-Commerce order lookup work end-to-end', async (t) => {
  const baseDir = createTempDir();
  const authService = new OwnerAuthService({
    sessionsBaseDir: baseDir,
    envPassword: '',
    envSecret: '',
  });

  const orders = new OrderLookupService({
    skipSsrfCheck: true,
    fetchFn: async (url) => {
      assert.match(url, /1042/);
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ id: '1042', status: 'Shipped', tracking_number: 'TRK-9988', eta: 'Tomorrow' }),
      };
    },
  });

  const sent = [];
  let sock;
  const service = new WhatsAppService({
    sessionsBaseDir: baseDir,
    orders,
    emitToTenant: () => {},
    disableReminderScheduler: true,
    pacer: new MessagePacer({ minDelayMs: 0, maxDelayMs: 0, enforceQuietHours: false, sleepFn: async () => {} }),
    makeWASocket: () => {
      sock = new EventEmitter();
      sock.ev = new EventEmitter();
      sock.user = { id: '919999000044:1@s.whatsapp.net' };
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
      body: JSON.stringify({ username: 'shop_user', displayName: 'Shop User', password: 'password123' }),
    })
  ).json();
  const token = reg.data.token;
  const tenantId = reg.data.defaultTenantId;

  // 1. Booking config, slot creation, conflict guard, and cancellation
  const cfgRes = await fetch(`${baseUrl}/api/whatsapp/bookings/config`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}`, 'x-tenant-id': tenantId },
    body: JSON.stringify({ enabled: true, bookingTitle: 'Product Demo', slotDurationMin: 30, workStartHour: 10, workEndHour: 12 }),
  });
  assert.equal(cfgRes.status, 200);

  const bkRes = await fetch(`${baseUrl}/api/whatsapp/bookings`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}`, 'x-tenant-id': tenantId },
    body: JSON.stringify({ targetJid: '919888111222@s.whatsapp.net', contactName: 'Meera', date: '2026-12-10', time: '10:30' }),
  });
  assert.equal(bkRes.status, 201);
  const bkJson = await bkRes.json();

  // Conflict check
  const conflictRes = await fetch(`${baseUrl}/api/whatsapp/bookings`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}`, 'x-tenant-id': tenantId },
    body: JSON.stringify({ targetJid: '919888111222@s.whatsapp.net', contactName: 'Other', date: '2026-12-10', time: '10:30' }),
  });
  assert.equal(conflictRes.status, 400);

  const overview = await (
    await fetch(`${baseUrl}/api/whatsapp/bookings?date=2026-12-10`, {
      headers: { Authorization: `Bearer ${token}`, 'x-tenant-id': tenantId },
    })
  ).json();
  assert.equal(overview.data.bookings.length, 1);
  assert.ok(!overview.data.availableToday.includes('10:30'));

  await fetch(`${baseUrl}/api/whatsapp/bookings/${bkJson.data.id}`, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${token}`, 'x-tenant-id': tenantId },
  });

  // 2. Order query extraction + live order lookup API test
  assert.equal(extractOrderQueryId('Where is my order #1042?'), '1042');

  await fetch(`${baseUrl}/api/whatsapp/ai-config`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}`, 'x-tenant-id': tenantId },
    body: JSON.stringify({
      orderLookupEnabled: true,
      orderLookupUrl: 'https://store.example.com/orders?id={{order_id}}',
    }),
  });

  const lookupRes = await fetch(`${baseUrl}/api/whatsapp/order-lookup/test`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}`, 'x-tenant-id': tenantId },
    body: JSON.stringify({ orderId: '1042' }),
  });
  const lookupJson = await lookupRes.json();
  assert.equal(lookupRes.status, 200);
  assert.match(lookupJson.data.summary, /Shipped/);
  assert.match(lookupJson.data.summary, /TRK-9988/);
});
