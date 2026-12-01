import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MessagePacer } from '../src/services/message.pacer.js';
import { SESSION_STATUS, WhatsAppService } from '../src/services/whatsapp.service.js';

function createTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'wa-service-test-'));
}

function createFakeBaileys() {
  const sockets = [];
  const makeSocketConfigs = [];

  const makeWASocket = (config) => {
    makeSocketConfigs.push(config);
    const ev = new EventEmitter();
    const sentMessages = [];
    const sock = {
      ev,
      user: null,
      ended: false,
      loggedOut: false,
      sentMessages,
      end() {
        this.ended = true;
      },
      async logout() {
        this.loggedOut = true;
      },
      async requestPairingCode() {
        return 'ABCD1234';
      },
      async sendMessage(chatId, payload) {
        sentMessages.push({ chatId, payload });
        return { key: { id: `msg-${sentMessages.length}` } };
      },
    };
    sockets.push(sock);
    return sock;
  };

  return {
    sockets,
    makeSocketConfigs,
    makeWASocket,
    useMultiFileAuthState: async (sessionPath) => {
      fs.mkdirSync(sessionPath, { recursive: true });
      const credsPath = path.join(sessionPath, 'creds.json');
      let creds = {};
      if (fs.existsSync(credsPath)) {
        creds = JSON.parse(fs.readFileSync(credsPath, 'utf8'));
      }
      const state = { creds, keys: {} };
      const saveCreds = async () => {
        fs.writeFileSync(credsPath, JSON.stringify(state.creds), 'utf8');
      };
      return { state, saveCreds };
    },
    makeCacheableSignalKeyStore: (keys) => keys,
    fetchLatestWaWebVersion: async () => ({ version: [2, 3000, 999999], isLatest: true }),
    Browsers: { macOS: (browser) => ['Mac OS', browser, '14.0'] },
    DisconnectReason: { loggedOut: 401, restartRequired: 515 },
    defaultVersion: [2, 3000, 1],
  };
}

test('WhatsAppService session lifecycle: QR -> AUTHENTICATING -> CONNECTED -> send -> disconnect', async (t) => {
  const baseDir = createTempDir();
  t.after(() => fs.rmSync(baseDir, { recursive: true, force: true }));

  const events = [];
  const fake = createFakeBaileys();
  const service = new WhatsAppService({
    sessionsBaseDir: baseDir,
    emitToTenant: (tenantId, event, payload) => events.push({ tenantId, event, payload }),
    pacer: new MessagePacer({ minDelayMs: 0, maxDelayMs: 0, enforceQuietHours: false, sleepFn: async () => {} }),
    watchdogTimeoutMs: 5000,
    reconnectDelayMs: 20,
    ...fake,
  });

  const initial = await service.initializeSession('tenant_1');
  assert.equal(initial.status, SESSION_STATUS.INITIALIZING);
  assert.equal(fake.makeSocketConfigs[0].shouldSyncHistoryMessage(), true);
  assert.equal(fake.makeSocketConfigs[0].printQRInTerminal, false);
  assert.deepEqual(fake.makeSocketConfigs[0].version, [2, 3000, 999999]);

  const sock = fake.sockets[0];
  sock.ev.emit('connection.update', { qr: 'sample-qr-payload' });
  await new Promise((r) => setTimeout(r, 20));

  assert.equal(service.getStatus('tenant_1').status, SESSION_STATUS.QR_READY);
  assert.ok(service.getStatus('tenant_1').qrCode.startsWith('data:image/png;base64,'));
  assert.ok(events.some((e) => e.event === 'whatsapp:qr'));

  // Duplicate connect while QR_READY does not spawn a second socket
  await service.initializeSession('tenant_1');
  assert.equal(fake.sockets.length, 1);

  // Phone scanned QR -> creds linked -> AUTHENTICATING
  sock.user = { id: '919876543210:1@s.whatsapp.net', name: 'Alice Store' };
  sock.ev.emit('connection.update', { isNewLogin: true });
  assert.equal(service.getStatus('tenant_1').status, SESSION_STATUS.AUTHENTICATING);
  assert.ok(events.some((e) => e.event === 'whatsapp:authenticated'));

  // Connection open -> CONNECTED
  sock.ev.emit('connection.update', { connection: 'open' });
  const ready = service.getStatus('tenant_1');
  assert.equal(ready.status, SESSION_STATUS.CONNECTED);
  assert.equal(ready.phoneNumber, '919876543210');
  assert.equal(ready.name, 'Alice Store');
  assert.ok(events.some((e) => e.event === 'whatsapp:ready'));

  // Send text + image + pdf document
  const sendRes = await service.sendMessage('tenant_1', {
    phone: '98765 43210',
    message: '  Hello customer  ',
    attachments: [
      { url: 'https://example.com/pic.png', name: 'pic.png' },
      { url: 'https://example.com/bill', name: 'bill.pdf' },
    ],
  });

  assert.equal(sendRes.chatId, '919876543210@s.whatsapp.net');
  assert.equal(sendRes.textSent, true);
  assert.equal(sendRes.attachmentsSent, 2);
  assert.deepEqual(sock.sentMessages, [
    { chatId: '919876543210@s.whatsapp.net', payload: { text: 'Hello customer' } },
    { chatId: '919876543210@s.whatsapp.net', payload: { image: { url: 'https://example.com/pic.png' }, caption: 'pic.png' } },
    {
      chatId: '919876543210@s.whatsapp.net',
      payload: { document: { url: 'https://example.com/bill' }, fileName: 'bill.pdf', mimetype: 'application/pdf' },
    },
  ]);

  // Disconnect with wipeAuth: true deletes saved folder
  const sessionFolder = path.join(baseDir, '.wa_sessions', 'session_tenant_1');
  assert.equal(fs.existsSync(sessionFolder), true);
  await service.disconnect('tenant_1', true);
  assert.equal(sock.loggedOut, true);
  assert.equal(sock.ended, true);
  assert.equal(fs.existsSync(sessionFolder), false);
  assert.equal(service.getStatus('tenant_1').status, SESSION_STATUS.DISCONNECTED);
});

