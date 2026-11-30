import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../src/app.js';
import { closeSocket, emitToTenant, initSocket } from '../src/core/socket.js';
import { buildImagePrompt, detectImageMime, ImageGenerationService, resolveImageEndpoint } from '../src/services/image.service.js';
import { assertSafePublicUrl, extractUrlsFromText, LinkService, parseYouTubeVideoId } from '../src/services/link.service.js';
import { MessagePacer } from '../src/services/message.pacer.js';
import { detectMessageVibe, extractGeneratedImageTag, NemotronService, parseSlashCommand, pickReactionEmoji, stripReasoningTags } from '../src/services/nemotron.service.js';
import { DocumentService } from '../src/services/document.service.js';
import { parseReminderInput } from '../src/services/reminder.service.js';
import { autoSelectVoice, cleanTextForSpeech, detectSpeechLanguage, TtsService } from '../src/services/tts.service.js';
import {
  assertDirectChatJid,
  cleanPhoneNumber,
  extractIncomingMediaInfo,
  extractIncomingMessageText,
  extractQuotedMessageText,
  isBlockedGroupOrBroadcastJid,
  isDirectChatJid,
  ValidationError,
} from '../src/services/whatsapp.helpers.js';
import { WhatsAppService } from '../src/services/whatsapp.service.js';

function createTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'wa-nemotron-test-'));
}

test('JID helpers strictly allow direct chats and block groups/broadcasts/channels', () => {
  assert.equal(isDirectChatJid('919876543210@s.whatsapp.net'), true);
  assert.equal(isDirectChatJid('12345678901234@lid'), true);
  assert.equal(isDirectChatJid('120363042123456@g.us'), false);
  assert.equal(isDirectChatJid('status@broadcast'), false);
  assert.equal(isDirectChatJid('120363042123456@newsletter'), false);

  assert.equal(isBlockedGroupOrBroadcastJid('120363042123456@g.us'), true);
  assert.throws(() => assertDirectChatJid('120363042123456@g.us'), (e) => e instanceof ValidationError && e.statusCode === 403);
  assert.throws(() => cleanPhoneNumber('120363042123456@g.us'), (e) => e instanceof ValidationError && e.statusCode === 403);

  assert.equal(
    extractIncomingMessageText({
      ephemeralMessage: { message: { extendedTextMessage: { text: '  Hi there!  ' } } },
    }),
    'Hi there!'
  );
  assert.equal(
    stripReasoningTags('<think>internal plan</think>\nHello! How can I help?'),
    'Hello! How can I help?'
  );
});

test('NemotronService persists config safely, masks key, and preserves rolling chat history', async (t) => {
  const baseDir = createTempDir();
  t.after(() => fs.rmSync(baseDir, { recursive: true, force: true }));

  const requests = [];
  const nemotron = new NemotronService({
    sessionsBaseDir: baseDir,
    fetchFn: async (url, init) => {
      const body = JSON.parse(init.body);
      requests.push({ url, headers: init.headers, body });
      return {
        ok: true,
        async json() {
          return {
            model: body.model,
            choices: [
              {
                message: {
                  content: '<think>checking context</think>Hi! Nemotron 3 Ultra here.',
                },
              },
            ],
          };
        },
      };
    },
  });

  const saved = nemotron.updateConfig('tenant_ai', {
    enabled: true,
    provider: 'nvidia',
    apiKey: 'nvapi-secret-key-123456',
    systemPrompt: 'Be concise.',
  });

  assert.equal(saved.enabled, true);
  assert.equal(saved.hasApiKey, true);
  assert.equal(saved.apiKeyMasked.includes('123456'), false);
  assert.equal(saved.apiKeyMasked.endsWith('3456'), true);
  assert.equal(saved.blockGroups, true);

  // Updating prompt without sending apiKey preserves saved key
  const updated = nemotron.updateConfig('tenant_ai', {
    systemPrompt: 'Always reply politely.',
  });
  assert.equal(updated.hasApiKey, true);

  const testRes = await nemotron.testConnection('tenant_ai', 'Ping');
  assert.equal(testRes.replyText, 'Hi! Nemotron 3 Ultra here.');
  assert.equal(requests[0].url, 'https://integrate.api.nvidia.com/v1/chat/completions');
  assert.equal(requests[0].body.model, 'nvidia/nemotron-3-ultra-550b-a55b');

  // Generate 2 turns and confirm history is carried forward
  await nemotron.generateReply('tenant_ai', '919876543210@s.whatsapp.net', 'Order #42?', { pushName: 'Riya' });
  await nemotron.generateReply('tenant_ai', '919876543210@s.whatsapp.net', 'When will it arrive?');
  const lastBody = requests[2].body;
  assert.equal(lastBody.messages.length, 4); // system + user1 + assistant1 + user2
  assert.equal(lastBody.messages[1].content, '[Sender: Riya] Order #42?');

  // Adaptive vibe detection triggers savage override on slang/insults and casual hint on casual chat
  assert.equal(detectMessageVibe('Fuck u idiot'), 'savage');
  assert.equal(detectMessageVibe('Hey bro what is up'), 'casual');
  assert.equal(detectMessageVibe('What are your store timings?'), 'normal');

  await nemotron.generateReply('tenant_ai', '919876543210@s.whatsapp.net', 'Fuck u');
  const savageMessages = requests[3].body.messages;
  assert.ok(savageMessages[0].content.includes('Adaptive Tone & Slang Rules'));
  assert.ok(savageMessages.some((m) => m.role === 'system' && m.content.includes('TONE OVERRIDE')));
});

test('WhatsAppService auto-replies to direct DMs via Nemotron 3 Ultra and strictly blocks groups', async (t) => {
  const baseDir = createTempDir();
  t.after(() => fs.rmSync(baseDir, { recursive: true, force: true }));

  const events = [];
  const nemotronCalls = [];
  const sentMessages = [];

  const nemotron = new NemotronService({
    sessionsBaseDir: baseDir,
    fetchFn: async (_url, init) => {
      const body = JSON.parse(init.body);
      nemotronCalls.push(body);
      return {
        ok: true,
        async json() {
          return {
            model: 'nvidia/nemotron-3-ultra-550b-a55b',
            choices: [{ message: { content: 'Auto reply from Nemotron 3 Ultra!' } }],
          };
        },
      };
    },
  });
  nemotron.updateConfig('t_auto', {
    enabled: true,
    apiKey: 'nvapi-test-token-9999',
    skipQuietHours: true,
    debounceMs: 0,
    reactionsEnabled: false,
    voiceReplyMode: 'off',
  });

  let sock;
  const service = new WhatsAppService({
    sessionsBaseDir: baseDir,
    nemotron,
    emitToTenant: (tenantId, event, payload) => events.push({ tenantId, event, payload }),
    pacer: new MessagePacer({ minDelayMs: 0, maxDelayMs: 0, enforceQuietHours: false, sleepFn: async () => {} }),
    watchdogTimeoutMs: 5000,
    makeWASocket: () => {
      const ev = new EventEmitter();
      sock = {
        ev,
        user: { id: '911111111111:1@s.whatsapp.net', name: 'Support Bot' },
        end() {},
        async sendPresenceUpdate() {},
        async sendMessage(chatId, payload) {
          sentMessages.push({ chatId, payload });
        },
      };
      return sock;
    },
    useMultiFileAuthState: async (dir) => {
      fs.mkdirSync(dir, { recursive: true });
      return { state: { creds: {}, keys: {} }, saveCreds: async () => {} };
    },
    makeCacheableSignalKeyStore: (k) => k,
    fetchLatestWaWebVersion: async () => ({ version: [2, 3000, 1], isLatest: true }),
    Browsers: { macOS: (b) => ['Mac OS', b, '14.0'] },
    DisconnectReason: { loggedOut: 401, restartRequired: 515 },
  });

  await service.initializeSession('t_auto');
  sock.ev.emit('connection.update', { connection: 'open' });

  // 1. Group message MUST be blocked (no AI call, no sendMessage)
  sock.ev.emit('messages.upsert', {
    type: 'notify',
    messages: [
      {
        key: { id: 'grp-1', fromMe: false, remoteJid: '120363042123456@g.us', participant: '919876543210@s.whatsapp.net' },
        message: { conversation: 'Hello group!' },
      },
      {
        key: { id: 'status-1', fromMe: false, remoteJid: 'status@broadcast' },
        message: { conversation: 'Status update' },
      },
      {
        key: { id: 'self-1', fromMe: true, remoteJid: '919876500001@s.whatsapp.net' },
        message: { conversation: 'My own sent message' },
      },
    ],
  });
  await new Promise((r) => setTimeout(r, 40));

  assert.equal(nemotronCalls.length, 0);
  assert.equal(sentMessages.length, 0);
  assert.ok(events.some((e) => e.event === 'whatsapp:autoreply_skipped' && e.payload.reason === 'group_blocked'));

  // 2. History sync upsert (type: 'append') MUST NOT auto-reply
  sock.ev.emit('messages.upsert', {
    type: 'append',
    messages: [
      {
        key: { id: 'hist-1', fromMe: false, remoteJid: '919876543210@s.whatsapp.net' },
        message: { conversation: 'Old history message' },
      },
    ],
  });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(nemotronCalls.length, 0);

  // 3. Direct 1-on-1 DM triggers Nemotron 3 Ultra reply!
  sock.ev.emit('messages.upsert', {
    type: 'notify',
    messages: [
      {
        key: { id: 'dm-1', fromMe: false, remoteJid: '919876543210@s.whatsapp.net' },
        pushName: 'Kiran',
        message: { conversation: 'What are your support hours?' },
      },
    ],
  });
  await new Promise((r) => setTimeout(r, 50));

  assert.equal(nemotronCalls.length, 1);
  assert.equal(sentMessages.length, 1);
  assert.deepEqual(sentMessages[0], {
    chatId: '919876543210@s.whatsapp.net',
    payload: { text: 'Auto reply from Nemotron 3 Ultra!' },
  });
  assert.ok(events.some((e) => e.event === 'whatsapp:autoreply' && e.payload.to === '919876543210@s.whatsapp.net'));

  // 4. Direct @lid DM also works, while duplicate message ID is ignored
  sock.ev.emit('messages.upsert', {
    type: 'notify',
    messages: [
      {
        key: { id: 'dm-1', fromMe: false, remoteJid: '919876543210@s.whatsapp.net' },
        message: { conversation: 'Duplicate delivery' },
      },
      {
        key: { id: 'dm-2', fromMe: false, remoteJid: '555666777888@lid' },
        message: { extendedTextMessage: { text: 'Hi from LID user' } },
      },
    ],
  });
  await new Promise((r) => setTimeout(r, 50));

  assert.equal(nemotronCalls.length, 2);
  assert.equal(sentMessages.length, 2);
  assert.equal(sentMessages[1].chatId, '555666777888@lid');

  await service.shutdown();
});

