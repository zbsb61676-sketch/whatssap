import { Router } from 'express';
import { createWhatsAppController } from '../controllers/whatsapp.controller.js';

export const createWhatsAppRouter = (service) => {
  const router = Router();
  const ctrl = createWhatsAppController(service);

  router.get('/status', ctrl.getStatus);
  router.post('/connect', ctrl.connect);
  router.post('/pair-code', ctrl.requestPairingCode);
  router.post('/send', ctrl.sendMessage);
  router.post('/disconnect', ctrl.disconnect);

  router.get('/ai-config', ctrl.getAiConfig);
  router.put('/ai-config', ctrl.updateAiConfig);
  router.post('/ai-config', ctrl.updateAiConfig);
  router.post('/ai-test', ctrl.testAiConnection);
  router.post('/ai-clear-history', ctrl.clearAiHistory);

  router.get('/contacts', ctrl.listContacts);
  router.post('/contacts/pause', ctrl.pauseContact);
  router.post('/contacts/resume', ctrl.resumeContact);

  return router;
};

export default createWhatsAppRouter();
