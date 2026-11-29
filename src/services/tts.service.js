import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Constants, EdgeTTS } from '@andresaya/edge-tts';

export const DEFAULT_TTS_VOICE = 'en-IN-PrabhatNeural';
const MAX_TTS_CHARACTERS = 650;

export const VOICE_PRESETS = Object.freeze([
  { id: 'en-IN-PrabhatNeural', label: 'India Male (Prabhat)' },
  { id: 'en-IN-NeerjaNeural', label: 'India Female (Neerja)' },
  { id: 'hi-IN-MadhurNeural', label: 'Hindi / Hinglish Male (Madhur)' },
  { id: 'hi-IN-SwaraNeural', label: 'Hindi / Hinglish Female (Swara)' },
  { id: 'en-US-AndrewNeural', label: 'US Male (Andrew)' },
  { id: 'en-US-AvaNeural', label: 'US Female (Ava)' },
  { id: 'en-GB-RyanNeural', label: 'UK Male (Ryan)' },
]);

const VALID_VOICE_IDS = new Set(VOICE_PRESETS.map((v) => v.id));

/**
 * Resolve a requested Edge Neural voice ID to a safe preset or fall back to the default.
 */
export const resolveVoiceName = (voice) => {
  const trimmed = String(voice ?? '').trim();
  if (!trimmed) return DEFAULT_TTS_VOICE;
  if (VALID_VOICE_IDS.has(trimmed) || /^[a-z]{2,3}-[A-Z]{2}-[A-Za-z0-9]+Neural$/.test(trimmed)) {
    return trimmed;
  }
  return DEFAULT_TTS_VOICE;
};

const DEVANAGARI_PATTERN = /[\u0900-\u097F]/;
const ROMAN_HINDI_WORDS =
  /\b(kya|hai|hain|nahi|haan|hoon|aaj|kal|kaise|bahut|theek|acha|achha|chalo|abhi|bhai|yaar|matlab|paisa|karo|karna|hogaya|samjha|batao|sunao|mera|meri|tera|tere|tum|aap|kaha|kyu|kyun)\b/gi;
const FEMALE_VOICE_HINT = /(neerja|swara|ava|aria|jenny|sonia|natasha|libby)/i;

/**
 * Detect whether spoken text is Hindi/Hinglish vs English for neural voice auto-switching.
 */
export const detectSpeechLanguage = (text) => {
  const value = String(text ?? '');
  if (!value.trim()) return 'en';
  if (DEVANAGARI_PATTERN.test(value)) return 'hi';
  const matches = value.match(ROMAN_HINDI_WORDS) || [];
  return matches.length >= 2 ? 'hi' : 'en';
};

/**
 * Choose the optimal Edge Neural voice matching friend/VIP profile and reply language.
 */
export const autoSelectVoice = ({
  text = '',
  preferredVoice = DEFAULT_TTS_VOICE,
  isVip = false,
  vipVoiceName = '',
  autoLanguageVoice = true,
} = {}) => {
  const baseVoice =
    isVip && String(vipVoiceName || '').trim()
      ? resolveVoiceName(vipVoiceName)
      : resolveVoiceName(preferredVoice);

  if (!autoLanguageVoice) {
    return baseVoice;
  }

  const isFemale = FEMALE_VOICE_HINT.test(baseVoice);
  const lang = detectSpeechLanguage(text);

  if (lang === 'hi') {
    return isFemale ? 'hi-IN-SwaraNeural' : 'hi-IN-MadhurNeural';
  }
  if (baseVoice.startsWith('hi-IN-')) {
    return isFemale ? 'en-IN-NeerjaNeural' : 'en-IN-PrabhatNeural';
  }
  return baseVoice;
};

/**
 * Strip markdown/URLs/excess symbols so spoken voice notes sound natural instead of reading punctuation.
 */
export const cleanTextForSpeech = (rawText) => {
  let cleaned = String(rawText ?? '')
    .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '$1')
    .replace(/https?:\/\/\S+/gi, 'link')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/[*_~>#]+/g, ' ')
    .replace(/\p{Extended_Pictographic}/gu, '')
    .replace(/\s+/g, ' ')
    .trim();

  if (cleaned.length > MAX_TTS_CHARACTERS) {
    const sliced = cleaned.slice(0, MAX_TTS_CHARACTERS);
    const lastStop = Math.max(sliced.lastIndexOf('.'), sliced.lastIndexOf('!'), sliced.lastIndexOf('?'));
    cleaned = lastStop > 180 ? sliced.slice(0, lastStop + 1) : `${sliced.trim()}...`;
  }

  return cleaned;
};