test('AI config & test REST endpoints enforce tenant isolation and block group send', async (t) => {
  const baseDir = createTempDir();
  const nemotron = new NemotronService({
    sessionsBaseDir: baseDir,
    fetchFn: async () => ({
      ok: true,
      async json() {
        return {
          model: 'nvidia/nemotron-3-ultra-550b-a55b',
          choices: [{ message: { content: 'Nemotron OK' } }],
        };
      },
    }),
  });
  const service = new WhatsAppService({
    sessionsBaseDir: baseDir,
    nemotron,
    emitToTenant,
    pacer: new MessagePacer({ minDelayMs: 0, maxDelayMs: 0, enforceQuietHours: false, sleepFn: async () => {} }),
    makeWASocket: () => {
      const ev = new EventEmitter();
      return { ev, user: { id: '911234567890:1@s.whatsapp.net' }, end() {}, async sendMessage() {} };
    },
    useMultiFileAuthState: async (dir) => {
      fs.mkdirSync(dir, { recursive: true });
      return { state: { creds: {}, keys: {} }, saveCreds: async () => {} };
    },
    makeCacheableSignalKeyStore: (k) => k,
    fetchLatestWaWebVersion: async () => ({ version: [2, 3000, 1], isLatest: true }),
    Browsers: { macOS: (b) => ['Mac OS', b, '14.0'] },
    DisconnectReason: { loggedOut: 401, restartRequired: 515 },
  });

  const app = createApp({ service, authService: null, corsOrigin: true });
  const server = http.createServer(app);
  initSocket(server, true);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  t.after(async () => {
    await service.shutdown();
    await closeSocket();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(baseDir, { recursive: true, force: true });
  });

  const putRes = await fetch(`${baseUrl}/api/whatsapp/ai-config`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', 'x-tenant-id': 'tenant-ai-http' },
    body: JSON.stringify({
      enabled: true,
      provider: 'nvidia',
      apiKey: 'nvapi-http-key-7788',
      model: 'nvidia/nemotron-3-ultra-550b-a55b',
    }),
  });
  const putJson = await putRes.json();
  assert.equal(putRes.status, 200);
  assert.equal(putJson.data.enabled, true);
  assert.equal(putJson.data.hasApiKey, true);
  assert.equal(putJson.data.blockGroups, true);

  const testRes = await fetch(`${baseUrl}/api/whatsapp/ai-test`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-tenant-id': 'tenant-ai-http' },
    body: JSON.stringify({ prompt: 'Hello' }),
  });
  const testJson = await testRes.json();
  assert.equal(testRes.status, 200);
  assert.equal(testJson.data.replyText, 'Nemotron OK');

  // Connect and confirm POST /send blocks group JID
  await service.initializeSession('tenant-ai-http');
  service.sessions.get('tenant-ai-http').status = 'CONNECTED';
  const groupSendRes = await fetch(`${baseUrl}/api/whatsapp/send`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-tenant-id': 'tenant-ai-http' },
    body: JSON.stringify({ phone: '120363042123456@g.us', message: 'Hi group' }),
  });
  assert.equal(groupSendRes.status, 403);

  // Multi-tenant fleet endpoint lists tenant-ai-http
  const sessionsRes = await fetch(`${baseUrl}/api/sessions`);
  const sessionsJson = await sessionsRes.json();
  assert.equal(sessionsRes.status, 200);
  assert.ok(sessionsJson.data.some((s) => s.tenantId === 'tenant-ai-http' && s.aiEnabled === true));
});

test('Persona, knowledge base, keywords, whitelist/blacklist, persistent history, and human takeover work end-to-end', async (t) => {
  const baseDir = createTempDir();
  t.after(() => fs.rmSync(baseDir, { recursive: true, force: true }));

  const promptsSent = [];
  const fakeFetch = async (_url, init) => {
    const body = JSON.parse(init.body);
    promptsSent.push(body.messages);
    return {
      ok: true,
      async json() {
        return {
          model: 'nvidia/nemotron-3-ultra-550b-a55b',
          choices: [{ message: { content: 'Sure, we are open 9 AM to 6 PM.' } }],
        };
      },
    };
  };

  const nemotron1 = new NemotronService({ sessionsBaseDir: baseDir, fetchFn: fakeFetch });
  nemotron1.updateConfig('t_rules', {
    enabled: true,
    apiKey: 'nvapi-rules-key-1111',
    personaName: 'Maya',
    knowledgeBase: 'Store hours: 9 AM - 6 PM IST.',
    keywordTriggers: 'hours, price',
    ignoreKeywords: 'stop',
    contactFilterMode: 'whitelist',
    whitelistContacts: ['98765 43210', '156912553316485@lid'],
    humanTakeoverEnabled: true,
    skipQuietHours: true,
    debounceMs: 0,
    reactionsEnabled: false,
    voiceReplyMode: 'off',
  });
  assert.equal(nemotron1.getPublicConfig('t_rules').humanTakeoverMinutes, 15);

  const sentMessages = [];
  let sock;
  const service = new WhatsAppService({
    sessionsBaseDir: baseDir,
    nemotron: nemotron1,
    emitToTenant: () => {},
    pacer: new MessagePacer({ minDelayMs: 0, maxDelayMs: 0, enforceQuietHours: false, sleepFn: async () => {} }),
    makeWASocket: () => {
      const ev = new EventEmitter();
      sock = {
        ev,
        user: { id: '911111111111:1@s.whatsapp.net' },
        end() {},
        async sendPresenceUpdate() {},
        async sendMessage(chatId, payload) {
          sentMessages.push({ chatId, payload });
          return { key: { id: `bot-msg-${sentMessages.length}` } };
        },
      };
      return sock;
    },
    useMultiFileAuthState: async (dir) => {
      fs.mkdirSync(dir, { recursive: true });
      return { state: { creds: {}, keys: {} }, saveCreds: async () => {} };
    },
    makeCacheableSignalKeyStore: (k) => k,
    fetchLatestWaWebVersion: async () => ({ version: [2, 3000, 1], isLatest: true }),
    Browsers: { macOS: (b) => ['Mac OS', b, '14.0'] },
    DisconnectReason: { loggedOut: 401, restartRequired: 515 },
  });

  await service.initializeSession('t_rules');
  sock.ev.emit('connection.update', { connection: 'open' });

  // Non-whitelisted contact is skipped
  const skippedContact = await service.handleIncomingMessage('t_rules', {
    key: { id: 'm1', fromMe: false, remoteJid: '919999900000@s.whatsapp.net' },
    message: { conversation: 'What are your hours?' },
  });
  assert.equal(skippedContact.reason, 'not_in_whitelist');

  // Whitelisted contact without trigger keyword is skipped
  const skippedKeyword = await service.handleIncomingMessage('t_rules', {
    key: { id: 'm2', fromMe: false, remoteJid: '919876543210@s.whatsapp.net' },
    message: { conversation: 'Hey there' },
  });
  assert.equal(skippedKeyword.reason, 'keyword_trigger_not_matched');

  // Whitelisted contact with ignore keyword is skipped
  const skippedIgnore = await service.handleIncomingMessage('t_rules', {
    key: { id: 'm3', fromMe: false, remoteJid: '919876543210@s.whatsapp.net' },
    message: { conversation: 'stop sending hours info' },
  });
  assert.equal(skippedIgnore.reason, 'ignore_keyword_matched');

  // Whitelisted contact matching trigger gets reply with persona + knowledge base
  const replied = await service.handleIncomingMessage('t_rules', {
    key: { id: 'm4', fromMe: false, remoteJid: '919876543210@s.whatsapp.net' },
    pushName: 'Arjun',
    message: { conversation: 'What are your hours?' },
  });
  assert.equal(replied.replied, true);
  assert.ok(promptsSent[0][0].content.includes('Maya'));
  assert.ok(promptsSent[0][0].content.includes('Store hours: 9 AM - 6 PM IST.'));

  // Persistent history check: create a brand new NemotronService reading the same disk folder
  const nemotronReloaded = new NemotronService({ sessionsBaseDir: baseDir, fetchFn: fakeFetch });
  const reloadedContacts = nemotronReloaded.listContacts('t_rules');
  assert.equal(reloadedContacts.length, 1);
  assert.equal(reloadedContacts[0].jid, '919876543210@s.whatsapp.net');
  assert.equal(reloadedContacts[0].messageCount, 2);

  // Manual fromMe reply from owner's phone triggers human takeover pause!
  const takeoverRes = await service.handleIncomingMessage('t_rules', {
    key: { id: 'owner-manual-1', fromMe: true, remoteJid: '919876543210@s.whatsapp.net' },
    message: { conversation: 'Hey Arjun, taking over from here.' },
  });
  assert.equal(takeoverRes.paused, true);

  // Subsequent incoming message from Arjun is paused until resumed
  const pausedReply = await service.handleIncomingMessage('t_rules', {
    key: { id: 'm5', fromMe: false, remoteJid: '919876543210@s.whatsapp.net' },
    message: { conversation: 'What is the price?' },
  });
  assert.equal(pausedReply.reason, 'human_takeover_paused');

  // Manual resume restores auto-reply
  service.resumeContact('t_rules', '98765 43210');
  const resumedReply = await service.handleIncomingMessage('t_rules', {
    key: { id: 'm6', fromMe: false, remoteJid: '919876543210@s.whatsapp.net' },
    message: { conversation: 'What is the price?' },
  });
  assert.equal(resumedReply.replied, true);

  await service.shutdown();
});

