import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { HttpsProxyAgent } from 'https-proxy-agent';
import { SocksProxyAgent } from 'socks-proxy-agent';
import { MessagePacer } from '../src/services/message.pacer.js';
import { WhatsAppService } from '../src/services/whatsapp.service.js';

test('WhatsAppService creates HTTP and SOCKS proxy agents when WA_PROXY_URL is configured', async (t) => {
  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-proxy-test-'));
  t.after(() => fs.rmSync(baseDir, { recursive: true, force: true }));

  let capturedOpts = null;
  const httpSvc = new WhatsAppService({
    sessionsBaseDir: baseDir,
    proxyUrl: 'http://user:pass@proxy.example.com:8080',
    emitToTenant: () => {},
    disableReminderScheduler: true,
    pacer: new MessagePacer({ minDelayMs: 0, maxDelayMs: 0, enforceQuietHours: false, sleepFn: async () => {} }),
    makeWASocket: (opts) => {
      capturedOpts = opts;
      const sock = new EventEmitter();
      sock.ev = new EventEmitter();
      sock.end = () => {};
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

  await httpSvc.initializeSession('t_proxy', true);
  assert.ok(capturedOpts?.agent instanceof HttpsProxyAgent);
  assert.ok(capturedOpts?.fetchAgent instanceof HttpsProxyAgent);
  await httpSvc.shutdown();

  const socksSvc = new WhatsAppService({
    sessionsBaseDir: baseDir,
    proxyUrl: 'socks5://127.0.0.1:1080',
    disableReminderScheduler: true,
  });
  assert.ok(socksSvc.createProxyAgent() instanceof SocksProxyAgent);
});
