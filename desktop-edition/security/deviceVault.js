import crypto from 'node:crypto';
import { execSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * Computes a stable hardware fingerprint for the current device.
 * On Windows, reads MachineGuid from the registry and combines it with CPU & MAC info.
 */
export function getHardwareMachineId() {
  let osGuid = '';
  if (process.platform === 'win32') {
    try {
      const out = execSync(
        'reg query "HKLM\\SOFTWARE\\Microsoft\\Cryptography" /v MachineGuid',
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }
      );
      const match = out.match(/MachineGuid\s+REG_SZ\s+([^\r\n]+)/i);
      if (match) osGuid = match[1].trim();
    } catch {
      // fallback below
    }
  } else if (process.platform === 'linux' && fs.existsSync('/etc/machine-id')) {
    try {
      osGuid = fs.readFileSync('/etc/machine-id', 'utf8').trim();
    } catch {
      // fallback below
    }
  }

  const cpus = os.cpus();
  const cpuSig = cpus?.[0]?.model || 'unknown-cpu';
  const macs = Object.values(os.networkInterfaces() || {})
    .flat()
    .filter((n) => n && !n.internal && n.mac && n.mac !== '00:00:00:00:00:00')
    .map((n) => n.mac)
    .sort()
    .slice(0, 3)
    .join(',');

  const raw = [process.platform, os.arch(), os.hostname(), cpuSig, osGuid, macs].join('|');
  const digest = crypto.createHash('sha256').update(raw).digest('hex').toUpperCase();
  return `${digest.slice(0, 8)}-${digest.slice(8, 16)}-${digest.slice(16, 24)}-${digest.slice(24, 32)}`;
}

/**
 * AES-256-GCM encrypted local vault bound to the current device's hardware fingerprint.
 * Files encrypted on one machine cannot be decrypted if copied to another machine.
 */
export class DeviceVault {
  constructor({ vaultDir, machineId = getHardwareMachineId(), appSalt = 'wa-studio-desktop-v1' } = {}) {
    this.vaultDir = vaultDir;
    this.machineId = machineId;
    this.key = crypto.scryptSync(machineId, appSalt, 32);
  }

  encryptBuffer(plainBuffer) {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', this.key, iv);
    const enc = Buffer.concat([cipher.update(plainBuffer), cipher.final()]);
    const tag = cipher.getAuthTag();
    return Buffer.concat([Buffer.from('WADV1'), iv, tag, enc]);
  }

  decryptBuffer(packedBuffer) {
    const buf = Buffer.isBuffer(packedBuffer) ? packedBuffer : Buffer.from(packedBuffer);
    if (buf.length < 33 || buf.subarray(0, 5).toString('ascii') !== 'WADV1') {
      throw new Error('Invalid or corrupted encrypted vault file');
    }
    const iv = buf.subarray(5, 17);
    const tag = buf.subarray(17, 33);
    const ciphertext = buf.subarray(33);
    const decipher = crypto.createDecipheriv('aes-256-gcm', this.key, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  }

  writeEncryptedJson(fileName, data) {
    fs.mkdirSync(this.vaultDir, { recursive: true });
    const jsonBuf = Buffer.from(JSON.stringify(data), 'utf8');
    const enc = this.encryptBuffer(jsonBuf);
    fs.writeFileSync(path.join(this.vaultDir, fileName), enc);
  }

  readEncryptedJson(fileName, fallback = null) {
    const full = path.join(this.vaultDir, fileName);
    if (!fs.existsSync(full)) return fallback;
    const raw = fs.readFileSync(full);
    const dec = this.decryptBuffer(raw);
    return JSON.parse(dec.toString('utf8'));
  }
}