test('Incoming WhatsApp images and voice notes are analyzed via Vision/Omni models and blocked in groups', async (t) => {
  const baseDir = createTempDir();
  t.after(() => fs.rmSync(baseDir, { recursive: true, force: true }));

  // Helper extraction checks
  assert.deepEqual(
    extractIncomingMediaInfo({
      viewOnceMessageV2: {
        message: { imageMessage: { mimetype: 'image/png', caption: 'Check bill', fileLength: 2048 } },
      },
    }),
    { kind: 'image', mimetype: 'image/png', caption: 'Check bill', fileLength: 2048 }
  );
  assert.deepEqual(
    extractIncomingMediaInfo({
      audioMessage: { mimetype: 'audio/ogg; codecs=opus', ptt: true, seconds: 7, fileLength: 4096 },
    }),
    { kind: 'audio', mimetype: 'audio/ogg', ptt: true, seconds: 7, fileLength: 4096 }
  );

  const apiRequests = [];
  const nemotron = new NemotronService({
    sessionsBaseDir: baseDir,
    fetchFn: async (_url, init) => {
      const body = JSON.parse(init.body);
      apiRequests.push(body);
      return {
        ok: true,
        async json() {
          return {
            model: body.model,
            choices: [{ message: { content: `Handled via ${body.model}` } }],
          };
        },
      };
    },
  });
  nemotron.updateConfig('t_media', {
    enabled: true,
    apiKey: 'nvapi-media-key-1234',
    skipQuietHours: true,
    debounceMs: 0,
    reactionsEnabled: false,
    voiceReplyMode: 'off',
  });

  const downloadedIds = [];
  const sentMessages = [];
  let sock;
  const service = new WhatsAppService({
    sessionsBaseDir: baseDir,
    nemotron,
    emitToTenant: () => {},
    pacer: new MessagePacer({ minDelayMs: 0, maxDelayMs: 0, enforceQuietHours: false, sleepFn: async () => {} }),
    downloadMediaMessage: async (msg) => {
      downloadedIds.push(msg.key.id);
      return Buffer.from('fake-media-bytes');
    },
    makeWASocket: () => {
      const ev = new EventEmitter();
      sock = {
        ev,
        user: { id: '911111111111:1@s.whatsapp.net' },
        end() {},
        async sendPresenceUpdate() {},
        async sendMessage(chatId, payload) {
          sentMessages.push({ chatId, payload });
          return { key: { id: `bot-media-${sentMessages.length}` } };
        },
      };
      return sock;
    },
    useMultiFileAuthState: async (dir) => {
      fs.mkdirSync(dir, { recursive: true });
      return { state: { creds: {}, keys: {} }, saveCreds: async () => {} };
    },
    makeCacheableSignalKeyStore: (k) => k,
    fetchLatestWaWebVersion: async () => ({ version: [2, 3000, 1], isLatest: true }),
    Browsers: { macOS: (b) => ['Mac OS', b, '14.0'] },
    DisconnectReason: { loggedOut: 401, restartRequired: 515 },
  });

  await service.initializeSession('t_media');
  sock.ev.emit('connection.update', { connection: 'open' });

  // 1. Group voice note must be blocked BEFORE media download or API call
  const grpAudio = await service.handleIncomingMessage('t_media', {
    key: { id: 'grp-aud-1', fromMe: false, remoteJid: '120363042123456@g.us', participant: '919876543210@s.whatsapp.net' },
    message: { audioMessage: { mimetype: 'audio/ogg; codecs=opus', ptt: true, seconds: 5 } },
  });
  assert.equal(grpAudio.reason, 'group_blocked');
  assert.equal(downloadedIds.length, 0);

  // 2. Direct DM image routes to visionModel with image_url base64 data URI
  const imgRes = await service.handleIncomingMessage('t_media', {
    key: { id: 'dm-img-1', fromMe: false, remoteJid: '919876543210@s.whatsapp.net' },
    pushName: 'Neha',
    message: { imageMessage: { mimetype: 'image/jpeg', caption: 'What is this?', fileLength: 16 } },
  });
  assert.equal(imgRes.replied, true);
  assert.equal(apiRequests[0].model, 'nvidia/nemotron-3.5-super-vl-120b-a12b');
  const imgUserContent = apiRequests[0].messages.at(-1).content;
  assert.equal(imgUserContent[1].type, 'image_url');
  assert.ok(imgUserContent[1].image_url.url.startsWith('data:image/jpeg;base64,'));

  // 3. Direct DM voice note routes to audioModel with audio_url data:audio/ogg;base64
  const audRes = await service.handleIncomingMessage('t_media', {
    key: { id: 'dm-aud-1', fromMe: false, remoteJid: '919876543210@s.whatsapp.net' },
    pushName: 'Neha',
    message: { audioMessage: { mimetype: 'audio/ogg; codecs=opus', ptt: true, seconds: 4, fileLength: 16 } },
  });
  assert.equal(audRes.replied, true);
  assert.equal(apiRequests[1].model, 'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning');
  const audUserContent = apiRequests[1].messages.at(-1).content;
  assert.equal(audUserContent[1].type, 'audio_url');
  assert.ok(audUserContent[1].audio_url.url.startsWith('data:audio/ogg;base64,'));

  // 4. Persisted history keeps text summaries only (never huge base64 blobs)
  const histRaw = fs.readFileSync(
    path.join(baseDir, '.wa_sessions', 'ai_histories', 'history_t_media.json'),
    'utf8'
  );
  assert.equal(histRaw.includes('data:image/'), false);
  assert.equal(histRaw.includes('data:audio/'), false);
  assert.ok(histRaw.includes('[Sent a voice note (4s)]'));

  await service.shutdown();
});

test('VIP Polite mode, per-contact tone overrides, chat viewer API, and stats work end-to-end', async (t) => {
  const baseDir = createTempDir();
  const capturedBodies = [];
  const nemotron = new NemotronService({
    sessionsBaseDir: baseDir,
    fetchFn: async (_url, init) => {
      const body = JSON.parse(init.body);
      capturedBodies.push(body);
      return {
        ok: true,
        async json() {
          return {
            model: body.model,
            choices: [{ message: { content: 'Reply recorded.' } }],
          };
        },
      };
    },
  });

  nemotron.updateConfig('t_vip', {
    enabled: true,
    apiKey: 'nvapi-vip-key-5678',
    vipContacts: ['98765 11111'],
    skipQuietHours: true,
    debounceMs: 0,
    reactionsEnabled: false,
    voiceReplyMode: 'off',
  });

  const service = new WhatsAppService({
    sessionsBaseDir: baseDir,
    nemotron,
    emitToTenant,
    pacer: new MessagePacer({ minDelayMs: 0, maxDelayMs: 0, enforceQuietHours: false, sleepFn: async () => {} }),
    makeWASocket: () => {
      const ev = new EventEmitter();
      return {
        ev,
        user: { id: '911111111111:1@s.whatsapp.net' },
        end() {},
        async sendPresenceUpdate() {},
        async sendMessage() {
          return { key: { id: `m-${capturedBodies.length}` } };
        },
      };
    },
    useMultiFileAuthState: async (dir) => {
      fs.mkdirSync(dir, { recursive: true });
      return { state: { creds: {}, keys: {} }, saveCreds: async () => {} };
    },
    makeCacheableSignalKeyStore: (k) => k,
    fetchLatestWaWebVersion: async () => ({ version: [2, 3000, 1], isLatest: true }),
    Browsers: { macOS: (b) => ['Mac OS', b, '14.0'] },
    DisconnectReason: { loggedOut: 401, restartRequired: 515 },
  });

  const app = createApp({ service, authService: null, corsOrigin: true });
  const server = http.createServer(app);
  initSocket(server, true);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  t.after(async () => {
    await service.shutdown();
    await closeSocket();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(baseDir, { recursive: true, force: true });
  });

  await service.initializeSession('t_vip');
  service.sessions.get('t_vip').status = 'CONNECTED';

  // 1. VIP contact sending slang STILL gets forced Polite mode (never savage)
  const vipRes = await service.handleIncomingMessage('t_vip', {
    key: { id: 'vip-1', fromMe: false, remoteJid: '919876511111@s.whatsapp.net' },
    pushName: 'Client Raj',
    message: { conversation: 'wtf why is this delayed?' },
  });
  assert.equal(vipRes.toneMode, 'polite');
  assert.ok(capturedBodies[0].messages[0].content.includes('VIP / Client Polite Mode'));
  assert.equal(capturedBodies[0].messages.some((m) => m.content.includes('TONE OVERRIDE')), false);

  // 2. Non-VIP friend with per-contact 'savage' override gets savage mode even on normal text
  const toneRes = await fetch(`${baseUrl}/api/whatsapp/contacts/tone`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-tenant-id': 't_vip' },
    body: JSON.stringify({ target: '98765 22222', mode: 'savage' }),
  });
  assert.equal(toneRes.status, 200);

  const friendRes = await service.handleIncomingMessage('t_vip', {
    key: { id: 'fr-1', fromMe: false, remoteJid: '919876522222@s.whatsapp.net' },
    pushName: 'Dost',
    message: { conversation: 'Hi' },
  });
  assert.equal(friendRes.toneMode, 'savage');
  assert.ok(capturedBodies[1].messages.some((m) => m.content.includes('TONE OVERRIDE')));

  // Second message verifies history sent to OpenAI only contains { role, content }
  await service.handleIncomingMessage('t_vip', {
    key: { id: 'fr-2', fromMe: false, remoteJid: '919876522222@s.whatsapp.net' },
    pushName: 'Dost',
    message: { conversation: 'Tell me more' },
  });
  for (const msg of capturedBodies[2].messages) {
    assert.deepEqual(Object.keys(msg).sort(), ['content', 'role']);
  }

  // 3. Chat Viewer & Stats endpoints return persisted stats and thread messages
  const chatsRes = await fetch(`${baseUrl}/api/whatsapp/chats`, {
    headers: { 'x-tenant-id': 't_vip' },
  });
  const chatsJson = await chatsRes.json();
  assert.equal(chatsRes.status, 200);
  assert.equal(chatsJson.data.stats.totalReplies, 3);
  assert.equal(chatsJson.data.stats.politeReplies, 1);
  assert.equal(chatsJson.data.stats.savageReplies, 2);
  assert.equal(chatsJson.data.contacts.length, 2);

  const threadRes = await fetch(
    `${baseUrl}/api/whatsapp/chat-history?jid=${encodeURIComponent('919876511111@s.whatsapp.net')}`,
    { headers: { 'x-tenant-id': 't_vip' } }
  );
  const threadJson = await threadRes.json();
  assert.equal(threadRes.status, 200);
  assert.equal(threadJson.data.isVip, true);
  assert.equal(threadJson.data.messages.length, 2);
  assert.equal(threadJson.data.messages[1].toneMode, 'polite');
});

