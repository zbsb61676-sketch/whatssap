import { useState } from 'react';

export default function CampaignsPanel({
  campaigns = [],
  templates = [],
  isConnected,
  maxRecipients = 25,
  createCampaign,
  pauseCampaign,
  resumeCampaign,
  deleteCampaign,
  runAction,
  busyAction,
  setFeedback,
}) {
  const [name, setName] = useState('');
  const [recipientsText, setRecipientsText] = useState('');
  const [messageText, setMessageText] = useState('Hi {name}, quick update from us!');
  const [scheduledAt, setScheduledAt] = useState('');

  const handleCreate = async (e) => {
    e.preventDefault();
    await runAction('campaign-create', async () => {
      const created = await createCampaign({
        name,
        message: messageText,
        recipients: recipientsText,
        scheduledAt: scheduledAt ? new Date(scheduledAt).toISOString() : undefined,
      });
      setName('');
      setRecipientsText('');
      setScheduledAt('');
      setFeedback({
        type: 'success',
        text: `Campaign "${created.name}" (${created.totalRecipients} contacts) -> ${created.status}`,
      });
    });
  };

  return (
    <section className="card">
      <div className="card-header">
        <div>
          <h2>Paced Broadcast &amp; Scheduled Campaigns</h2>
          <p className="muted">
            1-on-1 direct sends with anti-ban pacer, quiet hours guard, and <code>{'{name}'}</code> personalization (Plan limit: {maxRecipients}/run).
          </p>
        </div>
      </div>

      <form className="send-form" onSubmit={handleCreate}>
        <div className="split-inputs">
          <div>
            <label className="label">Campaign Name</label>
            <input
              type="text"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="Weekend Offer"
            />
          </div>
          <div>
            <label className="label">Schedule Time (blank = send now)</label>
            <input
              type="datetime-local"
              value={scheduledAt}
              onChange={(e) => setScheduledAt(e.target.value)}
            />
          </div>
        </div>

        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
          <label className="label" style={{ margin: 0 }}>
            Recipients (one per line: <code>phone</code> or <code>phone, Name</code>)
          </label>
          <label className="btn btn-secondary btn-sm" style={{ cursor: 'pointer' }}>
            Upload CSV / TXT
            <input
              type="file"
              accept=".csv,.txt"
              style={{ display: 'none' }}
              onChange={async (e) => {
                const file = e.target.files?.[0];
                if (!file) return;
                const text = await file.text();
                const lines = text
                  .split(/\r?\n+/)
                  .map((l) => l.trim())
                  .filter(Boolean);
                const parsedLines = [];
                for (let i = 0; i < lines.length; i += 1) {
                  const row = lines[i];
                  if (i === 0 && /phone|mobile|number|contact/i.test(row) && !/\d{7,}/.test(row)) {
                    continue;
                  }
                  const cols = row.split(/[,\t|;]+/).map((c) => c.replace(/^"|"$/g, '').trim());
                  if (cols[0]) {
                    parsedLines.push(cols[1] ? `${cols[0]}, ${cols[1]}` : cols[0]);
                  }
                }
                setRecipientsText((prev) => (prev.trim() ? `${prev.trim()}\n${parsedLines.join('\n')}` : parsedLines.join('\n')));
                setFeedback({ type: 'success', text: `Loaded ${parsedLines.length} contacts from ${file.name}.` });
                e.target.value = '';
              }}
            />
          </label>
        </div>
        <textarea
          rows={3}
          value={recipientsText}
          onChange={(e) => setRecipientsText(e.target.value)}
          placeholder={'9876543210, Rahul\n+91 9123456789, Priya'}
          required
        />

        <div className="template-row">
          <label className="label" style={{ margin: 0 }}>Message Template (supports <code>{'{name}'}</code>)</label>
          {templates.length > 0 && (
            <select
              className="tone-select"
              defaultValue=""
              onChange={(e) => {
                const tpl = templates.find((t) => t.id === e.target.value);
                if (tpl) setMessageText(tpl.body);
                e.target.value = '';
              }}
            >
              <option value="">Insert saved template...</option>
              {templates.map((t) => (
                <option key={t.id} value={t.id}>{t.name}</option>
              ))}
            </select>
          )}
        </div>
        <textarea
          rows={2}
          value={messageText}
          onChange={(e) => setMessageText(e.target.value)}
          required
        />

        <button
          type="submit"
          className="btn btn-primary"
          disabled={!isConnected || busyAction === 'campaign-create'}
        >
          {busyAction === 'campaign-create'
            ? 'Scheduling...'
            : scheduledAt
            ? 'Schedule Paced Campaign'
            : 'Start Paced Campaign'}
        </button>
      </form>

      <div className="digest-list" style={{ marginTop: 12 }}>
        {campaigns.map((c) => {
          const pct = c.totalRecipients > 0 ? Math.round((c.cursor / c.totalRecipients) * 100) : 0;
          return (
            <div key={c.id} className="digest-item">
              <div className="admin-user-top">
                <div>
                  <strong>{c.name}</strong>{' '}
                  <span className={`mini-pill ${c.status === 'completed' ? 'mini-polite' : c.status === 'paused' ? 'mini-paused' : ''}`}>
                    {c.status}
                  </span>
                </div>
                <span className="muted">
                  Sent {c.sentCount}/{c.totalRecipients} ({pct}%)
                  {c.failedCount > 0 ? ` · ${c.failedCount} failed` : ''}
                </span>
              </div>
              {c.lastError && (
                <div className="muted" style={{ color: '#b45309', marginTop: 4 }}>{c.lastError}</div>
              )}
              <div className="btn-row" style={{ marginTop: 6 }}>
                {(c.status === 'running' || c.status === 'scheduled') && (
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    onClick={() => runAction(`pause-c-${c.id}`, () => pauseCampaign(c.id))}
                  >
                    Pause
                  </button>
                )}
                {c.status === 'paused' && (
                  <button
                    type="button"
                    className="btn btn-primary btn-sm"
                    onClick={() => runAction(`res-c-${c.id}`, () => resumeCampaign(c.id))}
                  >
                    Resume
                  </button>
                )}
                <button
                  type="button"
                  className="link-btn"
                  onClick={() => runAction(`del-c-${c.id}`, () => deleteCampaign(c.id))}
                >
                  Delete
                </button>
              </div>
            </div>
          );
        })}
        {campaigns.length === 0 && (
          <p className="muted">No campaigns created yet for this workspace.</p>
        )}
      </div>
    </section>
  );
}
