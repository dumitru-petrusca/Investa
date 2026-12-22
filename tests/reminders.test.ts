import test from 'node:test';
import assert from 'node:assert/strict';

import { executeReadTool, prepareWriteToolCall, type AgentContextSnapshot } from '../src/agentTools.js';
import { buildUpcomingStrip, evaluateNotifications } from '../src/events.js';
import { buildExportFile, MESSAGES, validateAndParseImport, validateReminderFields } from '../src/logic.js';
import { nyDateTimeToUtcMs } from '../src/marketCalendar.js';
import {
  addMonthsClamped,
  nextOccurrence,
  pruneExpiredReminders,
  reminderLabel,
  upcomingReminders,
} from '../src/reminders.js';
import { defaultEventsCache, defaultSettings, parsePersistedState } from '../src/storage.js';
import type { Reminder } from '../src/types.js';

const TODAY = '2026-12-16';
const NOW = nyDateTimeToUtcMs(TODAY, 12, 0);

const REBALANCE: Reminder = { id: 'r1', text: 'Rebalance 401k', date: '2026-01-31', repeat: 'monthly', ticker: null };
const WEEKLY: Reminder = { id: 'r2', text: 'Check options', date: '2026-12-01', repeat: 'weekly', ticker: 'GOOG' };
const ONCE: Reminder = { id: 'r3', text: 'Call accountant', date: '2026-12-20', repeat: 'none', ticker: null };

function makeCtx(reminders: Reminder[]): AgentContextSnapshot {
  return {
    holdings: [{ ticker: 'GOOG', lots: [{ quantity: '1', costBasis: null, buyDate: null }] }],
    sales: [],
    instructions: [],
    reminders,
    quotes: {},
    failed: new Set(),
    settings: defaultSettings(),
    peerOverrides: {},
    eventsCache: defaultEventsCache(),
    historyByTicker: {},
    notificationPermission: 'default',
    fedFunds: null,
    fedFundsFailed: false,
    now: NOW,
  };
}

test('[E53] [R99] next occurrences: monthly clamps to month end, weekly steps 7 days, one-time expires', () => {
  assert.equal(addMonthsClamped('2026-01-31', 1), '2026-02-28');
  assert.equal(addMonthsClamped('2024-01-31', 1), '2024-02-29');
  assert.equal(addMonthsClamped('2026-11-30', 3), '2027-02-28');
  assert.equal(nextOccurrence(REBALANCE, TODAY), '2026-12-31');
  assert.equal(nextOccurrence(REBALANCE, '2027-02-01'), '2027-02-28');
  assert.equal(nextOccurrence(REBALANCE, '2026-01-01'), '2026-01-31');
  assert.equal(nextOccurrence(WEEKLY, TODAY), '2026-12-22');
  assert.equal(nextOccurrence(WEEKLY, '2026-12-22'), '2026-12-22');
  assert.equal(nextOccurrence({ ...REBALANCE, repeat: 'quarterly' }, TODAY), '2027-01-31');
  assert.equal(nextOccurrence({ ...REBALANCE, repeat: 'yearly' }, TODAY), '2027-01-31');
  assert.equal(nextOccurrence(ONCE, TODAY), '2026-12-20');
  assert.equal(nextOccurrence(ONCE, '2026-12-21'), null);
  assert.deepEqual(pruneExpiredReminders([REBALANCE, ONCE], '2026-12-21').map((r) => r.id), ['r1']);

  const up = upcomingReminders([REBALANCE, WEEKLY, ONCE], TODAY, 30);
  assert.deepEqual(up.map((u) => [u.reminder.id, u.date]), [['r3', '2026-12-20'], ['r2', '2026-12-22'], ['r1', '2026-12-31']]);
  assert.deepEqual(upcomingReminders([ONCE], TODAY, 3), []);
  assert.equal(reminderLabel(REBALANCE), 'Rebalance 401k (monthly)');
  assert.equal(reminderLabel(WEEKLY), 'GOOG · Check options (weekly)');
  assert.equal(reminderLabel(ONCE), 'Call accountant');
});

