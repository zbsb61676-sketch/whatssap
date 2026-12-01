import { useCallback, useEffect, useState } from 'react';

export default function AdminPanel({
  fetchAdminUsers,
  adminCreateUser,
  adminUpdateUser,
  adminDeleteUser,
  adminUpdateSettings,
  onSelectTenant,
  onClose,
}) {
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [notice, setNotice] = useState(null);
  const [busyId, setBusyId] = useState(null);

  // Create user form state
  const [newUsername, setNewUsername] = useState('');
  const [newDisplayName, setNewDisplayName] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [newMaxTenants, setNewMaxTenants] = useState(3);
  const [newDailyMsgCap, setNewDailyMsgCap] = useState(200);
  const [newDailyImgCap, setNewDailyImgCap] = useState(20);
  const [newAllowSharedKey, setNewAllowSharedKey] = useState(true);

  // Per-user draft edits keyed by userId
  const [drafts, setDrafts] = useState({});

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await fetchAdminUsers();
      setData(res);
      const nextDrafts = {};
      for (const u of res.users || []) {
        nextDrafts[u.id] = {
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
  }, [fetchAdminUsers]);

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
          <h2>Multi-User Fleet, Quotas &amp; Access Control</h2>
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
              <span className="stat-label">Total Workspaces</span>
              <strong className="stat-value">{data.totalWorkspaces ?? 0}</strong>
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
