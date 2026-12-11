import { useCallback, useEffect, useState } from 'react';

export default function DeveloperPanel({
  tenantId,
  getDeveloperConfig,
  generateDeveloperApiKey,
  revokeDeveloperApiKey,
  updateDeveloperWebhook,
  testDeveloperWebhook,
  listTenantSeats,
  addTenantSeat,
  removeTenantSeat,
  exportBackup,
  importBackup,
  runAction,
  busyAction,
  setFeedback,
}) {
  const [dev, setDev] = useState(null);
  const [freshKey, setFreshKey] = useState('');
  const [webhookUrl, setWebhookUrl] = useState('');
  const [webhookSecret, setWebhookSecret] = useState('');
  const [enabled, setEnabled] = useState(false);
  const [sheetsSyncUrl, setSheetsSyncUrl] = useState('');
  const [sheetsSyncEnabled, setSheetsSyncEnabled] = useState(false);
  const [events, setEvents] = useState(['incoming_message', 'autoreply_sent', 'session_status']);
  const [seats, setSeats] = useState([]);
  const [seatUser, setSeatUser] = useState('');
  const [seatRole, setSeatRole] = useState('agent');

  const load = useCallback(async () => {
    if (!tenantId) return;
    try {
      const data = await getDeveloperConfig();
      setDev(data);
      setWebhookUrl(data.webhookUrl || '');
      setEnabled(Boolean(data.enabled));
      setSheetsSyncUrl(data.sheetsSyncUrl || '');
      setSheetsSyncEnabled(Boolean(data.sheetsSyncEnabled));
      setEvents(Array.isArray(data.events) ? data.events : ['incoming_message', 'autoreply_sent', 'session_status']);
      if (listTenantSeats) {
        const seatList = await listTenantSeats(tenantId).catch(() => []);
        setSeats(Array.isArray(seatList) ? seatList : []);
      }
    } catch {
      // Ignore initial load error
    }
  }, [tenantId, getDeveloperConfig, listTenantSeats]);

  useEffect(() => {
    setFreshKey('');
    load();
  }, [load]);

  const toggleEvent = (evName) => {
    setEvents((prev) =>
      prev.includes(evName) ? prev.filter((e) => e !== evName) : [...prev, evName]
    );
  };

  const apiOrigin = typeof window !== 'undefined' ? window.location.origin : 'https://your-gateway.onrender.com';

  return (
    <section className="card">
      <div className="card-header">
        <div>
          <h2>Developer API Keys &amp; Outbound Webhooks</h2>
          <p className="muted">
            Connect n8n, Zapier, Shopify, or custom CRMs to <code>{tenantId}</code> using Bearer API keys and HMAC-signed webhooks.
          </p>
        </div>
        {dev?.lastDeliveredAt && (
          <span className={`mini-pill ${dev.lastError ? 'mini-savage' : 'mini-polite'}`}>
            Last Hook: {dev.lastError ? dev.lastError : `HTTP ${dev.lastStatus}`}
          </span>
        )}
      </div>

      <div className="split-inputs" style={{ alignItems: 'start', gap: 16 }}>
        <div className="admin-create-form">
          <h4>Workspace REST API Key</h4>
          <p className="muted" style={{ margin: 0 }}>
            {dev?.hasApiKey ? (
              <>Active key: <code>{dev.apiKeyMasked}</code></>
            ) : (
              'No API key generated yet.'
            )}
          </p>
          {freshKey && (
            <div className="alert alert-success" style={{ wordBreak: 'break-all' }}>
              Copy your new API key now (shown once): <code>{freshKey}</code>
            </div>
          )}
          <div className="btn-row">
            <button
              type="button"
              className="btn btn-primary btn-sm"
              disabled={busyAction === 'dev-gen-key'}
              onClick={() =>
                runAction('dev-gen-key', async () => {
                  const res = await generateDeveloperApiKey();
                  setFreshKey(res.apiKey || '');
                  setDev(res);
                  setFeedback({ type: 'success', text: 'Generated new workspace API key.' });
                })
              }
            >
              {dev?.hasApiKey ? 'Rotate API Key' : 'Generate API Key'}
            </button>
            {dev?.hasApiKey && (
              <button
                type="button"
                className="btn btn-danger btn-sm"
                disabled={busyAction === 'dev-rev-key'}
                onClick={() =>
                  runAction('dev-rev-key', async () => {
                    const res = await revokeDeveloperApiKey();
                    setFreshKey('');
                    setDev(res);
                    setFeedback({ type: 'success', text: 'Revoked workspace API key.' });
                  })
                }
              >
                Revoke
              </button>
            )}
          </div>
          <pre className="code-snippet">{`curl -X POST ${apiOrigin}/api/v1/send \\
  -H "Authorization: Bearer ${freshKey || 'wh_your_api_key'}" \\
  -H "Content-Type: application/json" \\
  -d '{"phone":"9876543210","message":"Order confirmed!"}'`}</pre>
        </div>

        <form
          className="admin-create-form"
          onSubmit={(e) => {
            e.preventDefault();
            runAction('dev-save-hook', async () => {
              const res = await updateDeveloperWebhook({
                webhookUrl,
                ...(webhookSecret.trim() ? { webhookSecret: webhookSecret.trim() } : {}),
                events,
                enabled,
              });
              setDev(res);
              setWebhookSecret('');
              setFeedback({ type: 'success', text: 'Saved outbound webhook settings.' });
            });
          }}
        >
          <h4>Outbound Webhook Delivery</h4>
          <label className="label">Webhook Endpoint URL (https://...)</label>
          <input
            type="url"
            value={webhookUrl}
            onChange={(e) => setWebhookUrl(e.target.value)}
            placeholder="https://your-n8n-or-crm.com/webhook/whatsapp"
          />

          <label className="label">
            Signing Secret (HMAC-SHA256){' '}
            {dev?.hasWebhookSecret && <span className="muted">(Saved: {dev.webhookSecretMasked})</span>}
          </label>
          <input
            type="password"
            value={webhookSecret}
            onChange={(e) => setWebhookSecret(e.target.value)}
            placeholder={dev?.hasWebhookSecret ? 'Leave blank to keep secret' : 'Optional whsec_...'}
          />

          <div className="btn-row">
            {['incoming_message', 'autoreply_sent', 'session_status', 'lead_captured', 'lead_qualified'].map((ev) => (
              <label key={ev} className="checkbox-row" style={{ fontSize: 12 }}>
                <input
                  type="checkbox"
                  checked={events.includes(ev)}
                  onChange={() => toggleEvent(ev)}
                />
                <span>{ev}</span>
              </label>
            ))}
          </div>

          <label className="checkbox-row">
            <input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} />
            <span>Enable Outbound Webhook</span>
          </label>

          <div className="btn-row">
            <button type="submit" className="btn btn-primary btn-sm" disabled={busyAction === 'dev-save-hook'}>
              Save Webhook
            </button>
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              disabled={!dev?.webhookUrl || busyAction === 'dev-test-hook'}
              onClick={() =>
                runAction('dev-test-hook', async () => {
                  const res = await testDeveloperWebhook();
                  await load();
                  setFeedback({
                    type: res.delivered ? 'success' : 'error',
                    text: res.delivered
                      ? `Test webhook delivered (HTTP ${res.status}).`
                      : `Test webhook failed (${res.error || `HTTP ${res.status}`}).`,
                  });
                })
              }
            >
              Test Webhook
            </button>
          </div>
        </form>
      </div>

      <div className="seats-box">
        <div>
          <h3>Google Sheets Lead &amp; Poll Auto-Sync</h3>
          <p className="muted">
            Automatically append rows whenever CRM lead stages, polls/menus, or Flow Builder <strong>Google Sheets Sync</strong> nodes run.
          </p>
        </div>
        <form
          className="admin-create-form"
          onSubmit={(e) => {
            e.preventDefault();
            runAction('dev-save-sheets', async () => {
              const res = await updateDeveloperWebhook({
                sheetsSyncUrl,
                sheetsSyncEnabled,
              });
              setDev(res);
              setFeedback({ type: 'success', text: 'Saved Google Sheets auto-sync settings.' });
            });
          }}
        >
          <label className="label">Google Apps Script Web App URL (https://script.google.com/...)</label>
          <input
            type="url"
            value={sheetsSyncUrl}
            onChange={(e) => setSheetsSyncUrl(e.target.value)}
            placeholder="https://script.google.com/macros/s/.../exec"
          />
          <label className="checkbox-row">
            <input
              type="checkbox"
              checked={sheetsSyncEnabled}
              onChange={(e) => setSheetsSyncEnabled(e.target.checked)}
            />
            <span>Enable Google Sheets Auto-Sync</span>
          </label>
          <div className="btn-row">
            <button type="submit" className="btn btn-primary btn-sm" disabled={busyAction === 'dev-save-sheets'}>
              Save Sheets Sync
            </button>
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={() => {
                const script = `function doPost(e) {\n  var s = SpreadsheetApp.getActiveSpreadsheet().getActiveSheet();\n  var d = JSON.parse(e.postData.contents || '{}');\n  s.appendRow([d.timestamp || new Date(), d.event || '', d.phone || '', d.name || '', d.stage || '', d.question || '', d.message || '']);\n  return ContentService.createTextOutput(JSON.stringify({ ok: true })).setMimeType(ContentService.MimeType.JSON);\n}`;
                navigator.clipboard?.writeText(script);
                setFeedback({ type: 'success', text: 'Copied Google Apps Script snippet!' });
              }}
            >
              Copy Apps Script
            </button>
            {dev?.lastSheetsSyncAt && (
              <span className="muted" style={{ fontSize: 12 }}>
                Last sync: {dev.lastSheetsSyncAt} {dev.lastSheetsError ? `(${dev.lastSheetsError})` : '(OK)'}
              </span>
            )}
          </div>
        </form>
      </div>

      <div className="seats-box">
        <div>
          <h3>Inbound Lead Capture Webhook (Forms / Shopify / Zapier)</h3>
          <p className="muted">
            POST leads to automatically tag them in CRM and send a paced welcome message.
          </p>
          <pre className="code-snippet">{`curl -X POST ${apiOrigin}/api/v1/leads/capture \\
  -H "Authorization: Bearer YOUR_API_KEY" \\
  -H "Content-Type: application/json" \\
  -d '{"phone":"9876543210","name":"Asha","source":"website","welcomeMessage":"Hi {{name}}, thanks for reaching out!"}'`}</pre>
        </div>

        {addTenantSeat && (
          <div>
            <h3>Workspace Team Seats</h3>
            <p className="muted">
              Invite teammates (who have signed up) to share access to <code>{tenantId}</code>.
            </p>
            <form
              className="row"
              onSubmit={(e) => {
                e.preventDefault();
                if (!seatUser.trim()) return;
                runAction('seat-add', async () => {
                  const next = await addTenantSeat(tenantId, { username: seatUser.trim(), role: seatRole });
                  setSeats(Array.isArray(next) ? next : []);
                  setSeatUser('');
                  setFeedback({ type: 'success', text: `Added @${seatUser.trim()} to ${tenantId}.` });
                });
              }}
            >
              <input
                type="text"
                placeholder="Teammate username"
                value={seatUser}
                onChange={(e) => setSeatUser(e.target.value)}
              />
              <select className="tone-select" value={seatRole} onChange={(e) => setSeatRole(e.target.value)}>
                <option value="agent">Agent</option>
                <option value="manager">Manager</option>
              </select>
              <button type="submit" className="btn btn-primary btn-sm" disabled={busyAction === 'seat-add'}>
                Invite Seat
              </button>
            </form>
            {seats.length > 0 && (
              <div className="followup-list">
                {seats.map((s) => (
                  <div key={s.username} className="followup-item">
                    <span>
                      <strong>@{s.username}</strong> ({s.role})
                    </span>
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      onClick={() =>
                        runAction(`seat-del-${s.username}`, async () => {
                          const next = await removeTenantSeat(tenantId, s.username);
                          setSeats(Array.isArray(next) ? next : []);
                        })
                      }
                    >
                      Remove
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
      </div>

      {exportBackup && (
        <div className="security-box">
          <h3>Workspace Backup &amp; Clone</h3>
          <p className="muted">
            Export your AI Persona, Knowledge Base, Templates, Catalog, and Drip Sequences as JSON, or restore/clone into this workspace.
          </p>
          <div className="btn-row">
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={() =>
                runAction('ws-backup', async () => {
                  const data = await exportBackup();
                  const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
                  const url = URL.createObjectURL(blob);
                  const a = document.createElement('a');
                  a.href = url;
                  a.download = `workspace_${tenantId}_backup.json`;
                  a.click();
                  URL.revokeObjectURL(url);
                  setFeedback({ type: 'success', text: `Exported backup for ${tenantId}.` });
                })
              }
            >
              Export Backup (JSON)
            </button>
            <label className="btn btn-primary btn-sm" style={{ cursor: 'pointer' }}>
              Restore / Clone JSON
              <input
                type="file"
                accept=".json"
                style={{ display: 'none' }}
                onChange={async (e) => {
                  const file = e.target.files?.[0];
                  if (!file) return;
                  const text = await file.text();
                  e.target.value = '';
                  await runAction('ws-restore', async () => {
                    const parsed = JSON.parse(text);
                    const res = await importBackup(parsed);
                    setFeedback({
                      type: 'success',
                      text: `Restored backup (${res.counts?.templates || 0} templates, ${res.counts?.catalog || 0} products, ${res.counts?.sequences || 0} sequences).`,
                    });
                  });
                }}
              />
            </label>
          </div>
        </div>
      )}

      <div className="subpanel" style={{ marginTop: 16 }}>
        <h3>1-Line Website Chat Widget Embed</h3>
        <p className="muted">
          Paste this single line before <code>&lt;/body&gt;</code> on any website to add a floating AI + WhatsApp chat bubble:
        </p>
        <div className="inline-form" style={{ marginTop: 8 }}>
          <input
            type="text"
            readOnly
            value={`<script src="${typeof window !== 'undefined' ? window.location.origin : 'https://www.whatsaapapiservice.in'}/widget.js" data-tenant="${tenantId}" data-title="Chat with AI" async></script>`}
          />
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={() => {
              const snippet = `<script src="${typeof window !== 'undefined' ? window.location.origin : 'https://www.whatsaapapiservice.in'}/widget.js" data-tenant="${tenantId}" data-title="Chat with AI" async></script>`;
              navigator.clipboard?.writeText(snippet);
              setFeedback?.({ type: 'success', text: 'Copied 1-line website widget script!' });
            }}
          >
            Copy Script
          </button>
        </div>
      </div>
    </section>
  );
}
