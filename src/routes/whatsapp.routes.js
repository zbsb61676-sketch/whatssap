import { Router } from 'express';
import { createWhatsAppController } from '../controllers/whatsapp.controller.js';
import { createAdminMiddleware, createPlanFeatureMiddleware } from '../middleware/auth.middleware.js';

export const createWhatsAppRouter = (service) => {
  const router = Router();
  const ctrl = createWhatsAppController(service);
  const requireAdmin = createAdminMiddleware();
  const requireCampaigns = createPlanFeatureMiddleware('campaigns', '15-Day Starter (₹79)');
  const requireWorkflows = createPlanFeatureMiddleware('workflows', 'Weekly Pro (₹149)');
  const requireDeveloperApi = createPlanFeatureMiddleware('developerApi', 'Monthly Pro (₹499)');

  router.get('/status', ctrl.getStatus);
  router.post('/connect', ctrl.connect);
  router.post('/pair-code', ctrl.requestPairingCode);
  router.post('/send', ctrl.sendMessage);
  router.post('/send-poll', ctrl.sendPoll);
  router.post('/disconnect', ctrl.disconnect);

  router.get('/ai-config', ctrl.getAiConfig);
  router.put('/ai-config', ctrl.updateAiConfig);
  router.post('/ai-config', ctrl.updateAiConfig);
  router.post('/ai-test', ctrl.testAiConnection);
  router.post('/ai-clear-history', ctrl.clearAiHistory);

  router.get('/contacts', ctrl.listContacts);
  router.post('/contacts/pause', ctrl.pauseContact);
  router.post('/contacts/resume', ctrl.resumeContact);
  router.post('/contacts/tone', ctrl.setContactTone);
  router.post('/contacts/tag', ctrl.setContactTag);

  router.get('/chats', ctrl.getChats);
  router.get('/chat-history', ctrl.getChatHistory);

  router.post('/busy-mode', ctrl.setBusyMode);
  router.get('/catchup', ctrl.getCatchup);
  router.post('/catchup/clear', ctrl.clearCatchup);
  router.delete('/catchup', ctrl.clearCatchup);

  router.get('/reminders', ctrl.listReminders);
  router.post('/reminders', ctrl.createReminder);
  router.delete('/reminders/:id', ctrl.cancelReminder);

  router.get('/templates', ctrl.listTemplates);
  router.post('/templates', ctrl.createTemplate);
  router.patch('/templates/:id', ctrl.updateTemplate);
  router.delete('/templates/:id', ctrl.deleteTemplate);

  router.post('/ai-knowledge/import', ctrl.importKnowledgeBase);

  router.get('/sequences', ctrl.listSequences);
  router.post('/sequences', ctrl.createSequence);
  router.delete('/sequences/:id', ctrl.deleteSequence);
  router.post('/sequences/:id/enroll', ctrl.enrollSequence);

  router.get('/bookings', ctrl.getBookings);
  router.post('/bookings/config', ctrl.updateBookingConfig);
  router.post('/bookings', ctrl.createBooking);
  router.delete('/bookings/:id', ctrl.cancelBooking);

  router.post('/order-lookup/test', ctrl.testOrderLookup);

  router.get('/catalog', ctrl.listCatalog);
  router.post('/catalog', ctrl.createCatalogProduct);
  router.delete('/catalog/:id', ctrl.deleteCatalogProduct);

  router.post('/digest/send', ctrl.sendMorningDigest);

  router.post('/contacts/opt-out', ctrl.setContactOptOut);
  router.post('/ai-simulate', ctrl.simulateAiReply);
  router.get('/backup', ctrl.exportBackup);
  router.post('/restore', ctrl.importBackup);

  router.post('/voice-test', ctrl.testVoice);
  router.post('/image-generate', ctrl.generateImage);

  router.get('/campaigns', requireCampaigns, ctrl.listCampaigns);
  router.post('/campaigns', requireCampaigns, ctrl.createCampaign);
  router.post('/campaigns/:id/pause', requireCampaigns, ctrl.pauseCampaign);
  router.post('/campaigns/:id/resume', requireCampaigns, ctrl.resumeCampaign);
  router.delete('/campaigns/:id', requireCampaigns, ctrl.deleteCampaign);

  router.get('/contacts/export.csv', ctrl.exportContactsCsv);

  router.get('/developer', requireDeveloperApi, ctrl.getDeveloperConfig);
  router.post('/developer/key', requireDeveloperApi, ctrl.generateDeveloperApiKey);
  router.delete('/developer/key', requireDeveloperApi, ctrl.revokeDeveloperApiKey);
  router.put('/developer/webhook', requireDeveloperApi, ctrl.updateDeveloperWebhook);
  router.post('/developer/webhook/test', requireDeveloperApi, ctrl.testDeveloperWebhook);

  router.get('/workflows/catalog', requireWorkflows, ctrl.getWorkflowCatalog);
  router.get('/workflows/presets', requireWorkflows, ctrl.listWorkflowPresets);
  router.post('/spam-shield/unblock', ctrl.unblockSpamSender);
  router.get('/payments', requireAdmin, ctrl.listPayments);
  router.get('/payments/ledger', requireAdmin, ctrl.getPaymentLedger);
  router.get('/payments/export.csv', requireAdmin, ctrl.exportPaymentsCsv);
  router.post('/payments/poll-now', requireAdmin, ctrl.pollPaymentsNow);
  router.get('/payments/mobikwik/status', requireAdmin, ctrl.getMobiKwikStatus);
  router.post('/payments/mobikwik/send-otp', requireAdmin, ctrl.sendMobiKwikOtp);
  router.post('/payments/mobikwik/verify-otp', requireAdmin, ctrl.verifyMobiKwikOtp);
  router.post('/payments/mobikwik/session', requireAdmin, ctrl.setMobiKwikSession);
  router.post('/payments/mobikwik/sync', requireAdmin, ctrl.syncMobiKwikHistory);
  router.delete('/payments/mobikwik/session', requireAdmin, ctrl.disconnectMobiKwik);
  router.post('/payments/send', requireAdmin, ctrl.sendPaymentRequest);
  router.post('/payments/:id/approve', requireAdmin, ctrl.approvePayment);
  router.post('/payments/:id/reject', requireAdmin, ctrl.rejectPayment);
  router.post('/payments/:id/refund', requireAdmin, ctrl.refundPayment);
  router.post('/payments/verify-screenshot', requireAdmin, ctrl.verifyPaymentScreenshot);
  router.get('/workflows', requireWorkflows, ctrl.listWorkflows);
  router.post('/workflows', requireWorkflows, ctrl.saveWorkflow);
  router.put('/workflows/:id', requireWorkflows, ctrl.saveWorkflow);
  router.delete('/workflows/:id', requireWorkflows, ctrl.deleteWorkflow);

  router.get('/media-vault', ctrl.listMediaVault);
  router.post('/media-vault', ctrl.addMediaVaultItem);
  router.delete('/media-vault/:id', ctrl.deleteMediaVaultItem);
  router.get('/media-vault/:id/file', ctrl.getMediaVaultFile);
  router.post('/workflows/:id/test', requireWorkflows, ctrl.testWorkflow);

  router.get('/analytics', ctrl.getAnalytics);
  router.post('/chats/tag-assign', ctrl.assignContactSeat);
  router.post('/leads/sync-sheets', ctrl.syncLeadsToSheets);
  router.get('/fee-reminders', ctrl.listFeeReminders);
  router.post('/fee-reminders', ctrl.createFeeReminder);
  router.post('/fee-reminders/:id/paid', ctrl.markFeeReminderPaid);
  router.delete('/fee-reminders/:id', ctrl.deleteFeeReminder);

  return router;
};

export default createWhatsAppRouter();
