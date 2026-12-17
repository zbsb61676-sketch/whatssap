import { useCallback, useEffect, useState } from 'react';

export default function AdminPanel({
  fetchAdminUsers,
  adminCreateUser,
  adminUpdateUser,
  adminDeleteUser,
  adminUpdateSettings,
  fetchAdminAlerts,
  clearAdminAlerts,
  fetchAdminBilling,
  updateAdminBilling,
  onSelectTenant,
  onClose,
}) {
  const [data, setData] = useState(null);
  const [alertsData, setAlertsData] = useState({ alerts: [], runtime: null });
  const [billingData, setBillingData] = useState(null);
  const [zapKeyInput, setZapKeyInput] = useState('');
  const [zapIpInput, setZapIpInput] = useState('72.61.225.127');
  const [zapEnforceIp, setZapEnforceIp] = useState(true);
  const [metaPixelInput, setMetaPixelInput] = useState('');
  const [gaIdInput, setGaIdInput] = useState('');
  const [coupons, setCoupons] = useState([]);
  const [couponCodeInput, setCouponCodeInput] = useState('');
  const [couponPctInput, setCouponPctInput] = useState(20);
  const [couponMaxUsesInput, setCouponMaxUsesInput] = useState(100);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [notice, setNotice] = useState(null);
  const [busyId, setBusyId] = useState(null);

  const [newUsername, setNewUsername] = useState('');
  const [newDisplayName, setNewDisplayName] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [newPlanId, setNewPlanId] = useState('free');
  const [newMaxTenants, setNewMaxTenants] = useState(3);
  const [newDailyMsgCap, setNewDailyMsgCap] = useState(200);
  const [newDailyImgCap, setNewDailyImgCap] = useState(20);
  const [newAllowSharedKey, setNewAllowSharedKey] = useState(true);

  const [drafts, setDrafts] = useState({});

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [res, alertsRes, billRes, couponRes] = await Promise.all([
        fetchAdminUsers(),
        fetchAdminAlerts
          ? fetchAdminAlerts().catch(() => ({ alerts: [], runtime: null }))
          : Promise.resolve({ alerts: [], runtime: null }),
        fetchAdminBilling
          ? fetchAdminBilling().catch(() => null)
          : Promise.resolve(null),
        fetch('/api/admin/coupons', { credentials: 'include' })
          .then((r) => r.json())
          .catch(() => ({ data: [] })),
      ]);
      setCoupons(Array.isArray(couponRes?.data) ? couponRes.data : []);
      setData(res);
      setAlertsData(alertsRes || { alerts: [], runtime: null });
      if (billRes) {
        setBillingData(billRes);
        setZapIpInput(billRes.allowedIp || '72.61.225.127');
        setZapEnforceIp(billRes.enforceWebhookIp !== false);
      }
      const nextDrafts = {};
      for (const u of res.users || []) {
        nextDrafts[u.id] = {
          planId: u.planId || 'free',
          maxTenants: u.maxTenants,
          dailyMessageCap: u.dailyMessageCap,
          dailyImageCap: u.dailyImageCap,
          allowSharedAiKey: u.allowSharedAiKey,
          password: '',
        };
      }
      setDrafts(nextDrafts);
    } catch (err) {
      setError(err.message);
    } finally {
      setLoading(false);
    }
  }, [fetchAdminUsers, fetchAdminAlerts, fetchAdminBilling]);

  useEffect(() => {
    load();
  }, [load]);

  const runAdminAction = async (key, fn, okText) => {
    setBusyId(key);
    setError(null);
    setNotice(null);
    try {
      await fn();
      if (okText) setNotice(okText);
      await load();
    } catch (err) {
      setError(err.message);
    } finally {
      setBusyId(null);
    }
  };

  const handleCreateUser = async (e) => {
    e.preventDefault();
    await runAdminAction(
      'create-user',
      async () => {
        await adminCreateUser({
          username: newUsername,
          displayName: newDisplayName,
          password: newPassword,
          planId: newPlanId,
          maxTenants: Number(newMaxTenants),
          dailyMessageCap: Number(newDailyMsgCap),
          dailyImageCap: Number(newDailyImgCap),
          allowSharedAiKey: newAllowSharedKey,
        });
        setNewUsername('');
        setNewDisplayName('');
        setNewPassword('');
      },
      'Created user account and provisioned isolated workspace.'
    );
  };

  return (
    <section className="card admin-panel">
      <div className="card-header">
        <div>
          <span className="eyebrow">Administrator Console</span>
          <h2>Multi-User Fleet, Plans, Quotas &amp; Health Alerts</h2>
        </div>
        <div className="btn-row">
          <button type="button" className="btn btn-secondary btn-sm" onClick={load} disabled={loading}>
            Refresh
          </button>
          <button type="button" className="btn btn-secondary btn-sm" onClick={onClose}>
            Close
          </button>
        </div>
      </div>

      {error && <div className="alert alert-error">{error}</div>}
      {notice && <div className="alert alert-success">{notice}</div>}

      {data && (
        <>
          <div className="stats-grid">
            <div className="stat-tile">
              <span className="stat-label">Total Accounts</span>
              <strong className="stat-value">{data.users?.length ?? 0}</strong>
            </div>
            <div className="stat-tile">
              <span className="stat-label">Connected WhatsApp / Max</span>
              <strong className="stat-value">
                {data.activeSessions ?? 0} / {data.maxActiveSessions ?? 50}
              </strong>
            </div>
            <div className="stat-tile">
              <span className="stat-label">Gateway Health &amp; Postgres Auth</span>
              <strong className="stat-value" style={{ fontSize: 15 }}>
                {alertsData.runtime?.postgresAuth ? 'PG Auth ON' : 'Disk Auth'} · {alertsData.runtime?.memoryRssMb ?? '?'} MB
              </strong>
            </div>
            <div className="stat-tile">
              <span className="stat-label">Public Registration</span>
              <div className="btn-row" style={{ marginTop: 4 }}>
                <button
                  type="button"
                  className={`btn btn-sm ${data.signupEnabled ? 'btn-primary' : 'btn-secondary'}`}
                  disabled={busyId === 'toggle-signup'}
                  onClick={() =>
                    runAdminAction(
                      'toggle-signup',
                      () => adminUpdateSettings({ signupEnabled: !data.signupEnabled }),
                      `Public signup ${!data.signupEnabled ? 'ENABLED' : 'DISABLED'}.`
                    )
                  }
                >
                  {data.signupEnabled ? 'Signup Open' : 'Invite Only'}
                </button>
              </div>
            </div>
          </div>

          <div className="admin-create-form" style={{ marginBottom: 12 }}>
            <h4>Ad Conversion Tracking (Meta Pixel &amp; Google Analytics 4)</h4>
            <div className="split-inputs" style={{ marginTop: 6 }}>
              <input
                type="text"
                placeholder="Meta Pixel ID (e.g. 123456789012345)"
                value={metaPixelInput}
                onChange={(e) => setMetaPixelInput(e.target.value)}
              />
              <input
                type="text"
                placeholder="Google Analytics 4 ID (e.g. G-XXXXXXXXXX)"
                value={gaIdInput}
                onChange={(e) => setGaIdInput(e.target.value)}
              />
            </div>
            <div className="btn-row" style={{ marginTop: 8 }}>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                disabled={busyId === 'save-analytics'}
                onClick={() =>
                  runAdminAction(
                    'save-analytics',
                    () =>
                      adminUpdateSettings({
                        metaPixelId: metaPixelInput.trim(),
                        gaMeasurementId: gaIdInput.trim(),
                      }),
                    'Saved Meta Pixel & Google Analytics tracking IDs.'
                  )
                }
              >
                {busyId === 'save-analytics' ? 'Saving...' : 'Save Tracking IDs'}
              </button>
            </div>
          </div>

          {billingData?.summary && (
            <div className="admin-create-form" style={{ marginBottom: 12 }}>
              <h4>Revenue &amp; Growth Analytics</h4>
              <div className="admin-stats-grid" style={{ marginTop: 8 }}>
                <div className="stat-tile">
                  <span className="stat-label">Total Revenue</span>
                  <strong>₹{billingData.summary.totalRevenueInr}</strong>
                </div>
                <div className="stat-tile">
                  <span className="stat-label">Today Revenue</span>
                  <strong>₹{billingData.summary.todayRevenueInr}</strong>
                </div>
                <div className="stat-tile">
                  <span className="stat-label">Paid / Total Users</span>
                  <strong>{billingData.summary.paidUsersCount} / {billingData.summary.totalUsersCount}</strong>
                </div>
                <div className="stat-tile">
                  <span className="stat-label">Today Signups · Referrals</span>
                  <strong>{billingData.summary.todaySignupsCount} · {billingData.summary.referralsCount}</strong>
                </div>
              </div>
              {Array.isArray(billingData.summary.revenueByPlan) && billingData.summary.revenueByPlan.length > 0 && (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 6, marginTop: 10 }}>
                  {billingData.summary.revenueByPlan.map((row) => {
                    const maxRev = Math.max(1, ...billingData.summary.revenueByPlan.map((r) => r.revenueInr));
                    const pct = Math.max(8, Math.round((row.revenueInr / maxRev) * 100));
                    return (
                      <div key={row.planName} style={{ fontSize: 12 }}>
                        <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: 2 }}>
                          <span>{row.planName} ({row.count} paid)</span>
                          <strong>₹{row.revenueInr}</strong>
                        </div>
                        <div style={{ height: 6, borderRadius: 999, background: 'var(--surface-2)', overflow: 'hidden' }}>
                          <div style={{ width: `${pct}%`, height: '100%', background: 'var(--accent)' }} />
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          )}

          <div className="admin-create-form" style={{ marginBottom: 12 }}>
            <h4>Promo &amp; Coupon Codes</h4>
            <div className="split-inputs" style={{ marginTop: 6 }}>
              <input
                type="text"
                placeholder="Code (e.g. LAUNCH20)"
                value={couponCodeInput}
                onChange={(e) => setCouponCodeInput(e.target.value.toUpperCase())}
              />
              <input
                type="number"
                min="1"
                max="90"
                placeholder="Discount %"
                value={couponPctInput}
                onChange={(e) => setCouponPctInput(e.target.value)}
              />
              <input
                type="number"
                min="1"
                max="100000"
                placeholder="Max uses"
                value={couponMaxUsesInput}
                onChange={(e) => setCouponMaxUsesInput(e.target.value)}
              />
            </div>
            <div className="btn-row" style={{ marginTop: 8 }}>
              <button
                type="button"
                className="btn btn-primary btn-sm"
                disabled={busyId === 'save-coupon' || !couponCodeInput.trim()}
                onClick={() =>
                  runAdminAction(
                    'save-coupon',
                    async () => {
                      const r = await fetch('/api/admin/coupons', {
                        method: 'POST',
                        credentials: 'include',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({
                          code: couponCodeInput.trim(),
                          discountPercent: Number(couponPctInput),
                          maxUses: Number(couponMaxUsesInput),
                        }),
                      });
                      const j = await r.json();
                      if (!r.ok || j.status === false) throw new Error(j.error || 'Failed to save coupon');
                      setCouponCodeInput('');
                    },
                    'Saved promo coupon code.'
                  )
                }
              >
                {busyId === 'save-coupon' ? 'Saving...' : 'Create / Update Coupon'}
              </button>
            </div>
            {coupons.length > 0 && (
              <div className="followup-list" style={{ marginTop: 8 }}>
                {coupons.map((c) => (
                  <div key={c.code} className="followup-item">
                    <span>
                      <code>{c.code}</code> · <strong>{c.discountPercent}% OFF</strong> · Used {c.usedCount}/{c.maxUses}
                    </span>
                    <button
                      type="button"
                      className="btn btn-danger btn-sm"
                      onClick={() =>
                        runAdminAction(
                          `del-coupon-${c.code}`,
                          () => fetch(`/api/admin/coupons/${encodeURIComponent(c.code)}`, { method: 'DELETE', credentials: 'include' }),
                          `Deleted coupon ${c.code}.`
                        )
                      }
                    >
                      Delete
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>

          <div className="admin-create-form">
            <div className="admin-user-top">
              <h4>Health, Disconnect Alerts &amp; Plan Upgrade Requests ({alertsData.alerts?.length ?? 0})</h4>
              {clearAdminAlerts && (alertsData.alerts?.length ?? 0) > 0 && (
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={() => runAdminAction('clear-alerts', clearAdminAlerts, 'Cleared gateway alerts.')}
                >
                  Clear Alerts
                </button>
              )}
            </div>
            <div className="digest-list" style={{ maxHeight: 150 }}>
              {(alertsData.alerts || []).map((al) => (
                <div key={al.id} className="digest-item">
                  <span
                    className={`mini-pill ${
                      al.severity === 'error' ? 'mini-savage' : al.severity === 'warn' ? 'mini-paused' : 'mini-polite'
                    }`}
                  >
                    {al.type}
                  </span>{' '}
                  <span>{al.message}</span>{' '}
                  <span className="muted">({new Date(al.timestamp).toLocaleTimeString()})</span>
                </div>
              ))}
              {(!alertsData.alerts || alertsData.alerts.length === 0) && (
                <span className="muted">No health warnings or pending upgrade requests.</span>
              )}
            </div>
          </div>

          <form
            className="admin-create-form"
            onSubmit={(e) => {
              e.preventDefault();
              runAdminAction(
                'save-zapupi',
                async () => {
                  await updateAdminBilling({
                    ...(zapKeyInput.trim() ? { zapKey: zapKeyInput.trim() } : {}),
                    allowedIp: zapIpInput.trim() || '72.61.225.127',
                    enforceWebhookIp: zapEnforceIp,
                  });
                  setZapKeyInput('');
                },
                'Saved ZapUPI payment gateway settings.'
              );
            }}
          >
            <div className="admin-user-top">
              <h4>
                ZapUPI Payment Gateway{' '}
                {billingData?.configured ? (
                  <span className="mini-pill mini-polite">Configured ({billingData.zapKeyMasked})</span>
                ) : (
                  <span className="mini-pill mini-paused">Not Configured</span>
                )}
              </h4>
              <span className="muted">
                Webhook URL: <code>{typeof window !== 'undefined' ? `${window.location.origin}/api/billing/zapupi/webhook` : '/api/billing/zapupi/webhook'}</code>
              </span>
            </div>
            <div className="split-inputs">
              <div>
                <label className="label">Zap Key</label>
                <input
                  type="password"
                  value={zapKeyInput}
                  onChange={(e) => setZapKeyInput(e.target.value)}
                  placeholder={billingData?.configured ? 'Leave blank to keep saved Zap Key' : 'Paste zap... API key'}
                />
              </div>
              <div>
                <label className="label">Allowed Gateway IP (ZapUPI)</label>
                <input
                  type="text"
                  value={zapIpInput}
                  onChange={(e) => setZapIpInput(e.target.value)}
                  placeholder="72.61.225.127"
                />
              </div>
            </div>
            <div className="btn-row" style={{ alignItems: 'center', marginTop: 6 }}>
              <label className="checkbox-row" style={{ marginRight: 'auto' }}>
                <input
                  type="checkbox"
                  checked={zapEnforceIp}
                  onChange={(e) => setZapEnforceIp(e.target.checked)}
                />
                <span>Verify Webhook Source IP ({zapIpInput || '72.61.225.127'})</span>
              </label>
              <button type="submit" className="btn btn-primary btn-sm" disabled={busyId === 'save-zapupi'}>
                {busyId === 'save-zapupi' ? 'Saving...' : 'Save ZapUPI Settings'}
              </button>
            </div>
            {(billingData?.orders || []).length > 0 && (
              <div className="digest-list" style={{ maxHeight: 120, marginTop: 8 }}>
                {billingData.orders.map((o) => (
                  <div key={o.orderId} className="digest-item">
                    <code>{o.orderId}</code> · @{o.username} · {o.planName} · ₹{o.expectedAmountInr} ·{' '}
                    <span className={`mini-pill ${o.status === 'paid' ? 'mini-polite' : 'mini-paused'}`}>
                      {o.status}
                    </span>
                    {o.utr ? ` · UTR ${o.utr}` : ''}
                  </div>
                ))}
              </div>
            )}
          </form>

          <form className="admin-create-form" onSubmit={handleCreateUser}>
            <h4>Create User Account</h4>
            <div className="ai-grid">
              <div>
                <label className="label">Username (3-24 chars)</label>
                <input
                  type="text"
                  value={newUsername}
                  onChange={(e) => setNewUsername(e.target.value)}
                  placeholder="priya_sales"
                  required
                />
              </div>
              <div>
                <label className="label">Display Name</label>
                <input
                  type="text"
                  value={newDisplayName}
                  onChange={(e) => setNewDisplayName(e.target.value)}
                  placeholder="Priya Sharma"
                />
              </div>
              <div>
                <label className="label">Password (6+ chars)</label>
                <input
                  type="password"
                  value={newPassword}
                  onChange={(e) => setNewPassword(e.target.value)}
                  placeholder="Strong password"
                  required
                />
              </div>
              <div>
                <label className="label">Initial Plan</label>
                <select value={newPlanId} onChange={(e) => setNewPlanId(e.target.value)}>
                  <option value="free">Unpaid / Base</option>
                  <option value="starter_15d">15-Day Starter (₹79 · 15d)</option>
                  <option value="weekly_pro">Weekly Pro (7d)</option>
                  <option value="monthly_pro">Monthly Pro (30d)</option>
                  <option value="monthly_business">Monthly Business (30d)</option>
                  <option value="monthly_business">Monthly Business (30d)</option>
                </select>
              </div>
              <div>
                <label className="label">Max Workspaces</label>
                <input
                  type="number"
                  min="1"
                  max="50"
                  value={newMaxTenants}
                  onChange={(e) => setNewMaxTenants(e.target.value)}
                />
              </div>
              <div>
                <label className="label">Daily Msg Cap</label>
                <input
                  type="number"
                  min="0"
                  max="50000"
                  value={newDailyMsgCap}
                  onChange={(e) => setNewDailyMsgCap(e.target.value)}
                />
              </div>
              <div>
                <label className="label">Daily Image Cap</label>
                <input
                  type="number"
                  min="0"
                  max="5000"
                  value={newDailyImgCap}
                  onChange={(e) => setNewDailyImgCap(e.target.value)}
                />
              </div>
            </div>
            <div className="btn-row" style={{ alignItems: 'center', marginTop: 8 }}>
              <label className="checkbox-row" style={{ marginRight: 'auto' }}>
                <input
                  type="checkbox"
                  checked={newAllowSharedKey}
                  onChange={(e) => setNewAllowSharedKey(e.target.checked)}
                />
                <span>Allow Shared Server AI Key (unchecked = BYO key required)</span>
              </label>
              <button type="submit" className="btn btn-primary btn-sm" disabled={busyId === 'create-user'}>
                {busyId === 'create-user' ? 'Creating...' : '+ Create User'}
              </button>
            </div>
          </form>

          <div className="admin-users-list">
            {(data.users || []).map((u) => {
              const draft = drafts[u.id] || {};
              const isOwner = u.id === 'owner';
              return (
                <div key={u.id} className={`admin-user-card ${u.suspended ? 'admin-user-suspended' : ''}`}>
                  <div className="admin-user-top">
                    <div>
                      <strong>{u.displayName}</strong>{' '}
                      <span className="muted">(@{u.username})</span>{' '}
                      <span className={`mini-pill ${isOwner ? 'mini-polite' : ''}`}>{u.role}</span>{' '}
                      <span className="mini-pill mini-media">{u.planName || u.planId || 'free'}</span>{' '}
                      {u.planExpiresAt && (
                        <span className="muted">(exp {new Date(u.planExpiresAt).toLocaleDateString()})</span>
                      )}{' '}
                      {u.planRequest && (
                        <span className="mini-pill mini-paused">
                          WANTS {u.planRequest.planName} ({u.planRequest.billingCycle})
                        </span>
                      )}{' '}
                      {u.suspended && <span className="mini-pill mini-savage">SUSPENDED</span>}
                    </div>
                    <div className="muted">
                      Today: <strong>{u.dailySent}</strong> msgs · <strong>{u.dailyImages}</strong> imgs · Connected:{' '}
                      <strong>{u.connectedCount}</strong>/{u.workspaceCount}
                    </div>
                  </div>

                  <div className="tenant-chips" style={{ margin: '8px 0' }}>
                    {(u.workspaces || []).map((ws) => (
                      <button
                        key={ws.tenantId}
                        type="button"
                        className="chip"
                        onClick={() => onSelectTenant(ws.tenantId)}
                        title={`Inspect ${ws.tenantId}`}
                      >
                        <span className={`fleet-dot ${ws.status === 'CONNECTED' ? 'fleet-on' : ''}`} />
                        {ws.label || ws.tenantId}
                        {ws.phoneNumber ? ` (+${ws.phoneNumber})` : ''}
                      </button>
                    ))}
                    {(!u.workspaces || u.workspaces.length === 0) && (
                      <span className="muted">No explicitly claimed workspaces (admin sees fleet)</span>
                    )}
                  </div>

                  {!isOwner && (
                    <div className="admin-user-controls">
                      <label>
                        <span>Assign Plan</span>
                        <select
                          value={draft.planId ?? u.planId ?? 'free'}
                          onChange={(e) =>
                            setDrafts((prev) => ({
                              ...prev,
                              [u.id]: { ...prev[u.id], planId: e.target.value },
                            }))
                          }
                        >
                          <option value="free">Unpaid / Base</option>
                          <option value="starter_15d">15-Day Starter (₹79 · 15d)</option>
                          <option value="weekly_pro">Weekly Pro (7d)</option>
                          <option value="monthly_pro">Monthly Pro (30d)</option>
                          <option value="monthly_business">Monthly Business (30d)</option>
                          <option value="monthly_business">Monthly Business (30d)</option>
                        </select>
                      </label>
                      <div style={{ alignSelf: 'end' }}>
                        <button
                          type="button"
                          className="btn btn-primary btn-sm"
                          disabled={busyId === `plan-${u.id}`}
                          onClick={() =>
                            runAdminAction(
                              `plan-${u.id}`,
                              () => adminUpdateUser(u.id, { planId: draft.planId || 'free' }),
                              `Activated ${draft.planId} plan for @${u.username}.`
                            )
                          }
                        >
                          Activate Plan
                        </button>
                      </div>
                      <label>
                        <span>Workspaces</span>
                        <input
                          type="number"
                          min="1"
                          max="50"
                          value={draft.maxTenants ?? u.maxTenants}
                          onChange={(e) =>
                            setDrafts((prev) => ({
                              ...prev,
                              [u.id]: { ...prev[u.id], maxTenants: Number(e.target.value) },
                            }))
                          }
                        />
                      </label>
                      <label>
                        <span>Msg Cap/day</span>
                        <input
                          type="number"
                          min="0"
                          max="50000"
                          value={draft.dailyMessageCap ?? u.dailyMessageCap}
                          onChange={(e) =>
                            setDrafts((prev) => ({
                              ...prev,
                              [u.id]: { ...prev[u.id], dailyMessageCap: Number(e.target.value) },
                            }))
                          }
                        />
                      </label>
                      <label>
                        <span>Img Cap/day</span>
                        <input
                          type="number"
                          min="0"
                          max="5000"
                          value={draft.dailyImageCap ?? u.dailyImageCap}
                          onChange={(e) =>
                            setDrafts((prev) => ({
                              ...prev,
                              [u.id]: { ...prev[u.id], dailyImageCap: Number(e.target.value) },
                            }))
                          }
                        />
                      </label>
                      <label>
                        <span>Reset Password</span>
                        <input
                          type="password"
                          placeholder="Leave blank"
                          value={draft.password ?? ''}
                          onChange={(e) =>
                            setDrafts((prev) => ({
                              ...prev,
                              [u.id]: { ...prev[u.id], password: e.target.value },
                            }))
                          }
                        />
                      </label>
                      <label className="checkbox-row" style={{ alignSelf: 'end', paddingBottom: 6 }}>
                        <input
                          type="checkbox"
                          checked={draft.allowSharedAiKey ?? u.allowSharedAiKey}
                          onChange={(e) =>
                            setDrafts((prev) => ({
                              ...prev,
                              [u.id]: { ...prev[u.id], allowSharedAiKey: e.target.checked },
                            }))
                          }
                        />
                        <span>Shared Key</span>
                      </label>

                      <div className="btn-row" style={{ alignSelf: 'end' }}>
                        <button
                          type="button"
                          className="btn btn-primary btn-sm"
                          disabled={busyId === `save-${u.id}`}
                          onClick={() =>
                            runAdminAction(
                              `save-${u.id}`,
                              () =>
                                adminUpdateUser(u.id, {
                                  maxTenants: draft.maxTenants,
                                  dailyMessageCap: draft.dailyMessageCap,
                                  dailyImageCap: draft.dailyImageCap,
                                  allowSharedAiKey: draft.allowSharedAiKey,
                                  ...(draft.password ? { password: draft.password } : {}),
                                }),
                              `Updated quotas for @${u.username}.`
                            )
                          }
                        >
                          Save
                        </button>
                        <button
                          type="button"
                          className="btn btn-secondary btn-sm"
                          disabled={busyId === `susp-${u.id}`}
                          onClick={() =>
                            runAdminAction(
                              `susp-${u.id}`,
                              () => adminUpdateUser(u.id, { suspended: !u.suspended }),
                              `${u.suspended ? 'Reactivated' : 'Suspended'} @${u.username}.`
                            )
                          }
                        >
                          {u.suspended ? 'Activate' : 'Suspend'}
                        </button>
                        <button
                          type="button"
                          className="btn btn-danger btn-sm"
                          disabled={busyId === `del-${u.id}`}
                          onClick={() => {
                            if (!window.confirm(`Delete @${u.username} and wipe all their WhatsApp data?`)) return;
                            runAdminAction(
                              `del-${u.id}`,
                              () => adminDeleteUser(u.id),
                              `Deleted @${u.username}.`
                            );
                          }}
                        >
                          Delete
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </>
      )}
    </section>
  );
}
