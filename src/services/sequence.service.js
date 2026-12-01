import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { sessionSyncStore } from './session.sync.js';
import { getSessionsRoot, sanitizeTenantId, ValidationError } from './whatsapp.helpers.js';

const VALID_TRIGGER_STAGES = new Set(['manual', 'new', 'interested', 'follow_up']);

export class SequenceService {
  constructor(options = {}) {
    this.sessionsBaseDir = options.sessionsBaseDir ?? process.cwd();
    this.sessionsDirName = options.sessionsDirName ?? (process.env.WA_SESSIONS_DIR || '.wa_sessions');
    this.tickIntervalMs = options.tickIntervalMs ?? 20000;
    this.onStateMutated =
      options.onStateMutated ??
      (options.sessionsBaseDir || options.sessionsDirName ? null : () => sessionSyncStore.scheduleSync());
    this.onStepDueHandler = null;
    this.byTenant = new Map(); // tenantId -> { sequences: [], enrollments: [] }
    this.tickTimer = null;
    this.processingIds = new Set();
  }

  getFilePath(tenantId) {
    const cleanTenantId = sanitizeTenantId(tenantId);
    const root = getSessionsRoot(this.sessionsBaseDir, this.sessionsDirName);
    const dir = path.resolve(root, 'ai_sequences');
    const filePath = path.resolve(dir, `sequences_${cleanTenantId}.json`);
    if (!filePath.startsWith(dir + path.sep)) {
      throw new ValidationError('Unsafe sequence storage path detected');
    }
    return { dir, filePath, cleanTenantId };
  }

  ensureLoaded(tenantId) {
    const { filePath, cleanTenantId } = this.getFilePath(tenantId);
    if (this.byTenant.has(cleanTenantId)) {
      return { cleanTenantId, data: this.byTenant.get(cleanTenantId) };
    }

    const data = { sequences: [], enrollments: [] };
    if (fs.existsSync(filePath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
        if (Array.isArray(parsed?.sequences)) data.sequences = parsed.sequences;
        if (Array.isArray(parsed?.enrollments)) data.enrollments = parsed.enrollments;
      } catch {
        // Ignore corrupt sequence file
      }
    }
    this.byTenant.set(cleanTenantId, data);
    return { cleanTenantId, data };
  }

  persist(tenantId) {
    const { dir, filePath, cleanTenantId } = this.getFilePath(tenantId);
    const current = this.byTenant.get(cleanTenantId) ?? { sequences: [], enrollments: [] };
    const trimmed = {
      sequences: current.sequences.slice(-30),
      enrollments: current.enrollments.slice(-300),
    };
    this.byTenant.set(cleanTenantId, trimmed);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(filePath, JSON.stringify(trimmed, null, 2), 'utf8');
    this.onStateMutated?.();
  }

  loadAllFromDisk() {
    const root = getSessionsRoot(this.sessionsBaseDir, this.sessionsDirName);
    const dir = path.resolve(root, 'ai_sequences');
    if (!fs.existsSync(dir)) return;
    for (const file of fs.readdirSync(dir)) {
      if (!file.startsWith('sequences_') || !file.endsWith('.json')) continue;
      const tenantId = file.slice('sequences_'.length, -'.json'.length);
      try {
        this.ensureLoaded(tenantId);
      } catch {
        // Ignore invalid filename
      }
    }
  }

  startScheduler(onStepDueHandler) {
    this.onStepDueHandler = onStepDueHandler;
    this.loadAllFromDisk();
    if (this.tickTimer) clearInterval(this.tickTimer);
    this.tickTimer = setInterval(() => {
      this.processDueEnrollments().catch(() => {});
    }, this.tickIntervalMs);
    if (typeof this.tickTimer.unref === 'function') {
      this.tickTimer.unref();
    }
  }

  stopScheduler() {
    if (this.tickTimer) {
      clearInterval(this.tickTimer);
      this.tickTimer = null;
    }
  }

  listSequences(tenantId) {
    const { data } = this.ensureLoaded(tenantId);
    return data.sequences.map((seq) => {
      const activeCount = data.enrollments.filter((e) => e.sequenceId === seq.id && e.status === 'active').length;
      const completedCount = data.enrollments.filter((e) => e.sequenceId === seq.id && e.status === 'completed').length;
      return { ...seq, activeCount, completedCount };
    });
  }

  createSequence(tenantId, { name = '', triggerStage = 'manual', stopOnReply = true, steps = [] } = {}) {
    const cleanName = String(name ?? '').trim().slice(0, 80);
    if (!cleanName) {
      throw new ValidationError('Sequence name is required.');
    }
    const cleanTrigger = String(triggerStage ?? 'manual').trim().toLowerCase();
    if (!VALID_TRIGGER_STAGES.has(cleanTrigger)) {
      throw new ValidationError('Trigger stage must be manual, new, interested, or follow_up.');
    }
    const normalizedSteps = (Array.isArray(steps) ? steps : [])
      .map((s) => ({
        delayMinutes: Math.max(0, Number(s?.delayMinutes ?? 0)),
        message: String(s?.message ?? '').trim(),
      }))
      .filter((s) => s.message.length > 0)
      .slice(0, 6);

    if (normalizedSteps.length === 0) {
      throw new ValidationError('Add at least one non-empty step to the drip sequence.');
    }

    const { cleanTenantId, data } = this.ensureLoaded(tenantId);
    const entry = {
      id: crypto.randomUUID().slice(0, 8),
      name: cleanName,
      triggerStage: cleanTrigger,
      stopOnReply: stopOnReply !== false,
      enabled: true,
      steps: normalizedSteps,
      createdAt: new Date().toISOString(),
    };
    data.sequences.push(entry);
    this.persist(cleanTenantId);
    return { ...entry, activeCount: 0, completedCount: 0 };
  }