test('Smart message batching, emoji reactions, and voice note PTT replies work end-to-end', async (t) => {
  // 1. Unit checks for speech cleaner, TTS service, and contextual reaction picker
  assert.equal(
    cleanTextForSpeech('Check **this** out [here](https://example.com) 🔥 https://foo.bar/baz'),
    'Check this out here link'
  );
  assert.equal(pickReactionEmoji({ text: 'thank you so much!', toneMode: 'polite', isVip: true }), '🙏');
  assert.equal(pickReactionEmoji({ text: 'fuck u idiot', toneMode: 'savage', isVip: false }), '💀');
  assert.equal(pickReactionEmoji({ text: 'What time do you open?', toneMode: 'normal' }), null);
  assert.equal(pickReactionEmoji({ text: '', toneMode: 'normal', modality: 'audio' }), '🎧');

  const ttsOgg = new TtsService({
    synthesizeMp3Fn: async () => Buffer.from('fake-mp3'),
    transcodeFn: async () => Buffer.from('fake-ogg-opus'),
  });
  const oggVoice = await ttsOgg.synthesizeVoiceNote('Hello **bro**!', { voice: 'en-IN-PrabhatNeural' });
  assert.equal(oggVoice.mimetype, 'audio/ogg; codecs=opus');
  assert.equal(oggVoice.ptt, true);
  assert.equal(oggVoice.format, 'ogg');

  const ttsFallbackMp3 = new TtsService({
    synthesizeMp3Fn: async () => Buffer.from('fake-mp3-only'),
    transcodeFn: async () => null,
  });
  const mp3Voice = await ttsFallbackMp3.synthesizeVoiceNote('Fallback audio test');
  assert.equal(mp3Voice.mimetype, 'audio/mpeg');
  assert.equal(mp3Voice.ptt, false);

  // 2. Integration test: debounce batching (3 texts -> 1 AI call + 1 reaction) + voice note reply
  const baseDir = createTempDir();
  t.after(() => fs.rmSync(baseDir, { recursive: true, force: true }));

  const aiRequests = [];
  const nemotron = new NemotronService({
    sessionsBaseDir: baseDir,
    fetchFn: async (_url, init) => {
      const body = JSON.parse(init.body);
      aiRequests.push(body);
      return {
        ok: true,
        async json() {
          return {
            model: body.model,
            choices: [{ message: { content: 'Got all three messages, bro! Here is my reply.' } }],
          };
        },
      };
    },
  });

  nemotron.updateConfig('t_batch', {
    enabled: true,
    apiKey: 'nvapi-batch-key-1234',
    debounceMs: 60,
    reactionsEnabled: true,
    voiceReplyMode: 'match_voice',
    voiceName: 'hi-IN-MadhurNeural',
    skipQuietHours: true,
  });

  const sentActions = [];
  const presences = [];
  let sock;
  const service = new WhatsAppService({
    sessionsBaseDir: baseDir,
    nemotron,
    tts: ttsOgg,
    emitToTenant: () => {},
    pacer: new MessagePacer({ minDelayMs: 0, maxDelayMs: 0, enforceQuietHours: false, sleepFn: async () => {} }),
    downloadMediaMessage: async () => Buffer.from('incoming-voice-note-bytes'),
    makeWASocket: () => {
      const ev = new EventEmitter();
      sock = {
        ev,
        user: { id: '911111111111:1@s.whatsapp.net' },
        end() {},
        async sendPresenceUpdate(status, chatId) {
          presences.push({ status, chatId });
        },
        async sendMessage(chatId, payload) {
          sentActions.push({ chatId, payload });
          return { key: { id: `bot-out-${sentActions.length}` } };
        },
      };
      return sock;
    },
    useMultiFileAuthState: async (dir) => {
      fs.mkdirSync(dir, { recursive: true });
      return { state: { creds: {}, keys: {} }, saveCreds: async () => {} };
    },
    makeCacheableSignalKeyStore: (k) => k,
    fetchLatestWaWebVersion: async () => ({ version: [2, 3000, 1], isLatest: true }),
    Browsers: { macOS: (b) => ['Mac OS', b, '14.0'] },
    DisconnectReason: { loggedOut: 401, restartRequired: 515 },
  });

  await service.initializeSession('t_batch');
  sock.ev.emit('connection.update', { connection: 'open' });

  const senderJid = '919876544444@s.whatsapp.net';
  const [r1, r2, r3] = await Promise.all([
    service.handleIncomingMessage('t_batch', {
      key: { id: 'b1', fromMe: false, remoteJid: senderJid },
      pushName: 'Sam',
      message: { conversation: 'yo bro' },
    }),
    service.handleIncomingMessage('t_batch', {
      key: { id: 'b2', fromMe: false, remoteJid: senderJid },
      pushName: 'Sam',
      message: { conversation: 'listen up' },
    }),
    service.handleIncomingMessage('t_batch', {
      key: { id: 'b3', fromMe: false, remoteJid: senderJid },
      pushName: 'Sam',
      message: { conversation: 'you free tonight?' },
    }),
  ]);

  assert.equal(aiRequests.length, 1);
  assert.equal(r1.batchedCount, 3);
  assert.equal(r3.batchedCount, 3);
  assert.ok(aiRequests[0].messages.at(-1).content.includes('yo bro\nlisten up\nyou free tonight?'));
  // Reaction + text reply sent for that single flush
  assert.equal(sentActions.length, 2);
  assert.deepEqual(sentActions[0].payload.react, {
    text: '🔥',
    key: { id: 'b3', fromMe: false, remoteJid: senderJid },
  });
  assert.deepEqual(sentActions[1].payload, { text: 'Got all three messages, bro! Here is my reply.' });

  // Incoming voice note triggers voice_note (ptt: true OGG/Opus) reply + reaction + recording presence
  const voiceRes = await service.handleIncomingMessage('t_batch', {
    key: { id: 'v1', fromMe: false, remoteJid: senderJid },
    pushName: 'Sam',
    message: { audioMessage: { mimetype: 'audio/ogg; codecs=opus', ptt: true, seconds: 3, fileLength: 26 } },
  });
  assert.equal(voiceRes.replied, true);
  assert.equal(voiceRes.replyFormat, 'voice_note');
  assert.equal(voiceRes.reactionEmoji, '🎧');
  assert.equal(sentActions[2].payload.react.text, '🎧');
  assert.equal(sentActions[3].payload.mimetype, 'audio/ogg; codecs=opus');
  assert.equal(sentActions[3].payload.ptt, true);
  assert.ok(Buffer.isBuffer(sentActions[3].payload.audio));
  assert.ok(presences.some((p) => p.status === 'recording'));

  const dashboard = service.getChatDashboard('t_batch');
  assert.equal(dashboard.stats.totalReplies, 2);
  assert.equal(dashboard.stats.audioReplies, 1);
  assert.equal(dashboard.stats.voiceOutReplies, 1);

  // Manual phone reply during debounce window cancels pending queued batch
  const pendingPromise = service.handleIncomingMessage('t_batch', {
    key: { id: 'c1', fromMe: false, remoteJid: senderJid },
    message: { conversation: 'hello again' },
  });
  const takeover = await service.handleIncomingMessage('t_batch', {
    key: { id: 'owner-cancel', fromMe: true, remoteJid: senderJid },
    message: { conversation: 'I got it' },
  });
  const cancelledRes = await pendingPromise;
  assert.equal(takeover.paused, true);
  assert.equal(cancelledRes.skipped, true);
  assert.equal(cancelledRes.reason, 'phone_reply');
  assert.equal(aiRequests.length, 2);

  await service.shutdown();
});

