import { useCallback, useEffect, useRef, useState } from 'react';
import { io } from 'socket.io-client';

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
};

const DEFAULT_AUTH = {
  loading: true,
  configured: false,
  authenticated: false,
  source: 'none',
};

export function useWhatsAppSocket(tenantId) {
  const [auth, setAuth] = useState(DEFAULT_AUTH);
  const [session, setSession] = useState(DEFAULT_SESSION);
  const [allTenants, setAllTenants] = useState([]);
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
      setAuth({ loading: false, configured: false, authenticated: false, source: 'none' });
    });
  }, [refreshAuth]);

  const handleUnauthorizedResponse = useCallback((res, json) => {
    if (res.status === 401) {
      setAuth((prev) => ({
        ...prev,
        loading: false,
        configured: json?.code !== 'SETUP_REQUIRED',
        authenticated: false,
      }));
    }
  }, []);

  const fetchAllTenants = useCallback(async () => {
    try {
      const res = await fetch(`${API_BASE}/api/sessions`, { credentials: 'include' });
      const json = await res.json();
      if (res.status === 401) {
        handleUnauthorizedResponse(res, json);
        return;
      }
      if (res.ok && json.status) {
        setAllTenants(json.data || []);
      }
    } catch {
      // Ignore transient fleet fetch errors
    }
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
      if (socketRef.current) {
        socketRef.current.disconnect();
        socketRef.current = null;
      }
      setSocketConnected(false);
      return;
    }

    const socket = io(SOCKET_URL, { withCredentials: true });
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
        }));
      }
    });

    socket.on('whatsapp:status', (data) => {
      if (data?.tenantId && data.tenantId !== tenantRef.current) return;
      setSession((prev) => ({ ...prev, ...data }));
      appendLog('whatsapp:status', `Status -> ${data?.status}`);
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

    socket.on('whatsapp:authenticated', () => {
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

    return () => {
      socket.disconnect();
      socketRef.current = null;
    };
  }, [auth.authenticated, appendLog, fetchAllTenants]);

  useEffect(() => {
    if (!auth.authenticated) return;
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
    setAuth({ loading: false, configured: true, authenticated: true, source: 'file' });
    return json.data;
  }, []);

  const loginOwner = useCallback(async (password) => {
    const res = await fetch(`${API_BASE}/api/auth/login`, {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password }),
    });
    const json = await res.json();
    if (!res.ok || !json.status) {
      throw new Error(json.error || 'Login failed');
    }
    setAuth((prev) => ({ ...prev, loading: false, configured: true, authenticated: true }));
    return json.data;
  }, []);

  const logoutOwner = useCallback(async () => {
    await fetch(`${API_BASE}/api/auth/logout`, {
      method: 'POST',
      credentials: 'include',
    });
    setAuth((prev) => ({ ...prev, authenticated: false }));
    setSession(DEFAULT_SESSION);
    setAllTenants([]);
    setLogs([]);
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
    async ({ target, when, message }) => {
      const data = await callApi('/reminders', { body: { target, when, message } });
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
      appendLog('POST /image-generate', `Generated ${mode} via ${data.model} in ${data.latencyMs}ms`);
      return data;
    },
    [callApi, appendLog]
  );

  return {
    auth,
    session,
    allTenants,
    socketConnected,
    logs,
    setupOwnerPassword,
    loginOwner,
    logoutOwner,
    connect,
    requestPairingCode,
    sendMessage,
    disconnect,
    saveAiConfig,
    testAiConnection,
    clearAiHistory,
    pauseContact,
    resumeContact,
    setContactTone,
    fetchChatHistory,
    setBusyMode,
    clearCatchupDigest,
    createReminder,
    deleteReminder,
    testVoice,
    generateImagePreview,
    refreshStatus: fetchStatus,
    refreshTenants: fetchAllTenants,
  };
}
