let initializedKey = '';

export function initAnalytics({ metaPixelId = '', gaMeasurementId = '' } = {}) {
  if (typeof window === 'undefined' || typeof document === 'undefined') return;
  const pixel = String(metaPixelId || '').trim();
  const ga = String(gaMeasurementId || '').trim();
  const key = `${pixel}|${ga}`;
  if (!key || key === '|' || initializedKey === key) return;
  initializedKey = key;

  if (ga && !window.__waGaLoaded) {
    window.__waGaLoaded = true;
    window.dataLayer = window.dataLayer || [];
    window.gtag = window.gtag || function gtag() {
      window.dataLayer.push(arguments);
    };
    window.gtag('js', new Date());
    window.gtag('config', ga);
    const s = document.createElement('script');
    s.async = true;
    s.src = `https://www.googletagmanager.com/gtag/js?id=${encodeURIComponent(ga)}`;
    document.head.appendChild(s);
  }

  if (pixel && !window.__waFbqLoaded) {
    window.__waFbqLoaded = true;
    const f = window;
    const b = document;
    if (!f.fbq) {
      const n = function () {
        n.callMethod ? n.callMethod.apply(n, arguments) : n.queue.push(arguments);
      };
      f.fbq = n;
      f._fbq = n;
      n.push = n;
      n.loaded = true;
      n.version = '2.0';
      n.queue = [];
      const t = b.createElement('script');
      t.async = true;
      t.src = 'https://connect.facebook.net/en_US/fbevents.js';
      b.head.appendChild(t);
    }
    f.fbq('init', pixel);
    f.fbq('track', 'PageView');
  }
}

export function trackAdEvent(eventName, params = {}) {
  if (typeof window === 'undefined') return;
  try {
    if (typeof window.fbq === 'function') {
      window.fbq('track', eventName, params);
    }
    if (typeof window.gtag === 'function') {
      const gaMap = {
        CompleteRegistration: 'sign_up',
        InitiateCheckout: 'begin_checkout',
        Purchase: 'purchase',
      };
      window.gtag('event', gaMap[eventName] || eventName, params);
    }
  } catch {
    // Ignore analytics errors
  }
}
