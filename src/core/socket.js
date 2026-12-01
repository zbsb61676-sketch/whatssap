import { Server } from 'socket.io';
import { extractAuthTokenFromHeaders } from '../services/auth.service.js';
import { sanitizeTenantId } from '../services/whatsapp.helpers.js';

let io = null;

/**
 * Initialize Socket.IO server and bind per-tenant room handlers.
 * Each tenant joins a private room (`tenant:<tenantId>`) authorized per user account.
 */
export const initSocket = (httpServer, corsOrigin = true, options = {}) => {
  const authService = options.authService ?? null;

  io = new Server(httpServer, {
    cors: {
      origin: corsOrigin,
      credentials: true,
    },
  });

  if (authService) {
    io.use((socket, next) => {
      if (!authService.isConfigured()) {
        return next(new Error('SETUP_REQUIRED'));
      }
      const token =
        socket.handshake.auth?.token || extractAuthTokenFromHeaders(socket.handshake.headers);
      const user = authService.verifyTokenData(token);
      if (!user) {
        return next(new Error('UNAUTHORIZED'));
      }
      socket.data.user = user;
      return next();
    });
  }

  io.on('connection', (socket) => {
    if (socket.data?.user?.role === 'admin') {
      socket.join('admin:alerts');
    }

    socket.on('join:tenant', (tenantId) => {
      try {
        const cleanTenantId = sanitizeTenantId(tenantId);
        if (authService && !authService.canAccessTenant(socket.data.user, cleanTenantId)) {
          socket.emit('socket:error', {
            code: 'FORBIDDEN_TENANT',
            tenantId: cleanTenantId,
            error: 'Access denied to workspace',
          });
          return;
        }
        socket.join(`tenant:${cleanTenantId}`);
      } catch {
        // Ignore invalid tenant IDs on socket join
      }
    });

    socket.on('leave:tenant', (tenantId) => {
      try {
        const cleanTenantId = sanitizeTenantId(tenantId);
        socket.leave(`tenant:${cleanTenantId}`);
      } catch {
        // Ignore invalid tenant IDs on socket leave
      }
    });
  });

  return io;
};

/**
 * Emit an event only to sockets inside the target tenant's private room.
 */
export const emitToTenant = (tenantId, event, payload) => {
  if (!io || !tenantId) return;
  try {
    const cleanTenantId = sanitizeTenantId(tenantId);
    io.to(`tenant:${cleanTenantId}`).emit(event, payload);
  } catch {
    // Ignore invalid tenant IDs
  }
};

export const emitToAdmin = (event, payload) => {
  if (!io) return;
  io.to('admin:alerts').emit(event, payload);
};

export const getIO = () => io;

export const closeSocket = async () => {
  if (!io) return;
  const currentIo = io;
  io = null;
  await new Promise((resolve) => {
    currentIo.close(() => resolve());
  });
};