test('PDF documents, Sticker Vision, Self-Chat Copilot, and Slash Commands work end-to-end', async (t) => {
  // 1. Helper checks for sticker, document, quoted message, and slash commands
  assert.deepEqual(
    extractIncomingMediaInfo({
      stickerMessage: { mimetype: 'image/webp', isAnimated: true, accessibilityLabel: 'Laughing cat', fileLength: 1024 },
    }),
    { kind: 'sticker', mimetype: 'image/webp', isAnimated: true, accessibilityLabel: 'Laughing cat', fileLength: 1024 }
  );
  assert.deepEqual(
    extractIncomingMediaInfo({
      documentMessage: { mimetype: 'application/pdf', fileName: 'invoice.pdf', caption: 'Total?', fileLength: 2048 },
    }),
    { kind: 'document', docType: 'pdf', mimetype: 'application/pdf', fileName: 'invoice.pdf', caption: 'Total?', fileLength: 2048 }
  );
  assert.equal(
    extractQuotedMessageText({
      extendedTextMessage: {
        text: '/tldr',
        contextInfo: { quotedMessage: { conversation: 'Long meeting notes about Q4 launch.' } },
      },
    }),
    'Long meeting notes about Q4 launch.'
  );

  assert.deepEqual(parseSlashCommand('/help'), { name: 'help', arg: '' });
  assert.deepEqual(parseSlashCommand('/voice Hey reach by 6pm'), { name: 'voice', arg: 'Hey reach by 6pm' });
  assert.deepEqual(parseSlashCommand('/translate hindi Good morning'), {
    name: 'translate',
    targetLang: 'hindi',
    arg: 'Good morning',
  });
  assert.equal(parseSlashCommand('/notacommand hello'), null);

  // Real PDF text extraction via unpdf inside DocumentService
  const tinyPdf = '%PDF-1.4\n1 0 obj<< /Type /Catalog /Pages 2 0 R >>endobj\n2 0 obj<< /Type /Pages /Kids [3 0 R] /Count 1 >>endobj\n3 0 obj<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>endobj\n4 0 obj<< /Length 44 >>stream\nBT /F1 12 Tf 10 100 Td (Hello Invoice 500 USD) Tj ET\nendstream\nendobj\n5 0 obj<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>endobj\nxref\n0 6\n0000000000 65535 f \n0000000009 00000 n \n0000000058 00000 n \n0000000115 00000 n \n0000000241 00000 n \n0000000335 00000 n \ntrailer<< /Size 6 /Root 1 0 R >>\nstartxref\n405\n%%EOF';
  const docSvc = new DocumentService({
    convertStickerFn: async () => Buffer.from('converted-png-bytes'),
  });
  const pdfExtracted = await docSvc.extractDocumentText(Buffer.from(tinyPdf), {
    docType: 'pdf',
    fileName: 'bill.pdf',
  });
  assert.equal(pdfExtracted.text.includes('Hello Invoice 500 USD'), true);

  // 2. End-to-end WhatsAppService tests
  const baseDir = createTempDir();
  t.after(() => fs.rmSync(baseDir, { recursive: true, force: true }));

  const aiRequests = [];
  const nemotron = new NemotronService({
    sessionsBaseDir: baseDir,
    fetchFn: async (_url, init) => {
      const body = JSON.parse(init.body);
      aiRequests.push(body);
      return {
        ok: true,
        async json() {
          return {
            model: body.model,
            choices: [{ message: { content: `AI OK (${body.model})` } }],
          };
        },
      };
    },
  });

  // Notice contactFilterMode whitelist blocks strangers, yet Self-Chat Copilot still works!
  nemotron.updateConfig('t_mega', {
    enabled: true,
    apiKey: 'nvapi-mega-key-1234',
    contactFilterMode: 'whitelist',
    whitelistContacts: ['98765 55555'],
    debounceMs: 0,
    reactionsEnabled: true,
    voiceReplyMode: 'off',
    skipQuietHours: true,
  });

  const tts = new TtsService({
    synthesizeMp3Fn: async () => Buffer.from('mp3-bytes'),
    transcodeFn: async () => Buffer.from('ogg-opus-bytes'),
  });

  const mediaBuffers = {
    'doc-1': Buffer.from(tinyPdf),
    'stk-1': Buffer.from('fake-webp-bytes'),
  };
  const sentActions = [];
  let sock;
  const service = new WhatsAppService({
    sessionsBaseDir: baseDir,
    nemotron,
    tts,
    documentService: docSvc,
    emitToTenant: () => {},
    pacer: new MessagePacer({ minDelayMs: 0, maxDelayMs: 0, enforceQuietHours: false, sleepFn: async () => {} }),
    downloadMediaMessage: async (m) => mediaBuffers[m.key.id] || Buffer.from('other'),
    makeWASocket: () => {
      const ev = new EventEmitter();
      sock = {
        ev,
        user: { id: '911111111111:1@s.whatsapp.net', lid: '999888777666:1@lid' },
        end() {},
        async sendPresenceUpdate() {},
        async sendMessage(chatId, payload) {
          sentActions.push({ chatId, payload });
          return { key: { id: `bot-mega-${sentActions.length}` } };
        },
      };
      return sock;
    },
    useMultiFileAuthState: async (dir) => {
      fs.mkdirSync(dir, { recursive: true });
      return { state: { creds: {}, keys: {} }, saveCreds: async () => {} };
    },
    makeCacheableSignalKeyStore: (k) => k,
    fetchLatestWaWebVersion: async () => ({ version: [2, 3000, 1], isLatest: true }),
    Browsers: { macOS: (b) => ['Mac OS', b, '14.0'] },
    DisconnectReason: { loggedOut: 401, restartRequired: 515 },
  });

  await service.initializeSession('t_mega');
  sock.ev.emit('connection.update', { connection: 'open' });

  const friendJid = '919876555555@s.whatsapp.net';

  // PDF document triggers DocumentService + LLM analysis + 📄 reaction
  const docRes = await service.handleIncomingMessage('t_mega', {
    key: { id: 'doc-1', fromMe: false, remoteJid: friendJid },
    pushName: 'Rohan',
    message: {
      documentMessage: {
        mimetype: 'application/pdf',
        fileName: 'bill.pdf',
        caption: 'What is the amount?',
        fileLength: tinyPdf.length,
      },
    },
  });
  assert.equal(docRes.replied, true);
  assert.equal(docRes.modality, 'document');
  assert.equal(docRes.reactionEmoji, '📄');
  assert.ok(aiRequests[0].messages.at(-1).content.includes('Hello Invoice 500 USD'));

  // Sticker triggers WebP->PNG normalization + Vision model + 😂 reaction
  const stkRes = await service.handleIncomingMessage('t_mega', {
    key: { id: 'stk-1', fromMe: false, remoteJid: friendJid },
    pushName: 'Rohan',
    message: { stickerMessage: { mimetype: 'image/webp', isAnimated: false, fileLength: 15 } },
  });
  assert.equal(stkRes.replied, true);
  assert.equal(stkRes.modality, 'sticker');
  assert.equal(stkRes.reactionEmoji, '😂');
  assert.equal(aiRequests[1].model, 'nvidia/nemotron-3.5-super-vl-120b-a12b');
  assert.ok(aiRequests[1].messages.at(-1).content[1].image_url.url.startsWith('data:image/png;base64,'));

  // "Message Yourself" Self-Chat (fromMe: true matching own JID) does NOT pause, runs Copilot & slash commands!
  const selfJid = '911111111111@s.whatsapp.net';
  const helpRes = await service.handleIncomingMessage('t_mega', {
    key: { id: 'self-help', fromMe: true, remoteJid: selfJid },
    message: { conversation: '/help' },
  });
  assert.equal(helpRes.replied, true);
  assert.equal(helpRes.isSelfChat, true);
  assert.equal(aiRequests.length, 2); // No LLM call for /help!

  // /voice in self-chat synthesizes PTT voice note directly without calling LLM
  const voiceCmdRes = await service.handleIncomingMessage('t_mega', {
    key: { id: 'self-voice', fromMe: true, remoteJid: selfJid },
    message: { conversation: '/voice Stuck in traffic, reaching in 10 mins' },
  });
  assert.equal(voiceCmdRes.replied, true);
  assert.equal(voiceCmdRes.replyFormat, 'voice_note');
  assert.equal(aiRequests.length, 2);

  // /tldr with swipe-quoted message in self-chat sends summarized prompt with /tldr instruction
  const tldrRes = await service.handleIncomingMessage('t_mega', {
    key: { id: 'self-tldr', fromMe: true, remoteJid: selfJid },
    message: {
      extendedTextMessage: {
        text: '/tldr',
        contextInfo: { quotedMessage: { conversation: 'Quarterly budget review starts Monday 10 AM.' } },
      },
    },
  });
  assert.equal(tldrRes.replied, true);
  assert.equal(tldrRes.isSelfChat, true);
  assert.ok(aiRequests[2].messages.some((m) => m.role === 'system' && m.content.includes('SELF-CHAT AI COPILOT')));
  assert.ok(aiRequests[2].messages.some((m) => m.role === 'system' && m.content.includes('COMMAND /tldr')));
  assert.ok(aiRequests[2].messages.at(-1).content.includes('Quarterly budget review starts Monday 10 AM.'));

  const dashboard = service.getChatDashboard('t_mega');
  assert.equal(dashboard.stats.documentReplies, 1);
  assert.equal(dashboard.stats.stickerReplies, 1);
  assert.equal(dashboard.contacts.some((c) => c.jid === selfJid && c.paused), false);

  await service.shutdown();
});

