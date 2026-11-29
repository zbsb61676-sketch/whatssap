import dns from 'node:dns/promises';
import net from 'node:net';

const MAX_URLS_PER_MESSAGE = 2;
const MAX_DOWNLOAD_BYTES = 512 * 1024; // 512 KB cap
const DEFAULT_LINK_TIMEOUT_MS = Number(process.env.LINK_FETCH_TIMEOUT_MS ?? 8000);
const URL_REGEX = /https?:\/\/[^\s<>"{}|\\^`[\]]+/gi;

/**
 * Extract up to 2 distinct HTTP(S) URLs from incoming message text.
 */
export const extractUrlsFromText = (text) => {
  const matches = String(text ?? '').match(URL_REGEX) || [];
  const seen = new Set();
  const result = [];

  for (const raw of matches) {
    const cleaned = raw.replace(/[),.!?;:'"]+$/, '');
    try {
      const parsed = new URL(cleaned);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') continue;
      if (!seen.has(parsed.href)) {
        seen.add(parsed.href);
        result.push(parsed.href);
      }
      if (result.length >= MAX_URLS_PER_MESSAGE) break;
    } catch {
      // Ignore malformed URL
    }
  }

  return result;
};

/**
 * Parse a YouTube video ID from youtube.com/watch, youtu.be, shorts, or live URLs.
 */
export const parseYouTubeVideoId = (rawUrl) => {
  try {
    const u = new URL(rawUrl);
    const host = u.hostname.toLowerCase().replace(/^www\./, '');
    if (host === 'youtu.be') {
      const id = u.pathname.replace(/^\/+/, '').split('/')[0];
      return /^[a-zA-Z0-9_-]{6,20}$/.test(id) ? id : null;
    }
    if (host === 'youtube.com' || host === 'm.youtube.com' || host === 'music.youtube.com') {
      if (u.pathname === '/watch') {
        const v = u.searchParams.get('v');
        return v && /^[a-zA-Z0-9_-]{6,20}$/.test(v) ? v : null;
      }
      const parts = u.pathname.split('/').filter(Boolean);
      if ((parts[0] === 'shorts' || parts[0] === 'live' || parts[0] === 'embed') && parts[1]) {
        return /^[a-zA-Z0-9_-]{6,20}$/.test(parts[1]) ? parts[1] : null;
      }
    }
  } catch {
    // Not a valid URL
  }
  return null;
};

function isPrivateIPv4(ip) {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => Number.isNaN(n) || n < 0 || n > 255)) {
    return true;
  }
  const [a, b] = parts;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
  if (a >= 224) return true; // Multicast & reserved
  return false;
}

/**
 * Return true if an IPv4 or IPv6 address points to loopback, link-local, or private network space.
 */
export const isPrivateOrReservedIp = (ip) => {
  const clean = String(ip ?? '').trim().toLowerCase();
  if (!clean) return true;

  if (net.isIPv4(clean)) {
    return isPrivateIPv4(clean);
  }

  if (net.isIPv6(clean)) {
    if (clean === '::' || clean === '::1') return true;
    if (clean.startsWith('fc') || clean.startsWith('fd')) return true; // ULA fc00::/7
    if (clean.startsWith('fe8') || clean.startsWith('fe9') || clean.startsWith('fea') || clean.startsWith('feb')) {
      return true; // Link-local fe80::/10
    }
    if (clean.startsWith('::ffff:')) {
      return isPrivateIPv4(clean.slice('::ffff:'.length));
    }
    return false;
  }

  return true;
};

/**
 * Validate that a URL uses http/https and resolves strictly to public internet IPs (SSRF protection).
 */
export const assertSafePublicUrl = async (rawUrl, options = {}) => {
  const parsed = new URL(rawUrl);
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Only HTTP/HTTPS URLs are allowed');
  }
  if (parsed.username || parsed.password) {
    throw new Error('Embedded credentials in URL are blocked');
  }

  const hostname = parsed.hostname.toLowerCase();
  if (
    hostname === 'localhost' ||
    hostname.endsWith('.local') ||
    hostname.endsWith('.internal') ||
    hostname.endsWith('.localhost') ||
    hostname.endsWith('.arpa')
  ) {
    throw new Error('Private or internal hostnames are blocked');
  }

  const unbracketed = hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1) : hostname;
  if (net.isIP(unbracketed)) {
    if (isPrivateOrReservedIp(unbracketed)) {
      throw new Error('Private IP addresses are blocked');
    }
    return parsed.href;
  }

  if (!options.skipDnsLookup) {
    const lookupFn = options.lookupFn ?? dns.lookup;
    const records = await lookupFn(hostname, { all: true });
    if (!Array.isArray(records) || records.length === 0) {
      throw new Error('Could not resolve hostname');
    }
    for (const rec of records) {
      if (isPrivateOrReservedIp(rec.address)) {
        throw new Error('URL resolves to a private network address');
      }
    }
  }

  return parsed.href;
};

function decodeHtmlEntities(str) {
  return String(str ?? '')
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&nbsp;/gi, ' ');
}

