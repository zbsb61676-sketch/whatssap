import React, { lazy, Suspense, useEffect, useState } from 'react';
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
import { usePwaInstall } from './hooks/usePwaInstall.js';

const PublicSeoPages = lazy(() => import('./PublicSeoPages.jsx'));
const WalkthroughPlayer = lazy(() => import('./WalkthroughPlayer.jsx'));

function resolveRoutePage() {
  if (typeof window === 'undefined') return 'home';
  const p = window.location.pathname.replace(/\/+$/, '');
  if (p === '/docs') return 'docs';
  if (p === '/use-cases') return 'use-cases';
  return 'home';
}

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
  requestPhoneOtpLogin,
  verifyPhoneOtpLogin,
}) {
  const canRegister = auth.configured && auth.signupEnabled !== false;
  const [openFaq, setOpenFaq] = useState(0);
  const [loginMethod, setLoginMethod] = useState('otp'); // 'otp' | 'password'
  const [otpPhone, setOtpPhone] = useState('');
  const [otpCode, setOtpCode] = useState('');
  const [otpName, setOtpName] = useState('');
  const [otpSentInfo, setOtpSentInfo] = useState(null);
  const [otpStatus, setOtpStatus] = useState(null);
  const [otpBusy, setOtpBusy] = useState(false);
  const [recoveryOpen, setRecoveryOpen] = useState(false);
  const [recUser, setRecUser] = useState('');
  const [recCode, setRecCode] = useState('');
  const [recNewPass, setRecNewPass] = useState('');
  const [recStatus, setRecStatus] = useState(null);
  const [recBusy, setRecBusy] = useState(false);
  const [activePage, setActivePage] = useState(resolveRoutePage);
  const { canInstall, isStandalone, promptInstall } = usePwaInstall();

  useEffect(() => {
    if (typeof window === 'undefined') return undefined;
    const onPop = () => setActivePage(resolveRoutePage());
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, []);

  useEffect(() => {
    if (typeof document === 'undefined') return;
    if (activePage === 'docs') {
      document.title = 'Documentation · WhatsApp AI Studio';
    } else if (activePage === 'use-cases') {
      document.title = 'Use Cases · WhatsApp AI Studio';
    } else {
      document.title = 'WhatsApp AI Studio · Multi-User Gateway';
    }
  }, [activePage]);

  const navigateTo = (page, hashId = null) => {
    setActivePage(page);
    if (typeof window !== 'undefined') {
      const targetPath = page === 'docs' ? '/docs' : page === 'use-cases' ? '/use-cases' : '/';
      if (window.location.pathname !== targetPath) {
        window.history.pushState({}, '', targetPath);
      }
      if (hashId) {
        setTimeout(() => document.getElementById(hashId)?.scrollIntoView({ behavior: 'smooth' }), 40);
      } else {
        window.scrollTo({ top: 0, behavior: 'smooth' });
      }
    }
  };

  const jumpToAuth = (mode) => {
    if (activePage !== 'home') {
      navigateTo('home', 'auth-card');
    }
    if (mode && (mode === 'login' || canRegister)) {
      setAuthMode(mode);
      setAuthError(null);
    }
    if (typeof document !== 'undefined') {
      setTimeout(() => {
        document.getElementById('auth-card')?.scrollIntoView({ behavior: 'smooth', block: 'center' });
      }, activePage !== 'home' ? 60 : 0);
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
              <span>Cloud Desktop App · Smart AI Gateway</span>
            </div>
          </div>

          {auth.configured && (
            <nav className="lp-nav-links" aria-label="Landing sections">
              <a href="#features" onClick={(e) => { e.preventDefault(); navigateTo('home', 'features'); }}>Features</a>
              <a href="#how-it-works" onClick={(e) => { e.preventDefault(); navigateTo('home', 'how-it-works'); }}>How It Works</a>
              <a href="#pricing" onClick={(e) => { e.preventDefault(); navigateTo('home', 'pricing'); }}>Pricing</a>
              <a href="/use-cases" onClick={(e) => { e.preventDefault(); navigateTo('use-cases'); }}>Use Cases</a>
              <a href="/docs" onClick={(e) => { e.preventDefault(); navigateTo('docs'); }}>Docs</a>
            </nav>
          )}

          <div className="lp-nav-actions">
            {canInstall && !isStandalone && (
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={promptInstall}
                title="Install WhatsApp AI Studio as a standalone Desktop App"
              >
                Install Desktop App
              </button>
            )}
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

      <main>
        {activePage !== 'home' ? (
          <Suspense fallback={null}>
            <PublicSeoPages
              page={activePage}
              onNavigateHome={() => navigateTo('home')}
              onNavigatePage={(p) => navigateTo(p)}
              onStartFree={() => jumpToAuth('login')}
            />
          </Suspense>
        ) : (
        <>
        {/* Hero + Auth Split */}
        <section className="lp-hero-section">
        <div className="lp-hero-grid">
          {auth.configured && (
            <div className="lp-hero-copy">
              <span className="lp-eyebrow">Installable Cloud Desktop App · WhatsApp OTP Sign-In</span>
              <h1>Visual WhatsApp Flows, AI Agents &amp; Instant OTP Access</h1>
              <p className="lp-subtitle">
                Sign in with your WhatsApp number in seconds. Build n8n-style node workflows, send Polls &amp; Quick Menus, control any chat from Self-Chat, sync leads to Google Sheets, and protect every login with live IP &amp; device alerts.
              </p>

              <div className="lp-cta-row">
                {canRegister && (
                  <button
                    type="button"
                    className="btn btn-primary"
                    onClick={() => {
                      setLoginMethod('otp');
                      jumpToAuth('login');
                    }}
                  >
                    Sign In with WhatsApp OTP
                  </button>
                )}
                <a href="#pricing" className="btn btn-secondary">
                  View Weekly &amp; Monthly Plans
                </a>
              </div>

              <div className="lp-trust-row">
                <span><CheckIcon /> Passwordless WhatsApp OTP</span>
                <span><CheckIcon /> Flow Builder &amp; Quick Menus</span>
                <span><CheckIcon /> Live IP &amp; Device Login Alerts</span>
              </div>

              {/* Windows Studio Framed Preview */}
              <div className="lp-win-frame">
                <div className="lp-win-bar">
                  <span>WhatsApp AI Studio · Cloud Desktop App</span>
                  <span className="mini-pill mini-polite" style={{ fontSize: 10 }}>Zero Download · Installable PWA</span>
                </div>
                <div className="lp-preview-card" style={{ border: 'none', borderRadius: 0, boxShadow: 'none' }}>
                  <div className="lp-preview-head">
                    <span className="dot" style={{ color: '#10b981' }} />
                    <strong>Flow Builder + Self-Chat + Security</strong>
                    <span className="mini-pill mini-polite">Realtime Live</span>
                  </div>
                  <div className="lp-preview-chat">
                    <div className="lp-bubble lp-bubble-in">
                      <strong>Customer:</strong> <code>hi</code> → <strong>Quick Menu:</strong> 1️⃣ Pricing · 2️⃣ Book Demo · 3️⃣ Support
                    </div>
                    <div className="lp-bubble lp-bubble-out">
                      <strong>Security &amp; Sync:</strong> Row appended to Google Sheets · Login alert sent with exact IP &amp; Map link.
                    </div>
                  </div>
                </div>
              </div>
            </div>
          )}

          {/* Right Auth Card */}
          <div id="auth-card" className="card auth-card lp-auth-card">
            <span className="eyebrow">Private Multi-User WhatsApp Gateway</span>
            <h2>WhatsApp &amp; AI Automation Gateway</h2>
            <p className="status-hint">
              {!auth.configured
                ? 'First-time setup: create the administrator password to secure this gateway.'
                : authMode === 'register'
                ? 'Create your private account. Your WhatsApp devices, chats, and API keys remain isolated from other users.'
                : 'Sign in to manage your private WhatsApp workspaces and AI assistant.'}
            </p>

            {auth.configured && (
              <div className="auth-tabs">
                <button
                  type="button"
                  className={`chip ${authMode === 'login' && loginMethod === 'otp' ? 'chip-active' : ''}`}
                  onClick={() => {
                    setAuthMode('login');
                    setLoginMethod('otp');
                    setAuthError(null);
                  }}
                >
                  WhatsApp OTP
                </button>
                <button
                  type="button"
                  className={`chip ${authMode === 'login' && loginMethod === 'password' ? 'chip-active' : ''}`}
                  onClick={() => {
                    setAuthMode('login');
                    setLoginMethod('password');
                    setAuthError(null);
                  }}
                >
                  Password
                </button>
                {canRegister && (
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
                )}
              </div>
            )}

            {auth.configured && authMode === 'login' && loginMethod === 'otp' ? (
              <div className="send-form">
                {otpStatus && (
                  <div className={`alert ${otpStatus.type === 'error' ? 'alert-error' : 'alert-success'}`}>
                    {otpStatus.text}
                  </div>
                )}

                <label className="label">WhatsApp Number (with country code)</label>
                <div className="btn-row">
                  <input
                    type="text"
                    value={otpPhone}
                    onChange={(e) => setOtpPhone(e.target.value)}
                    placeholder="919876543210"
                    style={{ flex: 1 }}
                  />
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    disabled={otpBusy || !otpPhone.trim()}
                    onClick={async () => {
                      setOtpBusy(true);
                      setOtpStatus(null);
                      try {
                        const r = await requestPhoneOtpLogin?.(otpPhone);
                        setOtpSentInfo(r);
                        setOtpStatus({
                          type: 'success',
                          text: `6-digit OTP sent to ${r?.phoneMasked || otpPhone} on WhatsApp.`,
                        });
                      } catch (err) {
                        setOtpStatus({ type: 'error', text: err.message });
                      } finally {
                        setOtpBusy(false);
                      }
                    }}
                  >
                    {otpBusy ? 'Sending...' : otpSentInfo ? 'Resend OTP' : 'Send OTP'}
                  </button>
                </div>

                {otpSentInfo?.isNewAccount && (
                  <>
                    <label className="label">Your Name (new account)</label>
                    <input
                      type="text"
                      value={otpName}
                      onChange={(e) => setOtpName(e.target.value)}
                      placeholder="Your name or business"
                    />
                  </>
                )}

                <label className="label">6-Digit WhatsApp OTP</label>
                <input
                  type="text"
                  value={otpCode}
                  onChange={(e) => setOtpCode(e.target.value)}
                  placeholder="Enter 6-digit OTP"
                />

                <button
                  type="button"
                  className="btn btn-primary"
                  disabled={otpBusy || !otpPhone.trim() || !otpCode.trim()}
                  onClick={async () => {
                    setOtpBusy(true);
                    setOtpStatus(null);
                    try {
                      await verifyPhoneOtpLogin?.({
                        phone: otpPhone,
                        code: otpCode,
                        displayName: otpName,
                      });
                    } catch (err) {
                      setOtpStatus({ type: 'error', text: err.message });
                    } finally {
                      setOtpBusy(false);
                    }
                  }}
                >
                  {otpBusy ? 'Verifying...' : 'Verify OTP & Sign In'}
                </button>
                <p className="muted" style={{ fontSize: 12, margin: 0 }}>
                  Admin or password-only accounts can switch to the <strong>Password</strong> tab above.
                </p>
              </div>
            ) : (
              <>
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
              </>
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
                <h3>Multimodal WhatsApp AI</h3>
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
              <span className="eyebrow">Video Walkthrough · 3-Minute Setup</span>
              <h2>Watch How to Use WhatsApp AI Studio</h2>
            </div>
            <Suspense fallback={<div className="card">Loading interactive guide...</div>}>
              <WalkthroughPlayer onGetStarted={() => jumpToAuth(canRegister ? 'register' : 'login')} />
            </Suspense>
            <div className="lp-steps-grid" style={{ marginTop: 22 }}>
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
                <h2>Simple 15-Day, Weekly &amp; Monthly Plans</h2>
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
                          <span className="muted">
                            / {p.billingCycle === 'weekly' ? 'week' : p.billingCycle === 'monthly' ? 'month' : p.billingCycle} (${p.priceUsd})
                          </span>
                        </>
                      )}
                    </div>
                    {p.audience && (
                      <p className="muted" style={{ fontSize: 12, margin: '4px 0 8px' }}>
                        Best for: {p.audience}
                      </p>
                    )}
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
                <a className="link-btn" href="/docs" onClick={(e) => { e.preventDefault(); navigateTo('docs'); }}>Docs</a>
                <a className="link-btn" href="/use-cases" onClick={(e) => { e.preventDefault(); navigateTo('use-cases'); }}>Use Cases</a>
                <button type="button" className="link-btn" onClick={() => onOpenLegal('terms')}>Terms of Service</button>
                <button type="button" className="link-btn" onClick={() => onOpenLegal('privacy')}>Privacy Policy</button>
                <button type="button" className="link-btn" onClick={() => onOpenLegal('refund')}>Refund Policy</button>
              </div>
            </div>
          </footer>
        </>
      )}
      </>
      )}
      </main>
    </div>
  );
}
