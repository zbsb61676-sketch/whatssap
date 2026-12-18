import fs from 'node:fs';
import path from 'node:path';

export class ValidationError extends Error {
  constructor(message, statusCode = 400) {
    super(message);
    this.name = 'ValidationError';
    this.statusCode = statusCode;
  }
}

/**
 * Strip every character except letters, numbers, `_`, and `-`
 * to prevent path traversal attacks in session folder names.
 */
export const sanitizeTenantId = (tenantId) => {
  const cleanTenantId = String(tenantId ?? '').replace(/[^a-zA-Z0-9_-]/g, '');
  if (!cleanTenantId) {
    throw new ValidationError('Invalid tenantId: must contain alphanumeric, underscore, or hyphen characters');
  }
  return cleanTenantId;
};

/**
 * Resolve the root folder where `.wa_sessions` lives.
 */
export const getSessionsRoot = (baseDir = process.cwd(), sessionsDirName = process.env.WA_SESSIONS_DIR || '.wa_sessions') => {
  return path.resolve(baseDir, sessionsDirName);
};

/**
 * Compute a safe, per-tenant session directory inside `.wa_sessions/`.
 */
export const getSessionPath = (tenantId, baseDir = process.cwd(), sessionsDirName = process.env.WA_SESSIONS_DIR || '.wa_sessions') => {
  const cleanTenantId = sanitizeTenantId(tenantId);
  const sessionsRoot = getSessionsRoot(baseDir, sessionsDirName);
  const sessionPath = path.resolve(sessionsRoot, `session_${cleanTenantId}`);

  if (!sessionPath.startsWith(sessionsRoot + path.sep)) {
    throw new ValidationError('Unsafe session path detected');
  }

  return sessionPath;
};

/**
 * Check whether a raw phone/JID string explicitly targets a WhatsApp group, broadcast, or newsletter.
 */
export const isBlockedGroupOrBroadcastJid = (rawTarget) => {
  const value = String(rawTarget ?? '').trim().toLowerCase();
  if (!value) return false;
  return (
    value.endsWith('@g.us') ||
    value.includes('@g.us') ||
    value === 'status@broadcast' ||
    value.endsWith('@broadcast') ||
    value.includes('@broadcast') ||
    value.endsWith('@newsletter') ||
    value.includes('@newsletter') ||
    value.endsWith('@bot')
  );
};

/**
 * Return true only for direct 1-on-1 WhatsApp user JIDs (PN or LID), never groups or broadcasts.
 */
export const isDirectChatJid = (jid) => {
  const value = String(jid ?? '').trim().toLowerCase();
  if (!value || isBlockedGroupOrBroadcastJid(value)) return false;
  return (
    value.endsWith('@s.whatsapp.net') ||
    value.endsWith('@lid') ||
    value.endsWith('@hosted') ||
    value.endsWith('@hosted.lid')
  );
};

/**
 * Reject any attempt to send to a WhatsApp group, broadcast list, status, or channel.
 */
export const assertDirectChatJid = (jid) => {
  if (!isDirectChatJid(jid)) {
    throw new ValidationError(
      'Sending messages to WhatsApp groups, broadcasts, or channels is blocked.',
      403
    );
  }
  return String(jid).trim();
};

/**
 * Unwrap ephemeral, view-once, caption-document, and edited message envelopes from Baileys.
 */
export const unwrapMessageContent = (rawMessage) => {
  let msg = rawMessage;
  for (let depth = 0; depth < 5 && msg && typeof msg === 'object'; depth += 1) {
    if (msg.ephemeralMessage?.message) {
      msg = msg.ephemeralMessage.message;
      continue;
    }
    if (msg.viewOnceMessage?.message) {
      msg = msg.viewOnceMessage.message;
      continue;
    }
    if (msg.viewOnceMessageV2?.message) {
      msg = msg.viewOnceMessageV2.message;
      continue;
    }
    if (msg.viewOnceMessageV2Extension?.message) {
      msg = msg.viewOnceMessageV2Extension.message;
      continue;
    }
    if (msg.documentWithCaptionMessage?.message) {
      msg = msg.documentWithCaptionMessage.message;
      continue;
    }
    if (msg.editedMessage?.message) {
      msg = msg.editedMessage.message;
      continue;
    }
    break;
  }
  return msg && typeof msg === 'object' ? msg : null;
};

function normalizeMediaMime(mimetype, fallback) {
  const base = String(mimetype ?? '').split(';')[0].trim().toLowerCase();
  return base || fallback;
}

function toSafeByteLength(rawLen) {
  if (rawLen === null || rawLen === undefined) return 0;
  if (typeof rawLen === 'object' && typeof rawLen.toNumber === 'function') {
    return rawLen.toNumber();
  }
  const n = Number(rawLen);
  return Number.isFinite(n) && n >= 0 ? n : 0;
}

/**
 * Inspect an incoming Baileys message and return metadata if it contains an image, voice note, sticker, or document.
 */
