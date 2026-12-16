import { useEffect, useRef, useState } from 'react';

const SCENES = [
  {
    id: 'device',
    step: '01',
    nav: 'Device & Messaging',
    title: 'Device & Messaging · Link WhatsApp in Seconds',
    subtitle: 'Scan the live QR code (or 8-char Pairing Code) to connect your number, then send messages & attachments directly.',
    narration: 'Step 1: Device and Messaging. Open Device and Messaging, scan the live QR code or enter an 8-character pairing code from WhatsApp Linked Devices to connect your number.',
    durationMs: 3600,
  },
  {
    id: 'ai',
    step: '02',
    nav: 'AI & Automation',
    title: 'AI & Automation · 24/7 Smart Auto-Reply',
    subtitle: 'Enable AI Auto-Reply, pick Shared Host Key (included) or your own key, add your Knowledge Base, and reply instantly.',
    narration: 'Step 2: AI and Automation. Turn on AI Auto-Reply, choose the included Shared Host Key, add your business Knowledge Base, and your WhatsApp will reply to customers 24/7.',
    durationMs: 3600,
  },
  {
    id: 'flows',
    step: '03',
    nav: 'Flow Builder',
    title: 'Flow Builder · Visual Nodes & Quick Menus',
    subtitle: 'Build n8n-style trigger -> menu -> reply workflows that route customer replies automatically.',
    narration: 'Step 3: Flow Builder. Create visual trigger, quick menu, and auto-reply workflows so customer messages are routed automatically.',
    durationMs: 3600,
  },
  {
    id: 'vault',
    step: '04',
    nav: 'Media Vault',
    title: 'Media Vault · Auto-Send Brochures & Images',
    subtitle: 'Store PDFs, price lists, and product images with keyword tags so AI sends the exact file when asked.',
    narration: 'Step 4: Media Vault. Upload your PDFs, brochures, and product images with keyword tags so the AI sends the right file automatically.',
    durationMs: 3400,
  },
  {
    id: 'campaigns',
    step: '05',
    nav: 'Campaigns',
    title: 'Campaigns · Paced 1-on-1 Broadcasts',
    subtitle: 'Send personalized {name} updates to opted-in contacts with randomized anti-ban delays and daily caps.',
    narration: 'Step 5: Campaigns. Upload opted-in contacts and send personalized one-on-one broadcasts with built-in anti-ban delays.',
    durationMs: 3400,
  },
  {
    id: 'chats',
    step: '06',
    nav: 'Chats & Leads',
    title: 'Chats & Leads · Live CRM & Human Takeover',
    subtitle: 'Inspect conversations, tag HOT/BOOKED leads, export CSVs, and pause AI anytime to reply manually.',
    narration: 'Step 6: Chats and Leads. View live conversations, tag hot leads, export to CSV, or pause AI anytime to reply yourself.',
    durationMs: 3400,
  },
  {
    id: 'api',
    step: '07',
    nav: 'API & Webhooks',
    title: 'API & Webhooks · Connect Your Store or CRM',
    subtitle: 'Capture website leads via /api/v1/leads/capture and stream real-time HMAC webhook events.',
    narration: 'Step 7: API and Webhooks. Connect your website or CRM using your developer API key and real-time HMAC webhooks.',
    durationMs: 3400,
  },
  {
    id: 'plans',
    step: '08',
    nav: 'Plans & Billing',
    title: 'Plans & Billing · Start at ₹79 & Install Desktop App',
    subtitle: 'Pick 15-Day Starter (₹79), Weekly Pro (₹149), or Monthly plans and click Install App for a standalone Desktop window.',
    narration: 'Step 8: Plans and Billing. Start with the 15-Day Starter at 79 rupees or upgrade anytime, and click Install App to run WhatsApp AI Studio as a standalone desktop app.',
    durationMs: 3600,
  },
];

