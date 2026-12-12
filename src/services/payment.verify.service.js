import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { getSessionsRoot, sanitizeTenantId } from './whatsapp.helpers.js';

const MAX_PAYMENT_RECORDS = 300;

/**
 * Per-tenant UPI payment ledger & UTR verification service.
 * Tracks pending QR payment requests and prevents duplicate 12-digit UTR reuse.
 */
export class PaymentVerifyService {
  constructor({ sessionsRoot = getSessionsRoot() } = {}) {
    this.rootDir = sessionsRoot;
  }

  getFilePath(tenantId) {
    const clean = sanitizeTenantId(tenantId);
    return path.join(this.rootDir, `payments_${clean}.json`);
  }

  readState(tenantId) {
    const filePath = this.getFilePath(tenantId);
    if (!fs.existsSync(filePath)) {
      return { payments: [], usedUtrs: [] };
    }
    try {
      const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      return {
        payments: Array.isArray(parsed?.payments) ? parsed.payments : [],
        usedUtrs: Array.isArray(parsed?.usedUtrs) ? parsed.usedUtrs : [],
      };
    } catch {
      return { payments: [], usedUtrs: [] };
    }
  }

  writeState(tenantId, state) {
    fs.mkdirSync(this.rootDir, { recursive: true });
    fs.writeFileSync(this.getFilePath(tenantId), JSON.stringify(state, null, 2), 'utf8');
  }

  listPayments(tenantId) {
    return this.readState(tenantId).payments;
  }

  recordPendingPayment(tenantId, { jid, amount, note, upiId, mode = 'real' } = {}) {
    const state = this.readState(tenantId);
    const entry = {
      id: `pay_${crypto.randomBytes(5).toString('hex')}`,
      jid: String(jid || ''),
      amount: String(amount || '0'),
      note: String(note || 'Order Payment').slice(0, 100),
      upiId: String(upiId || ''),
      mode: mode === 'test' ? 'test' : 'real',
      status: 'pending',
      utr: '',
      createdAt: new Date().toISOString(),
      verifiedAt: null,
    };
    state.payments = [entry, ...state.payments].slice(0, MAX_PAYMENT_RECORDS);
    this.writeState(tenantId, state);
    return entry;
  }

  getLatestPendingPayment(tenantId, jid) {
    const target = String(jid || '').trim();
    if (!target) return null;
    const state = this.readState(tenantId);
    return state.payments.find((p) => p.jid === target && p.status === 'pending') || null;
  }

  verifyPaymentProof(tenantId, { jid, utr, amount = '', upiId = '', statusText = 'paid' } = {}) {
    const cleanUtr = String(utr || '').replace(/\D/g, '');
    if (!/^\d{12}$/.test(cleanUtr)) {
      return { verified: false, reason: 'invalid_utr', message: 'Please provide a valid 12-digit UPI UTR / Reference number.' };
    }

    const state = this.readState(tenantId);
    if (state.usedUtrs.includes(cleanUtr)) {
      return {
        verified: false,
        reason: 'duplicate_utr',
        utr: cleanUtr,
        message: `UTR ${cleanUtr} has already been used for another payment.`,
      };
    }

    const statusLower = String(statusText || '').toLowerCase();
    if (statusLower && !/(paid|success|completed|successful|credited|done)/i.test(statusLower)) {
      return {
        verified: false,
        reason: 'payment_not_successful',
        utr: cleanUtr,
        message: `Payment status "${statusText}" is not confirmed as paid.`,
      };
    }

    const pending = state.payments.find((p) => p.jid === String(jid || '') && p.status === 'pending') || null;

    if (pending && amount) {
      const expectedNum = Number(String(pending.amount).replace(/[^\d.]/g, ''));
      const actualNum = Number(String(amount).replace(/[^\d.]/g, ''));
      if (Number.isFinite(expectedNum) && Number.isFinite(actualNum) && actualNum > 0 && actualNum < expectedNum) {
        return {
          verified: false,
          reason: 'amount_mismatch',
          utr: cleanUtr,
          message: `Paid amount ₹${actualNum} is less than requested ₹${expectedNum}.`,
        };
      }
    }

    if (pending && upiId && pending.upiId && !pending.upiId.toLowerCase().includes(upiId.toLowerCase()) && !upiId.toLowerCase().includes(pending.upiId.toLowerCase())) {
      return {
        verified: false,
        reason: 'upi_mismatch',
        utr: cleanUtr,
        message: `Payee UPI ID (${upiId}) does not match expected (${pending.upiId}).`,
      };
    }

    const nowIso = new Date().toISOString();
    if (pending) {
      pending.status = 'verified';
      pending.utr = cleanUtr;
      pending.verifiedAt = nowIso;
    } else {
      state.payments.unshift({
        id: `pay_${crypto.randomBytes(5).toString('hex')}`,
        jid: String(jid || ''),
        amount: String(amount || ''),
        note: 'Verified via UTR',
        upiId: String(upiId || ''),
        mode: 'real',
        status: 'verified',
        utr: cleanUtr,
        createdAt: nowIso,
        verifiedAt: nowIso,
      });
      state.payments = state.payments.slice(0, MAX_PAYMENT_RECORDS);
    }

    state.usedUtrs.push(cleanUtr);
    if (state.usedUtrs.length > 1000) state.usedUtrs = state.usedUtrs.slice(-1000);
    this.writeState(tenantId, state);

    return { verified: true, utr: cleanUtr, payment: pending || state.payments[0] };
  }

  deleteTenant(tenantId) {
    const filePath = this.getFilePath(tenantId);
    if (fs.existsSync(filePath)) {
      fs.unlinkSync(filePath);
    }
  }
}
