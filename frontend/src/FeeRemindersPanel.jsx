import { useState } from 'react';

export default function FeeRemindersPanel({ tenantId, api, runAction, feeReminders = [], setFeeReminders }) {
  const [feeForm, setFeeForm] = useState({ customerName: '', phone: '', amount: '', dueDate: '', note: '' });

  return (
    <section className="card" style={{ marginTop: 14 }}>
      <div className="card-header">
        <div>
          <h3>Fee &amp; Renewal Reminder Scheduler</h3>
          <p className="muted">Auto-remind customers 3 days before and on their due date.</p>
        </div>
        <button
          type="button"
          className="btn btn-secondary btn-sm"
          onClick={() =>
            runAction('load-fees', async () => {
              const res = await api(`/api/tenants/${tenantId}/fee-reminders`);
              if (Array.isArray(res?.data)) setFeeReminders(res.data);
            })
          }
        >
          Load Reminders
        </button>
      </div>
      <div className="ai-grid">
        <input
          type="text"
          placeholder="Customer Name"
          value={feeForm.customerName}
          onChange={(e) => setFeeForm((p) => ({ ...p, customerName: e.target.value }))}
        />
        <input
          type="text"
          placeholder="Phone (e.g. 919876543210)"
          value={feeForm.phone}
          onChange={(e) => setFeeForm((p) => ({ ...p, phone: e.target.value }))}
        />
        <input
          type="text"
          placeholder="Amount (e.g. 1500)"
          value={feeForm.amount}
          onChange={(e) => setFeeForm((p) => ({ ...p, amount: e.target.value }))}
        />
        <input
          type="date"
          value={feeForm.dueDate}
          onChange={(e) => setFeeForm((p) => ({ ...p, dueDate: e.target.value }))}
        />
        <input
          type="text"
          placeholder="Note (e.g. Monthly Tuition)"
          value={feeForm.note}
          onChange={(e) => setFeeForm((p) => ({ ...p, note: e.target.value }))}
        />
        <button
          type="button"
          className="btn btn-primary btn-sm"
          onClick={() =>
            runAction('add-fee', async () => {
              const res = await api(`/api/tenants/${tenantId}/fee-reminders`, {
                method: 'POST',
                body: JSON.stringify(feeForm),
              });
              if (res?.data) setFeeReminders((prev) => [...prev, res.data]);
              setFeeForm({ customerName: '', phone: '', amount: '', dueDate: '', note: '' });
            })
          }
        >
          Add Fee Reminder
        </button>
      </div>
      {feeReminders.length > 0 && (
        <div style={{ marginTop: 10, display: 'grid', gap: 6 }}>
          {feeReminders.map((r) => (
            <div key={r.id} className="subpanel" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
              <span>
                <strong>{r.customerName}</strong> ({r.phone}) · ₹{r.amount || '—'} · Due: <code>{r.dueDate}</code> · <span className="mini-pill">{r.status}</span>
              </span>
              <div className="btn-row">
                {r.status !== 'paid' && (
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    onClick={() =>
                      runAction(`paid-fee-${r.id}`, async () => {
                        const res = await api(`/api/tenants/${tenantId}/fee-reminders/${r.id}/paid`, { method: 'POST' });
                        if (res?.data) setFeeReminders((prev) => prev.map((x) => (x.id === r.id ? res.data : x)));
                      })
                    }
                  >
                    Mark Paid
                  </button>
                )}
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={() =>
                    runAction(`del-fee-${r.id}`, async () => {
                      await api(`/api/tenants/${tenantId}/fee-reminders/${r.id}`, { method: 'DELETE' });
                      setFeeReminders((prev) => prev.filter((x) => x.id !== r.id));
                    })
                  }
                >
                  Delete
                </button>
              </div>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}
