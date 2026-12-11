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
    pacerOptions: { minDelayMs: 0, maxDelayMs: 0, enforceQuietHours: false },
  });
  const loginAlertsSent = [];
  svc.sessions.set('tenant-sec-alert', {
    tenantId: 'tenant-sec-alert',
    status: 'CONNECTED',
    phoneNumber: '919999900000',
    sock: {
      user: { id: '919999900000:1@s.whatsapp.net' },
      sendMessage: async (jid, payload) => {
        loginAlertsSent.push({ jid, text: payload?.text || '' });
        return { key: { id: `sec_${loginAlertsSent.length}` } };
      },
      sendPresenceUpdate: async () => {},
    },
  });
  const auth = new OwnerAuthService({
    sessionsBaseDir: tmpDir,
    envPassword: '',
    maxFailedAttempts: 3,
    lockoutWindowMs: 60000,
  });
  const app = createApp({
    service: svc,
    authService: auth,
    disableAuthRateLimit: true,
    geoFetchFn: async () => ({
      ok: true,
      json: async () => ({
        success: true,
        city: 'Bhubaneswar',
        region: 'Odisha',
        country: 'India',
        postal: '751001',
        latitude: 20.2961,
        longitude: 85.8245,
        connection: { isp: 'Reliance Jio' },
      }),
    }),
  });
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

    // 5. Login alert sent to verified recovery WhatsApp with IP, location & device
    const loginRes = await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/124.0.0.0 Safari/537.36',
        'CF-Connecting-IP': '49.42.173.185',
        'CF-IPCity': 'Bhubaneswar',
        'CF-Region': 'Odisha',
        'CF-IPCountry': 'IN',
      },
      body: JSON.stringify({ username: 'secuser', password: 'recoveredPassword4' }),
    });
    assert.equal(loginRes.status, 200);
    await new Promise((r) => setTimeout(r, 80));
    const alertMsg = loginAlertsSent.find((m) => m.jid === '919876543210@s.whatsapp.net');
    assert.ok(alertMsg, 'Expected WhatsApp login alert to be delivered');
    assert.match(alertMsg.text, /49\.42\.173\.185/);
    assert.match(alertMsg.text, /Bhubaneswar, Odisha, India, 751001/);
    assert.match(alertMsg.text, /Reliance Jio/);
    assert.match(alertMsg.text, /maps\.google\.com\/\?q=20\.2961,85\.8245/);
    assert.match(alertMsg.text, /Chrome on Windows/);

    // 6. Active Login Devices window + remote session revocation
    const loginJson1 = await loginRes.json();
    const tokenDev1 = loginJson1.data.token;
    const loginRes2 = await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'User-Agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) Safari/604.1',
        'CF-Connecting-IP': '49.42.173.185',
      },
      body: JSON.stringify({ username: 'secuser', password: 'recoveredPassword4' }),
    });
    const loginJson2 = await loginRes2.json();
    const tokenDev2 = loginJson2.data.token;
    await new Promise((r) => setTimeout(r, 80));

    const sessionsRes = await fetch(`${base}/api/auth/sessions`, {
      headers: { Authorization: `Bearer ${tokenDev2}` },
    });
    const sessionsJson = await sessionsRes.json();
    assert.equal(sessionsRes.status, 200);
    assert.equal(sessionsJson.data.sessions.length, 2);
    assert.equal(sessionsJson.data.sessions[0].isCurrent, true);

    const revokeOthersRes = await fetch(`${base}/api/auth/sessions/revoke-others`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokenDev2}` },
    });
    const revokeOthersJson = await revokeOthersRes.json();
    assert.equal(revokeOthersJson.data.revokedCount, 1);

    // Device 1 token is now revoked (401), Device 2 stays valid (200)
    const dev1Check = await fetch(`${base}/api/auth/sessions`, {
      headers: { Authorization: `Bearer ${tokenDev1}` },
    });
    assert.equal(dev1Check.status, 401);
    const dev2Check = await fetch(`${base}/api/auth/sessions`, {
      headers: { Authorization: `Bearer ${tokenDev2}` },
    });
    assert.equal(dev2Check.status, 200);

    // 7. Passwordless WhatsApp Phone + OTP login (existing verified user + new user auto-signup)
    const otpReqExisting = await fetch(`${base}/api/auth/otp/request`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ phone: '919876543210' }),
    });
    assert.equal(otpReqExisting.status, 200);
    const otpMsg1 = loginAlertsSent.filter((m) => m.jid === '919876543210@s.whatsapp.net').at(-1);
    const code1 = otpMsg1.text.match(/\*(\d{6})\*/)?.[1];
    assert.ok(code1, 'Expected 6-digit login OTP on WhatsApp');
    const otpVerify1 = await fetch(`${base}/api/auth/otp/verify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ phone: '919876543210', code: code1 }),
    });
    const otpVerify1Json = await otpVerify1.json();
    assert.equal(otpVerify1.status, 200);
    assert.equal(otpVerify1Json.data.user.username, 'secuser');
    assert.equal(otpVerify1Json.data.isNewAccount, false);

    // New phone number auto-provisions verified account via OTP
    const otpReqNew = await fetch(`${base}/api/auth/otp/request`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ phone: '919111222333' }),
    });
    assert.equal(otpReqNew.status, 200);
    const otpMsg2 = loginAlertsSent.filter((m) => m.jid === '919111222333@s.whatsapp.net').at(-1);
    const code2 = otpMsg2.text.match(/\*(\d{6})\*/)?.[1];
    assert.ok(code2);
    const otpVerify2 = await fetch(`${base}/api/auth/otp/verify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ phone: '919111222333', code: code2, displayName: 'OTP New User' }),
    });
    const otpVerify2Json = await otpVerify2.json();
    assert.equal(otpVerify2.status, 200);
    assert.equal(otpVerify2Json.data.isNewAccount, true);
    assert.equal(otpVerify2Json.data.user.phoneVerified, true);

    // PageSpeed / SEO checks
    const robotsRes = await fetch(`${base}/robots.txt`);
    assert.equal(robotsRes.status, 200);
    const robotsTxt = await robotsRes.text();
    assert.match(robotsTxt, /User-agent:\s*\*/);
    assert.match(robotsTxt, /Sitemap:\s*https:\/\/www\.whatsaapapiservice\.in\/sitemap\.xml/);

    const sitemapRes = await fetch(`${base}/sitemap.xml`);
    assert.equal(sitemapRes.status, 200);
    const sitemapXml = await sitemapRes.text();
    assert.match(sitemapXml, /<loc>https:\/\/www\.whatsaapapiservice\.in\/<\/loc>/);
    assert.match(sitemapXml, /<loc>https:\/\/www\.whatsaapapiservice\.in\/docs<\/loc>/);
    assert.match(sitemapXml, /<loc>https:\/\/www\.whatsaapapiservice\.in\/use-cases<\/loc>/);

    const adsRes = await fetch(`${base}/ads.txt`);
    assert.equal(adsRes.status, 200);

    const llmsRes = await fetch(`${base}/llms.txt`);
    assert.equal(llmsRes.status, 200);
    const llmsTxt = await llmsRes.text();
    assert.match(llmsTxt, /^# WhatsApp AI Studio/m);
    assert.match(llmsTxt, /\[.*\]\(https:\/\//);

    const ardRes = await fetch(`${base}/.well-known/ard.json`);
    assert.equal(ardRes.status, 200);
    const ardJson = await ardRes.json();
    assert.equal(ardJson.specVersion, '0.91');
    assert.ok(Array.isArray(ardJson.entries) && ardJson.entries.length >= 1);
    assert.match(ardJson.entries[0].identifier, /^urn:air:/);
  } finally {
    await new Promise((r) => server.close(r));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
