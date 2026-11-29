import { ownerAuthService as defaultAuthService } from '../services/auth.service.js';

/**
 * Blocks any unauthenticated request to protected WhatsApp/Session APIs.
 */
export const createAuthMiddleware = (authService = defaultAuthService) => (req, res, next) => {
  if (!authService) return next();

  if (!authService.isConfigured()) {
    return res.status(401).json({
      status: false,
      code: 'SETUP_REQUIRED',
      error: 'Owner password is not set yet. Complete first-time setup first.',
    });
  }

  if (!authService.isRequestAuthenticated(req)) {
    return res.status(401).json({
      status: false,
      code: 'UNAUTHORIZED',
      error: 'Authentication required. Please sign in with your owner password.',
    });
  }

  return next();
};
