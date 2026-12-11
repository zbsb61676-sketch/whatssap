import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../src/app.js';
import { MediaVaultService } from '../src/services/media.vault.service.js';
import { OwnerAuthService } from '../src/services/auth.service.js';
import { WhatsAppService } from '../src/services/whatsapp.service.js';
import { WorkflowService } from '../src/services/workflow.service.js';

test('MediaVaultService stores, matches keywords, builds AI context, and deletes safely', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-vault-'));
  try {
    const vault = new MediaVaultService({ sessionsRoot: tmpDir });
    const pdfBytes = Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF\n');
    const item = vault.addItem('tenant_a', {
      title: '2026 Price List',
      keywords: 'price list, brochure, catalog',
      category: 'pdf',
      fileName: 'prices.pdf',
      mimeType: 'application/pdf',
      dataBase64: `data:application/pdf;base64,${pdfBytes.toString('base64')}`,
      caption: 'Here is our latest price list!',
    });

    assert.ok(item.id.startsWith('mv_'));
    assert.equal(vault.listItems('tenant_a').length, 1);
    assert.equal(vault.listItems('tenant_b').length, 0);

    const loaded = vault.getItemBuffer('tenant_a', item.id);
    assert.ok(loaded);
    assert.equal(loaded.buffer.toString('utf8'), pdfBytes.toString('utf8'));

    const matched = vault.findMatchingItem('tenant_a', 'Can you send me the brochure please?');
    assert.equal(matched?.id, item.id);

    const promptCtx = vault.buildAiPromptContext('tenant_a');
    assert.match(promptCtx, /\[\[SEND_MEDIA:<id>\]\]/);
    assert.match(promptCtx, /2026 Price List/);

    vault.deleteItem('tenant_a', item.id);
    assert.equal(vault.listItems('tenant_a').length, 0);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Media Vault REST API and Workflow action_send_media node work end-to-end', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-vault-api-'));
  const auth = new OwnerAuthService({ sessionsBaseDir: tmpDir, sessionsDirName: 'sessions' });
  const service = new WhatsAppService({
    sessionsBaseDir: tmpDir,
    sessionsDirName: 'sessions',
    disableReminderScheduler: true,
    disableCampaignScheduler: true,
  });
  const app = createApp({ service, authService: auth, disableAuthRateLimit: true });
  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;

  try {
    auth.setupPassword('ownerpass123');
    const reg = auth.registerUser({
      username: 'vaultowner',
      password: 'Password123!',
      displayName: 'Vault Owner',
    });
    const tenantId = reg.defaultTenantId;
    const authHeaders = { Authorization: `Bearer ${reg.token}`, 'x-tenant-id': tenantId };

    const samplePng = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
    const createRes = await fetch(`${base}/api/whatsapp/media-vault`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...authHeaders },
      body: JSON.stringify({
        title: 'Product Photo',
        keywords: 'photo, product',
        category: 'image',
        fileName: 'product.png',
        mimeType: 'image/png',
        dataBase64: samplePng.toString('base64'),
      }),
    });
    assert.equal(createRes.status, 201);
    const created = await createRes.json();
    const itemId = created.data.id;

    const listRes = await fetch(`${base}/api/whatsapp/media-vault`, {
      headers: authHeaders,
    });
    const listJson = await listRes.json();
    assert.equal(listJson.data.length, 1);

    const fileRes = await fetch(`${base}/api/whatsapp/media-vault/${itemId}/file`, {
      headers: authHeaders,
    });
    assert.equal(fileRes.status, 200);
    assert.equal(fileRes.headers.get('content-type'), 'image/png');

    // Workflow action_send_media execution
    const wfService = new WorkflowService({ sessionsBaseDir: tmpDir, sessionsDirName: 'sessions' });
    const wf = wfService.saveWorkflow('vaultowner', {
      name: 'Send Brochure Flow',
      enabled: true,
      nodes: [
        { id: 'n1', type: 'trigger_message', position: { x: 0, y: 0 }, config: { matchType: 'any' } },
        { id: 'n2', type: 'action_send_media', position: { x: 200, y: 0 }, config: { mediaId: itemId, caption: 'Check this out' } },
      ],
      edges: [{ id: 'e1', source: 'n1', sourceHandle: 'out', target: 'n2' }],
    });
    const sentCalls = [];
    const execRes = await wfService.executeWorkflow(
      tenantId,
      wf,
      { message: 'hi', sender: '919999999999', dryRun: false },
      { sendMedia: async (_ctx, args) => sentCalls.push(args) }
    );
    assert.equal(execRes.handledReply, true);
    assert.equal(sentCalls.length, 1);
    assert.equal(sentCalls[0].mediaId, itemId);
    assert.equal(sentCalls[0].caption, 'Check this out');

    const delRes = await fetch(`${base}/api/whatsapp/media-vault/${itemId}`, {
      method: 'DELETE',
      headers: authHeaders,
    });
    assert.equal(delRes.status, 200);
  } finally {
    await new Promise((r) => server.close(r));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
