import { ValidationError } from './whatsapp.helpers.js';

export const ZAPUPI_CREATE_ORDER_URL = 'https://pay.zapupi.com/api/create-order';
export const ZAPUPI_ORDER_STATUS_URL = 'https://pay.zapupi.com/api/order-status';
export const ZAPUPI_DEFAULT_GATEWAY_IP = '72.61.225.127';

export function extractClientIp(req) {
  const fwd = req?.headers?.['x-forwarded-for'];
  if (typeof fwd === 'string' && fwd.trim()) {
    return fwd.split(',')[0].trim().replace(/^::ffff:/, '');
  }
  const raw = req?.ip || req?.socket?.remoteAddress || '';
  return String(raw).replace(/^::ffff:/, '').trim();
}

export class ZapUpiService {
  constructor(options = {}) {
    this.fetchFn = options.fetchFn ?? fetch;
    this.timeoutMs = options.timeoutMs ?? 15000;
  }

  async createOrder({
    zapKey,
    orderId,
    amount,
    customerMobile = '',
    remark = '',
    webhookUrl = '',
    successUrl = '',
    failedUrl = '',
  }) {
    const cleanKey = String(zapKey ?? '').trim();
    if (!cleanKey) {
      throw new ValidationError('ZapUPI API key is not configured yet by the administrator.', 400);
    }

    const payload = {
      zap_key: cleanKey,
      order_id: orderId,
      amount: Number(amount),
      ...(customerMobile ? { customer_mobile: String(customerMobile).replace(/\D/g, '').slice(-10) } : {}),
      ...(remark ? { remark: String(remark).slice(0, 120) } : {}),
      ...(webhookUrl ? { webhook_url: webhookUrl } : {}),
      ...(successUrl ? { success_url: successUrl } : {}),
      ...(failedUrl ? { failed_url: failedUrl } : {}),
    };

    const res = await this.fetchFn(ZAPUPI_CREATE_ORDER_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(this.timeoutMs),
    });

    const data = await res.json().catch(() => ({}));
    const ok = res.ok && String(data?.status || '').toLowerCase() === 'success' && data?.payment_url;
    if (!ok) {
      throw new ValidationError(data?.message || `ZapUPI create-order error (HTTP ${res.status})`, 502);
    }

    return {
      orderId: data.order_id || orderId,
      txnId: data.txn_id || '',
      environment: String(data.environment || 'live').toLowerCase(),
      paymentUrl: data.payment_url,
      raw: data,
    };
  }

  async checkOrderStatus({ zapKey, orderId }) {
    const cleanKey = String(zapKey ?? '').trim();
    if (!cleanKey) {
      throw new ValidationError('ZapUPI API key is not configured.', 400);
    }

    const res = await this.fetchFn(ZAPUPI_ORDER_STATUS_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ zap_key: cleanKey, order_id: orderId }),
      signal: AbortSignal.timeout(this.timeoutMs),
    });

    const data = await res.json().catch(() => ({}));
    const nested = data?.data && typeof data.data === 'object' ? data.data : null;
    const rawOrderStatus =
      nested?.status ??
      nested?.order_status ??
      nested?.payment_status ??
      nested?.txn_status ??
      data?.order_status ??
      data?.payment_status ??
      data?.txn_status ??
      data?.status ??
      '';
    const orderStatus = String(rawOrderStatus || '').trim();
    const rawAmount = nested?.amount ?? data?.amount;
    const rawPayAmount = nested?.pay_amount ?? data?.pay_amount;
    const amount = rawAmount !== undefined && rawAmount !== null && rawAmount !== '' ? Number(rawAmount) : null;
    const payAmount =
      rawPayAmount !== undefined && rawPayAmount !== null && rawPayAmount !== '' ? Number(rawPayAmount) : null;
    const txnId = String(nested?.txn_id ?? data?.txn_id ?? '').trim();
    const utr = String(nested?.utr ?? data?.utr ?? '').trim();
    const statusOk = ['success', 'paid', 'completed', 'captured'].includes(orderStatus.toLowerCase());
    const hasPositivePay = payAmount !== null ? payAmount > 0 : false;
    const hasPaymentProof = Boolean(utr) || hasPositivePay;
    const isPaid = Boolean(res.ok && statusOk && (payAmount === null || payAmount > 0) && hasPaymentProof);

    return {
      httpOk: res.ok,
      isPaid,
      status: isPaid ? orderStatus : orderStatus.toLowerCase() === 'success' ? 'Pending' : orderStatus,
      amount: Number.isFinite(amount) ? amount : null,
      payAmount: Number.isFinite(payAmount) ? payAmount : null,
      txnId,
      utr,
      message: data?.message || '',
      raw: data,
    };
  }
}

export const zapUpiService = new ZapUpiService();