export default function WalkthroughPlayer({ onGetStarted, fullView = false }) {
  const [index, setIndex] = useState(0);
  const [playing, setPlaying] = useState(true);
  const [voiceEnabled, setVoiceEnabled] = useState(false);
  const [autoScrollPage, setAutoScrollPage] = useState(false);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const playerRef = useRef(null);
  const sidebarRef = useRef(null);
  const timelineRef = useRef(null);
  const speechSupported = typeof window !== 'undefined' && 'speechSynthesis' in window;

  useEffect(() => {
    const onFsChange = () => setIsFullscreen(Boolean(document.fullscreenElement));
    document.addEventListener('fullscreenchange', onFsChange);
    return () => document.removeEventListener('fullscreenchange', onFsChange);
  }, []);

  const toggleFullscreen = async () => {
    try {
      if (!document.fullscreenElement && playerRef.current?.requestFullscreen) {
        await playerRef.current.requestFullscreen();
      } else if (document.fullscreenElement && document.exitFullscreen) {
        await document.exitFullscreen();
      }
    } catch {
      // Ignore fullscreen permission errors
    }
  };

  const advanceScene = () => {
    setIndex((prev) => {
      const next = (prev + 1) % SCENES.length;
      if (autoScrollPage && next === 0 && typeof document !== 'undefined') {
        const heroEl = document.querySelector('.lp-hero-section');
        heroEl?.scrollIntoView({ behavior: 'smooth', block: 'start' });
      }
      return next;
    });
  };

  useEffect(() => {
    if (!speechSupported) return undefined;
    window.speechSynthesis.cancel();
    if (!voiceEnabled) return undefined;

    let cancelled = false;
    const utter = new SpeechSynthesisUtterance(SCENES[index].narration);
    utter.lang = 'en-IN';
    utter.rate = 1.0;
    utter.onend = () => {
      if (!cancelled && playing) {
        advanceScene();
      }
    };
    window.speechSynthesis.speak(utter);

    return () => {
      cancelled = true;
      window.speechSynthesis.cancel();
    };
  }, [index, voiceEnabled, playing, speechSupported]);

  useEffect(() => {
    if (!playing || voiceEnabled) return undefined;
    const timer = setTimeout(advanceScene, SCENES[index].durationMs);
    return () => clearTimeout(timer);
  }, [index, playing, voiceEnabled, autoScrollPage]);

  // Automatically scroll active sidebar item & timeline tab into view inside their containers
  useEffect(() => {
    const sideBtn = sidebarRef.current?.children?.[index];
    if (sideBtn && sidebarRef.current) {
      const box = sidebarRef.current;
      if (box.scrollWidth > box.clientWidth) {
        box.scrollTo({
          left: Math.max(0, sideBtn.offsetLeft - box.clientWidth / 2 + sideBtn.clientWidth / 2),
          behavior: 'smooth',
        });
      }
      if (box.scrollHeight > box.clientHeight) {
        box.scrollTo({
          top: Math.max(0, sideBtn.offsetTop - box.clientHeight / 2 + sideBtn.clientHeight / 2),
          behavior: 'smooth',
        });
      }
    }

    const tabBtn = timelineRef.current?.children?.[index];
    if (tabBtn && timelineRef.current) {
      const box = timelineRef.current;
      if (box.scrollWidth > box.clientWidth) {
        box.scrollTo({
          left: Math.max(0, tabBtn.offsetLeft - box.clientWidth / 2 + tabBtn.clientWidth / 2),
          behavior: 'smooth',
        });
      }
    }
  }, [index]);

  const scene = SCENES[index];

  return (
    <div
      ref={playerRef}
      className={`wt-player ${fullView ? 'wt-player-full' : ''}`}
      role="region"
      aria-label="Interactive full-view tour of all WhatsApp AI Studio pages"
    >
      {/* Top Player Bar */}
      <div className="wt-bar">
        <div className="wt-bar-left">
          <span className="wt-rec-dot" style={{ animationPlayState: playing ? 'running' : 'paused' }} />
          <strong>WhatsApp AI Studio · Live Page Tour ({scene.step}/0{SCENES.length})</strong>
          <span className="mini-pill mini-polite" style={{ fontSize: 10.5 }}>{scene.nav}</span>
        </div>
        <div className="wt-bar-actions">
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={() => setIndex((prev) => (prev - 1 + SCENES.length) % SCENES.length)}
            aria-label="Previous page"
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
            aria-label="Next page"
          >
            Next ▶
          </button>
          {speechSupported && (
            <button
              type="button"
              className={`btn btn-sm ${voiceEnabled ? 'btn-primary' : 'btn-secondary'}`}
              onClick={() => setVoiceEnabled((v) => !v)}
              title="Toggle spoken voice guide for every step"
            >
              {voiceEnabled ? '🔊 Voice: ON' : '🔇 Voice Guide'}
            </button>
          )}
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={() => setAutoScrollPage((v) => !v)}
            title="Automatically scroll down to Sign In after completing the tour"
          >
            {autoScrollPage ? 'Auto-Scroll: ON' : 'Auto-Scroll: OFF'}
          </button>
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={() => {
              document.querySelector('.lp-hero-section')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
            }}
            title="Scroll smoothly to Sign In & Plans"
          >
            Sign In ↓
          </button>
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={toggleFullscreen}
            title="Toggle browser fullscreen"
          >
            {isFullscreen ? '✕ Exit Fullscreen' : '⛶ Fullscreen'}
          </button>
        </div>
      </div>

      {/* Full-View Desktop Studio Frame: Mini Sidebar + Animated Page */}
      <div className="wt-studio-body">
        <aside ref={sidebarRef} className="wt-mini-sidebar" aria-label="Studio pages">
          {SCENES.map((s, idx) => (
            <button
              key={s.id}
              type="button"
              className={`wt-side-btn ${idx === index ? 'wt-side-btn-active' : ''}`}
              onClick={() => setIndex(idx)}
            >
              <span className="wt-tab-num">{s.step}</span>
              <span>{s.nav}</span>
            </button>
          ))}
        </aside>

        <div className="wt-stage" key={scene.id}>
          <div className="wt-caption">
            <span className="wt-step-badge">Page {scene.step} · {scene.nav}</span>
            <h3>{scene.title}</h3>
            <p>{scene.subtitle}</p>
            <div className="btn-row">
              {onGetStarted && (
                <button type="button" className="btn btn-primary btn-sm" onClick={onGetStarted}>
                  Try {scene.nav} →
                </button>
              )}
              {speechSupported && !voiceEnabled && (
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={() => setVoiceEnabled(true)}
                >
                  🔊 Hear Voice Guide
                </button>
              )}
            </div>
          </div>

          <div className="wt-screen">
            {scene.id === 'device' && (
              <div className="wt-anim-card">
                <div className="wt-mock-label">Device &amp; Messaging</div>
                <div className="wt-qr-box">
                  <div className="wt-qr-grid" />
                  <div className="wt-qr-scanline" />
                </div>
                <div className="wt-mock-pill wt-anim-pop-2">● CONNECTED · +91 98765 43210</div>
                <div className="wt-mock-toast wt-anim-pop-3">Sent welcome message + PDF brochure</div>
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
                  <strong>AI Assistant:</strong> Open 9 AM–8 PM! Plans start at ₹79 for 15 days.
                </div>
              </div>
            )}

            {scene.id === 'flows' && (
              <div className="wt-anim-card">
                <div className="wt-mock-label">Visual Flow Builder</div>
                <div className="wt-flow-chain">
                  <div className="wt-node wt-anim-pop-1">Trigger: "hi"</div>
                  <span className="wt-arrow">→</span>
                  <div className="wt-node wt-anim-pop-2">Quick Menu</div>
                  <span className="wt-arrow">→</span>
                  <div className="wt-node wt-node-accent wt-anim-pop-3">Book / Reply</div>
                </div>
                <div className="wt-mock-toast wt-anim-pop-3">Customer tapped "1 · Pricing" → Auto-routed</div>
              </div>
            )}

            {scene.id === 'vault' && (
              <div className="wt-anim-card">
                <div className="wt-mock-label">Media Vault</div>
                <div className="wt-mock-toast wt-anim-pop-1">
                  <strong>catalog.pdf</strong> · Keywords: <code>catalog, price, menu</code>
                </div>
                <div className="wt-mock-toast wt-anim-pop-2">
                  <strong>offer-banner.png</strong> · Keywords: <code>offer, discount</code>
                </div>
                <div className="wt-mock-pill wt-anim-pop-3">✓ Auto-attached in AI replies</div>
              </div>
            )}

            {scene.id === 'campaigns' && (
              <div className="wt-anim-card">
                <div className="wt-mock-label">Paced 1-on-1 Campaigns</div>
                <div className="wt-mock-input wt-anim-pop-1">Hi {'{name}'}, weekend offer is live!</div>
                <div className="wt-progress-track wt-anim-pop-2">
                  <div className="wt-progress-fill" />
                </div>
                <div className="wt-mock-pill wt-anim-pop-3">48 / 50 sent · Anti-ban pacer active</div>
              </div>
            )}

            {scene.id === 'chats' && (
              <div className="wt-anim-card">
                <div className="wt-mock-label">Chats &amp; Leads CRM</div>
                <div className="wt-chat-row wt-chat-in wt-anim-pop-1">
                  <strong>Aarav Sharma</strong> · <span className="mini-pill mini-polite">HOT</span>
                </div>
                <div className="wt-chat-row wt-chat-out wt-anim-pop-2">
                  <strong>Priya Verma</strong> · <span className="mini-pill">BOOKED · Tomorrow 4 PM</span>
                </div>
                <div className="wt-mock-pill wt-anim-pop-3">✓ Synced to CSV &amp; Google Sheets</div>
              </div>
            )}

            {scene.id === 'api' && (
              <div className="wt-anim-card">
                <div className="wt-mock-label">Developer API &amp; Outbound Webhooks</div>
                <div className="wt-mock-input wt-anim-pop-1">POST /api/v1/leads/capture → 200 OK</div>
                <div className="wt-mock-toast wt-anim-pop-2">
                  Webhook: <code>lead.qualified</code> signed with HMAC-SHA256
                </div>
              </div>
            )}

            {scene.id === 'plans' && (
              <div className="wt-anim-card">
                <div className="wt-mock-label">Plans &amp; Installable Desktop App</div>
                <div className="wt-pwa-window wt-anim-pop-1">
                  <div className="wt-pwa-head">
                    <span className="wt-pwa-dot" />
                    <span>WhatsApp AI Studio</span>
                    <span className="wt-install-chip wt-anim-pop-2">✓ Installed</span>
                  </div>
                  <div className="wt-pwa-body">
                    <span>15-Day ₹79 · Weekly ₹149 · Monthly ₹499 · Business ₹1,299</span>
                  </div>
                </div>
              </div>
            )}
          </div>
        </div>
      </div>

      {/* Bottom Progress Bar */}
      <div ref={timelineRef} className="wt-timeline" role="tablist">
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
            <span className="wt-tab-title">{s.nav}</span>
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
