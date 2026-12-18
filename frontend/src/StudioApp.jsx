import { lazy, Suspense, useEffect, useState } from 'react';
const LandingPage = lazy(() => import('./LandingPage.jsx'));
import { initAnalytics, trackAdEvent } from './analytics.js';
const AdminPanel = lazy(() => import('./AdminPanel.jsx'));
const CampaignsPanel = lazy(() => import('./CampaignsPanel.jsx'));
const DeveloperPanel = lazy(() => import('./DeveloperPanel.jsx'));
const LegalModal = lazy(() => import('./LegalModal.jsx'));
const MediaVaultPanel = lazy(() => import('./MediaVaultPanel.jsx'));
const PaymentsPanel = lazy(() => import('./PaymentsPanel.jsx'));
const PlansPanel = lazy(() => import('./PlansPanel.jsx'));
const WorkflowBuilder = lazy(() => import('./WorkflowBuilder.jsx'));
import {
  BotIcon,
  ChatIcon,
  CodeIcon,
  CreditCardIcon,
  DeviceIcon,
  LockIcon,
  LogoMark,
  LogOutIcon,
  MegaphoneIcon,
  MoonIcon,
  PlusIcon,
  ShieldIcon,
  SunIcon,
  ZapIcon,
} from './Icons.jsx';
import { useWhatsAppSocket } from './hooks/useWhatsAppSocket.js';
import { usePwaInstall } from './hooks/usePwaInstall.js';
import { INDUSTRY_STARTER_PACKS } from './industryPresets.js';

const STATUS_META = {
  DISCONNECTED: { label: 'Disconnected', tone: 'neutral', hint: 'No active session. Click Connect to link a WhatsApp account.' },
  INITIALIZING: { label: 'Initializing', tone: 'info', hint: 'Starting up and contacting WhatsApp servers...' },
  QR_READY: { label: 'QR Ready', tone: 'warn', hint: 'Open WhatsApp > Linked Devices > Link a device and scan this QR code.' },
  CODE_READY: { label: 'Code Ready', tone: 'warn', hint: 'Open WhatsApp > Linked Devices > Link with phone number and enter this code.' },
  AUTHENTICATING: { label: 'Linking...', tone: 'info', hint: 'Phone linked! Finishing session setup...' },
  CONNECTED: { label: 'Connected', tone: 'success', hint: 'Ready to send paced messages from this tenant number.' },
  FAILED: { label: 'Failed', tone: 'danger', hint: 'Connection failed or timed out. Click Retry to start fresh.' },
};

const PROVIDER_URLS = {
  nvidia: 'https://integrate.api.nvidia.com/v1',
  openrouter: 'https://openrouter.ai/api/v1',
  custom: '',
};

const INDUSTRY_PRESETS = [
  {
    id: 'ecommerce',
    label: 'E-Commerce Store',
    personaName: 'Store Assistant',
    systemPrompt: 'You are a helpful e-commerce store assistant. Recommend matching products from our catalog, share prices and checkout links, and check live order status when asked.',
    autoQualifyLeads: true,
  },
  {
    id: 'realestate',
    label: 'Real Estate Agent',
    personaName: 'Property Advisor',
    systemPrompt: 'You are a polite real estate advisor. Qualify buyer budget, preferred location, and timeline, and offer to book a site visit or consultation call.',
    autoQualifyLeads: true,
  },
  {
    id: 'clinic',
    label: 'Clinic / Salon',
    personaName: 'Front Desk',
    systemPrompt: 'You are a warm clinic/salon receptionist. Answer service & pricing questions clearly and help customers book an available appointment slot.',
    autoQualifyLeads: true,
  },
  {
    id: 'saas',
    label: 'SaaS Support',
    personaName: 'Product Specialist',
    systemPrompt: 'You are a concise SaaS product specialist. Answer onboarding questions using our Knowledge Base, troubleshoot issues, and book product demos for interested teams.',
    autoQualifyLeads: true,
  },
];

function normalizeFallbackPhone(raw) {
  let digits = String(raw || '').replace(/\D/g, '');
  if (digits.startsWith('00')) digits = digits.substring(2);
  if (digits.length === 10) digits = `91${digits}`;
  return digits;
}

