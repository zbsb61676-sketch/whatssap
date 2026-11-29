import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import pg from 'pg';
import { getSessionsRoot } from './whatsapp.helpers.js';

const { Pool } = pg;
const BATCH_SIZE = 1000;

function sha256(text) {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

function collectFilesRecursive(rootDir, currentDir = rootDir, acc = new Map()) {
  if (!fs.existsSync(currentDir)) return acc;
  const entries = fs.readdirSync(currentDir, { withFileTypes: true });
  for (const entry of entries) {
    const fullPath = path.join(currentDir, entry.name);
    if (entry.isDirectory()) {
      collectFilesRecursive(rootDir, fullPath, acc);
    } else if (entry.isFile()) {
      const relKey = path.relative(rootDir, fullPath).split(path.sep).join('/');
      if (relKey && !relKey.startsWith('..')) {
        acc.set(relKey, fs.readFileSync(fullPath, 'utf8'));
      }
    }
  }
  return acc;
}

/**
 * Optional PostgreSQL synchronization store for `.wa_sessions/`.
 * Enables stateless free cloud hosts (such as Render Free Tier with ephemeral disk)
 * to preserve WhatsApp credentials, Nemotron configs, chat histories, and owner auth
 * across restarts using any free Postgres database (e.g. Neon) via `DATABASE_URL`.
 */
export class SessionSyncStore {
  constructor(options = {}) {
    this.explicitDatabaseUrl = options.databaseUrl;
    this.sessionsBaseDir = options.sessionsBaseDir ?? process.cwd();
    this.sessionsDirName = options.sessionsDirName ?? (process.env.WA_SESSIONS_DIR || '.wa_sessions');
    this.debounceMs = options.debounceMs ?? 500;
    this.batchSize = options.batchSize ?? BATCH_SIZE;
    this.pool = options.pool ?? null;
    this.initialized = false;
    this.syncTimer = null;
    this.activeSyncPromise = null;
    this.remoteHashes = null; // Map<fileKey, sha256>
  }

  getDatabaseUrl() {
    const raw =
      this.explicitDatabaseUrl !== undefined
        ? this.explicitDatabaseUrl
        : process.env.DATABASE_URL ?? '';
    return String(raw).trim();
  }

  isEnabled() {
    return Boolean(this.getDatabaseUrl() || this.pool);
  }

  getPool() {
    if (this.pool) return this.pool;
    const url = this.getDatabaseUrl();
    if (!url) return null;
    const isLocal = url.includes('localhost') || url.includes('127.0.0.1');
    this.pool = new Pool({
      connectionString: url,
      ssl: isLocal ? false : { rejectUnauthorized: false },
      connectionTimeoutMillis: 15000,
      idleTimeoutMillis: 30000,
      max: 3,
    });
    return this.pool;
  }

  async ensureSchema() {
    const pool = this.getPool();
    if (!pool) return false;
    await pool.query(`
      CREATE TABLE IF NOT EXISTS wa_state_files (
        file_key TEXT PRIMARY KEY,
        content TEXT NOT NULL,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);
    this.initialized = true;
    return true;
  }

  /**
   * Restore all persisted `.wa_sessions/` files from Postgres onto local disk on startup.
   */
  async initAndRestore() {
    if (!this.isEnabled()) return { enabled: false, restored: 0 };

    try {
      await this.ensureSchema();
      const pool = this.getPool();
      const { rows } = await pool.query('SELECT file_key, content FROM wa_state_files');
      const root = getSessionsRoot(this.sessionsBaseDir, this.sessionsDirName);
      fs.mkdirSync(root, { recursive: true });

      const hashes = new Map();
      let restored = 0;
      for (const row of rows) {
        const relKey = String(row.file_key || '').replace(/\\/g, '/').replace(/^\/+/, '');
        if (!relKey || relKey.includes('..')) continue;
        const targetPath = path.resolve(root, relKey);
        if (!targetPath.startsWith(root + path.sep)) continue;
        const content = String(row.content ?? '');
        fs.mkdirSync(path.dirname(targetPath), { recursive: true });
        fs.writeFileSync(targetPath, content, 'utf8');
        hashes.set(relKey, sha256(content));
        restored += 1;
      }

      this.remoteHashes = hashes;
      return { enabled: true, restored };
    } catch (error) {
      console.error('[SessionSync] Failed to restore sessions from DATABASE_URL:', error?.message || error);
      return { enabled: true, restored: 0, error: error?.message };
    }
  }

  async loadRemoteHashes(pool) {
    if (this.remoteHashes) return this.remoteHashes;
    const { rows } = await pool.query('SELECT file_key, content FROM wa_state_files');
    const hashes = new Map();
    for (const row of rows) {
      hashes.set(row.file_key, sha256(String(row.content ?? '')));
    }
    this.remoteHashes = hashes;
    return hashes;
  }

  /**
   * Push local `.wa_sessions/` state to Postgres in batched SQL queries.
   */
  async syncAllFromDisk() {
    if (!this.isEnabled()) return { synced: 0, deleted: 0 };

    if (this.activeSyncPromise) {
      await this.activeSyncPromise;
    }

    this.activeSyncPromise = (async () => {
      await this.ensureSchema();
      const pool = this.getPool();
      const root = getSessionsRoot(this.sessionsBaseDir, this.sessionsDirName);
      const localFiles = collectFilesRecursive(root);
      const remoteHashes = await this.loadRemoteHashes(pool);

      const toUpsertKeys = [];
      const toUpsertContents = [];
      const newLocalHashes = new Map();

      for (const [key, content] of localFiles.entries()) {
        const digest = sha256(content);
        newLocalHashes.set(key, digest);
        if (remoteHashes.get(key) !== digest) {
          toUpsertKeys.push(key);
          toUpsertContents.push(content);
        }
      }

      for (let i = 0; i < toUpsertKeys.length; i += this.batchSize) {
        const keysChunk = toUpsertKeys.slice(i, i + this.batchSize);
        const contentsChunk = toUpsertContents.slice(i, i + this.batchSize);
        await pool.query(
          `INSERT INTO wa_state_files (file_key, content, updated_at)
           SELECT u.file_key, u.content, NOW()
           FROM UNNEST($1::text[], $2::text[]) AS u(file_key, content)
           ON CONFLICT (file_key)
           DO UPDATE SET content = EXCLUDED.content, updated_at = NOW()`,
          [keysChunk, contentsChunk]
        );
        for (const k of keysChunk) {
          remoteHashes.set(k, newLocalHashes.get(k));
        }
      }

      const toDelete = [];
      for (const remoteKey of remoteHashes.keys()) {
        if (!localFiles.has(remoteKey)) {
          toDelete.push(remoteKey);
        }
      }

      for (let i = 0; i < toDelete.length; i += this.batchSize) {
        const delChunk = toDelete.slice(i, i + this.batchSize);
        await pool.query('DELETE FROM wa_state_files WHERE file_key = ANY($1::text[])', [delChunk]);
        for (const k of delChunk) {
          remoteHashes.delete(k);
        }
      }

      return { synced: toUpsertKeys.length, deleted: toDelete.length };
    })();

    try {
      return await this.activeSyncPromise;
    } catch (error) {
      console.error('[SessionSync] Failed to sync sessions to DATABASE_URL:', error?.message || error);
      return { synced: 0, deleted: 0, error: error?.message };
    } finally {
      this.activeSyncPromise = null;
    }
  }

  scheduleSync() {
    if (!this.isEnabled()) return;
    if (this.syncTimer) clearTimeout(this.syncTimer);
    this.syncTimer = setTimeout(() => {
      this.syncTimer = null;
      this.syncAllFromDisk().catch(() => {});
    }, this.debounceMs);
    if (typeof this.syncTimer.unref === 'function') {
      this.syncTimer.unref();
    }
  }

  async flushAndClose() {
    if (this.syncTimer) {
      clearTimeout(this.syncTimer);
      this.syncTimer = null;
    }
    if (this.isEnabled()) {
      await this.syncAllFromDisk();
    }
    if (this.pool && typeof this.pool.end === 'function') {
      await this.pool.end().catch(() => {});
      this.pool = null;
    }
  }
}

export const sessionSyncStore = new SessionSyncStore();
