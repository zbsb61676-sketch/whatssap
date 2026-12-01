import fs from 'node:fs';
import path from 'node:path';
import cors from 'cors';
import express from 'express';
import { createAdminMiddleware, createAuthMiddleware } from './middleware/auth.middleware.js';
import { createTenantMiddleware } from './middleware/tenant.middleware.js';
import { createWhatsAppRouter } from './routes/whatsapp.routes.js';
import { AUTH_COOKIE_NAME, ownerAuthService as defaultAuthService } from './services/auth.service.js';
import { sanitizeTenantId, ValidationError } from './services/whatsapp.helpers.js';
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

function createAuthRateLimiter({ windowMs = 10 * 60 * 1000, maxAttempts = 40 } = {}) {
  const buckets = new Map();
  return (req, res, next) => {
    const ip = req.ip || req.socket?.remoteAddress || 'unknown';
    const now = Date.now();
    if (buckets.size > 2000) {
      for (const [k, v] of buckets.entries()) {
        if (now >= v.resetAt) buckets.delete(k);
      }
    }
    let entry = buckets.get(ip);
    if (!entry || now >= entry.resetAt) {
      entry = { count: 0, resetAt: now + windowMs };
      buckets.set(ip, entry);
    }
    entry.count += 1;
    if (entry.count > maxAttempts) {
      return res.status(429).json({
        status: false,
        code: 'RATE_LIMITED',
        error: 'Too many authentication attempts. Please wait a few minutes and try again.',
      });
    }
    return next();
  };
}

