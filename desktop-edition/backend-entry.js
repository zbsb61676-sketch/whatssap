import http from 'node:http';
import path from 'node:path';
import { createApp } from '../src/app.js';
import { initSocket } from '../src/core/socket.js';
import { OwnerAuthService } from '../src/services/auth.service.js';
import { WhatsAppService } from '../src/services/whatsapp.service.js';

export async function startDesktopServer({ port = 0, dataDir } = {}) {
  const sessionsBaseDir = dataDir || process.env.WA_SESSIONS_BASE_DIR || process.cwd();
  const authService = new OwnerAuthService({ sessionsBaseDir, sessionsDirName: 'wa_sessions' });
  const service = new WhatsAppService({ sessionsBaseDir, sessionsDirName: 'wa_sessions' });
  service.setQuotaResolver((tenantId) => authService.getQuotaForTenant(tenantId));

  const app = createApp({
    service,
    authService,
    frontendDistOverride: path.join(__dirname, 'frontend', 'dist'),
  });
  const server = http.createServer(app);
  initSocket(server, true, { authService });

  await new Promise((resolve) => server.listen(port, '127.0.0.1', resolve));
  await service.reconnectSavedSessions().catch(() => null);
  return { server, port: server.address().port };
}
