import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { OwnerAuthService } from '../src/services/auth.service.js';
import {
  GrowthService,
  buildExtractiveHandoffSummary,
  detectLeadSource,
  isSafeHttpsWebhookUrl,
} from '../src/services/growth.service.js';
import { NemotronService } from '../src/services/nemotron.service.js';
import { extractIncomingMessageText } from '../src/services/whatsapp.helpers.js';
import { WorkflowService } from '../src/services/workflow.service.js';

const createTempDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'wa-growth-test-'));

test('Ad attribution detects built-in and custom keyword sources', () => {
  assert.equal(detectLeadSource('Hi saw your instagram reel'), 'Instagram');
  assert.equal(detectLeadSource('Coming from FB ad'), 'Facebook Ad');
  assert.equal(detectLeadSource('CODE_YT99 hello', 'code_yt99=YouTube Promo'), 'YouTube Promo');
});

test('Interactive WhatsApp Order Cart builds totals and UPI checkout link', () => {
  const dir = createTempDir();
  const growth = new GrowthService({ sessionsBaseDir: dir });
  const products = [
    { id: 'p1', name: 'Haircut', price: '₹250' },
    { id: 'p2', name: 'Facial', price: '₹800' },
  ];
  const cfg = { cartEnabled: true, upiId: 'shop@upi', merchantName: 'Glow Salon' };

  const menu = growth.handleCartMessage('t1', '919876543210@s.whatsapp.net', 'menu', products, cfg);
  assert.equal(menu.handled, true);
  assert.match(menu.replyText, /1\. \*Haircut\* — ₹250/);

  const add = growth.handleCartMessage('t1', '919876543210@s.whatsapp.net', '1x2, 2', products, cfg);
  assert.equal(add.handled, true);
  assert.match(add.replyText, /Total: ₹1300\.00/);

  const checkout = growth.handleCartMessage('t1', '919876543210@s.whatsapp.net', 'checkout', products, cfg);
  assert.equal(checkout.checkedOut, true);
  assert.equal(checkout.totalAmount, 1300);
  assert.match(checkout.replyText, /upi:\/\/pay\?pa=shop%40upi/);
});

test('Auto Google-Review Collector sends prompt and branches 5-star vs 2-star replies', async () => {
  const dir = createTempDir();
  const sent = [];
  const growth = new GrowthService({ sessionsBaseDir: dir });
  growth.bindRuntime({
    sendMessageFn: async (tid, payload) => sent.push({ tid, ...payload }),
    getConfigFn: () => ({ reviewCollectorEnabled: true, googleReviewUrl: 'https://g.page/r/test/review' }),
  });

  growth.scheduleReviewRequest('t1', '919999999999@s.whatsapp.net', {
    delayHours: 0,
    googleReviewUrl: 'https://g.page/r/test/review',
  });
  const count = await growth.processDueReviews(Date.now() + 1000);
  assert.equal(count, 1);
  assert.equal(sent.length, 1);

  const high = growth.handleReviewRatingReply('t1', '919999999999@s.whatsapp.net', '5');
  assert.equal(high.handled, true);
  assert.match(high.replyText, /https:\/\/g\.page\/r\/test\/review/);

  growth.scheduleReviewRequest('t1', '918888888888@s.whatsapp.net', {
    delayHours: 0,
    googleReviewUrl: 'https://g.page/r/test/review',
  });
  await growth.processDueReviews(Date.now() + 1000);
  const low = growth.handleReviewRatingReply('t1', '918888888888@s.whatsapp.net', '2');
  assert.equal(low.lowRating, true);
});

test('Unanswered-Lead Nudge & Fee Reminder Scheduler send due messages', async () => {
  const dir = createTempDir();
  const sent = [];
  const growth = new GrowthService({ sessionsBaseDir: dir });
  growth.bindRuntime({
    sendMessageFn: async (tid, payload) => sent.push({ tid, ...payload }),
    getConfigFn: () => ({ autoNudgeEnabled: true, autoNudgeHours: 2, autoNudgeMessage: 'Still interested?' }),
  });

  growth.trackNudgeCandidate('t1', '917777777777@s.whatsapp.net', { fromCustomer: false });
  const nudged = await growth.processDueNudges(Date.now() + 3 * 3600 * 1000);
  assert.equal(nudged, 1);

  const todayStr = new Date(Date.now() + 330 * 60 * 1000).toISOString().slice(0, 10);
  const rem = growth.createFeeReminder('t1', {
    customerName: 'Aarav',
    phone: '919876543210',
    amount: '1500',
    dueDate: todayStr,
    note: 'Tuition Fee',
  });
  const dueCount = await growth.processDueFeeReminders(Date.now());
  assert.equal(dueCount, 1);
  const paid = growth.markFeeReminderPaid('t1', rem.id);
  assert.equal(paid.status, 'paid');
});

