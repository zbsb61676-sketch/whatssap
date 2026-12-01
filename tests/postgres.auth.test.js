import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  deletePostgresAuthState,
  listPostgresLinkedTenants,
  usePostgresAuthState,
} from '../src/services/postgres.auth.js';

function makeFakePgAuthPool() {
  const rowsMap = new Map(); // `${tenantId}::${keyId}` -> data
  return {
    rowsMap,
    async query(sql, params = []) {
      const norm = sql.trim().toUpperCase();
      if (norm.startsWith('CREATE TABLE')) {
        return { rows: [] };
      }
      if (norm.startsWith('SELECT 1 FROM WA_AUTH_KEYS')) {
        const [tenantId] = params;
        const has = rowsMap.has(`${tenantId}::creds`);
        return { rows: has ? [{ '?column?': 1 }] : [] };
      }
      if (norm.startsWith('SELECT DATA FROM WA_AUTH_KEYS')) {
        const [tenantId, keyId] = params;
        const data = rowsMap.get(`${tenantId}::${keyId}`);
        return { rows: data !== undefined ? [{ data }] : [] };
      }
      if (norm.startsWith('SELECT KEY_ID, DATA FROM WA_AUTH_KEYS')) {
        const [tenantId, keyIds] = params;
        const rows = [];
        for (const kid of keyIds) {
          const data = rowsMap.get(`${tenantId}::${kid}`);
          if (data !== undefined) rows.push({ key_id: kid, data });
        }
        return { rows };
      }
      if (norm.startsWith("SELECT TENANT_ID, DATA FROM WA_AUTH_KEYS WHERE KEY_ID = 'CREDS'")) {
        const rows = [];
        for (const [k, data] of rowsMap.entries()) {
          if (k.endsWith('::creds')) {
            rows.push({ tenant_id: k.slice(0, -'::creds'.length), data });
          }
        }
        return { rows };
      }
      if (norm.startsWith('INSERT INTO WA_AUTH_KEYS') && params.length === 3 && !Array.isArray(params[1])) {
        const [tenantId, keyId, data] = params;
        rowsMap.set(`${tenantId}::${keyId}`, data);
        return { rows: [] };
      }
      if (norm.startsWith('INSERT INTO WA_AUTH_KEYS')) {
        const [tenantId, keyIds, values] = params;
        for (let i = 0; i < keyIds.length; i += 1) {
          const composite = `${tenantId}::${keyIds[i]}`;
          if (!norm.includes('DO NOTHING') || !rowsMap.has(composite)) {
            rowsMap.set(composite, values[i]);
          }
        }
        return { rows: [] };
      }
      if (norm.startsWith('DELETE FROM WA_AUTH_KEYS WHERE TENANT_ID = $1 AND KEY_ID = ANY')) {
        const [tenantId, keyIds] = params;
        for (const kid of keyIds) {
          rowsMap.delete(`${tenantId}::${kid}`);
        }
        return { rows: [] };
      }
      if (norm.startsWith('DELETE FROM WA_AUTH_KEYS WHERE TENANT_ID = $1')) {
        const [tenantId] = params;
        for (const k of Array.from(rowsMap.keys())) {
          if (k.startsWith(`${tenantId}::`)) rowsMap.delete(k);
        }
        return { rows: [] };
      }
      throw new Error(`Unexpected SQL: ${sql}`);
    },
  };
}

test('Postgres Baileys Auth persists creds/Signal keys, migrates legacy disk creds, and cleans up', async (t) => {
  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-pg-auth-'));
  t.after(() => fs.rmSync(baseDir, { recursive: true, force: true }));

  const pool = makeFakePgAuthPool();

  // 1. Fresh tenant initializes creds, saves Signal pre-key & session Buffers losslessly
  const auth1 = await usePostgresAuthState(pool, 't_pg_1');
  auth1.state.creds.registered = true;
  auth1.state.creds.me = { id: '919999900000:1@s.whatsapp.net' };
  await auth1.saveCreds();

  const keyBytes = Buffer.from([1, 2, 3, 4, 5]);
  await auth1.state.keys.set({
    'pre-key': { '42': { public: keyBytes } },
  });

  // 2. Reload on fresh instance preserves Buffer + lists tenant as linked
  const auth2 = await usePostgresAuthState(pool, 't_pg_1');
  assert.equal(auth2.state.creds.registered, true);
  assert.equal(auth2.state.creds.me.id, '919999900000:1@s.whatsapp.net');
  const loadedKeys = await auth2.state.keys.get('pre-key', ['42']);
  assert.ok(Buffer.isBuffer(loadedKeys['42'].public));
  assert.deepEqual(loadedKeys['42'].public, keyBytes);

  const linked = await listPostgresLinkedTenants(pool);
  assert.deepEqual(linked, ['t_pg_1']);

  // 3. Legacy disk folder auto-migrates into Postgres on first connect
  const legacyDir = path.join(baseDir, 'session_legacy');
  fs.mkdirSync(legacyDir, { recursive: true });
  fs.writeFileSync(
    path.join(legacyDir, 'creds.json'),
    JSON.stringify({ registered: true, me: { id: '911234500000@s.whatsapp.net' } })
  );
  const migrated = await usePostgresAuthState(pool, 'legacy', { sessionPath: legacyDir });
  assert.equal(migrated.state.creds.registered, true);
  assert.ok((await listPostgresLinkedTenants(pool)).includes('legacy'));

  // 4. Deleting tenant auth wipes all Postgres keys for that tenant
  await deletePostgresAuthState(pool, 't_pg_1');
  assert.deepEqual(await listPostgresLinkedTenants(pool), ['legacy']);
});
