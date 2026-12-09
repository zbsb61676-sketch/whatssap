import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { WhatsAppService } from '../src/services/whatsapp.service.js';
import { WorkflowService } from '../src/services/workflow.service.js';

test('WhatsAppService.sendPoll sends native polls & quick menus and WorkflowService routes menu replies', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-poll-test-'));
  const sentPayloads = [];

  try {
    const svc = new WhatsAppService({
      sessionsBaseDir: tmpDir,
      disableReminderScheduler: true,
      disableSequenceScheduler: true,
      emitToTenant: () => {},
      emitToAdmin: () => {},
      pacerOptions: { minDelayMs: 0, maxDelayMs: 0, enforceQuietHours: false },
    });

    svc.sessions.set('tenant-poll', {
      tenantId: 'tenant-poll',
      status: 'CONNECTED',
      phoneNumber: '919999900000',
      sock: {
        user: { id: '919999900000:1@s.whatsapp.net' },
        sendMessage: async (jid, payload) => {
          sentPayloads.push({ jid, payload });
          return { key: { id: `poll_${sentPayloads.length}` } };
        },
        sendPresenceUpdate: async () => {},
      },
    });

    const pollRes = await svc.sendPoll('tenant-poll', {
      phone: '919876543210',
      question: 'Pick a plan',
      options: ['Weekly', 'Monthly', 'Enterprise'],
      mode: 'poll',
      skipQuietHours: true,
    });
    assert.equal(pollRes.mode, 'poll');
    assert.deepEqual(sentPayloads[0].payload.poll, {
      name: 'Pick a plan',
      values: ['Weekly', 'Monthly', 'Enterprise'],
      selectableCount: 1,
    });

    const menuRes = await svc.sendPoll('tenant-poll', {
      phone: '919876543210',
      question: 'Choose an option',
      options: ['Pricing', 'Book Demo'],
      mode: 'menu',
      skipQuietHours: true,
    });
    assert.equal(menuRes.mode, 'menu');
    assert.match(sentPayloads[1].payload.text, /1️⃣ Pricing/);
    assert.match(sentPayloads[1].payload.text, /2️⃣ Book Demo/);

    await assert.rejects(
      () =>
        svc.sendPoll('tenant-poll', {
          phone: '120363000000000000@g.us',
          question: 'Blocked?',
          options: ['A', 'B'],
          skipQuietHours: true,
        }),
      /group|direct|valid/i
    );

    // WorkflowService condition_menu + action_poll
    const wfSvc = new WorkflowService({ sessionsBaseDir: tmpDir });
    const wf = wfSvc.saveWorkflow('tenant-poll', {
      name: 'Interactive Menu Router',
      enabled: true,
      nodes: [
        { id: 't1', type: 'trigger_message', x: 0, y: 0, config: { matchType: 'any' } },
        { id: 'm1', type: 'condition_menu', x: 200, y: 0, config: { opt1: 'Pricing', opt2: 'Book Demo', opt3: 'Support' } },
        { id: 's1', type: 'action_send_message', x: 400, y: 0, config: { text: 'Plans start at Rs 99' } },
        { id: 's2', type: 'action_send_message', x: 400, y: 120, config: { text: 'Pick a demo slot' } },
        { id: 'p1', type: 'action_poll', x: 400, y: 240, config: { mode: 'poll', question: 'How can we help?', options: 'Pricing, Book Demo, Support' } },
      ],
      edges: [
        { id: 'e1', source: 't1', sourcePort: 'out', target: 'm1' },
        { id: 'e2', source: 'm1', sourcePort: 'opt1', target: 's1' },
        { id: 'e3', source: 'm1', sourcePort: 'opt2', target: 's2' },
        { id: 'e4', source: 'm1', sourcePort: 'other', target: 'p1' },
      ],
    });

    const delivered = [];
    const handlers = {
      sendMessage: async (_ctx, text) => delivered.push({ type: 'text', text }),
      sendPoll: async (_ctx, poll) => delivered.push({ type: 'poll', ...poll }),
    };

    await wfSvc.executeWorkflow('tenant-poll', wf, { message: '1' }, handlers);
    assert.equal(delivered.at(-1).text, 'Plans start at Rs 99');

    await wfSvc.executeWorkflow('tenant-poll', wf, { message: 'I want to book demo' }, handlers);
    assert.equal(delivered.at(-1).text, 'Pick a demo slot');

    await wfSvc.executeWorkflow('tenant-poll', wf, { message: 'hi' }, handlers);
    assert.equal(delivered.at(-1).type, 'poll');
    assert.equal(delivered.at(-1).options.length, 3);

    // End-to-end @lid incoming DM through WhatsAppService triggers Quick Menu workflow
    svc.workflows.saveWorkflow('tenant-poll', {
      name: 'LID Quick Menu Flow',
      enabled: true,
      nodes: [
        { id: 't1', type: 'trigger_message', x: 0, y: 0, config: { matchType: 'any' } },
        { id: 'm1', type: 'condition_menu', x: 200, y: 0, config: { opt1: 'Pricing', opt2: 'Book Demo', opt3: 'Support' } },
        { id: 'p1', type: 'action_poll', x: 400, y: 0, config: { mode: 'menu', question: 'Pick one', options: 'Pricing, Book Demo, Support' } },
      ],
      edges: [
        { id: 'e1', source: 't1', sourcePort: 'out', target: 'm1' },
        { id: 'e2', source: 'm1', sourcePort: 'other', target: 'p1' },
      ],
    });
    const lidRes = await svc.handleIncomingMessage('tenant-poll', {
      key: { id: 'lid_msg_1', fromMe: false, remoteJid: '172839102938475@lid' },
      pushName: 'Maaaa',
      message: { conversation: 'menu' },
    });
    assert.equal(lidRes?.handledByWorkflow, true);
    const lidMenuMsg = sentPayloads.find(
      (p) => p.jid === '172839102938475@lid' && /1️⃣ Pricing/.test(p.payload?.text || '')
    );
    assert.ok(lidMenuMsg, 'Expected Quick Menu to be delivered to @lid JID');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
