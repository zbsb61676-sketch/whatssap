import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DeviceVault, getHardwareMachineId } from '../desktop-edition/security/deviceVault.js';
import {
  generateLicenseKeyPair,
  signDeviceLicense,
  verifyDeviceLicense,
} from '../desktop-edition/security/licenseGuard.js';
import { createRequire } from 'node:module';

test('DeviceVault encrypts with AES-256-GCM bound to hardware ID and rejects cross-device decryption', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-dv-'));
  try {
    const machineA = getHardwareMachineId();
    assert.match(machineA, /^[A-F0-9]{8}-[A-F0-9]{8}-[A-F0-9]{8}-[A-F0-9]{8}$/);

    const vaultA = new DeviceVault({ vaultDir: tmpDir, machineId: machineA });
    vaultA.writeEncryptedJson('secret.enc', { token: 'abc-123', apiKey: 'nvapi-secret' });

    const rawBytes = fs.readFileSync(path.join(tmpDir, 'secret.enc'));
    assert.equal(rawBytes.toString('utf8').includes('nvapi-secret'), false, 'Plaintext must never appear on disk');

    const loadedA = vaultA.readEncryptedJson('secret.enc');
    assert.equal(loadedA.apiKey, 'nvapi-secret');

    // Copying encrypted file to another device (different machineId) must fail GCM authentication
    const vaultB = new DeviceVault({ vaultDir: tmpDir, machineId: 'DEADBEEF-00001111-22223333-44445555' });
    assert.throws(() => vaultB.readEncryptedJson('secret.enc'));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('LicenseGuard signs and verifies Ed25519 hardware-locked licenses and blocks tampering/cloning', () => {
  const { publicKeyPem, privateKeyPem } = generateLicenseKeyPair();
  const machineA = 'AAAA1111-BBBB2222-CCCC3333-DDDD4444';
  const machineB = '99998888-77776666-55554444-33332222';

  const validToken = signDeviceLicense({
    machineId: machineA,
    customerName: 'Guru',
    plan: 'pro',
    expiresAt: new Date(Date.now() + 86400000).toISOString(),
    privateKeyPem,
  });

  const ok = verifyDeviceLicense(validToken, { machineId: machineA, publicKeyPem });
  assert.equal(ok.valid, true);
  assert.equal(ok.payload.customerName, 'Guru');

  // Copied to another device -> rejected
  const wrongDevice = verifyDeviceLicense(validToken, { machineId: machineB, publicKeyPem });
  assert.equal(wrongDevice.valid, false);
  assert.match(wrongDevice.reason, /different device/);

  // Tampered token -> rejected
  const tampered = `${validToken.slice(0, -4)}AAAA`;
  const badSig = verifyDeviceLicense(tampered, { machineId: machineA, publicKeyPem });
  assert.equal(badSig.valid, false);

  // Expired license -> rejected
  const expiredToken = signDeviceLicense({
    machineId: machineA,
    expiresAt: new Date(Date.now() - 60000).toISOString(),
    privateKeyPem,
  });
  const expCheck = verifyDeviceLicense(expiredToken, { machineId: machineA, publicKeyPem });
  assert.equal(expCheck.valid, false);
  assert.match(expCheck.reason, /expired/);
});

test('Desktop Workstation server serves new UI and handles activation, auth, and workspace APIs', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-desk-e2e-'));
  const privKeyPath = path.resolve('desktop-edition/.keys/private.pem');
  const jscNodePath = path.resolve('desktop-edition/dist-protected/backend.node.jsc');
  let server = null;

  try {
    let startDesktopServer;
    if (fs.existsSync(jscNodePath)) {
      const require = createRequire(import.meta.url);
      require('../desktop-edition/node_modules/bytenode');
      startDesktopServer = require(jscNodePath).startDesktopServer;
    } else {
      ({ startDesktopServer } = await import('../desktop-edition/backend-entry.js'));
    }

    const started = await startDesktopServer({ port: 0, dataDir: tmpDir });
    server = started.server;
    const baseUrl = `http://127.0.0.1:${started.port}`;

    // 1. Serves the new Desktop Workstation HTML at /
    const htmlRes = await fetch(`${baseUrl}/`);
    assert.equal(htmlRes.status, 200);
    const html = await htmlRes.text();
    assert.match(html, /WhatsApp AI Studio · Desktop Workstation/);
    assert.match(html, /AES-256-GCM Vault/);
    assert.match(html, /Command Center/);

    // 2. Desktop info shows unactivated initially
    const info1 = await (await fetch(`${baseUrl}/api/desktop/info`)).json();
    assert.equal(info1.desktopMode, true);
    assert.equal(info1.activated, false);
    assert.ok(info1.machineId);

    // 3. Rejects invalid license key
    const badAct = await fetch(`${baseUrl}/api/desktop/activate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: 'invalid.token' }),
    });
    assert.equal(badAct.status, 400);

    // 4. Accepts valid hardware-locked license when private key is present locally
    if (fs.existsSync(privKeyPath)) {
      const privateKeyPem = fs.readFileSync(privKeyPath, 'utf8');
      const token = signDeviceLicense({
        machineId: info1.machineId,
        customerName: 'E2E Owner',
        plan: 'pro',
        expiresAt: new Date(Date.now() + 86400000).toISOString(),
        privateKeyPem,
      });
      const goodAct = await fetch(`${baseUrl}/api/desktop/activate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token }),
      });
      assert.equal(goodAct.status, 200);
      const actJson = await goodAct.json();
      assert.equal(actJson.valid, true);

      const info2 = await (await fetch(`${baseUrl}/api/desktop/info`)).json();
      assert.equal(info2.activated, true);
      assert.equal(info2.license.customerName, 'E2E Owner');
    }

    // 5. Auth setup -> sessions -> tenant endpoints all respond cleanly
    const setupRes = await fetch(`${baseUrl}/api/auth/setup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'owner', password: 'StrongDesktopPassword123!' }),
    });
    assert.equal(setupRes.status, 200);
    const setupJson = await setupRes.json();
    const authToken = setupJson?.data?.token || setupJson?.token;
    assert.ok(authToken);

    const authHeaders = { Authorization: `Bearer ${authToken}`, 'x-tenant-id': 'default' };
    for (const ep of [
      '/api/sessions',
      '/api/whatsapp/status',
      '/api/whatsapp/ai-config',
      '/api/whatsapp/contacts',
      '/api/whatsapp/workflows',
      '/api/whatsapp/campaigns',
      '/api/whatsapp/payments',
    ]) {
      const r = await fetch(`${baseUrl}${ep}`, { headers: authHeaders });
      assert.equal(r.status, 200, `Expected 200 for ${ep}, got ${r.status}`);
    }
  } finally {
    if (server) await new Promise((resolve) => server.close(resolve));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
