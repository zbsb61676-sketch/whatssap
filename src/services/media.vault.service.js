import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { getSessionsRoot, sanitizeTenantId, ValidationError } from './whatsapp.helpers.js';

const MAX_ITEMS_PER_TENANT = 50;
const MAX_FILE_BYTES = 4 * 1024 * 1024; // 4 MB

const ALLOWED_MIME_PREFIXES = ['image/', 'audio/', 'text/'];
const ALLOWED_EXACT_MIMES = new Set([
  'application/pdf',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'application/msword',
  'application/octet-stream',
]);

function isAllowedMime(mime) {
  const m = String(mime || '').toLowerCase().split(';')[0].trim();
  if (!m || m === 'text/html' || m === 'image/svg+xml' || m === 'application/xhtml+xml') return false;
  if (ALLOWED_EXACT_MIMES.has(m)) return true;
  return ALLOWED_MIME_PREFIXES.some((p) => m.startsWith(p));
}

function sanitizeFileName(rawName) {
  const base = path.basename(String(rawName || 'attachment').trim());
  const cleaned = base.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 80);
  return cleaned || 'attachment.bin';
}

function parseKeywords(raw) {
  if (Array.isArray(raw)) {
    return raw.map((k) => String(k || '').trim().toLowerCase()).filter(Boolean).slice(0, 20);
  }
  return String(raw || '')
    .split(',')
    .map((k) => k.trim().toLowerCase())
    .filter(Boolean)
    .slice(0, 20);
}

/**
 * Per-tenant Media & Document Vault for reusable PDFs, images, price lists, and audio
 * used by AI auto-replies and Flow Builder nodes.
 */
export class MediaVaultService {
  constructor({ sessionsRoot = getSessionsRoot() } = {}) {
    this.rootDir = path.join(sessionsRoot, 'media_vault');
  }

  getTenantDir(tenantId) {
    const clean = sanitizeTenantId(tenantId);
    const dir = path.join(this.rootDir, clean);
    if (!dir.startsWith(this.rootDir)) {
      throw new ValidationError('Invalid tenant media vault path');
    }
    return dir;
  }

  getIndexPath(tenantId) {
    return path.join(this.getTenantDir(tenantId), 'index.json');
  }

  getFilesDir(tenantId) {
    return path.join(this.getTenantDir(tenantId), 'files');
  }

