import fs from 'node:fs';
import path from 'node:path';
import { BufferJSON, initAuthCreds, proto } from '@whiskeysockets/baileys';

const KEY_FILE_PREFIXES = [
  'pre-key-',
  'session-',
  'sender-key-',
  'sender-key-memory-',
  'app-state-sync-key-',
  'app-state-sync-version-',
  'lid-mapping-',
  'device-list-',
  'tctoken-',
];

export async function ensurePostgresAuthSchema(pool) {
  if (!pool) return false;
  await pool.query(`
    CREATE TABLE IF NOT EXISTS wa_auth_keys (
      tenant_id TEXT NOT NULL,
      key_id TEXT NOT NULL,
      data TEXT NOT NULL,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY (tenant_id, key_id)
    );
  `);
  return true;
}

/**
 * Migrate any legacy file-based Signal keys from `.wa_sessions/session_<tenantId>` into `wa_auth_keys`
 * when a tenant connects to Postgres auth for the first time.
 */
async function importDiskSessionIfMissing(pool, tenantId, sessionPath) {
  if (!sessionPath || !fs.existsSync(sessionPath)) return false;
  const credsFile = path.join(sessionPath, 'creds.json');
  if (!fs.existsSync(credsFile)) return false;

  const existing = await pool.query(
    "SELECT 1 FROM wa_auth_keys WHERE tenant_id = $1 AND key_id = 'creds' LIMIT 1",
    [tenantId]
  );
  if (existing.rows.length > 0) return false;

  const keys = [];
  const payloads = [];

  for (const file of fs.readdirSync(sessionPath)) {
    if (!file.endsWith('.json')) continue;
    const keyId = file.slice(0, -'.json'.length);
    if (keyId !== 'creds' && !KEY_FILE_PREFIXES.some((p) => keyId.startsWith(p))) continue;
    try {
      const content = fs.readFileSync(path.join(sessionPath, file), 'utf8');
      JSON.parse(content);
      keys.push(keyId);
      payloads.push(content);
    } catch {
      // Skip malformed JSON files
    }
  }

  for (let i = 0; i < keys.length; i += 500) {
    const kChunk = keys.slice(i, i + 500);
    const pChunk = payloads.slice(i, i + 500);
    await pool.query(
      `INSERT INTO wa_auth_keys (tenant_id, key_id, data, updated_at)
       SELECT $1, u.key_id, u.data, NOW()
       FROM UNNEST($2::text[], $3::text[]) AS u(key_id, data)
       ON CONFLICT (tenant_id, key_id) DO NOTHING`,
      [tenantId, kChunk, pChunk]
    );
  }

  return keys.length > 0;
}

/**
 * Postgres-backed Baileys AuthenticationState (`creds` + Signal `keys`) using `BufferJSON`
 * so multi-user WhatsApp sessions persist cleanly without writing thousands of `.json` files.
 */
export async function usePostgresAuthState(pool, tenantId, options = {}) {
  await ensurePostgresAuthSchema(pool);
  if (options.sessionPath) {
    await importDiskSessionIfMissing(pool, tenantId, options.sessionPath).catch(() => {});
  }

  const readData = async (keyId) => {
    const { rows } = await pool.query(
      'SELECT data FROM wa_auth_keys WHERE tenant_id = $1 AND key_id = $2 LIMIT 1',
      [tenantId, keyId]
    );
    if (rows.length === 0) return null;
    return JSON.parse(rows[0].data, BufferJSON.reviver);
  };

  const writeData = async (keyId, value) => {
    const serialized = JSON.stringify(value, BufferJSON.replacer);
    await pool.query(
      `INSERT INTO wa_auth_keys (tenant_id, key_id, data, updated_at)
       VALUES ($1, $2, $3, NOW())
       ON CONFLICT (tenant_id, key_id)
       DO UPDATE SET data = EXCLUDED.data, updated_at = NOW()`,
      [tenantId, keyId, serialized]
    );
  };

  let creds = await readData('creds');
  if (!creds) {
    creds = initAuthCreds();
  }

  const keys = {
    get: async (type, ids) => {
      const result = {};
      if (!Array.isArray(ids) || ids.length === 0) return result;
      const keyIds = ids.map((id) => `${type}-${id}`);
      const { rows } = await pool.query(
        'SELECT key_id, data FROM wa_auth_keys WHERE tenant_id = $1 AND key_id = ANY($2::text[])',
        [tenantId, keyIds]
      );
      const byKey = new Map(rows.map((r) => [r.key_id, r.data]));
      for (const id of ids) {
        const raw = byKey.get(`${type}-${id}`);
        if (!raw) continue;
        let parsed = JSON.parse(raw, BufferJSON.reviver);
        if (type === 'app-state-sync-key' && parsed) {
          parsed = proto.Message.AppStateSyncKeyData.fromObject(parsed);
        }
        result[id] = parsed;
      }
      return result;
    },
    set: async (data) => {
      const upsertKeys = [];
      const upsertValues = [];
      const deleteKeys = [];

      for (const category of Object.keys(data || {})) {
        const entries = data[category] || {};
        for (const id of Object.keys(entries)) {
          const val = entries[id];
          const keyId = `${category}-${id}`;
          if (val) {
            upsertKeys.push(keyId);
            upsertValues.push(JSON.stringify(val, BufferJSON.replacer));
          } else {
            deleteKeys.push(keyId);
          }
        }
      }

      if (upsertKeys.length > 0) {
        await pool.query(
          `INSERT INTO wa_auth_keys (tenant_id, key_id, data, updated_at)
           SELECT $1, u.key_id, u.data, NOW()
           FROM UNNEST($2::text[], $3::text[]) AS u(key_id, data)
           ON CONFLICT (tenant_id, key_id)
           DO UPDATE SET data = EXCLUDED.data, updated_at = NOW()`,
          [tenantId, upsertKeys, upsertValues]
        );
      }

      if (deleteKeys.length > 0) {
        await pool.query(
          'DELETE FROM wa_auth_keys WHERE tenant_id = $1 AND key_id = ANY($2::text[])',
          [tenantId, deleteKeys]
        );
      }
    },
  };

  return {
    state: { creds, keys },
    saveCreds: () => writeData('creds', creds),
  };
}

export async function listPostgresLinkedTenants(pool) {
  if (!pool) return [];
  await ensurePostgresAuthSchema(pool);
  const { rows } = await pool.query(
    "SELECT tenant_id, data FROM wa_auth_keys WHERE key_id = 'creds'"
  );
  const linked = [];
  for (const row of rows) {
    try {
      const parsed = JSON.parse(row.data, BufferJSON.reviver);
      if (parsed?.registered === true || (parsed?.me?.id && parsed?.account)) {
        linked.push(row.tenant_id);
      }
    } catch {
      // Ignore corrupt row
    }
  }
  return linked;
}

export async function deletePostgresAuthState(pool, tenantId) {
  if (!pool) return;
  await ensurePostgresAuthSchema(pool);
  await pool.query('DELETE FROM wa_auth_keys WHERE tenant_id = $1', [tenantId]);
}
