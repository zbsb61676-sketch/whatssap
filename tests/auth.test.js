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
import { ZapUpiService } from '../src/services/zapupi.service.js';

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

test('Multi-user signup, strict workspace/socket isolation, quotas, BYO key & admin controls work end-to-end', async (t) => {
  const baseDir = createTempDir();
  const prevEnvKey = process.env.NEMOTRON_API_KEY;
  process.env.NEMOTRON_API_KEY = 'nvapi-secret-host-key-9999';

  const authService = new OwnerAuthService({
    sessionsBaseDir: baseDir,
    envPassword: '',
    envSecret: '',
    defaultMaxTenantsPerUser: 2,
    defaultUserDailyMsgCap: 50,
    defaultUserDailyImageCap: 1,
  });

  const service = new WhatsAppService({
    sessionsBaseDir: baseDir,
    emitToTenant,
    disableReminderScheduler: true,
    makeWASocket: () => ({ ev: new EventEmitter(), end() {}, async logout() {} }),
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
  initSocket(server, true, { authService });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  t.after(async () => {
    if (prevEnvKey === undefined) delete process.env.NEMOTRON_API_KEY;
    else process.env.NEMOTRON_API_KEY = prevEnvKey;
    await service.shutdown();
    await closeSocket();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(baseDir, { recursive: true, force: true });
  });

  // 1. Setup owner admin
  const setupRes = await fetch(`${baseUrl}/api/auth/setup`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password: 'admin-password-123' }),
  });
  const adminToken = (await setupRes.json()).data.token;

  // 2. Register two independent users: alice & bob
  const regAliceRes = await fetch(`${baseUrl}/api/auth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'alice', displayName: 'Alice Biz', password: 'alice-password-123' }),
  });
  assert.equal(regAliceRes.status, 201);
  const regAlice = (await regAliceRes.json()).data;
  const aliceToken = regAlice.token;
  const aliceWs1 = regAlice.defaultTenantId;
  assert.equal(aliceWs1, 'u_alice_1');

  const regBobRes = await fetch(`${baseUrl}/api/auth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'bob', displayName: 'Bob Shop', password: 'bob-password-123' }),
  });
  assert.equal(regBobRes.status, 201);
  const regBob = (await regBobRes.json()).data;
  const bobToken = regBob.token;
  const bobWs1 = regBob.defaultTenantId;

  // 3. Duplicate username rejected with 409
  const dupRes = await fetch(`${baseUrl}/api/auth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'alice', password: 'another-password' }),
  });
  assert.equal(dupRes.status, 409);

  // 4. Scoped /api/sessions never leaks across users
  const aliceSessions = await (
    await fetch(`${baseUrl}/api/sessions`, { headers: { Authorization: `Bearer ${aliceToken}` } })
  ).json();
  assert.deepEqual(aliceSessions.data.map((s) => s.tenantId), [aliceWs1]);

  const bobSessions = await (
    await fetch(`${baseUrl}/api/sessions`, { headers: { Authorization: `Bearer ${bobToken}` } })
  ).json();
  assert.deepEqual(bobSessions.data.map((s) => s.tenantId), [bobWs1]);

  // 5. Cross-tenant REST & Socket.IO access is blocked (403 FORBIDDEN)
  const bobReadAlice = await fetch(`${baseUrl}/api/whatsapp/status`, {
    headers: { Authorization: `Bearer ${bobToken}`, 'x-tenant-id': aliceWs1 },
  });
  assert.equal(bobReadAlice.status, 403);

  const bobConnectAlice = await fetch(`${baseUrl}/api/whatsapp/connect`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${bobToken}`, 'x-tenant-id': aliceWs1 },
  });
  assert.equal(bobConnectAlice.status, 403);

  const bobSocket = ioClient(baseUrl, { auth: { token: bobToken }, reconnection: false });
  await new Promise((resolve) => bobSocket.on('connect', resolve));
  const socketErrors = [];
  const leakedQr = [];
  bobSocket.on('socket:error', (e) => socketErrors.push(e));
  bobSocket.on('whatsapp:qr', (q) => leakedQr.push(q));
  bobSocket.emit('join:tenant', aliceWs1);
  await new Promise((r) => setTimeout(r, 40));
  emitToTenant(aliceWs1, 'whatsapp:qr', { tenantId: aliceWs1, qrCode: 'secret-qr' });
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(socketErrors[0]?.code, 'FORBIDDEN_TENANT');
  assert.equal(leakedQr.length, 0);
  bobSocket.disconnect();

  // 6. Workspace limit (maxTenants=2), rename & delete cleanup
  const ws2Res = await fetch(`${baseUrl}/api/tenants`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${aliceToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ label: 'Alice Support', tenantId: 'support' }),
  });
  assert.equal(ws2Res.status, 201);
  const ws2Id = (await ws2Res.json()).data.tenantId;
  assert.equal(ws2Id, 'u_alice_support');

  const ws3Res = await fetch(`${baseUrl}/api/tenants`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${aliceToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ label: 'Blocked 3rd' }),
  });
  assert.equal(ws3Res.status, 403);

  const renRes = await fetch(`${baseUrl}/api/tenants/${ws2Id}`, {
    method: 'PATCH',
    headers: { Authorization: `Bearer ${aliceToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ label: 'Alice VIP Desk' }),
  });
  assert.equal(renRes.status, 200);
  assert.equal((await renRes.json()).data.label, 'Alice VIP Desk');

  const delWs2 = await fetch(`${baseUrl}/api/tenants/${ws2Id}`, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${aliceToken}` },
  });
  assert.equal(delWs2.status, 200);

  // Cannot delete last remaining workspace
  const delWs1 = await fetch(`${baseUrl}/api/tenants/${aliceWs1}`, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${aliceToken}` },
  });
  assert.equal(delWs1.status, 400);

  // 7. Shared host key masking & BYO enforcement by Admin
  const aliceStatusShared = await (
    await fetch(`${baseUrl}/api/whatsapp/status`, {
      headers: { Authorization: `Bearer ${aliceToken}`, 'x-tenant-id': aliceWs1 },
    })
  ).json();
  assert.equal(aliceStatusShared.data.ai.hasApiKey, true);
  assert.equal(aliceStatusShared.data.ai.apiKeySource, 'env');
  assert.equal(aliceStatusShared.data.ai.apiKeyMasked, 'Shared Server Key');
  assert.equal(aliceStatusShared.data.ai.apiKeyMasked.includes('9999'), false);

  // Non-admin blocked from /api/admin/users
  const aliceAdminRes = await fetch(`${baseUrl}/api/admin/users`, {
    headers: { Authorization: `Bearer ${aliceToken}` },
  });
  assert.equal(aliceAdminRes.status, 403);

  // Admin disables shared key & toggles invite-only signup
  const patchAlice = await fetch(`${baseUrl}/api/admin/users/alice`, {
    method: 'PATCH',
    headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ allowSharedAiKey: false }),
  });
  assert.equal(patchAlice.status, 200);

  const aliceStatusByo = await (
    await fetch(`${baseUrl}/api/whatsapp/status`, {
      headers: { Authorization: `Bearer ${aliceToken}`, 'x-tenant-id': aliceWs1 },
    })
  ).json();
  assert.equal(aliceStatusByo.data.ai.hasApiKey, false);
  assert.equal(aliceStatusByo.data.ai.allowSharedAiKey, false);

  await fetch(`${baseUrl}/api/admin/settings`, {
    method: 'PATCH',
    headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ signupEnabled: false }),
  });
  const closedRegRes = await fetch(`${baseUrl}/api/auth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'charlie', password: 'charlie-password' }),
  });
  assert.equal(closedRegRes.status, 403);

  // 8. Admin suspends Alice -> existing JWT rejected immediately & login blocked
  await fetch(`${baseUrl}/api/admin/users/alice`, {
    method: 'PATCH',
    headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ suspended: true }),
  });
  const suspendedTokenRes = await fetch(`${baseUrl}/api/sessions`, {
    headers: { Authorization: `Bearer ${aliceToken}` },
  });
  assert.equal(suspendedTokenRes.status, 401);

  const suspendedLoginRes = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'alice', password: 'alice-password-123' }),
  });
  assert.equal(suspendedLoginRes.status, 403);

  // 9. Admin deletes Bob -> removes Bob and cleans up his tenant
  const delBob = await fetch(`${baseUrl}/api/admin/users/bob`, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${adminToken}` },
  });
  assert.equal(delBob.status, 200);
  assert.equal((await delBob.json()).data.deleted, true);
  assert.equal(fs.existsSync(path.join(baseDir, '.wa_sessions', `session_${bobWs1}`)), false);
});

test('Weekly & Monthly public plans, upgrade requests, admin alerts, and auto-expiry work end-to-end', async (t) => {
  const baseDir = createTempDir();
  const authService = new OwnerAuthService({
    sessionsBaseDir: baseDir,
    envPassword: '',
    envSecret: '',
  });
  const service = makeStubService(baseDir);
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

  // 1. Public /api/plans lists 15-Day Starter (₹79), Weekly Pro, Monthly Pro, and Monthly Business
  const plansJson = await (await fetch(`${baseUrl}/api/plans`)).json();
  assert.deepEqual(
    plansJson.data.map((p) => p.id),
    ['starter_15d', 'weekly_pro', 'monthly_pro', 'monthly_business']
  );

  // 2. Setup admin & register public user
  const adminToken = (
    await (
      await fetch(`${baseUrl}/api/auth/setup`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: 'admin-password-123' }),
      })
    ).json()
  ).data.token;

  const regJson = (
    await (
      await fetch(`${baseUrl}/api/auth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'rohit', password: 'rohit-password-123' }),
      })
    ).json()
  ).data;
  const userToken = regJson.token;
  assert.equal(regJson.user.planId, 'free');

  // 3. Public user requests Weekly Pro -> records planRequest and creates an Admin alert
  const reqPlanRes = await fetch(`${baseUrl}/api/billing/request-plan`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${userToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ planId: 'weekly_pro', note: 'UPI Ref 987654' }),
  });
  assert.equal(reqPlanRes.status, 200);
  const reqPlanData = (await reqPlanRes.json()).data;
  assert.equal(reqPlanData.planRequest.planId, 'weekly_pro');

  const alertsJson = await (
    await fetch(`${baseUrl}/api/admin/alerts`, { headers: { Authorization: `Bearer ${adminToken}` } })
  ).json();
  assert.ok(alertsJson.data.alerts.some((a) => a.type === 'plan_request' && a.message.includes('Weekly Pro')));

  // 4. Admin activates Monthly Pro (30 days) -> applies limits and clears planRequest
  const upgradeRes = await fetch(`${baseUrl}/api/admin/users/rohit`, {
    method: 'PATCH',
    headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ planId: 'monthly_pro' }),
  });
  assert.equal(upgradeRes.status, 200);
  const upgraded = (await upgradeRes.json()).data;
  assert.equal(upgraded.planId, 'monthly_pro');
  assert.equal(upgraded.maxTenants, 3);
  assert.equal(upgraded.dailyMessageCap, 500);
  assert.equal(upgraded.campaignMaxRecipients, 500);
  assert.equal(upgraded.planRequest, null);
  assert.ok(Date.parse(upgraded.planExpiresAt) > Date.now() + 25 * 86400 * 1000);

  // 5. Expired plan automatically reverts user quotas back to Free Starter
  const state = authService.ensureStateShape();
  state.users.rohit.planExpiresAt = new Date(Date.now() - 60000).toISOString();
  authService.persistStoredAuth(state);

  const expiredMe = await (
    await fetch(`${baseUrl}/api/auth/status`, { headers: { Authorization: `Bearer ${userToken}` } })
  ).json();
  assert.equal(expiredMe.data.user.planId, 'free');
  assert.equal(expiredMe.data.user.planStatus, 'expired');
  assert.equal(expiredMe.data.user.dailyMessageCap, 50);
});

