import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { getSessionsRoot, sanitizeTenantId, ValidationError } from './whatsapp.helpers.js';

const MAX_PAYMENT_RECORDS = 300;

export function calculatePaymentAmounts(rawBaseAmount) {
  const numeric = Number(String(rawBaseAmount || '0').replace(/[^\d.]/g, ''));
  const baseAmount = Number.isFinite(numeric) && numeric > 0 ? +numeric.toFixed(2) : 499;
  const manualFee = +(baseAmount * 0.02).toFixed(2);
  const manualTotal = +(baseAmount + manualFee).toFixed(2);
  return { baseAmount, manualFee, manualTotal };
}

/**
 * Per-tenant UPI payment ledger, 2% manual-review fee calculator,
 * AI fraud/tampering flag tracker, and owner approval workflow.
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

  recordPendingPayment(tenantId, { id = '', orderId = '', jid, amount, baseAmount, manualFee, manualTotal, note, upiId, mode = 'real', checkoutUrl = '' } = {}) {
    const state = this.readState(tenantId);
    const calc = calculatePaymentAmounts(baseAmount ?? amount);
    const finalManualTotal = manualTotal !== undefined ? Number(manualTotal) : calc.manualTotal;
    const entry = {
      id: id || `pay_${crypto.randomBytes(5).toString('hex')}`,
      orderId: String(orderId || ''),
      jid: String(jid || ''),
      baseAmount: String(baseAmount ?? calc.baseAmount),
      manualFee: String(manualFee ?? calc.manualFee),
      manualTotal: String(finalManualTotal),
      amount: String(finalManualTotal),
      note: String(note || 'Order Payment').slice(0, 100),
      upiId: String(upiId || ''),
      checkoutUrl: String(checkoutUrl || ''),
      mode: mode === 'test' ? 'test' : 'real',
      method: checkoutUrl ? 'zapupi_or_manual' : 'manual_upi',
      status: 'pending',
      utr: '',
      fraudReason: '',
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

  getByOrderId(tenantId, orderId) {
    const target = String(orderId || '').trim();
    if (!target) return null;
    const state = this.readState(tenantId);
    return state.payments.find((p) => p.orderId === target || p.id === target) || null;
  }

  markZapUpiVerified(tenantId, orderId, { utr = '', txnId = '', paidAmount = null } = {}) {
    const state = this.readState(tenantId);
    const target = state.payments.find((p) => p.orderId === orderId || p.id === orderId);
    if (!target) return null;
    if (target.status === 'verified') {
      return { alreadyVerified: true, payment: target };
    }
    target.status = 'verified';
    target.method = 'zapupi';
    target.utr = String(utr || txnId || orderId);
    if (paidAmount !== null && Number.isFinite(Number(paidAmount))) {
      target.amount = String(paidAmount);
    }
    target.verifiedAt = new Date().toISOString();
    if (target.utr && /^\d{12}$/.test(target.utr) && !state.usedUtrs.includes(target.utr)) {
      state.usedUtrs.push(target.utr);
    }
    this.writeState(tenantId, state);
    return { alreadyVerified: false, payment: target };
  }

  submitPaymentProof(tenantId, { jid, utr = '', amount = '', upiId = '', statusText = 'paid', editedSuspected = false, fraudReason = '' } = {}) {
    const state = this.readState(tenantId);
    const pending = state.payments.find((p) => p.jid === String(jid || '') && p.status === 'pending') || null;
    const cleanUtr = String(utr || '').replace(/\D/g, '');

    if (editedSuspected) {
      const reasonText = String(fraudReason || 'Possible edited or AI-generated payment screenshot detected').slice(0, 200);
      if (pending) {
        pending.status = 'flagged_fraud';
        pending.utr = cleanUtr;
        pending.fraudReason = reasonText;
      } else {
        state.payments.unshift({
          id: `pay_${crypto.randomBytes(5).toString('hex')}`,
          jid: String(jid || ''),
          baseAmount: String(amount || '0'),
          manualFee: '0',
          manualTotal: String(amount || '0'),
          amount: String(amount || '0'),
          note: 'Flagged Screenshot',
          upiId: String(upiId || ''),
          mode: 'real',
          status: 'flagged_fraud',
          utr: cleanUtr,
          fraudReason: reasonText,
          createdAt: new Date().toISOString(),
          verifiedAt: null,
        });
      }
      this.writeState(tenantId, state);
      return {
        submitted: false,
        flaggedFraud: true,
        reason: 'edited_screenshot_fraud',
        utr: cleanUtr,
        fraudReason: reasonText,
        payment: pending || state.payments[0],
        message: 'This payment screenshot appears edited or tampered with. An admin has been notified for manual inspection.',
      };
    }

    if (!/^\d{12}$/.test(cleanUtr)) {
      return { submitted: false, reason: 'invalid_utr', message: 'Please provide a valid 12-digit UPI UTR / Reference number.' };
    }

    if (state.usedUtrs.includes(cleanUtr)) {
      return {
        submitted: false,
        reason: 'duplicate_utr',
        utr: cleanUtr,
        message: `UTR ${cleanUtr} has already been used for another payment.`,
      };
    }

    const statusLower = String(statusText || '').toLowerCase();
    if (statusLower && !/(paid|success|completed|successful|credited|done)/i.test(statusLower)) {
      return {
        submitted: false,
        reason: 'payment_not_successful',
        utr: cleanUtr,
        message: `Payment status "${statusText}" is not confirmed as paid.`,
      };
    }

    if (pending && amount) {
      const expectedNum = Number(String(pending.manualTotal || pending.amount).replace(/[^\d.]/g, ''));
      const actualNum = Number(String(amount).replace(/[^\d.]/g, ''));
      if (Number.isFinite(expectedNum) && Number.isFinite(actualNum) && actualNum > 0 && actualNum < expectedNum) {
        return {
          submitted: false,
          reason: 'amount_mismatch',
          utr: cleanUtr,
          message: `Manual review requires ₹${expectedNum} (includes 2% manual review fee), but screenshot shows ₹${actualNum}.`,
        };
      }
    }

    if (pending && upiId && pending.upiId && !pending.upiId.toLowerCase().includes(upiId.toLowerCase()) && !upiId.toLowerCase().includes(pending.upiId.toLowerCase())) {
      return {
        submitted: false,
        reason: 'upi_mismatch',
        utr: cleanUtr,
        message: `Payee UPI ID (${upiId}) does not match expected (${pending.upiId}).`,
      };
    }

    if (pending) {
      pending.status = 'awaiting_approval';
      pending.utr = cleanUtr;
    } else {
      state.payments.unshift({
        id: `pay_${crypto.randomBytes(5).toString('hex')}`,
        jid: String(jid || ''),
        baseAmount: String(amount || ''),
        manualFee: '0',
        manualTotal: String(amount || ''),
        amount: String(amount || ''),
        note: 'Manual Proof Submitted',
        upiId: String(upiId || ''),
        mode: 'real',
        status: 'awaiting_approval',
        utr: cleanUtr,
        fraudReason: '',
        createdAt: new Date().toISOString(),
        verifiedAt: null,
      });
      state.payments = state.payments.slice(0, MAX_PAYMENT_RECORDS);
    }

    this.writeState(tenantId, state);
    return {
      submitted: true,
      awaitingApproval: true,
      utr: cleanUtr,
      payment: pending || state.payments[0],
    };
  }

  approvePayment(tenantId, utrOrId) {
    const key = String(utrOrId || '').trim();
    if (!key) throw new ValidationError('Provide a UTR or Payment ID to approve');
    const state = this.readState(tenantId);
    const target = state.payments.find(
      (p) => (p.utr === key || p.id === key) && (p.status === 'awaiting_approval' || p.status === 'pending' || p.status === 'flagged_fraud')
    );
    if (!target) {
      throw new ValidationError(`No pending payment found for "${key}"`, 404);
    }
    if (target.utr && state.usedUtrs.includes(target.utr)) {
      throw new ValidationError(`UTR ${target.utr} was already approved previously`, 409);
    }
    target.status = 'verified';
    target.verifiedAt = new Date().toISOString();
    if (target.utr) state.usedUtrs.push(target.utr);
    if (state.usedUtrs.length > 1000) state.usedUtrs = state.usedUtrs.slice(-1000);
    this.writeState(tenantId, state);
    return { approved: true, payment: target };
  }

  rejectPayment(tenantId, utrOrId, reason = 'Payment not received in bank') {
    const key = String(utrOrId || '').trim();
    if (!key) throw new ValidationError('Provide a UTR or Payment ID to reject');
    const state = this.readState(tenantId);
    const target = state.payments.find((p) => p.utr === key || p.id === key);
    if (!target) {
      throw new ValidationError(`Payment "${key}" not found`, 404);
    }
    target.status = 'rejected';
    target.fraudReason = String(reason || 'Rejected by owner').slice(0, 200);
    this.writeState(tenantId, state);
    return { rejected: true, payment: target };
  }

  deleteTenant(tenantId) {
    const filePath = this.getFilePath(tenantId);
    if (fs.existsSync(filePath)) {
      fs.unlinkSync(filePath);
    }
  }
}
