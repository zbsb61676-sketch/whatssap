import { whatsappService as defaultService } from '../services/whatsapp.service.js';

/**
 * Factory for WhatsApp REST controllers so tests can inject an isolated service instance.
 */
export const createWhatsAppController = (service = defaultService) => ({
  getStatus: (req, res) => {
    return res.json({
      status: true,
      data: service.getStatus(req.tenantId),
    });
  },

  /**
   * NON-BLOCKING: starts the session and returns immediately; QR arrives via Socket.IO.
   */
  connect: (req, res) => {
    const force = req.body?.force === true;
    service.initializeSession(req.tenantId, force).catch(() => {});
    return res.json({
      status: true,
      data: service.getStatus(req.tenantId),
    });
  },

  requestPairingCode: async (req, res, next) => {
    try {
      const phoneNumber = req.body?.phoneNumber;
      const result = await service.requestPairingCode(req.tenantId, phoneNumber);
      return res.json({
        status: true,
        data: result,
      });
    } catch (error) {
      return next(error);
    }
  },

  sendMessage: async (req, res, next) => {
    try {
      const { phone, message, attachments, skipQuietHours } = req.body ?? {};
      const result = await service.sendMessage(req.tenantId, {
        phone,
        message,
        attachments,
        skipQuietHours: skipQuietHours === true,
      });
      return res.json({
        status: true,
        data: result,
      });
    } catch (error) {
      return next(error);
    }
  },

  disconnect: async (req, res, next) => {
    try {
      const wipeAuth = req.body?.wipeAuth === true;
      const result = await service.disconnect(req.tenantId, wipeAuth);
      return res.json({
        status: true,
        data: result,
      });
    } catch (error) {
      return next(error);
    }
  },

  getAiConfig: (req, res) => {
    return res.json({
      status: true,
      data: service.getAiConfig(req.tenantId),
    });
  },

  updateAiConfig: (req, res, next) => {
    try {
      const updated = service.updateAiConfig(req.tenantId, req.body ?? {});
      return res.json({
        status: true,
        data: updated,
      });
    } catch (error) {
      return next(error);
    }
  },

  testAiConnection: async (req, res, next) => {
    try {
      const result = await service.testAiConnection(req.tenantId, req.body?.prompt);
      return res.json({
        status: true,
        data: result,
      });
    } catch (error) {
      return next(error);
    }
  },

  clearAiHistory: (req, res) => {
    const result = service.clearAiHistory(req.tenantId, req.body?.senderJid || null);
    return res.json({
      status: true,
      data: result,
    });
  },

  listContacts: (req, res) => {
    return res.json({
      status: true,
      data: service.listContacts(req.tenantId),
    });
  },

  pauseContact: (req, res, next) => {
    try {
      const { target, minutes, label } = req.body ?? {};
      const result = service.pauseContact(req.tenantId, target, {
        minutes,
        label,
        reason: 'manual_pause',
      });
      return res.json({
        status: true,
        data: result,
      });
    } catch (error) {
      return next(error);
    }
  },

  resumeContact: (req, res, next) => {
    try {
      const { target } = req.body ?? {};
      const result = service.resumeContact(req.tenantId, target);
      return res.json({
        status: true,
        data: result,
      });
    } catch (error) {
      return next(error);
    }
  },

  setContactTone: (req, res, next) => {
    try {
      const { target, mode } = req.body ?? {};
      const result = service.setContactTone(req.tenantId, target, mode);
      return res.json({
        status: true,
        data: result,
      });
    } catch (error) {
      return next(error);
    }
  },

  getChats: (req, res) => {
    return res.json({
      status: true,
      data: service.getChatDashboard(req.tenantId),
    });
  },

  getChatHistory: (req, res, next) => {
    try {
      const target = req.query?.jid;
      const result = service.getChatHistory(req.tenantId, target);
      return res.json({
        status: true,
        data: result,
      });
    } catch (error) {
      return next(error);
    }
  },
});

export const whatsappController = createWhatsAppController();
