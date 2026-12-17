import fs from 'node:fs';
import path from 'node:path';
import { sessionSyncStore } from './session.sync.js';
import { NEMOTRON_DEFAULT_IMAGE_MODEL } from './image.service.js';
import { DEFAULT_TTS_VOICE, resolveVoiceName } from './tts.service.js';
import {
  contactMatchesList,
  getSessionsRoot,
  normalizeContactIdentifier,
  normalizeContactList,
  sanitizeTenantId,
  stripDeviceFromJid,
  ValidationError,
} from './whatsapp.helpers.js';

export const NEMOTRON_DEFAULT_MODEL = 'nvidia/nemotron-3-ultra-550b-a55b';
export const NEMOTRON_DEFAULT_VISION_MODEL = 'nvidia/nemotron-3.5-super-vl-120b-a12b';
export const NEMOTRON_DEFAULT_AUDIO_MODEL = 'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning';
const DEFAULT_MAX_MEDIA_BYTES = 8 * 1024 * 1024; // 8 MB safety cap

export const PROVIDER_PRESETS = Object.freeze({
  nvidia: {
    label: 'NVIDIA NIM',
    baseUrl: 'https://integrate.api.nvidia.com/v1',
    defaultModel: NEMOTRON_DEFAULT_MODEL,
  },
  openrouter: {
    label: 'OpenRouter',
    baseUrl: 'https://openrouter.ai/api/v1',
    defaultModel: NEMOTRON_DEFAULT_MODEL,
  },
  custom: {
    label: 'Custom OpenAI-Compatible',
    baseUrl: '',
    defaultModel: NEMOTRON_DEFAULT_MODEL,
  },
});

const DEFAULT_HUMAN_TAKEOVER_MINUTES = 15;

const DEFAULT_SYSTEM_PROMPT =
  'You are a WhatsApp assistant powered by NVIDIA Nemotron 3 Ultra. Keep replies short, natural, and conversational like real WhatsApp texts.';

const SLANG_ROAST_PATTERN =
  /\b(fuck|fck|fk|fuk|shit|bitch|asshole|bastard|idiot|stupid|moron|dumb|dumbass|loser|stfu|gtfo|wtf|crap|trash|noob|clown|suck|bsdk|bc|mc|chutiya|chutia|gandu|harami|kamina|madarchod|behenchod|bhosdike|laude|lode|saale|kutta|gadha|bewakoof|aukat|bakwas|chup|chapri|bkl|mkc|tmkc)\b/i;

const CASUAL_VIBE_PATTERN =
  /\b(bro|bruh|dude|yaar|bhai|mate|yo|sup|lol|lmao|rofl|homie|fam|chill|vibe|hlw)\b/i;

/**
 * Classify incoming message tone so Nemotron can mirror casual slang or clap back savagely.
 */
export const detectMessageVibe = (text) => {
  const value = String(text ?? '');
  if (!value.trim()) return 'normal';
  if (SLANG_ROAST_PATTERN.test(value)) return 'savage';
  if (CASUAL_VIBE_PATTERN.test(value)) return 'casual';
  return 'normal';
};

const THANKS_PATTERN = /\b(thanks|thank you|thx|ty|shukriya|dhanyawad|appreciate)\b/i;
const LAUGH_PATTERN = /\b(lol|lmao|rofl|haha|hehe|lmfao)\b|[😂🤣💀]+/i;

/**
 * Pick a fitting WhatsApp reaction emoji based on message text, modality, and friend/VIP tone mode.
 */
export const pickReactionEmoji = ({ text = '', toneMode = 'normal', modality = 'text', isVip = false } = {}) => {
  const value = String(text ?? '').trim();

  if (isVip || toneMode === 'polite') {
    if (THANKS_PATTERN.test(value)) return '🙏';
    if (modality === 'audio') return '🎧';
    if (modality === 'image') return '👀';
    if (modality === 'document') return '📄';
    return '👍';
  }

  if (toneMode === 'savage') {
    return LAUGH_PATTERN.test(value) ? '😂' : '💀';
  }

  if (THANKS_PATTERN.test(value)) return '🙏';
  if (LAUGH_PATTERN.test(value)) return '😂';
  if (modality === 'image') return '👀';
  if (modality === 'audio') return '🎧';
  if (modality === 'document') return '📄';
  if (modality === 'sticker') return '😂';
  if (toneMode === 'casual') return '🔥';

  return value.endsWith('?') ? null : '👍';
};

export const BUSY_PRESETS = Object.freeze({
  none: { label: 'Online (Normal)', defaultNote: '' },
  sleeping: { label: 'Sleeping 🌙', defaultNote: 'Sleeping right now — will reply in the morning.' },
  meeting: { label: 'In Class / Meeting 🎓', defaultNote: 'Currently in a class or meeting — will get back soon.' },
  driving: { label: 'Driving 🚗', defaultNote: 'Driving right now — cannot check messages safely.' },
  custom: { label: 'Away (Custom)', defaultNote: 'Currently away right now — will respond later.' },
});

const URGENT_CATCHUP_PATTERN = /\b(urgent|asap|emergency|deadline|invoice|payment|pay|call me|important|hospital|help)\b/i;

/**
 * Parse WhatsApp AI slash commands (`/voice`, `/roast`, `/tldr`, `/translate`, `/ask`, `/help`, `/busy`, `/back`, `/catchup`, `/remind`, `/reminders`).
 */
export const parseSlashCommand = (rawText) => {
  const trimmed = String(rawText ?? '').trim();
  const match = trimmed.match(/^\/([a-zA-Z]+)(?:\s+([\s\S]*))?$/);
  if (!match) return null;

  const rawCmd = match[1].toLowerCase();
  const arg = String(match[2] ?? '').trim();

  if (rawCmd === 'help' || rawCmd === 'commands') {
    return { name: 'help', arg };
  }
  if (rawCmd === 'voice' || rawCmd === 'speak' || rawCmd === 'say') {
    return { name: 'voice', arg };
  }
  if (rawCmd === 'roast' || rawCmd === 'burn') {
    return { name: 'roast', arg };
  }
  if (rawCmd === 'tldr' || rawCmd === 'sum' || rawCmd === 'summarize') {
    return { name: 'tldr', arg };
  }
  if (rawCmd === 'translate' || rawCmd === 'tr') {
    const parts = arg.split(/\s+/);
    const firstWord = parts[0] || '';
    const hasExplicitLang = parts.length >= 2 && /^[a-zA-Z-]{2,20}$/.test(firstWord);
    return {
      name: 'translate',
      targetLang: hasExplicitLang ? firstWord : 'English',
      arg: hasExplicitLang ? arg.slice(firstWord.length).trim() : arg,
    };
  }
  if (rawCmd === 'ask' || rawCmd === 'chat') {
    return { name: 'ask', arg };
  }
  if (rawCmd === 'busy' || rawCmd === 'away') {
    return { name: 'busy', arg };
  }
  if (rawCmd === 'back' || rawCmd === 'online') {
    return { name: 'back', arg };
  }
  if (rawCmd === 'catchup' || rawCmd === 'digest') {
    return { name: 'catchup', arg };
  }
  if (rawCmd === 'remind' || rawCmd === 'reminder') {
    return { name: 'remind', arg };
  }
  if (rawCmd === 'reminders') {
    return { name: 'reminders', arg };
  }
  if (rawCmd === 'imagine' || rawCmd === 'img' || rawCmd === 'draw' || rawCmd === 'gen') {
    return { name: 'imagine', arg };
  }
  if (rawCmd === 'meme') {
    return { name: 'meme', arg };
  }
  if (rawCmd === 'pay' || rawCmd === 'upi') {
    return { name: 'pay', arg };
  }
  if (rawCmd === 'approve') {
    return { name: 'approve_payment', arg };
  }
  if (rawCmd === 'reject') {
    return { name: 'reject_payment', arg };
  }
  if (rawCmd === 'chats' || rawCmd === 'contacts' || rawCmd === 'list') {
    return { name: 'chats', arg };
  }
  if (rawCmd === 'history' || (rawCmd === 'chat' && arg)) {
    return { name: 'chat_history', arg };
  }
  if (rawCmd === 'send' || rawCmd === 'msg' || rawCmd === 'dm') {
    return { name: 'send_chat', arg };
  }
  if (rawCmd === 'pause' || rawCmd === 'takeover' || rawCmd === 'mute') {
    return { name: 'pause_chat', arg };
  }
  if (rawCmd === 'resume' || rawCmd === 'unpause' || rawCmd === 'unmute') {
    return { name: 'resume_chat', arg };
  }
  if (rawCmd === 'tone') {
    return { name: 'tone_chat', arg };
  }
  if (rawCmd === 'tag' || rawCmd === 'stage') {
    return { name: 'tag_chat', arg };
  }
  if (rawCmd === 'ai' || rawCmd === 'autoreply') {
    if (arg) {
      return { name: 'ai_toggle', arg };
    }
    return { name: 'help', arg };
  }
  if (rawCmd === 'flows' || rawCmd === 'flow' || rawCmd === 'workflows') {
    return { name: 'flows_ctrl', arg };
  }

  return null;
};

export const SLASH_HELP_TEXT = [
  '🤖 *Nemotron AI Slash Commands*',
  '• */imagine* <prompt> — Generate custom AI artwork via NVIDIA FLUX',
  '• */meme* <topic or top | bottom> — Create a funny AI meme image',
  '• */voice* <text> — Convert text into an AI voice note',
  '• */roast* <topic/msg> — Generate a savage 2-line comeback',
  '• */tldr* <text/URL or reply> — Crisp 3-bullet summary',
  '• */translate* <lang> <text> — Natural translation (e.g. /translate hindi ...)',
  '• */ask* <question> — Direct answer from Nemotron 3 Ultra',
  '',
  '🎛️ *Self-Chat Remote Control (Control Any Chat):*',
  '• */chats* — List recent chats numbered #1, #2, #3...',
  '• */history* <#1 | name | phone> — View recent messages in a chat',
  '• */send* <#1 | phone> <message> (or `name | message`) — Send a message to any chat',
  '• */pause* <#1 | name | phone> [mins] — Pause AI auto-reply on a chat',
  '• */resume* <#1 | name | phone> — Resume AI auto-reply on a chat',
  '• */tone* <#1 | name | phone> <normal|polite|savage> — Set chat AI tone',
  '• */tag* <#1 | name | phone> <new|interested|follow_up|converted|archived> — Set CRM stage',
  '• */ai* <on|off|status> — Toggle AI auto-reply for this workspace',
  '• */flows* [number on|off] — List or toggle your Flow Builder workflows',
  '• */busy* [sleeping|meeting|driving|note] — Toggle Away Mode',
  '• */back* — Exit Busy Mode & view Catch-Up summary',
  '• */catchup* [clear] — View/clear missed messages while busy',
  '• */remind* <10m|21:30> <note> — Set WhatsApp reminder',
  '• */reminders* — List pending scheduled reminders',
].join('\n');

/**
 * Remove chain-of-thought `<think>...</think>` blocks if a model emits reasoning inline.
 */
export const stripReasoningTags = (text) => {
  return String(text ?? '')
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .trim();
};

/**
 * Parse internal [[GENERATE_IMAGE: ...]] or [[GENERATE_MEME: ...]] tool tags emitted by Nemotron.
 */
export const extractGeneratedImageTag = (rawText) => {
  const value = String(rawText ?? '');
  const match = value.match(/\[\[GENERATE_(IMAGE|MEME):\s*([\s\S]+?)\]\]/i);
  if (!match) return null;
  return {
    mode: match[1].toLowerCase() === 'meme' ? 'meme' : 'imagine',
    prompt: match[2].trim(),
    extraText: value.replace(match[0], '').trim(),
  };
};

export const maskApiKey = (key) => {
  const value = String(key ?? '').trim();
  if (!value) return '';
  if (value.length <= 8) return '••••••••';
  return `${value.slice(0, 6)}••••${value.slice(-4)}`;
};

function getEnvApiKey() {
  return (
    process.env.NEMOTRON_API_KEY ||
    process.env.NVIDIA_API_KEY ||
    process.env.OPENROUTER_API_KEY ||
    ''
  ).trim();
}

