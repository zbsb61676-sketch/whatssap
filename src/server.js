import './core/env.js';
import http from 'node:http';
import { createApp } from './app.js';
import { closeSocket, initSocket } from './core/socket.js';
import { ownerAuthService } from './services/auth.service.js';
import { sessionSyncStore } from './services/session.sync.js';
import { whatsappService } from './services/whatsapp.service.js';

const PORT = Number(process.env.PORT ?? 3001);
const HOST = process.env.HOST || '0.0.0.0';
const CORS_ORIGIN = process.env.CORS_ORIGIN || true;

const syncResult = await sessionSyncStore.initAndRestore();
if (syncResult.enabled) {
  console.log(`[SessionSync] Restored ${syncResult.restored} state file(s) from DATABASE_URL`);
}

whatsappService.setQuotaResolver((tenantId) => ownerAuthService.getQuotaForTenant(tenantId));

const app = createApp({
  service: whatsappService,
  authService: ownerAuthService,
  corsOrigin: CORS_ORIGIN,
});
const httpServer = http.createServer(app);

initSocket(httpServer, CORS_ORIGIN, { authService: ownerAuthService });

httpServer.listen(PORT, HOST, async () => {
  console.log(`[WhatsApp Gateway] Listening on http://${HOST}:${PORT}`);
  const reconnected = await whatsappService.reconnectSavedSessions();
  if (reconnected.length > 0) {
    console.log(`[WhatsApp Gateway] Auto-reconnecting saved sessions: ${reconnected.join(', ')}`);
  }

  const keepAliveUrl = String(process.env.KEEP_ALIVE_URL || '').trim();
  if (keepAliveUrl) {
    const pingTimer = setInterval(() => {
      fetch(keepAliveUrl).catch(() => {});
    }, 14 * 60 * 1000);
    if (typeof pingTimer.unref === 'function') pingTimer.unref();
    console.log(`[KeepAlive] Self-ping scheduled every 14m -> ${keepAliveUrl}`);
  }

  const expiryTimer = setInterval(() => {
    const expiring = [
      ...ownerAuthService.checkExpiringPlans(),
      ...ownerAuthService.checkExpiringTrials(),
    ];
    if (expiring.length > 0) {
      whatsappService.notifyExpiringPlanUsers(expiring).catch(() => {});
    }
  }, 30 * 60 * 1000);
  if (typeof expiryTimer.unref === 'function') expiryTimer.unref();
});

const handleShutdown = async () => {
  console.log('[WhatsApp Gateway] Shutting down...');
  await whatsappService.shutdown();
  await sessionSyncStore.flushAndClose();
  await closeSocket();
  httpServer.close(() => process.exit(0));
};

process.on('SIGINT', handleShutdown);
process.on('SIGTERM', handleShutdown);
