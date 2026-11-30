import { ValidationError } from './whatsapp.helpers.js';

export const NEMOTRON_DEFAULT_IMAGE_MODEL = 'black-forest-labs/flux.1-schnell';
export const NVIDIA_GENAI_BASE_URL = 'https://ai.api.nvidia.com/v1/genai';
const DEFAULT_IMAGE_TIMEOUT_MS = Number(process.env.IMAGE_GEN_TIMEOUT_MS ?? 60000);

/**
 * Inspect image buffer magic bytes to accurately report MIME type (JPEG, PNG, or WebP).
 */
export const detectImageMime = (buffer) => {
  if (!Buffer.isBuffer(buffer) || buffer.length < 4) return 'image/jpeg';
  if (buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47) {
    return 'image/png';
  }
  if (buffer[0] === 0x52 && buffer[1] === 0x49 && buffer[2] === 0x46 && buffer[3] === 0x46) {
    return 'image/webp';
  }
  return 'image/jpeg';
};

/**
 * Format a raw user prompt into either a vivid illustration prompt or a comedic WhatsApp meme prompt.
 */
export const buildImagePrompt = (rawPrompt, mode = 'imagine') => {
  const cleaned = String(rawPrompt ?? '').trim();
  if (!cleaned) return '';
  if (mode !== 'meme') return cleaned;

  const pipeParts = cleaned.split('|').map((p) => p.trim()).filter(Boolean);
  if (pipeParts.length >= 2) {
    return `Hilarious internet meme illustration with dramatic comedic expressions. Top meme caption concept: "${pipeParts[0]}". Bottom reaction punchline: "${pipeParts.slice(1).join(' ')}". Crisp viral meme style, vibrant colors.`;
  }

  return `Hilarious expressive internet meme artwork about: ${cleaned}. Bold comedic reaction faces, vibrant viral meme aesthetic, sharp digital illustration.`;
};

/**
 * Resolve the target HTTP URL and request shape for NVIDIA NIM GenAI (`/v1/genai/...`) vs OpenAI-compatible endpoints.
 */
export const resolveImageEndpoint = ({ endpoint = '', provider = 'nvidia', baseUrl = '', model = NEMOTRON_DEFAULT_IMAGE_MODEL } = {}) => {
  const cleanModel = String(model || NEMOTRON_DEFAULT_IMAGE_MODEL).trim();
  const explicit = String(endpoint ?? '').trim();
  if (explicit) {
    return {
      url: explicit.replace(/\/+$/, ''),
      style: explicit.includes('/v1/genai/') ? 'nvidia-genai' : 'openai-images',
      model: cleanModel,
    };
  }

  if (provider === 'nvidia' || String(baseUrl).includes('nvidia.com')) {
    return {
      url: `${NVIDIA_GENAI_BASE_URL}/${cleanModel.replace(/^\/+/, '')}`,
      style: 'nvidia-genai',
      model: cleanModel,
    };
  }

  const trimmedBase = String(baseUrl || '').replace(/\/+$/, '');
  return {
    url: `${trimmedBase}/images/generations`,
    style: 'openai-images',
    model: cleanModel,
  };
};

export class ImageGenerationService {
  constructor(options = {}) {
    this.fetchFn = options.fetchFn ?? fetch;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_IMAGE_TIMEOUT_MS;
  }

  async generateImage(rawPrompt, options = {}) {
    const mode = options.mode === 'meme' ? 'meme' : 'imagine';
    const prompt = buildImagePrompt(rawPrompt, mode);
    if (!prompt) {
      throw new ValidationError('Please include a description after /imagine or /meme.');
    }

    const apiKey = String(options.apiKey ?? '').trim();
    if (!apiKey) {
      throw new ValidationError('API key is required to generate AI images.', 400);
    }

    const target = resolveImageEndpoint({
      endpoint: options.endpoint,
      provider: options.provider,
      baseUrl: options.baseUrl,
      model: options.model,
    });

    const isSchnell = target.model.toLowerCase().includes('schnell');
    const body =
      target.style === 'nvidia-genai'
        ? {
            prompt,
            width: 1024,
            height: 1024,
            steps: isSchnell ? 4 : 25,
          }
        : {
            model: target.model,
            prompt,
            n: 1,
            size: '1024x1024',
            response_format: 'b64_json',
          };

    const started = Date.now();
    const response = await this.fetchFn(target.url, {
      method: 'POST',
      signal: AbortSignal.timeout(this.timeoutMs),
      headers: {
        Authorization: `Bearer ${apiKey}`,
        Accept: 'application/json',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
    });

    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      const msg = data?.detail || data?.error?.message || data?.message || `HTTP ${response.status}`;
      throw new ValidationError(
        `Image generation error: ${msg}`,
        response.status >= 400 && response.status < 500 ? response.status : 502
      );
    }

    const base64Str =
      data?.artifacts?.[0]?.base64 ||
      data?.data?.[0]?.b64_json ||
      data?.image ||
      '';

    if (!base64Str) {
      throw new ValidationError('Image API did not return base64 image data', 502);
    }

    const cleanB64 = String(base64Str).replace(/^data:image\/[a-zA-Z0-9+.-]+;base64,/, '');
    const buffer = Buffer.from(cleanB64, 'base64');
    if (buffer.length === 0) {
      throw new ValidationError('Decoded image buffer was empty', 502);
    }

    return {
      buffer,
      mimetype: detectImageMime(buffer),
      model: target.model,
      endpoint: target.url,
      prompt: String(rawPrompt ?? '').trim(),
      mode,
      latencyMs: Date.now() - started,
    };
  }
}

export const imageGenerationService = new ImageGenerationService();
