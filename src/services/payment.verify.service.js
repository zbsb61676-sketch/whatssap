import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { getSessionsRoot, sanitizeTenantId, ValidationError } from './whatsapp.helpers.js';

const MAX_PAYMENT_RECORDS = 300;
const EDITOR_SIGNATURES = [
  'Adobe Photoshop',
  'Photoshop',
  'GIMP',
  'Canva',
  'PicsArt',
  'Snapseed',
  'Pixlr',
  'Affinity Photo',
  'CorelDRAW',
  'Paint.NET',
  'Stable Diffusion',
  'Midjourney',
  'DALL-E',
  'ComfyUI',
];

export function inspectPaymentImageBuffer(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    return { imageHash: '', editorDetected: false, editorTool: '' };
  }
  const imageHash = crypto.createHash('sha256').update(buffer).digest('hex');
  const headText = buffer.subarray(0, Math.min(buffer.length, 65536)).toString('latin1');
  const matchedTool = EDITOR_SIGNATURES.find((sig) =>
    headText.toLowerCase().includes(sig.toLowerCase())
  );
  return {
    imageHash,
    editorDetected: Boolean(matchedTool),
    editorTool: matchedTool || '',
  };
}

export function isPlausibleUtr(rawUtr) {
  const clean = String(rawUtr || '').replace(/\D/g, '');
  if (!/^\d{12}$/.test(clean)) return false;
  if (/^(\d)\1{11}$/.test(clean)) return false;
  if (/^(\d\d)\1{5}$/.test(clean)) return false;
  if (clean === '123456789012' || clean === '012345678901' || clean === '987654321098') return false;
  return true;
}