function normalizeKeywordList(input) {
  const items = Array.isArray(input)
    ? input
    : String(input ?? '')
        .split(/[\n,]+/)
        .map((s) => s.trim())
        .filter(Boolean);
  return [...new Set(items.map((k) => k.toLowerCase()))];
}

export class NemotronService {
  constructor(options = {}) {
    this.sessionsBaseDir = options.sessionsBaseDir ?? process.cwd();
    this.sessionsDirName = options.sessionsDirName ?? (process.env.WA_SESSIONS_DIR || '.wa_sessions');
    this.fetchFn = options.fetchFn ?? fetch;
    this.timeoutMs = options.timeoutMs ?? Number(process.env.NEMOTRON_TIMEOUT_MS ?? 12000);
    this.maxHistoryMessages = options.maxHistoryMessages ?? 10;
    this.maxPersistedContacts = options.maxPersistedContacts ?? 200;
    this.onStateMutated =
      options.onStateMutated ??
      (options.sessionsBaseDir || options.sessionsDirName ? null : () => sessionSyncStore.scheduleSync());
    this.quotaResolver = options.quotaResolver ?? null;

    this.configs = new Map();
    this.histories = new Map(); // tenantId -> Map<senderJid, { messages, pushName, updatedAt }>
    this.pausedContacts = new Map(); // tenantId -> Map<canonicalJid, { jid, label, reason, pausedAt, resumeAt }>
    this.contactTags = new Map(); // tenantId -> Map<canonicalJid, { stage, updatedAt }>
    this.optOuts = new Map(); // tenantId -> Map<canonicalJid, { jid, reason, optedOutAt }>
    this.urgentContacts = new Map(); // tenantId -> Map<canonicalJid, { reason, flaggedAt }>
    this.stats = new Map(); // tenantId -> analytics counters
    this.catchupDigests = new Map(); // tenantId -> Array<{ jid, pushName, snippet, urgent, isVip, timestamp }>
    this.liveModelCache = new Map(); // baseUrl -> { models: string[], fetchedAt: number }
    this.stickyFastFallback = new Map(); // `${baseUrl}::${primaryModel}` -> { model: string, expiresAt: number }
  }

  setQuotaResolver(fn) {
    this.quotaResolver = typeof fn === 'function' ? fn : null;
  }

  getScopedFilePath(subdir, prefix, tenantId) {
    const cleanTenantId = sanitizeTenantId(tenantId);
    const root = getSessionsRoot(this.sessionsBaseDir, this.sessionsDirName);
    const dir = path.resolve(root, subdir);
    const filePath = path.resolve(dir, `${prefix}_${cleanTenantId}.json`);
    if (!filePath.startsWith(dir + path.sep)) {
      throw new ValidationError('Unsafe AI storage path detected');
    }
    return { dir, filePath, cleanTenantId };
  }

  getConfigFilePath(tenantId) {
    return this.getScopedFilePath('ai_configs', 'ai', tenantId);
  }

  getHistoryFilePath(tenantId) {
    return this.getScopedFilePath('ai_histories', 'history', tenantId);
  }

  getDefaultConfig() {
    const baseUrl = (process.env.NEMOTRON_BASE_URL || PROVIDER_PRESETS.nvidia.baseUrl).trim();
    const provider = baseUrl.includes('openrouter.ai')
      ? 'openrouter'
      : baseUrl.includes('integrate.api.nvidia.com')
      ? 'nvidia'
      : 'custom';

    return {
      enabled: process.env.NEMOTRON_ENABLED === 'true',
      provider,
      baseUrl,
      model: (process.env.NEMOTRON_MODEL || NEMOTRON_DEFAULT_MODEL).trim(),
      apiKey: '',
      personaName: '',
      systemPrompt: process.env.NEMOTRON_SYSTEM_PROMPT || DEFAULT_SYSTEM_PROMPT,
      knowledgeBase: '',
      keywordTriggers: [],
      ignoreKeywords: [],
      contactFilterMode: 'all', // 'all' | 'whitelist' | 'blacklist'
      whitelistContacts: [],
      blacklistContacts: [],
      vipContacts: [],
      contactToneOverrides: {}, // Record<canonicalJid, 'polite' | 'savage'>
      humanTakeoverEnabled: true,
      humanTakeoverMinutes: DEFAULT_HUMAN_TAKEOVER_MINUTES,
      adaptiveTone: true,
      autoQualifyLeads: false,
      orderLookupEnabled: false,
      orderLookupUrl: '',
      orderLookupHeader: '',
      businessHoursEnabled: false,
      businessStartHour: 9,
      businessEndHour: 19,
      afterHoursMessage: 'Thanks for reaching out! Our team is currently offline and will reply during business hours (9 AM - 7 PM).',
      digestEnabled: false,
      digestHour: 9,
      digestPhone: '',
      mediaRepliesEnabled: process.env.NEMOTRON_MEDIA_ENABLED !== 'false',
      visionModel: (process.env.NEMOTRON_VISION_MODEL || NEMOTRON_DEFAULT_VISION_MODEL).trim(),
      audioModel: (process.env.NEMOTRON_AUDIO_MODEL || NEMOTRON_DEFAULT_AUDIO_MODEL).trim(),
      maxMediaBytes: Number(process.env.NEMOTRON_MAX_MEDIA_BYTES ?? DEFAULT_MAX_MEDIA_BYTES),
      debounceMs: Number(process.env.NEMOTRON_DEBOUNCE_MS ?? 1200),
      typingWhileThinking: process.env.NEMOTRON_TYPING_WHILE_THINKING !== 'false',
      reactionsEnabled: process.env.NEMOTRON_REACTIONS_ENABLED !== 'false',
      voiceReplyMode: 'match_voice', // 'off' | 'match_voice' | 'always'
      voiceName: (process.env.NEMOTRON_VOICE_NAME || DEFAULT_TTS_VOICE).trim(),
      selfCopilotEnabled: process.env.NEMOTRON_SELF_COPILOT !== 'false',
      slashCommandsEnabled: process.env.NEMOTRON_SLASH_COMMANDS !== 'false',
      documentRepliesEnabled: process.env.NEMOTRON_DOCUMENT_REPLIES !== 'false',
      stickerRepliesEnabled: process.env.NEMOTRON_STICKER_REPLIES !== 'false',
      imageGenEnabled: process.env.NEMOTRON_IMAGE_GEN_ENABLED !== 'false',
      imageGenModel: (process.env.NEMOTRON_IMAGE_MODEL || NEMOTRON_DEFAULT_IMAGE_MODEL).trim(),
      imageGenEndpoint: (process.env.NEMOTRON_IMAGE_ENDPOINT || '').trim(),
      linkReaderEnabled: process.env.NEMOTRON_LINK_READER !== 'false',
      autoLanguageVoice: process.env.NEMOTRON_AUTO_LANGUAGE_VOICE !== 'false',
      vipVoiceName: (process.env.NEMOTRON_VIP_VOICE_NAME || '').trim(),
      busyModeEnabled: false,
      busyProfile: 'none',
      busyMessage: '',
      floodShieldEnabled: process.env.NEMOTRON_FLOOD_SHIELD !== 'false',
      floodMaxMessages: Number(process.env.NEMOTRON_FLOOD_MAX_MESSAGES ?? 8),
      floodWindowSeconds: Number(process.env.NEMOTRON_FLOOD_WINDOW_SECONDS ?? 30),
      floodCooldownMinutes: Number(process.env.NEMOTRON_FLOOD_COOLDOWN_MINUTES ?? 5),
      temperature: Number(process.env.NEMOTRON_TEMPERATURE ?? 0.7),
      maxTokens: Number(process.env.NEMOTRON_MAX_TOKENS ?? 1024),
      skipQuietHours: process.env.NEMOTRON_SKIP_QUIET_HOURS === 'true',
      blockGroups: true,
    };
  }

  getConfig(tenantId) {
    const { filePath, cleanTenantId } = this.getConfigFilePath(tenantId);
    if (this.configs.has(cleanTenantId)) {
      return this.configs.get(cleanTenantId);
    }

    const base = this.getDefaultConfig();
    if (fs.existsSync(filePath)) {
      try {
        const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
        const merged = { ...base, ...raw, blockGroups: true };
        this.configs.set(cleanTenantId, merged);
        return merged;
      } catch {
        // Fall back to default if config JSON is malformed
      }
    }

    this.configs.set(cleanTenantId, base);
    return base;
  }

  resolveApiKey(config, options = {}) {
    const tenantKey = String(config?.apiKey ?? '').trim();
    if (tenantKey) return { apiKey: tenantKey, source: 'tenant' };
    if (options.allowSharedAiKey === false) {
      return { apiKey: '', source: 'none' };
    }
    const envKey = getEnvApiKey();
    if (envKey) return { apiKey: envKey, source: 'env' };
    return { apiKey: '', source: 'none' };
  }

  resolveTenantApiKey(tenantId, config) {
    const quota = this.quotaResolver ? this.quotaResolver(sanitizeTenantId(tenantId)) : null;
    const allowSharedAiKey = quota?.allowSharedAiKey !== false;
    return {
      ...this.resolveApiKey(config, { allowSharedAiKey }),
      allowSharedAiKey,
      suspended: Boolean(quota?.suspended),
    };
  }

