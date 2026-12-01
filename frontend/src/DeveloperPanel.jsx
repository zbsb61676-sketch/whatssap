import { useCallback, useEffect, useState } from 'react';

export default function DeveloperPanel({
  tenantId,
  getDeveloperConfig,
  generateDeveloperApiKey,
  revokeDeveloperApiKey,
  updateDeveloperWebhook,
  testDeveloperWebhook,
  runAction,
  busyAction,
  setFeedback,
}) {
  const [dev, setDev] = useState(null);
  const [freshKey, setFreshKey] = useState('');
  const [webhookUrl, setWebhookUrl] = useState('');
  const [webhookSecret, setWebhookSecret] = useState('');
  const [enabled, setEnabled] = useState(false);
  const [events, setEvents] = useState(['incoming_message', 'autoreply_sent', 'session_status']);

  const load = useCallback(async () => {
    if (!tenantId) return;
    try {
      const data = await getDeveloperConfig();
      setDev(data);
      setWebhookUrl(data.webhookUrl || '');
      setEnabled(Boolean(data.enabled));
      setEvents(Array.isArray(data.events) ? data.events : ['incoming_message', 'autoreply_sent', 'session_status']);
    } catch {
      // Ignore initial load error
    }
  }, [tenantId, getDeveloperConfig]);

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
            {['incoming_message', 'autoreply_sent', 'session_status'].map((ev) => (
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
    </section>
  );
}