/**
 * Transcode an MP3 audio buffer to WhatsApp-native mono OGG/Opus (`ptt: true` compatible) via ffmpeg.
 * Returns null cleanly if `ffmpeg` is not installed on the current host.
 */
export const transcodeMp3ToOggOpus = async (mp3Buffer, options = {}) => {
  if (!Buffer.isBuffer(mp3Buffer) || mp3Buffer.length === 0) return null;

  const ffmpegBin = options.ffmpegBin || process.env.FFMPEG_PATH || 'ffmpeg';
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-tts-'));
  const inputPath = path.join(tempDir, 'input.mp3');
  const outputPath = path.join(tempDir, 'output.ogg');

  try {
    fs.writeFileSync(inputPath, mp3Buffer);

    await new Promise((resolve, reject) => {
      const proc = spawn(
        ffmpegBin,
        [
          '-y',
          '-i',
          inputPath,
          '-c:a',
          'libopus',
          '-b:a',
          '48k',
          '-vbr',
          'on',
          '-ac',
          '1',
          '-avoid_negative_ts',
          'make_zero',
          outputPath,
        ],
        { stdio: ['ignore', 'ignore', 'pipe'] }
      );

      let stderr = '';
      proc.stderr?.on('data', (chunk) => {
        if (stderr.length < 1000) stderr += chunk.toString();
      });
      proc.on('error', reject);
      proc.on('close', (code) => {
        if (code === 0) resolve();
        else reject(new Error(`ffmpeg exited ${code}: ${stderr.trim()}`));
      });
    });

    if (!fs.existsSync(outputPath)) return null;
    const oggBuffer = fs.readFileSync(outputPath);
    return oggBuffer.length > 0 ? oggBuffer : null;
  } catch {
    return null;
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
};

export class TtsService {
  constructor(options = {}) {
    this.synthesizeMp3Fn = options.synthesizeMp3Fn ?? null;
    this.transcodeFn = options.transcodeFn ?? transcodeMp3ToOggOpus;
    this.timeoutMs = options.timeoutMs ?? Number(process.env.TTS_TIMEOUT_MS ?? 20000);
  }

  async fetchEdgeMp3(spokenText, voiceName) {
    if (this.synthesizeMp3Fn) {
      return this.synthesizeMp3Fn(spokenText, voiceName);
    }

    const tts = new EdgeTTS();
    let timer;
    try {
      await Promise.race([
        tts.synthesize(spokenText, voiceName, {
          outputFormat: Constants.OUTPUT_FORMAT.AUDIO_24KHZ_48KBITRATE_MONO_MP3,
        }),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error('TTS synthesis timed out')), this.timeoutMs);
        }),
      ]);
      const buf = tts.toBuffer();
      if (!Buffer.isBuffer(buf) || buf.length === 0) {
        throw new Error('TTS returned empty audio buffer');
      }
      return buf;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /**
   * Convert a reply string into a WhatsApp-ready voice note payload (`ptt: true` OGG/Opus when ffmpeg is present,
   * or MP3 audio fallback otherwise).
   */
  async synthesizeVoiceNote(text, options = {}) {
    const spokenText = cleanTextForSpeech(text);
    if (!spokenText) {
      return null;
    }

    const voice = autoSelectVoice({
      text: spokenText,
      preferredVoice: options.voice,
      isVip: options.isVip,
      vipVoiceName: options.vipVoiceName,
      autoLanguageVoice: options.autoLanguageVoice !== false,
    });
    const mp3Buffer = await this.fetchEdgeMp3(spokenText, voice);
    const oggBuffer = await this.transcodeFn(mp3Buffer);

    if (Buffer.isBuffer(oggBuffer) && oggBuffer.length > 0) {
      return {
        buffer: oggBuffer,
        mimetype: 'audio/ogg; codecs=opus',
        ptt: true,
        format: 'ogg',
        voice,
      };
    }

    return {
      buffer: mp3Buffer,
      mimetype: 'audio/mpeg',
      ptt: false,
      format: 'mp3',
      voice,
    };
  }
}

export const ttsService = new TtsService();
