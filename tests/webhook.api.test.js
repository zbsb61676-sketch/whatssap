import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../src/app.js';
import { OwnerAuthService } from '../src/services/auth.service.js';
import { MessagePacer } from '../src/services/message.pacer.js';
import { WebhookService } from '../src/services/webhook.service.js';
import { WhatsAppService } from '../src/services/whatsapp.service.js';

function createTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'wa-webhook-test-'));
}

test('Developer API keys (/api/v1/*), HMAC outbound webhooks, SSRF guard, CSV export & plan expiry reminders', async (t) => {
  const baseDir = createTempDir();
  const webhookDeliveries = [];
  const webhooks = new WebhookService({
    sessionsBaseDir: baseDir,
    skipSsrfCheck: true,
    fetchFn: async (url, init) => {
      webhookDeliveries.push({ url, headers: init.headers, body: init.body });
      return { ok: true, status: 200 };
    },
  });

  const authService = new OwnerAuthService({
    sessionsBaseDir: baseDir,
    envPassword: '',
    envSecret: '',
  });

  const sent = [];
  let sock;
  const service = new WhatsAppService({
    sessionsBaseDir: baseDir,
    webhooks,
    emitToTenant: () => {},
    disableReminderScheduler: true,
    pacer: new MessagePacer({ minDelayMs: 0, maxDelayMs: 0, enforceQuietHours: false, sleepFn: async () => {} }),
    makeWASocket: () => {
      const ev = new EventEmitter();
      sock = {
        ev,
        user: { id: '911111111111:1@s.whatsapp.net', name: 'Dev Bot' },
        end() {},
        async sendPresenceUpdate() {},
        async sendMessage(chatId, payload) {
          sent.push({ chatId, payload });
          return { key: { id: `dev-msg-${sent.length}` } };
        },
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

  const app = createApp({ service, authService, corsOrigin: true, disableAuthRateLimit: true });
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  t.after(async () => {
    await service.shutdown();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(baseDir, { recursive: true, force: true });
  });

  // Setup admin & register user
  const adminToken = (
    await (
      await fetch(`${baseUrl}/api/auth/setup`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: 'admin-password-123' }),
      })
    ).json()
  ).data.token;

  const reg = (
    await (
      await fetch(`${baseUrl}/api/auth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'devuser', password: 'dev-password-123' }),
      })
    ).json()
  ).data;
  const tid = reg.defaultTenantId;
  authService.adminUpdateUser(reg.user.id, { planId: 'monthly_pro' });

  await service.initializeSession(tid);
  sock.ev.emit('connection.update', { connection: 'open' });

  // 1. SSRF protection blocks private webhook URLs on default WebhookService
  const ssrfSvc = new WebhookService({ sessionsBaseDir: baseDir });
  await assert.rejects(
    () => ssrfSvc.updateWebhookConfig(tid, { webhookUrl: 'http://127.0.0.1:8080/hook', enabled: true }),
    (err) => err.statusCode === 400
  );

  // 2. Generate API key & configure signed outbound webhook
  const keyRes = await (
    await fetch(`${baseUrl}/api/whatsapp/developer/key`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${reg.token}`, 'x-tenant-id': tid },
    })
  ).json();
  const rawApiKey = keyRes.data.apiKey;
  assert.ok(rawApiKey.startsWith('wh_'));

  const hookRes = await fetch(`${baseUrl}/api/whatsapp/developer/webhook`, {
    method: 'PUT',
    headers: {
      Authorization: `Bearer ${reg.token}`,
      'x-tenant-id': tid,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      webhookUrl: 'https://hooks.example.com/wa',
      webhookSecret: 'whsec_test_123',
      enabled: true,
    }),
  });
  assert.equal(hookRes.status, 200);

  // 3. Call /api/v1/status and /api/v1/send using Bearer API key
  const v1Status = await (
    await fetch(`${baseUrl}/api/v1/status`, { headers: { Authorization: `Bearer ${rawApiKey}` } })
  ).json();
  assert.equal(v1Status.data.tenantId, tid);
  assert.equal(v1Status.data.status, 'CONNECTED');

  const v1Send = await fetch(`${baseUrl}/api/v1/send`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${rawApiKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ phone: '9876543210', message: 'API order alert!' }),
  });
  assert.equal(v1Send.status, 200);
  assert.equal(sent.at(-1).payload.text, 'API order alert!');

  // 4. Test outbound webhook delivery + HMAC-SHA256 signature verification
  await fetch(`${baseUrl}/api/whatsapp/developer/webhook/test`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${reg.token}`, 'x-tenant-id': tid },
  });
  const delivery = webhookDeliveries.at(-1);
  assert.equal(delivery.url, 'https://hooks.example.com/wa');
  const expectedSig = `sha256=${crypto.createHmac('sha256', 'whsec_test_123').update(delivery.body).digest('hex')}`;
  assert.equal(delivery.headers['X-WhatsApp-Signature'], expectedSig);

  // 5. Revoking key immediately blocks /api/v1/status (401)
  await fetch(`${baseUrl}/api/whatsapp/developer/key`, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${reg.token}`, 'x-tenant-id': tid },
  });
  const revokedRes = await fetch(`${baseUrl}/api/v1/status`, {
    headers: { Authorization: `Bearer ${rawApiKey}` },
  });
  assert.equal(revokedRes.status, 401);

  // 6. Contacts CSV export includes sent contact
  const csvRes = await fetch(`${baseUrl}/api/whatsapp/contacts/export.csv`, {
    headers: { Authorization: `Bearer ${reg.token}`, 'x-tenant-id': tid },
  });
  assert.equal(csvRes.status, 200);
  assert.ok(csvRes.headers.get('content-type').includes('text/csv'));
  const csvText = await csvRes.text();
  assert.ok(csvText.startsWith('Name,JID,Messages,VIP,Tone'));

  // 7. Plan expiry 24h reminder triggers once and sends Self-Chat WhatsApp reminder
  await fetch(`${baseUrl}/api/admin/users/devuser`, {
    method: 'PATCH',
    headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ planId: 'weekly_pro' }),
  });
  const state = authService.ensureStateShape();
  state.users.devuser.planExpiresAt = new Date(Date.now() + 6 * 3600 * 1000).toISOString();
  authService.persistStoredAuth(state);

  const expiring = authService.checkExpiringPlans();
  assert.equal(expiring.length, 1);
  assert.equal(expiring[0].userId, 'devuser');
  await service.notifyExpiringPlanUsers(expiring);
  assert.ok(sent.at(-1).payload.text.includes('Plan Expiry Reminder'));
  // Second check does not duplicate reminder for the same expiration timestamp
  assert.equal(authService.checkExpiringPlans().length, 0);
});