export const createApp = (options = {}) => {
  const service = options.service ?? defaultService;
  const authService = options.authService === undefined ? defaultAuthService : options.authService;
  const corsOrigin = options.corsOrigin ?? (process.env.CORS_ORIGIN || true);

  if (authService && typeof service?.setQuotaResolver === 'function') {
    service.setQuotaResolver((tenantId) => authService.getQuotaForTenant(tenantId));
  }

  const app = express();
  app.set('trust proxy', 1);
  app.use(cors({ origin: corsOrigin, credentials: true }));
  app.use(express.json({ limit: '5mb' }));

  const authRateLimit = options.disableAuthRateLimit
    ? (_req, _res, next) => next()
    : createAuthRateLimiter({ maxAttempts: options.authRateLimitMax ?? 40 });

  app.get('/api/health', (_req, res) => {
    res.json({
      status: true,
      service: 'whatsapp-multi-tenant',
      uptimeSec: Math.round(process.uptime()),
      postgresAuth: Boolean(service?.pgAuthPool),
    });
  });

  app.get('/api/plans', (_req, res) => {
    res.json({
      status: true,
      data: authService ? authService.listPlans() : [],
    });
  });

  // Authentication & registration routes
  app.get('/api/auth/status', (req, res) => {
    if (!authService) {
      return res.json({
        status: true,
        data: {
          configured: true,
          authenticated: true,
          source: 'disabled',
          signupEnabled: false,
          user: { id: 'owner', username: 'admin', displayName: 'Owner Admin', role: 'admin' },
        },
      });
    }
    return res.json({ status: true, data: authService.getPublicStatus(req) });
  });

  app.post('/api/auth/setup', authRateLimit, (req, res, next) => {
    try {
      if (!authService) {
        return res.json({ status: true, data: { authenticated: true } });
      }
      const token = authService.setupPassword(req.body?.password);
      setAuthCookie(req, res, token);
      return res.json({
        status: true,
        data: {
          authenticated: true,
          token,
          user: authService.toPublicUser({ id: 'owner' }),
        },
      });
    } catch (error) {
      return next(error);
    }
  });

  app.post('/api/auth/register', authRateLimit, (req, res, next) => {
    try {
      if (!authService) {
        throw new ValidationError('User registration is unavailable when auth is disabled.', 400);
      }
      const { user, defaultTenantId, token } = authService.registerUser(req.body ?? {});
      setAuthCookie(req, res, token);
      return res.status(201).json({
        status: true,
        data: { authenticated: true, token, user, defaultTenantId },
      });
    } catch (error) {
      return next(error);
    }
  });

  app.post('/api/auth/login', authRateLimit, (req, res) => {
    if (!authService) {
      return res.json({ status: true, data: { authenticated: true } });
    }
    try {
      const { user, token } = authService.loginUser(req.body ?? {});
      setAuthCookie(req, res, token);
      return res.json({ status: true, data: { authenticated: true, token, user } });
    } catch (error) {
      return res.status(error?.statusCode || 401).json({
        status: false,
        code: error?.code || 'INVALID_CREDENTIALS',
        error: error?.message || 'Incorrect login credentials.',
      });
    }
  });

  app.post('/api/auth/logout', (_req, res) => {
    res.clearCookie(AUTH_COOKIE_NAME, { path: '/' });
    return res.json({ status: true, data: { authenticated: false } });
  });

  const requireAuth = createAuthMiddleware(authService);
  const requireAdmin = createAdminMiddleware();
  const tenantGuard = createTenantMiddleware(authService);

  app.post('/api/billing/request-plan', requireAuth, (req, res, next) => {
    try {
      if (!authService) throw new ValidationError('Billing is unavailable when auth is disabled.', 400);
      const result = authService.requestPlanUpgrade(req.user, req.body ?? {});
      service?.alerts?.recordAlert?.({
        type: 'plan_request',
        severity: 'info',
        userId: req.user.id,
        message: `@${req.user.username} requested ${result.planRequest.planName} (${result.planRequest.billingCycle})${result.planRequest.note ? `: "${result.planRequest.note}"` : ''}`,
      });
      return res.json({ status: true, data: result });
    } catch (error) {
      return next(error);
    }
  });

  // Scoped tenant / workspace listing (only caller's workspaces for regular users; full fleet for admin)
  app.get('/api/sessions', requireAuth, (req, res) => {
    const rawList = service.listSessions();
    const byId = new Map(rawList.map((item) => [item.tenantId, item]));

    if (authService) {
      const visibleOwned =
        req.user.role === 'admin'
          ? Object.keys(authService.ensureStateShape().tenantOwners || {})
          : authService.listOwnedTenantIds(req.user);

      for (const tid of visibleOwned) {
        if (!byId.has(tid)) {
          const status = service.getStatus(tid);
          byId.set(tid, {
            tenantId: tid,
            status: status.status,
            phoneNumber: status.phoneNumber,
            name: status.name,
            aiEnabled: status.ai?.enabled ?? false,
            hasApiKey: status.ai?.hasApiKey ?? false,
            dailySent: status.pacing?.dailySent ?? 0,
            dailyCap: status.pacing?.dailyCap ?? 200,
            dailyImages: status.pacing?.dailyImages ?? 0,
            dailyImageCap: status.pacing?.dailyImageCap ?? 20,
          });
        }
      }
    }

    const enriched = [];
    for (const item of byId.values()) {
      if (authService && !authService.canAccessTenant(req.user, item.tenantId)) {
        continue;
      }
      enriched.push({
        ...item,
        ownerId: authService ? authService.getTenantOwnerId(item.tenantId) : 'owner',
        label: authService ? authService.getTenantLabel(item.tenantId) || item.tenantId : item.tenantId,
      });
    }

    enriched.sort((a, b) => a.tenantId.localeCompare(b.tenantId));
    res.json({ status: true, data: enriched });
  });

  // Self-service Workspace Management (Create, Rename, Delete)
  app.post('/api/tenants', requireAuth, (req, res, next) => {
    try {
      if (!authService) {
        const cleanId = sanitizeTenantId(req.body?.tenantId || `ws_${Date.now()}`);
        return res.status(201).json({ status: true, data: { tenantId: cleanId, label: cleanId, ownerId: 'owner' } });
      }
      const created = authService.createWorkspaceForUser(req.user, req.body ?? {});
      return res.status(201).json({ status: true, data: created });
    } catch (error) {
      return next(error);
    }
  });

  app.patch('/api/tenants/:tenantId', requireAuth, (req, res, next) => {
    try {
      const cleanId = sanitizeTenantId(req.params.tenantId);
      if (!authService) {
        return res.json({ status: true, data: { tenantId: cleanId, label: String(req.body?.label || cleanId) } });
      }
      const updated = authService.renameWorkspaceForUser(req.user, cleanId, req.body?.label);
      return res.json({ status: true, data: updated });
    } catch (error) {
      return next(error);
    }
  });

  app.delete('/api/tenants/:tenantId', requireAuth, async (req, res, next) => {
    try {
      const cleanId = sanitizeTenantId(req.params.tenantId);
      if (authService) {
        if (!authService.canAccessTenant(req.user, cleanId)) {
          return res.status(403).json({ status: false, error: 'You do not have permission to delete this workspace.' });
        }
        const owned = authService.listOwnedTenantIds(req.user);
        if (req.user.role !== 'admin' && owned.length <= 1 && owned.includes(cleanId)) {
          return res.status(400).json({
            status: false,
            error: 'Cannot delete your only remaining workspace. Create another workspace first.',
          });
        }
        authService.deleteWorkspaceOwnership(cleanId);
      }

      const deleted = await service.deleteTenant(cleanId);
      return res.json({ status: true, data: deleted });
    } catch (error) {
      return next(error);
    }
  });

  // Administrator User Management & Quota Routes
  app.get('/api/admin/users', requireAuth, requireAdmin, (_req, res) => {
    if (!authService) {
      return res.json({ status: true, data: { signupEnabled: false, users: [], activeSessions: 0 } });
    }
    const fleet = service.listSessions();
    const fleetById = new Map(fleet.map((s) => [s.tenantId, s]));
    const users = authService.listUsers().map((u) => {
      let dailySent = 0;
      let dailyImages = 0;
      let connectedCount = 0;
      const workspaces = u.workspaces.map((ws) => {
        const s = fleetById.get(ws.tenantId);
        if (s) {
          dailySent += s.dailySent || 0;
          dailyImages += s.dailyImages || 0;
          if (s.status === 'CONNECTED') connectedCount += 1;
        }
        return {
          ...ws,
          status: s?.status || 'DISCONNECTED',
          phoneNumber: s?.phoneNumber || null,
          dailySent: s?.dailySent || 0,
        };
      });
      return {
        ...u,
        workspaces,
        connectedCount,
        dailySent,
        dailyImages,
      };
    });

    const activeSessions = fleet.filter((s) => s.status === 'CONNECTED').length;
    res.json({
      status: true,
      data: {
        signupEnabled: authService.isSignupEnabled(),
        maxActiveSessions: service.maxActiveSessions,
        totalWorkspaces: fleet.length,
        activeSessions,
        users,
      },
    });
  });

  app.post('/api/admin/users', requireAuth, requireAdmin, (req, res, next) => {
    try {
      if (!authService) throw new ValidationError('Auth service disabled', 400);
      const { username, password, displayName, planId, maxTenants, dailyMessageCap, dailyImageCap, allowSharedAiKey } =
        req.body ?? {};
      const created = authService.adminCreateUser({
        username,
        password,
        displayName,
        quotas: { planId, maxTenants, dailyMessageCap, dailyImageCap, allowSharedAiKey },
      });
      return res.status(201).json({ status: true, data: created });
    } catch (error) {
      return next(error);
    }
  });

  app.patch('/api/admin/users/:userId', requireAuth, requireAdmin, async (req, res, next) => {
    try {
      if (!authService) throw new ValidationError('Auth service disabled', 400);
      const updated = authService.adminUpdateUser(req.params.userId, req.body ?? {});
      if (updated.suspended) {
        const ownedIds = authService.listOwnedTenantIds(updated);
        for (const tid of ownedIds) {
          await service.disconnect(tid, false).catch(() => {});
        }
      }
      return res.json({ status: true, data: updated });
    } catch (error) {
      return next(error);
    }
  });

  app.delete('/api/admin/users/:userId', requireAuth, requireAdmin, async (req, res, next) => {
    try {
      if (!authService) throw new ValidationError('Auth service disabled', 400);
      const result = authService.adminDeleteUser(req.params.userId);
      for (const tid of result.removedTenantIds) {
        await service.deleteTenant(tid).catch(() => {});
      }
      return res.json({ status: true, data: result });
    } catch (error) {
      return next(error);
    }
  });

  app.patch('/api/admin/settings', requireAuth, requireAdmin, (req, res, next) => {
    try {
      if (!authService) throw new ValidationError('Auth service disabled', 400);
      if (typeof req.body?.signupEnabled === 'boolean') {
        const updated = authService.setSignupEnabled(req.body.signupEnabled);
        return res.json({ status: true, data: updated });
      }
      return res.json({ status: true, data: { signupEnabled: authService.isSignupEnabled() } });
    } catch (error) {
      return next(error);
    }
  });

  app.get('/api/admin/alerts', requireAuth, requireAdmin, (_req, res) => {
    const alerts = service?.alerts?.listAlerts?.(40) ?? [];
    res.json({
      status: true,
      data: {
        alerts,
        runtime: {
          uptimeSec: Math.round(process.uptime()),
          memoryRssMb: Math.round(process.memoryUsage().rss / 1048576),
          postgresAuth: Boolean(service?.pgAuthPool),
          keepAliveConfigured: Boolean(String(process.env.KEEP_ALIVE_URL || '').trim()),
        },
      },
    });
  });

  app.delete('/api/admin/alerts', requireAuth, requireAdmin, (_req, res) => {
    res.json({ status: true, data: service?.alerts?.clearAlerts?.() ?? { cleared: true } });
  });

  app.use('/api/whatsapp', requireAuth, tenantGuard, createWhatsAppRouter(service));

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