  deleteSequence(tenantId, sequenceId) {
    const { cleanTenantId, data } = this.ensureLoaded(tenantId);
    const before = data.sequences.length;
    data.sequences = data.sequences.filter((s) => s.id !== sequenceId);
    data.enrollments = data.enrollments.filter((e) => e.sequenceId !== sequenceId);
    if (data.sequences.length !== before) {
      this.persist(cleanTenantId);
      return { id: sequenceId, deleted: true };
    }
    return { id: sequenceId, deleted: false };
  }

  enrollContact(tenantId, sequenceId, { targetJid, contactName = '', nowMs = Date.now() } = {}) {
    if (!targetJid) {
      throw new ValidationError('Target contact JID is required for enrollment.');
    }
    const { cleanTenantId, data } = this.ensureLoaded(tenantId);
    const seq = data.sequences.find((s) => s.id === sequenceId);
    if (!seq) {
      throw new ValidationError('Drip sequence not found.', 404);
    }

    const alreadyActive = data.enrollments.find(
      (e) => e.sequenceId === sequenceId && e.targetJid === targetJid && e.status === 'active'
    );
    if (alreadyActive) return alreadyActive;

    const firstDelayMs = Math.max(0, Number(seq.steps[0]?.delayMinutes ?? 0)) * 60 * 1000;
    const enrollment = {
      id: crypto.randomUUID().slice(0, 8),
      tenantId: cleanTenantId,
      sequenceId: seq.id,
      targetJid,
      contactName: String(contactName ?? '').trim(),
      currentStep: 0,
      nextDueAtMs: nowMs + firstDelayMs,
      status: 'active',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    data.enrollments.push(enrollment);
    this.persist(cleanTenantId);
    return enrollment;
  }

  autoEnrollByStage(tenantId, stage, { targetJid, contactName = '', nowMs = Date.now() } = {}) {
    if (!stage || stage === 'manual' || !targetJid) return [];
    const { data } = this.ensureLoaded(tenantId);
    const enrolled = [];
    for (const seq of data.sequences) {
      if (seq.enabled && seq.triggerStage === stage) {
        enrolled.push(this.enrollContact(tenantId, seq.id, { targetJid, contactName, nowMs }));
      }
    }
    return enrolled;
  }

  pauseOnReply(tenantId, senderJid) {
    if (!senderJid) return 0;
    const { cleanTenantId, data } = this.ensureLoaded(tenantId);
    let pausedCount = 0;
    for (const enrollment of data.enrollments) {
      if (enrollment.status !== 'active' || enrollment.targetJid !== senderJid) continue;
      const seq = data.sequences.find((s) => s.id === enrollment.sequenceId);
      if (seq && seq.stopOnReply !== false) {
        enrollment.status = 'paused_replied';
        enrollment.updatedAt = new Date().toISOString();
        pausedCount += 1;
      }
    }
    if (pausedCount > 0) {
      this.persist(cleanTenantId);
    }
    return pausedCount;
  }

  async processDueEnrollments(nowMs = Date.now()) {
    this.loadAllFromDisk();
    if (!this.onStepDueHandler) return [];

    const dispatched = [];
    for (const [tenantId, data] of this.byTenant.entries()) {
      for (const enrollment of data.enrollments) {
        if (enrollment.status !== 'active' || enrollment.nextDueAtMs > nowMs) continue;
        if (this.processingIds.has(enrollment.id)) continue;

        const seq = data.sequences.find((s) => s.id === enrollment.sequenceId);
        if (!seq || !seq.enabled) continue;
        const step = seq.steps[enrollment.currentStep];
        if (!step) {
          enrollment.status = 'completed';
          enrollment.updatedAt = new Date().toISOString();
          this.persist(tenantId);
          continue;
        }

        this.processingIds.add(enrollment.id);
        try {
          const rendered = step.message.replace(
            /\{\{?\s*name\s*\}\}?/gi,
            enrollment.contactName || 'there'
          );
          const ok = await this.onStepDueHandler({
            tenantId,
            enrollment,
            sequence: seq,
            stepIndex: enrollment.currentStep,
            message: rendered,
          });
          if (ok !== false) {
            const nextStepIndex = enrollment.currentStep + 1;
            if (nextStepIndex >= seq.steps.length) {
              enrollment.currentStep = nextStepIndex;
              enrollment.status = 'completed';
            } else {
              const nextDelayMs = Math.max(0, Number(seq.steps[nextStepIndex]?.delayMinutes ?? 0)) * 60 * 1000;
              enrollment.currentStep = nextStepIndex;
              enrollment.nextDueAtMs = nowMs + nextDelayMs;
            }
            enrollment.updatedAt = new Date().toISOString();
            this.persist(tenantId);
            dispatched.push({ tenantId, enrollmentId: enrollment.id, stepIndex: enrollment.currentStep });
          }
        } catch {
          // Retry on next tick
        } finally {
          this.processingIds.delete(enrollment.id);
        }
      }
    }
    return dispatched;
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

export const sequenceService = new SequenceService();
