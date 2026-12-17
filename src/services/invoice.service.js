/**
 * Minimal zero-dependency PDF 1.4 invoice generator for paid billing orders.
 */
function pdfEscape(str) {
  return String(str ?? '')
    .replace(/\\/g, '\\\\')
    .replace(/\(/g, '\\(')
    .replace(/\)/g, '\\)')
    .replace(/[^\x20-\x7E]/g, ' ');
}

function renderLinesToPdfBuffer(lines) {
  const streamOps = ['BT', '/F1 11 Tf', '50 760 Td', '16 TL'];
  lines.forEach((line, idx) => {
    if (idx === 0) {
      streamOps.push('/F1 15 Tf', `(${pdfEscape(line)}) Tj`, 'T*', '/F1 11 Tf');
    } else {
      streamOps.push(`(${pdfEscape(line)}) Tj`, 'T*');
    }
  });
  streamOps.push('ET');
  const streamContent = streamOps.join('\n');

  const objects = [
    '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n',
    '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n',
    '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>\nendobj\n',
    `4 0 obj\n<< /Length ${Buffer.byteLength(streamContent, 'utf8')} >>\nstream\n${streamContent}\nendstream\nendobj\n`,
    '5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Courier >>\nendobj\n',
  ];

  let pdf = '%PDF-1.4\n';
  const offsets = [0];
  for (const obj of objects) {
    offsets.push(Buffer.byteLength(pdf, 'utf8'));
    pdf += obj;
  }
  const xrefStart = Buffer.byteLength(pdf, 'utf8');
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i < offsets.length; i += 1) {
    pdf += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  }
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefStart}\n%%EOF\n`;

  return Buffer.from(pdf, 'utf8');
}

export function buildInvoicePdfBuffer(order, user = {}, branding = {}) {
  const amount = Number(order.paidAmount ?? order.expectedAmountInr ?? 0);
  const baseAmt = (amount / 1.18).toFixed(2);
  const gstAmt = (amount - Number(baseAmt)).toFixed(2);
  const issuedAt = order.paidAt || order.createdAt || new Date().toISOString();
  const bizName = String(branding.invoiceBusinessName || '').trim() || 'WhatsApp AI Studio';
  const bizAddress = String(branding.invoiceAddress || '').trim();
  const bizTaxId = String(branding.invoiceTaxId || '').trim();
  const bizFooter = String(branding.invoiceFooter || '').trim() || `Thank you for choosing ${bizName}!`;

  return renderLinesToPdfBuffer([
    `${bizName} - Tax Invoice / Receipt`,
    ...(bizAddress ? [`Address            : ${bizAddress}`] : []),
    ...(bizTaxId ? [`GST / Tax ID       : ${bizTaxId}`] : []),
    '------------------------------------------------------------',
    `Invoice / Order ID : ${order.orderId || '-'}`,
    `Status             : ${String(order.status || 'paid').toUpperCase()}`,
    `Date               : ${issuedAt}`,
    `Customer           : ${user.displayName || order.username || '-'} (@${order.username || '-'})`,
    `Plan               : ${order.planName || order.planId || '-'}`,
    `Payment Method     : ZapUPI (${order.environment || 'live'})`,
    `UTR / Txn Ref      : ${order.utr || order.txnId || 'N/A'}`,
    '------------------------------------------------------------',
    `Taxable Value      : INR ${baseAmt}`,
    `GST (18% incl.)    : INR ${gstAmt}`,
    `Total Paid         : INR ${amount.toFixed(2)}`,
    '------------------------------------------------------------',
    bizFooter,
  ]);
}

export function buildPaymentBillPdfBuffer(bill = {}) {
  const base = Number(bill.baseAmount ?? bill.amount ?? 0);
  const fee = Number(bill.manualFee ?? +(base * 0.02).toFixed(2));
  const manualTotal = Number(bill.manualTotal ?? +(base + fee).toFixed(2));
  const issuedAt = bill.createdAt || new Date().toISOString();

  return renderLinesToPdfBuffer([
    `${bill.merchantName || 'WhatsApp AI Studio'} - Payment Bill`,
    '------------------------------------------------------------',
    `Bill ID            : ${bill.id || '-'}`,
    `Date               : ${issuedAt}`,
    `Customer           : ${bill.customerLabel || bill.jid || '-'}`,
    `Item / Note        : ${bill.note || 'Order Payment'}`,
    `Mode               : ${bill.mode === 'test' ? 'TEST / SANDBOX' : 'LIVE UPI'}`,
    '------------------------------------------------------------',
    'OPTION 1: Instant Auto-Verified Checkout (0% Extra Fee)',
    `  Payable Amount   : INR ${base.toFixed(2)}`,
    'OPTION 2: Manual UPI QR Review (+2% Review Fee)',
    `  Base Amount      : INR ${base.toFixed(2)}`,
    `  Manual Fee (2%)  : INR ${fee.toFixed(2)}`,
    `  Total Payable    : INR ${manualTotal.toFixed(2)}`,
    `  Payee UPI ID     : ${bill.upiId || 'Not configured'}`,
    '------------------------------------------------------------',
    'Please pay using either option and send your 12-digit UTR',
    'or payment screenshot for verification.',
  ]);
}

export function buildPaymentReceiptPdfBuffer(payment = {}, merchantName = 'WhatsApp AI Studio') {
  const base = Number(payment.baseAmount ?? payment.amount ?? 0);
  const total = Number(payment.amount ?? payment.manualTotal ?? base);
  const fee = Number(payment.method === 'zapupi' ? 0 : payment.manualFee ?? Math.max(0, +(total - base).toFixed(2)));
  const paidAt = payment.verifiedAt || new Date().toISOString();

  return renderLinesToPdfBuffer([
    `${merchantName || 'WhatsApp AI Studio'} - [PAID] PAYMENT RECEIPT`,
    '------------------------------------------------------------',
    `Status             : PAID & VERIFIED`,
    `Receipt / Pay ID   : ${payment.id || '-'}`,
    `Order Reference    : ${payment.orderId || payment.id || '-'}`,
    `Verified At        : ${paidAt}`,
    `Customer           : ${payment.jid || '-'}`,
    `Item / Note        : ${payment.note || 'Order Payment'}`,
    `Method             : ${String(payment.method || 'upi').toUpperCase()} (${payment.mode === 'test' ? 'TEST' : 'LIVE'})`,
    `UTR / Txn Ref      : ${payment.utr || 'N/A'}`,
    '------------------------------------------------------------',
    `Base Amount        : INR ${base.toFixed(2)}`,
    `Manual Review Fee  : INR ${fee.toFixed(2)}`,
    `Total Paid         : INR ${total.toFixed(2)}`,
    '------------------------------------------------------------',
    'Payment confirmed. Thank you for your business!',
  ]);
}
