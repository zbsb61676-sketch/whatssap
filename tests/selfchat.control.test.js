import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { parseSlashCommand } from '../src/services/nemotron.service.js';
import { WhatsAppService } from '../src/services/whatsapp.service.js';

test('Self-Chat Copilot can list, inspect, pause, resume, tone, tag, and message any chat while blocking customers', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-selfchat-ctrl-'));
  const sent = [];

  try {
    const svc = new WhatsAppService({
      sessionsBaseDir: tmpDir,
      disableReminderScheduler: true,
      disableSequenceScheduler: true,
      emitToTenant: () => {},
      emitToAdmin: () => {},
      pacerOptions: { minDelayMs: 0, maxDelayMs: 0, enforceQuietHours: false },
    });

    const selfJid = '919999900000@s.whatsapp.net';
    const customerJid = '919876543210@s.whatsapp.net';

    svc.sessions.set('tenant-sc', {
      tenantId: 'tenant-sc',
      status: 'CONNECTED',
      phoneNumber: '919999900000',
      sock: {
        user: { id: '919999900000:1@s.whatsapp.net' },
        sendMessage: async (jid, payload) => {
          sent.push({ jid, text: payload?.text || '' });
          return { key: { id: `m_${sent.length}` } };
        },
        sendPresenceUpdate: async () => {},
      },
    });

    // Seed a customer conversation
    const store = svc.nemotron.ensureTenantStorageLoaded('tenant-sc');
    store.historyMap.set(customerJid, {
      pushName: 'Riya Sharma',
      updatedAt: '2026-12-07 00:00:00',
      messages: [
        { role: 'user', content: 'Hi, is the pro plan available?' },
        { role: 'assistant', content: 'Yes! Pro plan is available.' },
      ],
    });

    assert.equal(parseSlashCommand('/chats')?.name, 'chats');
    assert.equal(parseSlashCommand('/send #1 Hello there')?.name, 'send_chat');

    // Customer cannot run owner-only chat control commands
    const customerAttempt = await svc.handleIncomingMessage('tenant-sc', {
      key: { id: 'c1', fromMe: false, remoteJid: customerJid },
      message: { conversation: '/chats' },
    });
    assert.equal(customerAttempt?.skipped, true);
    assert.equal(customerAttempt?.reason, 'owner_command_only');

    // Self-chat: /chats
    await svc.handleIncomingMessage('tenant-sc', {
      key: { id: 's1', fromMe: true, remoteJid: selfJid },
      message: { conversation: '/chats' },
    });
    assert.match(sent.at(-1).text, /Riya Sharma/);
    assert.match(sent.at(-1).text, /#1/);

    // Self-chat: /pause #1 30
    await svc.handleIncomingMessage('tenant-sc', {
      key: { id: 's2', fromMe: true, remoteJid: selfJid },
      message: { conversation: '/pause #1 30' },
    });
    assert.match(sent.at(-1).text, /AI Paused/);
    assert.equal(svc.listControllableChats('tenant-sc')[0].paused, true);

    // Self-chat: /resume #1
    await svc.handleIncomingMessage('tenant-sc', {
      key: { id: 's3', fromMe: true, remoteJid: selfJid },
      message: { conversation: '/resume #1' },
    });
    assert.match(sent.at(-1).text, /AI Resumed/);
    assert.equal(svc.listControllableChats('tenant-sc')[0].paused, false);

    // Self-chat: /tone #1 polite & /tag #1 interested
    await svc.handleIncomingMessage('tenant-sc', {
      key: { id: 's4', fromMe: true, remoteJid: selfJid },
      message: { conversation: '/tone #1 polite' },
    });
    assert.match(sent.at(-1).text, /polite/);

    await svc.handleIncomingMessage('tenant-sc', {
      key: { id: 's5', fromMe: true, remoteJid: selfJid },
      message: { conversation: '/tag #1 interested' },
    });
    assert.match(sent.at(-1).text, /interested/);

    // Self-chat: /send #1 Hello from self-chat
    await svc.handleIncomingMessage('tenant-sc', {
      key: { id: 's6', fromMe: true, remoteJid: selfJid },
      message: { conversation: '/send #1 Hello from self-chat' },
    });
    const deliveredToCustomer = sent.find((m) => m.jid === customerJid && m.text === 'Hello from self-chat');
    assert.ok(deliveredToCustomer, 'Expected /send #1 to deliver message to customerJid');

    // Self-chat: /history #1
    await svc.handleIncomingMessage('tenant-sc', {
      key: { id: 's7', fromMe: true, remoteJid: selfJid },
      message: { conversation: '/history #1' },
    });
    assert.match(sent.at(-1).text, /Last 2 messages with Riya Sharma/);

    // Self-chat: /ai on / off
    await svc.handleIncomingMessage('tenant-sc', {
      key: { id: 's8', fromMe: true, remoteJid: selfJid },
      message: { conversation: '/ai off' },
    });
    assert.match(sent.at(-1).text, /AI Auto-Reply is now OFF/);
    assert.equal(svc.nemotron.getPublicConfig('tenant-sc').enabled, false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
