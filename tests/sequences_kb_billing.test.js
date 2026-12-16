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
  return fs.mkdtempSync(path.join(os.tmpdir(), 'wa-seq-kb-test-'));
}

test('Multi-step drip sequences, template attachments PATCH, KB importer, and billing orders work end-to-end', async (t) => {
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
      sock.user = { id: '919999000033:1@s.whatsapp.net' };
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
      body: JSON.stringify({ username: 'seq_user', displayName: 'Seq User', password: 'password123' }),
    })
  ).json();
  const token = reg.data.token;
  const tenantId = reg.data.defaultTenantId;
  authService.adminUpdateUser(reg.data.user.id, { planId: 'monthly_pro' });

  await fetch(`${baseUrl}/api/whatsapp/connect`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}`, 'x-tenant-id': tenantId },
    body: JSON.stringify({ method: 'qr' }),
  });
  sock.ev.emit('connection.update', { connection: 'open' });

  // 1. Template with attachments + PATCH update
  const tplRes = await (
    await fetch(`${baseUrl}/api/whatsapp/templates`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}`, 'x-tenant-id': tenantId },
      body: JSON.stringify({
        name: 'Brochure',
        body: 'Here is our catalog!',
        attachments: [{ url: 'https://example.com/catalog.pdf', name: 'catalog.pdf' }],
      }),
    })
  ).json();
  assert.equal(tplRes.data.attachments.length, 1);

  const patchRes = await (
    await fetch(`${baseUrl}/api/whatsapp/templates/${tplRes.data.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}`, 'x-tenant-id': tenantId },
      body: JSON.stringify({ body: 'Updated catalog text!' }),
    })
  ).json();
  assert.equal(patchRes.data.body, 'Updated catalog text!');

  // 2. Knowledge Base TXT file importer
  const kbContent = Buffer.from('Store hours: 9 AM to 8 PM IST. Free shipping over ₹999.').toString('base64');
  const kbRes = await fetch(`${baseUrl}/api/whatsapp/ai-knowledge/import`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}`, 'x-tenant-id': tenantId },
    body: JSON.stringify({ mode: 'file', fileName: 'faq.txt', contentBase64: kbContent, append: true }),
  });
  const kbJson = await kbRes.json();
  assert.equal(kbRes.status, 200);
  assert.match(kbJson.data.knowledgeBase, /Free shipping over ₹999/);

  // 3. Multi-Step Drip Sequence: create -> auto-enroll via lead capture -> step 1 -> pause on reply
  const seqRes = await fetch(`${baseUrl}/api/whatsapp/sequences`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}`, 'x-tenant-id': tenantId },
    body: JSON.stringify({
      name: 'New Lead Journey',
      triggerStage: 'new',
      stopOnReply: true,
      steps: [
        { delayMinutes: 0, message: 'Hello {{name}}, welcome!' },
        { delayMinutes: 60, message: 'Need help picking a plan, {{name}}?' },
      ],
    }),
  });
  assert.equal(seqRes.status, 201);

  const keyJson = await (
    await fetch(`${baseUrl}/api/whatsapp/developer/key`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'x-tenant-id': tenantId },
    })
  ).json();

  await fetch(`${baseUrl}/api/v1/leads/capture`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${keyJson.data.apiKey}` },
    body: JSON.stringify({ phone: '9876511122', name: 'Kabir', stage: 'new' }),
  });

  // Process step 1 (due immediately)
  const step1 = await service.sequences.processDueEnrollments(Date.now() + 1000);
  assert.equal(step1.length, 1);
  assert.equal(sent.at(-1).payload.text, 'Hello Kabir, welcome!');

  // Pause on customer reply before step 2 is due
  const pausedCount = service.sequences.pauseOnReply(tenantId, '919876511122@s.whatsapp.net');
  assert.equal(pausedCount, 1);
  const step2 = await service.sequences.processDueEnrollments(Date.now() + 2 * 60 * 60 * 1000);
  assert.equal(step2.length, 0);

  // 4. Billing orders endpoint
  const ordersRes = await fetch(`${baseUrl}/api/billing/orders`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  assert.equal(ordersRes.status, 200);
  const ordersJson = await ordersRes.json();
  assert.ok(Array.isArray(ordersJson.data));
});