  getPublicConfig(tenantId) {
    const cleanTenantId = sanitizeTenantId(tenantId);
    const config = this.getConfig(cleanTenantId);
    const { apiKey, source, allowSharedAiKey } = this.resolveTenantApiKey(cleanTenantId, config);

    return {
      tenantId: cleanTenantId,
      enabled: Boolean(config.enabled),
      provider: config.provider,
      baseUrl: config.baseUrl,
      model: config.model,
      personaName: config.personaName || '',
      systemPrompt: config.systemPrompt,
      knowledgeBase: config.knowledgeBase || '',
      keywordTriggers: Array.isArray(config.keywordTriggers) ? config.keywordTriggers : [],
      ignoreKeywords: Array.isArray(config.ignoreKeywords) ? config.ignoreKeywords : [],
      contactFilterMode: config.contactFilterMode || 'all',
      whitelistContacts: Array.isArray(config.whitelistContacts) ? config.whitelistContacts : [],
      blacklistContacts: Array.isArray(config.blacklistContacts) ? config.blacklistContacts : [],
      vipContacts: Array.isArray(config.vipContacts) ? config.vipContacts : [],
      contactToneOverrides:
        config.contactToneOverrides && typeof config.contactToneOverrides === 'object'
          ? config.contactToneOverrides
          : {},
      humanTakeoverEnabled: config.humanTakeoverEnabled !== false,
      humanTakeoverMinutes: Number(config.humanTakeoverMinutes ?? DEFAULT_HUMAN_TAKEOVER_MINUTES),
      adaptiveTone: config.adaptiveTone !== false,
      autoQualifyLeads: Boolean(config.autoQualifyLeads),
      orderLookupEnabled: Boolean(config.orderLookupEnabled),
      orderLookupUrl: config.orderLookupUrl || '',
      hasOrderLookupHeader: Boolean(config.orderLookupHeader),
      businessHoursEnabled: Boolean(config.businessHoursEnabled),
      businessStartHour: Number(config.businessStartHour ?? 9),
      businessEndHour: Number(config.businessEndHour ?? 19),
      afterHoursMessage: config.afterHoursMessage || '',
      digestEnabled: Boolean(config.digestEnabled),
      digestHour: Number(config.digestHour ?? 9),
      digestPhone: config.digestPhone || '',
      mediaRepliesEnabled: config.mediaRepliesEnabled !== false,
      visionModel: config.visionModel || NEMOTRON_DEFAULT_VISION_MODEL,
      audioModel: config.audioModel || NEMOTRON_DEFAULT_AUDIO_MODEL,
      maxMediaBytes: Number(config.maxMediaBytes ?? DEFAULT_MAX_MEDIA_BYTES),
      debounceMs: Number(config.debounceMs ?? 3500),
      typingWhileThinking: config.typingWhileThinking !== false,
      reactionsEnabled: config.reactionsEnabled !== false,
      voiceReplyMode:
        config.voiceReplyMode === 'always' || config.voiceReplyMode === 'off'
          ? config.voiceReplyMode
          : 'match_voice',
      voiceName: resolveVoiceName(config.voiceName),
      selfCopilotEnabled: config.selfCopilotEnabled !== false,
      slashCommandsEnabled: config.slashCommandsEnabled !== false,
      documentRepliesEnabled: config.documentRepliesEnabled !== false,
      stickerRepliesEnabled: config.stickerRepliesEnabled !== false,
      imageGenEnabled: config.imageGenEnabled !== false,
      imageGenModel: config.imageGenModel || NEMOTRON_DEFAULT_IMAGE_MODEL,
      imageGenEndpoint: config.imageGenEndpoint || '',
      linkReaderEnabled: config.linkReaderEnabled !== false,
      autoLanguageVoice: config.autoLanguageVoice !== false,
      autoLanguageMatch: config.autoLanguageMatch !== false,
      upiId: String(config.upiId || '').trim(),
      merchantName: String(config.merchantName || '').trim(),
      upiMode: config.upiMode === 'test' ? 'test' : config.upiMode === 'off' ? 'off' : 'real',
      hasZapUpiKey: Boolean(String(config.zapUpiKey || '').trim()),
      zapUpiKeyMasked: maskApiKey(String(config.zapUpiKey || '').trim()),
      paymentAutoConfirm: Boolean(config.paymentAutoConfirm),
      paymentExpiryMinutes: Math.min(1440, Math.max(5, Number(config.paymentExpiryMinutes ?? 30) || 30)),
      paymentDeliveryText: String(config.paymentDeliveryText || '').trim(),
      hasBankSmsSecret: Boolean(String(config.bankSmsSecret || '').trim()),
      bankSmsSecretMasked: maskApiKey(String(config.bankSmsSecret || '').trim()),
      spamShieldEnabled: config.spamShieldEnabled !== false,
      spamBlockLinks: config.spamBlockLinks !== false,
      spamBlockedSenders: Array.isArray(config.spamBlockedSenders) ? config.spamBlockedSenders : [],
      vipVoiceName: config.vipVoiceName ? resolveVoiceName(config.vipVoiceName) : '',
      busyModeEnabled: Boolean(config.busyModeEnabled),
      busyProfile: BUSY_PRESETS[config.busyProfile] ? config.busyProfile : 'none',
      busyMessage: config.busyMessage || '',
      floodShieldEnabled: config.floodShieldEnabled !== false,
      floodMaxMessages: Number(config.floodMaxMessages ?? 8),
      floodWindowSeconds: Number(config.floodWindowSeconds ?? 30),
      floodCooldownMinutes: Number(config.floodCooldownMinutes ?? 5),
      temperature: config.temperature,
      maxTokens: config.maxTokens,
      skipQuietHours: Boolean(config.skipQuietHours),
      blockGroups: true,
      hasApiKey: Boolean(apiKey),
      apiKeyMasked: source === 'env' ? 'Shared Server Key' : maskApiKey(apiKey),
      apiKeySource: source,
      allowSharedAiKey,
      invoiceBusinessName: String(config.invoiceBusinessName || '').trim(),
      invoiceAddress: String(config.invoiceAddress || '').trim(),
      invoiceTaxId: String(config.invoiceTaxId || '').trim(),
      invoiceFooter: String(config.invoiceFooter || '').trim(),
      googleSheetsWebhookUrl: String(config.googleSheetsWebhookUrl || '').trim(),
      adAttributionRules: String(config.adAttributionRules || '').trim(),
      autoNudgeEnabled: Boolean(config.autoNudgeEnabled),
      autoNudgeHours: Math.min(48, Math.max(1, Number(config.autoNudgeHours ?? 3) || 3)),
      autoNudgeMessage: String(config.autoNudgeMessage || '').trim(),
      cartEnabled: Boolean(config.cartEnabled),
      reviewCollectorEnabled: Boolean(config.reviewCollectorEnabled),
      googleReviewUrl: String(config.googleReviewUrl || '').trim(),
      reviewDelayHours: Math.min(72, Math.max(0, Number(config.reviewDelayHours ?? 0) || 0)),
      handoffSummaryEnabled: Boolean(config.handoffSummaryEnabled),
      ownerAlertPhone: String(config.ownerAlertPhone || '').trim(),
    };
  }

  updateConfig(tenantId, updates = {}) {
    const { dir, filePath, cleanTenantId } = this.getConfigFilePath(tenantId);
    const current = this.getConfig(cleanTenantId);

    const provider = updates.provider && PROVIDER_PRESETS[updates.provider]
      ? updates.provider
      : current.provider;

    let nextBaseUrl =
      typeof updates.baseUrl === 'string' && updates.baseUrl.trim()
        ? updates.baseUrl.trim()
        : provider !== current.provider && PROVIDER_PRESETS[provider]?.baseUrl
        ? PROVIDER_PRESETS[provider].baseUrl
        : current.baseUrl;

    if (!nextBaseUrl && PROVIDER_PRESETS[provider]?.baseUrl) {
      nextBaseUrl = PROVIDER_PRESETS[provider].baseUrl;
    }

    try {
      const parsed = new URL(nextBaseUrl);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        throw new Error('Invalid protocol');
      }
    } catch {
      throw new ValidationError('Invalid Nemotron API Base URL. Must start with http:// or https://');
    }

    let nextApiKey = current.apiKey;
    if (updates.clearApiKey === true) {
      nextApiKey = '';
    } else if (typeof updates.apiKey === 'string' && updates.apiKey.trim()) {
      nextApiKey = updates.apiKey.trim();
    }

    const nextModel =
      typeof updates.model === 'string' && updates.model.trim()
        ? updates.model.trim()
        : current.model || NEMOTRON_DEFAULT_MODEL;

    const nextSystemPrompt =
      typeof updates.systemPrompt === 'string'
        ? updates.systemPrompt.trim() || DEFAULT_SYSTEM_PROMPT
        : current.systemPrompt;

    const contactFilterMode =
      updates.contactFilterMode === 'whitelist' ||
      updates.contactFilterMode === 'blacklist' ||
      updates.contactFilterMode === 'all'
        ? updates.contactFilterMode
        : current.contactFilterMode || 'all';

    const whitelistContacts =
      updates.whitelistContacts !== undefined
        ? normalizeContactList(updates.whitelistContacts)
        : current.whitelistContacts || [];

    const blacklistContacts =
      updates.blacklistContacts !== undefined
        ? normalizeContactList(updates.blacklistContacts)
        : current.blacklistContacts || [];

    const vipContacts =
      updates.vipContacts !== undefined
        ? normalizeContactList(updates.vipContacts)
        : current.vipContacts || [];

    const contactToneOverrides =
      current.contactToneOverrides && typeof current.contactToneOverrides === 'object'
        ? { ...current.contactToneOverrides }
        : {};

    const keywordTriggers =
      updates.keywordTriggers !== undefined
        ? normalizeKeywordList(updates.keywordTriggers)
        : current.keywordTriggers || [];

    const ignoreKeywords =
      updates.ignoreKeywords !== undefined
        ? normalizeKeywordList(updates.ignoreKeywords)
        : current.ignoreKeywords || [];

    const humanTakeoverMinutes =
      updates.humanTakeoverMinutes !== undefined && !Number.isNaN(Number(updates.humanTakeoverMinutes))
        ? Math.min(10080, Math.max(0, Math.round(Number(updates.humanTakeoverMinutes))))
        : Number(current.humanTakeoverMinutes ?? DEFAULT_HUMAN_TAKEOVER_MINUTES);

    const debounceMs =
      updates.debounceMs !== undefined && !Number.isNaN(Number(updates.debounceMs))
        ? Math.min(15000, Math.max(0, Math.round(Number(updates.debounceMs))))
        : Number(current.debounceMs ?? 3500);

    const voiceReplyMode =
      updates.voiceReplyMode === 'off' ||
      updates.voiceReplyMode === 'match_voice' ||
      updates.voiceReplyMode === 'always'
        ? updates.voiceReplyMode
        : current.voiceReplyMode || 'match_voice';

    const voiceName =
      typeof updates.voiceName === 'string' && updates.voiceName.trim()
        ? resolveVoiceName(updates.voiceName)
        : resolveVoiceName(current.voiceName);

    const vipVoiceName =
      typeof updates.vipVoiceName === 'string'
        ? updates.vipVoiceName.trim()
          ? resolveVoiceName(updates.vipVoiceName)
          : ''
        : current.vipVoiceName || '';

    const busyModeEnabled =
      updates.busyModeEnabled !== undefined ? Boolean(updates.busyModeEnabled) : Boolean(current.busyModeEnabled);

    const busyProfile = updates.busyProfile && BUSY_PRESETS[updates.busyProfile]
      ? updates.busyProfile
      : busyModeEnabled
      ? current.busyProfile && current.busyProfile !== 'none'
        ? current.busyProfile
        : 'custom'
      : 'none';

    const busyMessage =
      typeof updates.busyMessage === 'string' ? updates.busyMessage.trim() : current.busyMessage || '';

    const floodMaxMessages =
      updates.floodMaxMessages !== undefined && !Number.isNaN(Number(updates.floodMaxMessages))
        ? Math.min(50, Math.max(2, Math.round(Number(updates.floodMaxMessages))))
        : Number(current.floodMaxMessages ?? 8);

    const floodWindowSeconds =
      updates.floodWindowSeconds !== undefined && !Number.isNaN(Number(updates.floodWindowSeconds))
        ? Math.min(300, Math.max(5, Math.round(Number(updates.floodWindowSeconds))))
        : Number(current.floodWindowSeconds ?? 30);

    const floodCooldownMinutes =
      updates.floodCooldownMinutes !== undefined && !Number.isNaN(Number(updates.floodCooldownMinutes))
        ? Math.min(120, Math.max(1, Math.round(Number(updates.floodCooldownMinutes))))
        : Number(current.floodCooldownMinutes ?? 5);

    const imageGenModel =
      typeof updates.imageGenModel === 'string' && updates.imageGenModel.trim()
        ? updates.imageGenModel.trim()
        : current.imageGenModel || NEMOTRON_DEFAULT_IMAGE_MODEL;

    let imageGenEndpoint = current.imageGenEndpoint || '';
    if (typeof updates.imageGenEndpoint === 'string') {
      const trimmedImgEp = updates.imageGenEndpoint.trim();
      if (!trimmedImgEp) {
        imageGenEndpoint = '';
      } else {
        try {
          const parsedImg = new URL(trimmedImgEp);
          if (parsedImg.protocol !== 'http:' && parsedImg.protocol !== 'https:') {
            throw new Error('Invalid protocol');
          }
          imageGenEndpoint = trimmedImgEp.replace(/\/+$/, '');
        } catch {
          throw new ValidationError('Invalid Image Generation Endpoint URL. Must start with http:// or https://');
        }
      }
    }

    const temperature =
      updates.temperature !== undefined && !Number.isNaN(Number(updates.temperature))
        ? Math.min(2, Math.max(0, Number(updates.temperature)))
        : current.temperature;

    const maxTokens =
      updates.maxTokens !== undefined && !Number.isNaN(Number(updates.maxTokens))
        ? Math.min(16384, Math.max(64, Math.round(Number(updates.maxTokens))))
        : current.maxTokens;