  readIndex(tenantId) {
    const idxPath = this.getIndexPath(tenantId);
    if (!fs.existsSync(idxPath)) return [];
    try {
      const parsed = JSON.parse(fs.readFileSync(idxPath, 'utf8'));
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }

  writeIndex(tenantId, items) {
    const dir = this.getTenantDir(tenantId);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(this.getIndexPath(tenantId), JSON.stringify(items, null, 2), 'utf8');
  }

  listItems(tenantId) {
    return this.readIndex(tenantId);
  }

  getItem(tenantId, itemId) {
    const id = String(itemId || '').trim();
    if (!id) return null;
    return this.readIndex(tenantId).find((it) => it.id === id) || null;
  }

  getItemBuffer(tenantId, itemId) {
    const item = this.getItem(tenantId, itemId);
    if (!item) return null;
    const filesDir = this.getFilesDir(tenantId);
    const fullPath = path.resolve(filesDir, item.storedName || '');
    if (!fullPath.startsWith(path.resolve(filesDir)) || !fs.existsSync(fullPath)) {
      return null;
    }
    return { item, buffer: fs.readFileSync(fullPath) };
  }

  addItem(tenantId, { title, keywords = '', category = 'document', fileName, mimeType, dataBase64, caption = '' } = {}) {
    const cleanTenantId = sanitizeTenantId(tenantId);
    const cleanTitle = String(title || '').trim();
    if (!cleanTitle) {
      throw new ValidationError('Media title is required');
    }

    const rawB64 = String(dataBase64 || '').trim();
    if (!rawB64) {
      throw new ValidationError('File content (dataBase64) is required');
    }

    const strippedB64 = rawB64.replace(/^data:[^;]+;base64,/, '');
    const buffer = Buffer.from(strippedB64, 'base64');
    if (!buffer.length) {
      throw new ValidationError('Uploaded file is empty');
    }
    if (buffer.length > MAX_FILE_BYTES) {
      throw new ValidationError('File exceeds maximum 4 MB limit');
    }

    const cleanMime = String(mimeType || 'application/octet-stream').split(';')[0].trim().toLowerCase();
    if (!isAllowedMime(cleanMime)) {
      throw new ValidationError(`Unsupported file type: ${cleanMime}`);
    }

    const existing = this.readIndex(cleanTenantId);
    if (existing.length >= MAX_ITEMS_PER_TENANT) {
      throw new ValidationError(`Media Vault limit (${MAX_ITEMS_PER_TENANT} items) reached`);
    }

    const id = `mv_${crypto.randomBytes(6).toString('hex')}`;
    const safeName = sanitizeFileName(fileName || `${cleanTitle}.bin`);
    const storedName = `${id}_${safeName}`;
    const filesDir = this.getFilesDir(cleanTenantId);
    fs.mkdirSync(filesDir, { recursive: true });
    fs.writeFileSync(path.join(filesDir, storedName), buffer);

    const entry = {
      id,
      title: cleanTitle.slice(0, 120),
      keywords: parseKeywords(keywords),
      category: ['image', 'pdf', 'audio', 'document'].includes(category) ? category : 'document',
      fileName: safeName,
      storedName,
      mimeType: cleanMime,
      sizeBytes: buffer.length,
      caption: String(caption || '').trim().slice(0, 500),
      createdAt: new Date().toISOString(),
    };

    existing.unshift(entry);
    this.writeIndex(cleanTenantId, existing);
    return entry;
  }

  deleteItem(tenantId, itemId) {
    const cleanTenantId = sanitizeTenantId(tenantId);
    const id = String(itemId || '').trim();
    const existing = this.readIndex(cleanTenantId);
    const target = existing.find((it) => it.id === id);
    if (!target) {
      throw new ValidationError('Media Vault item not found', 404);
    }

    const filesDir = this.getFilesDir(cleanTenantId);
    const fullPath = path.resolve(filesDir, target.storedName || '');
    if (fullPath.startsWith(path.resolve(filesDir)) && fs.existsSync(fullPath)) {
      fs.unlinkSync(fullPath);
    }

    const next = existing.filter((it) => it.id !== id);
    this.writeIndex(cleanTenantId, next);
    return { deleted: true, id };
  }

  findMatchingItem(tenantId, queryText) {
    const q = String(queryText || '').trim().toLowerCase();
    if (!q) return null;
    const items = this.readIndex(tenantId);
    if (!items.length) return null;

    // 1. Exact ID or exact title match
    const exact = items.find(
      (it) => it.id.toLowerCase() === q || it.title.toLowerCase() === q
    );
    if (exact) return exact;

    // 2. Keyword match (prefer longest matching keyword)
    let best = null;
    let bestLen = 0;
    for (const item of items) {
      for (const kw of item.keywords || []) {
        if (kw.length >= 2 && q.includes(kw) && kw.length > bestLen) {
          best = item;
          bestLen = kw.length;
        }
      }
    }
    return best;
  }

  buildAiPromptContext(tenantId) {
    const items = this.readIndex(tenantId);
    if (!items.length) return '';
    const lines = items.slice(0, 20).map((it) => {
      const kws = (it.keywords || []).join(', ');
      return `- [${it.id}] "${it.title}" (${it.mimeType}${kws ? `, keywords: ${kws}` : ''})`;
    });
    return [
      'MEDIA VAULT FILES (attach when the user asks for brochures, catalogs, price lists, images, or documents):',
      ...lines,
      'To attach a file with your reply, include [[SEND_MEDIA:<id>]] once in your response.',
    ].join('\n');
  }

  deleteTenant(tenantId) {
    const dir = this.getTenantDir(tenantId);
    if (fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
}
