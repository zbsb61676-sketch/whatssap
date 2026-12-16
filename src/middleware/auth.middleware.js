import { ownerAuthService as defaultAuthService } from '../services/auth.service.js';

/**
 * Blocks any unauthenticated request to protected WhatsApp/Session APIs and attaches `req.user`.
 */
export const createAuthMiddleware = (authService = defaultAuthService) => (req, res, next) => {
  if (!authService) {
    req.user = { id: 'owner', username: 'admin', role: 'admin' };
    return next();
  }

  if (!authService.isConfigured()) {
    return res.status(401).json({
      status: false,
      code: 'SETUP_REQUIRED',
      error: 'Owner password is not set yet. Complete first-time setup first.',
    });
  }

  const user = authService.resolveRequestUser(req);
  if (!user) {
    return res.status(401).json({
      status: false,
      code: 'UNAUTHORIZED',
      error: 'Authentication required. Please sign in to access this workspace.',
    });
  }

  req.user = user;
  return next();
};

/**
 * Requires an authenticated administrator (`role === 'admin'`).
 */
export const createAdminMiddleware = () => (req, res, next) => {
  if (!req.user || req.user.role !== 'admin') {
    return res.status(403).json({
      status: false,
      code: 'ADMIN_REQUIRED',
      error: 'Administrator permission is required for this action.',
    });
  }
  return next();
};

/**
 * Requires an active plan entitlement (`campaigns`, `workflows`, or `developerApi`).
 */
export const createPlanFeatureMiddleware = (featureKey, requiredPlanLabel = 'a higher plan') => (req, res, next) => {
  if (!req.user || req.user.role === 'admin' || !req.user.planFeatures) {
    return next();
  }
  if (req.user.planFeatures[featureKey] === true) {
    return next();
  }
  return res.status(403).json({
    status: false,
    code: 'PLAN_UPGRADE_REQUIRED',
    feature: featureKey,
    error: `Upgrade to ${requiredPlanLabel} to unlock this feature.`,
  });
};