test('Link/YouTube summarizer, SSRF protection, bilingual TTS auto-switch, Busy mode, Reminders, and Flood Shield work end-to-end', async (t) => {
  // 1. URL / YouTube extraction & SSRF blocking checks
  assert.deepEqual(extractUrlsFromText('Check https://youtu.be/dQw4w9WgXcQ, and https://example.com/news.'), [
    'https://youtu.be/dQw4w9WgXcQ',
    'https://example.com/news',
  ]);
  assert.equal(parseYouTubeVideoId('https://www.youtube.com/shorts/abcDEF12345'), 'abcDEF12345');

  await assert.rejects(() => assertSafePublicUrl('http://127.0.0.1:3001/api/health', { skipDnsLookup: true }), /blocked/i);
  await assert.rejects(() => assertSafePublicUrl('http://169.254.169.254/latest/meta-data', { skipDnsLookup: true }), /blocked/i);
  await assert.rejects(() => assertSafePublicUrl('http://localhost:8080', { skipDnsLookup: true }), /blocked/i);
  await assert.rejects(
    () => assertSafePublicUrl('https://evil.example', { lookupFn: async () => [{ address: '10.0.0.5', family: 4 }] }),
    /private/i
  );

  // 2. Bilingual speech detection & voice auto-switching checks
  assert.equal(detectSpeechLanguage('नमस्ते भाई कैसे हो'), 'hi');
  assert.equal(detectSpeechLanguage('Kya haal hai bhai aaj sab theek hai'), 'hi');
  assert.equal(detectSpeechLanguage('Good morning, please send the report'), 'en');
  assert.equal(
    autoSelectVoice({ text: 'Aaj kaise ho bhai?', preferredVoice: 'en-IN-PrabhatNeural', autoLanguageVoice: true }),
    'hi-IN-MadhurNeural'
  );
  assert.equal(
    autoSelectVoice({
      text: 'Please share invoice',
      preferredVoice: 'en-IN-PrabhatNeural',
      vipVoiceName: 'en-US-AndrewNeural',
      isVip: true,
    }),
    'en-US-AndrewNeural'
  );

  // 3. Reminder parsing checks
  const nowFixed = Date.UTC(2026, 10, 29, 12, 0, 0);
  const rel = parseReminderInput('25m Submit assignment', { nowMs: nowFixed });
  assert.equal(rel.dueAtMs, nowFixed + 25 * 60 * 1000);
  assert.equal(rel.message, 'Submit assignment');
  const clk = parseReminderInput('21:30 Call dad', { nowMs: nowFixed, tzOffsetMinutes: 330 });
  assert.ok(clk.dueAtMs > nowFixed);
  assert.equal(clk.message, 'Call dad');

  // 4. Full WhatsAppService + REST API integration test
  const baseDir = createTempDir();
  const capturedPrompts = [];
  const nemotron = new NemotronService({
    sessionsBaseDir: baseDir,
    fetchFn: async (_url, init) => {
      const body = JSON.parse(init.body);
      capturedPrompts.push(body);
      return {
        ok: true,
        async json() {
          return {
            model: body.model,
            choices: [{ message: { content: 'Acknowledged and logged!' } }],
          };
        },
      };
    },
  });

  nemotron.updateConfig('t_all4', {
    enabled: true,
    apiKey: 'nvapi-all4-key-9999',
    vipContacts: ['98765 77777'],
    debounceMs: 0,
    reactionsEnabled: false,
    voiceReplyMode: 'off',
    floodShieldEnabled: true,
    floodMaxMessages: 3,
    floodWindowSeconds: 60,
    floodCooldownMinutes: 5,
    skipQuietHours: true,
  });

  const linkSvc = new LinkService({
    fetchFn: async (url) => {
      if (url.includes('youtube.com/oembed')) {
        return {
          ok: true,
          url,
          headers: { get: () => 'application/json' },
          async text() {
            return JSON.stringify({ title: 'Nemotron 3 Architecture Deep Dive', author_name: 'NVIDIA Developer' });
          },
        };
      }
      return {
        ok: true,
        url,
        headers: { get: () => 'text/html' },
        async text() {
          return '<html><head><title>NVIDIA AI Release</title><meta name="description" content="Multi-modal gateway announcement"></head><body>Open weights benchmarks and latency results.</body></html>';
        },
      };
    },
  });

  const synthVoices = [];
  const tts = new TtsService({
    synthesizeMp3Fn: async (_spoken, voice) => {
      synthVoices.push(voice);
      return Buffer.from('mp3-preview-bytes');
    },
    transcodeFn: async () => Buffer.from('ogg-preview-bytes'),
  });

  const sentMessages = [];
  let sock;
  const service = new WhatsAppService({
    sessionsBaseDir: baseDir,
    nemotron,
    linkService: linkSvc,
    tts,
    disableReminderScheduler: true,
    emitToTenant,
    pacer: new MessagePacer({ minDelayMs: 0, maxDelayMs: 0, enforceQuietHours: false, sleepFn: async () => {} }),
    makeWASocket: () => {
      const ev = new EventEmitter();
      sock = {
        ev,
        user: { id: '911111111111:1@s.whatsapp.net' },
        end() {},
        async sendPresenceUpdate() {},
        async sendMessage(chatId, payload) {
          sentMessages.push({ chatId, payload });
          return { key: { id: `out-${sentMessages.length}` } };
        },
      };
      return sock;
    },
    useMultiFileAuthState: async (dir) => {
      fs.mkdirSync(dir, { recursive: true });
      return { state: { creds: {}, keys: {} }, saveCreds: async () => {} };
    },
    makeCacheableSignalKeyStore: (k) => k,
    fetchLatestWaWebVersion: async () => ({ version: [2, 3000, 1], isLatest: true }),
    Browsers: { macOS: (b) => ['Mac OS', b, '14.0'] },
    DisconnectReason: { loggedOut: 401, restartRequired: 515 },
  });

  const app = createApp({ service, authService: null, corsOrigin: true });
  const server = http.createServer(app);
  initSocket(server, true);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  t.after(async () => {
    await service.shutdown();
    await closeSocket();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(baseDir, { recursive: true, force: true });
  });

  await service.initializeSession('t_all4');
  sock.ev.emit('connection.update', { connection: 'open' });

  const selfJid = '911111111111@s.whatsapp.net';
  const vipJid = '919876577777@s.whatsapp.net';
  const spamJid = '919876588888@s.whatsapp.net';

  // A. Friends cannot run owner-only commands (/busy, /catchup, /remind)
  const blockedCmd = await service.handleIncomingMessage('t_all4', {
    key: { id: 'fr-cmd-1', fromMe: false, remoteJid: spamJid },
    message: { conversation: '/busy sleeping' },
  });
  assert.equal(blockedCmd.reason, 'owner_command_only');

  // B. Self-Chat /busy sleeping enables Busy Mode
  const busyRes = await service.handleIncomingMessage('t_all4', {
    key: { id: 'self-busy', fromMe: true, remoteJid: selfJid },
    message: { conversation: '/busy sleeping back at 7am' },
  });
  assert.equal(busyRes.replied, true);
  assert.equal(nemotron.getPublicConfig('t_all4').busyModeEnabled, true);
  assert.equal(nemotron.getPublicConfig('t_all4').busyProfile, 'sleeping');

  // C. VIP shares YouTube + Webpage URL during Busy Mode -> enriches LLM + logs urgent VIP Catch-Up item
  const linkRes = await service.handleIncomingMessage('t_all4', {
    key: { id: 'vip-link', fromMe: false, remoteJid: vipJid },
    pushName: 'VIP Meera',
    message: { conversation: 'URGENT check this video https://youtu.be/dQw4w9WgXcQ please!' },
  });
  assert.equal(linkRes.replied, true);
  assert.ok(capturedPrompts[0].messages[0].content.includes('OWNER BUSY / AWAY MODE'));
  assert.ok(capturedPrompts[0].messages.at(-1).content.includes('Nemotron 3 Architecture Deep Dive'));

  // Self-Chat /back turns off Busy Mode & returns formatted Catch-Up Digest
  const backRes = await service.handleIncomingMessage('t_all4', {
    key: { id: 'self-back', fromMe: true, remoteJid: selfJid },
    message: { conversation: '/back' },
  });
  assert.equal(backRes.replied, true);
  assert.equal(nemotron.getPublicConfig('t_all4').busyModeEnabled, false);
  assert.ok(backRes.replyText.includes('VIP Meera'));
  assert.ok(backRes.replyText.includes('URGENT'));

  // D. Self-Chat /remind persists & ReminderService dispatches due reminder
  const remRes = await service.handleIncomingMessage('t_all4', {
    key: { id: 'self-rem', fromMe: true, remoteJid: selfJid },
    message: { conversation: '/remind 10m Upload slides' },
  });
  assert.equal(remRes.replied, true);
  service.reminders.onDueHandler = (item) => service.handleDueReminder(item);
  const dueDispatched = await service.reminders.processDueReminders(Date.now() + 20 * 60 * 1000);
  assert.equal(dueDispatched.length, 1);
  assert.ok(sentMessages.some((m) => m.chatId === selfJid && m.payload.text?.includes('Upload slides')));

  // REST checks: voice-test (Hindi auto-switch), reminders list/create/cancel, busy-mode & catchup clear
  const voiceTestHttp = await fetch(`${baseUrl}/api/whatsapp/voice-test`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-tenant-id': 't_all4' },
    body: JSON.stringify({ text: 'नमस्ते भाई कैसे हो', voice: 'en-IN-PrabhatNeural', autoLanguageVoice: true }),
  });
  const voiceJson = await voiceTestHttp.json();
  assert.equal(voiceTestHttp.status, 200);
  assert.equal(voiceJson.data.voice, 'hi-IN-MadhurNeural');
  assert.ok(voiceJson.data.audioBase64.length > 0);
  assert.equal(synthVoices.at(-1), 'hi-IN-MadhurNeural');

  const clearCatchupHttp = await fetch(`${baseUrl}/api/whatsapp/catchup/clear`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-tenant-id': 't_all4' },
    body: '{}',
  });
  assert.equal(clearCatchupHttp.status, 200);
  assert.equal(service.getCatchupDigest('t_all4').length, 0);

  // E. Anti-Spam Flood Shield blocks burst beyond floodMaxMessages=3
  for (let i = 1; i <= 3; i += 1) {
    const okMsg = await service.handleIncomingMessage('t_all4', {
      key: { id: `sp-${i}`, fromMe: false, remoteJid: spamJid },
      message: { conversation: `msg ${i}` },
    });
    assert.equal(okMsg.replied, true);
  }
  const mutedMsg = await service.handleIncomingMessage('t_all4', {
    key: { id: 'sp-4', fromMe: false, remoteJid: spamJid },
    message: { conversation: 'msg 4 spam burst' },
  });
  assert.equal(mutedMsg.skipped, true);
  assert.equal(mutedMsg.reason, 'flood_shield_muted');
  assert.equal(service.getChatDashboard('t_all4').stats.floodBlocked, 1);
  assert.equal(service.getChatDashboard('t_all4').stats.linksRead, 1);
});

test('AI image generator & meme creator (/imagine, /meme, and REST preview) work end-to-end', async (t) => {
  // 1. Unit checks for prompt formatting, endpoint resolution, magic-byte MIME, and slash commands
  assert.equal(buildImagePrompt('sunset cat', 'imagine'), 'sunset cat');
  assert.ok(buildImagePrompt('Me at 3AM | Fixing production', 'meme').includes('Top meme caption concept: "Me at 3AM"'));
  assert.deepEqual(
    resolveImageEndpoint({ provider: 'nvidia', model: 'black-forest-labs/flux.1-schnell' }),
    {
      url: 'https://ai.api.nvidia.com/v1/genai/black-forest-labs/flux.1-schnell',
      style: 'nvidia-genai',
      model: 'black-forest-labs/flux.1-schnell',
    }
  );
  assert.deepEqual(
    resolveImageEndpoint({ provider: 'custom', baseUrl: 'https://api.example.com/v1', model: 'dall-e-3' }),
    {
      url: 'https://api.example.com/v1/images/generations',
      style: 'openai-images',
      model: 'dall-e-3',
    }
  );
  assert.equal(detectImageMime(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d])), 'image/png');
  assert.equal(detectImageMime(Buffer.from([0xff, 0xd8, 0xff, 0xe0])), 'image/jpeg');
  assert.deepEqual(parseSlashCommand('/imagine cyberpunk lion'), { name: 'imagine', arg: 'cyberpunk lion' });
  assert.deepEqual(parseSlashCommand('/meme Mondays | Coffee'), { name: 'meme', arg: 'Mondays | Coffee' });

  // 2. End-to-end WhatsAppService & REST endpoint check
  const baseDir = createTempDir();
  const fakePng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01, 0x02]);
  const fakeJpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);

  const imgCalls = [];
  const imageSvc = new ImageGenerationService({
    fetchFn: async (url, init) => {
      const body = JSON.parse(init.body);
      imgCalls.push({ url, headers: init.headers, body });
      const chosen = body.prompt.includes('meme') ? fakeJpeg : fakePng;
      return {
        ok: true,
        async json() {
          return {
            artifacts: [{ base64: chosen.toString('base64'), finishReason: 'SUCCESS' }],
          };
        },
      };
    },
  });

  const nemotron = new NemotronService({ sessionsBaseDir: baseDir });
  nemotron.updateConfig('t_img', {
    enabled: true,
    apiKey: 'nvapi-img-key-1234',
    debounceMs: 0,
    reactionsEnabled: true,
    skipQuietHours: true,
  });

  const sentPayloads = [];
  let sock;
  const service = new WhatsAppService({
    sessionsBaseDir: baseDir,
    nemotron,
    imageService: imageSvc,
    disableReminderScheduler: true,
    emitToTenant,
    pacer: new MessagePacer({ minDelayMs: 0, maxDelayMs: 0, enforceQuietHours: false, sleepFn: async () => {} }),
    makeWASocket: () => {
      const ev = new EventEmitter();
      sock = {
        ev,
        user: { id: '911111111111:1@s.whatsapp.net' },
        end() {},
        async sendPresenceUpdate() {},
        async sendMessage(chatId, payload) {
          sentPayloads.push({ chatId, payload });
          return { key: { id: `img-out-${sentPayloads.length}` } };
        },
      };
      return sock;
    },
    useMultiFileAuthState: async (dir) => {
      fs.mkdirSync(dir, { recursive: true });
      return { state: { creds: {}, keys: {} }, saveCreds: async () => {} };
    },
    makeCacheableSignalKeyStore: (k) => k,
    fetchLatestWaWebVersion: async () => ({ version: [2, 3000, 1], isLatest: true }),
    Browsers: { macOS: (b) => ['Mac OS', b, '14.0'] },
    DisconnectReason: { loggedOut: 401, restartRequired: 515 },
  });

  const app = createApp({ service, authService: null, corsOrigin: true });
  const server = http.createServer(app);
  initSocket(server, true);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  t.after(async () => {
    await service.shutdown();
    await closeSocket();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(baseDir, { recursive: true, force: true });
  });

  await service.initializeSession('t_img');
  sock.ev.emit('connection.update', { connection: 'open' });

  const selfJid = '911111111111@s.whatsapp.net';
  const dmJid = '919876599999@s.whatsapp.net';

  // Group /imagine is strictly blocked before any API call
  const grpImg = await service.handleIncomingMessage('t_img', {
    key: { id: 'grp-img-1', fromMe: false, remoteJid: '120363042123456@g.us', participant: dmJid },
    message: { conversation: '/imagine dragon' },
  });
  assert.equal(grpImg.reason, 'group_blocked');
  assert.equal(imgCalls.length, 0);

  // /imagine in Self-Chat sends FLUX PNG image
  const selfImg = await service.handleIncomingMessage('t_img', {
    key: { id: 'self-img-1', fromMe: true, remoteJid: selfJid },
    message: { conversation: '/imagine cyber cat sipping chai' },
  });
  assert.equal(selfImg.replied, true);
  assert.equal(selfImg.replyFormat, 'image');
  assert.equal(imgCalls[0].url, 'https://ai.api.nvidia.com/v1/genai/black-forest-labs/flux.1-schnell');
  assert.equal(imgCalls[0].body.steps, 4);
  assert.equal(sentPayloads[0].payload.mimetype, 'image/png');
  assert.ok(Buffer.isBuffer(sentPayloads[0].payload.image));

  // /meme in DM reacts 🎨 + sends comedic JPEG meme
  const dmMeme = await service.handleIncomingMessage('t_img', {
    key: { id: 'dm-meme-1', fromMe: false, remoteJid: dmJid },
    pushName: 'Kiran',
    message: { conversation: '/meme Client asks for free redesign | Me smiling with pain' },
  });
  assert.equal(dmMeme.replied, true);
  assert.equal(dmMeme.modality, 'command_meme');
  assert.equal(dmMeme.reactionEmoji, '🎨');
  assert.equal(sentPayloads[1].payload.react.text, '🎨');
  assert.equal(sentPayloads[2].payload.mimetype, 'image/jpeg');

  // REST POST /api/whatsapp/image-generate preview works
  const restImg = await fetch(`${baseUrl}/api/whatsapp/image-generate`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-tenant-id': 't_img' },
    body: JSON.stringify({ prompt: 'futuristic skyline', mode: 'imagine' }),
  });
  const restJson = await restImg.json();
  assert.equal(restImg.status, 200);
  assert.equal(restJson.data.mimetype, 'image/png');
  assert.equal(restJson.data.imageBase64, fakePng.toString('base64'));

  // Analytics & history persisted cleanly
  const dash = service.getChatDashboard('t_img');
  assert.equal(dash.stats.imagesGenerated, 2);
});

