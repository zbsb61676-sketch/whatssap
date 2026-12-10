import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { WebhookService } from '../src/services/webhook.service.js';
import { WorkflowService } from '../src/services/workflow.service.js';

test('WorkflowService saves, executes IF true/false branches, interpolates variables, and blocks SSRF', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-wf-test-'));
  try {
    const svc = new WorkflowService({ sessionsBaseDir: tmpDir });
    const saved = svc.saveWorkflow('tenant-wf', {
      name: 'Price Router',
      enabled: true,
      nodes: [
        { id: 't1', type: 'trigger_message', x: 0, y: 0, config: { matchType: 'any', keyword: '' } },
        { id: 'c1', type: 'condition_if', x: 200, y: 0, config: { operator: 'contains', value: 'price' } },
        { id: 'a1', type: 'action_tag_lead', x: 400, y: 0, config: { stage: 'hot' } },
        { id: 's1', type: 'action_send_message', x: 600, y: 0, config: { text: 'Hi {{name}}, pricing starts at $10.' } },
        { id: 'ai1', type: 'ai_reply', x: 400, y: 150, config: { systemPrompt: 'Help user' } },
        { id: 's2', type: 'action_send_message', x: 600, y: 150, config: { text: '{{aiReply}}' } },
      ],
      edges: [
        { id: 'e1', source: 't1', sourcePort: 'out', target: 'c1' },
        { id: 'e2', source: 'c1', sourcePort: 'true', target: 'a1' },
        { id: 'e3', source: 'a1', sourcePort: 'out', target: 's1' },
        { id: 'e4', source: 'c1', sourcePort: 'false', target: 'ai1' },
        { id: 'e5', source: 'ai1', sourcePort: 'out', target: 's2' },
      ],
    });

    assert.equal(svc.listWorkflows('tenant-wf').length, 1);

    const sent = [];
    const tagged = [];
    const handlers = {
      tagLead: async (_ctx, stage) => tagged.push(stage),
      sendMessage: async (_ctx, text) => sent.push(text),
      generateAiReply: async (ctx) => `AI:${ctx.message}`,
    };

    const trueRun = await svc.runMatchingWorkflows(
      'tenant-wf',
      { message: 'What is the price?', name: 'Asha', sender: '919999999999' },
      handlers
    );
    assert.equal(trueRun.handledReply, true);
    assert.deepEqual(tagged, ['hot']);
    assert.deepEqual(sent, ['Hi Asha, pricing starts at $10.']);

    const falseRun = await svc.runMatchingWorkflows(
      'tenant-wf',
      { message: 'Hello there', name: 'Asha', sender: '919999999999' },
      handlers
    );
    assert.equal(falseRun.handledReply, true);
    assert.equal(sent[1], 'AI:Hello there');

    // SSRF guard on action_http
    const httpWf = svc.saveWorkflow('tenant-wf', {
      name: 'SSRF Check',
      enabled: true,
      nodes: [
        { id: 't1', type: 'trigger_manual', x: 0, y: 0 },
        { id: 'h1', type: 'action_http', x: 200, y: 0, config: { method: 'GET', url: 'http://127.0.0.1:3001/secret' } },
      ],
      edges: [{ id: 'e1', source: 't1', sourcePort: 'out', target: 'h1' }],
    });
    const ssrfRes = await svc.executeWorkflow('tenant-wf', httpWf, { manual: true });
    assert.equal(ssrfRes.trace[1].status, 'error');
    assert.match(ssrfRes.trace[1].output, /Blocked or invalid HTTP URL/);

    const del = svc.deleteWorkflow('tenant-wf', saved.id);
    assert.equal(del.deleted, true);

    // action_sheets + action_order_lookup
    const syncedRows = [];
    const orderWf = svc.saveWorkflow('tenant-wf', {
      name: 'Order & Sheets Flow',
      enabled: true,
      nodes: [
        { id: 't1', type: 'trigger_message', x: 0, y: 0, config: { matchType: 'any' } },
        { id: 'o1', type: 'action_order_lookup', x: 200, y: 0, config: { orderId: '{{message}}' } },
        { id: 'sh1', type: 'action_sheets', x: 400, y: 0, config: { sheetTag: 'order_checked' } },
        { id: 's1', type: 'action_send_message', x: 600, y: 0, config: { text: 'Status: {{orderStatus}}' } },
      ],
      edges: [
        { id: 'e1', source: 't1', sourcePort: 'out', target: 'o1' },
        { id: 'e2', source: 'o1', sourcePort: 'found', target: 'sh1' },
        { id: 'e3', source: 'sh1', sourcePort: 'out', target: 's1' },
      ],
    });
    const orderSent = [];
    await svc.executeWorkflow(
      'tenant-wf',
      orderWf,
      { message: 'Where is #1042?', sender: '919876543210', name: 'Asha' },
      {
        lookupOrder: async () => ({ found: true, status: 'Shipped', tracking: 'TRK-1', summary: 'Shipped' }),
        syncSheets: async (ctx, meta) => syncedRows.push({ phone: ctx.sender, tag: meta.sheetTag, orderStatus: ctx.orderStatus }),
        sendMessage: async (_ctx, text) => orderSent.push(text),
      }
    );
    assert.deepEqual(syncedRows, [{ phone: '919876543210', tag: 'order_checked', orderStatus: 'Shipped' }]);
    assert.deepEqual(orderSent, ['Status: Shipped']);

    // WebhookService Google Sheets sync
    const posted = [];
    const wh = new WebhookService({
      sessionsBaseDir: tmpDir,
      skipSsrfCheck: true,
      fetchFn: async (url, opts) => {
        posted.push({ url, body: JSON.parse(opts.body) });
        return { ok: true, status: 200 };
      },
    });
    await wh.updateWebhookConfig('tenant-wf', {
      sheetsSyncUrl: 'https://script.google.com/macros/s/demo/exec',
      sheetsSyncEnabled: true,
    });
    const syncRes = await wh.syncLeadToSheets('tenant-wf', { event: 'lead_stage', phone: '919876543210', stage: 'interested' });
    assert.equal(syncRes.synced, true);
    assert.equal(posted[0].body.stage, 'interested');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
