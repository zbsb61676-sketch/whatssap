import { lazy, Suspense, useEffect, useState } from 'react';
import { initAnalytics, trackAdEvent } from './analytics.js';

const LandingPage = lazy(() => import('./LandingPage.jsx'));
const LegalModal = lazy(() => import('./LegalModal.jsx'));
const StudioApp = lazy(() => import('./StudioApp.jsx'));

const API_BASE = (import.meta.env.VITE_API_URL || '').replace(/\/$/, '');

async function authFetch(path, options = {}) {
  const res = await fetch(`${API_BASE}${path}`, {
    credentials: 'include',
    headers: { 'Content-Type': 'application/json', ...(options.headers || {}) },
    ...options,
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok || json.status === false) {
    throw new Error(json.error || `Request failed (${res.status})`);
  }
  return json.data ?? json;
}

export default function App() {
  const [auth, setAuth] = useState({
    loading: true,
    configured: true,
    authenticated: false,
    signupEnabled: true,
    user: null,
  });
  const [publicPlans, setPublicPlans] = useState([]);
  const [theme, setTheme] = useState(() => {
    if (typeof window === 'undefined') return 'dark';
    return window.localStorage.getItem('wa_studio_theme') || 'dark';
  });
  const [authMode, setAuthMode] = useState('login');
  const [authDisplayName, setAuthDisplayName] = useState('');
  const [authUsername, setAuthUsername] = useState('');
  const [authPassword, setAuthPassword] = useState('');
  const [authConfirmPassword, setAuthConfirmPassword] = useState('');
  const [authError, setAuthError] = useState(null);
  const [busyAction, setBusyAction] = useState(null);
  const [legalDoc, setLegalDoc] = useState(null);

  useEffect(() => {
    if (typeof document !== 'undefined') {
      document.documentElement.setAttribute('data-theme', theme);
      window.localStorage.setItem('wa_studio_theme', theme);
    }
  }, [theme]);

  useEffect(() => {
    if (typeof window !== 'undefined') {
      const ref = new URLSearchParams(window.location.search).get('ref');
      if (ref && ref.trim()) {
        window.localStorage.setItem('wa_studio_ref', ref.trim());
      }
    }
    authFetch('/api/auth/status')
      .then((data) => {
        setAuth({
          loading: false,
          configured: Boolean(data.configured),
          authenticated: Boolean(data.authenticated),
          signupEnabled: data.signupEnabled !== false,
          user: data.user || null,
          zapUpiEnabled: Boolean(data.zapUpiEnabled),
        });
        if (data.metaPixelId || data.gaMeasurementId) {
          initAnalytics({ metaPixelId: data.metaPixelId, gaMeasurementId: data.gaMeasurementId });
        }
      })
      .catch(() => setAuth((p) => ({ ...p, loading: false })));

    authFetch('/api/plans')
      .then((list) => setPublicPlans(Array.isArray(list) ? list : []))
      .catch(() => {});
  }, []);

  const handleAuthSubmit = async (e) => {
    e.preventDefault();
    setAuthError(null);
    setBusyAction('auth');
    try {
      if (!auth.configured) {
        if (authPassword.length < 6) throw new Error('Password must be at least 6 characters.');
        if (authPassword !== authConfirmPassword) throw new Error('Passwords do not match.');
        await authFetch('/api/auth/setup', { method: 'POST', body: JSON.stringify({ password: authPassword }) });
        const status = await authFetch('/api/auth/status');
        setAuth({ loading: false, ...status });
      } else if (authMode === 'register') {
        if (authPassword.length < 6) throw new Error('Password must be at least 6 characters.');
        if (authPassword !== authConfirmPassword) throw new Error('Passwords do not match.');
        const savedRef = typeof window !== 'undefined' ? window.localStorage.getItem('wa_studio_ref') || '' : '';
        const reg = await authFetch('/api/auth/register', {
          method: 'POST',
          body: JSON.stringify({
            username: authUsername,
            displayName: authDisplayName,
            password: authPassword,
            ...(savedRef ? { referralCode: savedRef } : {}),
          }),
        });
        trackAdEvent('CompleteRegistration', { method: 'password' });
        setAuth((p) => ({ ...p, loading: false, authenticated: true, user: reg.user || null }));
      } else {
        const res = await authFetch('/api/auth/login', {
          method: 'POST',
          body: JSON.stringify({ username: authUsername, password: authPassword }),
        });
        setAuth((p) => ({ ...p, loading: false, authenticated: true, user: res.user || null }));
      }
      setAuthPassword('');
      setAuthConfirmPassword('');
    } catch (err) {
      setAuthError(err.message);
    } finally {
      setBusyAction(null);
    }
  };

  const requestPhoneOtpLogin = (phone) =>
    authFetch('/api/auth/otp/request', { method: 'POST', body: JSON.stringify({ phone }) });

  const verifyPhoneOtpLogin = async ({ phone, code, displayName }) => {
    const savedRef = typeof window !== 'undefined' ? window.localStorage.getItem('wa_studio_ref') || '' : '';
    const res = await authFetch('/api/auth/otp/verify', {
      method: 'POST',
      body: JSON.stringify({ phone, code, displayName, ...(savedRef ? { referralCode: savedRef } : {}) }),
    });
    if (res.isNewAccount) trackAdEvent('CompleteRegistration', { method: 'whatsapp_otp' });
    setAuth((p) => ({ ...p, loading: false, authenticated: true, user: res.user || null }));
    return res;
  };

  const requestPasswordRecovery = (username) =>
    authFetch('/api/auth/recovery/request', { method: 'POST', body: JSON.stringify({ username }) });

  const resetPasswordWithRecovery = async ({ username, code, newPassword }) => {
    const res = await authFetch('/api/auth/recovery/reset', {
      method: 'POST',
      body: JSON.stringify({ username, code, newPassword }),
    });
    setAuth((p) => ({ ...p, loading: false, authenticated: true, user: res.user || null }));
    return res;
  };

  if (auth.authenticated) {
    return (
      <Suspense fallback={<div className="card" style={{ margin: 24 }}>Loading WhatsApp AI Studio...</div>}>
        <StudioApp />
      </Suspense>
    );
  }

  return (
    <>
      <Suspense fallback={<div className="card" style={{ margin: 24 }}>Loading WhatsApp AI Studio...</div>}>
        <LandingPage
          auth={auth}
          authMode={authMode}
          setAuthMode={setAuthMode}
          authDisplayName={authDisplayName}
          setAuthDisplayName={setAuthDisplayName}
          authUsername={authUsername}
          setAuthUsername={setAuthUsername}
          authPassword={authPassword}
          setAuthPassword={setAuthPassword}
          authConfirmPassword={authConfirmPassword}
          setAuthConfirmPassword={setAuthConfirmPassword}
          authError={authError}
          setAuthError={setAuthError}
          busyAction={busyAction}
          handleAuthSubmit={handleAuthSubmit}
          publicPlans={publicPlans}
          theme={theme}
          setTheme={setTheme}
          onOpenLegal={setLegalDoc}
          requestPasswordRecovery={requestPasswordRecovery}
          resetPasswordWithRecovery={resetPasswordWithRecovery}
          requestPhoneOtpLogin={requestPhoneOtpLogin}
          verifyPhoneOtpLogin={verifyPhoneOtpLogin}
        />
      </Suspense>
      <Suspense fallback={null}>
        <LegalModal docKey={legalDoc} onClose={() => setLegalDoc(null)} />
      </Suspense>
    </>
  );
}
