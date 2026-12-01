import { assertSafePublicUrl } from './link.service.js';
import { ValidationError } from './whatsapp.helpers.js';

export const extractOrderQueryId = (text = '') => {
  const value = String(text ?? '');
  const explicit = value.match(/\border\s*(?:id|no|number|#)?\s*[:#-]?\s*([a-z0-9-]{3,18})/i);
  if (explicit?.[1]) return explicit[1].trim();
  const hashNum = value.match(/#(\d{3,10})\b/);
  if (hashNum?.[1]) return hashNum[1].trim();
  return null;
};

export class OrderLookupService {
  constructor(options = {}) {
    this.fetchFn = options.fetchFn ?? fetch;
    this.skipSsrfCheck = Boolean(options.skipSsrfCheck);
    this.timeoutMs = options.timeoutMs ?? 8000;
  }

  async lookupOrder({ url = '', authHeader = '', orderId = '', customerPhone = '' } = {}) {
    const cleanUrl = String(url ?? '').trim();
    if (!cleanUrl) {
      throw new ValidationError('Order lookup endpoint URL is required.');
    }

    let resolvedUrl = cleanUrl
      .replace(/\{\{?\s*order_id\s*\}\}?/gi, encodeURIComponent(String(orderId || '')))
      .replace(/\{\{?\s*phone\s*\}\}?/gi, encodeURIComponent(String(customerPhone || '')));

    if (!/order_id|phone/i.test(cleanUrl)) {
      const parsed = new URL(resolvedUrl);
      if (orderId) parsed.searchParams.set('order_id', String(orderId));
      if (customerPhone) parsed.searchParams.set('phone', String(customerPhone));
      resolvedUrl = parsed.toString();
    }

    if (!this.skipSsrfCheck) {
      await assertSafePublicUrl(resolvedUrl);
    }

    const headers = { Accept: 'application/json' };
    if (String(authHeader || '').trim()) {
      headers.Authorization = String(authHeader).trim();
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const res = await this.fetchFn(resolvedUrl, { method: 'GET', headers, signal: controller.signal });
      const text = await res.text();
      if (!res.ok) {
        throw new ValidationError(`Store order lookup returned HTTP ${res.status}.`, 502);
      }
      let data = null;
      try {
        data = JSON.parse(text);
      } catch {
        data = { raw: text.slice(0, 600) };
      }

      const orderObj = data?.order || data?.data || data;
      const summary = [
        `Order ${orderId || orderObj?.id || orderObj?.order_id || ''}`.trim(),
        orderObj?.status ? `Status: ${orderObj.status}` : '',
        orderObj?.fulfillment_status ? `Fulfillment: ${orderObj.fulfillment_status}` : '',
        orderObj?.tracking_number ? `Tracking: ${orderObj.tracking_number}` : '',
        orderObj?.eta ? `ETA: ${orderObj.eta}` : '',
        orderObj?.total ? `Total: ${orderObj.total}` : '',
      ]
        .filter(Boolean)
        .join(' | ');

      return {
        orderId: orderId || null,
        summary: summary || JSON.stringify(orderObj).slice(0, 500),
        raw: orderObj,
      };
    } finally {
      clearTimeout(timer);
    }
  }
}

export const orderLookupService = new OrderLookupService();
