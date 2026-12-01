import React from 'react';

const POLICIES = {
  terms: {
    title: 'Terms of Service',
    points: [
      'WhatsApp AI Studio provides multi-workspace WhatsApp automation, AI auto-replies, paced messaging, and REST/webhook integrations.',
      'Users are solely responsible for obtaining recipient consent and complying with WhatsApp policies and applicable anti-spam laws.',
      'Automated pacing and quiet-hours guards help protect account health, but account standing remains the user’s responsibility.',
      'Abuse, bulk unsolicited spam, or illegal content may result in immediate account suspension.',
    ],
  },
  privacy: {
    title: 'Privacy Policy',
    points: [
      'Each account’s WhatsApp sessions, chat histories, API keys, and lead tags are strictly isolated per workspace.',
      'Credentials and API keys are masked in UI responses and stored with server-side encryption/hashing.',
      'Incoming messages and media are processed only to generate your configured AI replies, analytics, and webhooks.',
      'Deleting a workspace permanently removes its local session files, AI configs, templates, and chat histories.',
    ],
  },
  refund: {
    title: 'Refund & Cancellation Policy',
    points: [
      'Weekly Pro and Monthly Pro/Business plans are prepaid digital subscriptions activated immediately upon payment verification.',
      'You may choose not to renew at any time; your workspace automatically reverts to the Free Starter tier when the billing period expires.',
      'If a duplicate payment occurs or a verified ZapUPI payment fails to activate your plan, contact support with your Order ID and UTR for a full resolution or refund within 5–7 business days.',
    ],
  },
};

export default function LegalModal({ docKey, onClose }) {
  if (!docKey || !POLICIES[docKey]) return null;
  const doc = POLICIES[docKey];
  return (
    <div className="legal-modal-backdrop" onClick={onClose} role="dialog" aria-modal="true">
      <div className="card legal-modal" onClick={(e) => e.stopPropagation()}>
        <div className="card-header">
          <h2>{doc.title}</h2>
          <button type="button" className="btn btn-secondary btn-sm" onClick={onClose}>
            Close
          </button>
        </div>
        <ul className="legal-list">
          {doc.points.map((p, idx) => (
            <li key={idx}>{p}</li>
          ))}
        </ul>
      </div>
    </div>
  );
}