test('Google Sheets sync validates HTTPS URL and blocks localhost SSRF', async () => {
  assert.equal(isSafeHttpsWebhookUrl('https://localhost/hook'), false);
  assert.equal(isSafeHttpsWebhookUrl('http://script.google.com/exec'), false);
  assert.equal(isSafeHttpsWebhookUrl('https://script.google.com/macros/s/abc/exec'), true);

  let called = false;
  const growth = new GrowthService({
    sessionsBaseDir: createTempDir(),
    fetchImpl: async () => {
      called = true;
      return { ok: true, status: 200 };
    },
  });
  const res = await growth.syncLeadToGoogleSheets('https://script.google.com/macros/s/abc/exec', { name: 'Riya' });
  assert.equal(called, true);
  assert.equal(res.synced, true);
});

test('Extractive handoff summary, analytics, seat assignment, and +7d referral bonus work', () => {
  const summary = buildExtractiveHandoffSummary({
    pushName: 'Karan',
    jid: '919811111111@s.whatsapp.net',
    messages: [{ role: 'user', content: 'Need bulk pricing for 50 units' }],
    reason: 'phone_reply',
  });
  assert.match(summary, /Karan/);
  assert.match(summary, /bulk pricing/);

  const dir = createTempDir();
  const nem = new NemotronService({ sessionsBaseDir: dir });
  nem.pauseContact('t1', '919811111111@s.whatsapp.net', { label: 'Karan' });
  nem.setContactTag('t1', '919811111111@s.whatsapp.net', 'converted');
  nem.setContactMeta('t1', '919811111111@s.whatsapp.net', { source: 'Instagram', assignedTo: 'priya' });
  const ana = nem.getAnalytics('t1');
  assert.equal(ana.sourceBreakdown[0].source, 'Instagram');
  assert.equal(ana.agentBreakdown[0].agent, 'priya');

  const auth = new OwnerAuthService({ sessionsBaseDir: dir });
  auth.setupPassword('adminpass123');
  auth.registerUser({ username: 'alice', password: 'password123', displayName: 'Alice' });
  const bob = auth.registerUser({
    username: 'bob',
    password: 'password123',
    displayName: 'Bob',
    referralCode: 'alice',
  });
  assert.equal(bob.user.referralBonusDays, 7);
});

test('Interactive button/list replies extract cleanly and WorkflowService supports buttons & list modes', async () => {
  assert.equal(
    extractIncomingMessageText({ buttonsResponseMessage: { selectedDisplayText: 'Pricing' } }),
    'Pricing'
  );
  assert.equal(
    extractIncomingMessageText({ listResponseMessage: { title: 'Book Demo' } }),
    'Book Demo'
  );
  assert.equal(
    extractIncomingMessageText({
      interactiveResponseMessage: {
        nativeFlowResponseMessage: { paramsJson: JSON.stringify({ id: 'opt_1', title: 'Support' }) },
      },
    }),
    'opt_1'
  );

  const dir = createTempDir();
  const wf = new WorkflowService({ sessionsBaseDir: dir });
  const sentPolls = [];
  wf.saveWorkflow('t1', {
    id: 'wf_btn',
    name: 'Button Menu Flow',
    enabled: true,
    nodes: [
      { id: 't1', type: 'trigger_message', position: { x: 0, y: 0 }, config: {} },
      {
        id: 'p1',
        type: 'action_poll',
        position: { x: 200, y: 0 },
        config: { mode: 'buttons', question: 'Choose an option:', options: 'Pricing, Demo, Support' },
      },
    ],
    edges: [{ id: 'e1', source: 't1', target: 'p1', sourceHandle: 'out' }],
  });

  await wf.runMatchingWorkflows('t1', { senderJid: '919876543210@s.whatsapp.net', message: 'hi' }, {
    sendPoll: async (_ctx, opts) => sentPolls.push(opts),
  });
  assert.equal(sentPolls.length, 1);
  assert.equal(sentPolls[0].mode, 'buttons');
  assert.deepEqual(sentPolls[0].options, ['Pricing', 'Demo', 'Support']);
});
