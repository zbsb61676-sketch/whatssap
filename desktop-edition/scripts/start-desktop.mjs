import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const desktopRoot = path.resolve(__dirname, '..');
const require = createRequire(import.meta.url);

const dataDir = path.join(
  process.env.APPDATA || os.homedir(),
  'WhatsAppAIStudioDesktop',
  'wa_vault_data'
);
fs.mkdirSync(dataDir, { recursive: true });

const jscNodePath = path.join(desktopRoot, 'dist-protected', 'backend.node.jsc');
const cjsPath = path.join(desktopRoot, 'dist-protected', 'backend.cjs');

let mod;
if (fs.existsSync(jscNodePath)) {
  require('bytenode');
  mod = require(jscNodePath);
} else if (fs.existsSync(cjsPath)) {
  mod = require(cjsPath);
} else {
  mod = await import('../backend-entry.js');
}

const { port, server } = await mod.startDesktopServer({ port: 0, dataDir });
const url = `http://127.0.0.1:${port}/`;
console.log(`\n[WhatsApp AI Studio · Desktop Workstation]`);
console.log(`Local Encrypted Server : ${url}`);
console.log(`Encrypted Vault Folder : ${dataDir}\n`);

function openDesktopWindow(targetUrl) {
  const candidates = [
    path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Google', 'Chrome', 'Application', 'chrome.exe'),
    path.join(process.env.LOCALAPPDATA || '', 'Google', 'Chrome', 'Application', 'chrome.exe'),
  ].filter((p) => p && fs.existsSync(p));

  if (candidates.length > 0) {
    const child = spawn(candidates[0], [`--app=${targetUrl}`, '--window-size=1360,880'], {
      detached: true,
      stdio: 'ignore',
    });
    child.unref();
    return;
  }

  // Fallback to default OS browser
  spawn('cmd', ['/c', 'start', '', targetUrl], { detached: true, stdio: 'ignore' }).unref();
}

if (process.env.WA_NO_BROWSER !== '1') {
  openDesktopWindow(url);
}

process.on('SIGINT', () => {
  server.close(() => process.exit(0));
});