test('WhatsAppService handles 515 restartRequired, loggedOut 401, watchdog timeout, and version fallback', async (t) => {
  const baseDir = createTempDir();
  t.after(() => fs.rmSync(baseDir, { recursive: true, force: true }));

  const fake = createFakeBaileys();
  // Simulate slow fetchLatestWaWebVersion that exceeds 50ms timeout
  fake.fetchLatestWaWebVersion = () => new Promise(() => {});

  const service = new WhatsAppService({
    sessionsBaseDir: baseDir,
    emitToTenant: () => {},
    watchdogTimeoutMs: 120,
    reconnectDelayMs: 25,
    versionTimeoutMs: 30,
    ...fake,
  });

  await service.initializeSession('t515');
  // Fell back to defaultVersion
  assert.deepEqual(fake.makeSocketConfigs[0].version, [2, 3000, 1]);

  // Emit 515 restartRequired -> auto-reconnect creates second socket
  fake.sockets[0].ev.emit('connection.update', {
    connection: 'close',
    lastDisconnect: { error: { output: { statusCode: 515 }, message: 'Stream Errored' } },
  });
  assert.equal(service.getStatus('t515').status, SESSION_STATUS.AUTHENTICATING);

  await new Promise((r) => setTimeout(r, 100));
  assert.equal(fake.sockets.length, 2);

  // Watchdog marks hung session as FAILED
  await new Promise((r) => setTimeout(r, 160));
  assert.equal(service.getStatus('t515').status, SESSION_STATUS.FAILED);

  // forceNew deletes incomplete creds and creates a fresh socket
  const sessionPath = path.join(baseDir, '.wa_sessions', 'session_t515');
  fs.writeFileSync(path.join(sessionPath, 'creds.json'), JSON.stringify({ registered: false }));
  fs.writeFileSync(path.join(sessionPath, 'stale-key.json'), '{}');

  await service.initializeSession('t515', true);
  assert.equal(fs.existsSync(path.join(sessionPath, 'stale-key.json')), false);

  // loggedOut (401) wipes session folder
  fake.sockets[2].ev.emit('connection.update', {
    connection: 'close',
    lastDisconnect: { error: { output: { statusCode: 401 }, message: 'Logged Out' } },
  });
  assert.equal(fs.existsSync(sessionPath), false);
  assert.equal(service.getStatus('t515').status, SESSION_STATUS.DISCONNECTED);

  await service.shutdown();
});

