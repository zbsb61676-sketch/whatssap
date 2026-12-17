import { useEffect, useState } from 'react';
import { trackAdEvent } from './analytics.js';

export default function PlansPanel({
  user,
  zapUpiEnabled = false,
  fetchPlans,
  fetchBillingOrders,
  requestPlanUpgrade,
  createZapUpiOrder,
  checkZapUpiOrder,
  changePassword,
  onClose,
}) {
  const isAdmin = user?.role === 'admin';
  const [plans, setPlans] = useState([]);
  const [orders, setOrders] = useState([]);
  const [mobile, setMobile] = useState('');
  const [couponInput, setCouponInput] = useState('');
  const [appliedCoupon, setAppliedCoupon] = useState(null);
  const [note, setNote] = useState('');
  const [activeOrder, setActiveOrder] = useState(null);
  const [busyId, setBusyId] = useState(null);
  const [message, setMessage] = useState(null);
  const [error, setError] = useState(null);
  const [currPass, setCurrPass] = useState('');
  const [nextPass, setNextPass] = useState('');

  useEffect(() => {
    fetchPlans()
      .then((list) => setPlans(Array.isArray(list) ? list : []))
      .catch((err) => setError(err.message));
    if (isAdmin && fetchBillingOrders) {
      fetchBillingOrders()
        .then((list) => setOrders(Array.isArray(list) ? list : []))
        .catch(() => {});
    }
  }, [fetchPlans, fetchBillingOrders, isAdmin]);

  // Auto-check order status if user returned from ZapUPI checkout (?order_id=...)
  useEffect(() => {
    if (typeof window === 'undefined' || !checkZapUpiOrder) return;
    const params = new URLSearchParams(window.location.search);
    const returnedOrderId = params.get('order_id');
    if (returnedOrderId) {
      checkZapUpiOrder(returnedOrderId)
        .then((res) => {
          setActiveOrder(res.order);
          if (res.order?.status === 'paid') {
            trackAdEvent('Purchase', {
              value: res.order.paidAmount ?? res.order.expectedAmountInr,
              currency: 'INR',
              transaction_id: res.order.orderId,
            });
            setMessage(`Payment confirmed! ${res.order.planName} is now active.`);
          }
        })
        .catch(() => {});
    }
  }, [checkZapUpiOrder]);

  const handleZapPay = async (planId) => {
    setBusyId(`zap-${planId}`);
    setError(null);
    setMessage(null);
    try {
      const order = await createZapUpiOrder({
        planId,
        customerMobile: mobile,
        ...(appliedCoupon?.code ? { couponCode: appliedCoupon.code } : {}),
      });
      setActiveOrder(order);
      trackAdEvent('InitiateCheckout', {
        value: order.amountInr,
        currency: 'INR',
        content_name: order.planName,
      });
      if (order.paymentUrl) {
        window.open(order.paymentUrl, '_blank', 'noopener,noreferrer');
      }
      setMessage(
        `ZapUPI order ${order.orderId} created (${order.environment} mode). Complete payment in the opened tab, then click "Verify Payment".`
      );
    } catch (err) {
      setError(err.message);
    } finally {
      setBusyId(null);
    }
  };

  const handleVerifyOrder = async () => {
    if (!activeOrder?.orderId) return;
    setBusyId('verify-order');
    setError(null);
    try {
      const res = await checkZapUpiOrder(activeOrder.orderId);
      setActiveOrder(res.order);
      if (res.order?.status === 'paid') {
        trackAdEvent('Purchase', {
          value: res.order.paidAmount ?? res.order.expectedAmountInr,
          currency: 'INR',
          transaction_id: res.order.orderId,
        });
        setMessage(`Payment verified! ${res.order.planName} is active now.`);
      } else {
        setMessage(`Order ${res.order.orderId} is currently "${res.order.status}". Waiting for ZapUPI confirmation.`);
      }
    } catch (err) {
      setError(err.message);
    } finally {
      setBusyId(null);
    }
  };

  const handleRequest = async (planId) => {
    setBusyId(planId);
    setError(null);
    setMessage(null);
    try {
      const res = await requestPlanUpgrade({ planId, note });
      setNote('');
      setMessage(`Upgrade request sent for ${res.planRequest.planName}! Admin will activate it shortly.`);
    } catch (err) {
      setError(err.message);
    } finally {
      setBusyId(null);
    }
  };

  const expiresText = user?.planExpiresAt
    ? new Date(user.planExpiresAt).toLocaleDateString()
    : null;

  return (
    <section className="card plans-panel">
      <div className="card-header">
        <div>
          <span className="eyebrow">Public User Plans · Weekly &amp; Monthly</span>
          <h2>
            Current Plan: {user?.planName || 'Free Starter'}{' '}
            {expiresText ? <span className="muted">(Expires {expiresText})</span> : null}
          </h2>
        </div>
        <button type="button" className="btn btn-secondary btn-sm" onClick={onClose}>
          Close
        </button>
      </div>

      {user?.planRequest && (
        <div className="alert alert-success">
          Pending upgrade request: <strong>{user.planRequest.planName}</strong> ({user.planRequest.billingCycle}) — requested{' '}
          {new Date(user.planRequest.requestedAt).toLocaleString()}
        </div>
      )}
      {error && <div className="alert alert-error">{error}</div>}
      {message && <div className="alert alert-success">{message}</div>}

      {activeOrder && activeOrder.status !== 'paid' && (
        <div className="digest-item" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
          <span>
            Order <code>{activeOrder.orderId}</code> · ₹{activeOrder.amountInr ?? activeOrder.expectedAmountInr} ·{' '}
            <strong>{activeOrder.status || 'pending'}</strong>
          </span>
          <div className="btn-row">
            {activeOrder.paymentUrl && (
              <a className="btn btn-secondary btn-sm" href={activeOrder.paymentUrl} target="_blank" rel="noreferrer">
                Open Pay Page
              </a>
            )}
            <button
              type="button"
              className="btn btn-primary btn-sm"
              disabled={busyId === 'verify-order'}
              onClick={handleVerifyOrder}
            >
              {busyId === 'verify-order' ? 'Checking...' : 'Verify Payment'}
            </button>
          </div>
        </div>
      )}

      {user?.role !== 'admin' && zapUpiEnabled && (
        <div className="split-inputs" style={{ marginBottom: 12 }}>
          <div>
            <label className="label">UPI Mobile (optional, 10 digits)</label>
            <input
              type="tel"
              value={mobile}
              onChange={(e) => setMobile(e.target.value)}
              placeholder="9876543210"
            />
          </div>
          <div>
            <label className="label">Promo / Coupon Code</label>
            <div className="row" style={{ gap: 6 }}>
              <input
                type="text"
                value={couponInput}
                onChange={(e) => setCouponInput(e.target.value.toUpperCase())}
                placeholder="e.g. LAUNCH20"
              />
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={async () => {
                  setError(null);
                  setMessage(null);
                  try {
                    const r = await fetch('/api/billing/validate-coupon', {
                      method: 'POST',
                      credentials: 'include',
                      headers: { 'Content-Type': 'application/json' },
                      body: JSON.stringify({ code: couponInput, planId: 'starter_15d' }),
                    });
                    const j = await r.json();
                    if (!r.ok || j.status === false) throw new Error(j.error || 'Invalid coupon');
                    setAppliedCoupon(j.data);
                    setMessage(`Coupon ${j.data.code} applied: ${j.data.discountPercent}% OFF!`);
                  } catch (err) {
                    setAppliedCoupon(null);
                    setError(err.message);
                  }
                }}
              >
                Apply
              </button>
            </div>
          </div>
        </div>
      )}

      {user?.trialActive && (
        <div className="alert alert-success" style={{ marginBottom: 12 }}>
          <span>
            <strong>24-Hour Free Trial Active</strong> — Test AI replies now, then upgrade from ₹79 before{' '}
            {new Date(user.trialExpiresAt).toLocaleString()}.
          </span>
        </div>
      )}

      <div className="plans-grid">
        {plans.map((p) => {
          const isCurrent = user?.planId === p.id;
          const discountedInr =
            appliedCoupon && p.priceInr > 0
              ? Math.max(1, p.priceInr - Math.floor((p.priceInr * appliedCoupon.discountPercent) / 100))
              : p.priceInr;
          return (
            <div key={p.id} className={`plan-card ${isCurrent ? 'plan-card-active' : ''}`}>
              <div className="plan-card-top">
                <strong>{p.name}</strong>
                <span className="mini-pill mini-polite">{p.badge}</span>
              </div>
              <div className="plan-price">
                {p.priceInr === 0 ? (
                  <strong>Free</strong>
                ) : (
                  <>
                    <strong>₹{discountedInr}</strong>{' '}
                    {appliedCoupon && discountedInr < p.priceInr && (
                      <span className="muted" style={{ textDecoration: 'line-through', fontSize: 13 }}>
                        ₹{p.priceInr}
                      </span>
                    )}{' '}
                    <span className="muted">
                      / {p.billingCycle === 'weekly' ? 'week' : p.billingCycle === 'monthly' ? 'month' : p.billingCycle} (${p.priceUsd})
                    </span>
                  </>
                )}
              </div>
              {p.audience && (
                <p className="muted" style={{ fontSize: 12, margin: '4px 0 8px' }}>
                  Best for: {p.audience}
                </p>
              )}
              <ul className="plan-features">
                {(p.features || []).map((f, i) => (
                  <li key={i}>✓ {f}</li>
                ))}
              </ul>
              {user?.role !== 'admin' && p.id !== 'free' && (
                <div className="btn-row">
                  {zapUpiEnabled ? (
                    <button
                      type="button"
                      className="btn btn-primary btn-sm"
                      disabled={busyId === `zap-${p.id}`}
                      onClick={() => handleZapPay(p.id)}
                    >
                      {busyId === `zap-${p.id}` ? 'Opening...' : `Pay ₹${discountedInr} (ZapUPI)`}
                    </button>
                  ) : (
                    <span className="muted" style={{ fontSize: 12 }}>Online payment unavailable</span>
                  )}
                </div>
              )}
              {isCurrent && p.id === 'free' && (
                <span className="muted" style={{ fontSize: 12 }}>Active Base Tier</span>
              )}
            </div>
          );
        })}
      </div>

      {user?.username && (
        <div className="security-box" style={{ marginTop: 14 }}>
          <h3>Refer &amp; Earn +7 Free Days &amp; Bonus AI Messages</h3>
          <p className="muted" style={{ fontSize: 12.5, margin: '4px 0 8px' }}>
            Share your invite link. When a friend signs up, both of you get <strong>+7 free days</strong> plus{' '}
            <strong>+25 / +15 AI msgs/day</strong>! Referrals: <strong>{user.referralCount || 0}</strong> · Bonus days:{' '}
            <strong>+{user.referralBonusDays || 0}d</strong>
          </p>
          <div className="row">
            <input
              type="text"
              readOnly
              value={`${typeof window !== 'undefined' ? window.location.origin : 'https://www.whatsaapapiservice.in'}/?ref=${encodeURIComponent(user.username)}`}
            />
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={() => {
                const link = `${window.location.origin}/?ref=${encodeURIComponent(user.username)}`;
                navigator.clipboard?.writeText(link).catch(() => {});
                setMessage('Referral link copied! Share it with friends to earn +25 AI msgs/day.');
              }}
            >
              Copy Invite Link
            </button>
          </div>
        </div>
      )}

      {isAdmin && orders.length > 0 && (
        <div className="security-box">
          <h3>Billing History &amp; Receipts</h3>
          <div className="followup-list">
            {orders.slice(0, 8).map((o) => (
              <div key={o.orderId} className="followup-item">
                <span>
                  <strong>{o.planName || o.planId}</strong> · ₹{o.paidAmount ?? o.expectedAmountInr} ·{' '}
                  <code>{o.orderId}</code>
                  {o.utr ? ` · UTR ${o.utr}` : ''}
                </span>
                <div className="btn-row">
                  <span className={`mini-pill ${o.status === 'paid' ? 'mini-polite' : ''}`}>
                    {o.status}
                  </span>
                  {o.status === 'paid' && (
                    <a
                      href={`/api/billing/orders/${encodeURIComponent(o.orderId)}/invoice`}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="btn btn-secondary btn-sm"
                      style={{ textDecoration: 'none' }}
                    >
                      Invoice PDF
                    </a>
                  )}
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {changePassword && (
        <form
          className="security-box"
          onSubmit={async (e) => {
            e.preventDefault();
            setBusyId('password');
            setError(null);
            setMessage(null);
            try {
              await changePassword({ currentPassword: currPass, newPassword: nextPass });
              setCurrPass('');
              setNextPass('');
              setMessage('Password updated successfully.');
            } catch (err) {
              setError(err.message);
            } finally {
              setBusyId(null);
            }
          }}
        >
          <h3>Account Security · Change Password</h3>
          <div className="row">
            <input
              type="password"
              placeholder="Current password"
              value={currPass}
              onChange={(e) => setCurrPass(e.target.value)}
              required
            />
            <input
              type="password"
              placeholder="New password (min 6 chars)"
              value={nextPass}
              onChange={(e) => setNextPass(e.target.value)}
              required
              minLength={6}
            />
            <button type="submit" className="btn btn-secondary btn-sm" disabled={busyId === 'password'}>
              {busyId === 'password' ? 'Updating...' : 'Update Password'}
            </button>
          </div>
        </form>
      )}
    </section>
  );
}
