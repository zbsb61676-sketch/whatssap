import crypto from 'node:crypto';

function base64UrlEncode(buf) {
  return Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function base64UrlDecode(str) {
  let b64 = String(str || '').replace(/-/g, '+').replace(/_/g, '/');
  while (b64.length % 4) b64 += '=';
  return Buffer.from(b64, 'base64');
}

/**
 * Generates an Ed25519 keypair for signing desktop licenses.
 * Keep the private key ONLY on your admin/issuer machine—never ship it in desktop-edition!
 */
export function generateLicenseKeyPair() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  return {
    publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }),
    privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }),
  };
}

/**
 * Signs a hardware-bound license token for a specific user's Machine ID.
 */
export function signDeviceLicense({ machineId, customerName = 'Licensed User', plan = 'pro', expiresAt = null, privateKeyPem }) {
  if (!machineId) throw new Error('machineId is required');
  if (!privateKeyPem) throw new Error('privateKeyPem is required');
  const payload = {
    v: 1,
    machineId: String(machineId).trim().toUpperCase(),
    customerName: String(customerName).trim(),
    plan: String(plan).trim(),
    issuedAt: new Date().toISOString(),
    expiresAt: expiresAt ? new Date(expiresAt).toISOString() : null,
  };
  const payloadB64 = base64UrlEncode(Buffer.from(JSON.stringify(payload), 'utf8'));
  const sig = crypto.sign(null, Buffer.from(payloadB64, 'utf8'), privateKeyPem);
  return `${payloadB64}.${base64UrlEncode(sig)}`;
}

/**
 * Verifies an Ed25519-signed license token against the current device's Machine ID.
 */
export function verifyDeviceLicense(licenseToken, { machineId, publicKeyPem }) {
  try {
    const parts = String(licenseToken || '').trim().split('.');
    if (parts.length !== 2) {
      return { valid: false, reason: 'Malformed license key format' };
    }
    const [payloadB64, sigB64] = parts;
    const ok = crypto.verify(
      null,
      Buffer.from(payloadB64, 'utf8'),
      publicKeyPem,
      base64UrlDecode(sigB64)
    );
    if (!ok) {
      return { valid: false, reason: 'Invalid license signature (tampered or wrong issuer)' };
    }
    const payload = JSON.parse(base64UrlDecode(payloadB64).toString('utf8'));
    if (String(payload.machineId || '').toUpperCase() !== String(machineId || '').toUpperCase()) {
      return { valid: false, reason: 'License is bound to a different device' };
    }
    if (payload.expiresAt && Date.now() > Date.parse(payload.expiresAt)) {
      return { valid: false, reason: `License expired on ${payload.expiresAt}` };
    }
    return { valid: true, payload };
  } catch {
    return { valid: false, reason: 'Unable to verify license key' };
  }
}
