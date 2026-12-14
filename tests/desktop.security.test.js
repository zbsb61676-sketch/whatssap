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
