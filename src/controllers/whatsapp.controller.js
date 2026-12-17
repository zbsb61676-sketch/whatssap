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

  sendPoll: async (req, res, next) => {
    try {
      const { phone, question, options, mode, selectableCount, skipQuietHours } = req.body ?? {};
      const result = await service.sendPoll(req.tenantId, {
        phone,
        question,
        options,
        mode,
        selectableCount,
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
      const payload = { ...(req.body ?? {}) };
      if (req.user && req.user.role !== 'admin') {
        delete payload.upiId;
        delete payload.merchantName;
        delete payload.upiMode;
        delete payload.zapUpiKey;
        delete payload.bankSmsSecret;
        delete payload.autoConfirmSafeUpi;
        delete payload.autoDeliveryMessage;
        delete payload.paymentExpiryMinutes;
      }
      const updated = service.updateAiConfig(req.tenantId, payload);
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

  setContactTag: (req, res, next) => {
    try {
      const { target, stage } = req.body ?? {};
      const result = service.setContactTag(req.tenantId, target, stage);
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

  setBusyMode: (req, res, next) => {
    try {
      const { enabled, profile, message } = req.body ?? {};
      const updated = service.setBusyMode(req.tenantId, { enabled, profile, message });
      return res.json({ status: true, data: updated });
    } catch (error) {
      return next(error);
    }
  },

  getCatchup: (req, res) => {
    return res.json({
      status: true,
      data: service.getCatchupDigest(req.tenantId),
    });
  },

  clearCatchup: (req, res) => {
    return res.json({
      status: true,
      data: service.clearCatchupDigest(req.tenantId),
    });
  },

  listReminders: (req, res) => {
    return res.json({
      status: true,
      data: service.listReminders(req.tenantId),
    });
  },

  createReminder: (req, res, next) => {
    try {
      const { target, when, dueAtMs, message, kind } = req.body ?? {};
      const entry = service.createReminder(req.tenantId, { target, when, dueAtMs, message, kind });
      return res.json({ status: true, data: entry });
    } catch (error) {
      return next(error);
    }
  },

  cancelReminder: (req, res) => {
    const result = service.cancelReminder(req.tenantId, req.params.id);
    return res.json({ status: true, data: result });
  },

  listTemplates: (req, res) => {
    return res.json({
      status: true,
      data: service.listTemplates(req.tenantId),
    });
  },

  createTemplate: (req, res, next) => {
    try {
      const entry = service.createTemplate(req.tenantId, req.body ?? {});
      return res.status(201).json({ status: true, data: entry });
    } catch (error) {
      return next(error);
    }
  },

  updateTemplate: (req, res, next) => {
    try {
      const entry = service.updateTemplate(req.tenantId, req.params.id, req.body ?? {});
      return res.json({ status: true, data: entry });
    } catch (error) {
      return next(error);
    }
  },

  deleteTemplate: (req, res) => {
    const result = service.deleteTemplate(req.tenantId, req.params.id);
    return res.json({ status: true, data: result });
  },

  importKnowledgeBase: async (req, res, next) => {
    try {
      const result = await service.importKnowledgeBase(req.tenantId, req.body ?? {});
      return res.json({ status: true, data: result });
    } catch (error) {
      return next(error);
    }
  },

  listSequences: (req, res) => {
    return res.json({ status: true, data: service.listSequences(req.tenantId) });
  },

  createSequence: (req, res, next) => {
    try {
      const entry = service.createSequence(req.tenantId, req.body ?? {});
      return res.status(201).json({ status: true, data: entry });
    } catch (error) {
      return next(error);
    }
  },

  deleteSequence: (req, res) => {
    return res.json({ status: true, data: service.deleteSequence(req.tenantId, req.params.id) });
  },

  enrollSequence: (req, res, next) => {
    try {
      const entry = service.enrollSequence(req.tenantId, req.params.id, req.body ?? {});
      return res.status(201).json({ status: true, data: entry });
    } catch (error) {
      return next(error);
    }
  },

  getBookings: (req, res, next) => {
    try {
      return res.json({ status: true, data: service.getBookingsOverview(req.tenantId, req.query?.date) });
    } catch (error) {
      return next(error);
    }
  },

  updateBookingConfig: (req, res, next) => {
    try {
      return res.json({ status: true, data: service.updateBookingConfig(req.tenantId, req.body ?? {}) });
    } catch (error) {
      return next(error);
    }
  },

  createBooking: (req, res, next) => {
    try {
      const entry = service.createBooking(req.tenantId, req.body ?? {});
      return res.status(201).json({ status: true, data: entry });
    } catch (error) {
      return next(error);
    }
  },

  cancelBooking: (req, res) => {
    return res.json({ status: true, data: service.cancelBooking(req.tenantId, req.params.id) });
  },

  testOrderLookup: async (req, res, next) => {
    try {
      const result = await service.testOrderLookup(req.tenantId, req.body ?? {});
      return res.json({ status: true, data: result });
    } catch (error) {
      return next(error);
    }
  },

  listCatalog: (req, res) => {
    return res.json({ status: true, data: service.listCatalogProducts(req.tenantId) });
  },

  createCatalogProduct: (req, res, next) => {
    try {
      const entry = service.createCatalogProduct(req.tenantId, req.body ?? {});
      return res.status(201).json({ status: true, data: entry });
    } catch (error) {
      return next(error);
    }
  },

  deleteCatalogProduct: (req, res) => {
    return res.json({ status: true, data: service.deleteCatalogProduct(req.tenantId, req.params.id) });
  },

  sendMorningDigest: async (req, res, next) => {
    try {
      const result = await service.sendMorningDigest(req.tenantId, req.body?.phone);
      return res.json({ status: true, data: result });
    } catch (error) {
      return next(error);
    }
  },

  setContactOptOut: (req, res, next) => {
    try {
      const { target, optedOut } = req.body ?? {};
      const result = service.setContactOptOut(req.tenantId, target, optedOut !== false);
      return res.json({ status: true, data: result });
    } catch (error) {
      return next(error);
    }
  },

  simulateAiReply: async (req, res, next) => {
    try {
      const result = await service.simulateAiReply(req.tenantId, req.body ?? {});
      return res.json({ status: true, data: result });
    } catch (error) {
      return next(error);
    }
  },

  exportBackup: (req, res) => {
    return res.json({ status: true, data: service.exportWorkspaceBackup(req.tenantId) });
  },

  importBackup: (req, res, next) => {
    try {
      const result = service.importWorkspaceBackup(req.tenantId, req.body ?? {});
      return res.json({ status: true, data: result });
    } catch (error) {
      return next(error);
    }
  },

  testVoice: async (req, res, next) => {
    try {
      const { text, voice, autoLanguageVoice, isVip } = req.body ?? {};
      const result = await service.synthesizeVoicePreview(req.tenantId, {
        text,
        voice,
        autoLanguageVoice,
        isVip,
      });
      return res.json({ status: true, data: result });
    } catch (error) {
      return next(error);
    }
  },

  generateImage: async (req, res, next) => {
    try {
      const { prompt, mode } = req.body ?? {};
      const result = await service.generateImagePreview(req.tenantId, { prompt, mode });
      return res.json({ status: true, data: result });
    } catch (error) {
      return next(error);
    }
  },

  listCampaigns: (req, res) => {
    return res.json({ status: true, data: service.listCampaigns(req.tenantId) });
  },

  createCampaign: (req, res, next) => {
    try {
      const { name, message, recipients, scheduledAt } = req.body ?? {};
      const created = service.createCampaign(req.tenantId, { name, message, recipients, scheduledAt });
      return res.status(201).json({ status: true, data: created });
    } catch (error) {
      return next(error);
    }
  },

  pauseCampaign: (req, res, next) => {
    try {
      return res.json({ status: true, data: service.pauseCampaign(req.tenantId, req.params.id) });
    } catch (error) {
      return next(error);
    }
  },

  resumeCampaign: (req, res, next) => {
    try {
      return res.json({ status: true, data: service.resumeCampaign(req.tenantId, req.params.id) });
    } catch (error) {
      return next(error);
    }
  },

  deleteCampaign: (req, res) => {
    return res.json({ status: true, data: service.deleteCampaign(req.tenantId, req.params.id) });
  },

  exportContactsCsv: (req, res) => {
    const csv = service.exportContactsCsv(req.tenantId);
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="contacts-${req.tenantId}.csv"`);
    return res.send(csv);
  },

  getDeveloperConfig: (req, res) => {
    return res.json({ status: true, data: service.getDeveloperConfig(req.tenantId) });
  },

  generateDeveloperApiKey: (req, res) => {
    return res.json({ status: true, data: service.generateDeveloperApiKey(req.tenantId) });
  },

  revokeDeveloperApiKey: (req, res) => {
    return res.json({ status: true, data: service.revokeDeveloperApiKey(req.tenantId) });
  },

  updateDeveloperWebhook: async (req, res, next) => {
    try {
      const updated = await service.updateDeveloperWebhook(req.tenantId, req.body ?? {});
      return res.json({ status: true, data: updated });
    } catch (error) {
      return next(error);
    }
  },

  testDeveloperWebhook: async (req, res, next) => {
    try {
      const result = await service.testDeveloperWebhook(req.tenantId);
      return res.json({ status: true, data: result });
    } catch (error) {
      return next(error);
    }
  },

  getWorkflowCatalog: (_req, res) => {
    return res.json({ status: true, data: service.getWorkflowCatalog() });
  },

  listWorkflowPresets: (_req, res) => {
    return res.json({ status: true, data: service.listWorkflowPresets() });
  },

  unblockSpamSender: (req, res, next) => {
    try {
      const { sender } = req.body ?? {};
      return res.json({ status: true, data: service.unblockSpamSender(req.tenantId, sender) });
    } catch (error) {
      return next(error);
    }
  },

  listPayments: (req, res) => {
    return res.json({ status: true, data: service.listPayments(req.tenantId) });
  },

  getPaymentLedger: (req, res) => {
    return res.json({ status: true, data: service.paymentVerify.getRevenueLedger(req.tenantId) });
  },

  exportPaymentsCsv: (req, res) => {
    const csv = service.paymentVerify.exportPaymentsCsv(req.tenantId);
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="payments-${req.tenantId}.csv"`);
    return res.status(200).send(csv);
  },

  pollPaymentsNow: async (req, res, next) => {
    try {
      const result = await service.runPaymentMaintenanceCycle(req.tenantId);
      return res.json({ status: true, data: result });
    } catch (error) {
      return next(error);
    }
  },

  refundPayment: async (req, res, next) => {
    try {
      const result = await service.refundPayment(req.tenantId, req.params.id, req.body?.reason);
      return res.json({ status: true, data: result });
    } catch (error) {
      return next(error);
    }
  },

  sendPaymentRequest: async (req, res, next) => {
    try {
      const { phone, amount, note } = req.body ?? {};
      if (!phone) {
        return res.status(400).json({ status: false, error: 'Customer phone is required' });
      }
      const result = await service.sendUpiPayment(req.tenantId, phone, { amount, note });
      return res.status(201).json({ status: true, data: result });
    } catch (error) {
      return next(error);
    }
  },

  approvePayment: async (req, res, next) => {
    try {
      const result = await service.approvePayment(req.tenantId, req.params.id);
      return res.json({ status: true, data: result });
    } catch (error) {
      return next(error);
    }
  },

  rejectPayment: async (req, res, next) => {
    try {
      const result = await service.rejectPayment(req.tenantId, req.params.id, req.body?.reason);
      return res.json({ status: true, data: result });
    } catch (error) {
      return next(error);
    }
  },

  verifyPaymentScreenshot: async (req, res, next) => {
    try {
      const result = await service.verifyPaymentScreenshot(req.tenantId, req.body ?? {});
      return res.json({ status: true, data: result });
    } catch (error) {
      return next(error);
    }
  },

  getMobiKwikStatus: (req, res) => {
    return res.json({ status: true, data: service.mobikwik.getPublicStatus(req.tenantId) });
  },

  sendMobiKwikOtp: async (req, res, next) => {
    try {
      const result = await service.mobikwik.sendOtp(req.tenantId, { phone: req.body?.phone });
      return res.json({ status: true, data: result });
    } catch (error) {
      return next(error);
    }
  },

  verifyMobiKwikOtp: async (req, res, next) => {
    try {
      const result = await service.mobikwik.verifyOtp(req.tenantId, req.body ?? {});
      return res.json({ status: true, data: result });
    } catch (error) {
      return next(error);
    }
  },

  setMobiKwikSession: (req, res, next) => {
    try {
      const result = service.mobikwik.setManualSession(req.tenantId, req.body ?? {});
      return res.json({ status: true, data: result });
    } catch (error) {
      return next(error);
    }
  },

  syncMobiKwikHistory: async (req, res, next) => {
    try {
      const result = await service.syncMobiKwikHistory(req.tenantId);
      return res.json({ status: true, data: result });
    } catch (error) {
      return next(error);
    }
  },

  disconnectMobiKwik: (req, res) => {
    return res.json({ status: true, data: service.mobikwik.clearSession(req.tenantId) });
  },

  listWorkflows: (req, res) => {
    return res.json({ status: true, data: service.listWorkflows(req.tenantId) });
  },

  saveWorkflow: (req, res, next) => {
    try {
      const payload = { ...(req.body ?? {}) };
      if (req.params.id && !payload.id) payload.id = req.params.id;
      const saved = service.saveWorkflow(req.tenantId, payload);
      return res.json({ status: true, data: saved });
    } catch (error) {
      return next(error);
    }
  },

  deleteWorkflow: (req, res) => {
    return res.json({ status: true, data: service.deleteWorkflow(req.tenantId, req.params.id) });
  },

  testWorkflow: async (req, res, next) => {
    try {
      const result = await service.testWorkflow(req.tenantId, req.params.id, req.body ?? {});
      return res.json({ status: true, data: result });
    } catch (error) {
      return next(error);
    }
  },

  listMediaVault: (req, res) => {
    return res.json({ status: true, data: service.listMediaVault(req.tenantId) });
  },

  addMediaVaultItem: (req, res, next) => {
    try {
      const item = service.addMediaVaultItem(req.tenantId, req.body ?? {});
      return res.status(201).json({ status: true, data: item });
    } catch (error) {
      return next(error);
    }
  },

  deleteMediaVaultItem: (req, res, next) => {
    try {
      return res.json({ status: true, data: service.deleteMediaVaultItem(req.tenantId, req.params.id) });
    } catch (error) {
      return next(error);
    }
  },

  getMediaVaultFile: (req, res) => {
    const found = service.getMediaVaultFile(req.tenantId, req.params.id);
    if (!found) {
      return res.status(404).json({ status: false, error: 'Media Vault item not found' });
    }
    res.setHeader('Content-Type', found.item.mimeType || 'application/octet-stream');
    res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
    res.setHeader('Content-Disposition', `inline; filename="${found.item.fileName || 'file'}"`);
    return res.send(found.buffer);
  },

  getAnalytics: (req, res) => {
    return res.json({ status: true, data: service.getAnalytics(req.tenantId) });
  },

  assignContactSeat: (req, res, next) => {
    try {
      const { jid, assignedTo = '' } = req.body ?? {};
      return res.json({ status: true, data: service.assignContactSeat(req.tenantId, jid, assignedTo) });
    } catch (error) {
      return next(error);
    }
  },

  syncLeadsToSheets: async (req, res, next) => {
    try {
      const cfg = service.nemotron.getPublicConfig(req.tenantId);
      const url = String(req.body?.webhookUrl || cfg.googleSheetsWebhookUrl || '').trim();
      if (!url) {
        return res.status(400).json({ status: false, error: 'Google Sheets Webhook URL is required.' });
      }
      const contacts = service.nemotron.listContacts(req.tenantId).slice(0, 50);
      const result = await service.growth.syncLeadToGoogleSheets(url, {
        tenantId: req.tenantId,
        event: 'bulk_sync',
        count: contacts.length,
        leads: contacts.map((c) => ({
          jid: c.jid,
          name: c.pushName || '',
          stage: c.leadStage || '',
          source: c.leadSource || '',
          assignedTo: c.assignedTo || '',
          updatedAt: c.updatedAt || '',
        })),
      });
      return res.json({ status: true, data: result });
    } catch (error) {
      return next(error);
    }
  },

  listFeeReminders: (req, res) => {
    return res.json({ status: true, data: service.growth.listFeeReminders(req.tenantId) });
  },

  createFeeReminder: (req, res, next) => {
    try {
      return res.status(201).json({ status: true, data: service.growth.createFeeReminder(req.tenantId, req.body ?? {}) });
    } catch (error) {
      return next(error);
    }
  },

  markFeeReminderPaid: (req, res, next) => {
    try {
      return res.json({ status: true, data: service.growth.markFeeReminderPaid(req.tenantId, req.params.id) });
    } catch (error) {
      return next(error);
    }
  },

  deleteFeeReminder: (req, res, next) => {
    try {
      return res.json({ status: true, data: service.growth.deleteFeeReminder(req.tenantId, req.params.id) });
    } catch (error) {
      return next(error);
    }
  },
});

export const whatsappController = createWhatsAppController();