test('Typing and recording indicators activate immediately while AI thinks and clean up on errors', async (t) => {
  const baseDir = createTempDir();
  t.after(() => fs.rmSync(baseDir, { recursive: true, force: true }));

  const timeline = [];
  let shouldFailLlm = false;

  const nemotron = new NemotronService({
    sessionsBaseDir: baseDir,
    fetchFn: async () => {
      timeline.push('llm:start');
      await new Promise((r) => setTimeout(r, 30));
      if (shouldFailLlm) {
        throw new Error('NIM timeout');
      }
      timeline.push('llm:done');
      return {
        ok: true,
        async json() {
          return {
            model: 'nvidia/nemotron-3-ultra-550b-a55b',
            choices: [{ message: { content: 'Done thinking!' } }],
          };
        },
      };
    },
  });

  nemotron.updateConfig('t_typing', {
    enabled: true,
    apiKey: 'nvapi-typing-key-1234',
    debounceMs: 0,
    typingWhileThinking: true,
    reactionsEnabled: false,
    voiceReplyMode: 'off',
    skipQuietHours: true,
  });

  const imageSvc = new ImageGenerationService({
    fetchFn: async () => {
      timeline.push('flux:start');
      await new Promise((r) => setTimeout(r, 20));
      timeline.push('flux:done');
      return {
        ok: true,
        async json() {
          return { artifacts: [{ base64: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x01]).toString('base64') }] };
        },
      };
    },
  });

  const subscribed = [];
  let sock;
  const service = new WhatsAppService({
    sessionsBaseDir: baseDir,
    nemotron,
    imageService: imageSvc,
    disableReminderScheduler: true,
    presenceRefreshMs: 1000,
    emitToTenant: () => {},
    pacer: new MessagePacer({ minDelayMs: 0, maxDelayMs: 0, enforceQuietHours: false, sleepFn: async () => {} }),
    makeWASocket: () => {
      const ev = new EventEmitter();
      sock = {
        ev,
        user: { id: '911111111111:1@s.whatsapp.net', lid: '999000111222:1@lid' },
        end() {},
        async presenceSubscribe(target) {
          subscribed.push(target);
          timeline.push(`subscribe:${target}`);
        },
        async sendPresenceUpdate(state, target) {
          timeline.push(`presence:${state}${target ? `:${target}` : ''}`);
        },
        async sendMessage() {
          timeline.push('msg:sent');
          return { key: { id: `m-${timeline.length}` } };
        },
      };
      return sock;
    },
    useMultiFileAuthState: async (dir) => {
      fs.mkdirSync(dir, { recursive: true });
      return { state: { creds: {}, keys: {} }, saveCreds: async () => {} };
    },
    makeCacheableSignalKeyStore: (k) => k,
    fetchLatestWaWebVersion: async () => ({ version: [2, 3000, 1], isLatest: true }),
    Browsers: { macOS: (b) => ['Mac OS', b, '14.0'] },
    DisconnectReason: { loggedOut: 401, restartRequired: 515 },
  });

  await service.initializeSession('t_typing');
  sock.ev.emit('connection.update', { connection: 'open' });

  const dmJid = '919876512345@s.whatsapp.net';
  const dmLid = '555666777999@lid';

  // 1. Standard DM with LID + alt PN: subscribes & composes immediately BEFORE llm:start
  timeline.length = 0;
  await service.handleIncomingMessage('t_typing', {
    key: { id: 'typ-1', fromMe: false, remoteJid: dmLid, remoteJidAlt: dmJid },
    message: { conversation: 'Think carefully about this' },
  });
  const composingIdx = timeline.indexOf(`presence:composing:${dmLid}`);
  const altComposingIdx = timeline.indexOf(`presence:composing:${dmJid}`);
  const llmStartIdx = timeline.indexOf('llm:start');
  assert.ok(subscribed.includes(dmLid));
  assert.ok(subscribed.includes(dmJid));
  assert.ok(composingIdx !== -1 && altComposingIdx !== -1 && composingIdx < llmStartIdx);
  assert.equal(timeline.at(-1), `presence:paused:${dmJid}`);

  // 2. /imagine command: composing starts BEFORE flux:start
  timeline.length = 0;
  await service.handleIncomingMessage('t_typing', {
    key: { id: 'typ-2', fromMe: false, remoteJid: dmJid },
    message: { conversation: '/imagine coffee cup' },
  });
  assert.ok(timeline.indexOf(`presence:composing:${dmJid}`) < timeline.indexOf('flux:start'));
  assert.equal(timeline.at(-1), `presence:paused:${dmJid}`);

  // 3. LLM error still cleans up by emitting paused so typing never gets stuck
  timeline.length = 0;
  shouldFailLlm = true;
  const errRes = await service.handleIncomingMessage('t_typing', {
    key: { id: 'typ-3', fromMe: false, remoteJid: dmJid },
    message: { conversation: 'Fail cleanly' },
  });
  assert.equal(errRes.replied, false);
  assert.equal(timeline[0], `presence:composing:${dmJid}`);
  assert.equal(timeline.at(-1), `presence:paused:${dmJid}`);

  // 4. Debounce mode shows composing AT 0ms right when message 1 enters the buffer!
  shouldFailLlm = false;
  timeline.length = 0;
  nemotron.updateConfig('t_typing', { debounceMs: 50 });
  const debouncedPromise = service.handleIncomingMessage('t_typing', {
    key: { id: 'typ-4', fromMe: false, remoteJid: dmJid },
    message: { conversation: 'Wait and type immediately' },
  });
  await new Promise((r) => setTimeout(r, 10));
  assert.ok(timeline.includes(`presence:composing:${dmJid}`));
  assert.equal(timeline.includes('llm:start'), false); // Still in debounce wait!
  await debouncedPromise;
  assert.equal(timeline.at(-1), `presence:paused:${dmJid}`);

  await service.shutdown();
});

test('Natural-language image requests via [[GENERATE_IMAGE]] send real WhatsApp images', async (t) => {
  assert.deepEqual(extractGeneratedImageTag('[[GENERATE_IMAGE: neon lotus at night]]'), {
    mode: 'imagine',
    prompt: 'neon lotus at night',
    extraText: '',
  });
  assert.deepEqual(extractGeneratedImageTag('Here it is!\n[[GENERATE_MEME: cat debugging prod]]'), {
    mode: 'meme',
    prompt: 'cat debugging prod',
    extraText: 'Here it is!',
  });
  assert.equal(extractGeneratedImageTag('Normal conversation reply'), null);

  const baseDir = createTempDir();
  t.after(() => fs.rmSync(baseDir, { recursive: true, force: true }));

  const promptsSent = [];
  const nemotron = new NemotronService({
    sessionsBaseDir: baseDir,
    fetchFn: async (_url, init) => {
      const body = JSON.parse(init.body);
      promptsSent.push(body);
      return {
        ok: true,
        async json() {
          return {
            model: body.model,
            choices: [
              {
                message: {
                  content: '[[GENERATE_IMAGE: Cyberpunk neon lotus glowing over Mumbai rain]]',
                },
              },
            ],
          };
        },
      };
    },
  });
  nemotron.updateConfig('t_nl_img', {
    enabled: true,
    apiKey: 'nvapi-nl-key-1234',
    debounceMs: 0,
    skipQuietHours: true,
  });

  const fluxCalls = [];
  const fakePng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const imageSvc = new ImageGenerationService({
    fetchFn: async (url, init) => {
      fluxCalls.push(JSON.parse(init.body));
      return {
        ok: true,
        async json() {
          return { artifacts: [{ base64: fakePng.toString('base64') }] };
        },
      };
    },
  });

  const sent = [];
  let sock;
  const service = new WhatsAppService({
    sessionsBaseDir: baseDir,
    nemotron,
    imageService: imageSvc,
    disableReminderScheduler: true,
    emitToTenant: () => {},
    pacer: new MessagePacer({ minDelayMs: 0, maxDelayMs: 0, enforceQuietHours: false, sleepFn: async () => {} }),
    makeWASocket: () => {
      const ev = new EventEmitter();
      sock = {
        ev,
        user: { id: '911111111111:1@s.whatsapp.net', lid: '174814211883148:2@lid' },
        end() {},
        async sendPresenceUpdate() {},
        async sendMessage(chatId, payload) {
          sent.push({ chatId, payload });
          return { key: { id: `nl-${sent.length}` } };
        },
      };
      return sock;
    },
    useMultiFileAuthState: async (dir) => {
      fs.mkdirSync(dir, { recursive: true });
      return { state: { creds: {}, keys: {} }, saveCreds: async () => {} };
    },
    makeCacheableSignalKeyStore: (k) => k,
    fetchLatestWaWebVersion: async () => ({ version: [2, 3000, 1], isLatest: true }),
    Browsers: { macOS: (b) => ['Mac OS', b, '14.0'] },
    DisconnectReason: { loggedOut: 401, restartRequired: 515 },
  });

  await service.initializeSession('t_nl_img');
  sock.ev.emit('connection.update', { connection: 'open' });

  const selfLid = '174814211883148@lid';
  const res = await service.handleIncomingMessage('t_nl_img', {
    key: { id: 'nl-req-1', fromMe: true, remoteJid: selfLid },
    message: { conversation: 'generate me a neon lotus wallpaper' },
  });

  assert.equal(res.replied, true);
  assert.equal(res.replyFormat, 'image');
  assert.equal(res.modality, 'command_imagine');
  assert.ok(promptsSent[0].messages[0].content.includes('Gateway Image & Meme Tool'));
  assert.equal(fluxCalls[0].prompt, 'Cyberpunk neon lotus glowing over Mumbai rain');
  assert.equal(sent[0].chatId, selfLid);
  assert.ok(Buffer.isBuffer(sent[0].payload.image));
  assert.equal(sent[0].payload.mimetype, 'image/png');
  assert.equal(sent[0].payload.caption.includes('[[GENERATE_IMAGE'), false);

  const hist = service.getChatHistory('t_nl_img', selfLid);
  assert.equal(hist.messages.at(-1).replyFormat, 'image');
  assert.equal(hist.messages.at(-1).content.includes('[[GENERATE_IMAGE'), false);
  assert.equal(service.getChatDashboard('t_nl_img').stats.imagesGenerated, 1);

  await service.shutdown();
});