test('[E53] [R56] [R99] [R100] reminders appear in the Upcoming strip and notify once on their day', () => {
  const cache = defaultEventsCache();
  const items = buildUpcomingStrip([], cache, {}, {}, NOW, [REBALANCE, WEEKLY, ONCE]);
  assert.deepEqual(
    items.filter((i) => i.kind === 'reminder').map((i) => [i.date, i.text, i.ticker ?? null]),
    [
      ['2026-12-20', 'Dec 20 · Call accountant', null],
      ['2026-12-22', 'Dec 22 · GOOG · Check options (weekly)', 'GOOG'],
      ['2026-12-31', 'Dec 31 · Rebalance 401k (monthly)', null],
    ],
  );

  const dayBefore = nyDateTimeToUtcMs('2026-12-19', 9, 0);
  const r1 = evaluateNotifications([], cache, {}, {}, dayBefore, [ONCE, REBALANCE]);
  assert.deepEqual(r1.notifications.map((n) => [n.title, n.body, n.tag]), [
    ['Reminder tomorrow: Call accountant', 'Dec 20 · Call accountant', 'reminder:r3:2026-12-20'],
  ]);
  cache.notifications = r1.nextHistory;
  const sameDay = evaluateNotifications([], cache, {}, {}, nyDateTimeToUtcMs('2026-12-20', 9, 0), [ONCE]);
  assert.equal(sameDay.notifications.length, 0);
  const tickerOne = evaluateNotifications([], cache, {}, {}, nyDateTimeToUtcMs('2026-12-22', 9, 0), [WEEKLY]);
  assert.equal(tickerOne.notifications[0]!.title, 'Reminder today: GOOG · Check options');
});

