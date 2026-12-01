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
import { NemotronService } from '../src/services/nemotron.service.js';
import { WhatsAppService } from '../src/services/whatsapp.service.js';

function createTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'wa-ops-test-'));
}

test('AI Simulator, STOP opt-out, urgent sentiment alert, PDF invoice, and workspace backup/restore work end-to-end', async (t) => {
  const baseDir = createTempDir();
  const authService = new OwnerAuthService({
    sessionsBaseDir: baseDir,
    envPassword: '',
    envSecret: '',
  });

  const nemotron = new NemotronService({
    sessionsBaseDir: baseDir,
    fetchFn: async () => ({
      ok: true,
      status: 200,
      json: async () => ({ choices: [{ message: { content: 'Simulated AI reply!' } }] }),
      text: async () => JSON.stringify({ choices: [{ message: { content: 'Simulated AI reply!' } }] }),
    }),
  });

  const sent = [];
  let sock;
  const service = new WhatsAppService({
    sessionsBaseDir: baseDir,
    nemotron,
    emitToTenant: () => {},
    disableReminderScheduler: true,
    pacer: new MessagePacer({ minDelayMs: 0, maxDelayMs: 0, enforceQuietHours: false, sleepFn: async () => {} }),
    makeWASocket: () => {
      sock = new EventEmitter();
      sock.ev = new EventEmitter();
      sock.user = { id: '919999000066:1@s.whatsapp.net' };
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
      body: JSON.stringify({ username: 'ops_user', displayName: 'Ops User', password: 'password123' }),
    })
  ).json();
  const token = reg.data.token;
  const userId = reg.data.user.id;
  const tenantId = reg.data.defaultTenantId;

  await fetch(`${baseUrl}/api/whatsapp/connect`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}`, 'x-tenant-id': tenantId },
    body: JSON.stringify({ method: 'qr' }),
  });
  sock.ev.emit('connection.update', { connection: 'open' });

  // 1. STOP opt-out & START re-subscribe via incoming DM
  const stopRes = await service.handleIncomingMessage(tenantId, {
    key: { id: 'dm-stop', fromMe: false, remoteJid: '919888000111@s.whatsapp.net' },
    pushName: 'Karan',
    message: { conversation: 'STOP' },
  });
  assert.equal(stopRes.reason, 'opted_out_confirmed');
  assert.equal(nemotron.isOptedOut(tenantId, '919888000111@s.whatsapp.net'), true);

  const startRes = await service.handleIncomingMessage(tenantId, {
    key: { id: 'dm-start', fromMe: false, remoteJid: '919888000111@s.whatsapp.net' },
    pushName: 'Karan',
    message: { conversation: 'START' },
  });
  assert.equal(startRes.reason, 'opted_in_confirmed');
  assert.equal(nemotron.isOptedOut(tenantId, '919888000111@s.whatsapp.net'), false);

  // 2. Urgent sentiment detection + alert
  await service.handleIncomingMessage(tenantId, {
    key: { id: 'dm-urg', fromMe: false, remoteJid: '919888000222@s.whatsapp.net' },
    pushName: 'Neha',
    message: { conversation: 'This product is broken, I want a refund!' },
  });
  const contacts = service.listContacts(tenantId).contacts;
  const neha = contacts.find((c) => c.jid === '919888000222@s.whatsapp.net');
  assert.equal(neha?.urgentFlag, true);
  assert.ok(service.alerts.listAlerts().some((a) => a.type === 'urgent_dm'));

  // 3. AI Reply Simulator (dry-run without sending WhatsApp message)
  await fetch(`${baseUrl}/api/whatsapp/ai-config`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}`, 'x-tenant-id': tenantId },
    body: JSON.stringify({ apiKey: 'nvapi-test-key' }),
  });
  const sentBeforeSim = sent.length;
  const simRes = await fetch(`${baseUrl}/api/whatsapp/ai-simulate`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}`, 'x-tenant-id': tenantId },
    body: JSON.stringify({ message: 'What is the pricing and refund policy?' }),
  });
  const simJson = await simRes.json();
  assert.equal(simRes.status, 200);
  assert.equal(simJson.data.replyText, 'Simulated AI reply!');
  assert.equal(simJson.data.urgentKeyword, 'refund');
  assert.equal(sent.length, sentBeforeSim);

  // 4. Downloadable GST / PDF Invoice for paid order
  authService.saveBillingOrder({
    orderId: 'ORD_INV_1',
    userId,
    username: 'ops_user',
    planId: 'monthly_pro',
    planName: 'Monthly Pro',
    expectedAmountInr: 499,
    paidAmount: 499,
    status: 'paid',
    utr: 'UTR999111',
  });
  const invRes = await fetch(`${baseUrl}/api/billing/orders/ORD_INV_1/invoice`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  assert.equal(invRes.status, 200);
  assert.match(invRes.headers.get('content-type') || '', /application\/pdf/);
  const pdfText = await invRes.text();
  assert.ok(pdfText.startsWith('%PDF-1.4'));
  assert.match(pdfText, /ORD_INV_1/);

  // 5. Workspace Backup & Restore into a cloned workspace
  await fetch(`${baseUrl}/api/whatsapp/templates`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}`, 'x-tenant-id': tenantId },
    body: JSON.stringify({ name: 'Intro', body: 'Hello from backup!' }),
  });
  const backupJson = await (
    await fetch(`${baseUrl}/api/whatsapp/backup`, {
      headers: { Authorization: `Bearer ${token}`, 'x-tenant-id': tenantId },
    })
  ).json();
  assert.equal(backupJson.data.templates.length, 1);

  const ws2 = await (
    await fetch(`${baseUrl}/api/tenants`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ label: 'Cloned' }),
    })
  ).json();
  const restoreRes = await fetch(`${baseUrl}/api/whatsapp/restore`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}`, 'x-tenant-id': ws2.data.tenantId },
    body: JSON.stringify(backupJson.data),
  });
  const restoreJson = await restoreRes.json();
  assert.equal(restoreRes.status, 200);
  assert.equal(restoreJson.data.counts.templates, 1);
});
