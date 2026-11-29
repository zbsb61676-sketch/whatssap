import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { extractText } from 'unpdf';

const MAX_DOCUMENT_CHARS = 12000;

/**
 * Convert a WhatsApp WebP sticker buffer into a single PNG frame using `ffmpeg`
 * so NVIDIA NIM Vision endpoints can inspect it reliably. Returns null if ffmpeg is unavailable.
 */
export const convertWebpToPng = async (webpBuffer, options = {}) => {
  if (!Buffer.isBuffer(webpBuffer) || webpBuffer.length === 0) return null;

  const ffmpegBin = options.ffmpegBin || process.env.FFMPEG_PATH || 'ffmpeg';
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-sticker-'));
  const inputPath = path.join(tempDir, 'sticker.webp');
  const outputPath = path.join(tempDir, 'sticker.png');

  try {
    fs.writeFileSync(inputPath, webpBuffer);

    await new Promise((resolve, reject) => {
      const proc = spawn(
        ffmpegBin,
        ['-y', '-i', inputPath, '-vframes', '1', '-f', 'image2', outputPath],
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
    const pngBuffer = fs.readFileSync(outputPath);
    return pngBuffer.length > 0 ? pngBuffer : null;
  } catch {
    return null;
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
};

export class DocumentService {
  constructor(options = {}) {
    this.extractPdfFn = options.extractPdfFn ?? null;
    this.convertStickerFn = options.convertStickerFn ?? convertWebpToPng;
    this.maxChars = options.maxChars ?? MAX_DOCUMENT_CHARS;
  }

  /**
   * Extract clean readable text from a PDF or UTF-8 text document buffer.
   */
  async extractDocumentText(buffer, info = {}) {
    if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
      return { text: '', totalPages: 0, truncated: false };
    }

    const docType = info.docType === 'pdf' || String(info.fileName || '').toLowerCase().endsWith('.pdf')
      ? 'pdf'
      : 'text';

    let rawText = '';
    let totalPages = 1;

    if (docType === 'pdf') {
      if (this.extractPdfFn) {
        const res = await this.extractPdfFn(buffer, info);
        rawText = String(res?.text ?? res ?? '');
        totalPages = Number(res?.totalPages || 1);
      } else {
        const res = await extractText(new Uint8Array(buffer), { mergePages: true });
        rawText = Array.isArray(res?.text) ? res.text.join('\n') : String(res?.text ?? '');
        totalPages = Number(res?.totalPages || 1);
      }
    } else {
      rawText = buffer.toString('utf8');
    }

    const normalized = rawText
      .replace(/\r\n/g, '\n')
      .replace(/[ \t]+/g, ' ')
      .replace(/\n{3,}/g, '\n\n')
      .trim();

    if (normalized.length > this.maxChars) {
      return {
        text: `${normalized.slice(0, this.maxChars)}\n\n[Truncated after ${this.maxChars} characters]`,
        totalPages,
        truncated: true,
      };
    }

    return {
      text: normalized,
      totalPages,
      truncated: false,
    };
  }

  async normalizeStickerForVision(webpBuffer) {
    if (!Buffer.isBuffer(webpBuffer) || webpBuffer.length === 0) return null;
    const png = await this.convertStickerFn(webpBuffer);
    if (Buffer.isBuffer(png) && png.length > 0) {
      return { buffer: png, mimetype: 'image/png' };
    }
    return { buffer: webpBuffer, mimetype: 'image/webp' };
  }
}

export const documentService = new DocumentService();
