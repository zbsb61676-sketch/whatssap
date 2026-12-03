import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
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
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
