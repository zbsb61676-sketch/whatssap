const { app, BrowserWindow, clipboard, ipcMain, Menu, Tray } = require('electron');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');

let mainWindow = null;
let tray = null;
let isQuitting = false;
let localPort = null;

function findFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
    srv.on('error', reject);
  });
}

async function loadSecurityModules() {
  const { DeviceVault, getHardwareMachineId } = await import('../security/deviceVault.js');
  const { verifyDeviceLicense } = await import('../security/licenseGuard.js');
  const pubPath = path.join(__dirname, '..', 'security', 'publicKey.cjs');
  const publicKeyPem = fs.existsSync(pubPath) ? require(pubPath) : '';
  return { DeviceVault, getHardwareMachineId, verifyDeviceLicense, publicKeyPem };
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1320,
    height: 860,
    minWidth: 960,
    minHeight: 640,
    title: 'WhatsApp AI Studio · Desktop Edition',
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  mainWindow.on('close', (e) => {
    if (!isQuitting && tray) {
      e.preventDefault();
      mainWindow.hide();
    }
  });
}

function createTray() {
  if (tray) return;
  tray = new Tray(path.join(__dirname, '..', 'renderer', 'tray-empty.png'));
  const menu = Menu.buildFromTemplate([
    { label: 'Open WhatsApp AI Studio', click: () => mainWindow?.show() },
    { type: 'separator' },
    {
      label: 'Quit (Disconnects Local Engine)',
      click: () => {
        isQuitting = true;
        app.quit();
      },
    },
  ]);
  tray.setToolTip('WhatsApp AI Studio (Running Locally)');
  tray.setContextMenu(menu);
  tray.on('double-click', () => mainWindow?.show());
}

async function startLocalEngine() {
  const userDataDir = app.getPath('userData');
  const dataDir = path.join(userDataDir, 'wa_vault_data');
  fs.mkdirSync(dataDir, { recursive: true });

  localPort = await findFreePort();
  process.env.PORT = String(localPort);
  process.env.WA_SESSIONS_BASE_DIR = dataDir;
  process.env.CORS_ORIGIN = `http://127.0.0.1:${localPort}`;
  process.env.WA_DESKTOP_MODE = '1';

  const protectedJsc = path.join(__dirname, '..', 'dist-protected', 'backend.jsc');
  const protectedJs = path.join(__dirname, '..', 'dist-protected', 'backend.cjs');

  if (fs.existsSync(protectedJsc)) {
    require('bytenode');
    const mod = require(protectedJsc);
    if (typeof mod.startDesktopServer === 'function') {
      await mod.startDesktopServer({ port: localPort, dataDir });
    }
  } else if (fs.existsSync(protectedJs)) {
    const mod = require(protectedJs);
    if (typeof mod.startDesktopServer === 'function') {
      await mod.startDesktopServer({ port: localPort, dataDir });
    }
  } else {
    throw new Error('Protected backend bundle not found. Run npm run build:protected first.');
  }

  await mainWindow.loadURL(`http://127.0.0.1:${localPort}/`);
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.show();
      mainWindow.focus();
    }
  });

  app.whenReady().then(async () => {
    const { DeviceVault, getHardwareMachineId, verifyDeviceLicense, publicKeyPem } = await loadSecurityModules();
    const machineId = getHardwareMachineId();
    const vaultDir = path.join(app.getPath('userData'), 'encrypted_vault');
    const vault = new DeviceVault({ vaultDir, machineId });

    createWindow();

    const checkSavedLicense = () => {
      try {
        const saved = vault.readEncryptedJson('license.enc', null);
        if (!saved?.token || !publicKeyPem) return { valid: false, reason: '' };
        return verifyDeviceLicense(saved.token, { machineId, publicKeyPem });
      } catch (err) {
        return { valid: false, reason: err?.message || 'Vault decryption failed' };
      }
    };

    ipcMain.handle('clipboard:write', (_e, text) => {
      clipboard.writeText(String(text || ''));
      return true;
    });

    ipcMain.handle('license:machine-info', () => {
      const status = checkSavedLicense();
      return { machineId, lastError: status.valid ? '' : status.reason || '' };
    });

    ipcMain.handle('license:activate', async (_e, token) => {
      if (!publicKeyPem) {
        return { valid: false, reason: 'Public key missing in build. Run build:protected first.' };
      }
      const check = verifyDeviceLicense(token, { machineId, publicKeyPem });
      if (!check.valid) return check;
      vault.writeEncryptedJson('license.enc', { token: String(token).trim(), activatedAt: new Date().toISOString() });
      try {
        await startLocalEngine();
        return { valid: true, payload: check.payload };
      } catch (err) {
        return { valid: false, reason: `Engine failed to start: ${err?.message || err}` };
      }
    });

    const initial = checkSavedLicense();
    if (initial.valid) {
      try {
        await startLocalEngine();
      } catch (err) {
        await mainWindow.loadFile(path.join(__dirname, '..', 'renderer', 'license.html'));
        mainWindow.webContents.once('did-finish-load', () => {
          mainWindow.webContents.executeJavaScript(
            `document.getElementById('err').textContent = ${JSON.stringify(`Engine failed to start: ${err?.message || err}`)};`
          );
        });
      }
    } else {
      await mainWindow.loadFile(path.join(__dirname, '..', 'renderer', 'license.html'));
    }
  });
}