test('ZapUPI checkout, IP-verified webhook, order-status verification, and idempotent plan activation work end-to-end', async (t) => {
  const baseDir = createTempDir();
  const authService = new OwnerAuthService({
    sessionsBaseDir: baseDir,
    envPassword: '',
    envSecret: '',
  });
  const service = makeStubService(baseDir);

  const zapCalls = [];
  const zapUpiService = new ZapUpiService({
    fetchFn: async (url, init) => {
      const body = JSON.parse(init.body);
      zapCalls.push({ url, body });
      if (url.endsWith('/create-order')) {
        return {
          ok: true,
          status: 200,
          async json() {
            return {
              status: 'success',
              order_id: body.order_id,
              txn_id: 'ZAP_TXN_99',
              environment: 'live',
              payment_url: `https://pay.zapupi.com/pay/${body.order_id}`,
            };
          },
        };
      }
      if (url.endsWith('/order-status')) {
        return {
          ok: true,
          status: 200,
          async json() {
            return {
              status: 'Success',
              amount: '499.00',
              txn_id: 'ZAP_TXN_99',
              utr: '432100998877',
            };
          },
        };
      }
      throw new Error(`Unexpected ZapUPI URL: ${url}`);
    },
  });

  const app = createApp({ service, authService, zapUpiService, corsOrigin: true, disableAuthRateLimit: true });
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  t.after(async () => {
    await service.shutdown();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(baseDir, { recursive: true, force: true });
  });

  const adminToken = (
    await (
      await fetch(`${baseUrl}/api/auth/setup`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: 'admin-password-123' }),
      })
    ).json()
  ).data.token;

  // Admin saves ZapUPI settings
  const billCfgRes = await fetch(`${baseUrl}/api/admin/billing`, {
    method: 'PATCH',
    headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      zapKey: 'zap_test_key_demo_1234',
      allowedIp: '72.61.225.127',
      enforceWebhookIp: true,
    }),
  });
  assert.equal(billCfgRes.status, 200);
  assert.equal((await billCfgRes.json()).data.configured, true);

  // Register public user & create order for Monthly Pro (₹499)
  const reg = (
    await (
      await fetch(`${baseUrl}/api/auth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'meera', password: 'meera-password-123' }),
      })
    ).json()
  ).data;

  const orderRes = await fetch(`${baseUrl}/api/billing/zapupi/create-order`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${reg.token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ planId: 'monthly_pro', customerMobile: '+91 9876543210' }),
  });
  assert.equal(orderRes.status, 201);
  const orderData = (await orderRes.json()).data;
  assert.equal(orderData.amountInr, 499);
  assert.ok(orderData.paymentUrl.includes(orderData.orderId));
  assert.equal(zapCalls[0].body.amount, 499);

  // Spoofed webhook from unauthorized IP is rejected with 403
  const spoofIpRes = await fetch(`${baseUrl}/api/billing/zapupi/webhook`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-forwarded-for': '1.2.3.4' },
    body: JSON.stringify({
      order_id: orderData.orderId,
      status: 'Success',
      amount: '499.00',
      utr: 'FAKE',
    }),
  });
  assert.equal(spoofIpRes.status, 403);

  // Underpaid webhook from ZapUPI IP is rejected with 400
  const underpaidRes = await fetch(`${baseUrl}/api/billing/zapupi/webhook`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-forwarded-for': '72.61.225.127' },
    body: JSON.stringify({
      order_id: orderData.orderId,
      status: 'Success',
      amount: '10.00',
      utr: 'LOW123',
    }),
  });
  assert.equal(underpaidRes.status, 400);

  // Valid ZapUPI webhook -> verifies with order-status & activates Monthly Pro immediately
  const okHook = await fetch(`${baseUrl}/api/billing/zapupi/webhook`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-forwarded-for': '72.61.225.127' },
    body: JSON.stringify({
      order_id: orderData.orderId,
      status: 'Success',
      txn_id: 'ZAP_TXN_99',
      amount: '499.00',
      utr: '432100998877',
      environment: 'live',
    }),
  });
  assert.equal(okHook.status, 200);
  assert.equal((await okHook.json()).activated, true);

  // Duplicate webhook is idempotent
  const dupHook = await fetch(`${baseUrl}/api/billing/zapupi/webhook`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-forwarded-for': '72.61.225.127' },
    body: JSON.stringify({
      order_id: orderData.orderId,
      status: 'Success',
      amount: '499.00',
      utr: '432100998877',
    }),
  });
  assert.equal((await dupHook.json()).alreadyProcessed, true);

  // User's active plan is now Monthly Pro with 500 msg cap & 3 workspaces
  const meAfter = await (
    await fetch(`${baseUrl}/api/auth/status`, { headers: { Authorization: `Bearer ${reg.token}` } })
  ).json();
  assert.equal(meAfter.data.user.planId, 'monthly_pro');
  assert.equal(meAfter.data.user.dailyMessageCap, 500);
  assert.equal(meAfter.data.user.maxTenants, 3);
});

test('ZapUpiService never marks Pending/unpaid orders as paid even when API wrapper status is success', async () => {
  const { ZapUpiService } = await import('../src/services/zapupi.service.js');
  const pendingNestedSvc = new ZapUpiService({
    fetchFn: async () => ({
      ok: true,
      status: 200,
      async json() {
        return {
          status: 'success',
          message: 'Order fetched successfully',
          data: { status: 'Pending', amount: '149.00', pay_amount: '0', utr: '' },
        };
      },
    }),
  });
  const res1 = await pendingNestedSvc.checkOrderStatus({ zapKey: 'k', orderId: 'ORD_1' });
  assert.equal(res1.isPaid, false);
  assert.equal(res1.status, 'Pending');

  const zeroPaySvc = new ZapUpiService({
    fetchFn: async () => ({
      ok: true,
      status: 200,
      async json() {
        return { status: 'success', message: 'Order fetched', amount: '149.00', pay_amount: '0', utr: '' };
      },
    }),
  });
  const res2 = await zeroPaySvc.checkOrderStatus({ zapKey: 'k', orderId: 'ORD_2' });
  assert.equal(res2.isPaid, false);

  const paidNestedSvc = new ZapUpiService({
    fetchFn: async () => ({
      ok: true,
      status: 200,
      async json() {
        return {
          status: 'success',
          data: { status: 'Success', amount: '149.00', pay_amount: '149.00', txn_id: 'TX1', utr: '412345678901' },
        };
      },
    }),
  });
  const res3 = await paidNestedSvc.checkOrderStatus({ zapKey: 'k', orderId: 'ORD_3' });
  assert.equal(res3.isPaid, true);
  assert.equal(res3.utr, '412345678901');
});

test('Promo coupon codes apply discounts and checkExpiringTrials detects 2h trial reminders idempotently', async () => {
  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-coupon-'));
  const authService = new OwnerAuthService({ sessionsBaseDir: baseDir, envPassword: '', envSecret: '' });
  try {
    authService.setupPassword('admin-pass-123');
    const coupon = authService.upsertCoupon({ code: 'launch20', discountPercent: 20, maxUses: 5 });
    assert.equal(coupon.code, 'LAUNCH20');
    const applied = authService.applyCoupon('LAUNCH20', 79);
    assert.equal(applied.discountAmountInr, 15);
    assert.equal(applied.finalAmountInr, 64);

    const reg = authService.registerUser({ username: 'trialuser', password: 'password123' });
    const state = authService.ensureStateShape();
    state.users[reg.user.id].trialExpiresAt = new Date(Date.now() + 60 * 60 * 1000).toISOString();
    authService.persistStoredAuth(state);

    const first = authService.checkExpiringTrials(2 * 3600 * 1000);
    assert.equal(first.length, 1);
    assert.equal(first[0].username, 'trialuser');
    assert.equal(first[0].isTrial, true);

    const second = authService.checkExpiringTrials(2 * 3600 * 1000);
    assert.equal(second.length, 0);
  } finally {
    fs.rmSync(baseDir, { recursive: true, force: true });
  }
});