export function parseBankCreditSms(smsText) {
  const text = String(smsText || '').trim();
  const isCredit = /(credited|received|deposited|cr\b|added to)/i.test(text) && !/(debited|sent|paid to|dr\b)/i.test(text);
  const utrMatch =
    text.match(/(?:utr|rrn|ref(?:\s*no)?|upi[\/:\s-]*)[\s.:#-]*(\d{12})\b/i) ||
    text.match(/\b(\d{12})\b/);
  const amtMatch =
    text.match(/(?:rs\.?|inr|₹)\s*([\d,]+(?:\.\d{1,2})?)/i) ||
    text.match(/(?:credited|received|deposited)\s+(?:with|by|for)?\s*(?:rs\.?|inr|₹)?\s*([\d,]+(?:\.\d{1,2})?)/i);
  const amount = amtMatch ? Number(amtMatch[1].replace(/,/g, '')) : null;
  return {
    isCredit,
    utr: utrMatch ? utrMatch[1] : '',
    amount: Number.isFinite(amount) && amount > 0 ? amount : null,
  };
}

export function computeVerificationRiskScore({
  editedSuspected = false,
  editorDetected = false,
  duplicateUtr = false,
  duplicateImage = false,
  implausibleUtr = false,
  staleScreenshot = false,
  amountMismatch = false,
  upiMismatch = false,
  priorFraudStrikes = 0,
  bankSmsMatched = false,
} = {}) {
  if (bankSmsMatched && !editedSuspected && !duplicateUtr && !duplicateImage) {
    return { riskScore: 0, riskLevel: 'low', riskSignals: ['bank_sms_verified'] };
  }
  let score = 5;
  const signals = [];
  if (editedSuspected) { score += 70; signals.push('ai_edited_suspected'); }
  if (editorDetected) { score += 55; signals.push('editor_metadata_detected'); }
  if (duplicateImage) { score += 65; signals.push('duplicate_screenshot_hash'); }
  if (duplicateUtr) { score += 60; signals.push('duplicate_utr'); }
  if (implausibleUtr) { score += 50; signals.push('implausible_utr_pattern'); }
  if (staleScreenshot) { score += 45; signals.push('stale_timestamp'); }
  if (amountMismatch) { score += 30; signals.push('amount_mismatch'); }
  if (upiMismatch) { score += 35; signals.push('upi_id_mismatch'); }
  if (priorFraudStrikes > 0) { score += Math.min(30, priorFraudStrikes * 15); signals.push(`prior_strikes_${priorFraudStrikes}`); }

  const riskScore = Math.min(100, Math.max(0, score));
  const riskLevel = riskScore >= 75 ? 'critical' : riskScore >= 45 ? 'high' : riskScore >= 20 ? 'medium' : 'low';
  return { riskScore, riskLevel, riskSignals: signals };
}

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
      return { payments: [], usedUtrs: [], usedImageHashes: [], fraudStrikesByJid: {}, bankCredits: [] };
    }
    try {
      const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      return {
        payments: Array.isArray(parsed?.payments) ? parsed.payments : [],
        usedUtrs: Array.isArray(parsed?.usedUtrs) ? parsed.usedUtrs : [],
        usedImageHashes: Array.isArray(parsed?.usedImageHashes) ? parsed.usedImageHashes : [],
        fraudStrikesByJid:
          parsed?.fraudStrikesByJid && typeof parsed.fraudStrikesByJid === 'object' ? parsed.fraudStrikesByJid : {},
        bankCredits: Array.isArray(parsed?.bankCredits) ? parsed.bankCredits : [],
      };
    } catch {
      return { payments: [], usedUtrs: [], usedImageHashes: [], fraudStrikesByJid: {}, bankCredits: [] };
    }
  }

  writeState(tenantId, state) {
    fs.mkdirSync(this.rootDir, { recursive: true });
    fs.writeFileSync(this.getFilePath(tenantId), JSON.stringify(state, null, 2), 'utf8');
  }

  listPayments(tenantId) {
    return this.readState(tenantId).payments;
  }

  recordPendingPayment(
    tenantId,
    { id = '', orderId = '', jid, amount, baseAmount, manualFee, manualTotal, note, upiId, mode = 'real', checkoutUrl = '', expiryMinutes = 30 } = {}
  ) {
    const state = this.readState(tenantId);
    const calc = calculatePaymentAmounts(baseAmount ?? amount);
    const finalManualTotal = manualTotal !== undefined ? Number(manualTotal) : calc.manualTotal;
    const ttlMins = Math.min(1440, Math.max(5, Number(expiryMinutes) || 30));
    const nowMs = Date.now();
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
      createdAt: new Date(nowMs).toISOString(),
      expiresAt: new Date(nowMs + ttlMins * 60_000).toISOString(),
      reminderSentAt: null,
      verifiedAt: null,
      deliveredAt: null,
      refundedAt: null,
      refundReason: '',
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

  submitPaymentProof(
    tenantId,
    {
      jid,
      utr = '',
      amount = '',
      upiId = '',
      statusText = 'paid',
      editedSuspected = false,
      fraudReason = '',
      autoConfirm = false,
      imageHash = '',
      editorDetected = false,
      editorTool = '',
      screenshotTimestamp = '',
    } = {}
  ) {
    const state = this.readState(tenantId);
    const senderJid = String(jid || '');
    const pending = state.payments.find((p) => p.jid === senderJid && p.status === 'pending') || null;
    const cleanUtr = String(utr || '').replace(/\D/g, '');
    const priorStrikes = Number(state.fraudStrikesByJid?.[senderJid] || 0);

    if (senderJid && priorStrikes >= 2) {
      return {
        submitted: false,
        flaggedFraud: true,
        autoBlocked: true,
        reason: 'repeat_fraud_blocked',
        utr: cleanUtr,
        riskScore: 100,
        riskLevel: 'critical',
        riskSignals: [`prior_strikes_${priorStrikes}`],
        message: 'Sender is blocked due to repeated fraudulent payment proofs.',
      };
    }

    const duplicateImage = Boolean(imageHash && state.usedImageHashes.includes(imageHash));
    const duplicateUtr = Boolean(cleanUtr && state.usedUtrs.includes(cleanUtr));
    const implausibleUtr = Boolean(cleanUtr && !isPlausibleUtr(cleanUtr));

    let staleScreenshot = false;
    if (pending?.createdAt && screenshotTimestamp) {
      const shotMs = Date.parse(screenshotTimestamp);
      const billMs = Date.parse(pending.createdAt);
      if (Number.isFinite(shotMs) && Number.isFinite(billMs) && shotMs < billMs - 5 * 60_000) {
        staleScreenshot = true;
      }
    }

    if (editedSuspected || editorDetected || duplicateImage) {
      const reasonText = duplicateImage
        ? 'Duplicate payment screenshot image was already submitted previously'
        : editorDetected
          ? `Image metadata contains editing software signature (${editorTool})`
          : String(fraudReason || 'Possible edited or AI-generated payment screenshot detected').slice(0, 200);
      const risk = computeVerificationRiskScore({
        editedSuspected: Boolean(editedSuspected),
        editorDetected: Boolean(editorDetected),
        duplicateImage,
        duplicateUtr,
        implausibleUtr,
        priorFraudStrikes: priorStrikes,
      });
      let strikes = priorStrikes;
      if (senderJid) {
        strikes = priorStrikes + 1;
        state.fraudStrikesByJid[senderJid] = strikes;
      }
      if (pending) {
        pending.status = 'flagged_fraud';
        pending.utr = cleanUtr;
        pending.imageHash = imageHash || pending.imageHash || '';
        pending.fraudReason = reasonText;
        pending.riskScore = risk.riskScore;
        pending.riskLevel = risk.riskLevel;
        pending.riskSignals = risk.riskSignals;
      } else {
        state.payments.unshift({
          id: `pay_${crypto.randomBytes(5).toString('hex')}`,
          jid: senderJid,
          baseAmount: String(amount || '0'),
          manualFee: '0',
          manualTotal: String(amount || '0'),
          amount: String(amount || '0'),
          note: 'Flagged Screenshot',
          upiId: String(upiId || ''),
          mode: 'real',
          status: 'flagged_fraud',
          utr: cleanUtr,
          imageHash: imageHash || '',
          fraudReason: reasonText,
          riskScore: risk.riskScore,
          riskLevel: risk.riskLevel,
          riskSignals: risk.riskSignals,
          createdAt: new Date().toISOString(),
          verifiedAt: null,
        });
      }
      this.writeState(tenantId, state);
      return {
        submitted: false,
        flaggedFraud: true,
        autoBlocked: strikes >= 2,
        reason: duplicateImage ? 'duplicate_screenshot' : editorDetected ? 'editor_metadata' : 'edited_screenshot_fraud',
        utr: cleanUtr,
        fraudReason: reasonText,
        riskScore: risk.riskScore,
        riskLevel: risk.riskLevel,
        riskSignals: risk.riskSignals,
        payment: pending || state.payments[0],
        message: `${reasonText}. An admin has been notified for manual inspection.`,
      };
    }

    if (!/^\d{12}$/.test(cleanUtr)) {
      return { submitted: false, reason: 'invalid_utr', message: 'Please provide a valid 12-digit UPI UTR / Reference number.' };
    }

    if (implausibleUtr) {
      return {
        submitted: false,
        reason: 'implausible_utr',
        utr: cleanUtr,
        riskScore: 65,
        riskLevel: 'high',
        riskSignals: ['implausible_utr_pattern'],
        message: `UTR ${cleanUtr} looks like an invalid/test number sequence. Please send the real 12-digit UPI Ref/UTR.`,
      };
    }

    if (duplicateUtr) {
      return {
        submitted: false,
        reason: 'duplicate_utr',
        utr: cleanUtr,
        riskScore: 75,
        riskLevel: 'critical',
        riskSignals: ['duplicate_utr'],
        message: `UTR ${cleanUtr} has already been used for another payment.`,
      };
    }

    if (staleScreenshot) {
      return {
        submitted: false,
        reason: 'stale_screenshot',
        utr: cleanUtr,
        riskScore: 55,
        riskLevel: 'high',
        riskSignals: ['stale_timestamp'],
        message: 'This payment screenshot is older than the payment request. Please send a fresh payment screenshot.',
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

    const matchedBankCredit = state.bankCredits.find((b) => b.utr === cleanUtr) || null;
    const bankSmsMatched = Boolean(
      matchedBankCredit &&
        (!pending ||
          matchedBankCredit.amount === null ||
          matchedBankCredit.amount >= Number(pending.baseAmount || 0) - 0.01)
    );
    const risk = computeVerificationRiskScore({ priorFraudStrikes: priorStrikes, bankSmsMatched });
    if (imageHash && !state.usedImageHashes.includes(imageHash)) {
      state.usedImageHashes.push(imageHash);
      if (state.usedImageHashes.length > 1000) state.usedImageHashes = state.usedImageHashes.slice(-1000);
    }

    const isPaidStatus = /paid|success|completed|done|settled/i.test(String(statusText || 'paid'));
    const shouldVerifyNow = (autoConfirm || bankSmsMatched) && isPaidStatus;
    if (pending) {
      pending.utr = cleanUtr;
      pending.imageHash = imageHash || pending.imageHash || '';
      pending.riskScore = risk.riskScore;
      pending.riskLevel = risk.riskLevel;
      pending.riskSignals = risk.riskSignals;
      pending.bankSmsMatched = bankSmsMatched;
      if (shouldVerifyNow) {
        pending.status = 'verified';
        pending.method = bankSmsMatched ? 'bank_sms_auto' : 'manual_upi_auto';
        pending.verifiedAt = new Date().toISOString();
        if (cleanUtr) state.usedUtrs.push(cleanUtr);
        if (state.usedUtrs.length > 1000) state.usedUtrs = state.usedUtrs.slice(-1000);
        this.writeState(tenantId, state);
        return {
          submitted: true,
          verified: true,
          autoConfirmed: true,
          bankSmsMatched,
          awaitingApproval: false,
          utr: cleanUtr,
          riskScore: risk.riskScore,
          riskLevel: risk.riskLevel,
          riskSignals: risk.riskSignals,
          payment: pending,
        };
      }
      pending.status = 'awaiting_approval';
    } else {
      const nextStatus = shouldVerifyNow ? 'verified' : 'awaiting_approval';
      state.payments.unshift({
        id: `pay_${crypto.randomBytes(5).toString('hex')}`,
        jid: senderJid,
        baseAmount: String(amount || ''),
        manualFee: '0',
        manualTotal: String(amount || ''),
        amount: String(amount || ''),
        note: 'Manual Proof Submitted',
        upiId: String(upiId || ''),
        mode: 'real',
        method: nextStatus === 'verified' ? (bankSmsMatched ? 'bank_sms_auto' : 'manual_upi_auto') : 'manual_upi',
        status: nextStatus,
        utr: cleanUtr,
        imageHash: imageHash || '',
        fraudReason: '',
        riskScore: risk.riskScore,
        riskLevel: risk.riskLevel,
        riskSignals: risk.riskSignals,
        bankSmsMatched,
        createdAt: new Date().toISOString(),
        verifiedAt: nextStatus === 'verified' ? new Date().toISOString() : null,
      });
      if (nextStatus === 'verified' && cleanUtr) {
        state.usedUtrs.push(cleanUtr);
        if (state.usedUtrs.length > 1000) state.usedUtrs = state.usedUtrs.slice(-1000);
      }
      state.payments = state.payments.slice(0, MAX_PAYMENT_RECORDS);
    }

    this.writeState(tenantId, state);
    const saved = pending || state.payments[0];
    return {
      submitted: true,
      verified: saved.status === 'verified',
      autoConfirmed: saved.status === 'verified',
      bankSmsMatched,
      awaitingApproval: saved.status === 'awaiting_approval',
      utr: cleanUtr,
      riskScore: risk.riskScore,
      riskLevel: risk.riskLevel,
      riskSignals: risk.riskSignals,
      payment: saved,
    };
  }

  recordAndMatchBankSms(tenantId, { smsText = '', utr = '', amount = null, source = '', packageName = '' } = {}) {
    const parsed = smsText ? parseBankCreditSms(smsText) : { isCredit: true, utr: '', amount: null };
    const cleanUtr = String(utr || parsed.utr || '').replace(/\D/g, '');
    const creditAmt = amount !== null && Number.isFinite(Number(amount)) ? Number(amount) : parsed.amount;
    if (smsText && !parsed.isCredit) {
      return { matched: false, ignored: true, reason: 'not_a_credit_sms' };
    }
    const isMobiKwikNotif = source === 'mobikwik_notification' || String(packageName || '').includes('mobikwik');
    const hasAmountFallback = creditAmt !== null && creditAmt > 0;
    if (!/^\d{12}$/.test(cleanUtr) && !hasAmountFallback) {
      return { matched: false, ignored: true, reason: 'missing_utr_and_amount' };
    }

    const effectiveRef = /^\d{12}$/.test(cleanUtr)
      ? cleanUtr
      : `${isMobiKwikNotif ? 'MKNOTIF' : 'SMSAMT'}_${Date.now()}`;
    const state = this.readState(tenantId);
    if (!state.bankCredits.some((b) => b.utr === effectiveRef)) {
      state.bankCredits.unshift({
        utr: effectiveRef,
        amount: creditAmt,
        smsText: String(smsText || '').slice(0, 300),
        receivedAt: new Date().toISOString(),
      });
      state.bankCredits = state.bankCredits.slice(0, 200);
    }

    const target = state.payments.find(
      (p) =>
        ((/^\d{12}$/.test(cleanUtr) && p.utr === cleanUtr) ||
          ((p.status === 'pending' || p.status === 'awaiting_approval') &&
            creditAmt !== null &&
            Math.abs(Number(p.manualTotal || p.baseAmount || 0) - creditAmt) <= 0.05)) &&
        p.status !== 'verified' &&
        p.status !== 'refunded'
    );

    if (!target) {
      this.writeState(tenantId, state);
      return { matched: false, stored: true, utr: effectiveRef, amount: creditAmt };
    }

    if (creditAmt !== null && creditAmt < Number(target.baseAmount || 0) - 0.01) {
      this.writeState(tenantId, state);
      return { matched: false, reason: 'underpaid', utr: effectiveRef, amount: creditAmt };
    }

    target.status = 'verified';
    target.method = isMobiKwikNotif ? 'mobikwik_notification_auto' : 'bank_sms_auto';
    target.utr = effectiveRef;
    target.bankSmsMatched = true;
    if (isMobiKwikNotif) target.mobikwikMatched = true;
    target.riskScore = 0;
    target.riskLevel = 'low';
    target.riskSignals = [isMobiKwikNotif ? 'mobikwik_notification_verified' : 'bank_sms_verified'];
    target.verifiedAt = new Date().toISOString();
    if (/^\d{12}$/.test(effectiveRef) && !state.usedUtrs.includes(effectiveRef)) {
      state.usedUtrs.push(effectiveRef);
      if (state.usedUtrs.length > 1000) state.usedUtrs = state.usedUtrs.slice(-1000);
    }
    this.writeState(tenantId, state);
    return { matched: true, verified: true, payment: target, utr: effectiveRef, amount: creditAmt };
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

  refundPayment(tenantId, utrOrId, reason = 'Refunded by merchant') {
    const key = String(utrOrId || '').trim();
    if (!key) throw new ValidationError('Provide a UTR or Payment ID to refund');
    const state = this.readState(tenantId);
    const target = state.payments.find((p) => (p.utr === key || p.id === key || p.orderId === key) && p.status === 'verified');
    if (!target) {
      throw new ValidationError(`No verified payment found for "${key}"`, 404);
    }
    target.status = 'refunded';
    target.refundedAt = new Date().toISOString();
    target.refundReason = String(reason || 'Refunded by merchant').slice(0, 200);
    this.writeState(tenantId, state);
    return { refunded: true, payment: target };
  }

  markDelivered(tenantId, paymentId) {
    const state = this.readState(tenantId);
    const target = state.payments.find((p) => p.id === paymentId || p.orderId === paymentId);
    if (!target) return null;
    target.deliveredAt = new Date().toISOString();
    this.writeState(tenantId, state);
    return target;
  }

  getRevenueLedger(tenantId) {
    const payments = this.listPayments(tenantId);
    const now = new Date();
    const todayPrefix = now.toISOString().slice(0, 10);
    const monthPrefix = now.toISOString().slice(0, 7);

    let totalRevenue = 0;
    let todayRevenue = 0;
    let monthRevenue = 0;
    let manualFeesCollected = 0;
    let refundedTotal = 0;
    let verifiedCount = 0;
    let pendingCount = 0;
    let awaitingApprovalCount = 0;
    let flaggedFraudCount = 0;
    let refundedCount = 0;
    let expiredCount = 0;

    for (const p of payments) {
      const amt = Number(p.amount || p.manualTotal || p.baseAmount || 0) || 0;
      const fee = p.method === 'zapupi' ? 0 : Number(p.manualFee || 0) || 0;
      if (p.status === 'verified') {
        verifiedCount += 1;
        totalRevenue += amt;
        manualFeesCollected += fee;
        const ts = String(p.verifiedAt || p.createdAt || '');
        if (ts.startsWith(todayPrefix)) todayRevenue += amt;
        if (ts.startsWith(monthPrefix)) monthRevenue += amt;
      } else if (p.status === 'refunded') {
        refundedCount += 1;
        refundedTotal += amt;
      } else if (p.status === 'pending') {
        pendingCount += 1;
      } else if (p.status === 'awaiting_approval') {
        awaitingApprovalCount += 1;
      } else if (p.status === 'flagged_fraud') {
        flaggedFraudCount += 1;
      } else if (p.status === 'expired') {
        expiredCount += 1;
      }
    }

    return {
      totalRevenue: +totalRevenue.toFixed(2),
      todayRevenue: +todayRevenue.toFixed(2),
      monthRevenue: +monthRevenue.toFixed(2),
      manualFeesCollected: +manualFeesCollected.toFixed(2),
      refundedTotal: +refundedTotal.toFixed(2),
      verifiedCount,
      pendingCount,
      awaitingApprovalCount,
      flaggedFraudCount,
      refundedCount,
      expiredCount,
      totalCount: payments.length,
    };
  }

  exportPaymentsCsv(tenantId) {
    const payments = this.listPayments(tenantId);
    const esc = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
    const header = [
      'id',
      'orderId',
      'jid',
      'status',
      'method',
      'mode',
      'baseAmount',
      'manualFee',
      'amount',
      'utr',
      'note',
      'createdAt',
      'verifiedAt',
      'deliveredAt',
      'refundedAt',
      'refundReason',
      'fraudReason',
    ].join(',');
    const rows = payments.map((p) =>
      [
        p.id,
        p.orderId,
        p.jid,
        p.status,
        p.method,
        p.mode,
        p.baseAmount,
        p.manualFee,
        p.amount,
        p.utr,
        p.note,
        p.createdAt,
        p.verifiedAt,
        p.deliveredAt,
        p.refundedAt,
        p.refundReason,
        p.fraudReason,
      ]
        .map(esc)
        .join(',')
    );
    return [header, ...rows].join('\n');
  }

  processExpiriesAndReminders(tenantId, nowMs = Date.now()) {
    const state = this.readState(tenantId);
    const expired = [];
    const reminders = [];
    let dirty = false;

    for (const p of state.payments) {
      if (p.status !== 'pending' || !p.expiresAt) continue;
      const expMs = Date.parse(p.expiresAt);
      const createdMs = Date.parse(p.createdAt || '');
      if (!Number.isFinite(expMs)) continue;

      if (nowMs >= expMs) {
        p.status = 'expired';
        expired.push(p);
        dirty = true;
      } else if (!p.reminderSentAt && Number.isFinite(createdMs)) {
        const halfMs = createdMs + (expMs - createdMs) * 0.5;
        if (nowMs >= halfMs) {
          p.reminderSentAt = new Date(nowMs).toISOString();
          reminders.push(p);
          dirty = true;
        }
      }
    }

    if (dirty) this.writeState(tenantId, state);
    return { expired, reminders };
  }

  markMobiKwikVerified(tenantId, utrOrId, { utr = '', paidAmount = null } = {}) {
    const state = this.readState(tenantId);
    const key = String(utrOrId || '').trim();
    const cleanUtr = String(utr || '').replace(/\D/g, '');
    const target = state.payments.find(
      (p) => (p.id === key || p.orderId === key || (cleanUtr && p.utr === cleanUtr)) && p.status !== 'refunded'
    );
    if (!target) return null;
    if (target.status === 'verified') {
      return { alreadyVerified: true, payment: target };
    }
    target.status = 'verified';
    target.method = 'mobikwik_auto';
    target.mobikwikMatched = true;
    target.utr = cleanUtr || target.utr;
    if (paidAmount !== null && Number.isFinite(Number(paidAmount))) {
      target.amount = String(paidAmount);
    }
    target.riskScore = 0;
    target.riskLevel = 'low';
    target.riskSignals = ['mobikwik_history_verified'];
    target.verifiedAt = new Date().toISOString();
    if (target.utr && /^\d{12}$/.test(target.utr) && !state.usedUtrs.includes(target.utr)) {
      state.usedUtrs.push(target.utr);
      if (state.usedUtrs.length > 1000) state.usedUtrs = state.usedUtrs.slice(-1000);
    }
    this.writeState(tenantId, state);
    return { alreadyVerified: false, payment: target };
  }

  deleteTenant(tenantId) {
    const filePath = this.getFilePath(tenantId);
    if (fs.existsSync(filePath)) {
      fs.unlinkSync(filePath);
    }
  }
}
