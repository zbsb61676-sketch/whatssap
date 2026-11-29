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
import { OwnerAuthService } from '../src/services/auth.service.js';
import { WhatsAppService } from '../src/services/whatsapp.service.js';

function createTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'wa-auth-test-'));
}

function makeStubService(baseDir) {
  return new WhatsAppService({
    sessionsBaseDir: baseDir,
    emitToTenant,
    makeWASocket: () => ({ ev: new EventEmitter(), end() {} }),
    useMultiFileAuthState: async (dir) => {
      fs.mkdirSync(dir, { recursive: true });
      return { state: { creds: {}, keys: {} }, saveCreds: async () => {} };
    },
    makeCacheableSignalKeyStore: (k) => k,
    fetchLatestWaWebVersion: async () => ({ version: [2, 3000, 1], isLatest: true }),
    Browsers: { macOS: (b) => ['Mac OS', b, '14.0'] },
    DisconnectReason: { loggedOut: 401, restartRequired: 515 },
  });
}

test('OwnerAuthService blocks unauthenticated REST & Socket.IO access until setup + login', async (t) => {
  const baseDir = createTempDir();
  const authService = new OwnerAuthService({ sessionsBaseDir: baseDir, envPassword: '', envSecret: '' });
  const service = makeStubService(baseDir);

  const app = createApp({ service, authService, corsOrigin: true });
  const server = http.createServer(app);
  initSocket(server, true, { authService });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  t.after(async () => {
    await service.shutdown();
    await closeSocket();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(baseDir, { recursive: true, force: true });
  });

  // 1. /api/health works without leaking tenant count
  const healthRes = await fetch(`${baseUrl}/api/health`);
  const healthJson = await healthRes.json();
  assert.equal(healthRes.status, 200);
  assert.equal(healthJson.activeSessions, undefined);

  // 2. Unauthenticated requests to /api/sessions and /api/whatsapp/status are blocked (401 SETUP_REQUIRED)
  const sessionsUnauth = await fetch(`${baseUrl}/api/sessions`);
  assert.equal(sessionsUnauth.status, 401);
  assert.equal((await sessionsUnauth.json()).code, 'SETUP_REQUIRED');

  const statusUnauth = await fetch(`${baseUrl}/api/whatsapp/status`, {
    headers: { 'x-tenant-id': 'tenant-101' },
  });
  assert.equal(statusUnauth.status, 401);

  // 3. Unauthenticated Socket.IO connection is rejected
  const socketErr = await new Promise((resolve) => {
    const c = ioClient(baseUrl, { reconnection: false });
    c.on('connect_error', (err) => {
      c.disconnect();
      resolve(err.message);
    });
  });
  assert.equal(socketErr, 'SETUP_REQUIRED');

  // 4. First-time setup succeeds once and rejects second setup attempt with 409
  const shortRes = await fetch(`${baseUrl}/api/auth/setup`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password: '123' }),
  });
  assert.equal(shortRes.status, 400);

  const setupRes = await fetch(`${baseUrl}/api/auth/setup`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password: 'my-strong-password' }),
  });
  assert.equal(setupRes.status, 200);
  const setupCookie = setupRes.headers.get('set-cookie');
  assert.ok(setupCookie && setupCookie.includes('wa_owner_session='));
  const setupJson = await setupRes.json();
  assert.equal(setupJson.data.authenticated, true);

  const secondSetup = await fetch(`${baseUrl}/api/auth/setup`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password: 'attacker-password' }),
  });
  assert.equal(secondSetup.status, 409);

  // 5. Wrong password fails, right password succeeds and authorizes REST + Socket.IO
  const badLogin = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password: 'wrong-password' }),
  });
  assert.equal(badLogin.status, 401);

  const goodLogin = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password: 'my-strong-password' }),
  });
  assert.equal(goodLogin.status, 200);
  const { data: loginData } = await goodLogin.json();
  const cookieHeader = goodLogin.headers.get('set-cookie').split(';')[0];

  const sessionsAuth = await fetch(`${baseUrl}/api/sessions`, {
    headers: { Cookie: cookieHeader },
  });
  assert.equal(sessionsAuth.status, 200);

  const socketConnected = await new Promise((resolve, reject) => {
    const c = ioClient(baseUrl, {
      auth: { token: loginData.token },
      reconnection: false,
    });
    c.on('connect', () => {
      c.disconnect();
      resolve(true);
    });
    c.on('connect_error', reject);
  });
  assert.equal(socketConnected, true);

  // 6. Unauthorized socket after setup returns UNAUTHORIZED
  const badSocketErr = await new Promise((resolve) => {
    const c = ioClient(baseUrl, { auth: { token: 'forged.token' }, reconnection: false });
    c.on('connect_error', (err) => {
      c.disconnect();
      resolve(err.message);
    });
  });
  assert.equal(badSocketErr, 'UNAUTHORIZED');
});

test('OwnerAuthService supports OWNER_PASSWORD env variable across restarts', (t) => {
  const baseDir = createTempDir();
  t.after(() => fs.rmSync(baseDir, { recursive: true, force: true }));

  const auth1 = new OwnerAuthService({
    sessionsBaseDir: baseDir,
    envPassword: 'env-secret-password',
    envSecret: '',
  });
  assert.equal(auth1.isConfigured(), true);
  assert.equal(auth1.getSource(), 'env');
  assert.equal(auth1.verifyPassword('env-secret-password'), true);
  assert.equal(auth1.verifyPassword('wrong'), false);

  const token = auth1.issueToken();
  // Second instance simulating server restart still validates token using persisted hmacSecret
  const auth2 = new OwnerAuthService({
    sessionsBaseDir: baseDir,
    envPassword: 'env-secret-password',
    envSecret: '',
  });
  assert.equal(auth2.verifyToken(token), true);
});
