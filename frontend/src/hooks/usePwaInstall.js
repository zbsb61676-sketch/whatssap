import { useEffect, useState } from 'react';

let deferredPromptEvent = null;
const listeners = new Set();

if (typeof window !== 'undefined') {
  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    deferredPromptEvent = e;
    listeners.forEach((fn) => fn(true));
  });
  window.addEventListener('appinstalled', () => {
    deferredPromptEvent = null;
    listeners.forEach((fn) => fn(false));
  });
}

export function usePwaInstall() {
  const [canInstall, setCanInstall] = useState(() => Boolean(deferredPromptEvent));
  const [isStandalone, setIsStandalone] = useState(() => {
    if (typeof window === 'undefined') return false;
    return window.matchMedia?.('(display-mode: standalone)')?.matches || window.navigator?.standalone === true;
  });

  useEffect(() => {
    const onChange = (available) => setCanInstall(available);
    listeners.add(onChange);
    setCanInstall(Boolean(deferredPromptEvent));

    const mq = window.matchMedia?.('(display-mode: standalone)');
    const onMq = (e) => setIsStandalone(e.matches);
    mq?.addEventListener?.('change', onMq);

    return () => {
      listeners.delete(onChange);
      mq?.removeEventListener?.('change', onMq);
    };
  }, []);

  const promptInstall = async () => {
    if (!deferredPromptEvent) return false;
    deferredPromptEvent.prompt();
    const choice = await deferredPromptEvent.userChoice.catch(() => null);
    if (choice?.outcome === 'accepted') {
      deferredPromptEvent = null;
      listeners.forEach((fn) => fn(false));
      return true;
    }
    return false;
  };

  return { canInstall, isStandalone, promptInstall };
}
