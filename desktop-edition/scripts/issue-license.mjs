import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { signDeviceLicense } from '../security/licenseGuard.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const privKeyPath = path.resolve(__dirname, '..', '.keys', 'private.pem');

function argVal(flag, fallback = '') {
  const idx = process.argv.indexOf(flag);
  return idx !== -1 && process.argv[idx + 1] ? process.argv[idx + 1] : fallback;
}

const machineId = argVal('--machine');
const customerName = argVal('--name', 'Licensed Customer');
const plan = argVal('--plan', 'pro');
const days = Number(argVal('--days', '365'));

if (!machineId) {
  console.error('Usage: node desktop-edition/scripts/issue-license.mjs --machine <DEVICE-ID> [--name "Name"] [--plan pro] [--days 365]');
  process.exit(1);
}

if (!fs.existsSync(privKeyPath)) {
  console.error('Private key not found at desktop-edition/.keys/private.pem. Run "npm run build:protected" first.');
  process.exit(1);
}

const privateKeyPem = fs.readFileSync(privKeyPath, 'utf8');
const expiresAt = days > 0 ? new Date(Date.now() + days * 86400000).toISOString() : null;
const token = signDeviceLicense({ machineId, customerName, plan, expiresAt, privateKeyPem });

console.log('\n=== HARDWARE-LOCKED LICENSE KEY ===');
console.log(`Device ID : ${machineId}`);
console.log(`Customer  : ${customerName} (${plan})`);
console.log(`Expires   : ${expiresAt || 'Never'}`);
console.log(`\n${token}\n`);
