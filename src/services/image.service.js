import { convertWebpToPng } from './document.service.js';
import { ValidationError } from './whatsapp.helpers.js';

export const NEMOTRON_DEFAULT_IMAGE_MODEL = 'black-forest-labs/flux.1-schnell';
export const NVIDIA_GENAI_BASE_URL = 'https://ai.api.nvidia.com/v1/genai';
export const NVIDIA_NVCF_STATUS_URL = 'https://api.nvcf.nvidia.com/v2/nvcf/pexec/status';
export const HF_FLUX_SPACE_URL = 'https://black-forest-labs-flux-1-schnell.hf.space';
export const POLLINATIONS_IMAGE_BASE_URL = 'https://pollinations.ai/prompt';
export const STABLE_HORDE_API_URL = 'https://stablehorde.net/api/v2';

const DEFAULT_IMAGE_TIMEOUT_MS = Number(process.env.IMAGE_GEN_TIMEOUT_MS ?? 60000);
const DEFAULT_PRIMARY_TIMEOUT_MS = Number(process.env.IMAGE_PRIMARY_TIMEOUT_MS ?? 10000);
const DEFAULT_POLL_INTERVAL_MS = Number(process.env.IMAGE_POLL_INTERVAL_MS ?? 2500);
const DEFAULT_FAILED_COOLDOWN_MS = Number(process.env.IMAGE_NVIDIA_COOLDOWN_MS ?? 600000);
const DEFAULT_HORDE_MODELS = ['Deliberate', 'Realistic Vision', 'Dreamshaper'];

const hasImageMagicBytes = (buffer) => {
  if (!Buffer.isBuffer(buffer) || buffer.length < 4) return false;
  if (buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47) return true;
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return true;
  if (buffer[0] === 0x52 && buffer[1] === 0x49 && buffer[2] === 0x46 && buffer[3] === 0x46) return true;
  if (buffer[0] === 0x47 && buffer[1] === 0x49 && buffer[2] === 0x46 && buffer[3] === 0x38) return true;
  return false;
};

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
 * Resolve the target HTTP URL and request shape for NVIDIA NIM GenAI, HF Spaces, Pollinations, AI Horde, or OpenAI-compatible endpoints.
 */
