import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { generateLicenseKeyPair } from '../security/licenseGuard.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const desktopRoot = path.resolve(__dirname, '..');
const repoRoot = path.resolve(desktopRoot, '..');
const keysDir = path.join(desktopRoot, '.keys');
const privKeyPath = path.join(keysDir, 'private.pem');
const pubKeyJsPath = path.join(desktopRoot, 'security', 'publicKey.cjs');
const outDir = path.join(desktopRoot, 'dist-protected');

// 1. Ensure Ed25519 keypair exists (private key stays ONLY on your build machine)
if (!fs.existsSync(privKeyPath) || !fs.existsSync(pubKeyJsPath)) {
  fs.mkdirSync(keysDir, { recursive: true });
  const { publicKeyPem, privateKeyPem } = generateLicenseKeyPair();
  fs.writeFileSync(privKeyPath, privateKeyPem, { encoding: 'utf8', mode: 0o600 });
  fs.writeFileSync(pubKeyJsPath, `module.exports = ${JSON.stringify(publicKeyPem)};\n`, 'utf8');
  console.log('Generated new Ed25519 license keypair in desktop-edition/.keys/private.pem');
}

// 2. Bundle backend-entry.js with esbuild (minified)
fs.mkdirSync(outDir, { recursive: true });
const bundlePath = path.join(outDir, 'backend.cjs');
const { build } = await import('esbuild');
await build({
  entryPoints: [path.join(desktopRoot, 'backend-entry.js')],
  bundle: true,
  platform: 'node',
  target: 'node20',
  format: 'cjs',
  minify: true,
  outfile: bundlePath,
  external: [
    'electron',
    'bytenode',
    'pg',
    'sharp',
    '@whiskeysockets/baileys',
    'qrcode',
    'pdfkit',
    'mammoth',
    'xlsx',
  ],
});
console.log('Bundled minified backend:', bundlePath);

// 3. Compile bundle to V8 binary bytecode (.jsc) via bytenode (when available)
try {
  const bytenode = (await import('bytenode')).default;
  const jscPath = path.join(outDir, 'backend.jsc');
  await bytenode.compileFile({ filename: bundlePath, output: jscPath });
  fs.unlinkSync(bundlePath);
  console.log('Compiled V8 bytecode (source removed):', jscPath);
} catch (err) {
  console.warn('bytenode not run (keeping minified backend.cjs):', err?.message || err);
}

// 4. Copy built frontend/dist into dist-protected/frontend/dist
const srcFrontend = path.join(repoRoot, 'frontend', 'dist');
const dstFrontend = path.join(outDir, 'frontend', 'dist');
if (fs.existsSync(srcFrontend)) {
  fs.rmSync(dstFrontend, { recursive: true, force: true });
  fs.cpSync(srcFrontend, dstFrontend, { recursive: true });
  console.log('Copied frontend/dist ->', dstFrontend);
} else {
  console.warn('frontend/dist not found; run npm run build:frontend in repo root first.');
}
