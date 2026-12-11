import React from 'react';

export const DOCS_SECTIONS = [
  {
    id: 'otp-login',
    title: '1. Passwordless WhatsApp OTP Sign-In',
    summary:
      'Sign in or register in seconds using only your WhatsApp number. A 6-digit one-time code is delivered directly to your WhatsApp chat—no password required.',
    points: [
      'Enter your 10-digit or international WhatsApp number on the login card.',
      'Receive a 6-digit verification code on WhatsApp and verify instantly.',
      'Every login sends an IP, device, and exact-location alert to your registered number and appears in Active Login Devices.',
    ],
  },
  {
    id: 'flow-builder',
    title: '2. Visual Flow Builder (n8n-Style Nodes)',
    summary:
      'Design no-code automation workflows with Trigger, AI Reply, Quick Menu / Poll, IF Condition, Google Sheets Lookup, Delay, and Webhook nodes.',
    points: [
      'Connect nodes visually on an interactive canvas with drag-and-drop edges.',
      'Branch conversations automatically using IF conditions and {{variable}} interpolation.',
      'Combine deterministic Quick Menus with Nemotron 3 Ultra AI fallback.',
    ],
  },
  {
    id: 'quick-menus',
    title: '3. Interactive WhatsApp Polls & Quick Menus',
    summary:
      'Send native WhatsApp Polls and numbered Quick Menus so customers can tap an option instead of typing long replies.',
    points: [
      'Route poll votes and numbered selections directly into Flow Builder branches.',
      'Trigger instant product recommendations, appointment slots, or order lookups.',
    ],
  },
  {
    id: 'self-chat',
    title: '4. Self-Chat Remote Copilot',
    summary:
      'Control any customer conversation directly from your own WhatsApp Self-Chat using simple commands.',
    points: [
      'List active chats, inspect summaries, pause or resume AI takeover, switch tones, and tag leads.',
      'Customer messages are strictly blocked from accessing copilot commands.',
    ],
  },
  {
    id: 'sheets-api',
    title: '5. Google Sheets Sync, API Keys & Webhooks',
    summary:
      'Sync qualified leads and orders to Google Sheets automatically, or integrate external apps via Bearer API keys and HMAC-signed webhooks.',
    points: [
      'POST /api/v1/messages/send and POST /api/v1/leads/capture for external automations.',
      'Lookup live customer orders from Google Sheets inside AI replies or Flow nodes.',
    ],
  },
];

export const USE_CASE_ITEMS = [
  {
    badge: 'E-Commerce',
    title: 'Automated Order Tracking & Product Recommendations',
    description:
      'Connect your Google Sheet or store webhook so customers can check live order status, browse catalog items, and receive checkout links 24/7 on WhatsApp.',
    highlights: ['Live Order Lookup node', 'Product catalog AI matching', 'Cart & payment follow-up drips'],
  },
  {
    badge: 'Clinics & Salons',
    title: 'WhatsApp Appointment Booking & Reminders',
    description:
      'Let patients or clients pick available time slots via Quick Menus, confirm bookings automatically, and receive morning reminders.',
    highlights: ['Slot availability checks', 'Automated booking confirmations', 'Zero missed-appointment follow-ups'],
  },
  {
    badge: 'Real Estate',
    title: '24/7 Lead Qualification & Site Visit Scheduling',
    description:
      'Qualify buyer budget, preferred location, and timeline automatically, tag hot leads in CRM, and sync qualified prospects to Google Sheets.',
    highlights: ['Auto lead scoring & CRM tags', 'Instant Google Sheets sync', 'Human takeover anytime'],
  },
  {
    badge: 'SaaS & Agencies',
    title: 'Multi-Tenant WhatsApp Gateway & API Webhooks',
    description:
      'Run isolated workspaces per team or client with anti-ban Message Pacing, daily caps, quiet-hours protection, and developer REST APIs.',
    highlights: ['Isolated Postgres-backed sessions', 'Bearer API keys + HMAC webhooks', 'Anti-ban Message Pacer'],
  },
];

export default function PublicSeoPages({ page, onNavigateHome, onNavigatePage, onStartFree }) {
  const isDocs = page === 'docs';

  return (
    <div className="lp-seo-wrap">
      <div className="lp-seo-breadcrumb">
        <button type="button" className="btn btn-secondary btn-sm" onClick={onNavigateHome}>
          ← Back to Home
        </button>
        <div className="lp-seo-switch">
          <button
            type="button"
            className={`chip ${isDocs ? 'chip-active' : ''}`}
            onClick={() => onNavigatePage('docs')}
          >
            Documentation
          </button>
          <button
            type="button"
            className={`chip ${!isDocs ? 'chip-active' : ''}`}
            onClick={() => onNavigatePage('use-cases')}
          >
            Use Cases
          </button>
        </div>
      </div>

      {isDocs ? (
        <section className="lp-section">
          <div className="lp-section-head">
            <span className="eyebrow">Documentation</span>
            <h1>WhatsApp AI Studio Documentation &amp; API Guide</h1>
            <p className="lp-subtitle" style={{ margin: '8px auto 0' }}>
              Everything you need to connect WhatsApp, build visual flows, configure Quick Menus, and integrate REST APIs.
            </p>
          </div>
          <div className="lp-feature-grid">
            {DOCS_SECTIONS.map((sec) => (
              <article key={sec.id} className="lp-feature-card">
                <h3>{sec.title}</h3>
                <p>{sec.summary}</p>
                <ul className="lp-plan-features" style={{ marginTop: 10 }}>
                  {sec.points.map((pt) => (
                    <li key={pt}>✓ {pt}</li>
                  ))}
                </ul>
              </article>
            ))}
          </div>
          <div style={{ textAlign: 'center', marginTop: 28 }}>
            <button type="button" className="btn btn-primary" onClick={onStartFree}>
              Sign In with WhatsApp OTP →
            </button>
          </div>
        </section>
      ) : (
        <section className="lp-section">
          <div className="lp-section-head">
            <span className="eyebrow">Use Cases</span>
            <h1>WhatsApp AI Automation for Every Industry</h1>
            <p className="lp-subtitle" style={{ margin: '8px auto 0' }}>
              See how e-commerce stores, clinics, real estate teams, and SaaS businesses automate WhatsApp support and sales.
            </p>
          </div>
          <div className="lp-feature-grid">
            {USE_CASE_ITEMS.map((item) => (
              <article key={item.title} className="lp-feature-card">
                <span className="lp-eyebrow" style={{ marginBottom: 8 }}>{item.badge}</span>
                <h3>{item.title}</h3>
                <p>{item.description}</p>
                <ul className="lp-plan-features" style={{ marginTop: 10 }}>
                  {item.highlights.map((hl) => (
                    <li key={hl}>✓ {hl}</li>
                  ))}
                </ul>
              </article>
            ))}
          </div>
          <div style={{ textAlign: 'center', marginTop: 28 }}>
            <button type="button" className="btn btn-primary" onClick={onStartFree}>
              Launch Your WhatsApp Studio →
            </button>
          </div>
        </section>
      )}
    </div>
  );
}
