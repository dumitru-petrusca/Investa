/**
 * User reminders (R98–R101, D22): validation, recurrence, and the next occurrences that feed the
 * Upcoming strip, notifications, and the agent.
 */
import { addCalendarDays, formatIsoDate, parseIsoDate } from './marketCalendar.js';
import type { Reminder, ReminderRepeat } from './types.js';

export const MAX_REMINDERS = 50;

export const REPEAT_LABELS: Record<ReminderRepeat, string> = {
  none: 'once',
  weekly: 'weekly',
  monthly: 'monthly',
  quarterly: 'quarterly',
  yearly: 'yearly',
};

export function newReminderId(now: number = Date.now()): string {
  return `${now}-${Math.random().toString(36).slice(2, 8)}`;
}

/** The same day n months later, clamped to the month's last day (Jan 31 + 1 month = Feb 28/29). */
export function addMonthsClamped(dateStr: string, months: number): string {
  const p = parseIsoDate(dateStr);
  if (!p) return dateStr;
  const total = p.year * 12 + (p.month - 1) + months;
  const year = Math.floor(total / 12);
  const month = (total % 12) + 1;
  const maxDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return formatIsoDate(year, month, Math.min(p.day, maxDay));
}

function nthOccurrence(r: Reminder, n: number): string {
  switch (r.repeat) {
    case 'none':
      return r.date;
    case 'weekly':
      return addCalendarDays(r.date, 7 * n);
    case 'monthly':
      return addMonthsClamped(r.date, n);
    case 'quarterly':
      return addMonthsClamped(r.date, 3 * n);
    case 'yearly':
      return addMonthsClamped(r.date, 12 * n);
  }
}

/**
 * The first occurrence on or after `fromNy` (R99): the date itself for a one-time reminder (null
 * once it has passed); for repeating ones, the first repeat on or after that day.
 */
export function nextOccurrence(r: Reminder, fromNy: string): string | null {
  if (r.repeat === 'none') return r.date >= fromNy ? r.date : null;
  if (r.date >= fromNy) return r.date;
  const from = parseIsoDate(fromNy);
  const start = parseIsoDate(r.date);
  if (!from || !start) return null;
  // Jump close, then step forward
  let n: number;
  if (r.repeat === 'weekly') {
    const days = Math.round((Date.UTC(from.year, from.month - 1, from.day) - Date.UTC(start.year, start.month - 1, start.day)) / 86_400_000);
    n = Math.max(0, Math.floor(days / 7));
  } else {
    const step = r.repeat === 'monthly' ? 1 : r.repeat === 'quarterly' ? 3 : 12;
    const months = (from.year - start.year) * 12 + (from.month - start.month);
    n = Math.max(0, Math.floor(months / step) - 1);
  }
  for (let i = 0; i < 1000; i++) {
    const occ = nthOccurrence(r, n + i);
    if (occ >= fromNy) return occ;
  }
  return null;
}

/** One-time reminders whose date has passed are dropped (R99). */
export function pruneExpiredReminders(reminders: readonly Reminder[], todayNy: string): Reminder[] {
  return reminders.filter((r) => r.repeat !== 'none' || r.date >= todayNy);
}

export interface UpcomingReminder {
  reminder: Reminder;
  date: string;
}

/** Reminders with their next occurrence within `days` of today (inclusive), soonest first (R99). */
export function upcomingReminders(
  reminders: readonly Reminder[],
  todayNy: string,
  days: number,
): UpcomingReminder[] {
  const max = addCalendarDays(todayNy, days);
  const out: UpcomingReminder[] = [];
  for (const reminder of reminders) {
    const date = nextOccurrence(reminder, todayNy);
    if (date && date <= max) out.push({ reminder, date });
  }
  return out.sort((a, b) => a.date.localeCompare(b.date));
}

/** Strip and notification wording (R99): "<text>" with the ticker first and the repeat last. */
export function reminderLabel(r: Reminder): string {
  const tickerBit = r.ticker ? `${r.ticker} · ` : '';
  const repeatBit = r.repeat === 'none' ? '' : ` (${REPEAT_LABELS[r.repeat]})`;
  return `${tickerBit}${r.text}${repeatBit}`;
}
