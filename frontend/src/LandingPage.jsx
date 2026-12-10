import React, { useState } from 'react';
import {
  BotIcon,
  ChatIcon,
  CheckIcon,
  CodeIcon,
  CreditCardIcon,
  LockIcon,
  LogoMark,
  MegaphoneIcon,
  MoonIcon,
  SunIcon,
  ZapIcon,
} from './Icons.jsx';

const FAQ_ITEMS = [
  {
    q: 'Is my WhatsApp number safe from bans?',
    a: 'Every workspace runs through an anti-ban Message Pacer with randomized delays, daily caps, quiet-hours protection, and strict group-blocking.',
  },
  {
    q: 'Are my chats, contacts, and API keys private?',
    a: 'Yes. Each user account has isolated workspaces, encrypted/hashed credentials, and separated Postgres-backed WhatsApp auth state.',
  },
  {
    q: 'Can I connect my website forms, Shopify, or n8n?',
    a: 'Yes. Generate a Bearer API key in API & Webhooks to send messages, capture inbound leads via /api/v1/leads/capture, or receive HMAC-signed webhooks.',
  },
  {
    q: 'How do Weekly and Monthly plans activate?',
    a: 'Select any Weekly or Monthly plan in Plans & Billing and pay via ZapUPI. Your quota and workspace limits activate automatically upon verification.',
  },
];

