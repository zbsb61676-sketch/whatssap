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
  return fs.mkdtempSync(path.join(os.tmpdir(), 'wa-crm-test-'));
}

test('Password change, CRM lead tags, CSV Lead Stage export, and scheduled drip follow-ups work end-to-end', async (t) => {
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
      sock.user = { id: '919999000011:1@s.whatsapp.net' };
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

  // 1. Setup admin & register user
  await fetch(`${baseUrl}/api/auth/setup`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password: 'adminpassword' }),
  });

  const regRes = await fetch(`${baseUrl}/api/auth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'crm_user', displayName: 'CRM User', password: 'oldpassword' }),
  });
  const regJson = await regRes.json();
  assert.equal(regRes.status, 201);
  let token = regJson.data.token;
  const tenantId = regJson.data.defaultTenantId;

  // 2. Reject wrong current password, accept valid change-password
  const badChange = await fetch(`${baseUrl}/api/auth/change-password`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ currentPassword: 'wrong', newPassword: 'newpassword123' }),
  });
  assert.equal(badChange.status, 401);

  const okChange = await fetch(`${baseUrl}/api/auth/change-password`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ currentPassword: 'oldpassword', newPassword: 'newpassword123' }),
  });
  assert.equal(okChange.status, 200);

  const loginNew = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'crm_user', password: 'newpassword123' }),
  });
  assert.equal(loginNew.status, 200);
  const loginNewJson = await loginNew.json();
  token = loginNewJson.data.token;

  // 3. Connect WhatsApp session & record a contact via sendMessage
  await fetch(`${baseUrl}/api/whatsapp/connect`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}`, 'x-tenant-id': tenantId },
    body: JSON.stringify({ method: 'qr' }),
  });
  sock.ev.emit('connection.update', { connection: 'open' });
  await fetch(`${baseUrl}/api/whatsapp/send`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}`, 'x-tenant-id': tenantId },
    body: JSON.stringify({ phone: '919888777666', message: 'Hi Asha, here is our pricing' }),
  });
  sent.length = 0;

  // 4. Tag contact as 'interested' and verify contacts + CSV export
  const tagRes = await fetch(`${baseUrl}/api/whatsapp/contacts/tag`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}`, 'x-tenant-id': tenantId },
    body: JSON.stringify({ target: '919888777666@s.whatsapp.net', stage: 'interested' }),
  });
  const tagJson = await tagRes.json();
  assert.equal(tagRes.status, 200);
  assert.equal(tagJson.data.leadStage, 'interested');

  const contactsRes = await fetch(`${baseUrl}/api/whatsapp/contacts`, {
    headers: { Authorization: `Bearer ${token}`, 'x-tenant-id': tenantId },
  });
  const contactsJson = await contactsRes.json();
  const asha = contactsJson.data.contacts.find((c) => c.jid === '919888777666@s.whatsapp.net');
  assert.equal(asha?.leadStage, 'interested');

  const csvRes = await fetch(`${baseUrl}/api/whatsapp/contacts/export.csv`, {
    headers: { Authorization: `Bearer ${token}`, 'x-tenant-id': tenantId },
  });
  const csvText = await csvRes.text();
  assert.match(csvText, /Lead Stage/);
  assert.match(csvText, /interested/);

  // 5. Schedule drip follow-up and dispatch without Reminder prefix
  const fuRes = await fetch(`${baseUrl}/api/whatsapp/reminders`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}`, 'x-tenant-id': tenantId },
    body: JSON.stringify({
      target: '919888777666@s.whatsapp.net',
      when: '10m',
      message: 'Checking in on the Weekly Pro plan!',
      kind: 'followup',
    }),
  });
  const fuJson = await fuRes.json();
  assert.equal(fuRes.status, 200);
  assert.equal(fuJson.data.kind, 'followup');

  await service.handleDueReminder(fuJson.data);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].jid, '919888777666@s.whatsapp.net');
  assert.equal(sent[0].payload.text, 'Checking in on the Weekly Pro plan!');
});
