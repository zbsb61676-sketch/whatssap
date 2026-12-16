import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../src/app.js';
import { OwnerAuthService } from '../src/services/auth.service.js';
import { PaymentVerifyService, calculatePaymentAmounts } from '../src/services/payment.verify.service.js';
import { WhatsAppService } from '../src/services/whatsapp.service.js';

test('PaymentVerifyService computes 2% manual fee, flags edited screenshots, requires approval, and blocks duplicate UTRs', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-payverify-'));
  try {
    const calc = calculatePaymentAmounts(500);
    assert.equal(calc.baseAmount, 500);
    assert.equal(calc.manualFee, 10);
    assert.equal(calc.manualTotal, 510);

    const pv = new PaymentVerifyService({ sessionsRoot: tmpDir });
    const pending = pv.recordPendingPayment('t1', {
      jid: '919876543210@s.whatsapp.net',
      amount: '500',
      note: 'Course Fee',
      upiId: '6372971148@postbank',
      mode: 'real',
    });
    assert.equal(pending.status, 'pending');
    assert.equal(pending.manualTotal, '510');

    // Edited/AI screenshot must be flagged as fraud
    const fraud = pv.submitPaymentProof('t1', {
      jid: '919876543210@s.whatsapp.net',
      utr: '123456789012',
      amount: '510',
      upiId: '6372971148@postbank',
      statusText: 'paid',
      editedSuspected: true,
      fraudReason: 'Mismatched font on UTR digits',
    });
    assert.equal(fraud.flaggedFraud, true);
    assert.equal(fraud.payment.status, 'flagged_fraud');

    // New pending payment, underpayment rejected (must pay 510 incl 2% fee)
    pv.recordPendingPayment('t1', {
      jid: '919876543210@s.whatsapp.net',
      amount: '500',
      note: 'Course Fee 2',
      upiId: '6372971148@postbank',
    });
    const under = pv.submitPaymentProof('t1', {
      jid: '919876543210@s.whatsapp.net',
      utr: '429105837192',
      amount: '500',
      upiId: '6372971148@postbank',
      statusText: 'paid',
    });
    assert.equal(under.submitted, false);
    assert.equal(under.reason, 'amount_mismatch');

    // Valid proof moves to awaiting_approval (NOT auto-verified)
    const submitted = pv.submitPaymentProof('t1', {
      jid: '919876543210@s.whatsapp.net',
      utr: '429105837192',
      amount: '510',
      upiId: '6372971148@postbank',
      statusText: 'Success',
    });
    assert.equal(submitted.awaitingApproval, true);
    assert.equal(submitted.payment.status, 'awaiting_approval');

    // Owner approves
    const approved = pv.approvePayment('t1', '429105837192');
    assert.equal(approved.approved, true);
    assert.equal(approved.payment.status, 'verified');

    // Block duplicate UTR reuse
    pv.recordPendingPayment('t1', {
      jid: '919111222333@s.whatsapp.net',
      amount: '500',
      note: 'Second Order',
      upiId: '6372971148@postbank',
    });
    const dup = pv.submitPaymentProof('t1', {
      jid: '919111222333@s.whatsapp.net',
      utr: '429105837192',
      amount: '510',
      upiId: '6372971148@postbank',
      statusText: 'Paid',
    });
    assert.equal(dup.submitted, false);
    assert.equal(dup.reason, 'duplicate_utr');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('WhatsAppService sends PDF bill first, then UPI QR, handles fraud alerts, and /approve confirms payment', async () => {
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
    const regUser = auth.registerUser({
      username: 'payuser',
      password: 'Password123!',
      displayName: 'Pay Regular User',
    });
    const blockedRes = await fetch(`${base}/api/whatsapp/payments`, {
      headers: { Authorization: `Bearer ${regUser.token}`, 'x-tenant-id': regUser.defaultTenantId },
    });
    assert.equal(blockedRes.status, 403);

    const reg = auth.loginUser({ username: 'admin', password: 'ownerpass123' });
    const tenantId = reg.user?.defaultTenantId || 'tenant-101';
    const authHeaders = { Authorization: `Bearer ${reg.token}`, 'x-tenant-id': tenantId };

    service.nemotron.updateConfig(tenantId, {
      enabled: true,
      apiKey: 'nvapi-test-key',
      upiId: '6372971148@postbank',
      merchantName: 'Guru Prasad',
      upiMode: 'real',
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

    // 1. Send UPI payment -> PDF Bill FIRST, then QR PNG
    const qrRes = await service.sendUpiPayment(tenantId, '919876543210@s.whatsapp.net', {
      amount: '500',
      note: 'Course Seat',
    });
    assert.equal(qrRes.billSent, true);
    assert.equal(qrRes.qrSent, true);
    assert.equal(qrRes.baseAmount, 500);
    assert.equal(qrRes.manualTotal, 510);
    assert.ok(Buffer.isBuffer(sentMsgs[0].payload.document), 'PDF bill must be sent first');
    assert.equal(sentMsgs[0].payload.mimetype, 'application/pdf');
    assert.ok(Buffer.isBuffer(sentMsgs[1].payload.image), 'UPI QR image must be sent second');
    assert.match(sentMsgs[1].payload.caption, /upi:\/\/pay\?pa=/, 'Payment link must be included alongside QR');

    // 2. Customer replies with 12-digit UTR -> awaiting approval + owner prompted
    const res = await service.handleIncomingMessage(tenantId, {
      key: { id: 'u1', remoteJid: '919876543210@s.whatsapp.net', fromMe: false },
      message: { conversation: 'Paid! My UTR is 512345678901' },
      pushName: 'Buyer',
    });
    assert.equal(res.awaitingApproval, true);
    assert.equal(res.utr, '512345678901');
    assert.ok(sentMsgs.some((m) => m.jid === '919999900002@s.whatsapp.net' && /\/approve 512345678901/.test(m.payload.text || '')));

    // 3. Owner approves via Self-Chat /approve -> customer receives Payment Confirmed
    const approveOut = await service.executeSelfChatControlCommand(tenantId, {
      name: 'approve_payment',
      arg: '512345678901',
    });
    assert.match(approveOut, /Approved payment/);
    assert.ok(sentMsgs.some((m) => m.jid === '919876543210@s.whatsapp.net' && /Payment Confirmed/.test(m.payload.text || '')));

    // 4. Fraud notification check
    service.notifyPaymentFraud(tenantId, '919876543210@s.whatsapp.net', {
      utr: '999988887777',
      fraudReason: 'AI-edited font detected',
    });
    assert.ok(sentMsgs.some((m) => m.jid === '919999900002@s.whatsapp.net' && /FRAUD ALERT/.test(m.payload.text || '')));

    // 5. REST endpoints GET /api/whatsapp/payments and POST /api/whatsapp/payments/send
    const sendApiRes = await fetch(`${base}/api/whatsapp/payments/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...authHeaders },
      body: JSON.stringify({ phone: '919111222333', amount: '100', note: 'API Bill' }),
    });
    assert.equal(sendApiRes.status, 201);
    const sendApiJson = await sendApiRes.json();
    assert.equal(sendApiJson.data.manualTotal, 102);

    const payListRes = await fetch(`${base}/api/whatsapp/payments`, { headers: authHeaders });
    assert.equal(payListRes.status, 200);
    const payListJson = await payListRes.json();
    assert.equal(payListJson.data.length, 2);
    assert.equal(payListJson.data[1].status, 'verified');
    assert.equal(payListJson.data[1].manualTotal, '510');

    // 6. Live ZapUPI Checkout Link + Customer Webhook Auto-Confirmation
    service.zapupi = {
      createOrder: async ({ orderId, amount }) => ({
        orderId,
        txnId: 'ZAPTXN1',
        environment: 'live',
        paymentUrl: `https://pay.zapupi.com/pay/${orderId}?am=${amount}`,
      }),
      checkOrderStatus: async ({ orderId }) => ({
        httpOk: true,
        status: 'success',
        amount: 250,
        txnId: 'ZAPTXN1',
        utr: '612345678901',
      }),
    };
    service.nemotron.updateConfig(tenantId, { zapUpiKey: 'zap_live_secret_123', upiMode: 'real' });
    const zapSent = await service.sendUpiPayment(tenantId, '919777666555@s.whatsapp.net', {
      amount: '250',
      note: 'Instant Order',
    });
    assert.ok(zapSent.orderId.startsWith('CUST_'));
    assert.match(zapSent.checkoutUrl, /^https:\/\/pay\.zapupi\.com\/pay\/CUST_/);
    assert.ok(sentMsgs.some((m) => m.jid === '919777666555@s.whatsapp.net' && m.payload.caption?.includes(zapSent.checkoutUrl)));

    const whRes = await fetch(`${base}/api/public/zapupi/customer-webhook/${tenantId}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-forwarded-for': '72.61.225.127' },
      body: JSON.stringify({ order_id: zapSent.orderId, status: 'success', amount: 250, utr: '612345678901' }),
    });
    assert.equal(whRes.status, 200);
    const whJson = await whRes.json();
    assert.equal(whJson.data.verified, true);
    assert.equal(whJson.data.payment.status, 'verified');
    assert.ok(sentMsgs.some((m) => m.jid === '919777666555@s.whatsapp.net' && /Instant ZapUPI Payment Confirmed/.test(m.payload.text || '')));

    // 7. In-Site Screenshot Upload -> Vision UTR Extraction + ZapUPI UTR Match
    const zapOrder2 = await service.sendUpiPayment(tenantId, '919666555444@s.whatsapp.net', {
      amount: '250',
      note: 'Screenshot Match Test',
    });
    service.zapupi.checkOrderStatus = async () => ({
      httpOk: true,
      status: 'success',
      amount: 250,
      txnId: 'ZAPTXN2',
      utr: '712345678901',
    });
    service.nemotron.generateReply = async () => ({
      replyText: '[[VERIFY_PAYMENT:paid|250|712345678901|6372971148@postbank|no|]]',
    });
    const fakePngBase64 = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
      'base64'
    ).toString('base64');

    const ssRes = await fetch(`${base}/api/whatsapp/payments/verify-screenshot`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...authHeaders },
      body: JSON.stringify({
        orderId: zapOrder2.orderId,
        mimeType: 'image/png',
        dataBase64: `data:image/png;base64,${fakePngBase64}`,
      }),
    });
    assert.equal(ssRes.status, 200);
    const ssJson = await ssRes.json();
    assert.equal(ssJson.data.verified, true);
    assert.equal(ssJson.data.zapUpiMatched, true);
    assert.equal(ssJson.data.extracted.utr, '712345678901');
    assert.equal(ssJson.data.zapUpiCheck.utrMatched, true);
  } finally {
    await new Promise((r) => server.close(r));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Payment upgrades: auto-confirm, PAID PDF receipt + auto-delivery, expiry reminders, ledger, refund, and CSV export', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-pay-up-'));
  const auth = new OwnerAuthService({ sessionsBaseDir: tmpDir, sessionsDirName: 'sessions' });
  const service = new WhatsAppService({
    sessionsBaseDir: tmpDir,
    sessionsDirName: 'sessions',
    disableReminderScheduler: true,
    disableCampaignScheduler: true,
    disablePaymentPoller: true,
    pacerOptions: { minDelayMs: 0, maxDelayMs: 0, enforceQuietHours: false },
  });
  const app = createApp({ service, authService: auth, disableAuthRateLimit: true });
  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;

  try {
    auth.setupPassword('ownerpass123');
    const reg = auth.loginUser({ username: 'admin', password: 'ownerpass123' });
    const tenantId = reg.user?.defaultTenantId || 'tenant-101';
    const authHeaders = { Authorization: `Bearer ${reg.token}`, 'x-tenant-id': tenantId };

    service.nemotron.updateConfig(tenantId, {
      enabled: true,
      apiKey: 'nvapi-test-key',
      upiId: '6372971148@postbank',
      merchantName: 'Guru Store',
      upiMode: 'real',
      paymentAutoConfirm: true,
      paymentExpiryMinutes: 10,
      paymentDeliveryText: 'Download your course here: https://example.com/course',
    });

    const sentMsgs = [];
    service.sessions.set(tenantId, {
      tenantId,
      status: 'CONNECTED',
      phoneNumber: '919999900003',
      sock: {
        user: { id: '919999900003:1@s.whatsapp.net' },
        sendMessage: async (jid, payload) => {
          sentMsgs.push({ jid, payload });
          return { key: { id: `up_${sentMsgs.length}` } };
        },
        sendPresenceUpdate: async () => {},
      },
    });

    // 1. Send payment & auto-confirm safe manual proof -> sends PAID PDF receipt + auto-delivery
    const p1 = service.paymentVerify.recordPendingPayment(tenantId, {
      jid: '919876500001@s.whatsapp.net',
      amount: '100',
      note: 'Ebook',
      upiId: '6372971148@postbank',
      expiryMinutes: 10,
    });
    service.nemotron.generateReply = async () => ({
      replyText: '[[VERIFY_PAYMENT:paid|102|812345678901|6372971148@postbank|no|]]',
    });
    const fakePng = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
      'base64'
    ).toString('base64');
    const ssRes = await fetch(`${base}/api/whatsapp/payments/verify-screenshot`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...authHeaders },
      body: JSON.stringify({
        orderId: p1.id,
        mimeType: 'image/png',
        dataBase64: `data:image/png;base64,${fakePng}`,
      }),
    });
    const ssJson = await ssRes.json();
    assert.equal(ssRes.status, 200);
    assert.equal(ssJson.data.verified, true);
    assert.equal(ssJson.data.autoConfirmed, true);

    const pdfReceipt = sentMsgs.find((m) => m.payload?.fileName === `receipt_${p1.id}.pdf`);
    assert.ok(pdfReceipt, 'PAID PDF receipt must be sent');
    assert.match(pdfReceipt.payload.document.toString('utf8'), /\[PAID\] PAYMENT RECEIPT/);
    const deliveryMsg = sentMsgs.find((m) => String(m.payload?.text || '').includes('Download your course here'));
    assert.ok(deliveryMsg, 'Auto-delivery fulfillment message must be sent');

    // 2. Payment expiry & half-TTL reminder
    const p2 = service.paymentVerify.recordPendingPayment(tenantId, {
      jid: '919876500002@s.whatsapp.net',
      amount: '200',
      note: 'VIP Pass',
      upiId: '6372971148@postbank',
      expiryMinutes: 10,
    });
    const maint1 = await service.runPaymentMaintenanceCycle(tenantId, Date.now() + 6 * 60_000);
    assert.equal(maint1.remindersSent, 1);
    assert.equal(maint1.expiredCount, 0);
    assert.ok(sentMsgs.some((m) => String(m.payload?.text || '').includes('Payment Reminder')));

    const maint2 = await service.runPaymentMaintenanceCycle(tenantId, Date.now() + 12 * 60_000);
    assert.equal(maint2.expiredCount, 1);
    assert.equal(service.paymentVerify.getByOrderId(tenantId, p2.id).status, 'expired');

    // 3. Revenue Ledger + Refund + CSV export
    const ledger1 = await (await fetch(`${base}/api/whatsapp/payments/ledger`, { headers: authHeaders })).json();
    assert.equal(ledger1.data.verifiedCount, 1);
    assert.equal(ledger1.data.totalRevenue, 102);
    assert.equal(ledger1.data.manualFeesCollected, 2);
    assert.equal(ledger1.data.expiredCount, 1);

    const refRes = await fetch(`${base}/api/whatsapp/payments/${encodeURIComponent(p1.id)}/refund`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...authHeaders },
      body: JSON.stringify({ reason: 'Customer requested cancellation' }),
    });
    assert.equal(refRes.status, 200);
    assert.ok(sentMsgs.some((m) => String(m.payload?.text || '').includes('Payment Refunded')));

    const ledger2 = await (await fetch(`${base}/api/whatsapp/payments/ledger`, { headers: authHeaders })).json();
    assert.equal(ledger2.data.refundedCount, 1);
    assert.equal(ledger2.data.refundedTotal, 102);

    const csvRes = await fetch(`${base}/api/whatsapp/payments/export.csv`, { headers: authHeaders });
    assert.equal(csvRes.status, 200);
    const csvText = await csvRes.text();
    assert.match(csvText, /id,orderId,jid,status/);
    assert.match(csvText, new RegExp(p1.id));
  } finally {
    await new Promise((r) => server.close(r));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Payment verification forensics: editor metadata, duplicate screenshot hash, fake UTR, repeat auto-block & Bank SMS webhook', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-pay-sec-'));
  const auth = new OwnerAuthService({ sessionsBaseDir: tmpDir, sessionsDirName: 'sessions' });
  const service = new WhatsAppService({
    sessionsBaseDir: tmpDir,
    sessionsDirName: 'sessions',
    disableReminderScheduler: true,
    disableCampaignScheduler: true,
    disablePaymentPoller: true,
    pacerOptions: { minDelayMs: 0, maxDelayMs: 0, enforceQuietHours: false },
  });
  const app = createApp({ service, authService: auth, disableAuthRateLimit: true });
  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;

  try {
    auth.setupPassword('ownerpass123');
    const reg = auth.loginUser({ username: 'admin', password: 'ownerpass123' });
    const tenantId = reg.user?.defaultTenantId || 'tenant-101';
    const authHeaders = { Authorization: `Bearer ${reg.token}`, 'x-tenant-id': tenantId };

    service.nemotron.updateConfig(tenantId, {
      enabled: true,
      apiKey: 'nvapi-test-key',
      upiId: '6372971148@postbank',
      merchantName: 'Sec Store',
      upiMode: 'real',
      bankSmsSecret: 'sms_secret_999',
      paymentDeliveryText: 'Unlocked via Bank SMS!',
    });

    const sentMsgs = [];
    service.sessions.set(tenantId, {
      tenantId,
      status: 'CONNECTED',
      phoneNumber: '919999900004',
      sock: {
        user: { id: '919999900004:1@s.whatsapp.net' },
        sendMessage: async (jid, payload) => {
          sentMsgs.push({ jid, payload });
          return { key: { id: `sec_${sentMsgs.length}` } };
        },
        sendPresenceUpdate: async () => {},
      },
    });

    // 1. Editor metadata signature (Adobe Photoshop) caught BEFORE Vision AI
    const pFraud = service.paymentVerify.recordPendingPayment(tenantId, {
      jid: '919111100001@s.whatsapp.net',
      amount: '300',
      note: 'Bundle',
      upiId: '6372971148@postbank',
    });
    const psBuffer = Buffer.from('\x89PNG\r\n\x1a\n...Adobe Photoshop CC 2025...');
    const psRes = await fetch(`${base}/api/whatsapp/payments/verify-screenshot`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...authHeaders },
      body: JSON.stringify({ orderId: pFraud.id, mimeType: 'image/png', dataBase64: psBuffer.toString('base64') }),
    });
    const psJson = await psRes.json();
    assert.equal(psJson.data.flaggedFraud, true);
    assert.ok(psJson.data.riskScore >= 50);
    assert.ok(psJson.data.riskSignals.includes('editor_metadata_detected'));

    // 2. Second fraud strike from same JID triggers auto-block
    const pFraud2 = service.paymentVerify.recordPendingPayment(tenantId, {
      jid: '919111100001@s.whatsapp.net',
      amount: '300',
      note: 'Bundle 2',
      upiId: '6372971148@postbank',
    });
    const psRes2 = await fetch(`${base}/api/whatsapp/payments/verify-screenshot`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...authHeaders },
      body: JSON.stringify({ orderId: pFraud2.id, mimeType: 'image/png', dataBase64: psBuffer.toString('base64') }),
    });
    const psJson2 = await psRes2.json();
    assert.equal(psJson2.data.flaggedFraud, true);
    assert.ok(service.nemotron.getConfig(tenantId).spamBlockedSenders.includes('919111100001'));

    // 3. Implausible UTR & Stale Screenshot rejection
    const implausible = service.paymentVerify.submitPaymentProof(tenantId, {
      jid: '919222200002@s.whatsapp.net',
      utr: '123456789012',
    });
    assert.equal(implausible.submitted, false);
    assert.equal(implausible.reason, 'implausible_utr');

    // 4. Duplicate screenshot hash rejection (even with a different UTR)
    const pDup = service.paymentVerify.recordPendingPayment(tenantId, {
      jid: '919333300003@s.whatsapp.net',
      amount: '150',
      note: 'Plan',
      upiId: '6372971148@postbank',
    });
    const cleanProof = service.paymentVerify.submitPaymentProof(tenantId, {
      jid: '919333300003@s.whatsapp.net',
      utr: '512345678901',
      amount: '153',
      imageHash: 'hash_abc_123',
    });
    assert.equal(cleanProof.submitted, true);
    const pDup2 = service.paymentVerify.recordPendingPayment(tenantId, {
      jid: '919444400004@s.whatsapp.net',
      amount: '150',
      note: 'Plan 2',
      upiId: '6372971148@postbank',
    });
    const dupHashRes = service.paymentVerify.submitPaymentProof(tenantId, {
      jid: '919444400004@s.whatsapp.net',
      utr: '612345678909',
      amount: '153',
      imageHash: 'hash_abc_123',
    });
    assert.equal(dupHashRes.flaggedFraud, true);
    assert.equal(dupHashRes.reason, 'duplicate_screenshot');
    assert.ok(pDup.id && pDup2.id);

    // 5. Real Bank Credit SMS webhook auto-matches & verifies pending payment + sends PAID PDF receipt
    const pSms = service.paymentVerify.recordPendingPayment(tenantId, {
      jid: '919555500005@s.whatsapp.net',
      amount: '500',
      note: 'Pro Pack',
      upiId: '6372971148@postbank',
    });
    const badSms = await fetch(`${base}/api/public/payments/bank-sms/${tenantId}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-bank-sms-secret': 'wrong' },
      body: JSON.stringify({ sms: 'Credited Rs.510.00 via UPI/987654321099' }),
    });
    assert.equal(badSms.status, 401);

    const okSms = await fetch(`${base}/api/public/payments/bank-sms/${tenantId}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-bank-sms-secret': 'sms_secret_999' },
      body: JSON.stringify({ sms: 'A/c XX1234 credited by Rs.510.00 on 15-12-26. UPI Ref No 987654321099' }),
    });
    assert.equal(okSms.status, 200);
    const okSmsJson = await okSms.json();
    assert.equal(okSmsJson.data.matched, true);
    assert.equal(okSmsJson.data.verified, true);
    assert.equal(okSmsJson.data.utr, '987654321099');
    assert.equal(service.paymentVerify.getByOrderId(tenantId, pSms.id).status, 'verified');
    assert.ok(sentMsgs.some((m) => m.payload?.fileName === `receipt_${pSms.id}.pdf`));
    assert.ok(sentMsgs.some((m) => String(m.payload?.text || '').includes('Unlocked via Bank SMS!')));

    // 6. MobiKwik Android Notification Listener (amount-only notification without 12-digit UTR)
    const pMkNotif = service.paymentVerify.recordPendingPayment(tenantId, {
      jid: '919555500006@s.whatsapp.net',
      amount: '100',
      note: 'MK Notif Pack',
      upiId: '6372971148@postbank',
    });
    const mkNotifRes = await fetch(`${base}/api/public/payments/bank-sms/${tenantId}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-bank-sms-secret': 'sms_secret_999' },
      body: JSON.stringify({
        sms: 'Payment Received - Received ₹102.00 from Guru Prasad Behera via UPI',
        source: 'mobikwik_notification',
        packageName: 'com.mobikwik_new',
      }),
    });
    assert.equal(mkNotifRes.status, 200);
    const mkNotifJson = await mkNotifRes.json();
    assert.equal(mkNotifJson.data.matched, true);
    assert.equal(mkNotifJson.data.verified, true);
    assert.equal(service.paymentVerify.getByOrderId(tenantId, pMkNotif.id).status, 'verified');
    assert.equal(service.paymentVerify.getByOrderId(tenantId, pMkNotif.id).method, 'mobikwik_notification_auto');
    assert.ok(sentMsgs.some((m) => m.payload?.fileName === `receipt_${pMkNotif.id}.pdf`));
  } finally {
    await new Promise((r) => server.close(r));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('MobiKwikService OTP login, history UTR extraction, screenshot match, and /mobikwik/sync', async () => {
  const { MobiKwikService, extractMobiKwikTransactions } = await import('../src/services/mobikwik.service.js');

  // HTML history fallback extraction
  const htmlTxns = extractMobiKwikTransactions(
    '<div>UPI Received Rs. 408.00 Ref 445566778899</div><div>Paid to Amazon Rs. 200 Ref 112233445566</div>'
  );
  assert.equal(htmlTxns.length, 1);
  assert.equal(htmlTxns[0].utr, '445566778899');
  assert.equal(htmlTxns[0].amount, 408);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-pay-mk-'));
  const auth = new OwnerAuthService({ sessionsBaseDir: tmpDir, sessionsDirName: 'sessions' });
  const mobikwik = new MobiKwikService({
    sessionsRoot: path.join(tmpDir, 'sessions'),
    fetchFn: async (url) => {
      if (url.includes('/p/otp/v1/generate')) {
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ success: true, data: { requestProcessTimeId: 'ref_mk_1' } }),
        };
      }
      if (url.includes('/p/account/onboard/verify/v3')) {
        return {
          ok: true,
          status: 200,
          headers: new Map(),
          text: async () => JSON.stringify({ success: true, data: { token: 'mk_jwt_token_123' } }),
        };
      }
      if (url.includes('/wallet/history')) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              data: {
                transactions: [
                  { type: 'credit', status: 'success', amount: 306, utr: '778899001122', date: '2026-12-15' },
                  { type: 'debit', status: 'success', amount: 100, utr: '999988887777', date: '2026-12-15' },
                  { type: 'credit', status: 'success', amount: 510, rrn: '667788990011', date: '2026-12-15' },
                ],
              },
            }),
        };
      }
      return { ok: false, status: 404, text: async () => '{}' };
    },
  });

  const service = new WhatsAppService({
    sessionsBaseDir: tmpDir,
    sessionsDirName: 'sessions',
    disableReminderScheduler: true,
    disableCampaignScheduler: true,
    disablePaymentPoller: true,
    mobikwik,
    pacerOptions: { minDelayMs: 0, maxDelayMs: 0, enforceQuietHours: false },
  });
  const app = createApp({ service, authService: auth, disableAuthRateLimit: true });
  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;

  try {
    auth.setupPassword('ownerpass123');
    const reg = auth.loginUser({ username: 'admin', password: 'ownerpass123' });
    const tenantId = reg.user?.defaultTenantId || 'tenant-101';
    const authHeaders = { Authorization: `Bearer ${reg.token}`, 'x-tenant-id': tenantId };

    service.nemotron.updateConfig(tenantId, {
      enabled: true,
      apiKey: 'nvapi-test-key',
      upiId: '9876543210@ikwik',
      merchantName: 'MK Store',
      upiMode: 'real',
      paymentDeliveryText: 'Delivered via MobiKwik match!',
    });

    const sentMsgs = [];
    service.sessions.set(tenantId, {
      tenantId,
      status: 'CONNECTED',
      phoneNumber: '919999900005',
      sock: {
        user: { id: '919999900005:1@s.whatsapp.net' },
        sendMessage: async (jid, payload) => {
          sentMsgs.push({ jid, payload });
          return { key: { id: `mk_${sentMsgs.length}` } };
        },
        sendPresenceUpdate: async () => {},
      },
    });

    // 1. Send OTP & Verify OTP
    const otpSend = await fetch(`${base}/api/whatsapp/payments/mobikwik/send-otp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...authHeaders },
      body: JSON.stringify({ phone: '9876543210' }),
    });
    assert.equal(otpSend.status, 200);
    const otpSendJson = await otpSend.json();
    assert.equal(otpSendJson.data.otpRef, 'ref_mk_1');

    const otpVerify = await fetch(`${base}/api/whatsapp/payments/mobikwik/verify-otp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...authHeaders },
      body: JSON.stringify({ phone: '9876543210', otp: '123456', otpRef: 'ref_mk_1' }),
    });
    assert.equal(otpVerify.status, 200);
    assert.equal((await otpVerify.json()).data.connected, true);

    // 2. Screenshot verification auto-matches UTR 778899001122 against MobiKwik history
    const p1 = service.paymentVerify.recordPendingPayment(tenantId, {
      jid: '919666600001@s.whatsapp.net',
      amount: '300',
      note: 'MK Order',
      upiId: '9876543210@ikwik',
    });
    service.nemotron.generateReply = async () => ({
      replyText: '[[VERIFY_PAYMENT:paid|306|778899001122|9876543210@ikwik|no|]]',
    });
    const fakePng = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
      'base64'
    ).toString('base64');
    const ssRes = await fetch(`${base}/api/whatsapp/payments/verify-screenshot`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...authHeaders },
      body: JSON.stringify({ orderId: p1.id, mimeType: 'image/png', dataBase64: `data:image/png;base64,${fakePng}` }),
    });
    const ssJson = await ssRes.json();
    assert.equal(ssRes.status, 200);
    assert.equal(ssJson.data.verified, true);
    assert.equal(ssJson.data.mobikwikMatched, true);
    assert.ok(sentMsgs.some((m) => m.payload?.fileName === `receipt_${p1.id}.pdf`));

    // 3. /mobikwik/sync auto-matches pending payment with UTR 667788990011
    const p2 = service.paymentVerify.recordPendingPayment(tenantId, {
      jid: '919666600002@s.whatsapp.net',
      amount: '500',
      note: 'MK Sync Order',
      upiId: '9876543210@ikwik',
    });
    const syncRes = await fetch(`${base}/api/whatsapp/payments/mobikwik/sync`, {
      method: 'POST',
      headers: authHeaders,
    });
    assert.equal(syncRes.status, 200);
    const syncJson = await syncRes.json();
    assert.equal(syncJson.data.matchedCount, 1);
    assert.equal(service.paymentVerify.getByOrderId(tenantId, p2.id).status, 'verified');
    assert.equal(service.paymentVerify.getByOrderId(tenantId, p2.id).method, 'mobikwik_auto');
  } finally {
    await new Promise((r) => server.close(r));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
