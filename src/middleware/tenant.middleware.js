import { sanitizeTenantId } from '../services/whatsapp.helpers.js';

/**
 * Factory resolving `req.tenantId` and strictly verifying tenant ownership when `authService` is enabled.
 */
export const createTenantMiddleware = (authService = null) => (req, res, next) => {
  const rawTenantId = req.headers['x-tenant-id'] ?? req.query?.tenantId;

  if (!rawTenantId) {
    return res.status(401).json({
      status: false,
      error: 'Missing tenant identifier. Provide the x-tenant-id header.',
    });
  }

  try {
    const cleanTenantId = sanitizeTenantId(rawTenantId);
    if (authService && req.user && !authService.canAccessTenant(req.user, cleanTenantId)) {
      return res.status(403).json({
        status: false,
        code: 'FORBIDDEN_TENANT',
        error: 'You do not have access to this workspace.',
      });
    }
    req.tenantId = cleanTenantId;
    return next();
  } catch (error) {
    return res.status(error.statusCode || 400).json({
      status: false,
      error: error.message,
    });
  }
};

export const tenantMiddleware = createTenantMiddleware(null);
