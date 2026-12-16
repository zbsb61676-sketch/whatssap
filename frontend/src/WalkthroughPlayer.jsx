import { useEffect, useState } from 'react';

const SCENES = [
  {
    id: 'otp',
    step: '01',
    title: 'Sign In via WhatsApp OTP',
    subtitle: 'Enter your WhatsApp number and receive a 6-digit login code in seconds — no password needed.',
    durationMs: 4200,
  },
  {
    id: 'connect',
    step: '02',
    title: 'Link Your WhatsApp Device',
    subtitle: 'Open Device & Messaging, scan the live QR code (or 8-char pairing code), and go live.',
    durationMs: 4200,
  },
  {
    id: 'ai',
    step: '03',
    title: 'Enable AI Auto-Reply',
    subtitle: 'Turn on AI Auto-Reply, use the Shared Host Key, add your Knowledge Base, and reply 24/7.',
    durationMs: 4500,
  },
  {
    id: 'flows',
    step: '04',
    title: 'Run Visual Flows & Campaigns',
    subtitle: 'Send Quick Menus, capture leads, and launch paced 1-on-1 broadcasts with anti-ban delays.',
    durationMs: 4500,
  },
  {
    id: 'pwa',
    step: '05',
    title: 'Install as Desktop App',
    subtitle: 'Click "Install App" in Chrome or Edge to launch WhatsApp AI Studio in its own desktop window.',
    durationMs: 4200,
  },
];

export default function WalkthroughPlayer({ onGetStarted }) {
  const [index, setIndex] = useState(0);
  const [playing, setPlaying] = useState(true);

  useEffect(() => {
    if (!playing) return undefined;
    const timer = setTimeout(() => {
      setIndex((prev) => (prev + 1) % SCENES.length);
    }, SCENES[index].durationMs);
    return () => clearTimeout(timer);
  }, [index, playing]);

  const scene = SCENES[index];

  return (
    <div className="wt-player" role="region" aria-label="Interactive how-to-use video animation">
      {/* Top Player Bar */}
      <div className="wt-bar">
        <div className="wt-bar-left">
          <span className="wt-rec-dot" style={{ animationPlayState: playing ? 'running' : 'paused' }} />
          <strong>Interactive Guide · Step {scene.step} of 0{SCENES.length}</strong>
        </div>
        <div className="wt-bar-actions">
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={() => setIndex((prev) => (prev - 1 + SCENES.length) % SCENES.length)}
            aria-label="Previous step"
          >
            ◀ Prev
          </button>
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={() => setPlaying((p) => !p)}
          >
            {playing ? '❚❚ Pause' : '▶ Play'}
          </button>
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={() => setIndex((prev) => (prev + 1) % SCENES.length)}
            aria-label="Next step"
          >
            Next ▶
          </button>
        </div>
      </div>

      {/* Animated Stage */}
      <div className="wt-stage" key={scene.id}>
        <div className="wt-caption">
          <span className="wt-step-badge">Step {scene.step}</span>
          <h3>{scene.title}</h3>
          <p>{scene.subtitle}</p>
          {onGetStarted && (
            <button type="button" className="btn btn-primary btn-sm" onClick={onGetStarted}>
              Try This Now →
            </button>
          )}
        </div>

        <div className="wt-screen">
          {scene.id === 'otp' && (
            <div className="wt-anim-card">
              <div className="wt-mock-label">WhatsApp OTP Login</div>
              <div className="wt-mock-input wt-anim-type">+91 98765 43210</div>
              <div className="wt-mock-toast wt-anim-pop-1">
                <span>WhatsApp:</span> Your login OTP is <strong>482910</strong>
              </div>
              <div className="wt-mock-pill wt-anim-pop-2">✓ Verified · Opening Studio...</div>
            </div>
          )}

          {scene.id === 'connect' && (
            <div className="wt-anim-card">
              <div className="wt-mock-label">Device &amp; Messaging</div>
              <div className="wt-qr-box">
                <div className="wt-qr-grid" />
                <div className="wt-qr-scanline" />
              </div>
              <div className="wt-mock-pill wt-anim-pop-2">● CONNECTED · Ready to automate</div>
            </div>
          )}

          {scene.id === 'ai' && (
            <div className="wt-anim-card">
              <div className="wt-mock-label">AI Auto-Reply · Shared Host Key</div>
              <div className="wt-chat-row wt-chat-in wt-anim-pop-1">
                <strong>Customer:</strong> Hi, what are your timings &amp; pricing?
              </div>
              <div className="wt-typing wt-anim-pop-2">AI is typing<span>.</span><span>.</span><span>.</span></div>
              <div className="wt-chat-row wt-chat-out wt-anim-pop-3">
                <strong>AI Assistant:</strong> We are open 9 AM–8 PM! Plans start at ₹79 for 15 days.
              </div>
            </div>
          )}

          {scene.id === 'flows' && (
            <div className="wt-anim-card">
              <div className="wt-mock-label">Visual Flow Builder &amp; Campaigns</div>
              <div className="wt-flow-chain">
                <div className="wt-node wt-anim-pop-1">Trigger: "hi"</div>
                <span className="wt-arrow">→</span>
                <div className="wt-node wt-anim-pop-2">Quick Menu</div>
                <span className="wt-arrow">→</span>
                <div className="wt-node wt-node-accent wt-anim-pop-3">Book / Reply</div>
              </div>
              <div className="wt-progress-track wt-anim-pop-3">
                <div className="wt-progress-fill" />
              </div>
              <span className="muted" style={{ fontSize: 11.5 }}>Paced 1-on-1 Campaign: 48/50 sent safely</span>
            </div>
          )}

          {scene.id === 'pwa' && (
            <div className="wt-anim-card">
              <div className="wt-mock-label">Cloud Desktop App (PWA)</div>
              <div className="wt-pwa-window wt-anim-pop-1">
                <div className="wt-pwa-head">
                  <span className="wt-pwa-dot" />
                  <span>WhatsApp AI Studio</span>
                  <span className="wt-install-chip wt-anim-pop-2">✓ Installed</span>
                </div>
                <div className="wt-pwa-body">
                  <span>Runs in a dedicated desktop window · No .exe download needed</span>
                </div>
              </div>
            </div>
          )}
        </div>
      </div>

      {/* Timeline Tabs */}
      <div className="wt-timeline" role="tablist">
        {SCENES.map((s, idx) => (
          <button
            key={s.id}
            type="button"
            role="tab"
            aria-selected={idx === index}
            className={`wt-tab ${idx === index ? 'wt-tab-active' : ''}`}
            onClick={() => setIndex(idx)}
          >
            <span className="wt-tab-num">{s.step}</span>
            <span className="wt-tab-title">{s.title}</span>
            {idx === index && playing && (
              <span
                className="wt-tab-bar"
                style={{ animationDuration: `${s.durationMs}ms` }}
              />
            )}
          </button>
        ))}
      </div>
    </div>
  );
}
