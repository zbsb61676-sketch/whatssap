import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { NemotronService } from '../src/services/nemotron.service.js';

test('NemotronService automatically falls back to fast model when primary model times out', async (t) => {
  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-timeout-test-'));
  t.after(() => fs.rmSync(baseDir, { recursive: true, force: true }));

  const calledModels = [];
  const nemotron = new NemotronService({
    sessionsBaseDir: baseDir,
    timeoutMs: 5000,
    fetchFn: async (_url, init) => {
      const body = JSON.parse(init.body);
      calledModels.push(body.model);
      if (calledModels.length === 1) {
        const err = new Error('The operation was aborted due to timeout');
        err.name = 'TimeoutError';
        throw err;
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          model: body.model,
          choices: [{ message: { content: 'Fast fallback reply succeeded!' } }],
        }),
      };
    },
  });

  nemotron.updateConfig('t1', { apiKey: 'nvapi-test-123', enabled: true });
  const res = await nemotron.generateReply('t1', '919876543210@s.whatsapp.net', 'Hello!', {
    dryRun: true,
  });

  assert.equal(calledModels.length, 2);
  assert.equal(calledModels[0], 'nvidia/nemotron-3-ultra-550b-a55b');
  assert.equal(calledModels[1], 'nvidia/llama-3.3-nemotron-super-49b-v1.5');
  assert.equal(res.replyText, 'Fast fallback reply succeeded!');
  assert.equal(res.model, 'nvidia/llama-3.3-nemotron-super-49b-v1.5');
});
