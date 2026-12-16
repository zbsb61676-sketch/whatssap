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
import { WebhookService } from '../src/services/webhook.service.js';
import { WhatsAppService } from '../src/services/whatsapp.service.js';

function createTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'wa-all-features-test-'));
}

test('Templates, AI auto-qualification, lead funnel, inbound lead webhook, and team seats work end-to-end', async (t) => {
  const baseDir = createTempDir();
  const webhookEvents = [];
  const webhooks = new WebhookService({
    sessionsBaseDir: baseDir,
    skipSsrfCheck: true,
    fetchFn: async (url, init) => {
      webhookEvents.push({ url, body: JSON.parse(init.body) });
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
      sock = new EventEmitter();
      sock.ev = new EventEmitter();
      sock.user = { id: '919999000022:1@s.whatsapp.net' };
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

  // Setup owner + register owner_biz + teammate agent_one
  await fetch(`${baseUrl}/api/auth/setup`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password: 'adminpassword' }),
  });

  const regOwner = await (
    await fetch(`${baseUrl}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'owner_biz', displayName: 'Biz Owner', password: 'password123' }),
    })
  ).json();
  const ownerToken = regOwner.data.token;
  const tenantId = regOwner.data.defaultTenantId;
  authService.adminUpdateUser(regOwner.data.user.id, { planId: 'monthly_pro' });

  const regAgent = await (
    await fetch(`${baseUrl}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'agent_one', displayName: 'Agent One', password: 'password123' }),
    })
  ).json();
  const agentToken = regAgent.data.token;

  // Connect owner workspace
  await fetch(`${baseUrl}/api/whatsapp/connect`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ownerToken}`, 'x-tenant-id': tenantId },
    body: JSON.stringify({ method: 'qr' }),
  });
  sock.ev.emit('connection.update', { connection: 'open' });

  // 1. Reusable Templates CRUD
  const tplCreate = await fetch(`${baseUrl}/api/whatsapp/templates`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ownerToken}`, 'x-tenant-id': tenantId },
    body: JSON.stringify({ name: 'Welcome Offer', body: 'Hi {{name}}, welcome to our store!' }),
  });
  assert.equal(tplCreate.status, 201);
  const tplJson = await tplCreate.json();

  const tplList = await (
    await fetch(`${baseUrl}/api/whatsapp/templates`, {
      headers: { Authorization: `Bearer ${ownerToken}`, 'x-tenant-id': tenantId },
    })
  ).json();
  assert.equal(tplList.data.length, 1);
  assert.equal(tplList.data[0].name, 'Welcome Offer');

  // 2. Developer API key + Outbound Webhook + Inbound Lead Capture (/api/v1/leads/capture)
  const keyJson = await (
    await fetch(`${baseUrl}/api/whatsapp/developer/key`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${ownerToken}`, 'x-tenant-id': tenantId },
    })
  ).json();
  const apiKey = keyJson.data.apiKey;

  await fetch(`${baseUrl}/api/whatsapp/developer/webhook`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ownerToken}`, 'x-tenant-id': tenantId },
    body: JSON.stringify({
      url: 'https://crm.example.com/hook',
      enabled: true,
      events: ['lead_captured', 'lead_qualified'],
    }),
  });

  const leadRes = await fetch(`${baseUrl}/api/v1/leads/capture`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
    body: JSON.stringify({
      phone: '9876501234',
      name: 'Riya',
      source: 'shopify',
      stage: 'new',
      welcomeMessage: 'Hi {{name}}, thanks for ordering!',
    }),
  });
  assert.equal(leadRes.status, 201);
  const leadJson = await leadRes.json();
  assert.equal(leadJson.data.welcomeSent, true);
  assert.equal(sent.at(-1).payload.text, 'Hi Riya, thanks for ordering!');

  // 3. AI Auto-Qualification & Lead Funnel
  await fetch(`${baseUrl}/api/whatsapp/ai-config`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ownerToken}`, 'x-tenant-id': tenantId },
    body: JSON.stringify({ autoQualifyLeads: true }),
  });

  const qual = service.nemotron.autoQualifyContact(
    tenantId,
    '919876501234@s.whatsapp.net',
    'What is the pricing and plan cost for monthly?',
    'Monthly Pro is ₹499.'
  );
  assert.equal(qual.updated, true);
  assert.equal(qual.leadStage, 'interested');

  const dash = service.getChatDashboard(tenantId);
  assert.equal(dash.leadFunnel.interested, 1);

  // 4. Team Seats (Invite agent_one -> verify access -> remove -> verify 403)
  const deniedBefore = await fetch(`${baseUrl}/api/whatsapp/templates`, {
    headers: { Authorization: `Bearer ${agentToken}`, 'x-tenant-id': tenantId },
  });
  assert.equal(deniedBefore.status, 403);

  const seatAdd = await fetch(`${baseUrl}/api/tenants/${tenantId}/seats`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ownerToken}` },
    body: JSON.stringify({ username: 'agent_one', role: 'agent' }),
  });
  assert.equal(seatAdd.status, 201);

  const allowedAfter = await fetch(`${baseUrl}/api/whatsapp/templates`, {
    headers: { Authorization: `Bearer ${agentToken}`, 'x-tenant-id': tenantId },
  });
  assert.equal(allowedAfter.status, 200);

  await fetch(`${baseUrl}/api/tenants/${tenantId}/seats/agent_one`, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${ownerToken}` },
  });
  const deniedAfter = await fetch(`${baseUrl}/api/whatsapp/templates`, {
    headers: { Authorization: `Bearer ${agentToken}`, 'x-tenant-id': tenantId },
  });
  assert.equal(deniedAfter.status, 403);

  // Clean up template
  const tplDel = await fetch(`${baseUrl}/api/whatsapp/templates/${tplJson.data.id}`, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${ownerToken}`, 'x-tenant-id': tenantId },
  });
  assert.equal(tplDel.status, 200);
});
