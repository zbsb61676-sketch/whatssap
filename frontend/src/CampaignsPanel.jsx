import { useEffect, useState } from 'react';

export default function CampaignsPanel({
  tenantId,
  campaigns = [],
  templates = [],
  prefillRecipients = '',
  isConnected,
  maxRecipients = 25,
  createCampaign,
  pauseCampaign,
  resumeCampaign,
  deleteCampaign,
  listSequences,
  createSequence,
  deleteSequence,
  runAction,
  busyAction,
  setFeedback,
}) {
  const [name, setName] = useState('');
  const [recipientsText, setRecipientsText] = useState('');
  const [messageText, setMessageText] = useState('Hi {name}, quick update from us!');
  const [scheduledAt, setScheduledAt] = useState('');
  const [sequences, setSequences] = useState([]);
  const [seqName, setSeqName] = useState('');
  const [seqTrigger, setSeqTrigger] = useState('new');
  const [seqStep1, setSeqStep1] = useState('Hi {{name}}, thanks for reaching out! How can we help?');
  const [seqStep2Delay, setSeqStep2Delay] = useState(1440);
  const [seqStep2, setSeqStep2] = useState('Hi {{name}}, just checking back in — would you like a quick demo?');

  useEffect(() => {
    if (!tenantId || !listSequences) return;
    listSequences().then((list) => setSequences(Array.isArray(list) ? list : [])).catch(() => {});
  }, [tenantId, listSequences]);

  useEffect(() => {
    if (prefillRecipients) {
      setRecipientsText(prefillRecipients);
    }
  }, [prefillRecipients]);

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
                  {` · ${c.repliedCount || 0} replied (${c.replyRatePct || 0}%)`}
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

      {createSequence && (
        <div className="security-box">
          <h3>Multi-Step Drip Sequences (Auto-Pause on Reply)</h3>
          <p className="muted">
            Automatically enroll leads by CRM stage and pause the sequence if the contact replies.
          </p>
          <form
            className="send-form"
            onSubmit={(e) => {
              e.preventDefault();
              runAction('seq-create', async () => {
                const steps = [{ delayMinutes: 0, message: seqStep1 }];
                if (seqStep2.trim()) {
                  steps.push({ delayMinutes: Number(seqStep2Delay || 60), message: seqStep2 });
                }
                const created = await createSequence({
                  name: seqName,
                  triggerStage: seqTrigger,
                  stopOnReply: true,
                  steps,
                });
                setSequences((prev) => [created, ...prev]);
                setSeqName('');
                setFeedback({ type: 'success', text: `Created drip sequence "${created.name}".` });
              });
            }}
          >
            <div className="split-inputs">
              <input
                type="text"
                placeholder="Sequence name (e.g. Lead Nurture)"
                value={seqName}
                onChange={(e) => setSeqName(e.target.value)}
                required
              />
              <select className="tone-select" value={seqTrigger} onChange={(e) => setSeqTrigger(e.target.value)}>
                <option value="new">Auto-enroll: New Leads</option>
                <option value="interested">Auto-enroll: Interested</option>
                <option value="follow_up">Auto-enroll: Follow-Up</option>
                <option value="manual">Manual Enrollment Only</option>
              </select>
            </div>
            <input
              type="text"
              placeholder="Step 1 (Immediate, supports {{name}})"
              value={seqStep1}
              onChange={(e) => setSeqStep1(e.target.value)}
              required
            />
            <div className="split-inputs">
              <input
                type="number"
                min={1}
                value={seqStep2Delay}
                onChange={(e) => setSeqStep2Delay(e.target.value)}
                placeholder="Delay (mins)"
              />
              <input
                type="text"
                placeholder="Step 2 follow-up message (optional)"
                value={seqStep2}
                onChange={(e) => setSeqStep2(e.target.value)}
              />
            </div>
            <button type="submit" className="btn btn-secondary btn-sm" disabled={busyAction === 'seq-create'}>
              Create Drip Sequence
            </button>
          </form>

          {sequences.length > 0 && (
            <div className="followup-list">
              {sequences.map((s) => (
                <div key={s.id} className="followup-item">
                  <span>
                    <strong>{s.name}</strong> · Trigger: <code>{s.triggerStage}</code> · {s.steps?.length || 0} steps · Active: {s.activeCount ?? 0} · Done: {s.completedCount ?? 0}
                  </span>
                  <button
                    type="button"
                    className="btn btn-danger btn-sm"
                    onClick={() =>
                      runAction(`seq-del-${s.id}`, async () => {
                        await deleteSequence(s.id);
                        setSequences((prev) => prev.filter((item) => item.id !== s.id));
                      })
                    }
                  >
                    Delete
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </section>
  );
}
