import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { sessionSyncStore } from './session.sync.js';
import { getSessionsRoot, sanitizeTenantId, ValidationError } from './whatsapp.helpers.js';

export class TemplateService {
  constructor(options = {}) {
    this.sessionsBaseDir = options.sessionsBaseDir ?? process.cwd();
    this.sessionsDirName = options.sessionsDirName ?? (process.env.WA_SESSIONS_DIR || '.wa_sessions');
    this.onStateMutated =
      options.onStateMutated ??
      (options.sessionsBaseDir || options.sessionsDirName ? null : () => sessionSyncStore.scheduleSync());
    this.templatesByTenant = new Map();
  }

  getFilePath(tenantId) {
    const cleanTenantId = sanitizeTenantId(tenantId);
    const root = getSessionsRoot(this.sessionsBaseDir, this.sessionsDirName);
    const dir = path.resolve(root, 'ai_templates');
    const filePath = path.resolve(dir, `templates_${cleanTenantId}.json`);
    if (!filePath.startsWith(dir + path.sep)) {
      throw new ValidationError('Unsafe template storage path detected');
    }
    return { dir, filePath, cleanTenantId };
  }

  ensureLoaded(tenantId) {
    const { filePath, cleanTenantId } = this.getFilePath(tenantId);
    if (this.templatesByTenant.has(cleanTenantId)) {
      return { cleanTenantId, items: this.templatesByTenant.get(cleanTenantId) };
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
    this.templatesByTenant.set(cleanTenantId, items);
    return { cleanTenantId, items };
  }

  persist(tenantId) {
    const { dir, filePath, cleanTenantId } = this.getFilePath(tenantId);
    const items = (this.templatesByTenant.get(cleanTenantId) ?? []).slice(-100);
    this.templatesByTenant.set(cleanTenantId, items);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(filePath, JSON.stringify(items, null, 2), 'utf8');
    this.onStateMutated?.();
  }

  listTemplates(tenantId) {
    const { items } = this.ensureLoaded(tenantId);
    return [...items].sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
  }

  createTemplate(tenantId, { name = '', category = 'general', body = '', attachments = [] } = {}) {
    const cleanName = String(name ?? '').trim().slice(0, 60);
    const cleanBody = String(body ?? '').trim();
    const cleanCategory = String(category ?? 'general').trim().toLowerCase() || 'general';
    const cleanAttachments = (Array.isArray(attachments) ? attachments : [])
      .filter((a) => a && typeof a.url === 'string' && a.url.trim())
      .map((a) => ({ url: a.url.trim(), name: String(a.name || 'attachment').trim() }))
      .slice(0, 5);

    if (!cleanName) {
      throw new ValidationError('Template name is required.');
    }
    if (!cleanBody) {
      throw new ValidationError('Template message body cannot be empty.');
    }

    const { cleanTenantId, items } = this.ensureLoaded(tenantId);
    const entry = {
      id: crypto.randomUUID().slice(0, 8),
      name: cleanName,
      category: cleanCategory,
      body: cleanBody,
      attachments: cleanAttachments,
      createdAt: new Date().toISOString(),
    };
    items.push(entry);
    this.persist(cleanTenantId);
    return entry;
  }

  updateTemplate(tenantId, templateId, { name, category, body, attachments } = {}) {
    const { cleanTenantId, items } = this.ensureLoaded(tenantId);
    const target = items.find((t) => t.id === templateId);
    if (!target) {
      throw new ValidationError('Template not found.', 404);
    }
    if (typeof name === 'string' && name.trim()) target.name = name.trim().slice(0, 60);
    if (typeof category === 'string' && category.trim()) target.category = category.trim().toLowerCase();
    if (typeof body === 'string' && body.trim()) target.body = body.trim();
    if (Array.isArray(attachments)) {
      target.attachments = attachments
        .filter((a) => a && typeof a.url === 'string' && a.url.trim())
        .map((a) => ({ url: a.url.trim(), name: String(a.name || 'attachment').trim() }))
        .slice(0, 5);
    }
    target.updatedAt = new Date().toISOString();
    this.persist(cleanTenantId);
    return target;
  }

  deleteTemplate(tenantId, templateId) {
    const { cleanTenantId, items } = this.ensureLoaded(tenantId);
    const next = items.filter((t) => t.id !== templateId);
    if (next.length === items.length) {
      return { id: templateId, deleted: false };
    }
    this.templatesByTenant.set(cleanTenantId, next);
    this.persist(cleanTenantId);
    return { id: templateId, deleted: true };
  }

  deleteTenant(tenantId) {
    const { filePath, cleanTenantId } = this.getFilePath(tenantId);
    this.templatesByTenant.delete(cleanTenantId);
    if (fs.existsSync(filePath)) {
      fs.rmSync(filePath, { force: true });
      this.onStateMutated?.();
    }
    return { deleted: true, tenantId: cleanTenantId };
  }
}

export const templateService = new TemplateService();
