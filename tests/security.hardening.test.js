import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createApp } from '../src/app.js';
import { OwnerAuthService } from '../src/services/auth.service.js';
import { WhatsAppService } from '../src/services/whatsapp.service.js';

test('Security hardening: headers, CORS restriction, token revocation on password change, and brute-force lockout', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-sec-test-'));
  const svc = new WhatsAppService({
    sessionsBaseDir: tmpDir,
    disableReminderScheduler: true,
    disableSequenceScheduler: true,
  });
  const auth = new OwnerAuthService({
    sessionsBaseDir: tmpDir,
    envPassword: '',
    maxFailedAttempts: 3,
    lockoutWindowMs: 60000,
  });
  const app = createApp({ service: svc, authService: auth, disableAuthRateLimit: true });
  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));

  try {
    const port = server.address().port;
    const base = `http://127.0.0.1:${port}`;

    // 1. Security headers + CORS check
    const healthRes = await fetch(`${base}/api/health`, {
      headers: { Origin: 'https://evil-attacker.example' },
    });
    assert.equal(healthRes.headers.get('x-powered-by'), null);
    assert.equal(healthRes.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(healthRes.headers.get('x-frame-options'), 'DENY');
    assert.equal(healthRes.headers.get('referrer-policy'), 'strict-origin-when-cross-origin');
    assert.equal(healthRes.headers.get('access-control-allow-origin'), null);

    // 2. Setup owner + register user + revoke old token on password change
    auth.setupPassword('ownerpass123');
    const reg = auth.registerUser({
      username: 'secuser',
      password: 'initialPassword1',
      displayName: 'Sec User',
    });
    const oldToken = reg.token;
    assert.ok(auth.verifyTokenData(oldToken), 'Initial token should be valid');

    const changed = auth.changePassword(reg.user, {
      currentPassword: 'initialPassword1',
      newPassword: 'newStrongPassword2',
    });
    assert.equal(auth.verifyTokenData(oldToken), null, 'Old token must be revoked after password change');
    assert.ok(auth.verifyTokenData(changed.token), 'New token must remain valid');

    // 3. Per-account brute-force lockout after maxFailedAttempts (3)
    for (let i = 0; i < 3; i++) {
      assert.throws(() => auth.loginUser({ username: 'secuser', password: 'wrong' }), /Invalid username or password/);
    }
    assert.throws(
      () => auth.loginUser({ username: 'secuser', password: 'newStrongPassword2' }),
      /temporarily locked/i
    );

    // 4. Phone OTP verification + Password Recovery via OTP + One-Time Backup Code
    const otpInfo = auth.createPhoneVerificationOtp(reg.user, '919876543210');
    assert.match(otpInfo.otp, /^\d{6}$/);
    const verifiedUser = auth.confirmPhoneVerification(reg.user, otpInfo.otp);
    assert.equal(verifiedUser.phoneVerified, true);
    assert.match(verifiedUser.recoveryPhoneMasked, /3210$/);

    // Recovery OTP unlocks & resets password
    const recReq = auth.createPasswordRecoveryOtp('secuser');
    assert.equal(recReq.deliverable, true);
    const resetRes = auth.resetPasswordWithRecovery({
      username: 'secuser',
      code: recReq.otp,
      newPassword: 'recoveredPassword3',
    });
    assert.ok(auth.verifyTokenData(resetRes.token));
    assert.equal(auth.verifyTokenData(changed.token), null, 'Previous token must be revoked after recovery');

    // One-time backup code works once and cannot be reused
    const backups = auth.generateBackupCodes(resetRes.user);
    assert.equal(backups.codes.length, 6);
    const backupReset = auth.resetPasswordWithRecovery({
      username: 'secuser',
      code: backups.codes[0],
      newPassword: 'recoveredPassword4',
    });
    assert.equal(backupReset.user.backupCodesRemaining, 5);
    assert.throws(
      () =>
        auth.resetPasswordWithRecovery({
          username: 'secuser',
          code: backups.codes[0],
          newPassword: 'recoveredPassword5',
        }),
      /Invalid or expired recovery code/
    );

    // Generic response for non-existent user (no enumeration)
    const unknownRes = await fetch(`${base}/api/auth/recovery/request`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'nobody_here' }),
    });
    assert.equal(unknownRes.status, 200);
  } finally {
    await new Promise((r) => server.close(r));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