export const resolveImageEndpoint = ({ endpoint = '', provider = 'nvidia', baseUrl = '', model = NEMOTRON_DEFAULT_IMAGE_MODEL } = {}) => {
  const cleanModel = String(model || NEMOTRON_DEFAULT_IMAGE_MODEL).trim();
  const explicit = String(endpoint ?? '').trim();
  if (explicit) {
    const cleanUrl = explicit.replace(/\/+$/, '');
    const style = cleanUrl.includes('hf.space')
      ? 'hf-space'
      : cleanUrl.includes('pollinations.ai')
      ? 'pollinations'
      : cleanUrl.includes('stablehorde.net')
      ? 'horde'
      : cleanUrl.includes('/v1/genai/')
      ? 'nvidia-genai'
      : 'openai-images';
    return {
      url: cleanUrl,
      style,
      model: cleanModel,
    };
  }

  const lowerModel = cleanModel.toLowerCase();
  if (provider === 'hf-space' || lowerModel.startsWith('hf/') || lowerModel === 'hf-flux') {
    return {
      url: HF_FLUX_SPACE_URL,
      style: 'hf-space',
      model: 'black-forest-labs/FLUX.1-schnell',
    };
  }

  if (provider === 'pollinations' || lowerModel.startsWith('pollinations/') || lowerModel === 'pollinations') {
    const subModel = cleanModel.includes('/') ? cleanModel.split('/').slice(1).join('/') : 'flux';
    return {
      url: POLLINATIONS_IMAGE_BASE_URL,
      style: 'pollinations',
      model: subModel || 'flux',
    };
  }

  if (provider === 'horde' || lowerModel.startsWith('horde/') || lowerModel === 'stable-horde') {
    const subModel = cleanModel.includes('/') ? cleanModel.split('/').slice(1).join('/') : '';
    return {
      url: STABLE_HORDE_API_URL,
      style: 'horde',
      model: subModel || DEFAULT_HORDE_MODELS[0],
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

const extractErrorMessage = (data, response) => {
  const status = response?.status;
  const fromBody = data?.detail || data?.error?.message || data?.message;
  if (fromBody) return String(fromBody);
  if (status === 504) return 'Upstream image worker timed out (HTTP 504)';
  return status ? `HTTP ${status}` : 'Image request failed';
};

/**
 * Parse a Gradio v4/v5 Server-Sent Events (SSE) payload from `/gradio_api/call/<fn>/<event_id>`.
 */
const parseGradioSseOutput = (sseText) => {
  const lines = String(sseText ?? '').split(/\r?\n/);
  let currentEvent = '';
  let completeData = null;
  let errorMsg = '';

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.startsWith('event:')) {
      currentEvent = line.slice('event:'.length).trim();
    } else if (line.startsWith('data:')) {
      const payload = line.slice('data:'.length).trim();
      if (currentEvent === 'error') {
        errorMsg = payload || 'Gradio worker returned error';
      } else if (currentEvent === 'complete') {
        completeData = payload;
      }
    }
  }

  if (errorMsg) {
    throw new ValidationError(`HF Space error: ${errorMsg}`, 502);
  }
  if (!completeData) {
    throw new ValidationError('HF Space stream ended without complete event', 502);
  }

  return JSON.parse(completeData);
};

export class ImageGenerationService {
  constructor(options = {}) {
    this.fetchFn = options.fetchFn ?? fetch;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_IMAGE_TIMEOUT_MS;
    this.primaryTimeoutMs = options.primaryTimeoutMs ?? DEFAULT_PRIMARY_TIMEOUT_MS;
    this.pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
    this.sleepFn = options.sleepFn ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.webpToPngFn = options.webpToPngFn ?? convertWebpToPng;
    this.cooldownMs = options.cooldownMs ?? DEFAULT_FAILED_COOLDOWN_MS;
    this.nvidiaFailedUntil = new Map();
  }

  async normalizeForWhatsApp(buffer) {
    let mimetype = detectImageMime(buffer);
    let finalBuffer = buffer;
    if (mimetype === 'image/webp' && typeof this.webpToPngFn === 'function') {
      const converted = await this.webpToPngFn(buffer).catch(() => null);
      if (Buffer.isBuffer(converted) && converted.length > 0) {
        finalBuffer = converted;
        mimetype = 'image/png';
      }
    }
    return { buffer: finalBuffer, mimetype };
  }

  async generateViaPrimary(prompt, rawPrompt, mode, target, apiKey, options = {}, started = Date.now()) {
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

    const headers = {
      Authorization: `Bearer ${apiKey}`,
      Accept: 'application/json',
      'Content-Type': 'application/json',
    };
    if (target.style === 'nvidia-genai') {
      headers['NVCF-POLL-SECONDS'] = '5';
    }

    const requestTimeoutMs =
      options.primaryTimeoutMs ??
      (options.fallbackAllowed ? Math.min(this.timeoutMs, this.primaryTimeoutMs) : this.timeoutMs);

    let response = await this.fetchFn(target.url, {
      method: 'POST',
      signal: AbortSignal.timeout(Math.max(1000, requestTimeoutMs)),
      headers,
      body: JSON.stringify(body),
    });

    let data = await response.json?.().catch(() => ({})) ?? {};

    if (target.style === 'nvidia-genai' && response.status === 202) {
      const reqId = response.headers?.get?.('nvcf-reqid') || data?.id || data?.reqId;
      const pollBase = String(options.nvcfStatusBaseUrl || NVIDIA_NVCF_STATUS_URL).replace(/\/+$/, '');
      const deadline = Date.now() + Math.max(2000, requestTimeoutMs);

      while (reqId && response.status === 202 && Date.now() < deadline) {
        if (this.pollIntervalMs > 0) {
          await this.sleepFn(this.pollIntervalMs);
        }
        response = await this.fetchFn(`${pollBase}/${encodeURIComponent(reqId)}`, {
          method: 'GET',
          signal: AbortSignal.timeout(Math.max(1000, deadline - Date.now())),
          headers: {
            Authorization: `Bearer ${apiKey}`,
            Accept: 'application/json',
          },
        });
        data = await response.json?.().catch(() => ({})) ?? {};
      }
    }

    if (!response.ok) {
      const msg = extractErrorMessage(data, response);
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

  async generateViaHfSpace(prompt, rawPrompt, mode, options = {}, started = Date.now()) {
    const spaceBase = String(options.hfSpaceUrl || HF_FLUX_SPACE_URL).replace(/\/+$/, '');
    const callUrl = `${spaceBase}/gradio_api/call/infer`;
    const headers = { 'Content-Type': 'application/json' };
    const hfToken = String(options.hfToken || process.env.HF_TOKEN || '').trim();
    if (hfToken) {
      headers.Authorization = `Bearer ${hfToken}`;
    }

    const submitRes = await this.fetchFn(callUrl, {
      method: 'POST',
      signal: AbortSignal.timeout(12000),
      headers,
      body: JSON.stringify({
        data: [prompt, 0, true, 1024, 1024, 4],
      }),
    });

    const submitData = await submitRes.json?.().catch(() => ({})) ?? {};
    const eventId = submitData?.event_id;
    if (!submitRes.ok || !eventId) {
      throw new ValidationError(`HF Space submit failed: HTTP ${submitRes.status || 502}`, 502);
    }

    const sseRes = await this.fetchFn(`${callUrl}/${encodeURIComponent(eventId)}`, {
      method: 'GET',
      signal: AbortSignal.timeout(Math.max(5000, Math.min(this.timeoutMs, 30000))),
      headers: {
        Accept: 'text/event-stream',
        ...(hfToken ? { Authorization: `Bearer ${hfToken}` } : {}),
      },
    });
    if (!sseRes.ok) {
      throw new ValidationError(`HF Space stream failed: HTTP ${sseRes.status}`, 502);
    }

    const sseText = await sseRes.text();
    const parsedOutput = parseGradioSseOutput(sseText);
    const fileEntry = Array.isArray(parsedOutput) ? parsedOutput[0] : parsedOutput;
    const rawFileUrl =
      fileEntry?.url ||
      (fileEntry?.path ? `${spaceBase}/gradio_api/file=${fileEntry.path}` : '');

    if (!rawFileUrl) {
      throw new ValidationError('HF Space response did not include an image file URL', 502);
    }

    const imgRes = await this.fetchFn(rawFileUrl, {
      method: 'GET',
      signal: AbortSignal.timeout(12000),
      headers: hfToken ? { Authorization: `Bearer ${hfToken}` } : undefined,
    });
    if (!imgRes.ok) {
      throw new ValidationError(`HF Space image download failed: HTTP ${imgRes.status}`, 502);
    }

    const rawBuf = Buffer.from(await imgRes.arrayBuffer());
    if (rawBuf.length < 32 || !hasImageMagicBytes(rawBuf)) {
      throw new ValidationError('HF Space downloaded payload was not a valid image', 502);
    }

    const normalized = await this.normalizeForWhatsApp(rawBuf);
    return {
      buffer: normalized.buffer,
      mimetype: normalized.mimetype,
      model: 'hf/black-forest-labs/FLUX.1-schnell',
      endpoint: callUrl,
      prompt: String(rawPrompt ?? '').trim(),
      mode,
      latencyMs: Date.now() - started,
    };
  }

  async generateViaPollinations(prompt, rawPrompt, mode, options = {}, started = Date.now()) {
    const model = String(options.pollinationsModel || 'flux').trim() || 'flux';
    const seed = options.seed ?? Math.floor(Math.random() * 1_000_000_000);
    const url = options.explicitPollinationsUrl
      ? options.explicitPollinationsUrl
      : `${POLLINATIONS_IMAGE_BASE_URL}/${encodeURIComponent(prompt)}?model=${encodeURIComponent(model)}&width=1024&height=1024&nologo=true&seed=${seed}`;

    const headers = { Accept: 'image/*,application/json' };
    const polKey = String(options.pollinationsApiKey || process.env.POLLINATIONS_API_KEY || '').trim();
    if (polKey) {
      headers.Authorization = `Bearer ${polKey}`;
    }

    const response = await this.fetchFn(url, {
      method: 'GET',
      signal: AbortSignal.timeout(Math.max(3000, Math.min(this.timeoutMs, 18000))),
      headers,
    });

    const contentType = String(response.headers?.get?.('content-type') || '').toLowerCase();
    const rawBuf = Buffer.from(await response.arrayBuffer());

    if (!response.ok) {
      let msg = `HTTP ${response.status}`;
      try {
        const parsed = JSON.parse(rawBuf.toString('utf8'));
        msg = parsed?.error?.message || parsed?.message || msg;
      } catch {
        // Ignore non-JSON error payloads
      }
      throw new ValidationError(`Pollinations error: ${msg}`, response.status >= 400 && response.status < 500 ? response.status : 502);
    }

    if (rawBuf.length < 32 || (!contentType.startsWith('image/') && !hasImageMagicBytes(rawBuf))) {
      throw new ValidationError('Pollinations did not return a valid image binary', 502);
    }

    const usedModel = response.headers?.get?.('x-model-used') || model;
    return {
      buffer: rawBuf,
      mimetype: detectImageMime(rawBuf),
      model: `pollinations/${usedModel}`,
      endpoint: url,
      prompt: String(rawPrompt ?? '').trim(),
      mode,
      latencyMs: Date.now() - started,
    };
  }

  async generateViaStableHorde(prompt, rawPrompt, mode, options = {}, started = Date.now()) {
    const hordeKey = String(options.hordeApiKey || process.env.STABLE_HORDE_API_KEY || '0000000000').trim();
    const requestedModels = options.hordeModel ? [String(options.hordeModel)] : DEFAULT_HORDE_MODELS;
    const deadline = Date.now() + Math.max(4000, Math.min(this.timeoutMs, 35000));
    const checkIntervalMs = this.pollIntervalMs > 0 ? Math.max(this.pollIntervalMs, 4000) : 0;

    const submitRes = await this.fetchFn(`${STABLE_HORDE_API_URL}/generate/async`, {
      method: 'POST',
      signal: AbortSignal.timeout(12000),
      headers: {
        apikey: hordeKey,
        'Client-Agent': 'WhatsAppCopilot:1.0:node',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        prompt,
        params: {
          width: 512,
          height: 512,
          steps: 12,
          sampler_name: 'k_euler_a',
          n: 1,
        },
        nsfw: false,
        models: requestedModels,
      }),
    });

    const submitData = await submitRes.json?.().catch(() => ({})) ?? {};
    if (!submitRes.ok || !submitData?.id) {
      const msg = submitData?.message || `HTTP ${submitRes.status || 502}`;
      throw new ValidationError(`AI Horde submit failed: ${msg}`, 502);
    }

    const jobId = submitData.id;
    let isDone = false;

    // Poll `/generate/check/:id` (high rate limit) instead of hammering `/generate/status/:id`
    while (Date.now() < deadline) {
      if (checkIntervalMs > 0) {
        await this.sleepFn(checkIntervalMs);
      }

      const checkRes = await this.fetchFn(`${STABLE_HORDE_API_URL}/generate/check/${encodeURIComponent(jobId)}`, {
        method: 'GET',
        signal: AbortSignal.timeout(10000),
        headers: {
          'Client-Agent': 'WhatsAppCopilot:1.0:node',
        },
      });

      if (checkRes.status === 429) {
        if (checkIntervalMs > 0) {
          await this.sleepFn(5000);
          continue;
        }
        throw new ValidationError('AI Horde rate limited during status check', 429);
      }

      const checkData = await checkRes.json?.().catch(() => ({})) ?? {};
      if (!checkRes.ok) {
        throw new ValidationError(`AI Horde check error: HTTP ${checkRes.status}`, 502);
      }
      if (checkData.faulted) {
        throw new ValidationError('AI Horde generation faulted', 502);
      }
      if (checkData.done) {
        isDone = true;
        break;
      }
    }

    if (!isDone) {
      throw new ValidationError('AI Horde queue is busy right now', 504);
    }

    const statusRes = await this.fetchFn(`${STABLE_HORDE_API_URL}/generate/status/${encodeURIComponent(jobId)}`, {
      method: 'GET',
      signal: AbortSignal.timeout(10000),
      headers: {
        'Client-Agent': 'WhatsAppCopilot:1.0:node',
      },
    });
    const statusData = await statusRes.json?.().catch(() => ({})) ?? {};
    const finalGen = statusData?.generations?.[0] || null;

    if (!statusRes.ok || !finalGen?.img) {
      throw new ValidationError(`AI Horde status did not return output (HTTP ${statusRes.status})`, 502);
    }

    let rawBuf;
    if (/^https?:\/\//i.test(finalGen.img)) {
      const imgRes = await this.fetchFn(finalGen.img, {
        method: 'GET',
        signal: AbortSignal.timeout(12000),
      });
      if (!imgRes.ok) {
        throw new ValidationError(`AI Horde image download failed: HTTP ${imgRes.status}`, 502);
      }
      rawBuf = Buffer.from(await imgRes.arrayBuffer());
    } else {
      const cleanB64 = String(finalGen.img).replace(/^data:image\/[a-zA-Z0-9+.-]+;base64,/, '');
      rawBuf = Buffer.from(cleanB64, 'base64');
    }

    if (!rawBuf || rawBuf.length === 0) {
      throw new ValidationError('AI Horde returned an empty image buffer', 502);
    }

    const normalized = await this.normalizeForWhatsApp(rawBuf);
    return {
      buffer: normalized.buffer,
      mimetype: normalized.mimetype,
      model: finalGen.model ? `horde/${finalGen.model}` : 'horde/stable-diffusion',
      endpoint: `${STABLE_HORDE_API_URL}/generate/async`,
      prompt: String(rawPrompt ?? '').trim(),
      mode,
      latencyMs: Date.now() - started,
    };
  }

  async generateImage(rawPrompt, options = {}) {
    const mode = options.mode === 'meme' ? 'meme' : 'imagine';
    const prompt = buildImagePrompt(rawPrompt, mode);
    if (!prompt) {
      throw new ValidationError('Please include a description after /imagine or /meme.');
    }

    const target = resolveImageEndpoint({
      endpoint: options.endpoint,
      provider: options.provider,
      baseUrl: options.baseUrl,
      model: options.model,
    });

    const apiKey = String(options.apiKey ?? '').trim();
    const needsKey = target.style === 'nvidia-genai' || target.style === 'openai-images';
    if (needsKey && !apiKey) {
      throw new ValidationError('API key is required to generate AI images.', 400);
    }

    const started = Date.now();
    const allowFallback = options.fallbackEnabled !== false && !options.endpoint;

    if (target.style === 'hf-space') {
      try {
        return await this.generateViaHfSpace(
          prompt,
          rawPrompt,
          mode,
          { ...options, hfSpaceUrl: options.endpoint ? target.url : HF_FLUX_SPACE_URL },
          started
        );
      } catch (err) {
        if (!allowFallback) throw err;
        try {
          return await this.generateViaPollinations(prompt, rawPrompt, mode, options, started);
        } catch {
          return await this.generateViaStableHorde(prompt, rawPrompt, mode, options, started);
        }
      }
    }

    if (target.style === 'pollinations') {
      try {
        return await this.generateViaPollinations(
          prompt,
          rawPrompt,
          mode,
          {
            ...options,
            pollinationsModel: target.model,
            explicitPollinationsUrl: options.endpoint ? target.url : '',
          },
          started
        );
      } catch (err) {
        if (!allowFallback) throw err;
        try {
          return await this.generateViaHfSpace(prompt, rawPrompt, mode, options, started);
        } catch {
          return await this.generateViaStableHorde(prompt, rawPrompt, mode, options, started);
        }
      }
    }

    if (target.style === 'horde') {
      return await this.generateViaStableHorde(
        prompt,
        rawPrompt,
        mode,
        { ...options, hordeModel: target.model },
        started
      );
    }

    let primaryError = null;
    const nvidiaCoolingDown =
      allowFallback &&
      target.style === 'nvidia-genai' &&
      this.cooldownMs > 0 &&
      (this.nvidiaFailedUntil.get(target.url) ?? 0) > Date.now();

    if (!nvidiaCoolingDown) {
      try {
        const result = await this.generateViaPrimary(
          prompt,
          rawPrompt,
          mode,
          target,
          apiKey,
          { ...options, fallbackAllowed: allowFallback },
          started
        );
        this.nvidiaFailedUntil.delete(target.url);
        return result;
      } catch (err) {
        primaryError = err;
        if (!allowFallback) {
          throw err;
        }
        if (target.style === 'nvidia-genai' && this.cooldownMs > 0) {
          this.nvidiaFailedUntil.set(target.url, Date.now() + this.cooldownMs);
        }
      }
    } else {
      primaryError = new Error(`NVIDIA endpoint in cooldown (${target.model})`);
    }

    // Automatic resilient fallback chain: HuggingFace FLUX.1-schnell -> Pollinations -> AI Horde
    const fallbackErrors = [primaryError?.message || 'primary error'];
    try {
      return await this.generateViaHfSpace(prompt, rawPrompt, mode, options, started);
    } catch (hfErr) {
      fallbackErrors.push(`HF FLUX: ${hfErr?.message}`);
      try {
        return await this.generateViaPollinations(prompt, rawPrompt, mode, options, started);
      } catch (polErr) {
        fallbackErrors.push(`Pollinations: ${polErr?.message}`);
        try {
          return await this.generateViaStableHorde(prompt, rawPrompt, mode, options, started);
        } catch (hordeErr) {
          fallbackErrors.push(`AI Horde: ${hordeErr?.message}`);
          throw new ValidationError(
            `Image generation failed (${fallbackErrors.join('; ')})`,
            502
          );
        }
      }
    }
  }
}

export const imageGenerationService = new ImageGenerationService();
