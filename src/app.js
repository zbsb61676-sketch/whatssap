import fs from 'node:fs';
import path from 'node:path';
import cors from 'cors';
import express from 'express';
import { createAuthMiddleware } from './middleware/auth.middleware.js';
import { tenantMiddleware } from './middleware/tenant.middleware.js';
import { createWhatsAppRouter } from './routes/whatsapp.routes.js';
import { AUTH_COOKIE_NAME, ownerAuthService as defaultAuthService } from './services/auth.service.js';
import { whatsappService as defaultService } from './services/whatsapp.service.js';

function setAuthCookie(req, res, token) {
  const isHttps = Boolean(req.secure || req.headers['x-forwarded-proto'] === 'https');
  res.cookie(AUTH_COOKIE_NAME, token, {
    httpOnly: true,
    sameSite: 'lax',
    secure: isHttps,
    path: '/',
    maxAge: 7 * 24 * 60 * 60 * 1000,
  });
}

export const createApp = (options = {}) => {
  const service = options.service ?? defaultService;
  const authService = options.authService === undefined ? defaultAuthService : options.authService;
  const corsOrigin = options.corsOrigin ?? (process.env.CORS_ORIGIN || true);

  const app = express();
  app.set('trust proxy', 1);
  app.use(cors({ origin: corsOrigin, credentials: true }));
  app.use(express.json({ limit: '5mb' }));

  app.get('/api/health', (_req, res) => {
    res.json({ status: true, service: 'whatsapp-multi-tenant' });
  });

  // Owner authentication routes
  app.get('/api/auth/status', (req, res) => {
    if (!authService) {
      return res.json({
        status: true,
        data: { configured: true, authenticated: true, source: 'disabled' },
      });
    }
    return res.json({ status: true, data: authService.getPublicStatus(req) });
  });

  app.post('/api/auth/setup', (req, res, next) => {
    try {
      if (!authService) {
        return res.json({ status: true, data: { authenticated: true } });
      }
      const token = authService.setupPassword(req.body?.password);
      setAuthCookie(req, res, token);
      return res.json({ status: true, data: { authenticated: true, token } });
    } catch (error) {
      return next(error);
    }
  });

  app.post('/api/auth/login', (req, res) => {
    if (!authService) {
      return res.json({ status: true, data: { authenticated: true } });
    }
    if (!authService.isConfigured()) {
      return res.status(401).json({
        status: false,
        code: 'SETUP_REQUIRED',
        error: 'Owner password is not set yet. Complete first-time setup first.',
      });
    }
    if (!authService.verifyPassword(req.body?.password)) {
      return res.status(401).json({
        status: false,
        code: 'INVALID_PASSWORD',
        error: 'Incorrect owner password.',
      });
    }
    const token = authService.issueToken();
    setAuthCookie(req, res, token);
    return res.json({ status: true, data: { authenticated: true, token } });
  });

  app.post('/api/auth/logout', (_req, res) => {
    res.clearCookie(AUTH_COOKIE_NAME, { path: '/' });
    return res.json({ status: true, data: { authenticated: false } });
  });

  const requireOwner = createAuthMiddleware(authService);

  app.get('/api/sessions', requireOwner, (_req, res) => {
    res.json({ status: true, data: service.listSessions() });
  });

  app.use('/api/whatsapp', requireOwner, tenantMiddleware, createWhatsAppRouter(service));

  const frontendDist = path.join(process.cwd(), 'frontend', 'dist');
  if (fs.existsSync(frontendDist)) {
    app.use(express.static(frontendDist));
    app.get(/^\/(?!api|socket\.io).*/, (_req, res) => {
      res.sendFile(path.join(frontendDist, 'index.html'));
    });
  }

  // Centralized error handler
  app.use((err, _req, res, _next) => {
    const statusCode = err?.statusCode || 500;
    res.status(statusCode).json({
      status: false,
      error: err?.message || 'Internal server error',
    });
  });

  return app;
};