test('WhatsAppService pairing code and startup reconnectSavedSessions', async (t) => {
  const baseDir = createTempDir();
  t.after(() => fs.rmSync(baseDir, { recursive: true, force: true }));

  const validDir = path.join(baseDir, '.wa_sessions', 'session_saved_user');
  const incompleteDir = path.join(baseDir, '.wa_sessions', 'session_unlinked_user');
  fs.mkdirSync(validDir, { recursive: true });
  fs.mkdirSync(incompleteDir, { recursive: true });

  fs.writeFileSync(path.join(validDir, 'creds.json'), JSON.stringify({ registered: true, me: { id: '911234567890@s.whatsapp.net' } }));
  fs.writeFileSync(path.join(incompleteDir, 'creds.json'), JSON.stringify({ registered: false }));

  const fake = createFakeBaileys();
  const service = new WhatsAppService({
    sessionsBaseDir: baseDir,
    emitToTenant: () => {},
    watchdogTimeoutMs: 5000,
    ...fake,
  });

  const reconnected = await service.reconnectSavedSessions();
  assert.deepEqual(reconnected, ['saved_user']);

  const pairRes = await service.requestPairingCode('new_mobile_user', '98765 43210');
  assert.equal(pairRes.code, 'ABCD-1234');
  assert.equal(pairRes.status, SESSION_STATUS.CODE_READY);

  await service.shutdown();
});

test('WhatsAppService automatically reconnects linked sessions after transient network drops', async (t) => {
  const baseDir = createTempDir();
  t.after(() => fs.rmSync(baseDir, { recursive: true, force: true }));

  const validDir = path.join(baseDir, '.wa_sessions', 'session_bg_tenant');
  fs.mkdirSync(validDir, { recursive: true });
  fs.writeFileSync(
    path.join(validDir, 'creds.json'),
    JSON.stringify({ registered: true, me: { id: '916372971148@s.whatsapp.net' } })
  );

  const fake = createFakeBaileys();
  fake.DisconnectReason.connectionReplaced = 440;
  const service = new WhatsAppService({
    sessionsBaseDir: baseDir,
    emitToTenant: () => {},
    watchdogTimeoutMs: 5000,
    reconnectDelayMs: 25,
    ...fake,
  });

  await service.initializeSession('bg_tenant');
  fake.sockets[0].ev.emit('connection.update', { connection: 'open' });
  assert.equal(service.getStatus('bg_tenant').status, SESSION_STATUS.CONNECTED);

  // Simulate transient 408 timeout drop in background -> auto-reconnect spawns new socket
  fake.sockets[0].ev.emit('connection.update', {
    connection: 'close',
    lastDisconnect: { error: { output: { statusCode: 408 }, message: 'Timed Out' } },
  });

  await new Promise((r) => setTimeout(r, 80));
  assert.equal(fake.sockets.length, 2);

  fake.sockets[1].ev.emit('connection.update', { connection: 'open' });
  assert.equal(service.getStatus('bg_tenant').status, SESSION_STATUS.CONNECTED);

  // 440 connectionReplaced does NOT fight the other active session
  fake.sockets[1].ev.emit('connection.update', {
    connection: 'close',
    lastDisconnect: { error: { output: { statusCode: 440 }, message: 'Connection Replaced' } },
  });
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(fake.sockets.length, 2);
  assert.equal(service.getStatus('bg_tenant').status, SESSION_STATUS.DISCONNECTED);

  await service.shutdown();
});

