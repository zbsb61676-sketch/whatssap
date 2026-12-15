import { useCallback, useEffect, useState } from 'react';

const API_BASE = import.meta.env.VITE_API_URL || '';

const FILTERS = [
  { id: 'all', label: 'All' },
  { id: 'awaiting_approval', label: 'Awaiting Approval' },
  { id: 'flagged_fraud', label: 'Fraud Flagged' },
  { id: 'pending', label: 'Pending UTR' },
  { id: 'verified', label: 'Verified' },
  { id: 'refunded', label: 'Refunded' },
  { id: 'expired', label: 'Expired' },
  { id: 'rejected', label: 'Rejected' },
];

export default function PaymentsPanel({ tenantId, runAction, busyAction, setFeedback }) {
  const [payments, setPayments] = useState([]);
  const [ledger, setLedger] = useState(null);
  const [filter, setFilter] = useState('all');
  const [loading, setLoading] = useState(false);
  const [phone, setPhone] = useState('');
  const [amount, setAmount] = useState('499');
  const [note, setNote] = useState('Order Payment');
  const [verifyTargetId, setVerifyTargetId] = useState('');
  const [verifyFile, setVerifyFile] = useState(null);
  const [verifyResult, setVerifyResult] = useState(null);
  const [autoConfirm, setAutoConfirm] = useState(false);
  const [expiryMinutes, setExpiryMinutes] = useState('30');
  const [deliveryText, setDeliveryText] = useState('');
  const [bankSmsSecret, setBankSmsSecret] = useState('');
  const [hasBankSmsSecret, setHasBankSmsSecret] = useState(false);
  const [mkStatus, setMkStatus] = useState(null);
  const [mkPhone, setMkPhone] = useState('');
  const [mkOtp, setMkOtp] = useState('');
  const [mkOtpRef, setMkOtpRef] = useState('');
  const [mkLiveAuto, setMkLiveAuto] = useState(false);
  const [mkHistFilter, setMkHistFilter] = useState('all');
  const [mkHistSearch, setMkHistSearch] = useState('');

  const loadPayments = useCallback(async () => {
    if (!tenantId) return;
    setLoading(true);
    try {
      const [payRes, ledgerRes, cfgRes, mkRes] = await Promise.all([
        fetch(`${API_BASE}/api/whatsapp/payments`, { credentials: 'include', headers: { 'x-tenant-id': tenantId } }),
        fetch(`${API_BASE}/api/whatsapp/payments/ledger`, { credentials: 'include', headers: { 'x-tenant-id': tenantId } }),
        fetch(`${API_BASE}/api/whatsapp/ai-config`, { credentials: 'include', headers: { 'x-tenant-id': tenantId } }),
        fetch(`${API_BASE}/api/whatsapp/payments/mobikwik/status`, { credentials: 'include', headers: { 'x-tenant-id': tenantId } }),
      ]);
      const [payJson, ledgerJson, cfgJson, mkJson] = await Promise.all([
        payRes.json().catch(() => ({})),
        ledgerRes.json().catch(() => ({})),
        cfgRes.json().catch(() => ({})),
        mkRes.json().catch(() => ({})),
      ]);
      if (mkRes.ok && mkJson.status) {
        setMkStatus(mkJson.data || null);
      }
      if (payRes.ok && payJson.status) {
        setPayments(Array.isArray(payJson.data) ? payJson.data : []);
      }
      if (ledgerRes.ok && ledgerJson.status) {
        setLedger(ledgerJson.data || null);
      }
      if (cfgRes.ok && cfgJson.status && cfgJson.data) {
        setAutoConfirm(Boolean(cfgJson.data.paymentAutoConfirm));
        setExpiryMinutes(String(cfgJson.data.paymentExpiryMinutes ?? 30));
        setDeliveryText(String(cfgJson.data.paymentDeliveryText || ''));
        setHasBankSmsSecret(Boolean(cfgJson.data.hasBankSmsSecret));
      }
    } catch {
      // ignore initial load error
    } finally {
      setLoading(false);
    }
  }, [tenantId]);

  useEffect(() => {
    loadPayments();
  }, [loadPayments]);

  useEffect(() => {
    if (!mkStatus?.connected || !mkLiveAuto || !tenantId) return;
    const timer = setInterval(async () => {
      try {
        const r = await fetch(`${API_BASE}/api/whatsapp/payments/mobikwik/sync`, {
          method: 'POST',
          credentials: 'include',
          headers: { 'x-tenant-id': tenantId },
        });
        if (r.ok) {
          const st = await fetch(`${API_BASE}/api/whatsapp/payments/mobikwik/status`, {
            credentials: 'include',
            headers: { 'x-tenant-id': tenantId },
          });
          const j = await st.json().catch(() => ({}));
          if (st.ok && j.status) setMkStatus(j.data || null);
        }
      } catch {
        // ignore background poll error
      }
    }, 20000);
    return () => clearInterval(timer);
  }, [mkStatus?.connected, mkLiveAuto, tenantId]);

  const handleSendBillAndQr = async (e) => {
    e.preventDefault();
    if (!phone.trim()) {
      setFeedback?.({ type: 'error', text: 'Enter a customer WhatsApp number.' });
      return;
    }
    await runAction('send-upi-bill', async () => {
      const res = await fetch(`${API_BASE}/api/whatsapp/payments/send`, {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json', 'x-tenant-id': tenantId },
        body: JSON.stringify({ phone: phone.trim(), amount: amount.trim() || '499', note: note.trim() || 'Order Payment' }),
      });
      const json = await res.json();
      if (!res.ok || !json.status) throw new Error(json.error || 'Failed to send payment bill & QR');
      setFeedback?.({
        type: 'success',
        text: `Sent PDF Bill + UPI QR (Base ₹${json.data.baseAmount}, Manual +2% ₹${json.data.manualTotal}) to ${phone.trim()}.`,
      });
      setPhone('');
      await loadPayments();
    });
  };

  const handleApprove = async (p) => {
    await runAction(`approve-${p.id}`, async () => {
      const res = await fetch(`${API_BASE}/api/whatsapp/payments/${encodeURIComponent(p.id)}/approve`, {
        method: 'POST',
        credentials: 'include',
        headers: { 'x-tenant-id': tenantId },
      });
      const json = await res.json();
      if (!res.ok || !json.status) throw new Error(json.error || 'Approve failed');
      setPayments((prev) => prev.map((x) => (x.id === p.id ? json.data.payment : x)));
      setFeedback?.({ type: 'success', text: `Approved payment ${p.id} and notified customer.` });
    });
  };

  const handleReject = async (p) => {
    await runAction(`reject-${p.id}`, async () => {
      const res = await fetch(`${API_BASE}/api/whatsapp/payments/${encodeURIComponent(p.id)}/reject`, {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json', 'x-tenant-id': tenantId },
        body: JSON.stringify({ reason: 'Payment not received in bank' }),
      });
      const json = await res.json();
      if (!res.ok || !json.status) throw new Error(json.error || 'Reject failed');
      setPayments((prev) => prev.map((x) => (x.id === p.id ? json.data.payment : x)));
      setFeedback?.({ type: 'info', text: `Rejected payment ${p.id} and notified customer.` });
    });
  };

  const verifiedTotal = payments
    .filter((p) => p.status === 'verified')
    .reduce((sum, p) => sum + (Number(p.manualTotal || p.amount) || 0), 0);
  const awaitingCount = payments.filter((p) => p.status === 'awaiting_approval').length;
  const fraudCount = payments.filter((p) => p.status === 'flagged_fraud').length;
  const pendingCount = payments.filter((p) => p.status === 'pending').length;

  const visiblePayments = filter === 'all' ? payments : payments.filter((p) => p.status === filter);

  const handleRefund = async (p) => {
    await runAction(`refund-${p.id}`, async () => {
      const res = await fetch(`${API_BASE}/api/whatsapp/payments/${encodeURIComponent(p.id)}/refund`, {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json', 'x-tenant-id': tenantId },
        body: JSON.stringify({ reason: 'Refunded by merchant via UPI Review' }),
      });
      const json = await res.json();
      if (!res.ok || !json.status) throw new Error(json.error || 'Refund failed');
      setFeedback?.({ type: 'success', text: `Refunded payment ${p.id} and notified customer.` });
      await loadPayments();
    });
  };

  const handleSavePaymentRules = async (e) => {
    e.preventDefault();
    await runAction('save-payment-rules', async () => {
      const payload = {
        paymentAutoConfirm: autoConfirm,
        paymentExpiryMinutes: Number(expiryMinutes) || 30,
        paymentDeliveryText: deliveryText,
      };
      if (bankSmsSecret.trim()) {
        payload.bankSmsSecret = bankSmsSecret.trim();
      }
      const res = await fetch(`${API_BASE}/api/whatsapp/ai-config`, {
        method: 'PUT',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json', 'x-tenant-id': tenantId },
        body: JSON.stringify(payload),
      });
      const json = await res.json();
      if (!res.ok || !json.status) throw new Error(json.error || 'Failed to save payment automation rules');
      if (bankSmsSecret.trim()) {
        setHasBankSmsSecret(true);
        setBankSmsSecret('');
      }
      setFeedback?.({ type: 'success', text: 'Saved Auto-Confirm, Expiry & Auto-Delivery settings.' });
    });
  };

  const handlePollNow = async () => {
    await runAction('poll-payments', async () => {
      const res = await fetch(`${API_BASE}/api/whatsapp/payments/poll-now`, {
        method: 'POST',
        credentials: 'include',
        headers: { 'x-tenant-id': tenantId },
      });
      const json = await res.json();
      if (!res.ok || !json.status) throw new Error(json.error || 'Sync failed');
      const d = json.data || {};
      setFeedback?.({
        type: 'success',
        text: `Synced ZapUPI (${d.zapVerified || 0} confirmed), sent ${d.remindersSent || 0} reminders, expired ${d.expiredCount || 0}.`,
      });
      await loadPayments();
    });
  };

  const handleExportCsv = async () => {
    const res = await fetch(`${API_BASE}/api/whatsapp/payments/export.csv`, {
      credentials: 'include',
      headers: { 'x-tenant-id': tenantId },
    });
    const csv = await res.text();
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([csv], { type: 'text/csv' }));
    a.download = `payments-${tenantId}.csv`;
    a.click();
  };

  return (
    <div className="stack">
      <section className="card">
        <div className="card-header">
          <div>
            <h3>MobiKwik History Auto-Verifier</h3>
            <p className="muted">Login to MobiKwik via Mobile + OTP to extract credit UTRs from history and auto-match user payments.</p>
          </div>
          <span className={`badge ${mkStatus?.connected ? 'badge-success' : 'badge-neutral'}`}>
            {mkStatus?.connected ? `Connected (+91 ${mkStatus.phone || 'linked'})` : 'Not Connected'}
          </span>
        </div>

        {!mkStatus?.connected ? (
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(240px, 1fr))', gap: 12, marginTop: 12 }}>
            <div>
              <label className="label">MobiKwik Mobile Number (10 digits)</label>
              <div style={{ display: 'flex', gap: 8 }}>
                <input value={mkPhone} onChange={(e) => setMkPhone(e.target.value)} placeholder="9876543210" />
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  disabled={busyAction !== null}
                  onClick={() =>
                    runAction('mk-send-otp', async () => {
                      const r = await fetch(`${API_BASE}/api/whatsapp/payments/mobikwik/send-otp`, {
                        method: 'POST',
                        credentials: 'include',
                        headers: { 'Content-Type': 'application/json', 'x-tenant-id': tenantId },
                        body: JSON.stringify({ phone: mkPhone }),
                      });
                      const j = await r.json();
                      if (!r.ok || !j.status) throw new Error(j.error || 'OTP send failed');
                      setMkOtpRef(j.data?.otpRef || '');
                      setFeedback?.({ type: 'success', text: j.data?.message || 'MobiKwik OTP sent.' });
                    })
                  }
                >
                  Send OTP
                </button>
              </div>
            </div>

            <div>
              <label className="label">Enter MobiKwik OTP</label>
              <div style={{ display: 'flex', gap: 8 }}>
                <input value={mkOtp} onChange={(e) => setMkOtp(e.target.value)} placeholder="6-digit OTP" />
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  disabled={busyAction !== null}
                  onClick={() =>
                    runAction('mk-verify-otp', async () => {
                      const r = await fetch(`${API_BASE}/api/whatsapp/payments/mobikwik/verify-otp`, {
                        method: 'POST',
                        credentials: 'include',
                        headers: { 'Content-Type': 'application/json', 'x-tenant-id': tenantId },
                        body: JSON.stringify({ phone: mkPhone, otp: mkOtp, otpRef: mkOtpRef }),
                      });
                      const j = await r.json();
                      if (!r.ok || !j.status) throw new Error(j.error || 'OTP verify failed');
                      setMkOtp('');
                      setFeedback?.({ type: 'success', text: 'MobiKwik connected!' });
                      await loadPayments();
                    })
                  }
                >
                  Verify OTP
                </button>
              </div>
            </div>
          </div>
        ) : (
          <>
          <div style={{ display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap', marginTop: 12 }}>
            <button
              type="button"
              className="btn btn-primary btn-sm"
              disabled={busyAction !== null}
              onClick={() =>
                runAction('mk-sync', async () => {
                  const r = await fetch(`${API_BASE}/api/whatsapp/payments/mobikwik/sync`, {
                    method: 'POST',
                    credentials: 'include',
                    headers: { 'x-tenant-id': tenantId },
                  });
                  const j = await r.json();
                  if (!r.ok || !j.status) throw new Error(j.error || 'MobiKwik sync failed');
                  setFeedback?.({
                    type: 'success',
                    text: `MobiKwik synced ${j.data?.historyCount || 0} credits, auto-verified ${j.data?.matchedCount || 0} payments.`,
                  });
                  await loadPayments();
                })
              }
            >
              {busyAction === 'mk-sync' ? 'Syncing History...' : 'Sync MobiKwik History & Match UTRs'}
            </button>
            <button
              type="button"
              className="btn btn-danger btn-sm"
              disabled={busyAction !== null}
              onClick={() =>
                runAction('mk-disconnect', async () => {
                  await fetch(`${API_BASE}/api/whatsapp/payments/mobikwik/session`, {
                    method: 'DELETE',
                    credentials: 'include',
                    headers: { 'x-tenant-id': tenantId },
                  });
                  setFeedback?.({ type: 'info', text: 'Disconnected MobiKwik.' });
                  await loadPayments();
                })
              }
            >
              Disconnect
            </button>
            <span className="muted" style={{ fontSize: 12 }}>
              Extracted UTRs cached: {mkStatus.recentCreditCount || 0} · History rows: {(mkStatus.recentHistory || []).length}
              {mkStatus.lastSyncAt ? ` · Last sync: ${new Date(mkStatus.lastSyncAt).toLocaleTimeString()}` : ''}
            </span>
          </div>

          <div className="subpanel" style={{ marginTop: 12 }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 10, flexWrap: 'wrap', marginBottom: 10 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                <strong>Live MobiKwik History Viewer</strong>
                <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12 }}>
                  <input type="checkbox" checked={mkLiveAuto} onChange={(e) => setMkLiveAuto(e.target.checked)} />
                  <span>Live Auto-Sync (20s)</span>
                </label>
              </div>
              <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
                {[
                  { id: 'all', label: 'All' },
                  { id: 'credit', label: 'Credits' },
                  { id: 'utr', label: '12-Digit UTRs' },
                  { id: 'debit', label: 'Debits' },
                ].map((f) => (
                  <button
                    key={f.id}
                    type="button"
                    className={`chip ${mkHistFilter === f.id ? 'chip-active' : ''}`}
                    onClick={() => setMkHistFilter(f.id)}
                  >
                    {f.label}
                  </button>
                ))}
                <input
                  value={mkHistSearch}
                  onChange={(e) => setMkHistSearch(e.target.value)}
                  placeholder="Search UTR / amount / text..."
                  style={{ width: 190, padding: '4px 8px', fontSize: 12 }}
                />
              </div>
            </div>

            {(() => {
              const rows = (mkStatus.recentHistory?.length ? mkStatus.recentHistory : mkStatus.recentCredits) || [];
              const q = mkHistSearch.trim().toLowerCase();
              const filtered = rows.filter((c) => {
                if (mkHistFilter === 'credit' && c.mode === 'debit') return false;
                if (mkHistFilter === 'debit' && c.mode !== 'debit') return false;
                if (mkHistFilter === 'utr' && !/^\d{12}$/.test(String(c.utr || ''))) return false;
                if (!q) return true;
                return (
                  String(c.utr || '').toLowerCase().includes(q) ||
                  String(c.transactionId || '').toLowerCase().includes(q) ||
                  String(c.amount ?? '').includes(q) ||
                  String(c.raw || '').toLowerCase().includes(q)
                );
              });

              if (filtered.length === 0) {
                return mkStatus.lastRawPreview ? (
                  <div style={{ fontSize: 12 }}>
                    <strong>MobiKwik Raw Response Preview (0 rows parsed):</strong>
                    <pre style={{ marginTop: 6, whiteSpace: 'pre-wrap', wordBreak: 'break-all', fontSize: 11 }}>{mkStatus.lastRawPreview}</pre>
                  </div>
                ) : (
                  <p className="muted" style={{ margin: 0, fontSize: 12.5 }}>
                    No MobiKwik transactions match this filter yet. Click <b>Sync MobiKwik History &amp; Match UTRs</b>.
                  </p>
                );
              }

              return (
                <div style={{ maxHeight: 360, overflowY: 'auto', overflowX: 'auto' }}>
                  <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 12.5 }}>
                    <thead>
                      <tr style={{ textAlign: 'left', borderBottom: '1px solid var(--border, #2a3441)' }}>
                        <th style={{ padding: '6px 8px' }}>UTR / Txn ID</th>
                        <th style={{ padding: '6px 8px' }}>Type</th>
                        <th style={{ padding: '6px 8px' }}>Amount</th>
                        <th style={{ padding: '6px 8px' }}>Date</th>
                        <th style={{ padding: '6px 8px' }}>Status</th>
                        <th style={{ padding: '6px 8px' }}>Description</th>
                      </tr>
                    </thead>
                    <tbody>
                      {filtered.map((c, idx) => (
                        <tr key={`${c.utr || c.transactionId}-${idx}`} style={{ borderBottom: '1px solid rgba(255,255,255,0.06)' }}>
                          <td style={{ padding: '6px 8px' }}>
                            <code>{c.utr || c.transactionId || '—'}</code>
                            {/^\d{12}$/.test(String(c.utr || '')) && (
                              <span className="badge badge-success" style={{ marginLeft: 6, fontSize: 10 }}>UTR</span>
                            )}
                          </td>
                          <td style={{ padding: '6px 8px' }}>
                            <span className={`badge ${c.mode === 'debit' ? 'badge-warn' : 'badge-info'}`}>
                              {String(c.mode || 'credit').toUpperCase()}
                            </span>
                          </td>
                          <td style={{ padding: '6px 8px' }}>{c.amount !== null ? `₹${c.amount}` : '—'}</td>
                          <td style={{ padding: '6px 8px' }}>{c.date ? new Date(c.date).toLocaleString() : '—'}</td>
                          <td style={{ padding: '6px 8px' }}><span className="badge badge-success">{c.status || 'success'}</span></td>
                          <td style={{ padding: '6px 8px', maxWidth: 280, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{c.raw || '—'}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              );
            })()}
            {Array.isArray(mkStatus.lastEndpointDebug) && mkStatus.lastEndpointDebug.length > 0 && (mkStatus.recentCreditCount || 0) === 0 && (
              <details style={{ marginTop: 10, fontSize: 11.5 }}>
                <summary style={{ cursor: 'pointer', color: 'var(--muted)' }}>MobiKwik Endpoint Diagnostics (0 UTRs extracted)</summary>
                <pre style={{ marginTop: 6, whiteSpace: 'pre-wrap', wordBreak: 'break-all' }}>
                  {JSON.stringify(mkStatus.lastEndpointDebug, null, 2)}
                </pre>
              </details>
            )}
          </div>
          </>
        )}
      </section>

      {ledger && (
        <section className="card">
          <div className="card-header">
            <h3>Revenue Ledger &amp; Settlement Summary</h3>
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              <button type="button" className="btn btn-secondary btn-sm" disabled={busyAction !== null} onClick={handlePollNow}>
                {busyAction === 'poll-payments' ? 'Syncing...' : 'Sync ZapUPI & Expiries'}
              </button>
              <button type="button" className="btn btn-secondary btn-sm" onClick={handleExportCsv}>
                Export CSV
              </button>
            </div>
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))', gap: 10, marginTop: 12 }}>
            <div className="subpanel"><strong>₹{ledger.totalRevenue}</strong><div className="muted">Total Revenue ({ledger.verifiedCount} paid)</div></div>
            <div className="subpanel"><strong>₹{ledger.todayRevenue}</strong><div className="muted">Today</div></div>
            <div className="subpanel"><strong>₹{ledger.monthRevenue}</strong><div className="muted">This Month</div></div>
            <div className="subpanel"><strong>₹{ledger.manualFeesCollected}</strong><div className="muted">2% Manual Fees</div></div>
            <div className="subpanel"><strong>₹{ledger.refundedTotal}</strong><div className="muted">Refunded ({ledger.refundedCount})</div></div>
          </div>
        </section>
      )}

      <section className="card">
        <div className="card-header">
          <div>
            <h3>Auto-Confirm, Expiry &amp; Auto-Delivery</h3>
            <p className="muted">Automatically send a stamped PAID PDF receipt + fulfillment message upon verification.</p>
          </div>
        </div>
        <form onSubmit={handleSavePaymentRules} style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: 12, marginTop: 12 }}>
          <label style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <input type="checkbox" checked={autoConfirm} onChange={(e) => setAutoConfirm(e.target.checked)} />
            <span>Auto-confirm safe manual UPI screenshots (non-edited, unique 12-digit UTR, valid amount)</span>
          </label>
          <div>
            <label className="label">Payment Link Expiry (minutes)</label>
            <input type="number" min="5" max="1440" value={expiryMinutes} onChange={(e) => setExpiryMinutes(e.target.value)} />
          </div>
          <div>
            <label className="label">Bank SMS Webhook Secret {hasBankSmsSecret ? '(Configured ✓)' : ''}</label>
            <input
              type="password"
              value={bankSmsSecret}
              onChange={(e) => setBankSmsSecret(e.target.value)}
              placeholder={hasBankSmsSecret ? 'Leave blank to keep secret' : 'Set secret for Tasker/MacroDroid SMS'}
            />
            <span className="muted" style={{ fontSize: 11 }}>
              Webhook: <code>{`${window.location.origin}/api/public/payments/bank-sms/${tenantId}`}</code>
            </span>
          </div>
          <div style={{ gridColumn: '1 / -1' }}>
            <label className="label">Auto-Delivery Fulfillment Message (sent on WhatsApp after PAID receipt)</label>
            <textarea
              rows={2}
              value={deliveryText}
              onChange={(e) => setDeliveryText(e.target.value)}
              placeholder="e.g. Here is your download/course link: https://... Thank you!"
            />
          </div>
          <div>
            <button type="submit" className="btn btn-primary btn-sm" disabled={busyAction !== null}>
              {busyAction === 'save-payment-rules' ? 'Saving...' : 'Save Payment Automation'}
            </button>
          </div>
        </form>
      </section>

      <section className="card">
        <div className="card-header">
          <div>
            <h2>UPI Payment Review &amp; Verification</h2>
            <p className="muted">
              Review incoming 12-digit UTRs and AI-checked payment screenshots, flag tampered proofs, and approve or reject manual (+2% fee) UPI payments directly from the site.
            </p>
          </div>
          <button type="button" className="btn btn-secondary btn-sm" onClick={loadPayments} disabled={loading}>
            {loading ? 'Refreshing...' : 'Refresh'}
          </button>
        </div>

        <div className="ai-grid" style={{ marginTop: 14 }}>
          <div className="subpanel">
            <span className="label">Verified Total</span>
            <strong style={{ fontSize: 20 }}>₹{verifiedTotal.toFixed(2)}</strong>
          </div>
          <div className="subpanel">
            <span className="label">Awaiting Approval</span>
            <strong style={{ fontSize: 20 }}>{awaitingCount}</strong>
          </div>
          <div className="subpanel">
            <span className="label">Fraud Flagged</span>
            <strong style={{ fontSize: 20, color: fraudCount > 0 ? '#dc2626' : undefined }}>{fraudCount}</strong>
          </div>
          <div className="subpanel">
            <span className="label">Pending UTR</span>
            <strong style={{ fontSize: 20 }}>{pendingCount}</strong>
          </div>
        </div>
      </section>

      <section className="card">
        <h3>Send PDF Bill + Payment QR</h3>
        <p className="muted">Sends the itemized PDF Bill first, followed by the UPI QR + payment link (including +2% manual review fee).</p>
        <form className="ai-grid" style={{ marginTop: 10, alignItems: 'end' }} onSubmit={handleSendBillAndQr}>
          <div>
            <label className="label">Customer WhatsApp Number *</label>
            <input
              type="text"
              value={phone}
              onChange={(e) => setPhone(e.target.value)}
              placeholder="e.g. 919876543210"
            />
          </div>
          <div>
            <label className="label">Base Amount (INR)</label>
            <input
              type="text"
              value={amount}
              onChange={(e) => setAmount(e.target.value)}
              placeholder="499"
            />
          </div>
          <div>
            <label className="label">Item / Note</label>
            <input
              type="text"
              value={note}
              onChange={(e) => setNote(e.target.value)}
              placeholder="Order Payment"
            />
          </div>
          <div>
            <button type="submit" className="btn btn-primary" disabled={busyAction !== null}>
              {busyAction === 'send-upi-bill' ? 'Sending...' : 'Send Bill + QR'}
            </button>
          </div>
        </form>
      </section>

      <section className="card">
        <h3>Verify UPI Screenshot &amp; Match ZapUPI UTR</h3>
        <p className="muted">
          Upload a customer&apos;s UPI payment screenshot to extract the 12-digit UTR with Vision AI, detect Photoshop/AI edits, and cross-verify against ZapUPI.
        </p>
        <form
          className="ai-grid"
          style={{ marginTop: 10, alignItems: 'end' }}
          onSubmit={async (e) => {
            e.preventDefault();
            if (!verifyFile) {
              setFeedback?.({ type: 'error', text: 'Choose a UPI payment screenshot image first.' });
              return;
            }
            await runAction('verify-screenshot', async () => {
              const dataBase64 = await new Promise((resolve, reject) => {
                const reader = new FileReader();
                reader.onload = () => resolve(reader.result);
                reader.onerror = () => reject(new Error('Failed to read image'));
                reader.readAsDataURL(verifyFile);
              });
              const res = await fetch(`${API_BASE}/api/whatsapp/payments/verify-screenshot`, {
                method: 'POST',
                credentials: 'include',
                headers: { 'Content-Type': 'application/json', 'x-tenant-id': tenantId },
                body: JSON.stringify({
                  paymentId: verifyTargetId || '',
                  orderId: verifyTargetId || '',
                  mimeType: verifyFile.type || 'image/jpeg',
                  dataBase64,
                }),
              });
              const json = await res.json();
              if (!res.ok || !json.status) throw new Error(json.error || 'Screenshot verification failed');
              setVerifyResult(json.data);
              setFeedback?.({
                type: json.data.verified ? 'success' : json.data.flaggedFraud ? 'error' : 'info',
                text: json.data.message || 'Screenshot analyzed.',
              });
              await loadPayments();
            });
          }}
        >
          <div>
            <label className="label">Match Against Payment / Order (optional)</label>
            <select value={verifyTargetId} onChange={(e) => setVerifyTargetId(e.target.value)}>
              <option value="">Auto / Latest Manual Proof</option>
              {payments
                .filter((p) => p.status !== 'verified')
                .map((p) => (
                  <option key={p.id} value={p.orderId || p.id}>
                    {p.orderId || p.id} · ₹{p.manualTotal || p.baseAmount} (+{p.jid?.split('@')[0]})
                  </option>
                ))}
            </select>
          </div>
          <div>
            <label className="label">Payment Screenshot (PNG / JPG / WEBP)</label>
            <input
              type="file"
              accept="image/png,image/jpeg,image/webp"
              onChange={(e) => setVerifyFile(e.target.files?.[0] || null)}
            />
          </div>
          <div>
            <button type="submit" className="btn btn-primary" disabled={busyAction !== null}>
              {busyAction === 'verify-screenshot' ? 'Analyzing...' : 'Extract UTR & Verify'}
            </button>
          </div>
        </form>

        {verifyResult && (
          <div className="subpanel" style={{ marginTop: 12 }}>
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
              {verifyResult.verified ? (
                <span className="badge badge-success">✓ Verified</span>
              ) : verifyResult.flaggedFraud ? (
                <span className="badge badge-danger">🚨 Fraud / Edited Detected</span>
              ) : (
                <span className="badge badge-warn">⏳ {verifyResult.awaitingApproval ? 'Awaiting Approval' : 'Mismatch'}</span>
              )}
              {verifyResult.zapUpiCheck && (
                <span className={`badge ${verifyResult.zapUpiCheck.utrMatched ? 'badge-success' : 'badge-warn'}`}>
                  ZapUPI: {verifyResult.zapUpiCheck.status} (UTR {verifyResult.zapUpiCheck.utr || 'N/A'})
                </span>
              )}
              {typeof verifyResult.riskScore === 'number' && (
                <span className={`badge ${verifyResult.riskLevel === 'critical' || verifyResult.riskLevel === 'high' ? 'badge-danger' : verifyResult.riskLevel === 'medium' ? 'badge-warn' : 'badge-success'}`}>
                  Risk: {verifyResult.riskScore}/100 ({String(verifyResult.riskLevel || 'low').toUpperCase()})
                </span>
              )}
              {verifyResult.bankSmsMatched && (
                <span className="badge badge-success">🏦 Bank SMS Matched</span>
              )}
            </div>
            <p className="muted" style={{ marginTop: 6 }}>
              Extracted UTR: <code>{verifyResult.extracted?.utr || 'Not found'}</code> · Amount: ₹{verifyResult.extracted?.amount || '?'} · Status: {verifyResult.extracted?.statusText || '?'} · UPI: {verifyResult.extracted?.upiId || '?'}
            </p>
            <p style={{ margin: '4px 0 0', fontSize: 13 }}>{verifyResult.message}</p>
          </div>
        )}
      </section>

      <section className="card">
        <div className="card-header">
          <h3>Payment Ledger ({visiblePayments.length})</h3>
          <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
            {FILTERS.map((f) => (
              <button
                key={f.id}
                type="button"
                className={`chip ${filter === f.id ? 'chip-active' : ''}`}
                onClick={() => setFilter(f.id)}
              >
                {f.label}
              </button>
            ))}
          </div>
        </div>

        {visiblePayments.length === 0 ? (
          <p className="muted" style={{ marginTop: 12 }}>
            No payments in this category yet.
          </p>
        ) : (
          <div className="stack" style={{ marginTop: 12 }}>
            {visiblePayments.map((p) => (
              <div
                key={p.id}
                className="card"
                style={{ padding: 12, display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}
              >
                <div>
                  <strong>₹{p.manualTotal || p.amount}</strong>{' '}
                  <span className="muted">(Base ₹{p.baseAmount || p.amount} + 2% fee ₹{p.manualFee || '0'})</span>{' '}
                  <span className="badge badge-neutral">{p.mode === 'test' ? '🧪 Test' : '🟢 Live'}</span>
                  {typeof p.riskScore === 'number' && (
                    <span
                      className={`badge ${p.riskLevel === 'critical' || p.riskLevel === 'high' ? 'badge-danger' : p.riskLevel === 'medium' ? 'badge-warn' : 'badge-success'}`}
                      style={{ marginLeft: 6 }}
                    >
                      Risk {p.riskScore}/100
                    </span>
                  )}
                  {p.bankSmsMatched && (
                    <span className="badge badge-success" style={{ marginLeft: 6 }}>🏦 Bank SMS</span>
                  )}
                  {p.mobikwikMatched && (
                    <span className="badge badge-info" style={{ marginLeft: 6 }}>🟣 MobiKwik</span>
                  )}
                  <div className="muted" style={{ marginTop: 4 }}>
                    ID: <code>{p.id}</code> · Customer: +{p.jid?.split('@')[0]} · Note: {p.note}
                    {p.utr ? ` · UTR: ${p.utr}` : ''}
                  </div>
                  {p.fraudReason && (
                    <div style={{ color: '#dc2626', fontSize: 12.5, marginTop: 4 }}>
                      ⚠ {p.fraudReason}
                    </div>
                  )}
                </div>

                <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                  {p.status === 'verified' ? (
                    <>
                      <span className="badge badge-success">✓ Verified</span>
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        disabled={busyAction !== null}
                        onClick={() => handleRefund(p)}
                      >
                        Refund
                      </button>
                    </>
                  ) : p.status === 'refunded' ? (
                    <span className="badge badge-warn">↩ Refunded</span>
                  ) : p.status === 'expired' ? (
                    <span className="badge badge-neutral">⌛ Expired</span>
                  ) : p.status === 'flagged_fraud' ? (
                    <span className="badge badge-danger">🚨 Fraud Flagged</span>
                  ) : p.status === 'rejected' ? (
                    <span className="badge badge-danger">✕ Rejected</span>
                  ) : p.status === 'awaiting_approval' ? (
                    <span className="badge badge-info">⏳ Awaiting Approval</span>
                  ) : (
                    <span className="badge badge-warn">⏳ Pending UTR</span>
                  )}

                  {(p.status === 'awaiting_approval' || p.status === 'pending' || p.status === 'flagged_fraud') && (
                    <>
                      <button
                        type="button"
                        className="btn btn-primary btn-sm"
                        disabled={busyAction !== null}
                        onClick={() => handleApprove(p)}
                      >
                        Approve
                      </button>
                      <button
                        type="button"
                        className="btn btn-danger btn-sm"
                        disabled={busyAction !== null}
                        onClick={() => handleReject(p)}
                      >
                        Reject
                      </button>
                    </>
                  )}
                </div>
              </div>
            ))}
          </div>
        )}
      </section>
    </div>
  );
}
