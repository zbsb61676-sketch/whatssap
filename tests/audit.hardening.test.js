import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createApp } from '../src/app.js';
import { CampaignService } from '../src/services/campaign.service.js';
import { writeJsonAtomicSync } from '../src/services/whatsapp.helpers.js';

test('writeJsonAtomicSync writes valid JSON and leaves no temporary files', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-atomic-'));
  const target = path.join(dir, 'nested', 'state.json');
  writeJsonAtomicSync(target, { ok: true, count: 42 });

  const parsed = JSON.parse(fs.readFileSync(target, 'utf8'));
  assert.deepEqual(parsed, { ok: true, count: 42 });
  const files = fs.readdirSync(path.dirname(target));
  assert.deepEqual(files, ['state.json']);
});

test('createApp enforces 256kb default JSON limit, 7mb on restore/media, and sets CSP on HTML', async () => {
  const distDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-dist-'));
  fs.writeFileSync(path.join(distDir, 'index.html'), '<!doctype html><html><body>ok</body></html>', 'utf8');

  const app = createApp({
    frontendDistOverride: distDir,
    disableAuthRateLimit: true,
    authService: null,
    service: { getPublicStatus: () => ({}) },
  });

  const server = app.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    const htmlRes = await fetch(`${baseUrl}/`);
    assert.equal(htmlRes.status, 200);
    const csp = htmlRes.headers.get('content-security-policy') || '';
    assert.match(csp, /default-src 'self'/);
    assert.match(csp, /googletagmanager\.com/);

    const bigStr = 'x'.repeat(300 * 1024); // 300 KB > 256 KB
    const authRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: bigStr }),
    });
    assert.equal(authRes.status, 413);

    const restoreRes = await fetch(`${baseUrl}/api/tenants/t1/restore`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ data: bigStr }),
    });
    assert.notEqual(restoreRes.status, 413);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('CampaignService tracks recipient replies and computes replyRatePct idempotently', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-camp-reply-'));
  const svc = new CampaignService({ sessionsBaseDir: dir });
  svc.onSendRecipient = async () => ({ messageId: 'm1' });

  const created = svc.createCampaign('t1', {
    name: 'Diwali Sale',
    message: 'Hi {name}',
    recipients: '919876543210, Rahul\n919811111111, Priya',
  });
  await svc.processDueCampaigns(Date.now() + 1000);

  const count1 = svc.recordRecipientReply('t1', '919876543210@s.whatsapp.net');
  const count2 = svc.recordRecipientReply('t1', '919876543210@s.whatsapp.net');
  assert.equal(count1, 1);
  assert.equal(count2, 0);

  const list = svc.listCampaigns('t1');
  const found = list.find((c) => c.id === created.id);
  assert.equal(found.repliedCount, 1);
  assert.equal(found.replyRatePct, 50);
});