test('ImageGenerationService handles NVCF 202 polling, 504 -> Pollinations -> AI Horde fallbacks, and /imagine error notices', async (t) => {
  const fakeJpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(64, 1)]);
  const fakeWebp = Buffer.concat([Buffer.from('RIFF\x00\x00\x00\x00WEBP'), Buffer.alloc(64, 2)]);
  const fakePng = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64, 3)]);

  // 1. NVCF 202 async polling resolves via /v2/nvcf/pexec/status/:reqId
  const pollUrls = [];
  let nvPollAttempt = 0;
  const asyncImgSvc = new ImageGenerationService({
    pollIntervalMs: 0,
    fetchFn: async (url, init) => {
      pollUrls.push({ url, method: init?.method, headers: init?.headers });
      if (url.includes('ai.api.nvidia.com/v1/genai/')) {
        return {
          ok: true,
          status: 202,
          headers: new Headers({ 'nvcf-reqid': 'req-abc-123' }),
          async json() {
            return { id: 'req-abc-123' };
          },
        };
      }
      if (url.endsWith('/req-abc-123')) {
        nvPollAttempt += 1;
        if (nvPollAttempt === 1) {
          return { ok: true, status: 202, headers: new Headers(), async json() { return {}; } };
        }
        return {
          ok: true,
          status: 200,
          headers: new Headers(),
          async json() {
            return { artifacts: [{ base64: fakePng.toString('base64') }] };
          },
        };
      }
      throw new Error(`Unexpected URL: ${url}`);
    },
  });

  const polledImg = await asyncImgSvc.generateImage('neon peacock', { apiKey: 'nvapi-test' });
  assert.equal(pollUrls[0].headers['NVCF-POLL-SECONDS'], '5');
  assert.equal(pollUrls[1].url, 'https://api.nvcf.nvidia.com/v2/nvcf/pexec/status/req-abc-123');
  assert.equal(polledImg.mimetype, 'image/png');

  // 2. NVIDIA 504 -> HF FLUX.1-schnell Space SSE + WebP->PNG conversion, and cooldown skips broken NVIDIA next call
  const fallbackCalls = [];
  const hfFallbackSvc = new ImageGenerationService({
    pollIntervalMs: 0,
    cooldownMs: 60000,
    webpToPngFn: async (buf) => (buf[0] === 0x52 ? fakePng : null),
    fetchFn: async (url) => {
      fallbackCalls.push(url);
      if (url.includes('ai.api.nvidia.com')) {
        return {
          ok: false,
          status: 504,
          headers: new Headers({ 'nvcf-status': 'errored' }),
          async json() {
            return {};
          },
        };
      }
      if (url === 'https://black-forest-labs-flux-1-schnell.hf.space/gradio_api/call/infer') {
        return { ok: true, status: 200, async json() { return { event_id: 'ev-hf-1' }; } };
      }
      if (url === 'https://black-forest-labs-flux-1-schnell.hf.space/gradio_api/call/infer/ev-hf-1') {
        return {
          ok: true,
          status: 200,
          async text() {
            return 'event: complete\ndata: [{"url":"https://black-forest-labs-flux-1-schnell.hf.space/gradio_api/file=/tmp/out.webp"}]\n\n';
          },
        };
      }
      if (url.endsWith('/tmp/out.webp')) {
        return { ok: true, status: 200, async arrayBuffer() { return fakeWebp; } };
      }
      throw new Error(`Unexpected URL: ${url}`);
    },
  });

  const fb1 = await hfFallbackSvc.generateImage('cyber car Mumbai', { apiKey: 'nvapi-test' });
  assert.equal(fb1.model, 'hf/black-forest-labs/FLUX.1-schnell');
  assert.equal(fb1.mimetype, 'image/png');
  assert.equal(fallbackCalls.length, 4);

  // Second request within cooldown skips straight to HF FLUX Space without hitting dead NVIDIA URL
  const fb2 = await hfFallbackSvc.generateImage('cyber bike Pune', { apiKey: 'nvapi-test' });
  assert.equal(fb2.model, 'hf/black-forest-labs/FLUX.1-schnell');
  assert.equal(fallbackCalls.length, 7);
  assert.equal(fallbackCalls[4], 'https://black-forest-labs-flux-1-schnell.hf.space/gradio_api/call/infer');

  // 3a. HF Space error -> Pollinations fallback
  const polSvc = new ImageGenerationService({
    pollIntervalMs: 0,
    fetchFn: async (url) => {
      if (url.includes('ai.api.nvidia.com') || url.includes('hf.space')) {
        return { ok: false, status: 503, headers: new Headers(), async json() { return {}; } };
      }
      if (url.startsWith('https://pollinations.ai/prompt/')) {
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'image/jpeg', 'x-model-used': 'flux' }),
          async arrayBuffer() { return fakeJpeg; },
        };
      }
      throw new Error(`Unexpected URL: ${url}`);
    },
  });
  const polRes = await polSvc.generateImage('cyber boat Mumbai', { apiKey: 'nvapi-test' });
  assert.equal(polRes.model, 'pollinations/flux');
  assert.equal(polRes.mimetype, 'image/jpeg');

  // 3b. HF Space + Pollinations 402 rate-limit -> falls back to AI Horde /check -> /status + WebP->PNG
  const hordeSvc = new ImageGenerationService({
    pollIntervalMs: 0,
    webpToPngFn: async (buf) => (buf[0] === 0x52 ? fakePng : null),
    fetchFn: async (url) => {
      if (url.includes('ai.api.nvidia.com') || url.includes('hf.space')) {
        return { ok: false, status: 504, headers: new Headers(), async json() { return {}; } };
      }
      if (url.startsWith('https://pollinations.ai/prompt/')) {
        return {
          ok: false,
          status: 402,
          headers: new Headers({ 'content-type': 'application/json' }),
          async arrayBuffer() {
            return Buffer.from(JSON.stringify({ error: { message: 'Free limit reached' } }));
          },
        };
      }
      if (url === 'https://stablehorde.net/api/v2/generate/async') {
        return { ok: true, status: 202, async json() { return { id: 'horde-job-1', kudos: 5 }; } };
      }
      if (url === 'https://stablehorde.net/api/v2/generate/check/horde-job-1') {
        return { ok: true, status: 200, async json() { return { done: true, faulted: false }; } };
      }
      if (url === 'https://stablehorde.net/api/v2/generate/status/horde-job-1') {
        return {
          ok: true,
          status: 200,
          async json() {
            return { done: true, generations: [{ model: 'Deliberate', img: 'https://cdn.example/out.webp' }] };
          },
        };
      }
      if (url === 'https://cdn.example/out.webp') {
        return { ok: true, status: 200, async arrayBuffer() { return fakeWebp; } };
      }
      throw new Error(`Unexpected URL: ${url}`);
    },
  });

  const hordeRes = await hordeSvc.generateImage('retro tram in Kolkata', { apiKey: 'nvapi-test' });
  assert.equal(hordeRes.model, 'horde/Deliberate');
  assert.equal(hordeRes.mimetype, 'image/png');
  assert.deepEqual(hordeRes.buffer, fakePng);

  // 4. /imagine slash command total failure notifies WhatsApp user instead of silently hanging
  const baseDir = createTempDir();
  t.after(() => fs.rmSync(baseDir, { recursive: true, force: true }));
  const nemotron = new NemotronService({ sessionsBaseDir: baseDir });
  nemotron.updateConfig('t_img_err', {
    enabled: true,
    apiKey: 'nvapi-err-1234',
    debounceMs: 0,
    skipQuietHours: true,
  });
  const deadImgSvc = new ImageGenerationService({
    pollIntervalMs: 0,
    fetchFn: async () => ({ ok: false, status: 504, headers: new Headers(), async json() { return {}; }, async arrayBuffer() { return Buffer.alloc(0); } }),
  });

  const sent = [];
  const errors = [];
  let sock;
  const service = new WhatsAppService({
    sessionsBaseDir: baseDir,
    nemotron,
    imageService: deadImgSvc,
    disableReminderScheduler: true,
    emitToTenant: (_tId, ev, p) => { if (ev === 'whatsapp:autoreply_error') errors.push(p); },
    pacer: new MessagePacer({ minDelayMs: 0, maxDelayMs: 0, enforceQuietHours: false, sleepFn: async () => {} }),
    makeWASocket: () => {
      const ev = new EventEmitter();
      sock = {
        ev,
        user: { id: '911111111111:1@s.whatsapp.net' },
        end() {},
        async sendPresenceUpdate() {},
        async sendMessage(chatId, payload) { sent.push({ chatId, payload }); return { key: { id: 'err-notice-1' } }; },
      };
      return sock;
    },
    useMultiFileAuthState: async (dir) => { fs.mkdirSync(dir, { recursive: true }); return { state: { creds: {}, keys: {} }, saveCreds: async () => {} }; },
    makeCacheableSignalKeyStore: (k) => k,
    fetchLatestWaWebVersion: async () => ({ version: [2, 3000, 1], isLatest: true }),
    Browsers: { macOS: (b) => ['Mac OS', b, '14.0'] },
    DisconnectReason: { loggedOut: 401, restartRequired: 515 },
  });

  await service.initializeSession('t_img_err');
  sock.ev.emit('connection.update', { connection: 'open' });
  const failRes = await service.handleIncomingMessage('t_img_err', {
    key: { id: 'fail-img-1', fromMe: false, remoteJid: '919876543210@s.whatsapp.net' },
    message: { conversation: '/imagine failing prompt' },
  });
  assert.equal(failRes.replied, false);
  assert.equal(errors.length, 1);
  assert.equal(sent.length, 1);
  assert.ok(sent[0].payload.text.includes("Couldn't generate image"));

  await service.shutdown();
});