function extractHtmlSummary(html) {
  const raw = String(html ?? '');
  const titleMatch = raw.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const title = decodeHtmlEntities(titleMatch?.[1] || '').replace(/\s+/g, ' ').trim();

  const metaDescMatch =
    raw.match(/<meta[^>]+name=["']description["'][^>]+content=["']([\s\S]*?)["']/i) ||
    raw.match(/<meta[^>]+content=["']([\s\S]*?)["'][^>]+name=["']description["']/i) ||
    raw.match(/<meta[^>]+property=["']og:description["'][^>]+content=["']([\s\S]*?)["']/i);
  const description = decodeHtmlEntities(metaDescMatch?.[1] || '').replace(/\s+/g, ' ').trim();

  const cleanedBody = decodeHtmlEntities(
    raw
      .replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ')
      .replace(/<svg[\s\S]*?<\/svg>/gi, ' ')
      .replace(/<[^>]+>/g, ' ')
  )
    .replace(/\s+/g, ' ')
    .trim();

  return {
    title,
    description,
    snippet: cleanedBody.slice(0, 1600),
  };
}

export class LinkService {
  constructor(options = {}) {
    this.fetchFn = options.fetchFn ?? fetch;
    this.lookupFn = options.lookupFn ?? dns.lookup;
    this.skipDnsLookup = options.skipDnsLookup ?? Boolean(options.fetchFn);
    this.timeoutMs = options.timeoutMs ?? DEFAULT_LINK_TIMEOUT_MS;
  }

  async safeFetchText(url) {
    await assertSafePublicUrl(url, {
      skipDnsLookup: this.skipDnsLookup,
      lookupFn: this.lookupFn,
    });

    const response = await this.fetchFn(url, {
      method: 'GET',
      redirect: 'follow',
      signal: AbortSignal.timeout(this.timeoutMs),
      headers: {
        'User-Agent': 'WhatsAppNemotronGateway/1.0 (+https://whatssap-q7y1.onrender.com)',
        Accept: 'text/html,application/json,text/plain;q=0.9,*/*;q=0.5',
      },
    });

    if (response.url) {
      await assertSafePublicUrl(response.url, {
        skipDnsLookup: this.skipDnsLookup,
        lookupFn: this.lookupFn,
      });
    }

    if (!response.ok) {
      throw new Error(`HTTP ${response.status}`);
    }

    const contentType = String(response.headers?.get?.('content-type') ?? '').toLowerCase();
    const rawText = await response.text();
    return {
      contentType,
      text: rawText.slice(0, MAX_DOWNLOAD_BYTES),
    };
  }

  async fetchUrlSummary(rawUrl) {
    const videoId = parseYouTubeVideoId(rawUrl);
    if (videoId) {
      let title = '';
      let author = '';
      let description = '';

      try {
        const oembedUrl = `https://www.youtube.com/oembed?url=${encodeURIComponent(rawUrl)}&format=json`;
        const oembed = await this.safeFetchText(oembedUrl);
        const parsed = JSON.parse(oembed.text);
        title = String(parsed?.title || '').trim();
        author = String(parsed?.author_name || '').trim();
      } catch {
        // Fallback below
      }

      try {
        const page = await this.safeFetchText(rawUrl);
        const meta = extractHtmlSummary(page.text);
        if (!title) title = meta.title;
        description = meta.description || meta.snippet.slice(0, 600);
      } catch {
        // Ignore watch-page scrape failure if oEmbed succeeded
      }

      if (!title && !description) return null;
      return {
        url: rawUrl,
        isYouTube: true,
        title: title || `YouTube Video (${videoId})`,
        author,
        excerpt: description,
      };
    }

    const fetched = await this.safeFetchText(rawUrl);
    if (fetched.contentType.includes('application/json') || fetched.contentType.includes('text/plain')) {
      return {
        url: rawUrl,
        isYouTube: false,
        title: '',
        author: '',
        excerpt: fetched.text.slice(0, 1600).trim(),
      };
    }

    const extracted = extractHtmlSummary(fetched.text);
    const combinedExcerpt = [extracted.description, extracted.snippet]
      .filter(Boolean)
      .join(' — ')
      .slice(0, 1600);

    if (!extracted.title && !combinedExcerpt) return null;
    return {
      url: rawUrl,
      isYouTube: false,
      title: extracted.title,
      author: '',
      excerpt: combinedExcerpt,
    };
  }

  /**
   * Fetch safe summaries for URLs mentioned in a message so Nemotron reads shared pages and YouTube links.
   */
  async enrichPromptWithLinks(text) {
    const urls = extractUrlsFromText(text);
    if (urls.length === 0) {
      return { enrichedContext: '', summaries: [] };
    }

    const summaries = [];
    for (const url of urls) {
      try {
        const summary = await this.fetchUrlSummary(url);
        if (summary) summaries.push(summary);
      } catch {
        // Skip private/unreachable URLs gracefully
      }
    }

    if (summaries.length === 0) {
      return { enrichedContext: '', summaries: [] };
    }

    const formatted = summaries
      .map((item, idx) => {
        const lines = [`[Shared ${item.isYouTube ? 'YouTube Video' : 'Webpage'} #${idx + 1}: ${item.url}]`];
        if (item.title) lines.push(`Title: ${item.title}`);
        if (item.author) lines.push(`Channel: ${item.author}`);
        if (item.excerpt) lines.push(`Content: ${item.excerpt}`);
        return lines.join('\n');
      })
      .join('\n\n');

    return {
      enrichedContext: formatted,
      summaries,
    };
  }
}

export const linkService = new LinkService();
