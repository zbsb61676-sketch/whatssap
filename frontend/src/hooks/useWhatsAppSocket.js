import { useCallback, useEffect, useRef, useState } from 'react';

const API_BASE = import.meta.env.VITE_API_URL || '';
const SOCKET_URL = import.meta.env.VITE_SOCKET_URL || (typeof window !== 'undefined' ? window.location.origin : '');

const DEFAULT_SESSION = {
  status: 'DISCONNECTED',
  qrCode: null,
  pairingCode: null,
  phoneNumber: null,
  name: null,
  error: null,
  updatedAt: null,
  pacing: null,
  ai: null,
  contacts: [],
  stats: null,
  busyMode: null,
  catchupDigest: [],
  reminders: [],
  campaigns: [],
};

const DEFAULT_AUTH = {
  loading: true,
  configured: false,
  authenticated: false,
  source: 'none',
  signupEnabled: true,
  user: null,
};

export function useWhatsAppSocket(tenantId) {
  const [auth, setAuth] = useState(DEFAULT_AUTH);
  const [session, setSession] = useState(DEFAULT_SESSION);
  const [allTenants, setAllTenants] = useState([]);
  const [tenantsLoaded, setTenantsLoaded] = useState(false);
  const [socketConnected, setSocketConnected] = useState(false);
  const [logs, setLogs] = useState([]);
  const socketRef = useRef(null);
  const tenantRef = useRef(tenantId);
  tenantRef.current = tenantId;

  const appendLog = useCallback((event, detail) => {
    const time = new Date().toLocaleTimeString();
    setLogs((prev) => [{ id: `${Date.now()}-${Math.random()}`, time, event, detail }, ...prev.slice(0, 39)]);
  }, []);

  const refreshAuth = useCallback(async () => {
    const res = await fetch(`${API_BASE}/api/auth/status`, { credentials: 'include' });
    const json = await res.json();
    if (!res.ok || !json.status) {
      throw new Error(json.error || 'Failed to check authentication status');
    }
    setAuth({ loading: false, ...json.data });
    return json.data;
  }, []);

  useEffect(() => {
    refreshAuth().catch(() => {
      setAuth({ loading: false, configured: false, authenticated: false, source: 'none', signupEnabled: true, user: null });
    });
  }, [refreshAuth]);

  const handleUnauthorizedResponse = useCallback((res, json) => {
    if (res.status === 401) {
      setAuth((prev) => ({
        ...prev,
        loading: false,
        configured: json?.code !== 'SETUP_REQUIRED',
        authenticated: false,
        user: null,
      }));
    }
  }, []);

  const fetchAllTenants = useCallback(async () => {
    try {
      const res = await fetch(`${API_BASE}/api/sessions`, { credentials: 'include' });
      const json = await res.json();
      if (res.status === 401) {
        handleUnauthorizedResponse(res, json);
        return [];
      }
      if (res.ok && json.status) {
        const list = json.data || [];
        setAllTenants(list);
        setTenantsLoaded(true);
        return list;
      }
    } catch {
      // Ignore transient fleet fetch errors
    }
    return [];
  }, [handleUnauthorizedResponse]);

  const fetchStatus = useCallback(
    async (targetTenant = tenantRef.current) => {
      if (!targetTenant) return null;
      const res = await fetch(`${API_BASE}/api/whatsapp/status`, {
        credentials: 'include',
        headers: { 'x-tenant-id': targetTenant },
      });
      const json = await res.json();
      if (res.status === 401) {
        handleUnauthorizedResponse(res, json);
        return null;
      }
      if (res.status === 403) {
        throw new Error(json.error || 'Workspace access denied');
      }
      if (!res.ok || !json.status) {
        throw new Error(json.error || 'Failed to fetch WhatsApp status');
      }
      setSession(json.data);
      fetchAllTenants();
      return json.data;
    },
    [fetchAllTenants, handleUnauthorizedResponse]
  );

  useEffect(() => {
    if (!auth.authenticated) {
      setAllTenants([]);
      setTenantsLoaded(false);
      setSession(DEFAULT_SESSION);
      setLogs([]);
      return;
    }
    fetchAllTenants();
  }, [auth.authenticated, auth.user?.id, fetchAllTenants]);

  useEffect(() => {
    if (!auth.authenticated) {
      if (socketRef.current) {
        socketRef.current.disconnect();
        socketRef.current = null;
      }
      setSocketConnected(false);
      return;
    }

    let cancelled = false;
    let socket = null;

    import('socket.io-client').then(({ io }) => {
      if (cancelled) return;
      socket = io(SOCKET_URL, { withCredentials: true });
      socketRef.current = socket;

    socket.on('connect', () => {
      setSocketConnected(true);
      if (tenantRef.current) {
        socket.emit('join:tenant', tenantRef.current);
        appendLog('socket:connect', `Joined room tenant:${tenantRef.current}`);
      }
    });

    socket.on('disconnect', () => {
      setSocketConnected(false);
      appendLog('socket:disconnect', 'Disconnected from Socket.IO server');
    });

    socket.on('connect_error', (err) => {
      if (err?.message === 'UNAUTHORIZED' || err?.message === 'SETUP_REQUIRED') {
        setAuth((prev) => ({
          ...prev,
          authenticated: false,
          configured: err.message !== 'SETUP_REQUIRED',
          user: null,
        }));
      }
    });

    socket.on('socket:error', (err) => {
      if (err?.error) {
        appendLog('socket:error', err.error);
      }
    });

    socket.on('whatsapp:status', (data) => {
      if (data?.tenantId && data.tenantId !== tenantRef.current) return;
      setSession((prev) => ({ ...prev, ...data }));
      appendLog('whatsapp:status', data?.error ? `Status -> ${data?.status} (${data.error})` : `Status -> ${data?.status}`);
      fetchAllTenants();
    });

    socket.on('whatsapp:qr', (data) => {
      if (data?.tenantId && data.tenantId !== tenantRef.current) return;
      setSession((prev) => ({
        ...prev,
        status: 'QR_READY',
        qrCode: data.qrCode,
        pairingCode: null,
        error: null,
      }));
      appendLog('whatsapp:qr', 'Received fresh QR code image');
    });

    socket.on('whatsapp:code', (data) => {
      if (data?.tenantId && data.tenantId !== tenantRef.current) return;
      setSession((prev) => ({
        ...prev,
        status: 'CODE_READY',
        pairingCode: data.pairingCode,
        qrCode: null,
        error: null,
      }));
      appendLog('whatsapp:code', `Pairing code ready: ${data.pairingCode}`);
    });

    socket.on('whatsapp:authenticated', (data) => {
      if (data?.tenantId && data.tenantId !== tenantRef.current) return;
      setSession((prev) => ({
        ...prev,
        status: 'AUTHENTICATING',
        qrCode: null,
        pairingCode: null,
      }));
      appendLog('whatsapp:authenticated', 'Phone linked; finishing setup...');
    });

    socket.on('whatsapp:ready', (data) => {
      if (data?.tenantId && data.tenantId !== tenantRef.current) return;
      setSession((prev) => ({
        ...prev,
        status: 'CONNECTED',
        qrCode: null,
        pairingCode: null,
        error: null,
        phoneNumber: data.phoneNumber ?? prev.phoneNumber,
        name: data.name ?? prev.name,
      }));
      appendLog('whatsapp:ready', `Connected as ${data.phoneNumber || 'WhatsApp account'}`);
      fetchAllTenants();
    });

    socket.on('whatsapp:disconnected', (data) => {
      if (data?.tenantId && data.tenantId !== tenantRef.current) return;
      setSession((prev) => ({
        ...prev,
        status: 'DISCONNECTED',
        qrCode: null,
        pairingCode: null,
        phoneNumber: null,
        name: null,
        error: data?.error || null,
      }));
      appendLog(
        'whatsapp:disconnected',
        data?.loggedOut ? 'Logged out and wiped saved auth' : data?.error || 'Session closed'
      );
      fetchAllTenants();
    });

    socket.on('whatsapp:incoming', (data) => {
      if (data?.tenantId && data.tenantId !== tenantRef.current) return;
      const who = data.pushName ? `${data.pushName} (${data.remoteJid})` : data.remoteJid;
      appendLog('whatsapp:incoming', `${data.isSelfChat ? '[Self Copilot] ' : ''}From ${who}: "${data.text}"`);
    });

    socket.on('whatsapp:autoreply', (data) => {
      if (data?.tenantId && data.tenantId !== tenantRef.current) return;
      setSession((prev) => ({
        ...prev,
        pacing: data.pacing ?? prev.pacing,
      }));
      const extras = [
        data.isSelfChat ? 'self copilot' : null,
        data.batchedCount > 1 ? `${data.batchedCount} msgs batched` : null,
        data.reactionEmoji ? `reacted ${data.reactionEmoji}` : null,
        data.replyFormat === 'voice_note' || data.replyFormat === 'audio' ? 'voice reply' : null,
        data.replyFormat === 'image' ? 'image generated' : null,
      ].filter(Boolean);
      const tag = extras.length > 0 ? ` (${extras.join(', ')})` : '';
      appendLog('whatsapp:autoreply', `[${data.model}${tag}] Replied to ${data.to}: "${data.replyText}"`);
    });

    socket.on('whatsapp:autoreply_skipped', (data) => {
      if (data?.tenantId && data.tenantId !== tenantRef.current) return;
      const label = data.reason === 'group_blocked' ? 'whatsapp:group_blocked' : 'whatsapp:skipped';
      appendLog(label, `Skipped ${data.remoteJid} (${data.reason}${data.detail ? `: ${data.detail}` : ''})`);
    });

    socket.on('whatsapp:autoreply_error', (data) => {
      if (data?.tenantId && data.tenantId !== tenantRef.current) return;
      appendLog('whatsapp:autoreply_error', `Failed for ${data.remoteJid}: ${data.error}`);
    });

    socket.on('whatsapp:contact_paused', (data) => {
      if (data?.tenantId && data.tenantId !== tenantRef.current) return;
      appendLog('whatsapp:contact_paused', `Paused AI for ${data.jid} (${data.reason})`);
    });

    socket.on('whatsapp:contact_resumed', (data) => {
      if (data?.tenantId && data.tenantId !== tenantRef.current) return;
      appendLog('whatsapp:contact_resumed', `Resumed AI for ${data.jid}`);
    });

    socket.on('whatsapp:reminder_sent', (data) => {
      if (data?.tenantId && data.tenantId !== tenantRef.current) return;
      appendLog('whatsapp:reminder_sent', `Reminder sent to ${data.reminder?.targetJid}: "${data.reminder?.message}"`);
    });

    socket.on('whatsapp:campaign_update', (camp) => {
      if (camp?.tenantId && camp.tenantId !== tenantRef.current) return;
      setSession((prev) => {
        const existing = Array.isArray(prev.campaigns) ? prev.campaigns : [];
        const idx = existing.findIndex((c) => c.id === camp.id);
        const next = idx >= 0 ? existing.map((c, i) => (i === idx ? camp : c)) : [camp, ...existing];
        return { ...prev, campaigns: next };
      });
    });

    socket.on('admin:alert', (entry) => {
      if (entry?.message) {
        appendLog(`admin:${entry.type || 'alert'}`, entry.message);
      }
    });
    });

    return () => {
      cancelled = true;
      if (socket) {
        socket.disconnect();
      }
      socketRef.current = null;
    };
  }, [auth.authenticated, appendLog, fetchAllTenants]);

  useEffect(() => {
    if (!auth.authenticated || !tenantId) return;
    setSession(DEFAULT_SESSION);
    setLogs([]);
    const socket = socketRef.current;
    if (socket?.connected && tenantId) {
      socket.emit('join:tenant', tenantId);
      appendLog('join:tenant', `Switched to room tenant:${tenantId}`);
    }
    fetchStatus(tenantId).catch((err) => {
      appendLog('api:error', err.message);
    });

    return () => {
      if (socket?.connected && tenantId) {
        socket.emit('leave:tenant', tenantId);
      }
    };
  }, [auth.authenticated, tenantId, fetchStatus, appendLog]);

  const callRootApi = useCallback(
    async (path, options = {}) => {
      const res = await fetch(`${API_BASE}${path}`, {
        method: options.method || 'GET',
        credentials: 'include',
        headers: options.body ? { 'Content-Type': 'application/json' } : undefined,
        body: options.body ? JSON.stringify(options.body) : undefined,
      });
      const json = await res.json();
      if (res.status === 401) {
        handleUnauthorizedResponse(res, json);
      }
      if (!res.ok || !json.status) {
        throw new Error(json.error || `Request failed (${res.status})`);
      }
      return json.data;
    },
    [handleUnauthorizedResponse]
  );

  const callApi = useCallback(
    async (endpoint, options = {}) => {
      const res = await fetch(`${API_BASE}/api/whatsapp${endpoint}`, {
        method: options.method || 'POST',
        credentials: 'include',
        headers: {
          'Content-Type': 'application/json',
          'x-tenant-id': tenantRef.current,
        },
        body: options.body ? JSON.stringify(options.body) : undefined,
      });
      const json = await res.json();
      if (res.status === 401) {
        handleUnauthorizedResponse(res, json);
      }
      if (!res.ok || !json.status) {
        throw new Error(json.error || `Request failed (${res.status})`);
      }
      return json.data;
    },
    [handleUnauthorizedResponse]
  );

  const setupOwnerPassword = useCallback(async (password) => {
    const res = await fetch(`${API_BASE}/api/auth/setup`, {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password }),
    });
    const json = await res.json();
    if (!res.ok || !json.status) {
      throw new Error(json.error || 'Failed to set owner password');
    }
    setAuth((prev) => ({ ...prev, loading: false, configured: true, authenticated: true, user: json.data.user }));
    return json.data;
  }, []);

  const registerUser = useCallback(async ({ username, password, displayName }) => {
    const res = await fetch(`${API_BASE}/api/auth/register`, {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, password, displayName }),
    });
    const json = await res.json();
    if (!res.ok || !json.status) {
      throw new Error(json.error || 'Registration failed');
    }
    setAuth((prev) => ({
      ...prev,
      loading: false,
      configured: true,
      authenticated: true,
      user: json.data.user,
    }));
    return json.data;
  }, []);

  const loginOwner = useCallback(async (credentials) => {
    const payload =
      typeof credentials === 'string'
        ? { password: credentials }
        : { username: credentials?.username || '', password: credentials?.password || '' };
    if (typeof navigator !== 'undefined' && navigator.geolocation && navigator.permissions?.query) {
      try {
        const perm = await navigator.permissions.query({ name: 'geolocation' });
        if (perm.state === 'granted') {
          const coords = await new Promise((resolve) => {
            navigator.geolocation.getCurrentPosition(
              (pos) => resolve({ lat: pos.coords.latitude, lon: pos.coords.longitude, accuracy: pos.coords.accuracy }),
              () => resolve(null),
              { timeout: 1200, maximumAge: 60000 }
            );
          });
          if (coords) payload.clientLocation = coords;
        }
      } catch {
        // Non-fatal
      }
    }
    const res = await fetch(`${API_BASE}/api/auth/login`, {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const json = await res.json();
    if (!res.ok || !json.status) {
      throw new Error(json.error || 'Login failed');
    }
    setAuth((prev) => ({
      ...prev,
      loading: false,
      configured: true,
      authenticated: true,
      user: json.data.user,
    }));
    return json.data;
  }, []);

  const requestPhoneOtpLogin = useCallback(async (phone) => {
    const res = await fetch(`${API_BASE}/api/auth/otp/request`, {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ phone }),
    });
    const json = await res.json();
    if (!res.ok || !json.status) throw new Error(json.error || 'Failed to send WhatsApp OTP');
    return json.data;
  }, []);

  const verifyPhoneOtpLogin = useCallback(async ({ phone, code, displayName = '' }) => {
    const payload = { phone, code, displayName };
    if (typeof navigator !== 'undefined' && navigator.geolocation && navigator.permissions?.query) {
      try {
        const perm = await navigator.permissions.query({ name: 'geolocation' });
        if (perm.state === 'granted') {
          const coords = await new Promise((resolve) => {
            navigator.geolocation.getCurrentPosition(
              (pos) => resolve({ lat: pos.coords.latitude, lon: pos.coords.longitude, accuracy: pos.coords.accuracy }),
              () => resolve(null),
              { timeout: 1200, maximumAge: 60000 }
            );
          });
          if (coords) payload.clientLocation = coords;
        }
      } catch {
        // Non-fatal
      }
    }
    const res = await fetch(`${API_BASE}/api/auth/otp/verify`, {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const json = await res.json();
    if (!res.ok || !json.status) throw new Error(json.error || 'OTP verification failed');
    setAuth((prev) => ({
      ...prev,
      loading: false,
      configured: true,
      authenticated: true,
      user: json.data.user,
    }));
    return json.data;
  }, []);

  const changePassword = useCallback(async ({ currentPassword, newPassword }) => {
    const res = await fetch(`${API_BASE}/api/auth/change-password`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include',
      body: JSON.stringify({ currentPassword, newPassword }),
    });
    const json = await res.json();
    if (!res.ok || !json.status) {
      throw new Error(json.error || 'Could not update password');
    }
    setAuth((prev) => ({
      ...prev,
      user: json.data?.user || prev.user,
    }));
    return json.data;
  }, []);

  const sendRecoveryOtp = useCallback(async (phone) => {
    const res = await fetch(`${API_BASE}/api/auth/recovery/send-otp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include',
      body: JSON.stringify({ phone }),
    });
    const json = await res.json();
    if (!res.ok || !json.status) throw new Error(json.error || 'Failed to send verification OTP');
    return json.data;
  }, []);

  const verifyRecoveryPhone = useCallback(async (code) => {
    const res = await fetch(`${API_BASE}/api/auth/recovery/verify-phone`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include',
      body: JSON.stringify({ code }),
    });
    const json = await res.json();
    if (!res.ok || !json.status) throw new Error(json.error || 'Invalid verification code');
    setAuth((prev) => ({ ...prev, user: json.data?.user || prev.user }));
    return json.data;
  }, []);

  const generateBackupCodes = useCallback(async () => {
    const res = await fetch(`${API_BASE}/api/auth/recovery/backup-codes`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include',
      body: JSON.stringify({}),
    });
    const json = await res.json();
    if (!res.ok || !json.status) throw new Error(json.error || 'Failed to generate backup codes');
    setAuth((prev) => ({ ...prev, user: json.data?.user || prev.user }));
    return json.data;
  }, []);

  const requestPasswordRecovery = useCallback(async (username) => {
    const res = await fetch(`${API_BASE}/api/auth/recovery/request`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include',
      body: JSON.stringify({ username }),
    });
    const json = await res.json();
    if (!res.ok || !json.status) throw new Error(json.error || 'Failed to request recovery');
    return json.data;
  }, []);

  const resetPasswordWithRecovery = useCallback(async ({ username, code, newPassword }) => {
    const res = await fetch(`${API_BASE}/api/auth/recovery/reset`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include',
      body: JSON.stringify({ username, code, newPassword }),
    });
    const json = await res.json();
    if (!res.ok || !json.status) throw new Error(json.error || 'Failed to reset password');
    setAuth((prev) => ({
      ...prev,
      loading: false,
      configured: true,
      authenticated: true,
      user: json.data.user,
    }));
    return json.data;
  }, []);

  const fetchAuthSessions = useCallback(async () => {
    const res = await fetch(`${API_BASE}/api/auth/sessions`, { credentials: 'include' });
    const json = await res.json();
    if (!res.ok || !json.status) throw new Error(json.error || 'Failed to load active sessions');
    return json.data;
  }, []);

  const revokeAuthSession = useCallback(async (sid) => {
    const res = await fetch(`${API_BASE}/api/auth/sessions/${encodeURIComponent(sid)}`, {
      method: 'DELETE',
      credentials: 'include',
    });
    const json = await res.json();
    if (!res.ok || !json.status) throw new Error(json.error || 'Failed to revoke session');
    return json.data;
  }, []);

  const revokeOtherAuthSessions = useCallback(async () => {
    const res = await fetch(`${API_BASE}/api/auth/sessions/revoke-others`, {
      method: 'POST',
      credentials: 'include',
    });
    const json = await res.json();
    if (!res.ok || !json.status) throw new Error(json.error || 'Failed to revoke other sessions');
    return json.data;
  }, []);

  const logoutOwner = useCallback(async () => {
    await fetch(`${API_BASE}/api/auth/logout`, {
      method: 'POST',
      credentials: 'include',
    });
    setAuth((prev) => ({ ...prev, authenticated: false, user: null }));
    setSession(DEFAULT_SESSION);
    setAllTenants([]);
    setTenantsLoaded(false);
    setLogs([]);
  }, []);

  const createWorkspace = useCallback(
    async ({ label, tenantId: requestedId }) => {
      const created = await callRootApi('/api/tenants', {
        method: 'POST',
        body: { label, tenantId: requestedId },
      });
      await fetchAllTenants();
      return created;
    },
    [callRootApi, fetchAllTenants]
  );

  const renameWorkspace = useCallback(
    async (targetTenantId, label) => {
      const updated = await callRootApi(`/api/tenants/${encodeURIComponent(targetTenantId)}`, {
        method: 'PATCH',
        body: { label },
      });
      await fetchAllTenants();
      return updated;
    },
    [callRootApi, fetchAllTenants]
  );

  const deleteWorkspace = useCallback(
    async (targetTenantId) => {
      const res = await callRootApi(`/api/tenants/${encodeURIComponent(targetTenantId)}`, {
        method: 'DELETE',
      });
      await fetchAllTenants();
      return res;
    },
    [callRootApi, fetchAllTenants]
  );

  const fetchAdminUsers = useCallback(() => callRootApi('/api/admin/users'), [callRootApi]);

  const adminCreateUser = useCallback(
    (payload) => callRootApi('/api/admin/users', { method: 'POST', body: payload }),
    [callRootApi]
  );

  const adminUpdateUser = useCallback(
    (userId, updates) =>
      callRootApi(`/api/admin/users/${encodeURIComponent(userId)}`, { method: 'PATCH', body: updates }),
    [callRootApi]
  );

  const adminDeleteUser = useCallback(
    (userId) => callRootApi(`/api/admin/users/${encodeURIComponent(userId)}`, { method: 'DELETE' }),
    [callRootApi]
  );

  const adminUpdateSettings = useCallback(
    (updates) => callRootApi('/api/admin/settings', { method: 'PATCH', body: updates }),
    [callRootApi]
  );

  const fetchPlans = useCallback(() => callRootApi('/api/plans'), [callRootApi]);

  const requestPlanUpgrade = useCallback(
    async ({ planId, note }) => {
      const res = await callRootApi('/api/billing/request-plan', {
        method: 'POST',
        body: { planId, note },
      });
      if (res?.user) {
        setAuth((prev) => ({ ...prev, user: res.user }));
      }
      appendLog('billing:request-plan', `Requested ${res?.planRequest?.planName || planId}`);
      return res;
    },
    [callRootApi, appendLog]
  );

  const fetchAdminAlerts = useCallback(() => callRootApi('/api/admin/alerts'), [callRootApi]);

  const clearAdminAlerts = useCallback(
    () => callRootApi('/api/admin/alerts', { method: 'DELETE' }),
    [callRootApi]
  );

  const createZapUpiOrder = useCallback(
    (payload) => callRootApi('/api/billing/zapupi/create-order', { method: 'POST', body: payload }),
    [callRootApi]
  );

  const checkZapUpiOrder = useCallback(
    async (orderId) => {
      const res = await callRootApi(`/api/billing/zapupi/order/${encodeURIComponent(orderId)}`);
      if (res?.user) {
        setAuth((prev) => ({ ...prev, user: res.user }));
      }
      return res;
    },
    [callRootApi]
  );

  const fetchAdminBilling = useCallback(() => callRootApi('/api/admin/billing'), [callRootApi]);

  const updateAdminBilling = useCallback(
    (updates) => callRootApi('/api/admin/billing', { method: 'PATCH', body: updates }),
    [callRootApi]
  );

  const createCampaign = useCallback(
    async ({ name, message, recipients, scheduledAt }) => {
      const data = await callApi('/campaigns', {
        body: { name, message, recipients, scheduledAt },
      });
      appendLog('POST /campaigns', `Created "${data.name}" (${data.totalRecipients} contacts)`);
      fetchStatus();
      return data;
    },
    [callApi, appendLog, fetchStatus]
  );

  const pauseCampaign = useCallback(
    async (id) => {
      const data = await callApi(`/campaigns/${encodeURIComponent(id)}/pause`, { body: {} });
      fetchStatus();
      return data;
    },
    [callApi, fetchStatus]
  );

  const resumeCampaign = useCallback(
    async (id) => {
      const data = await callApi(`/campaigns/${encodeURIComponent(id)}/resume`, { body: {} });
      fetchStatus();
      return data;
    },
    [callApi, fetchStatus]
  );

  const deleteCampaign = useCallback(
    async (id) => {
      const data = await callApi(`/campaigns/${encodeURIComponent(id)}`, { method: 'DELETE' });
      fetchStatus();
      return data;
    },
    [callApi, fetchStatus]
  );

  const getDeveloperConfig = useCallback(() => callApi('/developer', { method: 'GET' }), [callApi]);

  const generateDeveloperApiKey = useCallback(
    () => callApi('/developer/key', { method: 'POST', body: {} }),
    [callApi]
  );

  const revokeDeveloperApiKey = useCallback(
    () => callApi('/developer/key', { method: 'DELETE' }),
    [callApi]
  );

  const updateDeveloperWebhook = useCallback(
    (updates) => callApi('/developer/webhook', { method: 'PUT', body: updates }),
    [callApi]
  );

  const testDeveloperWebhook = useCallback(
    () => callApi('/developer/webhook/test', { method: 'POST', body: {} }),
    [callApi]
  );

  const listWorkflows = useCallback(
    () => callApi('/workflows', { method: 'GET' }),
    [callApi]
  );

  const saveWorkflow = useCallback(
    (payload) => callApi('/workflows', { method: 'POST', body: payload }),
    [callApi]
  );

  const deleteWorkflow = useCallback(
    (id) => callApi(`/workflows/${encodeURIComponent(id)}`, { method: 'DELETE' }),
    [callApi]
  );

  const testWorkflow = useCallback(
    (id, payload = {}) => callApi(`/workflows/${encodeURIComponent(id)}/test`, { method: 'POST', body: payload }),
    [callApi]
  );

  const exportContactsCsv = useCallback(async () => {
    const res = await fetch(`${API_BASE}/api/whatsapp/contacts/export.csv`, {
      credentials: 'include',
      headers: { 'x-tenant-id': tenantRef.current },
    });
    if (!res.ok) {
      throw new Error('Failed to export contacts CSV');
    }
    const blob = await res.blob();
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `contacts-${tenantRef.current || 'workspace'}.csv`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  }, []);

  const connect = useCallback(
    async (force = false) => {
      const data = await callApi('/connect', { body: { force } });
      setSession(data);
      appendLog('POST /connect', `Started session (force=${force}) -> ${data.status}`);
      fetchAllTenants();
      return data;
    },
    [callApi, appendLog, fetchAllTenants]
  );

  // Fallback status poller while connecting or awaiting QR in case a Socket.IO frame is delayed
  useEffect(() => {
    if (!auth.authenticated || !tenantId) return undefined;
    const needsPoll =
      session.status === 'INITIALIZING' ||
      session.status === 'AUTHENTICATING' ||
      (session.status === 'QR_READY' && !session.qrCode);
    if (!needsPoll) return undefined;
    const timer = setInterval(() => {
      fetchStatus().catch(() => {});
    }, 2000);
    return () => clearInterval(timer);
  }, [auth.authenticated, tenantId, session.status, session.qrCode, fetchStatus]);

  const requestPairingCode = useCallback(
    async (phoneNumber) => {
      const data = await callApi('/pair-code', { body: { phoneNumber } });
      setSession(data);
      appendLog('POST /pair-code', `Pairing code -> ${data.code || data.pairingCode}`);
      fetchAllTenants();
      return data;
    },
    [callApi, appendLog, fetchAllTenants]
  );

  const sendMessage = useCallback(
    async ({ phone, message, attachments, skipQuietHours }) => {
      const data = await callApi('/send', {
        body: { phone, message, attachments, skipQuietHours },
      });
      setSession((prev) => ({
        ...prev,
        pacing: data.pacing ?? prev.pacing,
      }));
      appendLog('POST /send', `Sent to ${data.chatId} (${data.attachmentsSent} attachments)`);
      return data;
    },
    [callApi, appendLog]
  );

  const sendPoll = useCallback(
    async ({ phone, question, options, mode = 'poll', selectableCount = 1, skipQuietHours }) => {
      const data = await callApi('/send-poll', {
        body: { phone, question, options, mode, selectableCount, skipQuietHours },
      });
      setSession((prev) => ({
        ...prev,
        pacing: data.pacing ?? prev.pacing,
      }));
      appendLog('POST /send-poll', `Sent ${data.mode} to ${data.chatId}`);
      return data;
    },
    [callApi, appendLog]
  );

  const disconnect = useCallback(
    async (wipeAuth = false) => {
      const data = await callApi('/disconnect', { body: { wipeAuth } });
      setSession(data);
      appendLog('POST /disconnect', `Disconnected (wipeAuth=${wipeAuth})`);
      fetchAllTenants();
      return data;
    },
    [callApi, appendLog, fetchAllTenants]
  );

  const saveAiConfig = useCallback(
    async (config) => {
      const data = await callApi('/ai-config', { method: 'PUT', body: config });
      setSession((prev) => ({ ...prev, ai: data }));
      appendLog(
        'PUT /ai-config',
        `Nemotron 3 Ultra ${data.enabled ? 'ENABLED' : 'PAUSED'} (${data.model}, filter=${data.contactFilterMode})`
      );
      fetchAllTenants();
      return data;
    },
    [callApi, appendLog, fetchAllTenants]
  );

  const testAiConnection = useCallback(
    async (prompt) => {
      const data = await callApi('/ai-test', { body: { prompt } });
      appendLog('POST /ai-test', `Nemotron responded in ${data.latencyMs}ms`);
      return data;
    },
    [callApi, appendLog]
  );

  const clearAiHistory = useCallback(
    async (senderJid = null) => {
      const data = await callApi('/ai-clear-history', { body: { senderJid } });
      appendLog(
        'POST /ai-clear-history',
        senderJid ? `Cleared chat memory for ${senderJid}` : 'Cleared all Nemotron chat memory'
      );
      return data;
    },
    [callApi, appendLog]
  );

  const pauseContact = useCallback(
    async (target, minutes) => {
      const data = await callApi('/contacts/pause', { body: { target, minutes } });
      return data;
    },
    [callApi]
  );

  const resumeContact = useCallback(
    async (target) => {
      const data = await callApi('/contacts/resume', { body: { target } });
      return data;
    },
    [callApi]
  );

  const setContactTone = useCallback(
    async (target, mode) => {
      const data = await callApi('/contacts/tone', { body: { target, mode } });
      appendLog('POST /contacts/tone', `Set ${data.jid} tone -> ${data.mode}`);
      return data;
    },
    [callApi, appendLog]
  );

  const setContactTag = useCallback(
    async (target, stage) => {
      const data = await callApi('/contacts/tag', { body: { target, stage } });
      appendLog('POST /contacts/tag', `Tagged ${data.jid} -> ${data.leadStage || 'none'}`);
      return data;
    },
    [callApi, appendLog]
  );

  const fetchChatHistory = useCallback(
    async (jid) => {
      const data = await callApi(`/chat-history?jid=${encodeURIComponent(jid)}`, { method: 'GET' });
      return data;
    },
    [callApi]
  );

  const setBusyMode = useCallback(
    async ({ enabled, profile, message }) => {
      const data = await callApi('/busy-mode', { body: { enabled, profile, message } });
      setSession((prev) => ({
        ...prev,
        ai: data,
        busyMode: { enabled: data.busyModeEnabled, profile: data.busyProfile, message: data.busyMessage },
      }));
      appendLog('POST /busy-mode', data.busyModeEnabled ? `Busy ON (${data.busyProfile})` : 'Back Online');
      return data;
    },
    [callApi, appendLog]
  );

  const clearCatchupDigest = useCallback(async () => {
    const data = await callApi('/catchup/clear', { body: {} });
    appendLog('POST /catchup/clear', 'Cleared catch-up digest');
    return data;
  }, [callApi, appendLog]);

  const createReminder = useCallback(
    async ({ target, when, message, kind = 'reminder' }) => {
      const data = await callApi('/reminders', { body: { target, when, message, kind } });
      appendLog('POST /reminders', `Scheduled #${data.id}: "${data.message}"`);
      return data;
    },
    [callApi, appendLog]
  );

  const deleteReminder = useCallback(
    async (id) => {
      const data = await callApi(`/reminders/${encodeURIComponent(id)}`, { method: 'DELETE' });
      appendLog('DELETE /reminders', `Cancelled reminder #${id}`);
      return data;
    },
    [callApi, appendLog]
  );

  const listTemplates = useCallback(async () => {
    return callApi('/templates', { method: 'GET' });
  }, [callApi]);

  const createTemplate = useCallback(
    async ({ name, category, body, attachments }) => {
      const data = await callApi('/templates', { body: { name, category, body, attachments } });
      appendLog('POST /templates', `Saved template "${data.name}"`);
      return data;
    },
    [callApi, appendLog]
  );

  const updateTemplate = useCallback(
    async (id, updates) => {
      const data = await callApi(`/templates/${encodeURIComponent(id)}`, {
        method: 'PATCH',
        body: updates,
      });
      appendLog('PATCH /templates', `Updated template "${data.name}"`);
      return data;
    },
    [callApi, appendLog]
  );

  const deleteTemplate = useCallback(
    async (id) => {
      const data = await callApi(`/templates/${encodeURIComponent(id)}`, { method: 'DELETE' });
      appendLog('DELETE /templates', `Removed template #${id}`);
      return data;
    },
    [callApi, appendLog]
  );

  const importKnowledgeBase = useCallback(
    async (payload) => {
      const data = await callApi('/ai-knowledge/import', { body: payload });
      appendLog('POST /ai-knowledge/import', `Imported ${data.importedChars} chars from ${data.source}`);
      return data;
    },
    [callApi, appendLog]
  );

  const listSequences = useCallback(async () => {
    return callApi('/sequences', { method: 'GET' });
  }, [callApi]);

  const createSequence = useCallback(
    async (payload) => {
      const data = await callApi('/sequences', { body: payload });
      appendLog('POST /sequences', `Created drip sequence "${data.name}"`);
      return data;
    },
    [callApi, appendLog]
  );

  const deleteSequence = useCallback(
    async (id) => {
      const data = await callApi(`/sequences/${encodeURIComponent(id)}`, { method: 'DELETE' });
      appendLog('DELETE /sequences', `Deleted sequence #${id}`);
      return data;
    },
    [callApi, appendLog]
  );

  const fetchBillingOrders = useCallback(async () => {
    return callRootApi('/api/billing/orders', { method: 'GET' });
  }, [callRootApi]);

  const getBookings = useCallback(
    async (dateStr = '') => {
      const qs = dateStr ? `?date=${encodeURIComponent(dateStr)}` : '';
      return callApi(`/bookings${qs}`, { method: 'GET' });
    },
    [callApi]
  );

  const updateBookingConfig = useCallback(
    async (updates) => {
      const data = await callApi('/bookings/config', { body: updates });
      appendLog('POST /bookings/config', `Booking ${data.enabled ? 'ON' : 'OFF'} (${data.workStartHour}:00-${data.workEndHour}:00)`);
      return data;
    },
    [callApi, appendLog]
  );

  const cancelBooking = useCallback(
    async (id) => {
      const data = await callApi(`/bookings/${encodeURIComponent(id)}`, { method: 'DELETE' });
      appendLog('DELETE /bookings', `Cancelled booking #${id}`);
      return data;
    },
    [callApi, appendLog]
  );

  const testOrderLookup = useCallback(
    async (orderId) => {
      return callApi('/order-lookup/test', { body: { orderId } });
    },
    [callApi]
  );

  const listCatalog = useCallback(async () => {
    return callApi('/catalog', { method: 'GET' });
  }, [callApi]);

  const createCatalogProduct = useCallback(
    async (payload) => {
      const data = await callApi('/catalog', { body: payload });
      appendLog('POST /catalog', `Added product "${data.name}"`);
      return data;
    },
    [callApi, appendLog]
  );

  const deleteCatalogProduct = useCallback(
    async (id) => {
      const data = await callApi(`/catalog/${encodeURIComponent(id)}`, { method: 'DELETE' });
      appendLog('DELETE /catalog', `Removed product #${id}`);
      return data;
    },
    [callApi, appendLog]
  );

  const sendMorningDigest = useCallback(
    async (phone) => {
      const data = await callApi('/digest/send', { body: { phone } });
      appendLog('POST /digest/send', `Sent Morning Digest to ${data.phone}`);
      return data;
    },
    [callApi, appendLog]
  );

  const setContactOptOut = useCallback(
    async (target, optedOut) => {
      const data = await callApi('/contacts/opt-out', { body: { target, optedOut } });
      appendLog('POST /contacts/opt-out', `${data.jid} -> ${data.optedOut ? 'Opted Out' : 'Subscribed'}`);
      return data;
    },
    [callApi, appendLog]
  );

  const simulateAiReply = useCallback(
    async (payload) => {
      return callApi('/ai-simulate', { body: payload });
    },
    [callApi]
  );

  const exportBackup = useCallback(async () => {
    return callApi('/backup', { method: 'GET' });
  }, [callApi]);

  const importBackup = useCallback(
    async (backup) => {
      const data = await callApi('/restore', { body: backup });
      appendLog('POST /restore', `Restored ${data.counts?.templates || 0} templates, ${data.counts?.catalog || 0} products`);
      return data;
    },
    [callApi, appendLog]
  );

  const listTenantSeats = useCallback(
    async (tid = tenantId) => {
      return callRootApi(`/api/tenants/${encodeURIComponent(tid)}/seats`, { method: 'GET' });
    },
    [callRootApi, tenantId]
  );

  const addTenantSeat = useCallback(
    async (tid, { username, role }) => {
      const data = await callRootApi(`/api/tenants/${encodeURIComponent(tid)}/seats`, {
        method: 'POST',
        body: { username, role },
      });
      appendLog('POST /seats', `Added @${username} (${role})`);
      return data;
    },
    [callRootApi, appendLog]
  );

  const removeTenantSeat = useCallback(
    async (tid, username) => {
      const data = await callRootApi(
        `/api/tenants/${encodeURIComponent(tid)}/seats/${encodeURIComponent(username)}`,
        { method: 'DELETE' }
      );
      appendLog('DELETE /seats', `Removed @${username}`);
      return data;
    },
    [callRootApi, appendLog]
  );

  const testVoice = useCallback(
    async ({ text, voice, autoLanguageVoice, isVip }) => {
      const data = await callApi('/voice-test', {
        body: { text, voice, autoLanguageVoice, isVip },
      });
      appendLog('POST /voice-test', `Previewed voice ${data.voice} (${data.format})`);
      return data;
    },
    [callApi, appendLog]
  );

  const generateImagePreview = useCallback(
    async ({ prompt, mode = 'imagine' }) => {
      const data = await callApi('/image-generate', {
        body: { prompt, mode },
      });
      setSession((prev) => ({ ...prev, pacing: data.pacing ?? prev.pacing }));
      appendLog('POST /image-generate', `Generated ${mode} via ${data.model} in ${data.latencyMs}ms`);
      return data;
    },
    [callApi, appendLog]
  );

  return {
    auth,
    session,
    allTenants,
    tenantsLoaded,
    socketConnected,
    logs,
    refreshAuth,
    setupOwnerPassword,
    registerUser,
    loginOwner,
    requestPhoneOtpLogin,
    verifyPhoneOtpLogin,
    changePassword,
    sendRecoveryOtp,
    verifyRecoveryPhone,
    generateBackupCodes,
    requestPasswordRecovery,
    resetPasswordWithRecovery,
    fetchAuthSessions,
    revokeAuthSession,
    revokeOtherAuthSessions,
    logoutOwner,
    createWorkspace,
    renameWorkspace,
    deleteWorkspace,
    fetchAdminUsers,
    adminCreateUser,
    adminUpdateUser,
    adminDeleteUser,
    adminUpdateSettings,
    fetchPlans,
    requestPlanUpgrade,
    fetchAdminAlerts,
    clearAdminAlerts,
    createZapUpiOrder,
    checkZapUpiOrder,
    fetchAdminBilling,
    updateAdminBilling,
    createCampaign,
    pauseCampaign,
    resumeCampaign,
    deleteCampaign,
    getDeveloperConfig,
    generateDeveloperApiKey,
    revokeDeveloperApiKey,
    updateDeveloperWebhook,
    testDeveloperWebhook,
    listWorkflows,
    saveWorkflow,
    deleteWorkflow,
    testWorkflow,
    exportContactsCsv,
    connect,
    requestPairingCode,
    sendMessage,
    sendPoll,
    disconnect,
    saveAiConfig,
    testAiConnection,
    clearAiHistory,
    pauseContact,
    resumeContact,
    setContactTone,
    setContactTag,
    fetchChatHistory,
    setBusyMode,
    clearCatchupDigest,
    createReminder,
    deleteReminder,
    listTemplates,
    createTemplate,
    updateTemplate,
    deleteTemplate,
    importKnowledgeBase,
    listSequences,
    createSequence,
    deleteSequence,
    fetchBillingOrders,
    getBookings,
    updateBookingConfig,
    cancelBooking,
    testOrderLookup,
    listCatalog,
    createCatalogProduct,
    deleteCatalogProduct,
    sendMorningDigest,
    setContactOptOut,
    simulateAiReply,
    exportBackup,
    importBackup,
    listTenantSeats,
    addTenantSeat,
    removeTenantSeat,
    testVoice,
    generateImagePreview,
    refreshStatus: fetchStatus,
    refreshTenants: fetchAllTenants,
  };
}