test('[E52] [R98] [R101] add/update/remove_reminder cards, validation, and get_events listing', () => {
  const add = prepareWriteToolCall(
    'add_reminder',
    { text: ' Rebalance  401k ', date: '2027-01-15', repeat: 'Quarterly' },
    [],
    TODAY,
    [],
    [],
    [],
  );
  assert.ok(add.ok);
  assert.equal(add.description, 'Add reminder: “Rebalance 401k” on Jan 15, 2027, quarterly');
  assert.deepEqual(add.normalizedArgs, { text: 'Rebalance 401k', date: '2027-01-15', repeat: 'quarterly', ticker: null });

  const withTicker = prepareWriteToolCall(
    'add_reminder',
    { text: 'Trading window opens', date: '2026-12-20', ticker: 'goog' },
    [],
    TODAY,
    [],
    [],
    [],
  );
  assert.ok(withTicker.ok);
  assert.equal(withTicker.description, 'Add reminder: “Trading window opens” for GOOG on Dec 20, 2026');

  const past = prepareWriteToolCall('add_reminder', { text: 'x', date: '2026-12-15' }, [], TODAY, [], [], []);
  assert.deepEqual(past, { ok: false, error: MESSAGES.reminderInPast });
  assert.equal(prepareWriteToolCall('add_reminder', { text: 'x', date: '2026-12-15', repeat: 'monthly' }, [], TODAY, [], [], []).ok, true);
  assert.deepEqual(validateReminderFields({ text: '', date: TODAY, repeat: 'none', ticker: null }, TODAY), { ok: false, error: MESSAGES.invalidReminderText });
  assert.deepEqual(validateReminderFields({ text: 'x', date: '12/20/2026', repeat: 'none', ticker: null }, TODAY), { ok: false, error: MESSAGES.invalidReminderDate });
  assert.deepEqual(validateReminderFields({ text: 'x', date: TODAY, repeat: 'daily', ticker: null }, TODAY), { ok: false, error: MESSAGES.invalidReminderRepeat });
  const full = Array.from({ length: 50 }, (_, i) => ({ ...ONCE, id: `f${i}` }));
  assert.deepEqual(prepareWriteToolCall('add_reminder', { text: 'x', date: TODAY }, [], TODAY, [], [], full), { ok: false, error: MESSAGES.tooManyReminders });

  const upd = prepareWriteToolCall('update_reminder', { reminder: 1, ticker: 'VOO' }, [], TODAY, [], [], [REBALANCE, ONCE]);
  assert.ok(upd.ok);
  assert.equal(upd.description, 'Update reminder 1: “Rebalance 401k” for VOO on Jan 31, 2026, monthly');
  assert.deepEqual(upd.normalizedArgs, { id: 'r1', updatedReminder: { ...REBALANCE, ticker: 'VOO' } });
  assert.equal(prepareWriteToolCall('update_reminder', { reminder: 1 }, [], TODAY, [], [], [REBALANCE]).ok, false);
  assert.equal(prepareWriteToolCall('update_reminder', { reminder: 3, text: 'y' }, [], TODAY, [], [], [REBALANCE]).ok, false);

  const rem = prepareWriteToolCall('remove_reminder', { reminder: 2 }, [], TODAY, [], [], [REBALANCE, ONCE]);
  assert.ok(rem.ok);
  assert.equal(rem.description, 'Remove reminder 2: “Call accountant” on Dec 20, 2026');
  assert.deepEqual(rem.normalizedArgs, { id: 'r3' });

  const ev = executeReadTool('get_events', {}, makeCtx([REBALANCE, WEEKLY, ONCE])) as { reminders: unknown[] };
  assert.deepEqual(ev.reminders, [
    { reminder: 1, text: 'Rebalance 401k', ticker: null, repeat: 'monthly', firstDate: '2026-01-31', nextDate: '2026-12-31' },
    { reminder: 2, text: 'Check options', ticker: 'GOOG', repeat: 'weekly', firstDate: '2026-12-01', nextDate: '2026-12-22' },
    { reminder: 3, text: 'Call accountant', ticker: null, repeat: 'none', firstDate: '2026-12-20', nextDate: '2026-12-20' },
  ]);
  const filtered = executeReadTool('get_events', { ticker: 'GOOG' }, makeCtx([REBALANCE, WEEKLY])) as { reminders: Array<{ reminder: number }> };
  assert.deepEqual(filtered.reminders.map((r) => r.reminder), [2]);
});

test('[R98] [R69] [R71] [D16] [D22] reminders persist, drop invalid entries, and round-trip through backups', () => {
  const state = parsePersistedState(
    JSON.stringify({ holdings: [], reminders: [REBALANCE, { text: 'Old once', date: '2020-01-01', repeat: 'none' }, { text: '', date: TODAY }] }),
    TODAY,
  );
  assert.equal(state.reminders.length, 2);
  assert.deepEqual(state.reminders[0], REBALANCE);
  assert.equal(state.reminders[1]!.ticker, null);
  assert.ok(state.reminders[1]!.id);

  const file = buildExportFile([], {}, NOW, [], [], [WEEKLY]);
  assert.deepEqual(file.reminders, [{ text: 'Check options', date: '2026-12-01', repeat: 'weekly', ticker: 'GOOG' }]);
  const parsed = validateAndParseImport(JSON.stringify(file), TODAY);
  assert.ok(parsed.ok);
  assert.deepEqual(parsed.value.reminders, file.reminders);
  const { reminders: _none, ...legacy } = file;
  const legacyParsed = validateAndParseImport(JSON.stringify(legacy), TODAY);
  assert.ok(legacyParsed.ok && legacyParsed.value.reminders.length === 0);
  const bad = validateAndParseImport(JSON.stringify({ ...file, reminders: [{ text: 'x', date: 'nope' }] }), TODAY);
  assert.deepEqual(bad, { ok: false, error: `Reminder #1: ${MESSAGES.invalidReminderDate}` });
});
