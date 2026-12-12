import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../src/app.js';
import { OwnerAuthService } from '../src/services/auth.service.js';
import { PaymentVerifyService } from '../src/services/payment.verify.service.js';
import { WhatsAppService } from '../src/services/whatsapp.service.js';

test('PaymentVerifyService records pending payments, verifies 12-digit UTRs, and blocks duplicate/mismatched proofs', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-payverify-'));
  try {
    const pv = new PaymentVerifyService({ sessionsRoot: tmpDir });
    const pending = pv.recordPendingPayment('t1', {
      jid: '919876543210@s.whatsapp.net',
      amount: '499',
      note: 'Course Fee',
      upiId: '6372971148@postbank',
      mode: 'real',
    });
    assert.equal(pending.status, 'pending');
    assert.ok(pv.getLatestPendingPayment('t1', '919876543210@s.whatsapp.net'));

    // Reject underpayment
    const under = pv.verifyPaymentProof('t1', {
      jid: '919876543210@s.whatsapp.net',
      utr: '123456789012',
      amount: '100',
      upiId: '6372971148@postbank',
      statusText: 'paid',
    });
    assert.equal(under.verified, false);
    assert.equal(under.reason, 'amount_mismatch');

    // Reject wrong UPI ID
    const wrongUpi = pv.verifyPaymentProof('t1', {
      jid: '919876543210@s.whatsapp.net',
      utr: '123456789012',
      amount: '499',
      upiId: 'other@upi',
      statusText: 'paid',
    });
    assert.equal(wrongUpi.verified, false);
    assert.equal(wrongUpi.reason, 'upi_mismatch');

    // Valid verification
    const ok = pv.verifyPaymentProof('t1', {
      jid: '919876543210@s.whatsapp.net',
      utr: '429105837192',
      amount: '499',
      upiId: '6372971148@postbank',
      statusText: 'Success',
    });
    assert.equal(ok.verified, true);
    assert.equal(ok.payment.status, 'verified');

    // Block duplicate UTR reuse
    pv.recordPendingPayment('t1', {
      jid: '919111222333@s.whatsapp.net',
      amount: '499',
      note: 'Second Order',
      upiId: '6372971148@postbank',
    });
    const dup = pv.verifyPaymentProof('t1', {
      jid: '919111222333@s.whatsapp.net',
      utr: '429105837192',
      amount: '499',
      upiId: '6372971148@postbank',
      statusText: 'Paid',
    });
    assert.equal(dup.verified, false);
    assert.equal(dup.reason, 'duplicate_utr');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('WhatsAppService sends UPI QR, auto-verifies incoming 12-digit UTR, alerts owner, and exposes /api/whatsapp/payments', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-payint-'));
  const auth = new OwnerAuthService({ sessionsBaseDir: tmpDir, sessionsDirName: 'sessions' });
  const service = new WhatsAppService({
    sessionsBaseDir: tmpDir,
    sessionsDirName: 'sessions',
    disableReminderScheduler: true,
    disableCampaignScheduler: true,
    pacerOptions: { minDelayMs: 0, maxDelayMs: 0, enforceQuietHours: false },
  });
  const app = createApp({ service, authService: auth, disableAuthRateLimit: true });
  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;

  try {
    auth.setupPassword('ownerpass123');
    const reg = auth.registerUser({
      username: 'payowner',
      password: 'Password123!',
      displayName: 'Pay Owner',
    });
    const tenantId = reg.defaultTenantId;
    const authHeaders = { Authorization: `Bearer ${reg.token}`, 'x-tenant-id': tenantId };

    service.nemotron.updateConfig(tenantId, {
      enabled: true,
      apiKey: 'nvapi-test-key',
      upiId: '6372971148@postbank',
      merchantName: 'Guru Prasad',
      upiMode: 'real',
      smartBatchingEnabled: false,
      batchWindowMs: 0,
    });

    const sentMsgs = [];
    service.sessions.set(tenantId, {
      tenantId,
      status: 'CONNECTED',
      phoneNumber: '919999900002',
      sock: {
        user: { id: '919999900002:1@s.whatsapp.net' },
        sendMessage: async (jid, payload) => {
          sentMsgs.push({ jid, payload });
          return { key: { id: `pv_${sentMsgs.length}` } };
        },
        sendPresenceUpdate: async () => {},
      },
    });

    // 1. Send UPI QR to customer
    const qrRes = await service.sendUpiPayment(tenantId, '919876543210@s.whatsapp.net', {
      amount: '499',
      note: 'Course Seat',
    });
    assert.equal(qrRes.qrSent, true);
    assert.ok(Buffer.isBuffer(sentMsgs[0].payload.image));

    // 2. Customer replies with 12-digit UTR
    const res = await service.handleIncomingMessage(tenantId, {
      key: { id: 'u1', remoteJid: '919876543210@s.whatsapp.net', fromMe: false },
      message: { conversation: 'Paid! My UTR is 512345678901' },
      pushName: 'Buyer',
    });
    assert.equal(res.paymentVerified, true);
    assert.equal(res.utr, '512345678901');
    assert.ok(sentMsgs.some((m) => m.jid === '919999900002@s.whatsapp.net' && /UPI Payment Verified/.test(m.payload.text || '')));
    assert.ok(sentMsgs.some((m) => m.jid === '919876543210@s.whatsapp.net' && /Payment Confirmed/.test(m.payload.text || '')));

    // 3. Check REST endpoint GET /api/whatsapp/payments
    const payListRes = await fetch(`${base}/api/whatsapp/payments`, { headers: authHeaders });
    assert.equal(payListRes.status, 200);
    const payListJson = await payListRes.json();
    assert.equal(payListJson.data.length, 1);
    assert.equal(payListJson.data[0].status, 'verified');
    assert.equal(payListJson.data[0].utr, '512345678901');
  } finally {
    await new Promise((r) => server.close(r));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