    const nextConfig = {
      enabled: updates.enabled !== undefined ? Boolean(updates.enabled) : current.enabled,
      provider,
      baseUrl: nextBaseUrl.replace(/\/+$/, ''),
      model: nextModel,
      apiKey: nextApiKey,
      personaName:
        typeof updates.personaName === 'string' ? updates.personaName.trim() : current.personaName || '',
      systemPrompt: nextSystemPrompt,
      knowledgeBase:
        typeof updates.knowledgeBase === 'string'
          ? updates.knowledgeBase.trim()
          : current.knowledgeBase || '',
      keywordTriggers,
      ignoreKeywords,
      contactFilterMode,
      whitelistContacts,
      blacklistContacts,
      vipContacts,
      contactToneOverrides,
      humanTakeoverEnabled:
        updates.humanTakeoverEnabled !== undefined
          ? Boolean(updates.humanTakeoverEnabled)
          : current.humanTakeoverEnabled !== false,
      humanTakeoverMinutes,
      adaptiveTone:
        updates.adaptiveTone !== undefined
          ? Boolean(updates.adaptiveTone)
          : current.adaptiveTone !== false,
      autoQualifyLeads:
        updates.autoQualifyLeads !== undefined
          ? Boolean(updates.autoQualifyLeads)
          : Boolean(current.autoQualifyLeads),
      orderLookupEnabled:
        updates.orderLookupEnabled !== undefined
          ? Boolean(updates.orderLookupEnabled)
          : Boolean(current.orderLookupEnabled),
      orderLookupUrl:
        typeof updates.orderLookupUrl === 'string'
          ? updates.orderLookupUrl.trim()
          : current.orderLookupUrl || '',
      orderLookupHeader:
        typeof updates.orderLookupHeader === 'string' && updates.orderLookupHeader.trim()
          ? updates.orderLookupHeader.trim()
          : current.orderLookupHeader || '',
      businessHoursEnabled:
        updates.businessHoursEnabled !== undefined
          ? Boolean(updates.businessHoursEnabled)
          : Boolean(current.businessHoursEnabled),
      businessStartHour: Math.min(23, Math.max(0, Number(updates.businessStartHour ?? current.businessStartHour ?? 9))),
      businessEndHour: Math.min(23, Math.max(0, Number(updates.businessEndHour ?? current.businessEndHour ?? 19))),
      afterHoursMessage:
        typeof updates.afterHoursMessage === 'string'
          ? updates.afterHoursMessage.trim()
          : current.afterHoursMessage || '',
      digestEnabled:
        updates.digestEnabled !== undefined
          ? Boolean(updates.digestEnabled)
          : Boolean(current.digestEnabled),
      digestHour: Math.min(23, Math.max(0, Number(updates.digestHour ?? current.digestHour ?? 9))),
      digestPhone:
        typeof updates.digestPhone === 'string'
          ? updates.digestPhone.trim()
          : current.digestPhone || '',
      mediaRepliesEnabled:
        updates.mediaRepliesEnabled !== undefined
          ? Boolean(updates.mediaRepliesEnabled)
          : current.mediaRepliesEnabled !== false,
      visionModel:
        typeof updates.visionModel === 'string' && updates.visionModel.trim()
          ? updates.visionModel.trim()
          : current.visionModel || NEMOTRON_DEFAULT_VISION_MODEL,
      audioModel:
        typeof updates.audioModel === 'string' && updates.audioModel.trim()
          ? updates.audioModel.trim()
          : current.audioModel || NEMOTRON_DEFAULT_AUDIO_MODEL,
      maxMediaBytes: Number(current.maxMediaBytes ?? DEFAULT_MAX_MEDIA_BYTES),
      debounceMs,
      typingWhileThinking:
        updates.typingWhileThinking !== undefined
          ? Boolean(updates.typingWhileThinking)
          : current.typingWhileThinking !== false,
      reactionsEnabled:
        updates.reactionsEnabled !== undefined
          ? Boolean(updates.reactionsEnabled)
          : current.reactionsEnabled !== false,
      voiceReplyMode,
      voiceName,
      selfCopilotEnabled:
        updates.selfCopilotEnabled !== undefined
          ? Boolean(updates.selfCopilotEnabled)
          : current.selfCopilotEnabled !== false,
      slashCommandsEnabled:
        updates.slashCommandsEnabled !== undefined
          ? Boolean(updates.slashCommandsEnabled)
          : current.slashCommandsEnabled !== false,
      documentRepliesEnabled:
        updates.documentRepliesEnabled !== undefined
          ? Boolean(updates.documentRepliesEnabled)
          : current.documentRepliesEnabled !== false,
      stickerRepliesEnabled:
        updates.stickerRepliesEnabled !== undefined
          ? Boolean(updates.stickerRepliesEnabled)
          : current.stickerRepliesEnabled !== false,
      imageGenEnabled:
        updates.imageGenEnabled !== undefined
          ? Boolean(updates.imageGenEnabled)
          : current.imageGenEnabled !== false,
      imageGenModel,
      imageGenEndpoint,
      linkReaderEnabled:
        updates.linkReaderEnabled !== undefined
          ? Boolean(updates.linkReaderEnabled)
          : current.linkReaderEnabled !== false,
      autoLanguageVoice:
        updates.autoLanguageVoice !== undefined
          ? Boolean(updates.autoLanguageVoice)
          : current.autoLanguageVoice !== false,
      autoLanguageMatch:
        updates.autoLanguageMatch !== undefined
          ? Boolean(updates.autoLanguageMatch)
          : current.autoLanguageMatch !== false,
      upiId:
        updates.upiId !== undefined ? String(updates.upiId || '').trim().slice(0, 100) : String(current.upiId || ''),
      merchantName:
        updates.merchantName !== undefined
          ? String(updates.merchantName || '').trim().slice(0, 80)
          : String(current.merchantName || ''),
      upiMode:
        updates.upiMode !== undefined
          ? updates.upiMode === 'test'
            ? 'test'
            : updates.upiMode === 'off'
              ? 'off'
              : 'real'
          : current.upiMode === 'test'
            ? 'test'
            : current.upiMode === 'off'
              ? 'off'
              : 'real',
      zapUpiKey:
        updates.zapUpiKey !== undefined
          ? updates.zapUpiKey === null || updates.zapUpiKey === ''
            ? ''
            : String(updates.zapUpiKey).trim()
          : String(current.zapUpiKey || ''),
      paymentAutoConfirm:
        updates.paymentAutoConfirm !== undefined
          ? Boolean(updates.paymentAutoConfirm)
          : Boolean(current.paymentAutoConfirm),
      paymentExpiryMinutes:
        updates.paymentExpiryMinutes !== undefined
          ? Math.min(1440, Math.max(5, Number(updates.paymentExpiryMinutes) || 30))
          : Math.min(1440, Math.max(5, Number(current.paymentExpiryMinutes ?? 30) || 30)),
      paymentDeliveryText:
        updates.paymentDeliveryText !== undefined
          ? String(updates.paymentDeliveryText || '').trim().slice(0, 1000)
          : String(current.paymentDeliveryText || '').trim(),
      bankSmsSecret:
        updates.bankSmsSecret !== undefined
          ? updates.bankSmsSecret === null || updates.bankSmsSecret === ''
            ? ''
            : String(updates.bankSmsSecret).trim().slice(0, 128)
          : String(current.bankSmsSecret || ''),
      invoiceBusinessName:
        updates.invoiceBusinessName !== undefined
          ? String(updates.invoiceBusinessName || '').trim().slice(0, 100)
          : String(current.invoiceBusinessName || ''),
      invoiceAddress:
        updates.invoiceAddress !== undefined
          ? String(updates.invoiceAddress || '').trim().slice(0, 180)
          : String(current.invoiceAddress || ''),
      invoiceTaxId:
        updates.invoiceTaxId !== undefined
          ? String(updates.invoiceTaxId || '').trim().slice(0, 48)
          : String(current.invoiceTaxId || ''),
      invoiceFooter:
        updates.invoiceFooter !== undefined
          ? String(updates.invoiceFooter || '').trim().slice(0, 160)
          : String(current.invoiceFooter || ''),
      googleSheetsWebhookUrl:
        updates.googleSheetsWebhookUrl !== undefined
          ? String(updates.googleSheetsWebhookUrl || '').trim().slice(0, 400)
          : String(current.googleSheetsWebhookUrl || ''),
      adAttributionRules:
        updates.adAttributionRules !== undefined
          ? String(updates.adAttributionRules || '').trim().slice(0, 1000)
          : String(current.adAttributionRules || ''),
      autoNudgeEnabled:
        updates.autoNudgeEnabled !== undefined
          ? Boolean(updates.autoNudgeEnabled)
          : Boolean(current.autoNudgeEnabled),
      autoNudgeHours:
        updates.autoNudgeHours !== undefined
          ? Math.min(48, Math.max(1, Number(updates.autoNudgeHours) || 3))
          : Math.min(48, Math.max(1, Number(current.autoNudgeHours ?? 3) || 3)),
      autoNudgeMessage:
        updates.autoNudgeMessage !== undefined
          ? String(updates.autoNudgeMessage || '').trim().slice(0, 500)
          : String(current.autoNudgeMessage || ''),
      cartEnabled:
        updates.cartEnabled !== undefined
          ? Boolean(updates.cartEnabled)
          : Boolean(current.cartEnabled),
      reviewCollectorEnabled:
        updates.reviewCollectorEnabled !== undefined
          ? Boolean(updates.reviewCollectorEnabled)
          : Boolean(current.reviewCollectorEnabled),
      googleReviewUrl:
        updates.googleReviewUrl !== undefined
          ? String(updates.googleReviewUrl || '').trim().slice(0, 300)
          : String(current.googleReviewUrl || ''),
      reviewDelayHours:
        updates.reviewDelayHours !== undefined
          ? Math.min(72, Math.max(0, Number(updates.reviewDelayHours) || 0))
          : Math.min(72, Math.max(0, Number(current.reviewDelayHours ?? 0) || 0)),
      handoffSummaryEnabled:
        updates.handoffSummaryEnabled !== undefined
          ? Boolean(updates.handoffSummaryEnabled)
          : Boolean(current.handoffSummaryEnabled),
      ownerAlertPhone:
        updates.ownerAlertPhone !== undefined
          ? String(updates.ownerAlertPhone || '').replace(/\D/g, '').slice(0, 20)
          : String(current.ownerAlertPhone || ''),
      spamShieldEnabled:
        updates.spamShieldEnabled !== undefined
          ? Boolean(updates.spamShieldEnabled)
          : current.spamShieldEnabled !== false,
      spamBlockLinks:
        updates.spamBlockLinks !== undefined
          ? Boolean(updates.spamBlockLinks)
          : current.spamBlockLinks !== false,
      spamBlockedSenders: Array.isArray(updates.spamBlockedSenders)
        ? updates.spamBlockedSenders.map((s) => String(s || '').trim()).filter(Boolean).slice(0, 200)
        : Array.isArray(current.spamBlockedSenders)
          ? current.spamBlockedSenders
          : [],
      vipVoiceName,
      busyModeEnabled,
      busyProfile: busyModeEnabled ? busyProfile : 'none',
      busyMessage,
      floodShieldEnabled:
        updates.floodShieldEnabled !== undefined
          ? Boolean(updates.floodShieldEnabled)
          : current.floodShieldEnabled !== false,
      floodMaxMessages,
      floodWindowSeconds,
      floodCooldownMinutes,
      temperature,
      maxTokens,
      skipQuietHours:
        updates.skipQuietHours !== undefined ? Boolean(updates.skipQuietHours) : current.skipQuietHours,
      blockGroups: true,
    };

    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(filePath, JSON.stringify(nextConfig, null, 2), 'utf8');
    this.configs.set(cleanTenantId, nextConfig);
    this.onStateMutated?.();
    return this.getPublicConfig(cleanTenantId);
  }

  defaultStats() {
    return {
      totalReplies: 0,
      textReplies: 0,
      imageReplies: 0,
      imagesGenerated: 0,
      audioReplies: 0,
      documentReplies: 0,
      stickerReplies: 0,
      voiceOutReplies: 0,
      linkReplies: 0,
      linksRead: 0,
      floodBlocked: 0,
      savageReplies: 0,
      politeReplies: 0,
    };
  }

  ensureTenantStorageLoaded(tenantId) {
    const { filePath, cleanTenantId } = this.getHistoryFilePath(tenantId);
    if (
      this.histories.has(cleanTenantId) &&
      this.pausedContacts.has(cleanTenantId) &&
      this.contactTags.has(cleanTenantId) &&
      this.optOuts.has(cleanTenantId) &&
      this.urgentContacts.has(cleanTenantId) &&
      this.stats.has(cleanTenantId) &&
      this.catchupDigests.has(cleanTenantId)
    ) {
      return {
        cleanTenantId,
        historyMap: this.histories.get(cleanTenantId),
        pausedMap: this.pausedContacts.get(cleanTenantId),
        tagsMap: this.contactTags.get(cleanTenantId),
        optOutMap: this.optOuts.get(cleanTenantId),
        urgentMap: this.urgentContacts.get(cleanTenantId),
        statsObj: this.stats.get(cleanTenantId),
        catchupList: this.catchupDigests.get(cleanTenantId),
      };
    }

    const historyMap = new Map();
    const pausedMap = new Map();
    const tagsMap = new Map();
    const optOutMap = new Map();
    const urgentMap = new Map();
    let statsObj = this.defaultStats();
    let catchupList = [];

    if (fs.existsSync(filePath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
        if (parsed.histories && typeof parsed.histories === 'object') {
          for (const [jid, entry] of Object.entries(parsed.histories)) {
            if (entry && Array.isArray(entry.messages)) {
              historyMap.set(jid, {
                messages: entry.messages.slice(-this.maxHistoryMessages),
                pushName: entry.pushName || null,
                updatedAt: entry.updatedAt || null,
              });
            }
          }
        }
        if (parsed.pausedContacts && typeof parsed.pausedContacts === 'object') {
          for (const [jid, pauseEntry] of Object.entries(parsed.pausedContacts)) {
            if (pauseEntry && typeof pauseEntry === 'object') {
              pausedMap.set(jid, pauseEntry);
            }
          }
        }
        if (parsed.contactTags && typeof parsed.contactTags === 'object') {
          for (const [jid, tagEntry] of Object.entries(parsed.contactTags)) {
            if (tagEntry && typeof tagEntry === 'object' && tagEntry.stage) {
              tagsMap.set(jid, tagEntry);
            }
          }
        }
        if (parsed.optOuts && typeof parsed.optOuts === 'object') {
          for (const [jid, optEntry] of Object.entries(parsed.optOuts)) {
            if (optEntry && typeof optEntry === 'object') {
              optOutMap.set(jid, optEntry);
            }
          }
        }
        if (parsed.urgentContacts && typeof parsed.urgentContacts === 'object') {
          for (const [jid, urgEntry] of Object.entries(parsed.urgentContacts)) {
            if (urgEntry && typeof urgEntry === 'object') {
              urgentMap.set(jid, urgEntry);
            }
          }
        }
        if (parsed.stats && typeof parsed.stats === 'object') {
          statsObj = { ...statsObj, ...parsed.stats };
        }
        if (Array.isArray(parsed.catchupDigest)) {
          catchupList = parsed.catchupDigest.slice(-50);
        }
      } catch {
        // Ignore corrupt history file
      }
    }

    this.histories.set(cleanTenantId, historyMap);
    this.pausedContacts.set(cleanTenantId, pausedMap);
    this.contactTags.set(cleanTenantId, tagsMap);
    this.optOuts.set(cleanTenantId, optOutMap);
    this.urgentContacts.set(cleanTenantId, urgentMap);
    this.stats.set(cleanTenantId, statsObj);
    this.catchupDigests.set(cleanTenantId, catchupList);
    return { cleanTenantId, historyMap, pausedMap, tagsMap, optOutMap, urgentMap, statsObj, catchupList };
  }

  persistTenantStorage(tenantId) {
    const { dir, filePath, cleanTenantId } = this.getHistoryFilePath(tenantId);
    const historyMap = this.histories.get(cleanTenantId) ?? new Map();
    const pausedMap = this.pausedContacts.get(cleanTenantId) ?? new Map();
    const tagsMap = this.contactTags.get(cleanTenantId) ?? new Map();
    const optOutMap = this.optOuts.get(cleanTenantId) ?? new Map();
    const urgentMap = this.urgentContacts.get(cleanTenantId) ?? new Map();
    const statsObj = this.stats.get(cleanTenantId) ?? this.defaultStats();
    const catchupList = (this.catchupDigests.get(cleanTenantId) ?? []).slice(-50);

    // Trim oldest histories if contact count exceeds limit
    while (historyMap.size > this.maxPersistedContacts) {
      const oldestKey = historyMap.keys().next().value;
      historyMap.delete(oldestKey);
    }

    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      filePath,
      JSON.stringify(
        {
          histories: Object.fromEntries(historyMap),
          pausedContacts: Object.fromEntries(pausedMap),
          contactTags: Object.fromEntries(tagsMap),
          optOuts: Object.fromEntries(optOutMap),
          urgentContacts: Object.fromEntries(urgentMap),
          stats: statsObj,
          catchupDigest: catchupList,
        },
        null,
        2
      ),
      'utf8'
    );
    this.onStateMutated?.();
  }

  deleteTenant(tenantId) {
    const { filePath: cfgPath, cleanTenantId } = this.getConfigFilePath(tenantId);
    const { filePath: histPath } = this.getHistoryFilePath(cleanTenantId);

    this.configs.delete(cleanTenantId);
    this.histories.delete(cleanTenantId);
    this.pausedContacts.delete(cleanTenantId);
    this.contactTags.delete(cleanTenantId);
    this.optOuts.delete(cleanTenantId);
    this.urgentContacts.delete(cleanTenantId);
    this.stats.delete(cleanTenantId);
    this.catchupDigests.delete(cleanTenantId);

    let removedFile = false;
    for (const target of [cfgPath, histPath]) {
      if (fs.existsSync(target)) {
        fs.rmSync(target, { force: true });
        removedFile = true;
      }
    }
    if (removedFile) {
      this.onStateMutated?.();
    }
    return { deleted: true, tenantId: cleanTenantId };
  }

  setBusyMode(tenantId, { enabled, profile, message } = {}) {
    const isEnabled = enabled !== undefined ? Boolean(enabled) : profile && profile !== 'none';
    const nextProfile = !isEnabled
      ? 'none'
      : BUSY_PRESETS[profile] && profile !== 'none'
      ? profile
      : 'custom';
    const note =
      typeof message === 'string' && message.trim()
        ? message.trim()
        : BUSY_PRESETS[nextProfile]?.defaultNote || '';

    return this.updateConfig(tenantId, {
      busyModeEnabled: isEnabled,
      busyProfile: nextProfile,
      busyMessage: isEnabled ? note : '',
    });
  }

  recordCatchupItem(tenantId, { jid, pushName, snippet, isVip = false } = {}) {
    const { cleanTenantId, catchupList } = this.ensureTenantStorageLoaded(tenantId);
    const cleanSnippet = String(snippet ?? '').trim().slice(0, 220);
    if (!cleanSnippet) return null;

    const item = {
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      jid,
      pushName: pushName || null,
      snippet: cleanSnippet,
      urgent: URGENT_CATCHUP_PATTERN.test(cleanSnippet),
      isVip: Boolean(isVip),
      timestamp: new Date().toISOString(),
    };
    catchupList.push(item);
    if (catchupList.length > 50) {
      catchupList.splice(0, catchupList.length - 50);
    }
    this.persistTenantStorage(cleanTenantId);
    return item;
  }

  getCatchupDigest(tenantId) {
    const { catchupList } = this.ensureTenantStorageLoaded(tenantId);
    return [...catchupList].reverse();
  }

  clearCatchupDigest(tenantId) {
    const { cleanTenantId, catchupList } = this.ensureTenantStorageLoaded(tenantId);
    catchupList.length = 0;
    this.persistTenantStorage(cleanTenantId);
    return { cleared: true };
  }

  formatCatchupText(tenantId) {
    const items = this.getCatchupDigest(tenantId);
    if (items.length === 0) {
      return '📭 *Catch-Up Digest:* No missed messages logged while you were away.';
    }
    const lines = [`📬 *Catch-Up Digest (${items.length} message${items.length === 1 ? '' : 's'}):*`];
    for (const item of items.slice(0, 15)) {
      const tags = [item.urgent ? '🚨 URGENT' : null, item.isVip ? '⭐ VIP' : null].filter(Boolean);
      const tagStr = tags.length > 0 ? ` [${tags.join(' | ')}]` : '';
      const who = item.pushName || item.jid;
      lines.push(`• *${who}*${tagStr}: ${item.snippet}`);
    }
    if (items.length > 15) {
      lines.push(`_...and ${items.length - 15} earlier messages. View all on the dashboard._`);
    }
    return lines.join('\n');
  }

  incrementFloodBlocked(tenantId) {
    const { cleanTenantId, statsObj } = this.ensureTenantStorageLoaded(tenantId);
    statsObj.floodBlocked = (statsObj.floodBlocked || 0) + 1;
    this.persistTenantStorage(cleanTenantId);
    return statsObj.floodBlocked;
  }

  /**
   * Evaluate whether an incoming direct message should trigger an AI reply
   * based on contact allow/block lists, human takeover pauses, and keyword filters.
   */
  evaluateIncomingPolicy(tenantId, senderJid, altJid, incomingText, options = {}) {
    const config = this.getConfig(tenantId);
    const { pausedMap } = this.ensureTenantStorageLoaded(tenantId);
    const canonical = stripDeviceFromJid(senderJid);
    const canonicalAlt = altJid ? stripDeviceFromJid(altJid) : null;

    // 1. Check active human-takeover pause
    for (const candidate of [canonical, canonicalAlt].filter(Boolean)) {
      const pause = pausedMap.get(candidate);
      if (pause) {
        if (pause.resumeAt && Date.now() >= pause.resumeAt) {
          pausedMap.delete(candidate);
          this.persistTenantStorage(tenantId);
        } else {
          return {
            allowed: false,
            reason: 'human_takeover_paused',
            detail: pause.resumeAt
              ? `Paused until ${new Date(pause.resumeAt).toLocaleTimeString()}`
              : 'Paused manually',
          };
        }
      }
    }

    // 2. Contact whitelist / blacklist filtering
    const mode = config.contactFilterMode || 'all';
    if (mode === 'whitelist') {
      if (!contactMatchesList(canonical, canonicalAlt, config.whitelistContacts)) {
        return { allowed: false, reason: 'not_in_whitelist' };
      }
    } else if (mode === 'blacklist') {
      if (contactMatchesList(canonical, canonicalAlt, config.blacklistContacts)) {
        return { allowed: false, reason: 'blacklisted_contact' };
      }
    }

    // 3. Keyword ignore / trigger rules
    const normalizedText = String(incomingText ?? '').toLowerCase();
    const ignoreList = Array.isArray(config.ignoreKeywords) ? config.ignoreKeywords : [];
    if (ignoreList.some((kw) => kw && normalizedText.includes(kw))) {
      return { allowed: false, reason: 'ignore_keyword_matched' };
    }

    if (!options.skipKeywordTrigger) {
      const triggerList = Array.isArray(config.keywordTriggers) ? config.keywordTriggers : [];
      if (triggerList.length > 0 && !triggerList.some((kw) => kw && normalizedText.includes(kw))) {
        return { allowed: false, reason: 'keyword_trigger_not_matched' };
      }
    }

    return { allowed: true };
  }

  pauseContact(tenantId, target, options = {}) {
    const canonical = normalizeContactIdentifier(target);
    const { cleanTenantId, pausedMap } = this.ensureTenantStorageLoaded(tenantId);
    const config = this.getConfig(cleanTenantId);

    const minutes =
      options.minutes !== undefined
        ? Math.max(0, Number(options.minutes))
        : Number(config.humanTakeoverMinutes ?? DEFAULT_HUMAN_TAKEOVER_MINUTES);

    const now = Date.now();
    const entry = {
      jid: canonical,
      label: options.label || canonical,
      reason: options.reason || 'human_takeover',
      pausedAt: now,
      resumeAt: minutes > 0 ? now + minutes * 60 * 1000 : null,
    };

    pausedMap.set(canonical, entry);
    this.persistTenantStorage(cleanTenantId);
    return entry;
  }

  resumeContact(tenantId, target) {
    const canonical = normalizeContactIdentifier(target);
    const { cleanTenantId, pausedMap } = this.ensureTenantStorageLoaded(tenantId);
    const existed = pausedMap.delete(canonical);
    if (existed) {
      this.persistTenantStorage(cleanTenantId);
    }
    return { jid: canonical, resumed: existed };
  }

  setContactTone(tenantId, target, mode = 'default') {
    const canonical = normalizeContactIdentifier(target);
    if (mode !== 'default' && mode !== 'polite' && mode !== 'savage') {
      throw new ValidationError('Tone mode must be one of: default, polite, savage');
    }

    const { dir, filePath, cleanTenantId } = this.getConfigFilePath(tenantId);
    const current = this.getConfig(cleanTenantId);
    const overrides = {
      ...(current.contactToneOverrides && typeof current.contactToneOverrides === 'object'
        ? current.contactToneOverrides
        : {}),
    };

    if (mode === 'default') {
      delete overrides[canonical];
    } else {
      overrides[canonical] = mode;
    }

    const nextConfig = { ...current, contactToneOverrides: overrides };
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(filePath, JSON.stringify(nextConfig, null, 2), 'utf8');
    this.configs.set(cleanTenantId, nextConfig);
    this.onStateMutated?.();
    return { jid: canonical, mode };
  }

  setContactTag(tenantId, target, stage = '') {
    const canonical = normalizeContactIdentifier(target);
    const normalizedStage = String(stage ?? '').trim().toLowerCase();
    const allowed = new Set(['', 'new', 'interested', 'follow_up', 'converted', 'archived']);
    if (!allowed.has(normalizedStage)) {
      throw new ValidationError(
        'Lead stage must be one of: new, interested, follow_up, converted, archived (or empty to clear)'
      );
    }

    const { cleanTenantId, tagsMap } = this.ensureTenantStorageLoaded(tenantId);
    const prev = tagsMap.get(canonical) || {};
    if (!normalizedStage && !prev.source && !prev.assignedTo) {
      tagsMap.delete(canonical);
    } else {
      tagsMap.set(canonical, {
        ...prev,
        stage: normalizedStage,
        updatedAt: new Date().toISOString(),
      });
    }
    this.persistTenantStorage(cleanTenantId);
    return {
      jid: canonical,
      leadStage: normalizedStage,
      leadSource: prev.source || '',
      assignedTo: prev.assignedTo || '',
    };
  }

  setContactMeta(tenantId, target, { source, assignedTo } = {}) {
    const canonical = normalizeContactIdentifier(target);
    const { cleanTenantId, tagsMap } = this.ensureTenantStorageLoaded(tenantId);
    const prev = tagsMap.get(canonical) || {};
    const next = {
      ...prev,
      stage: prev.stage || '',
      source: source !== undefined ? String(source || '').trim().slice(0, 40) : prev.source || '',
      assignedTo: assignedTo !== undefined ? String(assignedTo || '').trim().slice(0, 40) : prev.assignedTo || '',
      updatedAt: new Date().toISOString(),
    };
    tagsMap.set(canonical, next);
    this.persistTenantStorage(cleanTenantId);
    return {
      jid: canonical,
      leadStage: next.stage,
      leadSource: next.source,
      assignedTo: next.assignedTo,
    };
  }

  classifyLeadIntent(userText = '', replyText = '') {
    const combined = `${userText} ${replyText}`.toLowerCase();
    if (/\b(paid|payment done|transferred|sent money|upi done|confirmed|order placed|purchased)\b/.test(combined)) {
      return 'converted';
    }
    if (/\b(later|tomorrow|next week|call me|send details|brochure|let me think|follow up)\b/.test(combined)) {
      return 'follow_up';
    }
    if (/\b(price|pricing|cost|plan|buy|demo|quote|book|order|trial|subscribe|how much|fees|charge)\b/.test(combined)) {
      return 'interested';
    }
    if (String(userText).trim().length > 0) {
      return 'new';
    }
    return '';
  }

  autoQualifyContact(tenantId, target, userText = '', replyText = '') {
    const config = this.getConfig(tenantId);
    if (!config.autoQualifyLeads) return { updated: false, leadStage: '' };

    const canonical = normalizeContactIdentifier(target);
    const { cleanTenantId, tagsMap } = this.ensureTenantStorageLoaded(tenantId);
    const currentStage = tagsMap.get(canonical)?.stage || '';
    if (currentStage === 'converted' || currentStage === 'archived') {
      return { updated: false, leadStage: currentStage };
    }

    const detected = this.classifyLeadIntent(userText, replyText);
    const rank = { '': 0, new: 1, follow_up: 2, interested: 3, converted: 4 };
    if (!detected || (rank[detected] ?? 0) <= (rank[currentStage] ?? 0)) {
      return { updated: false, leadStage: currentStage };
    }

    tagsMap.set(canonical, {
      stage: detected,
      updatedAt: new Date().toISOString(),
    });
    this.persistTenantStorage(cleanTenantId);
    return { updated: true, jid: canonical, leadStage: detected };
  }

  setContactOptOut(tenantId, target, optedOut = true, reason = 'user_stop') {
    const canonical = normalizeContactIdentifier(target);
    const { cleanTenantId, optOutMap } = this.ensureTenantStorageLoaded(tenantId);
    if (optedOut) {
      optOutMap.set(canonical, {
        jid: canonical,
        reason,
        optedOutAt: new Date().toISOString(),
      });
    } else {
      optOutMap.delete(canonical);
    }
    this.persistTenantStorage(cleanTenantId);
    return { jid: canonical, optedOut: Boolean(optedOut) };
  }

  isOptedOut(tenantId, target) {
    const canonical = normalizeContactIdentifier(target);
    const { optOutMap } = this.ensureTenantStorageLoaded(tenantId);
    return optOutMap.has(canonical);
  }

  detectUrgentSentiment(text = '') {
    const lower = String(text ?? '').toLowerCase();
    const match = lower.match(/\b(refund|broken|scam|fraud|complaint|lawyer|terrible|worst|angry|cancel order|chargeback|cheated|urgent)\b/);
    return match ? match[1] : null;
  }

  markContactUrgent(tenantId, target, reason = 'urgent') {
    const canonical = normalizeContactIdentifier(target);
    const { cleanTenantId, urgentMap } = this.ensureTenantStorageLoaded(tenantId);
    urgentMap.set(canonical, { reason, flaggedAt: new Date().toISOString() });
    this.persistTenantStorage(cleanTenantId);
    return { jid: canonical, urgentFlag: true, reason };
  }

  resolveContactTonePreference(config, senderJid, altJid = null) {
    const overrides =
      config.contactToneOverrides && typeof config.contactToneOverrides === 'object'
        ? config.contactToneOverrides
        : {};
    const canonical = stripDeviceFromJid(senderJid);
    const canonicalAlt = altJid ? stripDeviceFromJid(altJid) : null;

    for (const candidate of [canonical, canonicalAlt].filter(Boolean)) {
      const override = overrides[candidate];
      if (override === 'polite' || override === 'savage') {
        return { preference: override, isVip: override === 'polite' };
      }
    }

    if (contactMatchesList(canonical, canonicalAlt, config.vipContacts)) {
      return { preference: 'polite', isVip: true };
    }

    return { preference: 'default', isVip: false };
  }

  listContacts(tenantId) {
    const { cleanTenantId, historyMap, pausedMap, tagsMap, optOutMap, urgentMap } = this.ensureTenantStorageLoaded(tenantId);
    const config = this.getConfig(cleanTenantId);
    const now = Date.now();
    let expiredRemoved = false;

    for (const [jid, pause] of pausedMap.entries()) {
      if (pause.resumeAt && now >= pause.resumeAt) {
        pausedMap.delete(jid);
        expiredRemoved = true;
      }
    }
    if (expiredRemoved) {
      this.persistTenantStorage(cleanTenantId);
    }

    const combined = new Map();
    for (const [jid, hist] of historyMap.entries()) {
      const msgs = Array.isArray(hist.messages) ? hist.messages : [];
      const lastMsg = msgs.length > 0 ? msgs[msgs.length - 1] : null;
      const lastUser = [...msgs].reverse().find((m) => m.role === 'user');
      const lastAssistant = [...msgs].reverse().find((m) => m.role === 'assistant');
      const { preference, isVip } = this.resolveContactTonePreference(config, jid, null);
      const tagEntry = tagsMap.get(jid);

      combined.set(jid, {
        jid,
        pushName: hist.pushName || null,
        messageCount: msgs.length,
        updatedAt: hist.updatedAt || null,
        lastMessage: lastMsg?.content || '',
        lastModality: lastUser?.modality || 'text',
        lastToneMode: lastAssistant?.toneMode || 'normal',
        toneOverride: preference,
        isVip,
        leadStage: tagEntry?.stage || '',
        leadSource: tagEntry?.source || '',
        assignedTo: tagEntry?.assignedTo || '',
        optedOut: optOutMap.has(jid),
        urgentFlag: urgentMap.has(jid),
        paused: false,
        pauseReason: null,
        resumeAt: null,
      });
    }

    for (const [jid, pause] of pausedMap.entries()) {
      const { preference, isVip } = this.resolveContactTonePreference(config, jid, null);
      const tagEntry = tagsMap.get(jid);
      const existing = combined.get(jid) ?? {
        jid,
        pushName: pause.label && pause.label !== jid ? pause.label : null,
        messageCount: 0,
        updatedAt: null,
        lastMessage: '',
        lastModality: 'text',
        lastToneMode: 'normal',
        toneOverride: preference,
        isVip,
        leadStage: tagEntry?.stage || '',
        leadSource: tagEntry?.source || '',
        assignedTo: tagEntry?.assignedTo || '',
      };
      combined.set(jid, {
        ...existing,
        paused: true,
        pauseReason: pause.reason,
        resumeAt: pause.resumeAt,
      });
    }

    for (const [jid, urg] of urgentMap.entries()) {
      if (!combined.has(jid)) {
        const { preference, isVip } = this.resolveContactTonePreference(config, jid, null);
        const tagEntry = tagsMap.get(jid);
        combined.set(jid, {
          jid,
          pushName: null,
          messageCount: 0,
          updatedAt: urg.flaggedAt || null,
          lastMessage: '',
          lastModality: 'text',
          lastToneMode: 'normal',
          toneOverride: preference,
          isVip,
          leadStage: tagEntry?.stage || '',
          leadSource: tagEntry?.source || '',
          assignedTo: tagEntry?.assignedTo || '',
          optedOut: optOutMap.has(jid),
          urgentFlag: true,
          paused: false,
          pauseReason: null,
          resumeAt: null,
        });
      }
    }

    return Array.from(combined.values()).sort((a, b) => {
      if (a.paused !== b.paused) return a.paused ? -1 : 1;
      return String(b.updatedAt || '').localeCompare(String(a.updatedAt || ''));
    });
  }

  getChatDashboard(tenantId) {
    const { cleanTenantId, statsObj, catchupList } = this.ensureTenantStorageLoaded(tenantId);
    const config = this.getConfig(cleanTenantId);
    const contacts = this.listContacts(cleanTenantId);
    const leadFunnel = {
      total: contacts.length,
      new: 0,
      interested: 0,
      follow_up: 0,
      converted: 0,
      archived: 0,
      untagged: 0,
    };
    for (const c of contacts) {
      if (c.leadStage && Object.prototype.hasOwnProperty.call(leadFunnel, c.leadStage)) {
        leadFunnel[c.leadStage] += 1;
      } else {
        leadFunnel.untagged += 1;
      }
    }
    return {
      stats: { ...this.defaultStats(), ...statsObj },
      leadFunnel,
      contacts,
      catchupDigest: [...catchupList].reverse(),
      busyMode: {
        enabled: Boolean(config.busyModeEnabled),
        profile: config.busyProfile || 'none',
        message: config.busyMessage || '',
      },
    };
  }

  getAnalytics(tenantId) {
    const dash = this.getChatDashboard(tenantId);
    const stats = dash.stats || {};
    const contacts = dash.contacts || [];
    const aiReplies = Number(stats.replied || 0);
    const manualOrSkipped = Number(stats.skipped || 0);
    const totalMessages = contacts.reduce((sum, c) => sum + Number(c.messageCount || 0), 0);
    const estimatedMinutesSaved = aiReplies * 2;
    const totalLeads = dash.leadFunnel?.total || 0;
    const convertedCount = dash.leadFunnel?.converted || 0;
    const conversionRatePct = totalLeads > 0 ? Math.round((convertedCount / totalLeads) * 100) : 0;

    const sourceMap = {};
    const agentMap = {};
    for (const c of contacts) {
      const src = c.leadSource || 'Direct';
      sourceMap[src] = (sourceMap[src] || 0) + 1;
      const agent = c.assignedTo || 'Unassigned';
      agentMap[agent] = (agentMap[agent] || 0) + 1;
    }

    return {
      aiReplies,
      manualOrSkipped,
      totalMessages,
      estimatedMinutesSaved,
      estimatedHoursSaved: Number((estimatedMinutesSaved / 60).toFixed(1)),
      conversionRatePct,
      leadFunnel: dash.leadFunnel,
      sourceBreakdown: Object.entries(sourceMap)
        .map(([source, count]) => ({ source, count }))
        .sort((a, b) => b.count - a.count),
      agentBreakdown: Object.entries(agentMap)
        .map(([agent, count]) => ({ agent, count }))
        .sort((a, b) => b.count - a.count),
    };
  }

  getChatHistory(tenantId, target) {
    const canonical = normalizeContactIdentifier(target);
    const { cleanTenantId, historyMap, pausedMap } = this.ensureTenantStorageLoaded(tenantId);
    const config = this.getConfig(cleanTenantId);
    const entry = historyMap.get(canonical);
    const pause = pausedMap.get(canonical);
    const { preference, isVip } = this.resolveContactTonePreference(config, canonical, null);

    return {
      jid: canonical,
      pushName: entry?.pushName || (pause?.label !== canonical ? pause?.label : null) || null,
      updatedAt: entry?.updatedAt || null,
      toneOverride: preference,
      isVip,
      paused: Boolean(pause && (!pause.resumeAt || Date.now() < pause.resumeAt)),
      pauseReason: pause?.reason || null,
      messages: Array.isArray(entry?.messages) ? entry.messages : [],
    };
  }

  clearHistory(tenantId, senderJid = null) {
    const { cleanTenantId, historyMap } = this.ensureTenantStorageLoaded(tenantId);
    if (senderJid) {
      const canonical = stripDeviceFromJid(senderJid);
      historyMap.delete(canonical);
      historyMap.delete(senderJid);
    } else {
      historyMap.clear();
    }
    this.persistTenantStorage(cleanTenantId);
  }

  buildSystemPrompt(config, tonePreference = 'default', options = {}) {
    const parts = [];
    if (config.personaName) {
      parts.push(`Your assistant persona name is "${config.personaName}".`);
    }
    parts.push(config.systemPrompt || DEFAULT_SYSTEM_PROMPT);
    if (tonePreference === 'polite') {
      parts.push(
        [
          'VIP / Client Polite Mode (Strict):',
          '- This contact is a VIP/Client. Always stay warm, respectful, polite, and professional.',
          '- NEVER use sarcasm, insults, or savage comebacks, even if the sender texts casually or expresses frustration.',
        ].join('\n')
      );
    } else if (config.adaptiveTone !== false) {
      parts.push(
        [
          'Adaptive Tone & Slang Rules:',
          '- Mirror the sender’s tone, energy, and language naturally (English, Hinglish, Hindi, casual chat).',
          '- If the sender is polite or asks a real question, reply clearly, helpfully, and briefly.',
          '- If the sender uses slang, cusses, insults, or trash-talks you, DO NOT sound robotic or overly apologetic—clap back with a witty, confident, savage comeback matching their energy in 1–2 punchy lines (no threats of violence, hate slurs, or leaking personal info).',
        ].join('\n')
      );
    }
    if (config.busyModeEnabled && !options.isSelfChat) {
      const reason =
        config.busyMessage ||
        BUSY_PRESETS[config.busyProfile]?.defaultNote ||
        BUSY_PRESETS.custom.defaultNote;
      parts.push(
        [
          `OWNER BUSY / AWAY MODE (${String(config.busyProfile || 'away').toUpperCase()}):`,
          `- Status note: "${reason}"`,
          '- Politely let the sender know the owner is currently away and when/why if noted above, ask if anything is urgent to flag in their Catch-Up Digest, and do not invent unavailable commitments.',
        ].join('\n')
      );
    }
    if (config.imageGenEnabled !== false) {
      parts.push(
        [
          'Gateway Image & Meme Tool (NVIDIA FLUX):',
          '- You CAN create and send real images and memes directly in WhatsApp!',
          '- NEVER say "I can\'t send images" or "I am a text-based AI".',
          '- When the user asks you to generate, draw, create, or send an AI image/photo/artwork/wallpaper with a clear visual subject, respond with ONLY: [[GENERATE_IMAGE: <detailed vivid English visual prompt>]]',
          '- When they ask to create/make/send a meme about a topic, respond with ONLY: [[GENERATE_MEME: <comedic meme visual scene>]]',
          '- Note: Do NOT trigger [[GENERATE_IMAGE]] when someone is asking for a real personal photo (like a receipt, screenshot, or homework). Only generate creative images/memes when asked to create/draw/generate one.',
        ].join('\n')
      );
    }
    if (config.knowledgeBase) {
      parts.push(`Reference Knowledge Base & Rules:\n${config.knowledgeBase}`);
    }
    return parts.join('\n\n');
  }

  async executeChatRequest(config, apiKey, messages, targetModel, timeoutMs) {
    const url = `${config.baseUrl.replace(/\/+$/, '')}/chat/completions`;
    const headers = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`,
    };

    if (config.baseUrl.includes('openrouter.ai')) {
      headers['HTTP-Referer'] = 'http://localhost:3001';
      headers['X-Title'] = 'WhatsApp Multi-Tenant Gateway';
    }

    const payloadBody = {
      model: targetModel,
      messages,
      temperature: config.temperature,
      max_tokens: config.maxTokens,
    };
    if (/nemotron/i.test(targetModel) && String(config?.baseUrl || '').includes('integrate.api.nvidia.com')) {
      payloadBody.chat_template_kwargs = { enable_thinking: false };
    }

    let response;
    try {
      response = await this.fetchFn(url, {
        method: 'POST',
        headers,
        signal: AbortSignal.timeout(timeoutMs),
        body: JSON.stringify(payloadBody),
      });
    } catch (err) {
      if (err?.name === 'TimeoutError' || err?.name === 'AbortError') {
        throw new ValidationError(`AI model (${targetModel}) timed out after ${Math.round(timeoutMs / 1000)}s.`, 504);
      }
      throw new ValidationError(`AI network error: ${err?.message || 'request failed'}`, 502);
    }

    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      const msg = data?.error?.message || data?.detail || data?.message || `HTTP ${response.status}`;
      throw new ValidationError(
        `Nemotron API error: ${msg}`,
        response.status >= 400 && response.status < 500 ? response.status : 502
      );
    }

    const rawContent = data?.choices?.[0]?.message?.content;
    const textContent = Array.isArray(rawContent)
      ? rawContent.map((part) => (typeof part === 'string' ? part : part?.text || '')).join('')
      : String(rawContent ?? '');

    const replyText = stripReasoningTags(textContent);
    if (!replyText) {
      throw new ValidationError('Nemotron returned an empty response', 502);
    }

    return {
      replyText,
      model: data?.model || targetModel,
      usage: data?.usage || null,
    };
  }

  getFallbackModels(config, primaryModel) {
    const isOpenRouter = String(config?.baseUrl || '').includes('openrouter.ai');
    const candidates = isOpenRouter
      ? [
          'nvidia/nemotron-3-nano-30b-a3b:free',
          'meta-llama/llama-3.3-70b-instruct:free',
          'openrouter/auto',
        ]
      : [
          'nvidia/nemotron-3-nano-30b-a3b',
          'nvidia/llama-3.3-nemotron-super-49b-v1.5',
          'meta/llama-3.3-70b-instruct',
          'qwen/qwen2.5-7b-instruct',
        ];
    return candidates.filter((m) => m !== primaryModel);
  }

  async discoverLiveFallbackModels(config, apiKey, primaryModel) {
    const base = String(config?.baseUrl || '').replace(/\/+$/, '');
    if (!base) return [];
    const cached = this.liveModelCache?.get(base);
    if (cached && Date.now() - cached.fetchedAt < 10 * 60 * 1000) {
      return cached.models.filter((m) => m !== primaryModel);
    }

    try {
      const res = await this.fetchFn(`${base}/models`, {
        method: 'GET',
        headers: { Authorization: `Bearer ${apiKey}` },
        signal: AbortSignal.timeout(5000),
      });
      if (!res?.ok) return [];
      const json = await res.json().catch(() => null);
      const list = Array.isArray(json?.data) ? json.data : [];
      const blocked = /(embed|rerank|guard|reward|safety|parse|ocr|flux|sdxl|whisper|tts|asr|bielik|nemoguard)/i;
      const preferred = list
        .map((item) => String(item?.id || '').trim())
        .filter((id) => id && !blocked.test(id) && !id.includes('550b'))
        .sort((a, b) => {
          const score = (id) =>
            (/nemotron|llama-3\.3|qwen|mistral|gemma/i.test(id) ? 0 : 1) +
            (/nano|8b|7b|small|mini|super-49b/i.test(id) ? 0 : 1);
          return score(a) - score(b);
        })
        .slice(0, 6);

      this.liveModelCache?.set(base, { models: preferred, fetchedAt: Date.now() });
      return preferred.filter((m) => m !== primaryModel);
    } catch {
      return [];
    }
  }

  async callChatCompletions(config, apiKey, messages, modelOverride = null) {
    const targetModel = modelOverride || config.model;
    const stickyKey = `${String(config?.baseUrl || '').replace(/\/+$/, '')}::${targetModel}`;
    const sticky = this.stickyFastFallback?.get(stickyKey);
    if (sticky && Date.now() < sticky.expiresAt) {
      try {
        return await this.executeChatRequest(config, apiKey, messages, sticky.model, Math.min(this.timeoutMs, 15000));
      } catch {
        this.stickyFastFallback.delete(stickyKey);
      }
    }

    try {
      return await this.executeChatRequest(config, apiKey, messages, targetModel, this.timeoutMs);
    } catch (err) {
      const status = err?.statusCode || 500;
      const isRetryable = status === 504 || status === 502 || status === 503 || status === 429 || status === 404 || status === 400;
      if (!isRetryable) throw err;

      const staticFallbacks = this.getFallbackModels(config, targetModel);
      const liveFallbacks = await this.discoverLiveFallbackModels(config, apiKey, targetModel);
      const fallbacks = [...new Set([...liveFallbacks, ...staticFallbacks])].slice(0, 5);
      const fallbackTimeout = Math.min(this.timeoutMs, 15000);
      let lastErr = err;
      for (const fallbackModel of fallbacks) {
        try {
          const res = await this.executeChatRequest(config, apiKey, messages, fallbackModel, fallbackTimeout);
          this.stickyFastFallback?.set(stickyKey, {
            model: fallbackModel,
            expiresAt: Date.now() + 10 * 60 * 1000,
          });
          return res;
        } catch (fbErr) {
          lastErr = fbErr;
        }
      }
      throw lastErr;
    }
  }

  /**
   * Generate an auto-reply for an incoming direct WhatsApp message (text, image, or voice note).
   */
  async generateReply(tenantId, senderJid, userText, meta = {}) {
    const { cleanTenantId, historyMap, statsObj } = this.ensureTenantStorageLoaded(tenantId);
    const config = this.getConfig(cleanTenantId);
    const { apiKey, suspended, allowSharedAiKey } = this.resolveTenantApiKey(cleanTenantId, config);

    if (suspended) {
      throw new ValidationError('Account is currently suspended by the administrator.', 403);
    }

    if (!apiKey) {
      throw new ValidationError(
        allowSharedAiKey
          ? 'Nemotron 3 Ultra API key is not configured for this tenant'
          : 'This account requires your own NVIDIA NIM / OpenRouter API key in AI Settings.',
        400
      );
    }

    const canonicalSender = stripDeviceFromJid(senderJid);
    const entry = historyMap.get(canonicalSender) ?? { messages: [], pushName: null, updatedAt: null };
    const senderPrefix = meta.pushName ? `[Sender: ${meta.pushName}] ` : '';
    const media =
      meta.media &&
      (Buffer.isBuffer(meta.media.buffer) ||
        typeof meta.media.extractedText === 'string' ||
        typeof meta.media.text === 'string')
        ? meta.media
        : null;
    const command = meta.command || null;
    const isSelfChat = Boolean(meta.isSelfChat);

    const { preference, isVip } = this.resolveContactTonePreference(config, canonicalSender, meta.altJid);
    let effectiveTone = 'normal';
    if (command?.name === 'roast' && (!isVip || isSelfChat)) {
      effectiveTone = 'savage';
    } else if (preference === 'polite' && !isSelfChat) {
      effectiveTone = 'polite';
    } else if (preference === 'savage') {
      effectiveTone = 'savage';
    } else if (!isSelfChat && config.adaptiveTone !== false) {
      effectiveTone = detectMessageVibe(userText);
    }

    // Strip custom metadata fields when passing history to OpenAI-compatible chat completions
    const cleanHistoryMessages = (entry.messages || []).map((m) => ({
      role: m.role,
      content: m.content,
    }));

    const messages = [
      { role: 'system', content: this.buildSystemPrompt(config, isSelfChat ? 'default' : preference, { isSelfChat }) },
      ...cleanHistoryMessages,
    ];

    if (isSelfChat && command?.name !== 'roast') {
      messages.push({
        role: 'system',
        content:
          '[SELF-CHAT AI COPILOT: This is the owner messaging their private WhatsApp self-chat. Be crisp, accurate, genuinely helpful, and skip small talk.]',
      });
    } else if (effectiveTone === 'polite') {
      messages.push({
        role: 'system',
        content: '[VIP / CLIENT MODE: Respond warmly, politely, and professionally.]',
      });
    } else if (effectiveTone === 'savage') {
      messages.push({
        role: 'system',
        content:
          '[TONE OVERRIDE: Use sharp, witty, savage comeback energy in 1–2 punchy WhatsApp lines (stay safe, no violence threats or hate slurs).]',
      });
    } else if (effectiveTone === 'casual') {
      messages.push({
        role: 'system',
        content:
          '[TONE HINT: The sender is texting casually. Match their relaxed, conversational WhatsApp vibe briefly.]',
      });
    }

    if (command?.name === 'tldr') {
      messages.push({
        role: 'system',
        content: '[COMMAND /tldr: Summarize the text or document cleanly into 3 concise bullet points focusing on key takeaways.]',
      });
    } else if (command?.name === 'translate') {
      messages.push({
        role: 'system',
        content: `[COMMAND /translate: Translate the user's text naturally into ${command.targetLang || 'English'}. Return only the clean translation unless clarification is critical.]`,
      });
    } else if (command?.name === 'roast') {
      messages.push({
        role: 'system',
        content: '[COMMAND /roast: Deliver a hilarious, razor-sharp 2-line playful roast (no threats or slurs).]',
      });
    }

    let modelOverride = null;
    let historyUserSummary = `${senderPrefix}${userText}`;
    const modality = media?.kind || 'text';

    if (media && media.kind === 'image') {
      modelOverride = config.visionModel || NEMOTRON_DEFAULT_VISION_MODEL;
      const dataUrl = `data:${media.mimetype || 'image/jpeg'};base64,${media.buffer.toString('base64')}`;
      const promptText = userText
        ? `${senderPrefix}The sender shared an image with caption: "${userText}". Respond directly to both the image and caption.`
        : `${senderPrefix}The sender shared an image on WhatsApp without text. Look at it carefully and reply naturally.`;

      messages.push({
        role: 'user',
        content: [
          { type: 'text', text: promptText },
          { type: 'image_url', image_url: { url: dataUrl } },
        ],
      });
      historyUserSummary = userText
        ? `${senderPrefix}[Sent an image] ${userText}`
        : `${senderPrefix}[Sent an image]`;
    } else if (media && media.kind === 'sticker') {
      modelOverride = config.visionModel || NEMOTRON_DEFAULT_VISION_MODEL;
      const dataUrl = `data:${media.mimetype || 'image/png'};base64,${media.buffer.toString('base64')}`;
      const stickerDetail = [
        media.isAnimated ? 'animated sticker (first frame shown)' : 'WhatsApp sticker',
        media.accessibilityLabel ? `label: "${media.accessibilityLabel}"` : null,
      ]
        .filter(Boolean)
        .join(', ');
      const promptText = userText
        ? `${senderPrefix}The sender sent a ${stickerDetail} along with: "${userText}". React playfully and accurately to the sticker expression/meme and text.`
        : `${senderPrefix}The sender sent a ${stickerDetail} on WhatsApp. Read the meme/expression/text on the sticker carefully and respond naturally in matching energy.`;

      messages.push({
        role: 'user',
        content: [
          { type: 'text', text: promptText },
          { type: 'image_url', image_url: { url: dataUrl } },
        ],
      });
      historyUserSummary = userText
        ? `${senderPrefix}[Sent a sticker] ${userText}`
        : `${senderPrefix}[Sent a sticker]`;
    } else if (media && media.kind === 'document') {
      const fileLabel = media.fileName || 'document.pdf';
      const pageLabel = media.totalPages > 1 ? `, ${media.totalPages} pages` : '';
      const extractedText = String(media.extractedText ?? media.text ?? '').trim();
      const docInstruction = userText
        ? `${senderPrefix}The sender shared "${fileLabel}" (${pageLabel || '1 page'}) with message: "${userText}". Answer based directly on the document contents below.`
        : `${senderPrefix}The sender shared "${fileLabel}" (${pageLabel || '1 page'}). Give a concise, helpful summary and mention key details from the document.`;

      const fullPrompt = extractedText
        ? `${docInstruction}\n\n--- Document Content ---\n${extractedText}`
        : `${senderPrefix}The sender shared "${fileLabel}", but no extractable text layer was found (it may be scanned or image-only). Let them know briefly and offer to inspect a screenshot/photo instead.`;

      messages.push({ role: 'user', content: fullPrompt });
      historyUserSummary = userText
        ? `${senderPrefix}[Sent file: ${fileLabel}] ${userText}`
        : `${senderPrefix}[Sent file: ${fileLabel}]`;
    } else if (media && media.kind === 'audio') {
      modelOverride = config.audioModel || NEMOTRON_DEFAULT_AUDIO_MODEL;
      const dataUrl = `data:${media.mimetype || 'audio/ogg'};base64,${media.buffer.toString('base64')}`;
      const durationLabel = media.seconds ? ` (${media.seconds}s)` : '';
      const audioPrompt =
        preference === 'polite' && !isSelfChat
          ? `${senderPrefix}Listen to this WhatsApp ${media.ptt ? 'voice note' : 'audio message'}${durationLabel} from a VIP/client and reply warmly, politely, and helpfully in their language.`
          : `${senderPrefix}Listen to this WhatsApp ${media.ptt ? 'voice note' : 'audio message'}${durationLabel} and reply directly to what they said in the same language and tone (if they used slang or insults, clap back savagely in 1–2 lines).`;

      messages.push({
        role: 'user',
        content: [
          { type: 'text', text: audioPrompt },
          { type: 'audio_url', audio_url: { url: dataUrl } },
        ],
      });
      historyUserSummary = `${senderPrefix}[Sent a voice note${durationLabel}]`;
    } else {
      const linkContextText = meta.linkContext?.enrichedContext
        ? `\n\n--- Referenced URL / YouTube Info ---\n${meta.linkContext.enrichedContext}`
        : '';
      messages.push({ role: 'user', content: `${senderPrefix}${userText}${linkContextText}` });
    }

    const result = await this.callChatCompletions(config, apiKey, messages, modelOverride);
    if (meta.dryRun) {
      return {
        ...result,
        toneMode: effectiveTone,
        modality,
        isVip,
        dryRun: true,
      };
    }

    const nowIso = new Date().toISOString();

    const updatedMessages = [
      ...entry.messages,
      {
        role: 'user',
        content: historyUserSummary,
        timestamp: nowIso,
        modality,
      },
      {
        role: 'assistant',
        content: result.replyText,
        timestamp: nowIso,
        model: result.model,
        toneMode: effectiveTone,
      },
    ].slice(-this.maxHistoryMessages);

    historyMap.set(canonicalSender, {
      messages: updatedMessages,
      pushName: meta.pushName || entry.pushName || null,
      updatedAt: nowIso,
    });

    const linkCount = Array.isArray(meta.linkContext?.summaries) ? meta.linkContext.summaries.length : 0;
    statsObj.totalReplies = (statsObj.totalReplies || 0) + 1;
    if (linkCount > 0) {
      statsObj.linkReplies = (statsObj.linkReplies || 0) + 1;
      statsObj.linksRead = (statsObj.linksRead || 0) + linkCount;
    }
    if (modality === 'image') statsObj.imageReplies = (statsObj.imageReplies || 0) + 1;
    else if (modality === 'audio') statsObj.audioReplies = (statsObj.audioReplies || 0) + 1;
    else if (modality === 'document') statsObj.documentReplies = (statsObj.documentReplies || 0) + 1;
    else if (modality === 'sticker') statsObj.stickerReplies = (statsObj.stickerReplies || 0) + 1;
    else statsObj.textReplies = (statsObj.textReplies || 0) + 1;

    if (effectiveTone === 'savage') statsObj.savageReplies = (statsObj.savageReplies || 0) + 1;
    if (effectiveTone === 'polite') statsObj.politeReplies = (statsObj.politeReplies || 0) + 1;

    this.persistTenantStorage(cleanTenantId);

    return {
      ...result,
      toneMode: effectiveTone,
      modality,
      isVip,
    };
  }

  /**
   * Update persisted delivery metadata (voice-note reply count / reaction emoji) once WhatsApp send succeeds.
   */
  recordReplyDelivery(
    tenantId,
    senderJid,
    { voiceOut = false, reactionEmoji = null, imageGenerated = false, replacementContent = null, generatedModel = null } = {}
  ) {
    if (!voiceOut && !reactionEmoji && !imageGenerated && !replacementContent) return;
    const { cleanTenantId, historyMap, statsObj } = this.ensureTenantStorageLoaded(tenantId);
    const canonicalSender = stripDeviceFromJid(senderJid);
    const entry = historyMap.get(canonicalSender);

    if (voiceOut) {
      statsObj.voiceOutReplies = (statsObj.voiceOutReplies || 0) + 1;
    }
    if (imageGenerated) {
      statsObj.imagesGenerated = (statsObj.imagesGenerated || 0) + 1;
    }

    if (entry && Array.isArray(entry.messages) && entry.messages.length > 0) {
      const lastMsg = entry.messages[entry.messages.length - 1];
      if (lastMsg.role === 'assistant') {
        if (voiceOut) lastMsg.replyFormat = 'voice_note';
        if (imageGenerated) lastMsg.replyFormat = 'image';
        if (replacementContent) lastMsg.content = replacementContent;
        if (generatedModel) lastMsg.model = generatedModel;
        if (reactionEmoji) lastMsg.reactionEmoji = reactionEmoji;
      }
    }

    this.persistTenantStorage(cleanTenantId);
  }

  /**
   * Persist generated image reply stats and readable conversation trace inside chat history.
   */
  recordGeneratedImageReply(tenantId, senderJid, { prompt, model, mode = 'imagine', pushName = null, rawText = '' } = {}) {
    const { cleanTenantId, historyMap, statsObj } = this.ensureTenantStorageLoaded(tenantId);
    const canonicalSender = stripDeviceFromJid(senderJid);
    const entry = historyMap.get(canonicalSender) ?? { messages: [], pushName: null, updatedAt: null };
    const nowIso = new Date().toISOString();
    const label = mode === 'meme' ? 'Meme' : 'Image';

    const updatedMessages = [
      ...entry.messages,
      {
        role: 'user',
        content: rawText || `/${mode} ${prompt}`,
        timestamp: nowIso,
        modality: `command_${mode}`,
      },
      {
        role: 'assistant',
        content: `[Generated ${label}: "${prompt}"]`,
        timestamp: nowIso,
        model,
        toneMode: 'normal',
        replyFormat: 'image',
      },
    ].slice(-this.maxHistoryMessages);

    historyMap.set(canonicalSender, {
      messages: updatedMessages,
      pushName: pushName || entry.pushName || null,
      updatedAt: nowIso,
    });

    statsObj.totalReplies = (statsObj.totalReplies || 0) + 1;
    statsObj.imagesGenerated = (statsObj.imagesGenerated || 0) + 1;
    this.persistTenantStorage(cleanTenantId);
  }

  /**
   * Run a live test prompt against Nemotron 3 Ultra without touching chat history.
   */
  async testConnection(tenantId, prompt = 'Reply in one short sentence: Nemotron 3 Ultra is connected.') {
    const cleanTenantId = sanitizeTenantId(tenantId);
    const config = this.getConfig(cleanTenantId);
    const { apiKey, allowSharedAiKey } = this.resolveTenantApiKey(cleanTenantId, config);

    if (!apiKey) {
      throw new ValidationError(
        allowSharedAiKey
          ? 'Please save or enter an NVIDIA NIM / OpenRouter API key first.'
          : 'Shared host key is disabled for your account — please enter your own API key first.',
        400
      );
    }

    const started = Date.now();
    const result = await this.callChatCompletions(config, apiKey, [
      { role: 'system', content: this.buildSystemPrompt(config) },
      { role: 'user', content: String(prompt).trim() },
    ]);

    return {
      ...result,
      latencyMs: Date.now() - started,
    };
  }
}

export const nemotronService = new NemotronService();