export default function App() {
  const [tenantId, setTenantId] = useState('');
  const [newWorkspaceLabel, setNewWorkspaceLabel] = useState('');
  const [renameWorkspaceInput, setRenameWorkspaceInput] = useState('');
  const [activeTab, setActiveTab] = useState(() => {
    if (typeof window !== 'undefined' && new URLSearchParams(window.location.search).get('order_id')) {
      return 'plans';
    }
    return 'overview';
  });
  const [theme, setTheme] = useState(() => {
    if (typeof window === 'undefined') return 'dark';
    return window.localStorage.getItem('wa_studio_theme') || 'dark';
  });
  const [showNewWorkspace, setShowNewWorkspace] = useState(false);
  const [explorerOpen, setExplorerOpen] = useState(true);
  const [consoleOpen, setConsoleOpen] = useState(false);
  const { canInstall, isStandalone, promptInstall } = usePwaInstall();
  const [cmdPaletteOpen, setCmdPaletteOpen] = useState(false);
  const [cmdQuery, setCmdQuery] = useState('');
  const [securityModalOpen, setSecurityModalOpen] = useState(false);
  const [recPhoneInput, setRecPhoneInput] = useState('');
  const [recOtpInput, setRecOtpInput] = useState('');
  const [backupCodesList, setBackupCodesList] = useState([]);
  const [secStatus, setSecStatus] = useState(null);
  const [authSessions, setAuthSessions] = useState([]);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const ref = new URLSearchParams(window.location.search).get('ref');
    if (ref && ref.trim()) {
      window.localStorage.setItem('wa_studio_ref', ref.trim());
    }
  }, []);

  useEffect(() => {
    if (typeof document !== 'undefined') {
      document.documentElement.setAttribute('data-theme', theme);
      window.localStorage.setItem('wa_studio_theme', theme);
    }
  }, [theme]);

  useEffect(() => {
    if (typeof window === 'undefined') return undefined;
    const onKeyDown = (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setCmdQuery('');
        setCmdPaletteOpen((prev) => !prev);
      } else if (e.key === 'Escape') {
        setCmdPaletteOpen(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);
  const [publicPlans, setPublicPlans] = useState([]);
  const [linkMethod, setLinkMethod] = useState('qr');
  const [pairingPhone, setPairingPhone] = useState('');

  const [recipientPhone, setRecipientPhone] = useState('');
  const [composerMode, setComposerMode] = useState('text');
  const [pollQuestion, setPollQuestion] = useState('');
  const [pollOptions, setPollOptions] = useState('Pricing, Book Demo, Support');
  const [messageText, setMessageText] = useState('');
  const [attachments, setAttachments] = useState([]);
  const [attachmentUrl, setAttachmentUrl] = useState('');
  const [attachmentName, setAttachmentName] = useState('');

  // Nemotron 3 Ultra Auto-Reply & Persona form state
  const [aiEnabled, setAiEnabled] = useState(false);
  const [aiProvider, setAiProvider] = useState('nvidia');
  const [aiBaseUrl, setAiBaseUrl] = useState(PROVIDER_URLS.nvidia);
  const [aiModel, setAiModel] = useState('nvidia/nemotron-3-ultra-550b-a55b');
  const [aiKeyMode, setAiKeyMode] = useState('shared');
  const [aiApiKey, setAiApiKey] = useState('');
  const [aiPersonaName, setAiPersonaName] = useState('');
  const [aiSystemPrompt, setAiSystemPrompt] = useState(
    'You are a helpful, concise WhatsApp AI assistant. Answer incoming messages clearly, politely, and briefly.'
  );
  const [aiKnowledgeBase, setAiKnowledgeBase] = useState('');
  const [aiKeywordTriggers, setAiKeywordTriggers] = useState('');
  const [aiIgnoreKeywords, setAiIgnoreKeywords] = useState('');
  const [aiTemperature, setAiTemperature] = useState(0.7);
  const [aiMaxTokens, setAiMaxTokens] = useState(1024);
  const [aiSkipQuietHours, setAiSkipQuietHours] = useState(false);
  const [aiAdaptiveTone, setAiAdaptiveTone] = useState(true);
  const [aiAutoQualify, setAiAutoQualify] = useState(false);
  const [aiOrderLookupEnabled, setAiOrderLookupEnabled] = useState(false);
  const [aiOrderLookupUrl, setAiOrderLookupUrl] = useState('');
  const [aiOrderLookupHeader, setAiOrderLookupHeader] = useState('');
  const [aiBusinessHoursEnabled, setAiBusinessHoursEnabled] = useState(false);
  const [aiBusinessStart, setAiBusinessStart] = useState(9);
  const [aiBusinessEnd, setAiBusinessEnd] = useState(19);
  const [aiAfterHoursMsg, setAiAfterHoursMsg] = useState('');
  const [aiDigestEnabled, setAiDigestEnabled] = useState(false);
  const [aiDigestPhone, setAiDigestPhone] = useState('');
  const [bookingOverview, setBookingOverview] = useState(null);
  const [catalogProducts, setCatalogProducts] = useState([]);
  const [prodName, setProdName] = useState('');
  const [prodPrice, setProdPrice] = useState('');
  const [prodDesc, setProdDesc] = useState('');
  const [prodBuyUrl, setProdBuyUrl] = useState('');
  const [campaignPrefill, setCampaignPrefill] = useState('');
  const [simMessage, setSimMessage] = useState('');
  const [simResult, setSimResult] = useState(null);
  const [aiMediaRepliesEnabled, setAiMediaRepliesEnabled] = useState(true);
  const [aiVisionModel, setAiVisionModel] = useState('nvidia/nemotron-3.5-super-vl-120b-a12b');
  const [aiAudioModel, setAiAudioModel] = useState('nvidia/nemotron-3-nano-omni-30b-a3b-reasoning');
  const [aiDebounceMs, setAiDebounceMs] = useState(3500);
  const [aiTypingWhileThinking, setAiTypingWhileThinking] = useState(true);
  const [aiReactionsEnabled, setAiReactionsEnabled] = useState(true);
  const [aiVoiceReplyMode, setAiVoiceReplyMode] = useState('match_voice');
  const [aiVoiceName, setAiVoiceName] = useState('en-IN-PrabhatNeural');
  const [aiSelfCopilotEnabled, setAiSelfCopilotEnabled] = useState(true);
  const [aiSlashCommandsEnabled, setAiSlashCommandsEnabled] = useState(true);
  const [aiDocumentRepliesEnabled, setAiDocumentRepliesEnabled] = useState(true);
  const [aiStickerRepliesEnabled, setAiStickerRepliesEnabled] = useState(true);
  const [aiImageGenEnabled, setAiImageGenEnabled] = useState(true);
  const [aiImageGenModel, setAiImageGenModel] = useState('black-forest-labs/flux.1-schnell');
  const [aiImageGenEndpoint, setAiImageGenEndpoint] = useState('');
  const [aiLinkReaderEnabled, setAiLinkReaderEnabled] = useState(true);
  const [aiAutoLanguageVoice, setAiAutoLanguageVoice] = useState(true);
  const [aiAutoLanguageMatch, setAiAutoLanguageMatch] = useState(true);
  const [aiUpiId, setAiUpiId] = useState('');
  const [aiMerchantName, setAiMerchantName] = useState('');
  const [aiUpiMode, setAiUpiMode] = useState('real');
  const [aiZapUpiKey, setAiZapUpiKey] = useState('');
  const [aiSpamShieldEnabled, setAiSpamShieldEnabled] = useState(true);
  const [aiSpamBlockLinks, setAiSpamBlockLinks] = useState(true);
  const [aiSpamBlockedSenders, setAiSpamBlockedSenders] = useState([]);
  const [aiVipVoiceName, setAiVipVoiceName] = useState('');
  const [invBizName, setInvBizName] = useState('');
  const [invAddress, setInvAddress] = useState('');
  const [invTaxId, setInvTaxId] = useState('');
  const [invFooter, setInvFooter] = useState('');
  const [sheetsWebhookUrl, setSheetsWebhookUrl] = useState('');
  const [adAttrRules, setAdAttrRules] = useState('');
  const [autoNudgeEnabled, setAutoNudgeEnabled] = useState(false);
  const [autoNudgeHours, setAutoNudgeHours] = useState(3);
  const [autoNudgeMessage, setAutoNudgeMessage] = useState('');
  const [cartEnabled, setCartEnabled] = useState(false);
  const [reviewCollectorEnabled, setReviewCollectorEnabled] = useState(false);
  const [googleReviewUrl, setGoogleReviewUrl] = useState('');
  const [reviewDelayHours, setReviewDelayHours] = useState(0);
  const [handoffSummaryEnabled, setHandoffSummaryEnabled] = useState(false);
  const [ownerAlertPhone, setOwnerAlertPhone] = useState('');
  const [analyticsData, setAnalyticsData] = useState(null);
  const [feeReminders, setFeeReminders] = useState([]);
  const [feeForm, setFeeForm] = useState({ customerName: '', phone: '', amount: '', dueDate: '', note: '' });
  const [assignAgentInput, setAssignAgentInput] = useState('');
  const [onboardingDismissed, setOnboardingDismissed] = useState(() => {
    try {
      return localStorage.getItem('wa_onboarding_done') === '1';
    } catch {
      return false;
    }
  });
  const [aiFloodShieldEnabled, setAiFloodShieldEnabled] = useState(true);
  const [aiFloodMaxMessages, setAiFloodMaxMessages] = useState(8);
  const [aiFloodWindowSeconds, setAiFloodWindowSeconds] = useState(30);
  const [aiFloodCooldownMinutes, setAiFloodCooldownMinutes] = useState(5);

  // Busy mode, Voice Preview, and Reminders UI state
  const [busyMessageInput, setBusyMessageInput] = useState('');
  const [voicePreviewText, setVoicePreviewText] = useState('Namaste bhai! Meeting shifted to 5 PM today.');
  const [voicePreviewAudio, setVoicePreviewAudio] = useState(null);
  const [imageGenPrompt, setImageGenPrompt] = useState('Astronaut sipping masala chai on Mars, vibrant cinematic art');
  const [imageGenPreview, setImageGenPreview] = useState(null);
  const [reminderWhen, setReminderWhen] = useState('15m');
  const [reminderTarget, setReminderTarget] = useState('self');
  const [reminderText, setReminderText] = useState('');

  // Per-contact & Human Takeover controls
  const [contactFilterMode, setContactFilterMode] = useState('all');
  const [whitelistText, setWhitelistText] = useState('');
  const [blacklistText, setBlacklistText] = useState('');
  const [vipText, setVipText] = useState('');
  const [humanTakeoverEnabled, setHumanTakeoverEnabled] = useState(true);
  const [humanTakeoverMinutes, setHumanTakeoverMinutes] = useState(15);
  const [manualPauseTarget, setManualPauseTarget] = useState('');

  // Chat Viewer state
  const [chatSearch, setChatSearch] = useState('');
  const [selectedChatJid, setSelectedChatJid] = useState('');
  const [selectedThread, setSelectedThread] = useState(null);
  const [loadingThread, setLoadingThread] = useState(false);
  const [leadFilter, setLeadFilter] = useState('all');
  const [followUpWhen, setFollowUpWhen] = useState('24h');
  const [followUpMessage, setFollowUpMessage] = useState('');
  const [templates, setTemplates] = useState([]);
  const [newTemplateName, setNewTemplateName] = useState('');
  const [showTplManager, setShowTplManager] = useState(false);
  const [kbImportUrl, setKbImportUrl] = useState('');
  const [legalDoc, setLegalDoc] = useState(null);

  const [authMode, setAuthMode] = useState('login'); // 'login' | 'register'
  const [authUsername, setAuthUsername] = useState('');
  const [authDisplayName, setAuthDisplayName] = useState('');
  const [authPassword, setAuthPassword] = useState('');
  const [authConfirmPassword, setAuthConfirmPassword] = useState('');
  const [authError, setAuthError] = useState(null);
  const [aiTestResult, setAiTestResult] = useState(null);
  const [busyAction, setBusyAction] = useState(null);
  const [feedback, setFeedback] = useState(null);

  const {
    auth,
    session,
    allTenants,
    tenantsLoaded,
    socketConnected,
    logs,
    setupOwnerPassword,
    registerUser,
    loginOwner,
    requestPhoneOtpLogin,
    verifyPhoneOtpLogin,
    changePassword,
    sendRecoveryOtp,
    verifyRecoveryPhone,
    generateBackupCodes,
    requestPasswordRecovery,
    resetPasswordWithRecovery,
    fetchAuthSessions,
    revokeAuthSession,
    revokeOtherAuthSessions,
    logoutOwner,
    createWorkspace,
    renameWorkspace,
    deleteWorkspace,
    fetchAdminUsers,
    adminCreateUser,
    adminUpdateUser,
    adminDeleteUser,
    adminUpdateSettings,
    fetchPlans,
    requestPlanUpgrade,
    fetchAdminAlerts,
    clearAdminAlerts,
    createZapUpiOrder,
    checkZapUpiOrder,
    fetchAdminBilling,
    updateAdminBilling,
    createCampaign,
    pauseCampaign,
    resumeCampaign,
    deleteCampaign,
    getDeveloperConfig,
    generateDeveloperApiKey,
    revokeDeveloperApiKey,
    updateDeveloperWebhook,
    testDeveloperWebhook,
    listWorkflows,
    saveWorkflow,
    deleteWorkflow,
    testWorkflow,
    exportContactsCsv,
    connect,
    requestPairingCode,
    sendMessage,
    sendPoll,
    disconnect,
    saveAiConfig,
    testAiConnection,
    clearAiHistory,
    pauseContact,
    resumeContact,
    setContactTone,
    setContactTag,
    fetchChatHistory,
    setBusyMode,
    clearCatchupDigest,
    createReminder,
    deleteReminder,
    listTemplates,
    createTemplate,
    updateTemplate,
    deleteTemplate,
    importKnowledgeBase,
    listSequences,
    createSequence,
    deleteSequence,
    fetchBillingOrders,
    getBookings,
    updateBookingConfig,
    cancelBooking,
    testOrderLookup,
    listCatalog,
    createCatalogProduct,
    deleteCatalogProduct,
    sendMorningDigest,
    setContactOptOut,
    simulateAiReply,
    exportBackup,
    importBackup,
    listTenantSeats,
    addTenantSeat,
    removeTenantSeat,
    testVoice,
    generateImagePreview,
    refreshStatus,
    refreshTenants,
  } = useWhatsAppSocket(tenantId);

  useEffect(() => {
    if (auth?.analytics) {
      initAnalytics(auth.analytics);
    }
  }, [auth?.analytics]);

  useEffect(() => {
    if (!session.ai) return;
    setAiEnabled(Boolean(session.ai.enabled));
    setAiProvider(session.ai.provider || 'nvidia');
    setAiBaseUrl(session.ai.baseUrl || PROVIDER_URLS.nvidia);
    setAiModel(session.ai.model || 'nvidia/nemotron-3-ultra-550b-a55b');
    setAiKeyMode(session.ai.apiKeySource === 'tenant' || session.ai.allowSharedAiKey === false ? 'personal' : 'shared');
    setAiPersonaName(session.ai.personaName || '');
    setAiSystemPrompt(session.ai.systemPrompt || '');
    setAiKnowledgeBase(session.ai.knowledgeBase || '');
    setAiKeywordTriggers((session.ai.keywordTriggers || []).join(', '));
    setAiIgnoreKeywords((session.ai.ignoreKeywords || []).join(', '));
    setAiTemperature(session.ai.temperature ?? 0.7);
    setAiMaxTokens(session.ai.maxTokens ?? 1024);
    setAiSkipQuietHours(Boolean(session.ai.skipQuietHours));
    setAiAdaptiveTone(session.ai.adaptiveTone !== false);
    setAiAutoQualify(Boolean(session.ai.autoQualifyLeads));
    setAiOrderLookupEnabled(Boolean(session.ai.orderLookupEnabled));
    setAiOrderLookupUrl(session.ai.orderLookupUrl || '');
    setAiBusinessHoursEnabled(Boolean(session.ai.businessHoursEnabled));
    setAiBusinessStart(Number(session.ai.businessStartHour ?? 9));
    setAiBusinessEnd(Number(session.ai.businessEndHour ?? 19));
    setAiAfterHoursMsg(session.ai.afterHoursMessage || '');
    setAiDigestEnabled(Boolean(session.ai.digestEnabled));
    setAiDigestPhone(session.ai.digestPhone || '');
    setAiMediaRepliesEnabled(session.ai.mediaRepliesEnabled !== false);
    setAiVisionModel(session.ai.visionModel || 'nvidia/nemotron-3.5-super-vl-120b-a12b');
    setAiAudioModel(session.ai.audioModel || 'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning');
    setAiDebounceMs(session.ai.debounceMs ?? 3500);
    setAiTypingWhileThinking(session.ai.typingWhileThinking !== false);
    setAiReactionsEnabled(session.ai.reactionsEnabled !== false);
    setAiVoiceReplyMode(session.ai.voiceReplyMode || 'match_voice');
    setAiVoiceName(session.ai.voiceName || 'en-IN-PrabhatNeural');
    setAiSelfCopilotEnabled(session.ai.selfCopilotEnabled !== false);
    setAiSlashCommandsEnabled(session.ai.slashCommandsEnabled !== false);
    setAiDocumentRepliesEnabled(session.ai.documentRepliesEnabled !== false);
    setAiStickerRepliesEnabled(session.ai.stickerRepliesEnabled !== false);
    setAiImageGenEnabled(session.ai.imageGenEnabled !== false);
    setAiImageGenModel(session.ai.imageGenModel || 'black-forest-labs/flux.1-schnell');
    setAiImageGenEndpoint(session.ai.imageGenEndpoint || '');
    setAiLinkReaderEnabled(session.ai.linkReaderEnabled !== false);
    setAiAutoLanguageVoice(session.ai.autoLanguageVoice !== false);
    setAiAutoLanguageMatch(session.ai.autoLanguageMatch !== false);
    setAiUpiId(session.ai.upiId || '');
    setAiMerchantName(session.ai.merchantName || '');
    setAiUpiMode(session.ai.upiMode === 'test' ? 'test' : session.ai.upiMode === 'off' ? 'off' : 'real');
    setAiSpamShieldEnabled(session.ai.spamShieldEnabled !== false);
    setAiSpamBlockLinks(session.ai.spamBlockLinks !== false);
    setAiSpamBlockedSenders(Array.isArray(session.ai.spamBlockedSenders) ? session.ai.spamBlockedSenders : []);
    setAiVipVoiceName(session.ai.vipVoiceName || '');
    setInvBizName(session.ai.invoiceBusinessName || '');
    setInvAddress(session.ai.invoiceAddress || '');
    setInvTaxId(session.ai.invoiceTaxId || '');
    setInvFooter(session.ai.invoiceFooter || '');
    setSheetsWebhookUrl(session.ai.googleSheetsWebhookUrl || '');
    setAdAttrRules(session.ai.adAttributionRules || '');
    setAutoNudgeEnabled(Boolean(session.ai.autoNudgeEnabled));
    setAutoNudgeHours(session.ai.autoNudgeHours ?? 3);
    setAutoNudgeMessage(session.ai.autoNudgeMessage || '');
    setCartEnabled(Boolean(session.ai.cartEnabled));
    setReviewCollectorEnabled(Boolean(session.ai.reviewCollectorEnabled));
    setGoogleReviewUrl(session.ai.googleReviewUrl || '');
    setReviewDelayHours(session.ai.reviewDelayHours ?? 0);
    setHandoffSummaryEnabled(Boolean(session.ai.handoffSummaryEnabled));
    setOwnerAlertPhone(session.ai.ownerAlertPhone || '');
    setAiFloodShieldEnabled(session.ai.floodShieldEnabled !== false);
    setAiFloodMaxMessages(session.ai.floodMaxMessages ?? 8);
    setAiFloodWindowSeconds(session.ai.floodWindowSeconds ?? 30);
    setAiFloodCooldownMinutes(session.ai.floodCooldownMinutes ?? 5);
    setBusyMessageInput(session.ai.busyMessage || '');
    setContactFilterMode(session.ai.contactFilterMode || 'all');
    setWhitelistText((session.ai.whitelistContacts || []).join('\n'));
    setBlacklistText((session.ai.blacklistContacts || []).join('\n'));
    setVipText((session.ai.vipContacts || []).join('\n'));
    setHumanTakeoverEnabled(session.ai.humanTakeoverEnabled !== false);
    setHumanTakeoverMinutes(session.ai.humanTakeoverMinutes ?? 15);
    setAiApiKey('');
  }, [session.ai]);

  useEffect(() => {
    if (!auth.authenticated || !selectedChatJid) {
      if (!selectedChatJid) setSelectedThread(null);
      return;
    }
    let cancelled = false;
    setLoadingThread(true);
    fetchChatHistory(selectedChatJid)
      .then((thread) => {
        if (!cancelled) setSelectedThread(thread);
      })
      .catch(() => {})
      .finally(() => {
        if (!cancelled) setLoadingThread(false);
      });
    return () => {
      cancelled = true;
    };
  }, [auth.authenticated, selectedChatJid, session.contacts, fetchChatHistory]);

  useEffect(() => {
    if (auth.authenticated) return;
    fetchPlans()
      .then((list) => setPublicPlans(Array.isArray(list) ? list : []))
      .catch(() => {});
  }, [auth.authenticated, fetchPlans]);

  useEffect(() => {
    if (!auth.authenticated || !tenantsLoaded) return;
    if (allTenants.length > 0) {
      const stillValid = allTenants.some((t) => t.tenantId === tenantId);
      if (!tenantId || !stillValid) {
        setTenantId(allTenants[0].tenantId);
      }
    } else if (!tenantId && auth.user?.role === 'admin') {
      setTenantId('tenant-101');
    }
  }, [auth.authenticated, auth.user?.role, tenantsLoaded, allTenants, tenantId]);

  useEffect(() => {
    const active = allTenants.find((t) => t.tenantId === tenantId);
    setRenameWorkspaceInput(active?.label || tenantId || '');
  }, [allTenants, tenantId]);

  const meta = STATUS_META[session.status] || STATUS_META.DISCONNECTED;
  const isConnected = session.status === 'CONNECTED';

  const isAdmin = auth.user?.role === 'admin';
  const planFeatures = isAdmin
    ? { campaigns: true, workflows: true, developerApi: true }
    : auth.user?.planFeatures || { campaigns: false, workflows: false, developerApi: false };
  const myWorkspaces = isAdmin
    ? allTenants.filter((t) => !t.ownerId || t.ownerId === 'owner' || t.tenantId === tenantId)
    : allTenants;
  const tenantFleet =
    myWorkspaces.length > 0
      ? myWorkspaces
      : tenantId
      ? [{ tenantId, label: tenantId, status: session.status, aiEnabled: Boolean(session.ai?.enabled) }]
      : [];

  const runAction = async (name, fn) => {
    setBusyAction(name);
    setFeedback(null);
    try {
      await fn();
    } catch (err) {
      setFeedback({ type: 'error', text: err.message });
    } finally {
      setBusyAction(null);
    }
  };

  const handleSwitchTenant = (nextTenant) => {
    const cleaned = nextTenant.replace(/[^a-zA-Z0-9_-]/g, '');
    if (!cleaned) return;
    setFeedback(null);
    setAiTestResult(null);
    setSelectedChatJid('');
    setTenantId(cleaned);
  };

  const handleCreateWorkspace = async (e) => {
    e.preventDefault();
    await runAction('create-ws', async () => {
      const created = await createWorkspace({ label: newWorkspaceLabel.trim() || 'WhatsApp Business' });
      setNewWorkspaceLabel('');
      setTenantId(created.tenantId);
      setFeedback({ type: 'success', text: `Created isolated workspace "${created.label}".` });
    });
  };

  const handleRenameWorkspace = async (e) => {
    e.preventDefault();
    if (!tenantId) return;
    await runAction('rename-ws', async () => {
      const updated = await renameWorkspace(tenantId, renameWorkspaceInput);
      setFeedback({ type: 'success', text: `Renamed workspace to "${updated.label}".` });
    });
  };

  const handleDeleteWorkspace = async () => {
    if (!tenantId) return;
    if (!window.confirm(`Permanently delete workspace "${renameWorkspaceInput || tenantId}" and wipe all its chats & WhatsApp login?`)) {
      return;
    }
    await runAction('delete-ws', async () => {
      await deleteWorkspace(tenantId);
      setTenantId('');
      setFeedback({ type: 'success', text: 'Workspace deleted cleanly.' });
    });
  };

  const handleAddAttachment = () => {
    if (!attachmentUrl.trim()) return;
    setAttachments((prev) => [
      ...prev,
      {
        url: attachmentUrl.trim(),
        name: attachmentName.trim() || attachmentUrl.trim().split('/').pop() || 'attachment.pdf',
      },
    ]);
    setAttachmentUrl('');
    setAttachmentName('');
  };

  const handleSend = async (e) => {
    e.preventDefault();
    await runAction('send', async () => {
      if (composerMode === 'poll' || composerMode === 'menu') {
        const res = await sendPoll({
          phone: recipientPhone,
          question: pollQuestion,
          options: pollOptions,
          mode: composerMode,
        });
        setFeedback({
          type: 'success',
          text: `Sent ${res.mode} to ${res.chatId} at ${res.sentAt}`,
        });
        setPollQuestion('');
        return;
      }
      const res = await sendMessage({
        phone: recipientPhone,
        message: messageText,
        attachments,
      });
      setFeedback({
        type: 'success',
        text: `Sent to ${res.chatId} at ${res.sentAt}`,
      });
      setMessageText('');
      setAttachments([]);
    });
  };

  const buildAiPayload = () => ({
    enabled: aiEnabled,
    ...(isAdmin
      ? {
          provider: aiProvider,
          baseUrl: aiBaseUrl,
          model: aiModel,
          visionModel: aiVisionModel,
          audioModel: aiAudioModel,
          imageGenModel: aiImageGenModel,
          imageGenEndpoint: aiImageGenEndpoint,
        }
      : {}),
    ...(aiKeyMode === 'shared' && session.ai?.allowSharedAiKey !== false
      ? { clearApiKey: true }
      : { apiKey: aiApiKey.trim() || undefined }),
    personaName: aiPersonaName,
    systemPrompt: aiSystemPrompt,
    knowledgeBase: aiKnowledgeBase,
    keywordTriggers: aiKeywordTriggers,
    ignoreKeywords: aiIgnoreKeywords,
    temperature: Number(aiTemperature),
    maxTokens: Number(aiMaxTokens),
    skipQuietHours: aiSkipQuietHours,
    adaptiveTone: aiAdaptiveTone,
    autoQualifyLeads: aiAutoQualify,
    orderLookupEnabled: aiOrderLookupEnabled,
    orderLookupUrl: aiOrderLookupUrl,
    ...(aiOrderLookupHeader.trim() ? { orderLookupHeader: aiOrderLookupHeader.trim() } : {}),
    businessHoursEnabled: aiBusinessHoursEnabled,
    businessStartHour: Number(aiBusinessStart),
    businessEndHour: Number(aiBusinessEnd),
    afterHoursMessage: aiAfterHoursMsg,
    digestEnabled: aiDigestEnabled,
    digestPhone: aiDigestPhone,
    mediaRepliesEnabled: aiMediaRepliesEnabled,
    visionModel: aiVisionModel,
    audioModel: aiAudioModel,
    debounceMs: Number(aiDebounceMs),
    typingWhileThinking: aiTypingWhileThinking,
    reactionsEnabled: aiReactionsEnabled,
    voiceReplyMode: aiVoiceReplyMode,
    voiceName: aiVoiceName,
    selfCopilotEnabled: aiSelfCopilotEnabled,
    slashCommandsEnabled: aiSlashCommandsEnabled,
    documentRepliesEnabled: aiDocumentRepliesEnabled,
    stickerRepliesEnabled: aiStickerRepliesEnabled,
    imageGenEnabled: aiImageGenEnabled,
    imageGenModel: aiImageGenModel,
    imageGenEndpoint: aiImageGenEndpoint,
    linkReaderEnabled: aiLinkReaderEnabled,
    autoLanguageVoice: aiAutoLanguageVoice,
    autoLanguageMatch: aiAutoLanguageMatch,
    ...(isAdmin
      ? {
          upiId: aiUpiId,
          merchantName: aiMerchantName,
          upiMode: aiUpiMode,
          ...(aiZapUpiKey.trim() ? { zapUpiKey: aiZapUpiKey.trim() } : {}),
        }
      : {}),
    spamShieldEnabled: aiSpamShieldEnabled,
    spamBlockLinks: aiSpamBlockLinks,
    vipVoiceName: aiVipVoiceName,
    invoiceBusinessName: invBizName,
    invoiceAddress: invAddress,
    invoiceTaxId: invTaxId,
    invoiceFooter: invFooter,
    googleSheetsWebhookUrl: sheetsWebhookUrl,
    adAttributionRules: adAttrRules,
    autoNudgeEnabled,
    autoNudgeHours: Number(autoNudgeHours) || 3,
    autoNudgeMessage,
    cartEnabled,
    reviewCollectorEnabled,
    googleReviewUrl,
    reviewDelayHours: Number(reviewDelayHours) || 0,
    handoffSummaryEnabled,
    ownerAlertPhone,
    floodShieldEnabled: aiFloodShieldEnabled,
    floodMaxMessages: Number(aiFloodMaxMessages),
    floodWindowSeconds: Number(aiFloodWindowSeconds),
    floodCooldownMinutes: Number(aiFloodCooldownMinutes),
    contactFilterMode,
    whitelistContacts: whitelistText,
    blacklistContacts: blacklistText,
    vipContacts: vipText,
    humanTakeoverEnabled,
    humanTakeoverMinutes: Number(humanTakeoverMinutes),
  });

  useEffect(() => {
    if (!auth.authenticated || !tenantId) return;
    listTemplates().then((list) => setTemplates(Array.isArray(list) ? list : [])).catch(() => {});
    getBookings().then((data) => setBookingOverview(data)).catch(() => {});
    listCatalog().then((list) => setCatalogProducts(Array.isArray(list) ? list : [])).catch(() => {});
  }, [auth.authenticated, tenantId, listTemplates, getBookings, listCatalog]);

  useEffect(() => {
    if (!feedback || feedback.type === 'error') return;
    const t = setTimeout(() => setFeedback(null), 5000);
    return () => clearTimeout(t);
  }, [feedback]);

  const handleSaveAiConfig = async (e) => {
    e.preventDefault();
    await runAction('save-ai', async () => {
      const saved = await saveAiConfig(buildAiPayload());
      setAiApiKey('');
      setFeedback({
        type: 'success',
        text: `Saved AI Auto-Reply settings (${saved.enabled ? 'Auto-Reply Active' : 'Paused'}, filter: ${saved.contactFilterMode}, groups blocked).`,
      });
    });
  };

  const handleSaveContactRules = async (e) => {
    e.preventDefault();
    await runAction('save-contacts', async () => {
      const saved = await saveAiConfig({
        contactFilterMode,
        whitelistContacts: whitelistText,
        blacklistContacts: blacklistText,
        vipContacts: vipText,
        humanTakeoverEnabled,
        humanTakeoverMinutes: Number(humanTakeoverMinutes),
      });
      setFeedback({
        type: 'success',
        text: `Saved contact rules (mode: ${saved.contactFilterMode}, VIPs: ${saved.vipContacts.length}, human takeover: ${saved.humanTakeoverEnabled ? `${saved.humanTakeoverMinutes}m` : 'off'}).`,
      });
    });
  };

  const handleTestAi = async () => {
    setAiTestResult(null);
    await runAction('test-ai', async () => {
      if (aiApiKey.trim()) {
        await saveAiConfig(buildAiPayload());
        setAiApiKey('');
      }
      const res = await testAiConnection();
      setAiTestResult(res);
      setFeedback({
        type: 'success',
        text: `AI Assistant connected (${res.latencyMs}ms).`,
      });
    });
  };

  const handleOpenFallbackWeb = () => {
    const phone = normalizeFallbackPhone(recipientPhone);
    if (!phone) {
      setFeedback({ type: 'error', text: 'Enter a recipient phone number to open WhatsApp Web fallback.' });
      return;
    }
    window.open(
      `https://wa.me/${phone}?text=${encodeURIComponent(messageText)}`,
      '_blank',
      'noopener,noreferrer'
    );
  };

  const contacts = Array.isArray(session.contacts) ? session.contacts : [];

  const handleAuthSubmit = async (e) => {
    e.preventDefault();
    setAuthError(null);
    setBusyAction('auth');
    try {
      if (!auth.configured) {
        if (authPassword.length < 6) {
          throw new Error('Password must be at least 6 characters.');
        }
        if (authPassword !== authConfirmPassword) {
          throw new Error('Passwords do not match.');
        }
        await setupOwnerPassword(authPassword);
      } else if (authMode === 'register') {
        if (authPassword.length < 6) {
          throw new Error('Password must be at least 6 characters.');
        }
        if (authPassword !== authConfirmPassword) {
          throw new Error('Passwords do not match.');
        }
        const savedRef = typeof window !== 'undefined' ? window.localStorage.getItem('wa_studio_ref') || '' : '';
        const reg = await registerUser({
          username: authUsername,
          displayName: authDisplayName,
          password: authPassword,
          ...(savedRef ? { referralCode: savedRef } : {}),
        });
        trackAdEvent('CompleteRegistration', { method: 'password' });
        if (reg?.defaultTenantId) {
          setTenantId(reg.defaultTenantId);
        }
      } else {
        await loginOwner({ username: authUsername, password: authPassword });
      }
      setAuthPassword('');
      setAuthConfirmPassword('');
    } catch (err) {
      setAuthError(err.message);
    } finally {
      setBusyAction(null);
    }
  };

  if (!auth.authenticated) {
    const effectiveAuth = auth.loading ? { ...auth, configured: true } : auth;
    return (
      <>
        <Suspense fallback={<div className="card" style={{ margin: 24 }}>Loading WhatsApp AI Studio...</div>}>
          <LandingPage
          auth={effectiveAuth}
          authMode={authMode}
          setAuthMode={setAuthMode}
          authDisplayName={authDisplayName}
          setAuthDisplayName={setAuthDisplayName}
          authUsername={authUsername}
          setAuthUsername={setAuthUsername}
          authPassword={authPassword}
          setAuthPassword={setAuthPassword}
          authConfirmPassword={authConfirmPassword}
          setAuthConfirmPassword={setAuthConfirmPassword}
          authError={authError}
          setAuthError={setAuthError}
          busyAction={busyAction}
          handleAuthSubmit={handleAuthSubmit}
          publicPlans={publicPlans}
          theme={theme}
          setTheme={setTheme}
          onOpenLegal={setLegalDoc}
          requestPasswordRecovery={requestPasswordRecovery}
          resetPasswordWithRecovery={resetPasswordWithRecovery}
          requestPhoneOtpLogin={requestPhoneOtpLogin}
          verifyPhoneOtpLogin={verifyPhoneOtpLogin}
        />
        </Suspense>
        <Suspense fallback={null}>
          <LegalModal docKey={legalDoc} onClose={() => setLegalDoc(null)} />
        </Suspense>
      </>
    );
  }

  const navItems = [
    { id: 'overview', label: 'Device & Messaging', Icon: DeviceIcon },
    { id: 'ai', label: 'AI & Automation', Icon: BotIcon },
    { id: 'workflows', label: 'Flow Builder', badge: !planFeatures.workflows ? 'Pro' : null, Icon: ZapIcon },
    { id: 'media-vault', label: 'Media Vault', Icon: PlusIcon },
    ...(isAdmin ? [{ id: 'upi-review', label: 'UPI Review', Icon: CreditCardIcon }] : []),
    { id: 'campaigns', label: 'Campaigns', badge: !planFeatures.campaigns ? '₹79+' : null, Icon: MegaphoneIcon },
    { id: 'chats', label: 'Chats & Leads', badge: contacts.length > 0 ? contacts.length : null, Icon: ChatIcon },
    { id: 'developer', label: 'API & Webhooks', badge: !planFeatures.developerApi ? 'Pro+' : null, Icon: CodeIcon },
    { id: 'plans', label: 'Plans & Billing', Icon: CreditCardIcon },
    ...(isAdmin ? [{ id: 'admin', label: 'Admin Console', Icon: ShieldIcon }] : []),
  ];
  const activeNav = navItems.find((item) => item.id === activeTab) || navItems[0];
  const activeWorkspace = tenantFleet.find((t) => t.tenantId === tenantId);

  const filteredCommands = [
    ...navItems.map((item) => ({
      id: `nav:${item.id}`,
      label: `Open ${item.label}`,
      hint: 'Editor Tab',
      run: () => setActiveTab(item.id),
    })),
    ...tenantFleet.map((t) => ({
      id: `ws:${t.tenantId}`,
      label: `Switch to ${t.label || t.tenantId}`,
      hint: t.status === 'CONNECTED' ? 'Connected' : 'Workspace',
      run: () => handleSwitchTenant(t.tenantId),
    })),
  ].filter((c) => !cmdQuery.trim() || c.label.toLowerCase().includes(cmdQuery.trim().toLowerCase()));

  return (
    <div className="desktop-shell">
      {/* Modern Desktop Topbar */}
      <header className="desktop-topbar">
        <div className="desktop-topbar-left">
          <button
            type="button"
            className="desktop-icon-btn"
            title={explorerOpen ? 'Collapse Sidebar' : 'Expand Sidebar'}
            onClick={() => setExplorerOpen((prev) => !prev)}
          >
            <CodeIcon />
          </button>
          <div className="desktop-brand">
            <div className="win-app-badge">
              <LogoMark size={15} />
            </div>
            <span className="win-app-name">WhatsApp AI Studio</span>
            <span className="win-app-tag">{isStandalone ? 'Desktop App' : 'Desktop Web'}</span>
          </div>
          {activeWorkspace && (
            <span className="pill desktop-ws-pill">
              <span className={`fleet-dot ${activeWorkspace.status === 'CONNECTED' ? 'fleet-on' : ''}`} />
              {activeWorkspace.label || activeWorkspace.tenantId}
            </span>
          )}
        </div>

        <button
          type="button"
          className="win-cmd-trigger"
          onClick={() => {
            setCmdQuery('');
            setCmdPaletteOpen(true);
          }}
        >
          <span>Search tabs, flows, or workspaces...</span>
          <kbd>Ctrl+K</kbd>
        </button>

        <div className="desktop-topbar-right">
          {canInstall && (
            <button
              type="button"
              className="btn btn-primary btn-sm"
              onClick={promptInstall}
              title="Install WhatsApp AI Studio as a standalone Desktop App"
            >
              Install App
            </button>
          )}
          {session.pacing && (
            <span className="pill" style={{ padding: '3px 9px', fontSize: 11.5 }}>
              Msgs {session.pacing.dailySent}/{session.pacing.dailyCap}
            </span>
          )}
          <div className={`pill ${socketConnected ? 'pill-live' : 'pill-offline'}`} style={{ padding: '3px 9px', fontSize: 11.5 }}>
            <span className="dot" />
            {socketConnected ? 'Live' : 'Syncing'}
          </div>
          <button
            type="button"
            className={`btn btn-secondary btn-sm ${consoleOpen ? 'btn-active-pill' : ''}`}
            onClick={() => setConsoleOpen((prev) => !prev)}
            title="Toggle Live Socket.IO & API Event Console"
          >
            Console ({logs.length})
          </button>
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={() => setTheme((prev) => (prev === 'dark' ? 'light' : 'dark'))}
            title={`Switch to ${theme === 'dark' ? 'light' : 'dark'} mode`}
          >
            {theme === 'dark' ? <SunIcon /> : <MoonIcon />}
          </button>
        </div>
      </header>

      <div className="desktop-body">
        {/* Clean Collapsible Desktop Sidebar */}
        <aside className={`desktop-sidebar ${explorerOpen ? '' : 'desktop-sidebar-collapsed'}`}>
          <div className="desktop-sidebar-top">
            <div className="sidebar-section" style={{ marginBottom: 16 }}>
              <div className="sidebar-section-head">
                <span className="sidebar-label">
                  Workspaces ({tenantFleet.length}/{isAdmin ? '∞' : auth.user?.maxTenants ?? 3})
                </span>
                <button
                  type="button"
                  className="icon-btn"
                  title="New workspace"
                  disabled={!isAdmin && tenantFleet.length >= (auth.user?.maxTenants ?? 3)}
                  onClick={() => setShowNewWorkspace((prev) => !prev)}
                >
                  <PlusIcon />
                </button>
              </div>

              <div className="workspace-list">
                {tenantFleet.map((t) => (
                  <button
                    key={t.tenantId}
                    type="button"
                    className={`workspace-item ${tenantId === t.tenantId ? 'workspace-item-active' : ''}`}
                    onClick={() => handleSwitchTenant(t.tenantId)}
                  >
                    <span className={`fleet-dot ${t.status === 'CONNECTED' ? 'fleet-on' : ''}`} />
                    <span className="workspace-name">
                      {t.label && t.label !== t.tenantId ? t.label : t.tenantId}
                    </span>
                    {t.aiEnabled && <span className="ws-tag">AI</span>}
                  </button>
                ))}
              </div>

              {showNewWorkspace && (
                <form
                  className="sidebar-new-ws"
                  onSubmit={(e) => {
                    handleCreateWorkspace(e);
                    setShowNewWorkspace(false);
                  }}
                >
                  <input
                    type="text"
                    placeholder="Name (e.g. Support)"
                    value={newWorkspaceLabel}
                    onChange={(e) => setNewWorkspaceLabel(e.target.value)}
                    autoFocus
                  />
                  <button type="submit" className="btn btn-primary btn-sm" disabled={busyAction === 'create-ws'}>
                    Add
                  </button>
                </form>
              )}
            </div>

            <nav className="sidebar-nav" aria-label="Workspace sections">
              <span className="sidebar-label">Studio</span>
              {navItems.map(({ id, label, badge, Icon }) => (
                <button
                  key={id}
                  type="button"
                  className={`nav-item ${activeTab === id ? 'nav-item-active' : ''}`}
                  onClick={() => setActiveTab(id)}
                >
                  <Icon />
                  <span className="nav-item-label">{label}</span>
                  {badge !== null && badge !== undefined && <span className="nav-badge">{badge}</span>}
                </button>
              ))}
            </nav>
          </div>

          <div className="sidebar-footer">
            <div className="user-card">
              <div className="user-avatar">
                {(auth.user?.displayName || auth.user?.username || 'U').slice(0, 1).toUpperCase()}
              </div>
              <div className="user-meta">
                <strong>{auth.user?.displayName || auth.user?.username || 'User'}</strong>
                <span>
                  @{auth.user?.username || 'admin'} · {auth.user?.planName || 'Free'}
                </span>
              </div>
            </div>
            <div className="sidebar-footer-actions">
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                style={{ gridColumn: 'span 2' }}
                onClick={() => {
                  setSecStatus(null);
                  setSecurityModalOpen(true);
                  fetchAuthSessions?.().then((d) => setAuthSessions(d?.sessions || [])).catch(() => {});
                }}
              >
                <ShieldIcon />
                <span>{auth.user?.phoneVerified ? 'Security (Verified)' : 'Verify & Recovery'}</span>
              </button>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={() => setTheme((prev) => (prev === 'dark' ? 'light' : 'dark'))}
                title={`Switch to ${theme === 'dark' ? 'light' : 'dark'} mode`}
              >
                {theme === 'dark' ? <SunIcon /> : <MoonIcon />}
                <span>{theme === 'dark' ? 'Light' : 'Dark'}</span>
              </button>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={() => {
                  setActiveTab('overview');
                  setTenantId('');
                  logoutOwner();
                }}
              >
                <LogOutIcon />
                <span>Sign Out</span>
              </button>
            </div>
            <div className="legal-links" style={{ justifyContent: 'center', marginTop: 4 }}>
              <a
                className="link-btn"
                href="https://chat.whatsapp.com/EjWP4FRGoCJHwFaDyrc3mQ"
                target="_blank"
                rel="noopener noreferrer"
              >
                Community
              </a>
              <button type="button" className="link-btn" onClick={() => setLegalDoc('terms')}>Terms</button>
              <button type="button" className="link-btn" onClick={() => setLegalDoc('privacy')}>Privacy</button>
              <button type="button" className="link-btn" onClick={() => setLegalDoc('refund')}>Refunds</button>
            </div>
          </div>
        </aside>

        <div className="desktop-canvas">
          <header className="desktop-section-header">
            <div className="workspace-header-left">
              <div className="workspace-title-row">
                <h1>{activeNav.label}</h1>
                {activeWorkspace && (
                  <span className="pill">
                    <span className={`fleet-dot ${activeWorkspace.status === 'CONNECTED' ? 'fleet-on' : ''}`} />
                    {activeWorkspace.label || activeWorkspace.tenantId}
                    {activeWorkspace.phoneNumber ? ` · +${activeWorkspace.phoneNumber}` : ''}
                  </span>
                )}
              </div>
            </div>

            <div className="workspace-header-right">
              {tenantId && (
                <form className="header-ws-tools" onSubmit={handleRenameWorkspace}>
                  <input
                    type="text"
                    placeholder="Rename workspace"
                    value={renameWorkspaceInput}
                    onChange={(e) => setRenameWorkspaceInput(e.target.value)}
                  />
                  <button type="submit" className="btn btn-secondary btn-sm" disabled={busyAction === 'rename-ws'}>
                    Rename
                  </button>
                  <button
                    type="button"
                    className="btn btn-danger btn-sm"
                    disabled={busyAction === 'delete-ws' || (!isAdmin && tenantFleet.length <= 1)}
                    title={!isAdmin && tenantFleet.length <= 1 ? 'Create another workspace before deleting your last one' : 'Delete workspace'}
                    onClick={handleDeleteWorkspace}
                  >
                    Delete
                  </button>
                  <button type="button" className="btn btn-secondary btn-sm" onClick={refreshTenants}>
                    Sync
                  </button>
                </form>
              )}
            </div>
          </header>

          <div className="desktop-scroll">

      {feedback && (
        <div className={`alert toast-banner ${feedback.type === 'error' ? 'alert-error' : 'alert-success'}`}>
          <span>{feedback.text}</span>
          <button
            type="button"
            className="toast-close"
            onClick={() => setFeedback(null)}
            aria-label="Dismiss notification"
          >
            ×
          </button>
        </div>
      )}

      {activeTab === 'plans' && (
        <Suspense fallback={<div className="card">Loading plans...</div>}>
          <PlansPanel
            user={auth.user}
            zapUpiEnabled={Boolean(auth.zapUpiEnabled)}
            fetchPlans={fetchPlans}
            fetchBillingOrders={fetchBillingOrders}
            requestPlanUpgrade={requestPlanUpgrade}
            createZapUpiOrder={createZapUpiOrder}
            checkZapUpiOrder={checkZapUpiOrder}
            changePassword={changePassword}
            onClose={() => setActiveTab('overview')}
          />
        </Suspense>
      )}

      {isAdmin && activeTab === 'admin' && (
        <Suspense fallback={<div className="card">Loading admin console...</div>}>
          <AdminPanel
            fetchAdminUsers={fetchAdminUsers}
            adminCreateUser={adminCreateUser}
            adminUpdateUser={adminUpdateUser}
            adminDeleteUser={adminDeleteUser}
            adminUpdateSettings={adminUpdateSettings}
            fetchAdminAlerts={fetchAdminAlerts}
            clearAdminAlerts={clearAdminAlerts}
            fetchAdminBilling={fetchAdminBilling}
            updateAdminBilling={updateAdminBilling}
            onSelectTenant={(tid) => {
              handleSwitchTenant(tid);
              setActiveTab('overview');
            }}
            onClose={() => setActiveTab('overview')}
          />
        </Suspense>
      )}

      {activeTab === 'overview' && (
        <>
          {!onboardingDismissed && (() => {
            const step1 = isConnected;
            const step2 = Boolean(aiEnabled || session.ai?.personaName || (session.ai?.knowledgeBase || '').trim().length > 10);
            const step3 = Boolean((session.pacing?.dailySent || 0) > 0 || (session.stats?.totalReplies || 0) > 0);
            const doneCount = [step1, step2, step3].filter(Boolean).length;
            const pct = Math.round((doneCount / 3) * 100);
            return (
              <section className="card" style={{ marginBottom: 14 }}>
                <div className="card-header" style={{ marginBottom: 8 }}>
                  <div>
                    <h3 style={{ margin: 0 }}>🚀 2-Minute Quick-Start Checklist ({doneCount}/3 Done)</h3>
                    <p className="muted" style={{ margin: '2px 0 0', fontSize: 12.5 }}>
                      Complete these 3 steps to put your WhatsApp AI on autopilot.
                    </p>
                  </div>
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    onClick={() => {
                      setOnboardingDismissed(true);
                      try { localStorage.setItem('wa_onboarding_done', '1'); } catch {}
                    }}
                  >
                    {doneCount === 3 ? 'Finish & Hide' : 'Dismiss'}
                  </button>
                </div>
                <div className="funnel-bar-track" style={{ marginBottom: 12, height: 8 }}>
                  <div className="funnel-bar-fill" style={{ width: `${pct}%` }} />
                </div>
                <div className="ai-grid">
                  <div className="subpanel" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
                    <span>{step1 ? '✅' : '1️⃣'} <strong>Connect WhatsApp</strong></span>
                    {!step1 && (
                      <button type="button" className="btn btn-primary btn-sm" onClick={() => runAction('connect', () => connect(Boolean(session.error)))}>
                        Link Device
                      </button>
                    )}
                  </div>
                  <div className="subpanel" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
                    <span>{step2 ? '✅' : '2️⃣'} <strong>Pick Industry Starter Pack</strong></span>
                    {!step2 && (
                      <button type="button" className="btn btn-primary btn-sm" onClick={() => setActiveTab('ai')}>
                        Choose Pack
                      </button>
                    )}
                  </div>
                  <div className="subpanel" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
                    <span>{step3 ? '✅' : '3️⃣'} <strong>Send Test Message</strong></span>
                    {!step3 && (
                      <button
                        type="button"
                        className="btn btn-primary btn-sm"
                        onClick={() => document.querySelector('input[placeholder*="919876543210"]')?.focus()}
                      >
                        Send Test
                      </button>
                    )}
                  </div>
                </div>
              </section>
            );
          })()}

          <div className="kpi-strip">
            <div className="kpi-tile">
              <span className="stat-label">WhatsApp Link</span>
              <strong className="kpi-value">{meta.label}</strong>
              <span className="muted">{session.phoneNumber ? `+${session.phoneNumber}` : 'Not linked'}</span>
            </div>
            <div className="kpi-tile">
              <span className="stat-label">AI Auto-Reply</span>
              <strong className="kpi-value">{aiEnabled ? 'Active' : 'Paused'}</strong>
              <span className="muted">{session.ai?.hasApiKey ? session.ai.apiKeySource : 'No API key'}</span>
            </div>
            <div className="kpi-tile">
              <span className="stat-label">Daily Messages</span>
              <strong className="kpi-value">
                {session.pacing ? `${session.pacing.dailySent}/${session.pacing.dailyCap}` : '0/200'}
              </strong>
              <span className="muted">Paced anti-ban queue</span>
            </div>
            <div className="kpi-tile">
              <span className="stat-label">AI Images Today</span>
              <strong className="kpi-value">
                {session.pacing ? `${session.pacing.dailyImages ?? 0}/${session.pacing.dailyImageCap ?? 20}` : '0/20'}
              </strong>
              <span className="muted">Built-in Image Engine</span>
            </div>
          </div>
          <main className="grid">
        {/* Device Link Card */}
        <section className="card">
          <div className="card-header">
            <div>
              <h2>Device Link Status</h2>
              <p className="muted">Session folder: <code>.wa_sessions/session_{tenantId}</code></p>
            </div>
            <span className={`badge badge-${meta.tone}`}>{meta.label}</span>
          </div>

          <p className="status-hint">{session.error || meta.hint}</p>

          <div className="stage-box">
            {session.status === 'DISCONNECTED' && (
              <div className="stage-center">
                <p className="muted">Choose QR Code or Pairing Code below to link this tenant.</p>
                <button
                  type="button"
                  className="btn btn-primary"
                  disabled={busyAction !== null}
                  onClick={() => runAction('connect', () => connect(Boolean(session.error)))}
                >
                  {busyAction === 'connect' ? 'Starting...' : 'Connect WhatsApp'}
                </button>
              </div>
            )}

            {(session.status === 'INITIALIZING' || session.status === 'AUTHENTICATING') && (
              <div className="stage-center">
                <div className="spinner" />
                <p className="stage-title">
                  {session.status === 'AUTHENTICATING' ? 'Linking...' : 'Connecting to WhatsApp...'}
                </p>
                <p className="muted">45-second watchdog timer active for startup safety.</p>
              </div>
            )}

            {session.status === 'QR_READY' && session.qrCode && (
              <div className="stage-center">
                <img className="qr-image" src={session.qrCode} alt="WhatsApp Link QR Code" />
                <p className="muted">Scan with WhatsApp &gt; Linked Devices</p>
              </div>
            )}

            {session.status === 'QR_READY' && !session.qrCode && (
              <div className="stage-center">
                <div className="spinner" />
                <p className="stage-title">Generating QR code...</p>
                <p className="muted">Waiting for QR payload from WhatsApp...</p>
              </div>
            )}

            {session.status === 'CODE_READY' && session.pairingCode && (
              <div className="stage-center">
                <div className="pairing-code">{session.pairingCode}</div>
                <p className="muted">Enter this 8-character code in WhatsApp &gt; Link with phone number</p>
                <button
                  type="button"
                  className="btn btn-secondary"
                  onClick={() => navigator.clipboard?.writeText(session.pairingCode)}
                >
                  Copy Code
                </button>
              </div>
            )}

            {session.status === 'CONNECTED' && (
              <div className="stage-center">
                <div className="connected-check">&#10003;</div>
                <p className="stage-title">
                  +{session.phoneNumber || 'Linked'}
                  {session.name ? ` (${session.name})` : ''}
                </p>
                <div className="btn-row">
                  <button
                    type="button"
                    className="btn btn-secondary"
                    disabled={busyAction !== null}
                    onClick={() => runAction('disconnect', () => disconnect(false))}
                  >
                    Disconnect
                  </button>
                  <button
                    type="button"
                    className="btn btn-danger"
                    disabled={busyAction !== null}
                    onClick={() => runAction('wipe', () => disconnect(true))}
                  >
                    Log Out &amp; Wipe Auth
                  </button>
                </div>
              </div>
            )}

            {session.status === 'FAILED' && (
              <div className="stage-center">
                <p className="error-text">{session.error || 'Connection timed out or failed.'}</p>
                <button
                  type="button"
                  className="btn btn-primary"
                  disabled={busyAction !== null}
                  onClick={() => runAction('retry', () => connect(true))}
                >
                  Retry Connection (Force New)
                </button>
              </div>
            )}
          </div>

          <div className="tabs">
            <button
              type="button"
              className={`tab ${linkMethod === 'qr' ? 'tab-active' : ''}`}
              onClick={() => setLinkMethod('qr')}
            >
              QR Code
            </button>
            <button
              type="button"
              className={`tab ${linkMethod === 'code' ? 'tab-active' : ''}`}
              onClick={() => setLinkMethod('code')}
            >
              Pairing Code
            </button>
            <button
              type="button"
              className="tab"
              onClick={() => runAction('refresh', () => refreshStatus(tenantId))}
            >
              Refresh Status
            </button>
          </div>

          {linkMethod === 'qr' ? (
            <div className="btn-row">
              <button
                type="button"
                className="btn btn-primary"
                disabled={busyAction !== null || isConnected}
                onClick={() => runAction('connect', () => connect(false))}
              >
                Start QR Session
              </button>
              <button
                type="button"
                className="btn btn-secondary"
                disabled={busyAction !== null || isConnected}
                onClick={() => runAction('force', () => connect(true))}
              >
                Force Fresh QR
              </button>
            </div>
          ) : (
            <form
              className="pair-form"
              onSubmit={(e) => {
                e.preventDefault();
                runAction('pair', () => requestPairingCode(pairingPhone));
              }}
            >
              <input
                type="text"
                placeholder="Your WhatsApp number (e.g. +91 98765 43210)"
                value={pairingPhone}
                onChange={(e) => setPairingPhone(e.target.value)}
                required
              />
              <button
                type="submit"
                className="btn btn-primary"
                disabled={busyAction !== null || isConnected}
              >
                {busyAction === 'pair' ? 'Requesting...' : 'Get 8-Char Code'}
              </button>
            </form>
          )}
        </section>

        {/* Send Message Card */}
        <section className="card">
          <div className="card-header">
            <div>
              <h2>Send Message</h2>
              <p className="muted">Clean phone normalization + random 3–8s pacing (DMs only)</p>
            </div>
            {session.pacing && (
              <span className="badge badge-neutral">
                Today: {session.pacing.dailySent}/{session.pacing.dailyCap}
              </span>
            )}
          </div>

          {session.pacing && (
            <div className="pacing-strip">
              <span>Delay: {session.pacing.minDelayMs / 1000}–{session.pacing.maxDelayMs / 1000}s</span>
              <span>
                Quiet Hours ({session.pacing.quietHoursWindow}):{' '}
                {session.pacing.quietHoursActive ? 'ACTIVE' : 'Clear'}
              </span>
            </div>
          )}

          <form className="send-form" onSubmit={handleSend}>
            <div className="tabs" style={{ marginBottom: 4 }}>
              <button
                type="button"
                className={`tab ${composerMode === 'text' ? 'tab-active' : ''}`}
                onClick={() => setComposerMode('text')}
              >
                Text / Media
              </button>
              <button
                type="button"
                className={`tab ${composerMode === 'poll' ? 'tab-active' : ''}`}
                onClick={() => setComposerMode('poll')}
              >
                WhatsApp Poll
              </button>
              <button
                type="button"
                className={`tab ${composerMode === 'menu' ? 'tab-active' : ''}`}
                onClick={() => setComposerMode('menu')}
              >
                Quick Menu
              </button>
            </div>

            <label className="label">Recipient Phone Number</label>
            <input
              type="text"
              placeholder="98765 43210 or +91 98765-43210 or 0044 7911 123456"
              value={recipientPhone}
              onChange={(e) => setRecipientPhone(e.target.value)}
              required
            />

            {(composerMode === 'poll' || composerMode === 'menu') && (
              <>
                <label className="label">
                  {composerMode === 'poll' ? 'Poll Question' : 'Menu Prompt'}
                </label>
                <input
                  type="text"
                  placeholder="How can we help you today?"
                  value={pollQuestion}
                  onChange={(e) => setPollQuestion(e.target.value)}
                  required
                />
                <label className="label">Options (comma or newline separated, 2–12 choices)</label>
                <textarea
                  rows={3}
                  placeholder="Pricing, Book Demo, Talk to Support"
                  value={pollOptions}
                  onChange={(e) => setPollOptions(e.target.value)}
                  required
                />
              </>
            )}

            {composerMode === 'text' && (
              <>
          <div className="template-row">
              <label className="label" style={{ margin: 0 }}>Message Text</label>
              <div className="btn-row">
                {templates.length > 0 && (
                  <select
                    className="tone-select"
                    defaultValue=""
                    onChange={(e) => {
                      const tpl = templates.find((t) => t.id === e.target.value);
                      if (tpl) {
                        setMessageText(tpl.body);
                        if (Array.isArray(tpl.attachments) && tpl.attachments.length > 0) {
                          setAttachments(tpl.attachments);
                        }
                      }
                      e.target.value = '';
                    }}
                  >
                    <option value="">Insert template...</option>
                    {templates.map((t) => (
                      <option key={t.id} value={t.id}>{t.name}</option>
                    ))}
                  </select>
                )}
                {templates.length > 0 && (
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    onClick={() => setShowTplManager((p) => !p)}
                  >
                    {showTplManager ? 'Hide Templates' : `Manage (${templates.length})`}
                  </button>
                )}
              </div>
            </div>
            <textarea
              rows={4}
              placeholder="Write your WhatsApp message..."
              value={messageText}
              onChange={(e) => setMessageText(e.target.value)}
            />
            {messageText.trim() && (
              <div className="template-row">
                <input
                  type="text"
                  placeholder="Save message + attachments as template..."
                  value={newTemplateName}
                  onChange={(e) => setNewTemplateName(e.target.value)}
                  style={{ flex: 1, minWidth: 160 }}
                />
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  disabled={!newTemplateName.trim() || busyAction === 'save-tpl'}
                  onClick={() =>
                    runAction('save-tpl', async () => {
                      const saved = await createTemplate({
                        name: newTemplateName.trim(),
                        body: messageText,
                        attachments,
                      });
                      setTemplates((prev) => [saved, ...prev]);
                      setNewTemplateName('');
                      setFeedback({ type: 'success', text: `Saved template "${saved.name}".` });
                    })
                  }
                >
                  Save Template
                </button>
              </div>
            )}
            {showTplManager && templates.length > 0 && (
              <div className="tpl-manager">
                {templates.map((t) => (
                  <div key={t.id} className="followup-item">
                    <span>
                      <strong>{t.name}</strong>
                      {t.attachments?.length ? ` · ${t.attachments.length} attachment(s)` : ''}
                    </span>
                    <div className="btn-row">
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        onClick={() => {
                          setMessageText(t.body);
                          if (Array.isArray(t.attachments)) setAttachments(t.attachments);
                        }}
                      >
                        Load
                      </button>
                      <button
                        type="button"
                        className="btn btn-danger btn-sm"
                        onClick={() =>
                          runAction(`del-tpl-${t.id}`, async () => {
                            await deleteTemplate(t.id);
                            setTemplates((prev) => prev.filter((item) => item.id !== t.id));
                          })
                        }
                      >
                        Delete
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}

            <label className="label">Optional Attachments (Images: png/jpg/webp; Others: PDF)</label>
            <div className="attachment-inputs">
              <input
                type="url"
                placeholder="https://example.com/invoice.pdf"
                value={attachmentUrl}
                onChange={(e) => setAttachmentUrl(e.target.value)}
              />
              <input
                type="text"
                placeholder="Filename (e.g. invoice.pdf)"
                value={attachmentName}
                onChange={(e) => setAttachmentName(e.target.value)}
              />
              <button type="button" className="btn btn-secondary" onClick={handleAddAttachment}>
                Add
              </button>
            </div>

            {attachments.length > 0 && (
              <ul className="attachment-list">
                {attachments.map((att, idx) => (
                  <li key={`${att.url}-${idx}`}>
                    <span>{att.name} ({att.url})</span>
                    <button
                      type="button"
                      className="link-btn"
                      onClick={() => setAttachments((prev) => prev.filter((_, i) => i !== idx))}
                    >
                      Remove
                    </button>
                  </li>
                ))}
              </ul>
            )}
              </>
            )}

            <div className="btn-row">
              <button
                type="submit"
                className="btn btn-primary"
                disabled={!isConnected || busyAction !== null}
              >
                {busyAction === 'send'
                  ? 'Sending...'
                  : composerMode === 'poll'
                  ? 'Send WhatsApp Poll'
                  : composerMode === 'menu'
                  ? 'Send Quick Menu'
                  : 'Send via Gateway'}
              </button>

              {!isConnected && (
                <button
                  type="button"
                  className="btn btn-secondary"
                  onClick={handleOpenFallbackWeb}
                >
                  Fallback: Open WhatsApp Web (wa.me)
                </button>
              )}
            </div>
          </form>
        </section>
      </main>

          <section className="card logs-card">
            <h3>Live Socket.IO &amp; API Events ({tenantId})</h3>
            {logs.length === 0 ? (
              <p className="muted">No events recorded yet for this tenant.</p>
            ) : (
              <ul className="logs-list">
                {logs.map((entry) => (
                  <li key={entry.id}>
                    <span className="log-time">{entry.time}</span>
                    <code className="log-event">{entry.event}</code>
                    <span>{entry.detail}</span>
                  </li>
                ))}
              </ul>
            )}
          </section>
        </>
      )}

      {activeTab === 'campaigns' && (
        !planFeatures.campaigns ? (
          <section className="card">
            <h2>1-on-1 Campaigns Locked</h2>
            <p className="muted">
              1-on-1 paced broadcasts unlock on <strong>15-Day Starter (₹79)</strong> and above.
            </p>
            <button type="button" className="btn btn-primary btn-sm" onClick={() => setActiveTab('plans')}>
              Upgrade Plan →
            </button>
          </section>
        ) : (
        <Suspense fallback={<div className="card">Loading campaigns...</div>}>
          <CampaignsPanel
            tenantId={tenantId}
            campaigns={session.campaigns || []}
            templates={templates}
            prefillRecipients={campaignPrefill}
            isConnected={isConnected}
            maxRecipients={auth.user?.campaignMaxRecipients ?? 25}
            createCampaign={createCampaign}
            pauseCampaign={pauseCampaign}
            resumeCampaign={resumeCampaign}
            deleteCampaign={deleteCampaign}
            listSequences={listSequences}
            createSequence={createSequence}
            deleteSequence={deleteSequence}
            runAction={runAction}
            busyAction={busyAction}
            setFeedback={setFeedback}
          />
        </Suspense>
        )
      )}

      {activeTab === 'developer' && (
        !planFeatures.developerApi ? (
          <section className="card">
            <h2>API &amp; Outbound Webhooks Locked</h2>
            <p className="muted">
              Developer API keys (<code>/api/v1/*</code>), HMAC outbound webhooks, and multi-seat access unlock on{' '}
              <strong>Monthly Pro (₹499)</strong> and <strong>Monthly Business (₹1,299)</strong>.
            </p>
            <button type="button" className="btn btn-primary btn-sm" onClick={() => setActiveTab('plans')}>
              Upgrade Plan →
            </button>
          </section>
        ) : (
        <Suspense fallback={<div className="card">Loading developer tools...</div>}>
          <DeveloperPanel
            tenantId={tenantId}
            getDeveloperConfig={getDeveloperConfig}
            generateDeveloperApiKey={generateDeveloperApiKey}
            revokeDeveloperApiKey={revokeDeveloperApiKey}
            updateDeveloperWebhook={updateDeveloperWebhook}
            testDeveloperWebhook={testDeveloperWebhook}
            listTenantSeats={listTenantSeats}
            addTenantSeat={addTenantSeat}
            removeTenantSeat={removeTenantSeat}
            exportBackup={exportBackup}
            importBackup={importBackup}
            runAction={runAction}
            busyAction={busyAction}
            setFeedback={setFeedback}
          />
        </Suspense>
        )
      )}

      {activeTab === 'workflows' && (
        !planFeatures.workflows ? (
          <section className="card">
            <h2>Visual Flow Builder Locked</h2>
            <p className="muted">
              n8n-style Visual Flow Builder &amp; Quick Menus unlock on <strong>Weekly Pro (₹149)</strong>,{' '}
              <strong>Monthly Pro (₹499)</strong>, and <strong>Monthly Business (₹1,299)</strong>.
            </p>
            <button type="button" className="btn btn-primary btn-sm" onClick={() => setActiveTab('plans')}>
              Upgrade Plan →
            </button>
          </section>
        ) : (
        <Suspense fallback={<div className="card">Loading visual flow builder...</div>}>
          <WorkflowBuilder
            tenantId={tenantId}
            listWorkflows={listWorkflows}
            saveWorkflow={saveWorkflow}
            deleteWorkflow={deleteWorkflow}
            testWorkflow={testWorkflow}
            runAction={runAction}
            busyAction={busyAction}
            setFeedback={setFeedback}
          />
        </Suspense>
        )
      )}

      {activeTab === 'media-vault' && (
        <Suspense fallback={<div className="card">Loading Media Vault...</div>}>
          <MediaVaultPanel tenantId={tenantId} setFeedback={setFeedback} />
        </Suspense>
      )}

      {isAdmin && activeTab === 'upi-review' && (
        <Suspense fallback={<div className="card">Loading UPI Payment Review...</div>}>
          <PaymentsPanel
            tenantId={tenantId}
            runAction={runAction}
            busyAction={busyAction}
            setFeedback={setFeedback}
          />
        </Suspense>
      )}

      {activeTab === 'ai' && (
        <>
          {/* AI Auto-Reply & Persona Card */}
      <section className="card">
        <div className="card-header">
          <div>
            <h2>AI Auto-Reply &amp; Persona</h2>
            <p className="muted">
              Automatically replies to incoming 1-on-1 DMs{isAdmin ? <> using <code>{aiModel}</code></> : null}. Groups &amp;
              broadcasts are strictly blocked.
            </p>
          </div>
          <div className="badge-group">
            <span className="badge badge-info">Groups Blocked (@g.us)</span>
            <span className={`badge ${session.ai?.enabled ? 'badge-success' : 'badge-neutral'}`}>
              {session.ai?.enabled ? 'Auto-Reply On' : 'Auto-Reply Off'}
            </span>
          </div>
        </div>

        <form className="ai-form" onSubmit={handleSaveAiConfig}>
          <div className="template-row" style={{ marginBottom: 8 }}>
            <span className="label" style={{ margin: 0 }}>1-Click Industry Presets:</span>
            <div className="btn-row">
              {INDUSTRY_PRESETS.map((preset) => (
                <button
                  key={preset.id}
                  type="button"
                  className="chip chip-sm"
                  onClick={() => {
                    setAiPersonaName(preset.personaName);
                    setAiSystemPrompt(preset.systemPrompt);
                    setAiAutoQualify(preset.autoQualifyLeads);
                    setFeedback({ type: 'success', text: `Loaded "${preset.label}" preset — click Save Auto-Reply Settings to apply.` });
                  }}
                >
                  {preset.label}
                </button>
              ))}
            </div>
          </div>

          <div className="ai-toggles">
            <label className="checkbox-row">
              <input
                type="checkbox"
                checked={aiEnabled}
                onChange={(e) => setAiEnabled(e.target.checked)}
              />
              <span>Enable automatic replies for incoming direct messages</span>
            </label>

            <label className="checkbox-row">
              <input
                type="checkbox"
                checked={aiSkipQuietHours}
                onChange={(e) => setAiSkipQuietHours(e.target.checked)}
              />
              <span>Allow auto-replies during quiet hours (22:00–07:00)</span>
            </label>

            <label className="checkbox-row">
              <input
                type="checkbox"
                checked={aiAdaptiveTone}
                onChange={(e) => setAiAdaptiveTone(e.target.checked)}
              />
              <span>Adaptive Vibe &amp; Savage Mode (match tone &amp; clap back at slang)</span>
            </label>

            <label className="checkbox-row">
              <input
                type="checkbox"
                checked={aiAutoQualify}
                onChange={(e) => setAiAutoQualify(e.target.checked)}
              />
              <span>AI Auto-Qualify Leads (auto-tag New / Interested / Follow-Up / Converted &amp; fire webhook)</span>
            </label>

            <label className="checkbox-row">
              <input
                type="checkbox"
                checked={aiOrderLookupEnabled}
                onChange={(e) => setAiOrderLookupEnabled(e.target.checked)}
              />
              <span>E-Commerce Order Lookup Tool (let AI check live order status from your store API)</span>
            </label>

            {aiOrderLookupEnabled && (
              <div className="security-box" style={{ marginTop: 6 }}>
                <div className="split-inputs">
                  <input
                    type="url"
                    placeholder="https://store.com/api/orders?id={{order_id}}"
                    value={aiOrderLookupUrl}
                    onChange={(e) => setAiOrderLookupUrl(e.target.value)}
                  />
                  <input
                    type="password"
                    placeholder={session.ai?.hasOrderLookupHeader ? 'Auth header saved (leave blank to keep)' : 'Optional Authorization header'}
                    value={aiOrderLookupHeader}
                    onChange={(e) => setAiOrderLookupHeader(e.target.value)}
                  />
                </div>
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={() =>
                    runAction('test-order', async () => {
                      await saveAiConfig(buildAiPayload());
                      const res = await testOrderLookup('1001');
                      setFeedback({ type: 'success', text: `Order Lookup OK: ${res.summary}` });
                    })
                  }
                >
                  Test Order Lookup (#1001)
                </button>
              </div>
            )}

            <label className="checkbox-row">
              <input
                type="checkbox"
                checked={aiBusinessHoursEnabled}
                onChange={(e) => setAiBusinessHoursEnabled(e.target.checked)}
              />
              <span>Business Hours Auto-Schedule (include after-hours notice outside open hours)</span>
            </label>

            {aiBusinessHoursEnabled && (
              <div className="security-box" style={{ marginTop: 6 }}>
                <div className="split-inputs">
                  <input
                    type="number"
                    min={0}
                    max={23}
                    value={aiBusinessStart}
                    onChange={(e) => setAiBusinessStart(e.target.value)}
                    title="Open Hour (0-23)"
                  />
                  <input
                    type="number"
                    min={0}
                    max={23}
                    value={aiBusinessEnd}
                    onChange={(e) => setAiBusinessEnd(e.target.value)}
                    title="Close Hour (0-23)"
                  />
                </div>
                <input
                  type="text"
                  placeholder="After-hours message..."
                  value={aiAfterHoursMsg}
                  onChange={(e) => setAiAfterHoursMsg(e.target.value)}
                />
              </div>
            )}

            <label className="checkbox-row">
              <input
                type="checkbox"
                checked={aiDigestEnabled}
                onChange={(e) => setAiDigestEnabled(e.target.checked)}
              />
              <span>Daily Owner Morning Digest (WhatsApp summary of leads, bookings &amp; replies)</span>
            </label>

            {aiDigestEnabled && (
              <div className="row" style={{ marginTop: 6 }}>
                <input
                  type="text"
                  placeholder="Owner WhatsApp phone (blank = self)"
                  value={aiDigestPhone}
                  onChange={(e) => setAiDigestPhone(e.target.value)}
                />
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  disabled={!isConnected || busyAction === 'send-digest'}
                  onClick={() =>
                    runAction('send-digest', async () => {
                      const res = await sendMorningDigest(aiDigestPhone);
                      setFeedback({ type: 'success', text: `Morning Digest sent to ${res.phone}.` });
                    })
                  }
                >
                  Send Digest Now
                </button>
              </div>
            )}

            <label className="checkbox-row">
              <input
                type="checkbox"
                checked={aiMediaRepliesEnabled}
                onChange={(e) => setAiMediaRepliesEnabled(e.target.checked)}
              />
              <span>Voice Note &amp; Image Replies (understand audio notes &amp; photos)</span>
            </label>

            <label className="checkbox-row">
              <input
                type="checkbox"
                checked={aiReactionsEnabled}
                onChange={(e) => setAiReactionsEnabled(e.target.checked)}
              />
              <span>Smart Emoji Reactions (react with 🙏 😂 🔥 💀 👀 🎧 when replying)</span>
            </label>

            <label className="checkbox-row">
              <input
                type="checkbox"
                checked={aiDocumentRepliesEnabled}
                onChange={(e) => setAiDocumentRepliesEnabled(e.target.checked)}
              />
              <span>PDF &amp; Document Reader (summarize &amp; answer questions from .pdf / .txt / .csv)</span>
            </label>

            <label className="checkbox-row">
              <input
                type="checkbox"
                checked={aiStickerRepliesEnabled}
                onChange={(e) => setAiStickerRepliesEnabled(e.target.checked)}
              />
              <span>Sticker Meme Vision (see incoming WhatsApp stickers &amp; react)</span>
            </label>

            <label className="checkbox-row">
              <input
                type="checkbox"
                checked={aiSelfCopilotEnabled}
                onChange={(e) => setAiSelfCopilotEnabled(e.target.checked)}
              />
              <span>"Message Yourself" AI Copilot (use your WhatsApp self-chat as private AI assistant)</span>
            </label>

            <label className="checkbox-row">
              <input
                type="checkbox"
                checked={aiSlashCommandsEnabled}
                onChange={(e) => setAiSlashCommandsEnabled(e.target.checked)}
              />
              <span>Slash Commands (/help, /imagine, /meme, /voice, /roast, /tldr, /translate, /busy, /remind)</span>
            </label>

            <label className="checkbox-row">
              <input
                type="checkbox"
                checked={aiImageGenEnabled}
                onChange={(e) => setAiImageGenEnabled(e.target.checked)}
              />
              <span>AI Image &amp; Meme Generator (/imagine &amp; /meme)</span>
            </label>

            <label className="checkbox-row">
              <input
                type="checkbox"
                checked={aiLinkReaderEnabled}
                onChange={(e) => setAiLinkReaderEnabled(e.target.checked)}
              />
              <span>Link &amp; YouTube Reader (safely read shared URLs &amp; YouTube videos)</span>
            </label>

            <label className="checkbox-row">
              <input
                type="checkbox"
                checked={aiAutoLanguageVoice}
                onChange={(e) => setAiAutoLanguageVoice(e.target.checked)}
              />
              <span>Smart Bilingual Voice Auto-Switch (auto-switch Hindi &amp; English neural voices)</span>
            </label>

            <label className="checkbox-row">
              <input
                type="checkbox"
                checked={aiTypingWhileThinking}
                onChange={(e) => setAiTypingWhileThinking(e.target.checked)}
              />
              <span>Show Live Typing / Recording Status While AI Is Thinking</span>
            </label>

            <label className="checkbox-row">
              <input
                type="checkbox"
                checked={aiFloodShieldEnabled}
                onChange={(e) => setAiFloodShieldEnabled(e.target.checked)}
              />
              <span>Anti-Spam Flood Shield (auto-cooldown rapid spam bursts)</span>
            </label>

            <label className="checkbox-row">
              <input
                type="checkbox"
                checked={aiAutoLanguageMatch}
                onChange={(e) => setAiAutoLanguageMatch(e.target.checked)}
              />
              <span>Multi-Language Auto-Match (reply in customer&apos;s native language)</span>
            </label>

            <label className="checkbox-row">
              <input
                type="checkbox"
                checked={aiSpamShieldEnabled}
                onChange={(e) => setAiSpamShieldEnabled(e.target.checked)}
              />
              <span>Smart Abusive &amp; Phishing Link Shield (auto-block + Self-Chat alert)</span>
            </label>
          </div>

          {isAdmin && (
            <>
              <div className="ai-grid" style={{ marginBottom: 12 }}>
                <div>
                  <label className="label">Payment Mode</label>
                  <select value={aiUpiMode} onChange={(e) => setAiUpiMode(e.target.value)}>
                    <option value="real">🟢 Real / Live UPI Payments</option>
                    <option value="test">🧪 Test / Sandbox Mode (No real charge)</option>
                    <option value="off">⛔ Off (Disable Payment Services)</option>
                  </select>
                </div>
                <div>
                  <label className="label">UPI Payment ID (for AI &amp; Flow UPI links)</label>
                  <input
                    type="text"
                    value={aiUpiId}
                    onChange={(e) => setAiUpiId(e.target.value)}
                    placeholder="e.g. yourbusiness@okicici"
                  />
                </div>
                <div>
                  <label className="label">Merchant Display Name</label>
                  <input
                    type="text"
                    value={aiMerchantName}
                    onChange={(e) => setAiMerchantName(e.target.value)}
                    placeholder="e.g. WhatsApp AI Studio"
                  />
                </div>
                <div>
                  <label className="label">
                    ZapUPI Key (0% Fee Auto-Verify){session.ai?.hasZapUpiKey ? ` · Saved (${session.ai.zapUpiKeyMasked})` : ''}
                  </label>
                  <input
                    type="password"
                    value={aiZapUpiKey}
                    onChange={(e) => setAiZapUpiKey(e.target.value)}
                    placeholder={session.ai?.hasZapUpiKey ? 'Leave blank to keep saved key' : 'Enter your ZapUPI API key'}
                  />
                </div>
              </div>

              <div className="subpanel" style={{ marginBottom: 12, display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                <span className="muted" style={{ margin: 0 }}>
                  Review incoming UTRs, upload payment screenshots, and approve/reject payments in <strong>UPI Review</strong>.
                </span>
                <button type="button" className="btn btn-secondary btn-sm" onClick={() => setActiveTab('upi-review')}>
                  Open UPI Review →
                </button>
              </div>
            </>
          )}

          {aiSpamBlockedSenders.length > 0 && (
            <div className="subpanel" style={{ marginBottom: 12 }}>
              <span className="label">Spam-Blocked Senders ({aiSpamBlockedSenders.length})</span>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginTop: 6 }}>
                {aiSpamBlockedSenders.map((sender) => (
                  <button
                    key={sender}
                    type="button"
                    className="chip"
                    onClick={() =>
                      runAction(`unblock-${sender}`, async () => {
                        await fetch(`${import.meta.env.VITE_API_URL || ''}/api/whatsapp/spam-shield/unblock`, {
                          method: 'POST',
                          credentials: 'include',
                          headers: { 'Content-Type': 'application/json', 'x-tenant-id': tenantId },
                          body: JSON.stringify({ sender }),
                        });
                        setAiSpamBlockedSenders((prev) => prev.filter((x) => x !== sender));
                        setFeedback({ type: 'success', text: `Unblocked ${sender}` });
                      })
                    }
                  >
                    {sender} ✕
                  </button>
                ))}
              </div>
            </div>
          )}

          <div className="subpanel" style={{ marginBottom: 12 }}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
              <span className="label" style={{ margin: 0 }}>1-Click Industry Starter Packs</span>
              <div className="btn-row">
                {INDUSTRY_STARTER_PACKS.map((pack) => (
                  <button
                    key={pack.id}
                    type="button"
                    className="btn btn-secondary btn-sm"
                    onClick={() => {
                      setAiPersonaName(pack.personaName);
                      setAiSystemPrompt(pack.systemPrompt);
                      setAiKeywordTriggers(pack.keywords);
                      setAiKnowledgeBase(pack.knowledgeBase);
                      setFeedback({ type: 'success', text: `Loaded "${pack.label}" starter pack! Click Save AI Settings to apply.` });
                    }}
                  >
                    {pack.label}
                  </button>
                ))}
              </div>
            </div>
          </div>

          <div className="ai-grid">
            {isAdmin && (
              <>
                <div>
                  <label className="label">Provider</label>
                  <select
                    value={aiProvider}
                    onChange={(e) => {
                      const next = e.target.value;
                      setAiProvider(next);
                      if (PROVIDER_URLS[next]) {
                        setAiBaseUrl(PROVIDER_URLS[next]);
                      }
                    }}
                  >
                    <option value="nvidia">NVIDIA NIM (integrate.api.nvidia.com)</option>
                    <option value="openrouter">OpenRouter (openrouter.ai)</option>
                    <option value="custom">Custom OpenAI-Compatible Endpoint</option>
                  </select>
                </div>

                <div>
                  <label className="label">Model ID (Text)</label>
                  <input
                    type="text"
                    value={aiModel}
                    onChange={(e) => setAiModel(e.target.value)}
                    placeholder="nvidia/nemotron-3-ultra-550b-a55b"
                    required
                  />
                </div>

                <div>
                  <label className="label">Vision Model (Images)</label>
                  <input
                    type="text"
                    value={aiVisionModel}
                    onChange={(e) => setAiVisionModel(e.target.value)}
                    placeholder="nvidia/nemotron-3.5-super-vl-120b-a12b"
                  />
                </div>

                <div>
                  <label className="label">Audio Model (Voice Notes)</label>
                  <input
                    type="text"
                    value={aiAudioModel}
                    onChange={(e) => setAiAudioModel(e.target.value)}
                    placeholder="nvidia/nemotron-3-nano-omni-30b-a3b-reasoning"
                  />
                </div>

                <div>
                  <label className="label">API Base URL</label>
                  <input
                    type="url"
                    value={aiBaseUrl}
                    onChange={(e) => setAiBaseUrl(e.target.value)}
                    placeholder="https://integrate.api.nvidia.com/v1"
                    required
                  />
                </div>
              </>
            )}

            <div>
              <label className="label">
                API Key Mode{' '}
                {session.ai?.hasApiKey ? (
                  <span className="muted">
                    ({session.ai.apiKeySource === 'env' ? 'Using Shared Host Key' : `Personal: ${session.ai.apiKeyMasked}`})
                  </span>
                ) : session.ai?.allowSharedAiKey === false ? (
                  <span className="muted">(Personal Key Required)</span>
                ) : null}
              </label>
              <select
                value={session.ai?.allowSharedAiKey === false ? 'personal' : aiKeyMode}
                disabled={session.ai?.allowSharedAiKey === false}
                onChange={(e) => setAiKeyMode(e.target.value)}
              >
                <option value="shared">Shared Host Key (Included in Plan)</option>
                <option value="personal">Personal API Key (BYO Key)</option>
              </select>
            </div>

            {(aiKeyMode === 'personal' || session.ai?.allowSharedAiKey === false) && (
              <div>
                <label className="label">Personal API Key</label>
                <input
                  type="password"
                  value={aiApiKey}
                  onChange={(e) => setAiApiKey(e.target.value)}
                  placeholder={session.ai?.apiKeySource === 'tenant' ? 'Leave blank to keep saved key' : 'Enter your API key'}
                />
              </div>
            )}

            <div>
              <label className="label">Persona / Assistant Name</label>
              <input
                type="text"
                value={aiPersonaName}
                onChange={(e) => setAiPersonaName(e.target.value)}
                placeholder="e.g. Guru Assistant"
              />
            </div>

            <div>
              <label className="label">Temperature (0–2)</label>
              <input
                type="number"
                min="0"
                max="2"
                step="0.1"
                value={aiTemperature}
                onChange={(e) => setAiTemperature(e.target.value)}
              />
            </div>

            <div>
              <label className="label">Max Tokens</label>
              <input
                type="number"
                min="64"
                max="16384"
                step="64"
                value={aiMaxTokens}
                onChange={(e) => setAiMaxTokens(e.target.value)}
              />
            </div>

            <div>
              <label className="label">Message Batching (Debounce Window)</label>
              <select
                value={String(aiDebounceMs)}
                onChange={(e) => setAiDebounceMs(Number(e.target.value))}
              >
                <option value="0">Instant (No Batching)</option>
                <option value="2000">2 seconds</option>
                <option value="3500">3.5 seconds (Recommended)</option>
                <option value="5000">5 seconds</option>
                <option value="8000">8 seconds</option>
              </select>
            </div>

            <div>
              <label className="label">Voice Note Replies (AI Speaks Back)</label>
              <select
                value={aiVoiceReplyMode}
                onChange={(e) => setAiVoiceReplyMode(e.target.value)}
              >
                <option value="match_voice">Match incoming voice notes (Recommended)</option>
                <option value="always">Always reply with voice notes</option>
                <option value="off">Off (Text replies only)</option>
              </select>
            </div>

            <div>
              <label className="label">TTS Neural Voice</label>
              <select
                value={aiVoiceName}
                onChange={(e) => setAiVoiceName(e.target.value)}
              >
                <option value="en-IN-PrabhatNeural">India Male (Prabhat)</option>
                <option value="en-IN-NeerjaNeural">India Female (Neerja)</option>
                <option value="hi-IN-MadhurNeural">Hindi / Hinglish Male (Madhur)</option>
                <option value="hi-IN-SwaraNeural">Hindi / Hinglish Female (Swara)</option>
                <option value="en-US-AndrewNeural">US Male (Andrew)</option>
                <option value="en-US-AvaNeural">US Female (Ava)</option>
                <option value="en-GB-RyanNeural">UK Male (Ryan)</option>
              </select>
            </div>

            <div>
              <label className="label">VIP / Client Voice (optional)</label>
              <select
                value={aiVipVoiceName}
                onChange={(e) => setAiVipVoiceName(e.target.value)}
              >
                <option value="">Same as Default Voice</option>
                <option value="en-US-AndrewNeural">US Male (Andrew - Calm)</option>
                <option value="en-US-AvaNeural">US Female (Ava - Crisp)</option>
                <option value="en-IN-NeerjaNeural">India Female (Neerja)</option>
                <option value="en-IN-PrabhatNeural">India Male (Prabhat)</option>
                <option value="en-GB-RyanNeural">UK Male (Ryan)</option>
              </select>
            </div>

            <div>
              <label className="label">Flood Max Msgs (per window)</label>
              <input
                type="number"
                min="2"
                max="50"
                value={aiFloodMaxMessages}
                onChange={(e) => setAiFloodMaxMessages(e.target.value)}
              />
            </div>

            <div>
              <label className="label">Flood Window (sec) / Cooldown (min)</label>
              <div className="split-inputs">
                <input
                  type="number"
                  min="5"
                  max="300"
                  value={aiFloodWindowSeconds}
                  onChange={(e) => setAiFloodWindowSeconds(e.target.value)}
                />
                <input
                  type="number"
                  min="1"
                  max="120"
                  value={aiFloodCooldownMinutes}
                  onChange={(e) => setAiFloodCooldownMinutes(e.target.value)}
                />
              </div>
            </div>

            {isAdmin && (
              <>
                <div>
                  <label className="label">Image Gen Model (/imagine, /meme)</label>
                  <input
                    type="text"
                    value={aiImageGenModel}
                    onChange={(e) => setAiImageGenModel(e.target.value)}
                    placeholder="black-forest-labs/flux.1-schnell"
                  />
                </div>

                <div>
                  <label className="label">Custom Image Endpoint (blank = NVIDIA FLUX → free fallback)</label>
                  <input
                    type="url"
                    value={aiImageGenEndpoint}
                    onChange={(e) => setAiImageGenEndpoint(e.target.value)}
                    placeholder="https://ai.api.nvidia.com/v1/genai/black-forest-labs/flux.1-schnell"
                  />
                </div>
              </>
            )}

            <div>
              <label className="label">Trigger Keywords (optional, comma-separated)</label>
              <input
                type="text"
                value={aiKeywordTriggers}
                onChange={(e) => setAiKeywordTriggers(e.target.value)}
                placeholder="Blank = reply to all DMs (e.g. price, help, order)"
              />
            </div>

            <div>
              <label className="label">Ignore Keywords (optional, comma-separated)</label>
              <input
                type="text"
                value={aiIgnoreKeywords}
                onChange={(e) => setAiIgnoreKeywords(e.target.value)}
                placeholder="e.g. stop, unsubscribe"
              />
            </div>
          </div>

          <label className="label">System Prompt / Instructions</label>
          <textarea
            rows={2}
            value={aiSystemPrompt}
            onChange={(e) => setAiSystemPrompt(e.target.value)}
          />

          <div className="subpanel" style={{ marginBottom: 12 }}>
            <span className="label">Custom PDF Invoice Branding</span>
            <div className="ai-grid" style={{ marginTop: 6 }}>
              <input
                type="text"
                value={invBizName}
                onChange={(e) => setInvBizName(e.target.value)}
                placeholder="Business Name (e.g. Sharma Clinic)"
              />
              <input
                type="text"
                value={invTaxId}
                onChange={(e) => setInvTaxId(e.target.value)}
                placeholder="GST / Tax ID (optional)"
              />
              <input
                type="text"
                value={invAddress}
                onChange={(e) => setInvAddress(e.target.value)}
                placeholder="Business Address"
              />
              <input
                type="text"
                value={invFooter}
                onChange={(e) => setInvFooter(e.target.value)}
                placeholder="Invoice Footer Note"
              />
            </div>
          </div>

          <div className="subpanel" style={{ marginBottom: 12 }}>
            <span className="label">Growth &amp; Conversion Suite (Sheets Sync, Cart, Reviews, Nudge, Handoff)</span>
            <div className="ai-grid" style={{ marginTop: 6 }}>
              <div>
                <label className="label">Google Sheets Webhook URL (Apps Script)</label>
                <div className="btn-row">
                  <input
                    type="url"
                    value={sheetsWebhookUrl}
                    onChange={(e) => setSheetsWebhookUrl(e.target.value)}
                    placeholder="https://script.google.com/macros/s/.../exec"
                    style={{ flex: 1 }}
                  />
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    onClick={() =>
                      runAction('sync-sheets', async () => {
                        await api(`/api/tenants/${tenantId}/leads/sync-sheets`, {
                          method: 'POST',
                          body: JSON.stringify({ webhookUrl: sheetsWebhookUrl }),
                        });
                        setFeedback({ type: 'success', text: 'Leads synced to Google Sheets!' });
                      })
                    }
                  >
                    Sync Now
                  </button>
                </div>
              </div>
              <div>
                <label className="label">Ad Attribution Rules (keyword=Source per line)</label>
                <textarea
                  rows={2}
                  value={adAttrRules}
                  onChange={(e) => setAdAttrRules(e.target.value)}
                  placeholder={'reel=Instagram Reel\nfb=Facebook Ad'}
                />
              </div>
              <div>
                <label className="check-row">
                  <input
                    type="checkbox"
                    checked={cartEnabled}
                    onChange={(e) => setCartEnabled(e.target.checked)}
                  />
                  <span>Interactive WhatsApp Order Cart (menu / 1,2 / checkout)</span>
                </label>
                <label className="check-row" style={{ marginTop: 6 }}>
                  <input
                    type="checkbox"
                    checked={handoffSummaryEnabled}
                    onChange={(e) => setHandoffSummaryEnabled(e.target.checked)}
                  />
                  <span>AI Smart Handoff Summary on Human Takeover</span>
                </label>
                {handoffSummaryEnabled && (
                  <input
                    type="text"
                    value={ownerAlertPhone}
                    onChange={(e) => setOwnerAlertPhone(e.target.value)}
                    placeholder="Owner WhatsApp Phone (blank = self-chat)"
                    style={{ marginTop: 6 }}
                  />
                )}
              </div>
              <div>
                <label className="check-row">
                  <input
                    type="checkbox"
                    checked={autoNudgeEnabled}
                    onChange={(e) => setAutoNudgeEnabled(e.target.checked)}
                  />
                  <span>Smart Unanswered-Lead Nudge</span>
                </label>
                {autoNudgeEnabled && (
                  <div style={{ display: 'flex', gap: 6, marginTop: 6 }}>
                    <input
                      type="number"
                      min="1"
                      max="48"
                      value={autoNudgeHours}
                      onChange={(e) => setAutoNudgeHours(e.target.value)}
                      style={{ width: 70 }}
                      title="Delay hours"
                    />
                    <input
                      type="text"
                      value={autoNudgeMessage}
                      onChange={(e) => setAutoNudgeMessage(e.target.value)}
                      placeholder="Follow-up nudge message..."
                      style={{ flex: 1 }}
                    />
                  </div>
                )}
              </div>
              <div>
                <label className="check-row">
                  <input
                    type="checkbox"
                    checked={reviewCollectorEnabled}
                    onChange={(e) => setReviewCollectorEnabled(e.target.checked)}
                  />
                  <span>Auto Google-Review Collector (after Converted)</span>
                </label>
                {reviewCollectorEnabled && (
                  <div style={{ display: 'flex', gap: 6, marginTop: 6 }}>
                    <input
                      type="url"
                      value={googleReviewUrl}
                      onChange={(e) => setGoogleReviewUrl(e.target.value)}
                      placeholder="https://g.page/r/.../review"
                      style={{ flex: 1 }}
                    />
                    <input
                      type="number"
                      min="0"
                      max="72"
                      value={reviewDelayHours}
                      onChange={(e) => setReviewDelayHours(e.target.value)}
                      style={{ width: 70 }}
                      title="Delay hours"
                    />
                  </div>
                )}
              </div>
            </div>
          </div>

          <div className="template-row">
            <label className="label" style={{ margin: 0 }}>Knowledge Base / FAQs / Business Info (injected into context)</label>
            <div className="btn-row">
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={() => {
                  setAiKnowledgeBase(
                    [
                      'Business: WhatsApp AI Studio (https://www.whatsaapapiservice.in/)',
                      'Support Hours: 9:00 AM - 8:00 PM IST (Mon-Sat)',
                      'Plans & Pricing:',
                      '- 15-Day Starter: ₹79 / 15 days (1 workspace, 150 AI msgs/day, 15 AI images/day, 100 campaign contacts)',
                      '- Weekly Pro: ₹149 / 7 days (2 workspaces, 250 AI msgs/day, Visual Flow Builder, 150 campaign contacts)',
                      '- Monthly Pro: ₹499 / 30 days (3 workspaces, 500 AI msgs/day, Flow Builder, API & Webhooks, 500 campaign contacts)',
                      '- Monthly Business: ₹1,299 / 30 days (10 workspaces, 2,000 AI msgs/day, 2,000 campaign contacts, All Features)',
                      'Key Features: 24/7 AI Auto-Reply, Media Vault (auto-send PDFs/images), Visual Flow Builder & Quick Menus, Paced 1-on-1 Campaigns (anti-ban), Chats & Leads CRM, Installable Cloud Desktop App (PWA, no .exe download), Passwordless WhatsApp OTP Sign-In.',
                      'How to Start: Visit https://www.whatsaapapiservice.in/, sign up or sign in with WhatsApp OTP, scan the QR code in Device & Messaging, and enable AI Auto-Reply.',
                    ].join('\n')
                  );
                  setFeedback({ type: 'success', text: 'Filled Knowledge Base with WhatsApp AI Studio site info. Click Save AI Settings to apply.' });
                }}
              >
                Fill Site Info
              </button>
              <label className="btn btn-secondary btn-sm" style={{ cursor: 'pointer' }}>
                Import PDF / TXT
              <input
                type="file"
                accept=".pdf,.txt,.md,.csv"
                style={{ display: 'none' }}
                onChange={async (e) => {
                  const file = e.target.files?.[0];
                  if (!file) return;
                  const buf = await file.arrayBuffer();
                  const bytes = new Uint8Array(buf);
                  let bin = '';
                  for (let i = 0; i < bytes.length; i += 1) bin += String.fromCharCode(bytes[i]);
                  const contentBase64 = btoa(bin);
                  e.target.value = '';
                  await runAction('kb-file', async () => {
                    const res = await importKnowledgeBase({ mode: 'file', fileName: file.name, contentBase64, append: true });
                    setAiKnowledgeBase(res.knowledgeBase);
                    setFeedback({ type: 'success', text: `Imported ${res.importedChars} chars from ${res.source}.` });
                  });
                }}
              />
              </label>
            </div>
          </div>
          <div className="kb-importer">
            <input
              type="url"
              placeholder="Import FAQ / product page URL (https://...)"
              value={kbImportUrl}
              onChange={(e) => setKbImportUrl(e.target.value)}
            />
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              disabled={!kbImportUrl.trim() || busyAction === 'kb-url'}
              onClick={() =>
                runAction('kb-url', async () => {
                  const res = await importKnowledgeBase({ mode: 'url', url: kbImportUrl.trim(), append: true });
                  setAiKnowledgeBase(res.knowledgeBase);
                  setKbImportUrl('');
                  setFeedback({ type: 'success', text: `Imported ${res.importedChars} chars from ${res.source}.` });
                })
              }
            >
              Import URL
            </button>
          </div>
          <textarea
            rows={3}
            value={aiKnowledgeBase}
            onChange={(e) => setAiKnowledgeBase(e.target.value)}
            placeholder="Hours: 9 AM - 6 PM IST. Pricing, website, policies, or personal rules..."
          />

          <div className="btn-row">
            <button type="submit" className="btn btn-primary" disabled={busyAction !== null}>
              {busyAction === 'save-ai' ? 'Saving...' : 'Save Auto-Reply Settings'}
            </button>
            <button
              type="button"
              className="btn btn-secondary"
              disabled={busyAction !== null}
              onClick={handleTestAi}
            >
              {busyAction === 'test-ai' ? 'Testing...' : 'Test AI Connection'}
            </button>
            <button
              type="button"
              className="btn btn-secondary"
              disabled={busyAction !== null}
              onClick={() =>
                runAction('clear-ai', async () => {
                  await clearAiHistory();
                  setFeedback({ type: 'success', text: 'Cleared all AI chat memory.' });
                })
              }
            >
              Clear All Chat Memory
            </button>
          </div>

          {aiTestResult && (
            <div className="alert alert-success">
              <strong>AI Test Reply ({aiTestResult.latencyMs}ms):</strong> {aiTestResult.replyText}
            </div>
          )}

          <div className="voice-tester-box">
            <label className="label">Interactive TTS Voice Tester</label>
            <div className="voice-tester-row">
              <input
                type="text"
                value={voicePreviewText}
                onChange={(e) => setVoicePreviewText(e.target.value)}
                placeholder="Type English or Hindi/Hinglish text to preview voice..."
              />
              <button
                type="button"
                className="btn btn-secondary"
                disabled={busyAction !== null}
                onClick={() =>
                  runAction('voice-test', async () => {
                    const res = await testVoice({
                      text: voicePreviewText,
                      voice: aiVoiceName,
                      autoLanguageVoice: aiAutoLanguageVoice,
                    });
                    setVoicePreviewAudio({
                      src: `data:${res.mimetype};base64,${res.audioBase64}`,
                      voice: res.voice,
                      format: res.format,
                    });
                    setFeedback({ type: 'success', text: `Synthesized preview with ${res.voice} (${res.format}).` });
                  })
                }
              >
                {busyAction === 'voice-test' ? 'Generating...' : 'Test Voice'}
              </button>
            </div>
            {voicePreviewAudio && (
              <div className="voice-player-wrap">
                <audio controls src={voicePreviewAudio.src} />
                <span className="muted">Voice: {voicePreviewAudio.voice} ({voicePreviewAudio.format})</span>
              </div>
            )}
          </div>

          <div className="voice-tester-box">
            <label className="label">Interactive AI Image &amp; Meme Tester (/imagine &amp; /meme)</label>
            <div className="voice-tester-row">
              <input
                type="text"
                value={imageGenPrompt}
                onChange={(e) => setImageGenPrompt(e.target.value)}
                placeholder="Describe artwork OR meme (e.g. Me at 3AM | Debugging production)..."
              />
              <button
                type="button"
                className="btn btn-primary btn-sm"
                disabled={busyAction !== null}
                onClick={() =>
                  runAction('img-gen', async () => {
                    const res = await generateImagePreview({ prompt: imageGenPrompt, mode: 'imagine' });
                    setImageGenPreview({
                      src: `data:${res.mimetype};base64,${res.imageBase64}`,
                      model: res.model,
                      mode: res.mode,
                      latencyMs: res.latencyMs,
                    });
                    setFeedback({ type: 'success', text: `Generated image via ${res.model} in ${res.latencyMs}ms.` });
                  })
                }
              >
                {busyAction === 'img-gen' ? 'Drawing...' : 'Generate Image'}
              </button>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                disabled={busyAction !== null}
                onClick={() =>
                  runAction('meme-gen', async () => {
                    const res = await generateImagePreview({ prompt: imageGenPrompt, mode: 'meme' });
                    setImageGenPreview({
                      src: `data:${res.mimetype};base64,${res.imageBase64}`,
                      model: res.model,
                      mode: res.mode,
                      latencyMs: res.latencyMs,
                    });
                    setFeedback({ type: 'success', text: `Generated meme via ${res.model} in ${res.latencyMs}ms.` });
                  })
                }
              >
                {busyAction === 'meme-gen' ? 'Drawing...' : 'Create Meme'}
              </button>
            </div>
            {imageGenPreview && (
              <div className="img-preview-wrap">
                <img src={imageGenPreview.src} alt="Generated preview" className="generated-preview-img" />
                <div className="badge-group">
                  <span className="muted">Model: {imageGenPreview.model} · {imageGenPreview.latencyMs}ms</span>
                  <a
                    href={imageGenPreview.src}
                    download={`ai-${imageGenPreview.mode}.jpg`}
                    className="btn btn-secondary btn-sm"
                  >
                    Download Image
                  </a>
                </div>
              </div>
            )}
          </div>
        </form>
      </section>

      {/* Away / Busy Mode, Catch-Up Digest & Reminders Row */}
      <section className="grid">
        <div className="card">
          <div className="card-header">
            <div>
              <h2>Busy / Sleep Mode &amp; Catch-Up Digest</h2>
              <p className="muted">1-tap status (or text yourself <code>/busy sleeping</code> &amp; <code>/back</code>)</p>
            </div>
            <span className={`badge ${session.ai?.busyModeEnabled ? 'badge-warn' : 'badge-success'}`}>
              {session.ai?.busyModeEnabled ? `Away: ${session.ai.busyProfile}` : 'Online'}
            </span>
          </div>

          <div className="busy-pills">
            {[
              { id: 'none', label: 'Online (Off)', enabled: false },
              { id: 'sleeping', label: 'Sleeping 🌙', enabled: true },
              { id: 'meeting', label: 'In Class / Meeting 🎓', enabled: true },
              { id: 'driving', label: 'Driving 🚗', enabled: true },
              { id: 'custom', label: 'Custom Away', enabled: true },
            ].map((preset) => {
              const active = preset.enabled
                ? session.ai?.busyModeEnabled && session.ai?.busyProfile === preset.id
                : !session.ai?.busyModeEnabled;
              return (
                <button
                  key={preset.id}
                  type="button"
                  className={`pill ${active ? 'pill-active' : ''}`}
                  disabled={busyAction !== null}
                  onClick={() =>
                    runAction(`busy-${preset.id}`, () =>
                      setBusyMode({
                        enabled: preset.enabled,
                        profile: preset.id,
                        message: preset.id === 'custom' ? busyMessageInput : undefined,
                      })
                    )
                  }
                >
                  {preset.label}
                </button>
              );
            })}
          </div>

          <div className="manual-pause-row">
            <input
              type="text"
              value={busyMessageInput}
              onChange={(e) => setBusyMessageInput(e.target.value)}
              placeholder="Custom away note (e.g. In lab until 5 PM)"
            />
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              disabled={busyAction !== null}
              onClick={() =>
                runAction('busy-custom-save', () =>
                  setBusyMode({
                    enabled: true,
                    profile: session.ai?.busyProfile && session.ai?.busyProfile !== 'none'
                      ? session.ai.busyProfile
                      : 'custom',
                    message: busyMessageInput,
                  })
                )
              }
            >
              Set Note
            </button>
          </div>

          <div className="card-header" style={{ marginTop: 10 }}>
            <strong>Missed Messages Catch-Up ({session.catchupDigest?.length ?? 0})</strong>
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              disabled={busyAction !== null || !(session.catchupDigest?.length > 0)}
              onClick={() => runAction('clear-catchup', () => clearCatchupDigest())}
            >
              Clear Digest
            </button>
          </div>

          <div className="digest-list">
            {(session.catchupDigest || []).length === 0 ? (
              <p className="muted">No missed messages logged while in Busy Mode.</p>
            ) : (
              session.catchupDigest.slice(0, 12).map((item) => (
                <div key={item.id} className="digest-item">
                  <div className="chat-thread-top">
                    <strong>{item.pushName || item.jid}</strong>
                    <div className="badge-group">
                      {item.urgent && <span className="mini-pill mini-paused">Urgent</span>}
                      {item.isVip && <span className="mini-pill mini-polite">VIP</span>}
                    </div>
                  </div>
                  <div className="muted">{item.snippet}</div>
                </div>
              ))
            )}
          </div>
        </div>

        <div className="card">
          <div className="card-header">
            <div>
              <h2>Scheduled WhatsApp Reminders</h2>
              <p className="muted">Also works in self-chat via <code>/remind 15m check notes</code></p>
            </div>
            <span className="badge badge-neutral">
              {(session.reminders || []).filter((r) => r.status === 'pending').length} Pending
            </span>
          </div>

          <form
            className="send-form"
            onSubmit={(e) => {
              e.preventDefault();
              runAction('create-reminder', async () => {
                await createReminder({
                  target: reminderTarget,
                  when: reminderWhen,
                  message: reminderText,
                });
                setReminderText('');
                setFeedback({ type: 'success', text: 'Reminder scheduled and synced to Postgres.' });
              });
            }}
          >
            <div className="split-inputs">
              <div>
                <label className="label">When (e.g. 15m, 2h, 21:30)</label>
                <input
                  type="text"
                  value={reminderWhen}
                  onChange={(e) => setReminderWhen(e.target.value)}
                  placeholder="15m or 21:30"
                  required
                />
              </div>
              <div>
                <label className="label">Target (self or phone)</label>
                <input
                  type="text"
                  value={reminderTarget}
                  onChange={(e) => setReminderTarget(e.target.value)}
                  placeholder="self or 9876543210"
                />
              </div>
            </div>
            <label className="label">Reminder Note</label>
            <div className="manual-pause-row" style={{ marginTop: 0 }}>
              <input
                type="text"
                value={reminderText}
                onChange={(e) => setReminderText(e.target.value)}
                placeholder="Call client / submit form..."
                required
              />
              <button type="submit" className="btn btn-primary btn-sm" disabled={busyAction !== null}>
                Schedule
              </button>
            </div>
          </form>

          <div className="digest-list">
            {(session.reminders || []).length === 0 ? (
              <p className="muted">No reminders scheduled yet.</p>
            ) : (
              session.reminders.slice(0, 12).map((r) => (
                <div key={r.id} className="digest-item">
                  <div className="chat-thread-top">
                    <strong>#{r.id} · {new Date(r.dueAtMs).toLocaleString()}</strong>
                    <div className="badge-group">
                      <span className={`mini-pill ${r.status === 'pending' ? 'mini-media' : r.status === 'sent' ? 'mini-polite' : 'mini-paused'}`}>
                        {r.status}
                      </span>
                      {r.status === 'pending' && (
                        <button
                          type="button"
                          className="link-btn"
                          onClick={() => runAction(`cancel-rem-${r.id}`, () => deleteReminder(r.id))}
                        >
                          Cancel
                        </button>
                      )}
                    </div>
                  </div>
                  <div>{r.message}</div>
                </div>
              ))
            )}
          </div>
        </div>
      </section>

      {/* Per-Contact Controls & Human Takeover Card */}
      <section className="card">
        <div className="card-header">
          <div>
            <h2>Per-Contact Controls &amp; Human Takeover</h2>
            <p className="muted">
              Auto-pause AI when you reply manually, filter specific contacts, and manage persistent DM memory.
            </p>
          </div>
          <span className="badge badge-neutral">{contacts.length} Tracked Contacts</span>
        </div>

        <form className="ai-form" onSubmit={handleSaveContactRules}>
          <div className="ai-toggles">
            <label className="checkbox-row">
              <input
                type="checkbox"
                checked={humanTakeoverEnabled}
                onChange={(e) => setHumanTakeoverEnabled(e.target.checked)}
              />
              <span>Human Takeover: auto-pause AI when I reply from my phone or dashboard</span>
            </label>
          </div>

          <div className="ai-grid">
            <div>
              <label className="label">Human Takeover Pause (minutes, 0 = manual resume)</label>
              <input
                type="number"
                min="0"
                max="10080"
                value={humanTakeoverMinutes}
                onChange={(e) => setHumanTakeoverMinutes(e.target.value)}
              />
            </div>

            <div>
              <label className="label">Contact Filter Mode</label>
              <select value={contactFilterMode} onChange={(e) => setContactFilterMode(e.target.value)}>
                <option value="all">Reply to All Direct Messages</option>
                <option value="whitelist">Whitelist Only (reply only to listed)</option>
                <option value="blacklist">Blacklist (ignore listed contacts)</option>
              </select>
            </div>
          </div>

          <div className="ai-grid">
            <div>
              <label className="label">Whitelist Contacts (phones or @lid JIDs, comma/newline separated)</label>
              <textarea
                rows={2}
                value={whitelistText}
                onChange={(e) => setWhitelistText(e.target.value)}
                placeholder="98765 43210, 156912553316485@lid"
              />
            </div>
            <div>
              <label className="label">Blacklist Contacts (phones or @lid JIDs, comma/newline separated)</label>
              <textarea
                rows={2}
                value={blacklistText}
                onChange={(e) => setBlacklistText(e.target.value)}
                placeholder="98765 00000, 76454847062112@lid"
              />
            </div>
            <div>
              <label className="label">VIP / Client Polite Contacts (always polite, never savage)</label>
              <textarea
                rows={2}
                value={vipText}
                onChange={(e) => setVipText(e.target.value)}
                placeholder="98765 11111, client@s.whatsapp.net"
              />
            </div>
          </div>

          <div className="btn-row">
            <button type="submit" className="btn btn-primary" disabled={busyAction !== null}>
              {busyAction === 'save-contacts' ? 'Saving...' : 'Save Contact Rules'}
            </button>
          </div>
        </form>

        <div className="manual-pause-row">
          <input
            type="text"
            placeholder="Pause AI for phone or @lid JID (e.g. 98765 43210)"
            value={manualPauseTarget}
            onChange={(e) => setManualPauseTarget(e.target.value)}
          />
          <button
            type="button"
            className="btn btn-secondary"
            disabled={busyAction !== null || !manualPauseTarget.trim()}
            onClick={() =>
              runAction('pause-contact', async () => {
                const entry = await pauseContact(manualPauseTarget.trim(), Number(humanTakeoverMinutes));
                setManualPauseTarget('');
                setFeedback({ type: 'success', text: `Paused AI for ${entry.jid}` });
              })
            }
          >
            Pause AI
          </button>
        </div>

        {contacts.length === 0 ? (
          <p className="muted">No direct contacts have conversed with AI Assistant yet for this tenant.</p>
        ) : (
          <div className="contacts-table-wrap">
            <table className="contacts-table">
              <thead>
                <tr>
                  <th>Contact</th>
                  <th>Tone Mode</th>
                  <th>History</th>
                  <th>AI Status</th>
                  <th>Actions</th>
                </tr>
              </thead>
              <tbody>
                {contacts.map((c) => (
                  <tr key={c.jid}>
                    <td>
                      <strong>{c.pushName || 'Direct Contact'}</strong>
                      <div className="muted"><code>{c.jid}</code></div>
                    </td>
                    <td>
                      <select
                        className="tone-select"
                        value={c.toneOverride || 'default'}
                        onChange={(e) => runAction('tone', () => setContactTone(c.jid, e.target.value))}
                      >
                        <option value="default">Auto (Adaptive)</option>
                        <option value="polite">Polite (VIP / Client)</option>
                        <option value="savage">Savage (Friend)</option>
                      </select>
                    </td>
                    <td>{c.messageCount} msgs</td>
                    <td>
                      <span className={`badge ${c.paused ? 'badge-warn' : 'badge-success'}`}>
                        {c.paused ? `Paused (${c.pauseReason || 'manual'})` : 'Active'}
                      </span>
                    </td>
                    <td>
                      <div className="btn-row">
                        <button
                          type="button"
                          className="btn btn-secondary btn-sm"
                          onClick={() => setSelectedChatJid(c.jid)}
                        >
                          View Chat
                        </button>
                        {c.paused ? (
                          <button
                            type="button"
                            className="btn btn-primary btn-sm"
                            onClick={() => runAction('resume', () => resumeContact(c.jid))}
                          >
                            Resume AI
                          </button>
                        ) : (
                          <button
                            type="button"
                            className="btn btn-secondary btn-sm"
                            onClick={() =>
                              runAction('pause', () => pauseContact(c.jid, Number(humanTakeoverMinutes)))
                            }
                          >
                            Pause AI
                          </button>
                        )}
                        <button
                          type="button"
                          className="btn btn-secondary btn-sm"
                          onClick={() => runAction('clear-one', () => clearAiHistory(c.jid))}
                        >
                          Clear Memory
                        </button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {bookingOverview && (
        <section className="card">
          <div className="card-header">
            <div>
              <h2>Appointment &amp; Call Booking Slots</h2>
              <p className="muted">
                Let AI Assistant check open slots and confirm bookings directly in WhatsApp DMs with automatic pre-call reminders.
              </p>
            </div>
            <label className="checkbox-row" style={{ margin: 0 }}>
              <input
                type="checkbox"
                checked={Boolean(bookingOverview.config?.enabled)}
                onChange={(e) =>
                  runAction('booking-toggle', async () => {
                    const updated = await updateBookingConfig({ enabled: e.target.checked });
                    setBookingOverview((prev) => ({ ...prev, config: updated }));
                  })
                }
              />
              <span>{bookingOverview.config?.enabled ? 'Booking Enabled' : 'Enable Booking'}</span>
            </label>
          </div>

          <div className="split-inputs" style={{ marginTop: 10 }}>
            <input
              type="text"
              value={bookingOverview.config?.bookingTitle || ''}
              placeholder="Call title (e.g. Demo Call)"
              onChange={(e) =>
                setBookingOverview((prev) => ({
                  ...prev,
                  config: { ...prev.config, bookingTitle: e.target.value },
                }))
              }
            />
            <input
              type="number"
              min={15}
              max={120}
              value={bookingOverview.config?.slotDurationMin ?? 30}
              onChange={(e) =>
                setBookingOverview((prev) => ({
                  ...prev,
                  config: { ...prev.config, slotDurationMin: Number(e.target.value) },
                }))
              }
              title="Slot duration (minutes)"
            />
            <input
              type="number"
              min={0}
              max={22}
              value={bookingOverview.config?.workStartHour ?? 10}
              onChange={(e) =>
                setBookingOverview((prev) => ({
                  ...prev,
                  config: { ...prev.config, workStartHour: Number(e.target.value) },
                }))
              }
              title="Start hour (0-22)"
            />
            <input
              type="number"
              min={1}
              max={23}
              value={bookingOverview.config?.workEndHour ?? 18}
              onChange={(e) =>
                setBookingOverview((prev) => ({
                  ...prev,
                  config: { ...prev.config, workEndHour: Number(e.target.value) },
                }))
              }
              title="End hour (1-23)"
            />
            <button
              type="button"
              className="btn btn-primary btn-sm"
              onClick={() =>
                runAction('booking-save', async () => {
                  const cfg = await updateBookingConfig(bookingOverview.config);
                  const fresh = await getBookings();
                  setBookingOverview(fresh || { ...bookingOverview, config: cfg });
                  setFeedback({ type: 'success', text: 'Saved booking availability slots.' });
                })
              }
            >
              Save Slots
            </button>
          </div>

          {(bookingOverview.bookings || []).filter((b) => b.status === 'confirmed').length > 0 && (
            <div className="followup-list" style={{ marginTop: 10 }}>
              {bookingOverview.bookings
                .filter((b) => b.status === 'confirmed')
                .map((b) => (
                  <div key={b.id} className="followup-item">
                    <span>
                      <strong>{b.date} {b.time}</strong> · {b.title} — {b.contactName || b.targetJid}
                    </span>
                    <button
                      type="button"
                      className="btn btn-danger btn-sm"
                      onClick={() =>
                        runAction(`cancel-bk-${b.id}`, async () => {
                          await cancelBooking(b.id);
                          const fresh = await getBookings();
                          setBookingOverview(fresh);
                        })
                      }
                    >
                      Cancel
                    </button>
                  </div>
                ))}
            </div>
          )}
        </section>
      )}

      <section className="card">
        <div className="card-header">
          <div>
            <h2>Product Catalog &amp; Smart Recommendations</h2>
            <p className="muted">
              Add products or services so AI Assistant automatically recommends matching items, prices, and checkout links in DMs.
            </p>
          </div>
        </div>
        <form
          className="send-form"
          onSubmit={(e) => {
            e.preventDefault();
            runAction('cat-add', async () => {
              const created = await createCatalogProduct({
                name: prodName,
                price: prodPrice,
                description: prodDesc,
                buyUrl: prodBuyUrl,
              });
              setCatalogProducts((prev) => [...prev, created]);
              setProdName('');
              setProdPrice('');
              setProdDesc('');
              setProdBuyUrl('');
              setFeedback({ type: 'success', text: `Added "${created.name}" to catalog.` });
            });
          }}
        >
          <div className="split-inputs">
            <input type="text" placeholder="Product name" value={prodName} onChange={(e) => setProdName(e.target.value)} required />
            <input type="text" placeholder="Price (e.g. ₹499)" value={prodPrice} onChange={(e) => setProdPrice(e.target.value)} required />
          </div>
          <div className="split-inputs">
            <input type="text" placeholder="Short description" value={prodDesc} onChange={(e) => setProdDesc(e.target.value)} />
            <input type="url" placeholder="Buy / Checkout URL (optional)" value={prodBuyUrl} onChange={(e) => setProdBuyUrl(e.target.value)} />
          </div>
          <button type="submit" className="btn btn-secondary btn-sm" disabled={busyAction === 'cat-add'}>
            Add Product
          </button>
        </form>
        {catalogProducts.length > 0 && (
          <div className="followup-list" style={{ marginTop: 10 }}>
            {catalogProducts.map((p) => (
              <div key={p.id} className="followup-item">
                <span>
                  <strong>{p.name}</strong> ({p.price}) {p.description ? `· ${p.description}` : ''}
                </span>
                <button
                  type="button"
                  className="btn btn-danger btn-sm"
                  onClick={() =>
                    runAction(`cat-del-${p.id}`, async () => {
                      await deleteCatalogProduct(p.id);
                      setCatalogProducts((prev) => prev.filter((item) => item.id !== p.id));
                    })
                  }
                >
                  Delete
                </button>
              </div>
            ))}
          </div>
        )}
      </section>

      <section className="card">
        <div className="card-header">
          <div>
            <h2>AI Reply Simulator (Dry-Run Playground)</h2>
            <p className="muted">
              Test your Persona, Knowledge Base, Catalog, Booking Slots, and Business Hours without sending a real WhatsApp message.
            </p>
          </div>
        </div>
        <form
          className="row"
          onSubmit={(e) => {
            e.preventDefault();
            runAction('ai-sim', async () => {
              const res = await simulateAiReply({ message: simMessage });
              setSimResult(res);
            });
          }}
        >
          <input
            type="text"
            placeholder="Type a sample customer message (e.g. Do you have Pro Plan? Can I book tomorrow?)"
            value={simMessage}
            onChange={(e) => setSimMessage(e.target.value)}
            required
          />
          <button type="submit" className="btn btn-primary btn-sm" disabled={busyAction === 'ai-sim'}>
            {busyAction === 'ai-sim' ? 'Simulating...' : 'Simulate Reply'}
          </button>
        </form>
        {simResult && (
          <div className="security-box">
            <div className="btn-row">
              {isAdmin ? (
                <span className="mini-pill mini-polite">Model: {simResult.model}</span>
              ) : (
                <span className="mini-pill mini-polite">WhatsApp AI Engine</span>
              )}
              {simResult.detectedStage && <span className="mini-pill">Lead Stage: {simResult.detectedStage}</span>}
              {simResult.urgentKeyword && <span className="mini-pill mini-savage">Urgent: {simResult.urgentKeyword}</span>}
            </div>
            <p style={{ margin: '6px 0 0', whiteSpace: 'pre-wrap' }}>{simResult.replyText}</p>
          </div>
        )}
      </section>
        </>
      )}

      {activeTab === 'chats' && (
        <>
          {/* Dashboard Chat Viewer & Analytics */}
      <section className="card">
        <div className="card-header">
          <div>
            <h2>Chat Viewer &amp; AI Analytics</h2>
            <p className="muted">
              Inspect persisted DM threads, modality triggers (Text / Image / Voice Note), and Friend vs. VIP tone stats.
            </p>
          </div>
          <div className="btn-row">
            <button
              type="button"
              className="btn btn-primary btn-sm"
              onClick={() => {
                const filtered = contacts.filter((c) => {
                  if (leadFilter !== 'all' && (c.leadStage || '') !== leadFilter) return false;
                  const q = chatSearch.trim().toLowerCase();
                  if (!q) return true;
                  return c.jid.toLowerCase().includes(q) || String(c.pushName || '').toLowerCase().includes(q);
                });
                const lines = filtered
                  .map((c) => {
                    const phone = c.jid.replace(/@.*/, '');
                    return c.pushName ? `${phone}, ${c.pushName}` : phone;
                  })
                  .filter(Boolean);
                if (lines.length === 0) {
                  setFeedback({ type: 'error', text: 'No contacts in the current filter to send to Campaigns.' });
                  return;
                }
                setCampaignPrefill(lines.join('\n'));
                setActiveTab('campaigns');
                setFeedback({ type: 'success', text: `Loaded ${lines.length} filtered leads into Campaigns.` });
              }}
            >
              Campaign Filtered Leads
            </button>
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={() => runAction('export-csv', () => exportContactsCsv())}
            >
              Export CSV
            </button>
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={() =>
                runAction('refresh-chats', async () => {
                  await refreshStatus(tenantId);
                  const [ana, rem] = await Promise.all([
                    api(`/api/tenants/${tenantId}/analytics`).catch(() => null),
                    api(`/api/tenants/${tenantId}/fee-reminders`).catch(() => null),
                  ]);
                  if (ana?.data) setAnalyticsData(ana.data);
                  if (Array.isArray(rem?.data)) setFeeReminders(rem.data);
                })
              }
            >
              Refresh
            </button>
          </div>
        </div>

        <div className="stats-grid">
          <div className="stat-tile">
            <span className="stat-label">Sent Today</span>
            <strong className="stat-value">
              {session.pacing ? `${session.pacing.dailySent}/${session.pacing.dailyCap}` : '0/200'}
            </strong>
          </div>
          <div className="stat-tile">
            <span className="stat-label">Total AI Replies</span>
            <strong className="stat-value">{session.stats?.totalReplies ?? 0}</strong>
          </div>
          <div className="stat-tile">
            <span className="stat-label">Images (In / Gen)</span>
            <strong className="stat-value">
              {session.stats?.imageReplies ?? 0} / {session.stats?.imagesGenerated ?? 0}
            </strong>
          </div>
          <div className="stat-tile">
            <span className="stat-label">Voice Notes (In / Out)</span>
            <strong className="stat-value">
              {session.stats?.audioReplies ?? 0} / {session.stats?.voiceOutReplies ?? 0}
            </strong>
          </div>
          <div className="stat-tile">
            <span className="stat-label">Savage / VIP Replies</span>
            <strong className="stat-value">
              {session.stats?.savageReplies ?? 0} / {session.stats?.politeReplies ?? 0}
            </strong>
          </div>
          <div className="stat-tile">
            <span className="stat-label">PDFs / Stickers</span>
            <strong className="stat-value">
              {session.stats?.documentReplies ?? 0} / {session.stats?.stickerReplies ?? 0}
            </strong>
          </div>
          <div className="stat-tile">
            <span className="stat-label">Links / Spam Blocked</span>
            <strong className="stat-value">
              {session.stats?.linksRead ?? 0} / {session.stats?.floodBlocked ?? 0}
            </strong>
          </div>
        </div>

        {contacts.length > 0 && (
          <div className="funnel-grid">
            {[
              { id: 'new', label: 'New Leads' },
              { id: 'interested', label: 'Interested' },
              { id: 'follow_up', label: 'Follow-Up' },
              { id: 'converted', label: 'Converted' },
            ].map((stage) => {
              const count = contacts.filter((c) => c.leadStage === stage.id).length;
              const pct = Math.round((count / contacts.length) * 100);
              return (
                <div key={stage.id} className="funnel-tile">
                  <div className="funnel-tile-top">
                    <span>{stage.label}</span>
                    <span>{count} ({pct}%)</span>
                  </div>
                  <div className="funnel-bar-track">
                    <div className="funnel-bar-fill" style={{ width: `${pct}%` }} />
                  </div>
                </div>
              );
            })}
          </div>
        )}

        {analyticsData && (
          <div className="subpanel" style={{ marginBottom: 12 }}>
            <span className="label">AI ROI &amp; Funnel Analytics</span>
            <div className="stats-grid" style={{ marginTop: 6 }}>
              <div className="stat-tile">
                <span className="stat-label">Est. Time Saved</span>
                <strong className="stat-value">{analyticsData.estimatedHoursSaved}h</strong>
              </div>
              <div className="stat-tile">
                <span className="stat-label">Conversion Rate</span>
                <strong className="stat-value">{analyticsData.conversionRatePct}%</strong>
              </div>
              <div className="stat-tile">
                <span className="stat-label">Top Sources</span>
                <strong className="stat-value" style={{ fontSize: 12 }}>
                  {(analyticsData.sourceBreakdown || []).slice(0, 3).map((s) => `${s.source}:${s.count}`).join(' · ') || 'Direct'}
                </strong>
              </div>
              <div className="stat-tile">
                <span className="stat-label">Agent Load</span>
                <strong className="stat-value" style={{ fontSize: 12 }}>
                  {(analyticsData.agentBreakdown || []).slice(0, 3).map((a) => `${a.agent}:${a.count}`).join(' · ') || 'Unassigned'}
                </strong>
              </div>
            </div>
          </div>
        )}

        <div className="chat-viewer-grid">
          <div className="chat-list-pane">
            <input
              type="text"
              placeholder="Search contact name or JID..."
              value={chatSearch}
              onChange={(e) => setChatSearch(e.target.value)}
            />
            <div className="crm-filters">
              {[
                { id: 'all', label: 'All' },
                { id: 'new', label: 'New' },
                { id: 'interested', label: 'Interested' },
                { id: 'follow_up', label: 'Follow-Up' },
                { id: 'converted', label: 'Converted' },
                { id: 'archived', label: 'Archived' },
              ].map((f) => (
                <button
                  key={f.id}
                  type="button"
                  className={`chip chip-sm ${leadFilter === f.id ? 'chip-active' : ''}`}
                  onClick={() => setLeadFilter(f.id)}
                >
                  {f.label}
                </button>
              ))}
            </div>
            <div className="chat-threads-list">
              {contacts
                .filter((c) => {
                  if (leadFilter !== 'all' && (c.leadStage || '') !== leadFilter) return false;
                  const q = chatSearch.trim().toLowerCase();
                  if (!q) return true;
                  return (
                    c.jid.toLowerCase().includes(q) ||
                    String(c.pushName || '').toLowerCase().includes(q)
                  );
                })
                .map((c) => (
                  <button
                    key={c.jid}
                    type="button"
                    className={`chat-thread-item ${selectedChatJid === c.jid ? 'chat-thread-active' : ''}`}
                    onClick={() => setSelectedChatJid(c.jid)}
                  >
                    <div className="chat-thread-top">
                      <strong>{c.pushName || c.jid}</strong>
                      <span className="muted">{c.messageCount}</span>
                    </div>
                    <div className="chat-thread-preview">
                      {c.lastMessage || 'No messages yet'}
                    </div>
                    <div className="chat-thread-badges">
                      {c.leadStage && (
                        <span className={`mini-pill lead-pill lead-${c.leadStage}`}>
                          {c.leadStage.replace('_', ' ')}
                        </span>
                      )}
                      {c.leadSource && <span className="mini-pill">{c.leadSource}</span>}
                      {c.assignedTo && <span className="mini-pill mini-polite">@{c.assignedTo}</span>}
                      {c.urgentFlag && <span className="mini-pill mini-savage">Urgent</span>}
                      {c.optedOut && <span className="mini-pill mini-paused">Opted Out</span>}
                      {c.isVip && <span className="mini-pill mini-polite">VIP Polite</span>}
                      {c.toneOverride === 'savage' && <span className="mini-pill mini-savage">Savage</span>}
                      {c.lastModality === 'image' && <span className="mini-pill mini-media">Image</span>}
                      {c.lastModality === 'audio' && <span className="mini-pill mini-media">Voice</span>}
                      {c.lastModality === 'document' && <span className="mini-pill mini-media">PDF/Doc</span>}
                      {c.lastModality === 'sticker' && <span className="mini-pill mini-media">Sticker</span>}
                      {c.paused && <span className="mini-pill mini-paused">Paused</span>}
                    </div>
                  </button>
                ))}
              {contacts.length === 0 && (
                <p className="muted">No DM threads recorded yet for {tenantId}.</p>
              )}
            </div>
          </div>

          <div className="chat-detail-pane">
            {!selectedChatJid ? (
              <div className="stage-center">
                <p className="muted">Select a contact on the left (or click View Chat) to inspect their conversation.</p>
              </div>
            ) : loadingThread && !selectedThread ? (
              <div className="stage-center">
                <div className="spinner" />
                <p className="muted">Loading thread...</p>
              </div>
            ) : (
              <>
                <div className="chat-detail-header">
                  <div>
                    <strong>{selectedThread?.pushName || selectedChatJid}</strong>
                    <div className="muted"><code>{selectedChatJid}</code></div>
                  </div>
                  <div className="btn-row">
                    <select
                      className="tone-select"
                      value={contacts.find((c) => c.jid === selectedChatJid)?.leadStage || ''}
                      onChange={(e) =>
                        runAction('lead-stage', () => setContactTag(selectedChatJid, e.target.value))
                      }
                      title="CRM Lead Stage"
                    >
                      <option value="">Lead: None</option>
                      <option value="new">Lead: New</option>
                      <option value="interested">Lead: Interested</option>
                      <option value="follow_up">Lead: Follow-Up</option>
                      <option value="converted">Lead: Converted</option>
                      <option value="archived">Lead: Archived</option>
                    </select>
                    <input
                      type="text"
                      value={assignAgentInput}
                      onChange={(e) => setAssignAgentInput(e.target.value)}
                      placeholder={contacts.find((c) => c.jid === selectedChatJid)?.assignedTo ? `Agent: ${contacts.find((c) => c.jid === selectedChatJid).assignedTo}` : 'Assign agent...'}
                      style={{ width: 120 }}
                    />
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      onClick={() =>
                        runAction('assign-agent', async () => {
                          await api(`/api/tenants/${tenantId}/chats/tag-assign`, {
                            method: 'POST',
                            body: JSON.stringify({ jid: selectedChatJid, assignedTo: assignAgentInput }),
                          });
                          setAssignAgentInput('');
                          await refreshStatus(tenantId);
                        })
                      }
                    >
                      Assign
                    </button>
                    <select
                      className="tone-select"
                      value={selectedThread?.toneOverride || 'default'}
                      onChange={(e) =>
                        runAction('thread-tone', () => setContactTone(selectedChatJid, e.target.value))
                      }
                    >
                      <option value="default">Auto Tone</option>
                      <option value="polite">Polite (VIP)</option>
                      <option value="savage">Savage (Friend)</option>
                    </select>
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      onClick={() => {
                        const currentlyOptedOut = Boolean(contacts.find((c) => c.jid === selectedChatJid)?.optedOut);
                        runAction('opt-out', () => setContactOptOut(selectedChatJid, !currentlyOptedOut));
                      }}
                    >
                      {contacts.find((c) => c.jid === selectedChatJid)?.optedOut ? 'Re-Subscribe' : 'Unsubscribe (STOP)'}
                    </button>
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      onClick={() => runAction('clear-thread', () => clearAiHistory(selectedChatJid))}
                    >
                      Clear Thread
                    </button>
                  </div>
                </div>

                <form
                  className="followup-bar"
                  onSubmit={(e) => {
                    e.preventDefault();
                    if (!followUpMessage.trim()) return;
                    runAction('schedule-followup', async () => {
                      await createReminder({
                        target: selectedChatJid,
                        when: followUpWhen,
                        message: followUpMessage.trim(),
                        kind: 'followup',
                      });
                      setFollowUpMessage('');
                    });
                  }}
                >
                  <input
                    type="text"
                    className="followup-when"
                    value={followUpWhen}
                    onChange={(e) => setFollowUpWhen(e.target.value)}
                    placeholder="24h / 2d / 18:00"
                    title="Delay or time (e.g. 10m, 24h, 2d, 18:00)"
                  />
                  <input
                    type="text"
                    className="followup-msg"
                    value={followUpMessage}
                    onChange={(e) => setFollowUpMessage(e.target.value)}
                    placeholder="Schedule drip follow-up message..."
                  />
                  <button
                    type="submit"
                    className="btn btn-primary btn-sm"
                    disabled={busyAction === 'schedule-followup' || !followUpMessage.trim()}
                  >
                    Schedule Follow-Up
                  </button>
                </form>

                {(session.reminders || []).filter(
                  (r) => r.status === 'pending' && r.targetJid === selectedChatJid
                ).length > 0 && (
                  <div className="followup-list">
                    {(session.reminders || [])
                      .filter((r) => r.status === 'pending' && r.targetJid === selectedChatJid)
                      .map((r) => (
                        <div key={r.id} className="followup-item">
                          <span>
                            <strong>{r.kind === 'followup' ? 'Follow-Up' : 'Reminder'}</strong> ·{' '}
                            {new Date(r.dueAtMs).toLocaleString()} — {r.message}
                          </span>
                          <button
                            type="button"
                            className="btn btn-secondary btn-sm"
                            onClick={() => runAction(`cancel-fu-${r.id}`, () => deleteReminder(r.id))}
                          >
                            Cancel
                          </button>
                        </div>
                      ))}
                  </div>
                )}

                <div className="chat-bubbles">
                  {(selectedThread?.messages || []).length === 0 ? (
                    <p className="muted">No saved messages in this thread.</p>
                  ) : (
                    selectedThread.messages.map((m, idx) => (
                      <div
                        key={idx}
                        className={`bubble ${m.role === 'assistant' ? 'bubble-ai' : 'bubble-user'}`}
                      >
                        <div className="bubble-meta">
                          <span>{m.role === 'assistant' ? 'AI Assistant' : 'Sender'}</span>
                          {m.modality && m.modality !== 'text' && (
                            <span className="mini-pill mini-media">{m.modality}</span>
                          )}
                          {m.replyFormat === 'voice_note' && (
                            <span className="mini-pill mini-media">voice reply</span>
                          )}
                          {m.replyFormat === 'image' && (
                            <span className="mini-pill mini-media">image reply</span>
                          )}
                          {m.reactionEmoji && (
                            <span className="mini-pill">{m.reactionEmoji}</span>
                          )}
                          {m.toneMode && m.toneMode !== 'normal' && (
                            <span
                              className={`mini-pill ${
                                m.toneMode === 'polite'
                                  ? 'mini-polite'
                                  : m.toneMode === 'savage'
                                  ? 'mini-savage'
                                  : ''
                              }`}
                            >
                              {m.toneMode}
                            </span>
                          )}
                          {m.timestamp && (
                            <span>{new Date(m.timestamp).toLocaleTimeString()}</span>
                          )}
                        </div>
                        <div className="bubble-text">{m.content}</div>
                      </div>
                    ))
                  )}
                </div>
              </>
            )}
          </div>
        </div>
      </section>
      <section className="card" style={{ marginTop: 14 }}>
        <div className="card-header">
          <div>
            <h3>Fee &amp; Renewal Reminder Scheduler</h3>
            <p className="muted">Auto-remind customers 3 days before and on their due date.</p>
          </div>
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={() =>
              runAction('load-fees', async () => {
                const res = await api(`/api/tenants/${tenantId}/fee-reminders`);
                if (Array.isArray(res?.data)) setFeeReminders(res.data);
              })
            }
          >
            Load Reminders
          </button>
        </div>
        <div className="ai-grid">
          <input
            type="text"
            placeholder="Customer Name"
            value={feeForm.customerName}
            onChange={(e) => setFeeForm((p) => ({ ...p, customerName: e.target.value }))}
          />
          <input
            type="text"
            placeholder="Phone (e.g. 919876543210)"
            value={feeForm.phone}
            onChange={(e) => setFeeForm((p) => ({ ...p, phone: e.target.value }))}
          />
          <input
            type="text"
            placeholder="Amount (e.g. 1500)"
            value={feeForm.amount}
            onChange={(e) => setFeeForm((p) => ({ ...p, amount: e.target.value }))}
          />
          <input
            type="date"
            value={feeForm.dueDate}
            onChange={(e) => setFeeForm((p) => ({ ...p, dueDate: e.target.value }))}
          />
          <input
            type="text"
            placeholder="Note (e.g. Monthly Tuition)"
            value={feeForm.note}
            onChange={(e) => setFeeForm((p) => ({ ...p, note: e.target.value }))}
          />
          <button
            type="button"
            className="btn btn-primary btn-sm"
            onClick={() =>
              runAction('add-fee', async () => {
                const res = await api(`/api/tenants/${tenantId}/fee-reminders`, {
                  method: 'POST',
                  body: JSON.stringify(feeForm),
                });
                if (res?.data) setFeeReminders((prev) => [...prev, res.data]);
                setFeeForm({ customerName: '', phone: '', amount: '', dueDate: '', note: '' });
              })
            }
          >
            Add Fee Reminder
          </button>
        </div>
        {feeReminders.length > 0 && (
          <div style={{ marginTop: 10, display: 'grid', gap: 6 }}>
            {feeReminders.map((r) => (
              <div key={r.id} className="subpanel" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
                <span>
                  <strong>{r.customerName}</strong> ({r.phone}) · ₹{r.amount || '—'} · Due: <code>{r.dueDate}</code> · <span className="mini-pill">{r.status}</span>
                </span>
                <div className="btn-row">
                  {r.status !== 'paid' && (
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      onClick={() =>
                        runAction(`paid-fee-${r.id}`, async () => {
                          const res = await api(`/api/tenants/${tenantId}/fee-reminders/${r.id}/paid`, { method: 'POST' });
                          if (res?.data) setFeeReminders((prev) => prev.map((x) => (x.id === r.id ? res.data : x)));
                        })
                      }
                    >
                      Mark Paid
                    </button>
                  )}
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    onClick={() =>
                      runAction(`del-fee-${r.id}`, async () => {
                        await api(`/api/tenants/${tenantId}/fee-reminders/${r.id}`, { method: 'DELETE' });
                        setFeeReminders((prev) => prev.filter((x) => x.id !== r.id));
                      })
                    }
                  >
                    Delete
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}
      </section>
        </>
      )}
        </div>

        {/* Slide-up Live Console Drawer */}
        {consoleOpen && (
          <div className="win-console-drawer">
            <div className="win-console-head">
              <span>Output · Live Socket.IO &amp; API Events ({tenantId})</span>
              <button type="button" className="btn btn-secondary btn-sm" onClick={() => setConsoleOpen(false)}>
                Hide
              </button>
            </div>
            <div className="win-console-body">
              <div className="logs-list">
                {logs.length === 0 ? (
                  <p className="muted">Waiting for Socket.IO events...</p>
                ) : (
                  logs.map((item) => (
                    <div key={item.id} className="log-row">
                      <span className="log-time">{item.time}</span>
                      <span className="log-event">{item.event}</span>
                      <span className="log-detail">{item.detail}</span>
                    </div>
                  ))
                )}
              </div>
            </div>
          </div>
        )}
      </div>
      </div>

      {cmdPaletteOpen && (
        <div className="win-palette-backdrop" onClick={() => setCmdPaletteOpen(false)}>
          <div className="win-palette-box" onClick={(e) => e.stopPropagation()}>
            <input
              type="text"
              className="win-palette-input"
              placeholder="Type a tab or workspace name..."
              value={cmdQuery}
              onChange={(e) => setCmdQuery(e.target.value)}
              autoFocus
            />
            <div className="win-palette-list">
              {filteredCommands.length === 0 ? (
                <p className="muted" style={{ padding: '10px 12px', margin: 0 }}>No matching commands.</p>
              ) : (
                filteredCommands.map((cmd) => (
                  <button
                    key={cmd.id}
                    type="button"
                    className="win-palette-item"
                    onClick={() => {
                      cmd.run();
                      setCmdPaletteOpen(false);
                    }}
                  >
                    <span>{cmd.label}</span>
                    <span className="muted" style={{ fontSize: 11.5 }}>{cmd.hint}</span>
                  </button>
                ))
              )}
            </div>
          </div>
        </div>
      )}

      {securityModalOpen && (
        <div className="win-palette-backdrop" onClick={() => setSecurityModalOpen(false)}>
          <div className="win-palette-box" style={{ padding: 18 }} onClick={(e) => e.stopPropagation()}>
            <div className="card-header" style={{ marginBottom: 10 }}>
              <div>
                <h3 style={{ margin: 0 }}>Account Verification &amp; Recovery</h3>
                <p className="muted" style={{ margin: '4px 0 0', fontSize: 12.5 }}>
                  {auth.user?.phoneVerified
                    ? `Verified recovery WhatsApp: ${auth.user.recoveryPhoneMasked}`
                    : 'Link and verify a WhatsApp number for OTP password recovery.'}
                </p>
              </div>
              <button type="button" className="btn btn-secondary btn-sm" onClick={() => setSecurityModalOpen(false)}>
                Close
              </button>
            </div>

            {secStatus && (
              <div className={`alert ${secStatus.type === 'error' ? 'alert-error' : 'alert-success'}`} style={{ marginBottom: 10 }}>
                {secStatus.text}
              </div>
            )}

            <div className="send-form" style={{ gap: 8 }}>
              <label className="label">Recovery WhatsApp Number</label>
              <div className="btn-row">
                <input
                  type="text"
                  value={recPhoneInput}
                  onChange={(e) => setRecPhoneInput(e.target.value)}
                  placeholder="919876543210"
                  style={{ flex: 1 }}
                />
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  disabled={busyAction !== null || !recPhoneInput.trim()}
                  onClick={() =>
                    runAction('sec-otp', async () => {
                      try {
                        const r = await sendRecoveryOtp(recPhoneInput);
                        setSecStatus({ type: 'success', text: `6-digit OTP sent to ${r.phoneMasked} via WhatsApp.` });
                      } catch (err) {
                        setSecStatus({ type: 'error', text: err.message });
                      }
                    })
                  }
                >
                  Send OTP
                </button>
              </div>

              <label className="label">Enter 6-Digit Verification OTP</label>
              <div className="btn-row">
                <input
                  type="text"
                  value={recOtpInput}
                  onChange={(e) => setRecOtpInput(e.target.value)}
                  placeholder="123456"
                  style={{ flex: 1 }}
                />
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  disabled={busyAction !== null || !recOtpInput.trim()}
                  onClick={() =>
                    runAction('sec-verify', async () => {
                      try {
                        await verifyRecoveryPhone(recOtpInput);
                        setRecOtpInput('');
                        setSecStatus({ type: 'success', text: 'WhatsApp recovery number verified!' });
                      } catch (err) {
                        setSecStatus({ type: 'error', text: err.message });
                      }
                    })
                  }
                >
                  Verify Account
                </button>
              </div>

              <div style={{ marginTop: 10, paddingTop: 10, borderTop: '1px solid var(--border)' }}>
                <div className="btn-row" style={{ justifyContent: 'space-between', alignItems: 'center' }}>
                  <span className="muted" style={{ fontSize: 12.5 }}>
                    One-Time Backup Codes ({auth.user?.backupCodesRemaining ?? 0} left)
                  </span>
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    disabled={busyAction !== null}
                    onClick={() =>
                      runAction('sec-codes', async () => {
                        try {
                          const r = await generateBackupCodes();
                          setBackupCodesList(r.codes || []);
                          setSecStatus({ type: 'success', text: 'Generated 6 new one-time backup codes. Save them safely!' });
                        } catch (err) {
                          setSecStatus({ type: 'error', text: err.message });
                        }
                      })
                    }
                  >
                    Generate Backup Codes
                  </button>
                </div>
                {backupCodesList.length > 0 && (
                  <pre className="code-block" style={{ marginTop: 8, fontSize: 12 }}>
                    {backupCodesList.join('   ')}
                  </pre>
                )}
              </div>

              <div style={{ marginTop: 10, paddingTop: 10, borderTop: '1px solid var(--border)' }}>
                <div className="btn-row" style={{ justifyContent: 'space-between', alignItems: 'center', marginBottom: 8 }}>
                  <span style={{ fontSize: 13, fontWeight: 700 }}>
                    Active Login Devices ({authSessions.length})
                  </span>
                  <div className="btn-row">
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      onClick={() => fetchAuthSessions?.().then((d) => setAuthSessions(d?.sessions || [])).catch(() => {})}
                    >
                      Refresh
                    </button>
                    {authSessions.length > 1 && (
                      <button
                        type="button"
                        className="btn btn-danger btn-sm"
                        disabled={busyAction !== null}
                        onClick={() =>
                          runAction('sec-revoke-others', async () => {
                            const r = await revokeOtherAuthSessions();
                            const d = await fetchAuthSessions();
                            setAuthSessions(d?.sessions || []);
                            setSecStatus({ type: 'success', text: `Signed out ${r?.revokedCount || 0} other device(s).` });
                          })
                        }
                      >
                        Log Out Others
                      </button>
                    )}
                  </div>
                </div>

                <div style={{ maxHeight: 190, overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: 6 }}>
                  {authSessions.length === 0 ? (
                    <p className="muted" style={{ fontSize: 12, margin: 0 }}>
                      No active device sessions recorded yet (sign in again to record this device).
                    </p>
                  ) : (
                    authSessions.map((s) => (
                      <div
                        key={s.sid}
                        style={{
                          display: 'flex',
                          justifyContent: 'space-between',
                          alignItems: 'center',
                          gap: 8,
                          padding: '8px 10px',
                          borderRadius: 8,
                          border: '1px solid var(--border)',
                          background: 'var(--surface-alt)',
                          fontSize: 12,
                        }}
                      >
                        <div style={{ minWidth: 0 }}>
                          <div style={{ fontWeight: 600 }}>
                            {s.device || 'Unknown device'}{' '}
                            {s.isCurrent && (
                              <span className="pill pill-live" style={{ padding: '1px 6px', fontSize: 10.5 }}>
                                Current
                              </span>
                            )}
                          </div>
                          <div className="muted" style={{ fontSize: 11.5 }}>
                            {s.ip} · {s.location}
                          </div>
                          <div className="muted" style={{ fontSize: 11 }}>
                            Signed in: {s.createdAt ? new Date(s.createdAt).toLocaleString() : ''}
                          </div>
                        </div>
                        <button
                          type="button"
                          className="btn btn-danger btn-sm"
                          disabled={busyAction !== null}
                          onClick={() =>
                            runAction(`sec-revoke-${s.sid}`, async () => {
                              await revokeAuthSession(s.sid);
                              const d = await fetchAuthSessions().catch(() => ({ sessions: [] }));
                              setAuthSessions(d?.sessions || []);
                              setSecStatus({ type: 'success', text: 'Device session signed out.' });
                            })
                          }
                        >
                          Sign Out
                        </button>
                      </div>
                    ))
                  )}
                </div>
              </div>
            </div>
          </div>
        </div>
      )}

      <Suspense fallback={null}>
        <LegalModal docKey={legalDoc} onClose={() => setLegalDoc(null)} />
      </Suspense>
    </div>
  );
}
