import test from 'node:test';
import assert from 'node:assert/strict';
import dayjs from 'dayjs';
import { MessagePacer } from '../src/services/message.pacer.js';
import { ValidationError } from '../src/services/whatsapp.helpers.js';

test('MessagePacer enforces random delay between consecutive sends per tenant', async () => {
  const sleepCalls = [];
  let currentNow = dayjs('2026-11-29T14:00:00');
  const pacer = new MessagePacer({
    minDelayMs: 3000,
    maxDelayMs: 8000,
    enforceQuietHours: true,
    nowProvider: () => currentNow,
    randomProvider: () => 0.5, // midpoint -> 5500ms
    sleepFn: async (ms) => {
      sleepCalls.push(ms);
    },
  });

  await pacer.scheduleSend('t1', async () => 'first');
  assert.equal(sleepCalls.length, 0);

  await pacer.scheduleSend('t1', async () => 'second');
  assert.equal(sleepCalls.length, 1);
  assert.ok(sleepCalls[0] >= 3000 && sleepCalls[0] <= 8000);
});

test('MessagePacer blocks sends during quiet hours (22:00 - 07:00) and allows daytime', async () => {
  let hour = 23;
  const pacer = new MessagePacer({
    minDelayMs: 0,
    maxDelayMs: 0,
    enforceQuietHours: true,
    nowProvider: () => dayjs().hour(hour).minute(30),
  });

  await assert.rejects(
    () => pacer.scheduleSend('t1', async () => 'blocked'),
    (err) => err instanceof ValidationError && err.statusCode === 429
  );

  // Explicit override works for testing/urgent bypass
  const bypassed = await pacer.scheduleSend('t1', async () => 'ok', { skipQuietHours: true });
  assert.equal(bypassed, 'ok');

  hour = 6;
  await assert.rejects(
    () => pacer.scheduleSend('t1', async () => 'blocked-morning'),
    (err) => err instanceof ValidationError && err.statusCode === 429
  );

  hour = 14;
  const daytime = await pacer.scheduleSend('t1', async () => 'allowed');
  assert.equal(daytime, 'allowed');
});

test('MessagePacer caps daily bursts and resets on a new calendar day', async () => {
  let currentDate = dayjs('2026-11-29T12:00:00');
  const pacer = new MessagePacer({
    minDelayMs: 0,
    maxDelayMs: 0,
    dailyCap: 2,
    enforceQuietHours: false,
    nowProvider: () => currentDate,
    sleepFn: async () => {},
  });

  await pacer.scheduleSend('t1', async () => 1);
  await pacer.scheduleSend('t1', async () => 2);

  await assert.rejects(
    () => pacer.scheduleSend('t1', async () => 3),
    (err) => err instanceof ValidationError && err.statusCode === 429
  );

  currentDate = dayjs('2026-11-30T12:00:00');
  const nextDayResult = await pacer.scheduleSend('t1', async () => 4);
  assert.equal(nextDayResult, 4);
});
