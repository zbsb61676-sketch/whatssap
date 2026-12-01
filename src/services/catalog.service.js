import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { sessionSyncStore } from './session.sync.js';
import { getSessionsRoot, sanitizeTenantId, ValidationError } from './whatsapp.helpers.js';

export class CatalogService {
  constructor(options = {}) {
    this.sessionsBaseDir = options.sessionsBaseDir ?? process.cwd();
    this.sessionsDirName = options.sessionsDirName ?? (process.env.WA_SESSIONS_DIR || '.wa_sessions');
    this.onStateMutated =
      options.onStateMutated ??
      (options.sessionsBaseDir || options.sessionsDirName ? null : () => sessionSyncStore.scheduleSync());
    this.byTenant = new Map();
  }

  getFilePath(tenantId) {
    const cleanTenantId = sanitizeTenantId(tenantId);
    const root = getSessionsRoot(this.sessionsBaseDir, this.sessionsDirName);
    const dir = path.resolve(root, 'ai_catalog');
    const filePath = path.resolve(dir, `catalog_${cleanTenantId}.json`);
    if (!filePath.startsWith(dir + path.sep)) {
      throw new ValidationError('Unsafe catalog storage path detected');
    }
    return { dir, filePath, cleanTenantId };
  }

  ensureLoaded(tenantId) {
    const { filePath, cleanTenantId } = this.getFilePath(tenantId);
    if (this.byTenant.has(cleanTenantId)) {
      return { cleanTenantId, items: this.byTenant.get(cleanTenantId) };
    }

    let items = [];
    if (fs.existsSync(filePath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
        if (Array.isArray(parsed)) items = parsed;
      } catch {
        items = [];
      }
    }
    this.byTenant.set(cleanTenantId, items);
    return { cleanTenantId, items };
  }

  persist(tenantId) {
    const { dir, filePath, cleanTenantId } = this.getFilePath(tenantId);
    const items = (this.byTenant.get(cleanTenantId) ?? []).slice(-100);
    this.byTenant.set(cleanTenantId, items);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(filePath, JSON.stringify(items, null, 2), 'utf8');
    this.onStateMutated?.();
  }

  listProducts(tenantId) {
    return [...this.ensureLoaded(tenantId).items];
  }

  createProduct(tenantId, { name = '', price = '', description = '', imageUrl = '', buyUrl = '' } = {}) {
    const cleanName = String(name ?? '').trim().slice(0, 80);
    const cleanPrice = String(price ?? '').trim().slice(0, 32);
    if (!cleanName) throw new ValidationError('Product name is required.');
    if (!cleanPrice) throw new ValidationError('Product price is required.');

    const { cleanTenantId, items } = this.ensureLoaded(tenantId);
    const entry = {
      id: crypto.randomUUID().slice(0, 8),
      name: cleanName,
      price: cleanPrice,
      description: String(description ?? '').trim().slice(0, 300),
      imageUrl: String(imageUrl ?? '').trim(),
      buyUrl: String(buyUrl ?? '').trim(),
      createdAt: new Date().toISOString(),
    };
    items.push(entry);
    this.persist(cleanTenantId);
    return entry;
  }

  deleteProduct(tenantId, productId) {
    const { cleanTenantId, items } = this.ensureLoaded(tenantId);
    const next = items.filter((p) => p.id !== productId);
    if (next.length === items.length) return { id: productId, deleted: false };
    this.byTenant.set(cleanTenantId, next);
    this.persist(cleanTenantId);
    return { id: productId, deleted: true };
  }

  buildCatalogContext(tenantId) {
    const items = this.ensureLoaded(tenantId).items;
    if (items.length === 0) return '';
    const lines = items.slice(0, 20).map((p) => {
      const parts = [`${p.name} (${p.price})`];
      if (p.description) parts.push(p.description);
      if (p.buyUrl) parts.push(`Link: ${p.buyUrl}`);
      return `- ${parts.join(' — ')}`;
    });
    return `[PRODUCT_CATALOG:\n${lines.join('\n')}\nRecommend matching products with prices and links when asked.]`;
  }

  deleteTenant(tenantId) {
    const { filePath, cleanTenantId } = this.getFilePath(tenantId);
    this.byTenant.delete(cleanTenantId);
    if (fs.existsSync(filePath)) {
      fs.rmSync(filePath, { force: true });
      this.onStateMutated?.();
    }
    return { deleted: true, tenantId: cleanTenantId };
  }
}

export const catalogService = new CatalogService();
