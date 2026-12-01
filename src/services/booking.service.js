import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { sessionSyncStore } from './session.sync.js';
import { getSessionsRoot, sanitizeTenantId, ValidationError } from './whatsapp.helpers.js';

export const extractBookingTag = (rawText) => {
  const value = String(rawText ?? '');
  const match = value.match(/\[\[BOOK_SLOT:\s*(\d{4}-\d{2}-\d{2})\s*\|\s*(\d{2}:\d{2})(?:\s*\|\s*([^\]]*))?\]\]/i);
  if (!match) return null;
  return {
    date: match[1].trim(),
    time: match[2].trim(),
    contactName: String(match[3] ?? '').trim(),
    extraText: value.replace(match[0], '').trim(),
  };
};

export class BookingService {
  constructor(options = {}) {
    this.sessionsBaseDir = options.sessionsBaseDir ?? process.cwd();
    this.sessionsDirName = options.sessionsDirName ?? (process.env.WA_SESSIONS_DIR || '.wa_sessions');
    this.onStateMutated =
      options.onStateMutated ??
      (options.sessionsBaseDir || options.sessionsDirName ? null : () => sessionSyncStore.scheduleSync());
    this.byTenant = new Map();
  }

  getFilePath(tenantId) {
    const cleanTenantId = sanitizeTenantId(tenantId);
    const root = getSessionsRoot(this.sessionsBaseDir, this.sessionsDirName);
    const dir = path.resolve(root, 'ai_bookings');
    const filePath = path.resolve(dir, `bookings_${cleanTenantId}.json`);
    if (!filePath.startsWith(dir + path.sep)) {
      throw new ValidationError('Unsafe booking storage path detected');
    }
    return { dir, filePath, cleanTenantId };
  }

  defaultConfig() {
    return {
      enabled: false,
      bookingTitle: 'Consultation Call',
      slotDurationMin: 30,
      workStartHour: 10,
      workEndHour: 18,
      autoRemindMinutes: 60,
    };
  }

  ensureLoaded(tenantId) {
    const { filePath, cleanTenantId } = this.getFilePath(tenantId);
    if (this.byTenant.has(cleanTenantId)) {
      return { cleanTenantId, data: this.byTenant.get(cleanTenantId) };
    }

    const data = { config: this.defaultConfig(), bookings: [] };
    if (fs.existsSync(filePath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
        if (parsed?.config && typeof parsed.config === 'object') {
          data.config = { ...this.defaultConfig(), ...parsed.config };
        }
        if (Array.isArray(parsed?.bookings)) {
          data.bookings = parsed.bookings;
        }
      } catch {
        // Ignore corrupt file
      }
    }
    this.byTenant.set(cleanTenantId, data);
    return { cleanTenantId, data };
  }

  persist(tenantId) {
    const { dir, filePath, cleanTenantId } = this.getFilePath(tenantId);
    const current = this.byTenant.get(cleanTenantId) ?? { config: this.defaultConfig(), bookings: [] };
    current.bookings = current.bookings.slice(-200);
    this.byTenant.set(cleanTenantId, current);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(filePath, JSON.stringify(current, null, 2), 'utf8');
    this.onStateMutated?.();
  }

  getConfig(tenantId) {
    return { ...this.ensureLoaded(tenantId).data.config };
  }

