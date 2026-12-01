import { useEffect, useState } from 'react';

export default function PlansPanel({ user, fetchPlans, requestPlanUpgrade, onClose }) {
  const [plans, setPlans] = useState([]);
  const [note, setNote] = useState('');
  const [busyId, setBusyId] = useState(null);
  const [message, setMessage] = useState(null);
  const [error, setError] = useState(null);

  useEffect(() => {
    fetchPlans()
      .then((list) => setPlans(Array.isArray(list) ? list : []))
      .catch((err) => setError(err.message));
  }, [fetchPlans]);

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

      {user?.role !== 'admin' && (
        <div style={{ marginBottom: 12 }}>
          <label className="label">Optional Payment Ref / Contact Note for Admin Approval</label>
          <input
            type="text"
            value={note}
            onChange={(e) => setNote(e.target.value)}
            placeholder="e.g. UPI Ref 123456 or +91 9876543210"
          />
        </div>
      )}

      <div className="plans-grid">
        {plans.map((p) => {
          const isCurrent = user?.planId === p.id;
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
                    <strong>₹{p.priceInr}</strong>{' '}
                    <span className="muted">
                      / {p.billingCycle === 'weekly' ? 'week' : 'month'} (${p.priceUsd})
                    </span>
                  </>
                )}
              </div>
              <ul className="plan-features">
                {(p.features || []).map((f, i) => (
                  <li key={i}>✓ {f}</li>
                ))}
              </ul>
              {user?.role !== 'admin' && p.id !== 'free' && (
                <button
                  type="button"
                  className={`btn btn-sm ${isCurrent ? 'btn-secondary' : 'btn-primary'}`}
                  disabled={busyId === p.id}
                  onClick={() => handleRequest(p.id)}
                >
                  {busyId === p.id
                    ? 'Sending...'
                    : isCurrent
                    ? `Renew ${p.billingCycle}`
                    : `Request ${p.name}`}
                </button>
              )}
              {isCurrent && p.id === 'free' && (
                <span className="muted" style={{ fontSize: 12 }}>Active Base Tier</span>
              )}
            </div>
          );
        })}
      </div>
    </section>
  );
}
