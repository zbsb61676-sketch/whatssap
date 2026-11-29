import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { io as ioClient } from '../frontend/node_modules/socket.io-client/build/esm/index.js';
import { createApp } from '../src/app.js';
import { closeSocket, emitToTenant, initSocket } from '../src/core/socket.js';
import { MessagePacer } from '../src/services/message.pacer.js';
import { WhatsAppService } from '../src/services/whatsapp.service.js';

function makeMockBaileys() {
  const sockets = new Map();
  return {
    sockets,
    makeWASocket: () => {
      const ev = new EventEmitter();
      const sent = [];
      const sock = {
        ev,
        user: { id: '919999988888:1@s.whatsapp.net', name: 'Demo Tenant' },
        sent,
        end() {},
        async logout() {},
        async requestPairingCode() {
          return 'EFGH5678';
        },
        async sendMessage(chatId, payload) {
          sent.push({ chatId, payload });
        },
      };
      sockets.set(sockets.size, sock);
      return sock;
    },
    useMultiFileAuthState: async (dir) => {
      fs.mkdirSync(dir, { recursive: true });
      return { state: { creds: {}, keys: {} }, saveCreds: async () => {} };
    },
    makeCacheableSignalKeyStore: (keys) => keys,
    fetchLatestWaWebVersion: async () => ({ version: [2, 3000, 12345], isLatest: true }),
    Browsers: { macOS: (b) => ['Mac OS', b, '14.0'] },
    DisconnectReason: { loggedOut: 401, restartRequired: 515 },
    defaultVersion: [2, 3000, 1],
  };
}

test('REST API and multi-tenant Socket.IO room isolation work end-to-end', async (t) => {
  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-e2e-'));
  const mock = makeMockBaileys();
  const service = new WhatsAppService({
    sessionsBaseDir: baseDir,
    emitToTenant,
    pacer: new MessagePacer({ minDelayMs: 0, maxDelayMs: 0, enforceQuietHours: false, sleepFn: async () => {} }),
    watchdogTimeoutMs: 5000,
    ...mock,
  });

  const app = createApp({ service, authService: null, corsOrigin: true });
  const server = http.createServer(app);
  initSocket(server, true);

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  const clientA = ioClient(baseUrl, { withCredentials: true });
  const clientB = ioClient(baseUrl, { withCredentials: true });

  t.after(async () => {
    clientA.disconnect();
    clientB.disconnect();
    await service.shutdown();
    await closeSocket();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(baseDir, { recursive: true, force: true });
  });

  await Promise.all([
    new Promise((resolve) => {
      clientA.on('connect', () => {
        clientA.emit('join:tenant', 'tenant-a');
        resolve();
      });
    }),
    new Promise((resolve) => {
      clientB.on('connect', () => {
        clientB.emit('join:tenant', 'tenant-b');
        resolve();
      });
    }),
  ]);
  await new Promise((r) => setTimeout(r, 50));

  const eventsA = [];
  const eventsB = [];
  clientA.on('whatsapp:qr', (d) => eventsA.push({ event: 'qr', d }));
  clientA.on('whatsapp:ready', (d) => eventsA.push({ event: 'ready', d }));
  clientB.on('whatsapp:qr', (d) => eventsB.push({ event: 'qr', d }));
  clientB.on('whatsapp:ready', (d) => eventsB.push({ event: 'ready', d }));

  // Missing tenant header returns 401
  const missingTenantRes = await fetch(`${baseUrl}/api/whatsapp/status`);
  assert.equal(missingTenantRes.status, 401);

  // Path traversal tenant ID returns 400
  const badTenantRes = await fetch(`${baseUrl}/api/whatsapp/status`, {
    headers: { 'x-tenant-id': '../../..' },
  });
  assert.equal(badTenantRes.status, 400);

  // POST /connect is NON-BLOCKING and returns immediately with INITIALIZING
  const connectRes = await fetch(`${baseUrl}/api/whatsapp/connect`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-tenant-id': 'tenant-a' },
    body: JSON.stringify({ force: false }),
  });
  const connectJson = await connectRes.json();
  assert.equal(connectRes.status, 200);
  assert.equal(connectJson.status, true);
  assert.equal(connectJson.data.status, 'INITIALIZING');

  // Wait for mock socket creation, then emit QR & open for tenant-a only
  await new Promise((r) => setTimeout(r, 40));
  const sockA = mock.sockets.get(0);
  sockA.ev.emit('connection.update', { qr: 'tenant-a-qr' });
  await new Promise((r) => setTimeout(r, 40));
  sockA.ev.emit('connection.update', { connection: 'open' });
  await new Promise((r) => setTimeout(r, 40));

  assert.equal(eventsA.length, 2);
  assert.equal(eventsA[0].event, 'qr');
  assert.equal(eventsA[1].event, 'ready');
  assert.equal(eventsB.length, 0); // Strict room isolation!

  // Send message as tenant-a
  const sendRes = await fetch(`${baseUrl}/api/whatsapp/send`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-tenant-id': 'tenant-a' },
    body: JSON.stringify({ phone: '98765 43210', message: 'Order shipped!' }),
  });
  const sendJson = await sendRes.json();
  assert.equal(sendRes.status, 200);
  assert.equal(sendJson.data.chatId, '919876543210@s.whatsapp.net');
  assert.equal(sockA.sent.length, 1);

  // Pairing code flow for tenant-b
  const pairRes = await fetch(`${baseUrl}/api/whatsapp/pair-code`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-tenant-id': 'tenant-b' },
    body: JSON.stringify({ phoneNumber: '+91 98765-43210' }),
  });
  const pairJson = await pairRes.json();
  assert.equal(pairRes.status, 200);
  assert.equal(pairJson.data.code, 'EFGH-5678');

  // Disconnect tenant-a
  const discRes = await fetch(`${baseUrl}/api/whatsapp/disconnect`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-tenant-id': 'tenant-a' },
    body: JSON.stringify({ wipeAuth: true }),
  });
  const discJson = await discRes.json();
  assert.equal(discRes.status, 200);
  assert.equal(discJson.data.status, 'DISCONNECTED');
});