  updateConfig(tenantId, updates = {}) {
    const { cleanTenantId, data } = this.ensureLoaded(tenantId);
    const curr = data.config;
    const startH = updates.workStartHour !== undefined ? Number(updates.workStartHour) : curr.workStartHour;
    const endH = updates.workEndHour !== undefined ? Number(updates.workEndHour) : curr.workEndHour;
    if (!Number.isFinite(startH) || !Number.isFinite(endH) || startH < 0 || endH > 23 || startH >= endH) {
      throw new ValidationError('Working hours must satisfy 0 <= startHour < endHour <= 23.');
    }

    data.config = {
      enabled: updates.enabled !== undefined ? Boolean(updates.enabled) : curr.enabled,
      bookingTitle:
        typeof updates.bookingTitle === 'string' && updates.bookingTitle.trim()
          ? updates.bookingTitle.trim().slice(0, 60)
          : curr.bookingTitle,
      slotDurationMin: Math.min(120, Math.max(15, Number(updates.slotDurationMin ?? curr.slotDurationMin))),
      workStartHour: startH,
      workEndHour: endH,
      autoRemindMinutes: Math.min(1440, Math.max(0, Number(updates.autoRemindMinutes ?? curr.autoRemindMinutes))),
    };
    this.persist(cleanTenantId);
    return { ...data.config };
  }

  getAvailableSlots(tenantId, dateStr) {
    const { data } = this.ensureLoaded(tenantId);
    const cleanDate = String(dateStr || new Date().toISOString().slice(0, 10)).trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(cleanDate)) {
      throw new ValidationError('Date must be in YYYY-MM-DD format.');
    }

    const { workStartHour, workEndHour, slotDurationMin } = data.config;
    const taken = new Set(
      data.bookings
        .filter((b) => b.status === 'confirmed' && b.date === cleanDate)
        .map((b) => b.time)
    );

    const slots = [];
    for (let mins = workStartHour * 60; mins + slotDurationMin <= workEndHour * 60; mins += slotDurationMin) {
      const hh = String(Math.floor(mins / 60)).padStart(2, '0');
      const mm = String(mins % 60).padStart(2, '0');
      const label = `${hh}:${mm}`;
      if (!taken.has(label)) slots.push(label);
    }
    return slots;
  }

  listBookings(tenantId) {
    const { data } = this.ensureLoaded(tenantId);
    return [...data.bookings].sort((a, b) => `${a.date} ${a.time}`.localeCompare(`${b.date} ${b.time}`));
  }

  createBooking(tenantId, { targetJid = '', contactName = '', date, time, notes = '' } = {}) {
    const cleanDate = String(date ?? '').trim();
    const cleanTime = String(time ?? '').trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(cleanDate)) {
      throw new ValidationError('Booking date must be YYYY-MM-DD.');
    }
    if (!/^\d{2}:\d{2}$/.test(cleanTime)) {
      throw new ValidationError('Booking time must be HH:MM (24-hour).');
    }

    const { cleanTenantId, data } = this.ensureLoaded(tenantId);
    const conflict = data.bookings.find(
      (b) => b.status === 'confirmed' && b.date === cleanDate && b.time === cleanTime
    );
    if (conflict) {
      throw new ValidationError(`Slot ${cleanDate} ${cleanTime} is already booked.`);
    }

    const entry = {
      id: crypto.randomUUID().slice(0, 8),
      tenantId: cleanTenantId,
      title: data.config.bookingTitle,
      targetJid: String(targetJid || '').trim(),
      contactName: String(contactName || '').trim(),
      date: cleanDate,
      time: cleanTime,
      notes: String(notes || '').trim(),
      status: 'confirmed',
      createdAt: new Date().toISOString(),
    };
    data.bookings.push(entry);
    this.persist(cleanTenantId);
    return entry;
  }

  cancelBooking(tenantId, bookingId) {
    const { cleanTenantId, data } = this.ensureLoaded(tenantId);
    const target = data.bookings.find((b) => b.id === bookingId);
    if (!target) return { id: bookingId, cancelled: false };
    target.status = 'cancelled';
    this.persist(cleanTenantId);
    return { id: bookingId, cancelled: true };
  }

  deleteTenant(tenantId) {
    const { filePath, cleanTenantId } = this.getFilePath(tenantId);
    this.byTenant.delete(cleanTenantId);
    if (fs.existsSync(filePath)) {
      fs.rmSync(filePath, { force: true });
      this.onStateMutated?.();
    }
    return { deleted: true, tenantId: cleanTenantId };
  }
}

export const bookingService = new BookingService();