test('WhatsAppService enforces maxActiveSessions cap, per-user daily caps, and clean deleteTenant', async (t) => {
  const baseDir = createTempDir();
  t.after(() => fs.rmSync(baseDir, { recursive: true, force: true }));

  const fake = createFakeBaileys();
  const service = new WhatsAppService({
    sessionsBaseDir: baseDir,
    emitToTenant: () => {},
    maxActiveSessions: 2,
    watchdogTimeoutMs: 5000,
    pacer: new MessagePacer({ minDelayMs: 0, maxDelayMs: 0, enforceQuietHours: false, sleepFn: async () => {} }),
    quotaResolver: (tid) =>
      tid === 'tenant_capped'
        ? { suspended: false, dailyMessageCap: 1, dailyImageCap: 1, allowSharedAiKey: true }
        : { suspended: false, dailyMessageCap: 5, dailyImageCap: 2, allowSharedAiKey: true },
    ...fake,
  });

  await service.initializeSession('t_one');
  fake.sockets[0].ev.emit('connection.update', { connection: 'open' });
  await service.initializeSession('tenant_capped');
  fake.sockets[1].ev.emit('connection.update', { connection: 'open' });

  // Third concurrent session exceeds maxActiveSessions=2 -> 503
  await assert.rejects(
    () => service.initializeSession('t_three'),
    (err) => err.statusCode === 503
  );

  // Per-tenant daily message quota (cap = 1) blocks second message while other tenant remains allowed
  await service.sendMessage('tenant_capped', { phone: '9876543210', message: 'First' });
  await assert.rejects(
    () => service.sendMessage('tenant_capped', { phone: '9876543210', message: 'Second' }),
    (err) => err.statusCode === 429
  );
  await service.sendMessage('t_one', { phone: '9876543210', message: 'Still works' });

  // deleteTenant wipes auth folder + AI config + reminders cleanly
  service.updateAiConfig('t_one', { personaName: 'Tester' });
  await service.deleteTenant('t_one');
  assert.equal(fs.existsSync(path.join(baseDir, '.wa_sessions', 'session_t_one')), false);
  assert.equal(fs.existsSync(path.join(baseDir, '.wa_sessions', 'ai_configs', 'ai_t_one.json')), false);

  await service.shutdown();
});

test('Paced 1-on-1 campaigns block groups, respect plan limits, personalize {name}, and emit admin alerts on logout', async (t) => {
  const baseDir = createTempDir();
  t.after(() => fs.rmSync(baseDir, { recursive: true, force: true }));

  const adminAlerts = [];
  const fake = createFakeBaileys();
  const service = new WhatsAppService({
    sessionsBaseDir: baseDir,
    emitToTenant: () => {},
    emitToAdmin: (_ev, payload) => adminAlerts.push(payload),
    watchdogTimeoutMs: 5000,
    pacer: new MessagePacer({ minDelayMs: 0, maxDelayMs: 0, enforceQuietHours: false, sleepFn: async () => {} }),
    quotaResolver: () => ({
      id: 'owner',
      suspended: false,
      dailyMessageCap: 100,
      dailyImageCap: 10,
      campaignMaxRecipients: 2,
      allowSharedAiKey: true,
    }),
    ...fake,
  });

  await service.initializeSession('camp_t');
  const sock = fake.sockets[0];
  sock.user = { id: '911111111111:1@s.whatsapp.net' };
  sock.ev.emit('connection.update', { connection: 'open' });

  // Group JID in campaign recipients is strictly blocked
  assert.throws(
    () =>
      service.createCampaign('camp_t', {
        name: 'Bad Group',
        message: 'Hi',
        recipients: '12036300000@g.us',
      }),
    (err) => err.statusCode === 403
  );

  // Exceeding plan campaignMaxRecipients=2 is rejected
  assert.throws(
    () =>
      service.createCampaign('camp_t', {
        name: 'Too Big',
        message: 'Hi',
        recipients: '9876543210\n9876543211\n9876543212',
      }),
    (err) => err.statusCode === 403
  );

  // Valid paced campaign sends personalized 1-on-1 messages
  const camp = service.createCampaign('camp_t', {
    name: 'Launch',
    message: 'Hello {name}!',
    recipients: '9876543210, Asha\n9876543211, Kabir',
  });
  await new Promise((r) => setTimeout(r, 40));

  const list = service.listCampaigns('camp_t');
  assert.equal(list[0].id, camp.id);
  assert.equal(list[0].status, 'completed');
  assert.equal(list[0].sentCount, 2);
  assert.deepEqual(
    sock.sentMessages.map((m) => m.payload.text),
    ['Hello Asha!', 'Hello Kabir!']
  );

  // 401 loggedOut fires Admin Health Alert
  sock.ev.emit('connection.update', {
    connection: 'close',
    lastDisconnect: { error: { output: { statusCode: 401 }, message: 'Logged Out' } },
  });
  assert.ok(adminAlerts.some((a) => a.type === 'session_logged_out' && a.tenantId === 'camp_t'));

  await service.shutdown();
});