export const extractIncomingMediaInfo = (rawMessage) => {
  const msg = unwrapMessageContent(rawMessage);
  if (!msg) return null;

  if (msg.imageMessage) {
    return {
      kind: 'image',
      mimetype: normalizeMediaMime(msg.imageMessage.mimetype, 'image/jpeg'),
      caption: String(msg.imageMessage.caption ?? '').trim(),
      fileLength: toSafeByteLength(msg.imageMessage.fileLength),
    };
  }

  if (msg.audioMessage) {
    return {
      kind: 'audio',
      mimetype: normalizeMediaMime(msg.audioMessage.mimetype, 'audio/ogg'),
      ptt: Boolean(msg.audioMessage.ptt),
      seconds: Number(msg.audioMessage.seconds || 0),
      fileLength: toSafeByteLength(msg.audioMessage.fileLength),
    };
  }

  if (msg.stickerMessage) {
    return {
      kind: 'sticker',
      mimetype: normalizeMediaMime(msg.stickerMessage.mimetype, 'image/webp'),
      isAnimated: Boolean(msg.stickerMessage.isAnimated),
      accessibilityLabel: String(msg.stickerMessage.accessibilityLabel ?? '').trim(),
      fileLength: toSafeByteLength(msg.stickerMessage.fileLength),
    };
  }

  if (msg.documentMessage) {
    const fileName = String(
      msg.documentMessage.fileName || msg.documentMessage.title || 'document'
    ).trim();
    const mimetype = normalizeMediaMime(
      msg.documentMessage.mimetype,
      'application/octet-stream'
    );
    const isPdf = mimetype === 'application/pdf' || fileName.toLowerCase().endsWith('.pdf');
    const isTextDoc =
      mimetype.startsWith('text/') ||
      mimetype === 'application/json' ||
      /\.(txt|csv|md|markdown|json|log|xml|yaml|yml)$/i.test(fileName);

    if (isPdf || isTextDoc) {
      return {
        kind: 'document',
        docType: isPdf ? 'pdf' : 'text',
        mimetype: isPdf ? 'application/pdf' : mimetype,
        fileName,
        caption: String(msg.documentMessage.caption ?? '').trim(),
        fileLength: toSafeByteLength(msg.documentMessage.fileLength),
      };
    }
  }

  return null;
};

/**
 * Extract readable text from a Baileys incoming message object, unwrapping ephemeral/viewOnce wrappers.
 */
export const extractIncomingMessageText = (rawMessage) => {
  const msg = unwrapMessageContent(rawMessage);
  if (!msg) return '';

  let interactiveText = '';
  if (msg.interactiveResponseMessage?.nativeFlowResponseMessage?.paramsJson) {
    try {
      const parsed = JSON.parse(msg.interactiveResponseMessage.nativeFlowResponseMessage.paramsJson);
      interactiveText = parsed?.id || parsed?.title || '';
    } catch {
      interactiveText = '';
    }
  }

  const candidate =
    msg.conversation ??
    msg.extendedTextMessage?.text ??
    msg.buttonsResponseMessage?.selectedDisplayText ??
    msg.listResponseMessage?.title ??
    msg.templateButtonReplyMessage?.selectedDisplayText ??
    (interactiveText || null) ??
    msg.imageMessage?.caption ??
    msg.videoMessage?.caption ??
    msg.documentMessage?.caption ??
    '';

  return String(candidate).trim();
};

/**
 * Extract text from a message quoted/replied to via WhatsApp swipe-reply.
 */
export const extractQuotedMessageText = (rawMessage) => {
  const msg = unwrapMessageContent(rawMessage);
  if (!msg) return '';

  const quoted =
    msg.extendedTextMessage?.contextInfo?.quotedMessage ??
    msg.imageMessage?.contextInfo?.quotedMessage ??
    msg.videoMessage?.contextInfo?.quotedMessage ??
    msg.documentMessage?.contextInfo?.quotedMessage ??
    null;

  return quoted ? extractIncomingMessageText(quoted) : '';
};

/**
 * Normalize a phone number to digits only with country code and no `+`.
 * - Rejects group/broadcast/channel JIDs before stripping characters
 * - Strips non-digits
 * - Strips leading `00`
 * - Validates 10 to 15 digits
 * - Adds default country code `91` (India) to 10-digit numbers
 */
export const cleanPhoneNumber = (rawPhone) => {
  if (isBlockedGroupOrBroadcastJid(rawPhone)) {
    throw new ValidationError(
      'Sending messages to WhatsApp groups, broadcasts, or channels is blocked.',
      403
    );
  }

  let digits = String(rawPhone ?? '').replace(/\D/g, '');
  if (digits.startsWith('00')) {
    digits = digits.substring(2);
  }

  if (digits.length < 10 || digits.length > 15) {
    throw new ValidationError('Invalid phone number: must contain 10 to 15 digits');
  }

  if (digits.length === 10) {
    digits = `91${digits}`;
  }

  return digits;
};

