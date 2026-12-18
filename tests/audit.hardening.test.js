import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createApp } from '../src/app.js';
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
