import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SessionSyncStore } from '../src/services/session.sync.js';

function makeFakePool() {
  const table = new Map();
  let queryCount = 0;
  return {
    table,
    ended: false,
    getQueryCount: () => queryCount,
    async query(sql, params = []) {
      queryCount += 1;
      const normalized = sql.trim().toUpperCase();
      if (normalized.startsWith('CREATE TABLE')) {
        return { rows: [] };
      }
      if (normalized.startsWith('SELECT FILE_KEY, CONTENT')) {
        const rows = Array.from(table.entries()).map(([file_key, content]) => ({
          file_key,
          content,
        }));
        return { rows };
      }
      if (normalized.startsWith('INSERT INTO WA_STATE_FILES')) {
        const [keys, contents] = params;
        for (let i = 0; i < keys.length; i += 1) {
          table.set(keys[i], contents[i]);
        }
        return { rows: [] };
      }
      if (normalized.startsWith('DELETE FROM WA_STATE_FILES')) {
        for (const key of params[0]) {
          table.delete(key);
        }
        return { rows: [] };
      }
      throw new Error('Unexpected SQL in test: ' + sql);
    },
    async end() {
      this.ended = true;
    },
  };
}

test('SessionSyncStore batch-syncs .wa_sessions files to Postgres and restores onto fresh disk', async (t) => {
  const dir1 = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-sync-src-'));
  const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-sync-dst-'));
  t.after(() => {
    fs.rmSync(dir1, { recursive: true, force: true });
    fs.rmSync(dir2, { recursive: true, force: true });
  });

  const pool = makeFakePool();

  // Populate initial .wa_sessions files in dir1
  const sessionsRoot1 = path.join(dir1, '.wa_sessions');
  fs.mkdirSync(path.join(sessionsRoot1, 'session_tenant-101'), { recursive: true });
  fs.mkdirSync(path.join(sessionsRoot1, 'ai_configs'), { recursive: true });
  fs.writeFileSync(path.join(sessionsRoot1, 'owner_auth.json'), '{"passwordHash":"abc"}');
  fs.writeFileSync(path.join(sessionsRoot1, 'session_tenant-101', 'creds.json'), '{"registered":true}');
  fs.writeFileSync(path.join(sessionsRoot1, 'ai_configs', 'ai_tenant-101.json'), '{"enabled":true}');

  const store1 = new SessionSyncStore({ sessionsBaseDir: dir1, pool });
  const syncRes1 = await store1.syncAllFromDisk();
  assert.equal(syncRes1.synced, 3);
  assert.equal(syncRes1.deleted, 0);
  assert.equal(pool.table.size, 3);
  // Batched into a single INSERT query (CREATE + SELECT + INSERT = 3 queries total)
  assert.equal(pool.getQueryCount(), 3);

  // Repeating sync when nothing changed issues 0 INSERTs
  const noopRes = await store1.syncAllFromDisk();
  assert.equal(noopRes.synced, 0);
  assert.equal(noopRes.deleted, 0);

  // Restore onto clean ephemeral dir2 (simulating Render restart/redeploy)
  const store2 = new SessionSyncStore({ sessionsBaseDir: dir2, pool });
  const restoreRes = await store2.initAndRestore();
  assert.equal(restoreRes.enabled, true);
  assert.equal(restoreRes.restored, 3);

  assert.equal(
    fs.readFileSync(path.join(dir2, '.wa_sessions', 'session_tenant-101', 'creds.json'), 'utf8'),
    '{"registered":true}'
  );
  assert.equal(
    fs.readFileSync(path.join(dir2, '.wa_sessions', 'ai_configs', 'ai_tenant-101.json'), 'utf8'),
    '{"enabled":true}'
  );

  // Deleting a file locally propagates deletion to DB on next sync
  fs.rmSync(path.join(sessionsRoot1, 'session_tenant-101'), { recursive: true, force: true });
  const syncRes2 = await store1.syncAllFromDisk();
  assert.equal(syncRes2.deleted, 1);
  assert.equal(pool.table.has('session_tenant-101/creds.json'), false);

  await store1.flushAndClose();
  assert.equal(pool.ended, true);
});
