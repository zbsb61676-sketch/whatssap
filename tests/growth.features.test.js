import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../src/app.js';
import { OwnerAuthService } from '../src/services/auth.service.js';
import { WhatsAppService } from '../src/services/whatsapp.service.js';
import { WorkflowService } from '../src/services/workflow.service.js';

test('Website widget, UPI payment links, Flow presets, multi-language config, and Spam Shield work end-to-end', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-growth-'));
  const auth = new OwnerAuthService({ sessionsBaseDir: tmpDir, sessionsDirName: 'sessions' });
  const service = new WhatsAppService({
    sessionsBaseDir: tmpDir,
    sessionsDirName: 'sessions',
    disableReminderScheduler: true,
    disableCampaignScheduler: true,
  });

  // Mock nemotron.generateReply for widget test
  service.nemotron.generateReply = async (_tid, _jid, msg) => ({
    replyText: `Echo reply: ${msg}`,
    model: 'mock-model',
    toneMode: 'friendly',
  });

  const app = createApp({ service, authService: auth, disableAuthRateLimit: true });
  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;

  try {
    auth.setupPassword('ownerpass123');
    const reg = auth.registerUser({
      username: 'growthuser',
      password: 'Password123!',
      displayName: 'Growth User',
    });
    const tenantId = reg.defaultTenantId;
    const authHeaders = { Authorization: `Bearer ${reg.token}`, 'x-tenant-id': tenantId };
    // Unpaid user is gated from Flow Builder until upgraded
    const lockedRes = await fetch(`${base}/api/whatsapp/workflows/presets`, { headers: authHeaders });
    assert.equal(lockedRes.status, 403);
    auth.adminUpdateUser(reg.user.id, { planId: 'weekly_pro' });

    // 1. Public Widget JS & Chat API
    const wjsRes = await fetch(`${base}/widget.js`);
    assert.equal(wjsRes.status, 200);
    assert.equal(wjsRes.headers.get('access-control-allow-origin'), '*');
    const wjsText = await wjsRes.text();
    assert.match(wjsText, /__waAiWidgetLoaded/);

    const wChatRes = await fetch(`${base}/api/public/widget/${tenantId}/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: 'Do you support WhatsApp OTP?', visitorId: 'v1' }),
    });
    assert.equal(wChatRes.status, 200);
    const wChatJson = await wChatRes.json();
    assert.equal(wChatJson.data.reply, 'Echo reply: Do you support WhatsApp OTP?');

    // 2. Flow Presets API & action_payment_link execution
    const presetsRes = await fetch(`${base}/api/whatsapp/workflows/presets`, { headers: authHeaders });
    assert.equal(presetsRes.status, 200);
    const presetsJson = await presetsRes.json();
    assert.ok(presetsJson.data.length >= 4);

    service.nemotron.updateConfig(tenantId, {
      enabled: true,
      apiKey: 'nvapi-test-key',
      upiId: 'studio@okicici',
      merchantName: 'WhatsApp AI Studio',
      autoLanguageMatch: true,
      spamShieldEnabled: true,
      spamBlockLinks: true,
    });
    const cfg = service.nemotron.getPublicConfig(tenantId);
    assert.equal(cfg.upiId, 'studio@okicici');
    assert.equal(cfg.autoLanguageMatch, true);

    const payMsg = service.buildUpiPaymentMessage(tenantId, { amount: '500', note: 'Pro Plan' });
    assert.match(payMsg, /upi:\/\/pay\?pa=studio@okicici/);
    assert.match(payMsg, /am=510/);
    assert.doesNotMatch(payMsg, /TEST PAYMENT MODE/);

    service.nemotron.updateConfig(tenantId, { upiMode: 'test' });
    const testPayMsg = service.buildUpiPaymentMessage(tenantId, { amount: '1', note: 'Sandbox Check' });
    assert.match(testPayMsg, /TEST PAYMENT MODE/);
    assert.match(testPayMsg, /upi:\/\/pay\?pa=test@upi/);
    service.nemotron.updateConfig(tenantId, { upiMode: 'real' });

    const wfService = new WorkflowService({ sessionsBaseDir: tmpDir, sessionsDirName: 'sessions' });
    const payWf = wfService.saveWorkflow(tenantId, {
      name: 'UPI Flow',
      enabled: true,
      nodes: [
        { id: 't1', type: 'trigger_message', position: { x: 0, y: 0 }, config: { matchType: 'any' } },
        { id: 'p1', type: 'action_payment_link', position: { x: 200, y: 0 }, config: { amount: '999', note: 'Seat' } },
      ],
      edges: [{ id: 'e1', source: 't1', sourceHandle: 'out', target: 'p1' }],
    });
    const payCalls = [];
    await wfService.executeWorkflow(
      tenantId,
      payWf,
      { message: 'pay', sender: '919876543210', dryRun: false },
      { sendPaymentLink: async (_ctx, args) => payCalls.push(args) }
    );
    assert.equal(payCalls.length, 1);
    assert.equal(payCalls[0].amount, '999');

    // 3. Spam Shield auto-block + unblock API
    const sentAlerts = [];
    service.sessions.set(tenantId, {
      tenantId,
      status: 'CONNECTED',
      phoneNumber: '919999900001',
      sock: {
        user: { id: '919999900001:1@s.whatsapp.net' },
        sendMessage: async (jid, payload) => {
          sentAlerts.push({ jid, text: payload?.text || '' });
          return { key: { id: `sp_${sentAlerts.length}` } };
        },
        sendPresenceUpdate: async () => {},
      },
    });

    const spamResult = await service.handleIncomingMessage(tenantId, {
      key: { id: 'm1', remoteJid: '918888877777@s.whatsapp.net', fromMe: false },
      message: { conversation: 'Win free crypto now! http://bit.ly/scam123' },
      pushName: 'Spammer',
    });
    assert.equal(spamResult.skipped, true);
    assert.equal(spamResult.reason, 'spam_shield_blocked');
    assert.ok(service.nemotron.getPublicConfig(tenantId).spamBlockedSenders.includes('918888877777'));
    assert.ok(sentAlerts.some((a) => /Spam Shield Auto-Blocked/.test(a.text)));

    const unblockRes = await fetch(`${base}/api/whatsapp/spam-shield/unblock`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...authHeaders },
      body: JSON.stringify({ sender: '918888877777' }),
    });
    assert.equal(unblockRes.status, 200);
    const unblockJson = await unblockRes.json();
    assert.equal(unblockJson.data.spamBlockedSenders.length, 0);

    // 4. Self-chat /pay slash command (with 2% manual review fee: 300 -> 306)
    const selfPayReply = await service.executeSelfChatControlCommand(tenantId, {
      name: 'pay',
      arg: '300 Order #55',
    });
    assert.match(selfPayReply, /upi:\/\/pay\?pa=studio@okicici/);
    assert.match(selfPayReply, /am=306/);
  } finally {
    await new Promise((r) => server.close(r));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
