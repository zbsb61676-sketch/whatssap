import express from 'express';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { createApp } from '../src/app.js';
import { initSocket } from '../src/core/socket.js';
import { OwnerAuthService } from '../src/services/auth.service.js';
import { WhatsAppService } from '../src/services/whatsapp.service.js';
import { DeviceVault, getHardwareMachineId } from './security/deviceVault.js';
import { verifyDeviceLicense } from './security/licenseGuard.js';

export async function startDesktopServer({ port = 0, dataDir } = {}) {
  const sessionsBaseDir = dataDir || process.env.WA_SESSIONS_BASE_DIR || process.cwd();
  fs.mkdirSync(sessionsBaseDir, { recursive: true });

  const machineId = getHardwareMachineId();
  const vaultDir = path.join(sessionsBaseDir, 'encrypted_vault');
  const vault = new DeviceVault({ vaultDir, machineId });

  const pubKeyCandidates = [
    path.join(__dirname, '..', 'security', 'publicKey.cjs'),
    path.join(__dirname, 'security', 'publicKey.cjs'),
  ];
  const pubKeyPath = pubKeyCandidates.find((p) => fs.existsSync(p));
  const publicKeyPem = pubKeyPath ? require(pubKeyPath) : '';

  const checkLicense = () => {
    try {
      const saved = vault.readEncryptedJson('license.enc', null);
      if (!saved?.token || !publicKeyPem) return { valid: false, payload: null };
      return verifyDeviceLicense(saved.token, { machineId, publicKeyPem });
    } catch {
      return { valid: false, payload: null };
    }
  };

  const authService = new OwnerAuthService({ sessionsBaseDir, sessionsDirName: 'wa_sessions' });
  const service = new WhatsAppService({ sessionsBaseDir, sessionsDirName: 'wa_sessions' });
  service.setQuotaResolver((tenantId) => authService.getQuotaForTenant(tenantId));

  const desktopHtmlCandidates = [
    path.join(__dirname, 'renderer', 'desktop-app.html'),
    path.join(__dirname, '..', 'renderer', 'desktop-app.html'),
  ];
  const desktopHtmlOverride = desktopHtmlCandidates.find((p) => fs.existsSync(p));

  const coreApp = createApp({
    service,
    authService,
    desktopHtmlOverride,
    frontendDistOverride: path.join(__dirname, 'frontend', 'dist'),
  });

  const rootApp = express();
  rootApp.use(express.json({ limit: '1mb' }));

  rootApp.get('/api/desktop/info', (_req, res) => {
    const lic = checkLicense();
    res.json({
      desktopMode: true,
      machineId,
      activated: Boolean(lic.valid),
      license: lic.valid ? lic.payload : null,
      vaultDir,
      dataDir: sessionsBaseDir,
      runtime: process.versions.electron ? 'electron' : 'node',
    });
  });

  rootApp.post('/api/desktop/activate', (req, res) => {
    if (!publicKeyPem) {
      return res.status(500).json({ valid: false, error: 'Public key missing in build. Run build:protected first.' });
    }
    const token = String(req.body?.token || '').trim();
    const check = verifyDeviceLicense(token, { machineId, publicKeyPem });
    if (!check.valid) {
      return res.status(400).json({ valid: false, error: check.reason || 'Invalid license key' });
    }
    vault.writeEncryptedJson('license.enc', { token, activatedAt: new Date().toISOString() });
    return res.json({ valid: true, payload: check.payload });
  });

  rootApp.post('/api/desktop/deactivate', (_req, res) => {
    const licPath = path.join(vaultDir, 'license.enc');
    if (fs.existsSync(licPath)) fs.unlinkSync(licPath);
    res.json({ ok: true });
  });

  rootApp.use(coreApp);

  const server = http.createServer(rootApp);
  initSocket(server, true, { authService });

  await new Promise((resolve) => server.listen(port, '127.0.0.1', resolve));
  await service.reconnectSavedSessions().catch(() => null);
  return { server, port: server.address().port, machineId, dataDir: sessionsBaseDir };
}
