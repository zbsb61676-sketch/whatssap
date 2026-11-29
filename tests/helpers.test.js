import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import {
  cleanPhoneNumber,
  extractPhoneFromJid,
  formatPairingCode,
  getSessionPath,
  isImageAttachment,
  sanitizeTenantId,
  toWhatsAppChatId,
  ValidationError,
} from '../src/services/whatsapp.helpers.js';

test('sanitizeTenantId strips unsafe characters and blocks path traversal', () => {
  assert.equal(sanitizeTenantId('tenant_123-abc'), 'tenant_123-abc');
  assert.equal(sanitizeTenantId('../../etc/passwd'), 'etcpasswd');
  assert.throws(() => sanitizeTenantId('../../..'), ValidationError);
  assert.throws(() => sanitizeTenantId(''), ValidationError);
});

test('getSessionPath always resolves inside .wa_sessions/session_<id>', () => {
  const baseDir = path.resolve('tmp-workspace');
  const sessionPath = getSessionPath('acme/123', baseDir);
  assert.equal(sessionPath, path.join(baseDir, '.wa_sessions', 'session_acme123'));
});

test('cleanPhoneNumber normalizes 10-digit, +91, 00-prefix, and rejects invalid lengths', () => {
  assert.equal(cleanPhoneNumber('98765 43210'), '919876543210');
  assert.equal(cleanPhoneNumber('+91 98765-43210'), '919876543210');
  assert.equal(cleanPhoneNumber('0044 7911 123456'), '447911123456');
  assert.equal(toWhatsAppChatId('98765 43210'), '919876543210@s.whatsapp.net');

  assert.throws(() => cleanPhoneNumber('12345'), ValidationError);
  assert.throws(() => cleanPhoneNumber('1234567890123456'), ValidationError);
});

test('formatPairingCode formats 8-char code into ABCD-1234', () => {
  assert.equal(formatPairingCode('abcd1234'), 'ABCD-1234');
  assert.equal(formatPairingCode('WXYZ-5678'), 'WXYZ-5678');
});

test('extractPhoneFromJid extracts phone digits cleanly', () => {
  assert.equal(extractPhoneFromJid('919876543210:12@s.whatsapp.net'), '919876543210');
  assert.equal(extractPhoneFromJid('447911123456@s.whatsapp.net'), '447911123456');
  assert.equal(extractPhoneFromJid(null), null);
});

test('isImageAttachment detects png/jpg/webp vs documents', () => {
  assert.equal(isImageAttachment({ url: 'https://cdn.example.com/photo.png' }), true);
  assert.equal(isImageAttachment({ url: 'https://cdn.example.com/photo.jpg?v=1' }), true);
  assert.equal(isImageAttachment({ url: 'https://cdn.example.com/banner', mimetype: 'image/webp' }), true);
  assert.equal(isImageAttachment({ url: 'https://cdn.example.com/invoice.pdf' }), false);
  assert.equal(isImageAttachment({ url: 'https://cdn.example.com/file', name: 'report.docx' }), false);
});