/**
 * Convert a raw phone number into WhatsApp's expected JID format (`<digits>@s.whatsapp.net`).
 */
export const toWhatsAppChatId = (rawPhone) => {
  const digits = cleanPhoneNumber(rawPhone);
  return `${digits}@s.whatsapp.net`;
};

/**
 * Format an 8-character pairing code as `ABCD-1234`.
 */
export const formatPairingCode = (code) => {
  const cleaned = String(code ?? '').replace(/[^a-zA-Z0-9]/g, '').toUpperCase();
  if (!cleaned) return '';
  return cleaned.match(/.{1,4}/g)?.join('-') ?? cleaned;
};

/**
 * Extract the plain phone digits from a WhatsApp JID (e.g. `919876543210:12@s.whatsapp.net` -> `919876543210`).
 */
export const extractPhoneFromJid = (jid) => {
  if (!jid) return null;
  const userPart = String(jid).split('@')[0];
  return userPart.split(':')[0] || null;
};

/**
 * Strip device suffix from a direct WhatsApp JID (`919876543210:59@s.whatsapp.net` -> `919876543210@s.whatsapp.net`).
 */
export const stripDeviceFromJid = (jid) => {
  const value = String(jid ?? '').trim().toLowerCase();
  if (!value || !value.includes('@')) return value;
  const [userCombined, server] = value.split('@');
  const user = userCombined.split(':')[0];
  return `${user}@${server}`;
};

/**
 * Normalize a contact phone number or direct JID (`@s.whatsapp.net` or `@lid`) into canonical JID form.
 */
export const normalizeContactIdentifier = (rawTarget) => {
  const value = String(rawTarget ?? '').trim();
  if (!value) {
    throw new ValidationError('Contact identifier cannot be empty');
  }
  if (isBlockedGroupOrBroadcastJid(value)) {
    throw new ValidationError(
      'Groups, broadcasts, and channels are strictly blocked and cannot be added.',
      403
    );
  }
  if (value.includes('@')) {
    const normalized = stripDeviceFromJid(value);
    assertDirectChatJid(normalized);
    return normalized;
  }
  return toWhatsAppChatId(value);
};

/**
 * Normalize a comma/newline-separated string or array into unique canonical contact JIDs.
 */
export const normalizeContactList = (input) => {
  const rawItems = Array.isArray(input)
    ? input
    : String(input ?? '')
        .split(/[\n,]+/)
        .map((s) => s.trim())
        .filter(Boolean);

  const seen = new Set();
  const result = [];
  for (const item of rawItems) {
    const normalized = normalizeContactIdentifier(item);
    if (!seen.has(normalized)) {
      seen.add(normalized);
      result.push(normalized);
    }
  }
  return result;
};

/**
 * Return true if `jid` or `altJid` matches any entry in a normalized contact list.
 */
export const contactMatchesList = (jid, altJid, list = []) => {
  if (!Array.isArray(list) || list.length === 0) return false;
  const candidates = [jid, altJid]
    .filter(Boolean)
    .map((item) => stripDeviceFromJid(item));

  const candidateUsers = new Set(candidates.map((c) => extractPhoneFromJid(c)).filter(Boolean));

  return list.some((entry) => {
    const normalizedEntry = stripDeviceFromJid(entry);
    if (candidates.includes(normalizedEntry)) return true;
    const entryUser = extractPhoneFromJid(normalizedEntry);
    if (!entryUser) return false;
    // Match bare phone user across @s.whatsapp.net entries
    if (normalizedEntry.endsWith('@s.whatsapp.net')) {
      return candidates.some((c) => c.endsWith('@s.whatsapp.net') && extractPhoneFromJid(c) === entryUser);
    }
    return candidateUsers.has(entryUser);
  });
};

const IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.webp']);

/**
 * Determine whether an attachment should be sent as an image vs. a document.
 * Images (png, jpg, webp) go as pictures; everything else goes as a PDF document.
 */
export const isImageAttachment = (attachment = {}) => {
  const mimetype = String(attachment.mimetype || attachment.mimeType || '').toLowerCase();
  if (mimetype.startsWith('image/')) {
    const subtype = mimetype.split('/')[1]?.split(';')[0];
    if (subtype === 'png' || subtype === 'jpeg' || subtype === 'jpg' || subtype === 'webp') {
      return true;
    }
  }

  const candidate = String(attachment.name || attachment.fileName || attachment.url || '').split('?')[0].toLowerCase();
  const ext = path.extname(candidate);
  return IMAGE_EXTENSIONS.has(ext);
};

/**
 * Atomically write JSON to disk using a temporary file + rename so crashes never corrupt state.
 */
export const writeJsonAtomicSync = (filePath, data) => {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), 'utf8');
  fs.renameSync(tmpPath, filePath);
};