export default function LandingPage({
  auth,
  authMode,
  setAuthMode,
  authDisplayName,
  setAuthDisplayName,
  authUsername,
  setAuthUsername,
  authPassword,
  setAuthPassword,
  authConfirmPassword,
  setAuthConfirmPassword,
  authError,
  setAuthError,
  busyAction,
  handleAuthSubmit,
  publicPlans = [],
  theme,
  setTheme,
  onOpenLegal,
  requestPasswordRecovery,
  resetPasswordWithRecovery,
}) {
  const canRegister = auth.configured && auth.signupEnabled !== false;
  const [openFaq, setOpenFaq] = useState(0);
  const [recoveryOpen, setRecoveryOpen] = useState(false);
  const [recUser, setRecUser] = useState('');
  const [recCode, setRecCode] = useState('');
  const [recNewPass, setRecNewPass] = useState('');
  const [recStatus, setRecStatus] = useState(null);
  const [recBusy, setRecBusy] = useState(false);

  const jumpToAuth = (mode) => {
    if (mode && (mode === 'login' || canRegister)) {
      setAuthMode(mode);
      setAuthError(null);
    }
    if (typeof document !== 'undefined') {
      document.getElementById('auth-card')?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }
  };

  return (
    <div className="lp-page">
      {/* Top Marketing Navbar */}
      <header className="lp-nav">
        <div className="lp-nav-inner">
          <div className="lp-brand">
            <div className="brand-badge">
              <LogoMark size={20} />
            </div>
            <div>
              <strong>WhatsApp AI Studio</strong>
              <span>Desktop Studio Edition · Nemotron 3 Ultra</span>
            </div>
          </div>

          {auth.configured && (
            <nav className="lp-nav-links" aria-label="Landing sections">
              <a href="#features">Features</a>
              <a href="#how-it-works">How It Works</a>
              <a href="#pricing">Pricing</a>
              <a href="#faq">FAQ</a>
            </nav>
          )}

          <div className="lp-nav-actions">
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={() => setTheme((prev) => (prev === 'dark' ? 'light' : 'dark'))}
              title={`Switch to ${theme === 'dark' ? 'light' : 'dark'} mode`}
            >
              {theme === 'dark' ? <SunIcon /> : <MoonIcon />}
            </button>
            {auth.configured && (
              <button type="button" className="btn btn-secondary btn-sm" onClick={() => jumpToAuth('login')}>
                Sign In
              </button>
            )}
            {canRegister && (
              <button type="button" className="btn btn-primary btn-sm" onClick={() => jumpToAuth('register')}>
                Start Free
              </button>
            )}
          </div>
        </div>
      </header>

      {/* Hero + Auth Split */}
      <section className="lp-hero-section">
        <div className="lp-hero-grid">
          {auth.configured && (
            <div className="lp-hero-copy">
              <span className="lp-eyebrow">Windows Studio Interface · Visual Flow Builder &amp; Self-Chat Control</span>
              <h1>Edit WhatsApp Flows, AI Agents &amp; Live Chats Like a Desktop Studio</h1>
              <p className="lp-subtitle">
                Link private WhatsApp numbers in seconds. Build n8n-style node automations, control any customer chat from Self-Chat (`/chats`, `/send`, `/pause`), reply with Multimodal AI, and scale with paced campaigns.
              </p>

              <div className="lp-cta-row">
                {canRegister && (
                  <button type="button" className="btn btn-primary" onClick={() => jumpToAuth('register')}>
                    Launch Studio Free
                  </button>
                )}
                <a href="#pricing" className="btn btn-secondary">
                  View Weekly &amp; Monthly Plans
                </a>
              </div>

              <div className="lp-trust-row">
                <span><CheckIcon /> n8n-Style Flow Builder</span>
                <span><CheckIcon /> Self-Chat Remote Control</span>
                <span><CheckIcon /> Anti-Ban Pacer &amp; Quiet Hours</span>
              </div>

              {/* Windows Studio Framed Preview */}
              <div className="lp-win-frame">
                <div className="lp-win-bar">
                  <span>WhatsApp AI Studio · Flow Builder &amp; Self-Chat</span>
                  <span aria-hidden="true">─ □ ×</span>
                </div>
                <div className="lp-preview-card" style={{ border: 'none', borderRadius: 0, boxShadow: 'none' }}>
                  <div className="lp-preview-head">
                    <span className="dot" style={{ color: '#10b981' }} />
                    <strong>Live Studio Pipeline</strong>
                    <span className="mini-pill mini-polite">Flow + Self-Chat</span>
                  </div>
                  <div className="lp-preview-chat">
                    <div className="lp-bubble lp-bubble-in">
                      <strong>Self-Chat:</strong> <code>/chats</code> → <code>/send #1 Confirmed for tomorrow 11:00!</code>
                    </div>
                    <div className="lp-bubble lp-bubble-out">
                      <strong>Flow Engine:</strong> Trigger → IF &quot;price&quot; → Tag Hot Lead → Nemotron AI Reply delivered.
                    </div>
                  </div>
                </div>
              </div>
            </div>
          )}

          {/* Right Auth Card */}
          <div id="auth-card" className="card auth-card lp-auth-card">
            <span className="eyebrow">Private Multi-User WhatsApp Gateway</span>
            <h2>WhatsApp &amp; Nemotron Gateway</h2>
            <p className="status-hint">
              {!auth.configured
                ? 'First-time setup: create the administrator password to secure this gateway.'
                : authMode === 'register'
                ? 'Create your private account. Your WhatsApp devices, chats, and API keys remain isolated from other users.'
                : 'Sign in to manage your private WhatsApp workspaces and AI assistant.'}
            </p>

            {canRegister && (
              <div className="auth-tabs">
                <button
                  type="button"
                  className={`chip ${authMode === 'login' ? 'chip-active' : ''}`}
                  onClick={() => {
                    setAuthMode('login');
                    setAuthError(null);
                  }}
                >
                  Sign In
                </button>
                <button
                  type="button"
                  className={`chip ${authMode === 'register' ? 'chip-active' : ''}`}
                  onClick={() => {
                    setAuthMode('register');
                    setAuthError(null);
                  }}
                >
                  Create Account
                </button>
              </div>
            )}

            {authError && <div className="alert alert-error">{authError}</div>}

            <form className="send-form" onSubmit={handleAuthSubmit}>
              {auth.configured && authMode === 'register' && (
                <>
                  <label className="label">Display Name</label>
                  <input
                    type="text"
                    value={authDisplayName}
                    onChange={(e) => setAuthDisplayName(e.target.value)}
                    placeholder="Your name or business"
                  />
                </>
              )}

              {auth.configured && (
                <>
                  <label className="label">
                    Username{' '}
                    {authMode === 'login' && (
                      <span className="muted">(or &quot;admin&quot; for gateway owner)</span>
                    )}
                  </label>
                  <input
                    type="text"
                    value={authUsername}
                    onChange={(e) => setAuthUsername(e.target.value)}
                    placeholder={authMode === 'register' ? '3-24 chars: e.g. rohit_biz' : 'admin or username'}
                    required={authMode === 'register'}
                    autoFocus
                  />
                </>
              )}

              <label className="label">{!auth.configured ? 'Admin Password' : 'Password'}</label>
              <input
                type="password"
                value={authPassword}
                onChange={(e) => setAuthPassword(e.target.value)}
                placeholder="Minimum 6 characters"
                required
                autoFocus={!auth.configured}
              />

              {(!auth.configured || authMode === 'register') && (
                <>
                  <label className="label">Confirm Password</label>
                  <input
                    type="password"
                    value={authConfirmPassword}
                    onChange={(e) => setAuthConfirmPassword(e.target.value)}
                    placeholder="Re-enter password"
                    required
                  />
                </>
              )}

              <button type="submit" className="btn btn-primary" disabled={busyAction === 'auth'}>
                {busyAction === 'auth'
                  ? 'Please wait...'
                  : !auth.configured
                  ? 'Set Admin Password & Lock Gateway'
                  : authMode === 'register'
                  ? 'Create Private Account'
                  : 'Sign In'}
              </button>
            </form>

            {auth.configured && authMode === 'login' && (
              <div style={{ marginTop: 8 }}>
                <button
                  type="button"
                  className="link-btn"
                  onClick={() => {
                    setRecoveryOpen((p) => !p);
                    setRecStatus(null);
                  }}
                >
                  {recoveryOpen ? 'Hide Account Recovery' : 'Forgot password? Recover via WhatsApp OTP / Backup Code'}
                </button>
              </div>
            )}

            {recoveryOpen && auth.configured && authMode === 'login' && (
              <div className="send-form" style={{ marginTop: 10, paddingTop: 10, borderTop: '1px solid var(--border)' }}>
                {recStatus && (
                  <div className={`alert ${recStatus.type === 'error' ? 'alert-error' : 'alert-success'}`}>
                    {recStatus.text}
                  </div>
                )}
                <label className="label">Username (or &quot;admin&quot;)</label>
                <div className="btn-row">
                  <input
                    type="text"
                    value={recUser}
                    onChange={(e) => setRecUser(e.target.value)}
                    placeholder="Enter username"
                    style={{ flex: 1 }}
                  />
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    disabled={recBusy || !recUser.trim()}
                    onClick={async () => {
                      setRecBusy(true);
                      setRecStatus(null);
                      try {
                        const r = await requestPasswordRecovery?.(recUser);
                        setRecStatus({ type: 'success', text: r?.message || 'Recovery code sent if verified.' });
                      } catch (err) {
                        setRecStatus({ type: 'error', text: err.message });
                      } finally {
                        setRecBusy(false);
                      }
                    }}
                  >
                    Send OTP
                  </button>
                </div>
                <label className="label">6-Digit OTP or Backup Code</label>
                <input
                  type="text"
                  value={recCode}
                  onChange={(e) => setRecCode(e.target.value)}
                  placeholder="123456 or ABCD-1234"
                />
                <label className="label">New Password (min 6 chars)</label>
                <input
                  type="password"
                  value={recNewPass}
                  onChange={(e) => setRecNewPass(e.target.value)}
                  placeholder="New password"
                />
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  disabled={recBusy || !recUser.trim() || !recCode.trim() || recNewPass.length < 6}
                  onClick={async () => {
                    setRecBusy(true);
                    setRecStatus(null);
                    try {
                      await resetPasswordWithRecovery?.({
                        username: recUser,
                        code: recCode,
                        newPassword: recNewPass,
                      });
                    } catch (err) {
                      setRecStatus({ type: 'error', text: err.message });
                    } finally {
                      setRecBusy(false);
                    }
                  }}
                >
                  {recBusy ? 'Resetting...' : 'Reset Password & Sign In'}
                </button>
              </div>
            )}

            <div className="legal-links">
              <button type="button" className="link-btn" onClick={() => onOpenLegal('terms')}>Terms</button>
              <button type="button" className="link-btn" onClick={() => onOpenLegal('privacy')}>Privacy</button>
              <button type="button" className="link-btn" onClick={() => onOpenLegal('refund')}>Refunds</button>
            </div>
          </div>
        </div>
      </section>

      {auth.configured && (
        <>
          {/* 6-Card Bento Features */}
          <section id="features" className="lp-section">
            <div className="lp-section-head">
              <span className="eyebrow">Everything You Need</span>
              <h2>Built for High-Converting WhatsApp Automation</h2>
            </div>
            <div className="lp-bento">
              <div className="lp-bento-card">
                <span className="feat-icon"><BotIcon /></span>
                <h3>Multimodal Nemotron AI</h3>
                <p>Understands text, photos, voice notes, PDFs, stickers, and YouTube/web links — and replies with text, voice notes, or generated images.</p>
              </div>
              <div className="lp-bento-card">
                <span className="feat-icon"><ChatIcon /></span>
                <h3>CRM Funnel &amp; Drip Sequences</h3>
                <p>Auto-qualify leads into New, Interested, Follow-Up, or Converted stages and run multi-step drips that pause when customers reply.</p>
              </div>
              <div className="lp-bento-card">
                <span className="feat-icon"><ZapIcon /></span>
                <h3>Booking Slots &amp; Order Lookup</h3>
                <p>Let AI check your open consultation slots, confirm bookings with pre-call reminders, and query live e-commerce order tracking.</p>
              </div>
              <div className="lp-bento-card">
                <span className="feat-icon"><MegaphoneIcon /></span>
                <h3>Paced Campaigns &amp; Templates</h3>
                <p>Upload CSV lists, personalize with {'{name}'}, reuse saved media templates, and send safely with randomized anti-ban delays.</p>
              </div>
              <div className="lp-bento-card">
                <span className="feat-icon"><CodeIcon /></span>
                <h3>REST API &amp; HMAC Webhooks</h3>
                <p>Capture website/Shopify leads via /api/v1/leads/capture and stream incoming/qualified events to n8n, Zapier, or your CRM.</p>
              </div>
              <div className="lp-bento-card">
                <span className="feat-icon"><LockIcon /></span>
                <h3>Team Seats &amp; Postgres Isolation</h3>
                <p>Invite teammates into shared workspaces with strict tenant isolation, persistent Baileys auth, and zero shared state leaks.</p>
              </div>
            </div>
          </section>

          {/* 3-Step How It Works */}
          <section id="how-it-works" className="lp-section lp-section-alt">
            <div className="lp-section-head">
              <span className="eyebrow">3-Minute Setup</span>
              <h2>Go Live in Three Simple Steps</h2>
            </div>
            <div className="lp-steps-grid">
              <div className="lp-step-card">
                <span className="lp-step-num">01</span>
                <h3>Link Your WhatsApp</h3>
                <p>Scan a QR code or enter an 8-character pairing code to connect your number with Postgres-backed session persistence.</p>
              </div>
              <div className="lp-step-card">
                <span className="lp-step-num">02</span>
                <h3>Train AI &amp; Connect Store</h3>
                <p>Import your FAQ PDF or website URL into the Knowledge Base and toggle Booking Slots or Order Lookup.</p>
              </div>
              <div className="lp-step-card">
                <span className="lp-step-num">03</span>
                <h3>Automate &amp; Convert</h3>
                <p>Launch paced campaigns, auto-qualify leads, trigger multi-step drips, and scale anytime with ZapUPI plans.</p>
              </div>
            </div>
          </section>

          {/* Pricing Section */}
          {publicPlans.length > 0 && (
            <section id="pricing" className="lp-section">
              <div className="lp-section-head">
                <span className="eyebrow">Simple Pricing</span>
                <h2>Start Free, Upgrade Weekly or Monthly</h2>
              </div>
              <div className="plans-grid">
                {publicPlans.map((p) => (
                  <div key={p.id} className={`plan-card ${p.id === 'monthly_pro' ? 'plan-card-active' : ''}`}>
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
                          <span className="muted">/ {p.billingCycle === 'weekly' ? 'week' : 'month'} (${p.priceUsd})</span>
                        </>
                      )}
                    </div>
                    <ul className="plan-features">
                      {(p.features || []).map((f, idx) => (
                        <li key={idx}>✓ {f}</li>
                      ))}
                    </ul>
                    {canRegister && (
                      <button
                        type="button"
                        className={`btn btn-sm ${p.id === 'monthly_pro' ? 'btn-primary' : 'btn-secondary'}`}
                        onClick={() => jumpToAuth('register')}
                      >
                        {p.priceInr === 0 ? 'Start Free' : `Choose ${p.name}`}
                      </button>
                    )}
                  </div>
                ))}
              </div>
            </section>
          )}

          {/* FAQ Section */}
          <section id="faq" className="lp-section lp-section-alt">
            <div className="lp-section-head">
              <span className="eyebrow">Questions</span>
              <h2>Frequently Asked Questions</h2>
            </div>
            <div className="lp-faq-list">
              {FAQ_ITEMS.map((item, idx) => (
                <div key={idx} className="lp-faq-item">
                  <button
                    type="button"
                    className="lp-faq-q"
                    onClick={() => setOpenFaq((prev) => (prev === idx ? -1 : idx))}
                  >
                    <span>{item.q}</span>
                    <span>{openFaq === idx ? '−' : '+'}</span>
                  </button>
                  {openFaq === idx && <p className="lp-faq-a">{item.a}</p>}
                </div>
              ))}
            </div>
          </section>

          {/* Footer */}
          <footer className="lp-footer">
            <div className="lp-footer-inner">
              <span>© {new Date().getFullYear()} WhatsApp AI Studio · Multi-User Gateway</span>
              <div className="legal-links" style={{ marginTop: 0 }}>
                <button type="button" className="link-btn" onClick={() => onOpenLegal('terms')}>Terms of Service</button>
                <button type="button" className="link-btn" onClick={() => onOpenLegal('privacy')}>Privacy Policy</button>
                <button type="button" className="link-btn" onClick={() => onOpenLegal('refund')}>Refund Policy</button>
              </div>
            </div>
          </footer>
        </>
      )}
    </div>
  );
}
