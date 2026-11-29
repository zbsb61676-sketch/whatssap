import { sanitizeTenantId } from '../services/whatsapp.helpers.js';

/**
 * Resolves and validates `req.tenantId` from the incoming request.
 * In production, replace or integrate with your JWT / session auth middleware.
 */
export const tenantMiddleware = (req, res, next) => {
  const rawTenantId = req.headers['x-tenant-id'] ?? req.query?.tenantId;

  if (!rawTenantId) {
    return res.status(401).json({
      status: false,
      error: 'Missing tenant identifier. Provide the x-tenant-id header.',
    });
  }

  try {
    req.tenantId = sanitizeTenantId(rawTenantId);
    return next();
  } catch (error) {
    return res.status(error.statusCode || 400).json({
      status: false,
      error: error.message,
    });
  }
};
