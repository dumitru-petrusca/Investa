/**
 * NYSE market calendar and America/New_York time utilities (D2, E30).
 * Holidays and early closes are computed from rules rather than a static yearly table.
 */

const NY_TZ = 'America/New_York';

const NY_PARTS_FMT = new Intl.DateTimeFormat('en-US', {
  timeZone: NY_TZ,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  weekday: 'short',
  hourCycle: 'h23',
});

export interface NyDateTimeParts {
  year: number;
  month: number; // 1-12
  day: number; // 1-31
  hour: number; // 0-23
  minute: number; // 0-59
  second: number; // 0-59
  weekday: number; // 0=Sun..6=Sat
  dateStr: string; // YYYY-MM-DD
}

const WEEKDAY_MAP: Record<string, number> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
};

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

export function formatIsoDate(year: number, month: number, day: number): string {
  return `${String(year).padStart(4, '0')}-${pad2(month)}-${pad2(day)}`;
}

export function parseIsoDate(dateStr: string): { year: number; month: number; day: number } | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateStr);
  if (!m) return null;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  const probe = new Date(Date.UTC(year, month - 1, day));
  if (
    probe.getUTCFullYear() !== year ||
    probe.getUTCMonth() + 1 !== month ||
    probe.getUTCDate() !== day
  ) {
    return null;
  }
  return { year, month, day };
}

export function dayOfWeekUtc(year: number, month: number, day: number): number {
  return new Date(Date.UTC(year, month - 1, day)).getUTCDay();
}

export function addCalendarDays(dateStr: string, deltaDays: number): string {
  const parsed = parseIsoDate(dateStr);
  if (!parsed) throw new Error(`Invalid ISO date: ${dateStr}`);
  const dt = new Date(Date.UTC(parsed.year, parsed.month - 1, parsed.day + deltaDays));
  return formatIsoDate(dt.getUTCFullYear(), dt.getUTCMonth() + 1, dt.getUTCDate());
}

export function daysBetween(dateA: string, dateB: string): number {
  const a = parseIsoDate(dateA);
  const b = parseIsoDate(dateB);
  if (!a || !b) throw new Error(`Invalid ISO date(s): ${dateA}, ${dateB}`);
  const msA = Date.UTC(a.year, a.month - 1, a.day);
  const msB = Date.UTC(b.year, b.month - 1, b.day);
  return Math.round((msB - msA) / 86_400_000);
}

export function toNewYorkParts(input: Date | number): NyDateTimeParts {
  const dt = typeof input === 'number' ? new Date(input) : input;
  const parts = NY_PARTS_FMT.formatToParts(dt);
  let year = 0;
  let month = 0;
  let day = 0;
  let hour = 0;
  let minute = 0;
  let second = 0;
  let weekday = 0;
  for (const p of parts) {
    switch (p.type) {
      case 'year':
        year = Number(p.value);
        break;
      case 'month':
        month = Number(p.value);
        break;
      case 'day':
        day = Number(p.value);
        break;
      case 'hour':
        hour = Number(p.value) % 24;
        break;
      case 'minute':
        minute = Number(p.value);
        break;
      case 'second':
        second = Number(p.value);
        break;
      case 'weekday':
        weekday = WEEKDAY_MAP[p.value] ?? 0;
        break;
    }
  }
  return {
    year,
    month,
    day,
    hour,
    minute,
    second,
    weekday,
    dateStr: formatIsoDate(year, month, day),
  };
}

export function toNewYorkDateString(input: Date | number): string {
  return toNewYorkParts(input).dateStr;
}

/**
 * Converts an America/New_York wall-clock date & time to UTC epoch milliseconds.
 */
export function nyDateTimeToUtcMs(
  nyDate: string,
  hour: number,
  minute: number,
  second = 0,
): number {
  const parsed = parseIsoDate(nyDate);
  if (!parsed) throw new Error(`Invalid NY date: ${nyDate}`);
  const targetNaive = Date.UTC(parsed.year, parsed.month - 1, parsed.day, hour, minute, second);

  const offsetAt = (utcMs: number): number => {
    const p = toNewYorkParts(utcMs);
    const asNaive = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
    return asNaive - utcMs;
  };

  const firstGuess = targetNaive - offsetAt(targetNaive);
  return targetNaive - offsetAt(firstGuess);
}

/**
 * Anonymous Gregorian algorithm for Easter Sunday.
 */
export function easterSunday(year: number): { month: number; day: number } {
  const a = year % 19;
  const b = Math.floor(year / 100);
  const c = year % 100;
  const d = Math.floor(b / 4);
  const e = b % 4;
  const f = Math.floor((b + 8) / 25);
  const g = Math.floor((b - f + 1) / 3);
  const h = (19 * a + b - d - g + 15) % 30;
  const i = Math.floor(c / 4);
  const k = c % 4;
  const l = (32 + 2 * e + 2 * i - h - k) % 7;
  const m = Math.floor((a + 11 * h + 22 * l) / 451);
  const month = Math.floor((h + l - 7 * m + 114) / 31);
  const day = ((h + l - 7 * m + 114) % 31) + 1;
  return { month, day };
}

function nthWeekdayOfMonth(year: number, month: number, weekday: number, nth: number): string {
  const firstDow = dayOfWeekUtc(year, month, 1);
  const offset = (weekday - firstDow + 7) % 7;
  const day = 1 + offset + (nth - 1) * 7;
  return formatIsoDate(year, month, day);
}

function lastWeekdayOfMonth(year: number, month: number, weekday: number): string {
  const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
  const lastDow = dayOfWeekUtc(year, month, lastDay);
  const back = (lastDow - weekday + 7) % 7;
  return formatIsoDate(year, month, lastDay - back);
}

function observedFixedHoliday(year: number, month: number, day: number): string {
  const dow = dayOfWeekUtc(year, month, day);
  const base = formatIsoDate(year, month, day);
  if (dow === 6) return addCalendarDays(base, -1); // Saturday -> Friday
  if (dow === 0) return addCalendarDays(base, 1); // Sunday -> Monday
  return base;
}

const HOLIDAY_CACHE = new Map<number, Set<string>>();
const EARLY_CLOSE_CACHE = new Map<number, Set<string>>();

/**
 * Returns the set of NYSE holiday dates (YYYY-MM-DD) for the given calendar year (D2).
 */
export function getNyseHolidays(year: number): ReadonlySet<string> {
  const cached = HOLIDAY_CACHE.get(year);
  if (cached) return cached;

  const holidays = new Set<string>();

  // 1. New Year's Day (Jan 1; not observed when it falls on Saturday; Sunday -> Monday Jan 2)
  const jan1Dow = dayOfWeekUtc(year, 1, 1);
  if (jan1Dow === 0) {
    holidays.add(formatIsoDate(year, 1, 2));
  } else if (jan1Dow !== 6) {
    holidays.add(formatIsoDate(year, 1, 1));
  }

  // 2. Martin Luther King Jr. Day (3rd Monday of January)
  holidays.add(nthWeekdayOfMonth(year, 1, 1, 3));

  // 3. Washington's Birthday (3rd Monday of February)
  holidays.add(nthWeekdayOfMonth(year, 2, 1, 3));

  // 4. Good Friday (2 days before Easter Sunday)
  const easter = easterSunday(year);
  holidays.add(addCalendarDays(formatIsoDate(year, easter.month, easter.day), -2));

  // 5. Memorial Day (last Monday of May)
  holidays.add(lastWeekdayOfMonth(year, 5, 1));

  // 6. Juneteenth (June 19, from 2022)
  if (year >= 2022) {
    holidays.add(observedFixedHoliday(year, 6, 19));
  }

  // 7. Independence Day (July 4)
  holidays.add(observedFixedHoliday(year, 7, 4));

  // 8. Labor Day (1st Monday of September)
  holidays.add(nthWeekdayOfMonth(year, 9, 1, 1));

  // 9. Thanksgiving (4th Thursday of November)
  holidays.add(nthWeekdayOfMonth(year, 11, 4, 4));

  // 10. Christmas Day (December 25)
  holidays.add(observedFixedHoliday(year, 12, 25));

  HOLIDAY_CACHE.set(year, holidays);
  return holidays;
}

/**
 * Returns the set of NYSE early-close (13:00 ET) trading dates for the given year (D2).
 */
export function getNyseEarlyCloses(year: number): ReadonlySet<string> {
  const cached = EARLY_CLOSE_CACHE.get(year);
  if (cached) return cached;

  const holidays = getNyseHolidays(year);
  const early = new Set<string>();

  const candidates = [
    formatIsoDate(year, 7, 3), // July 3
    addCalendarDays(nthWeekdayOfMonth(year, 11, 4, 4), 1), // Day after Thanksgiving
    formatIsoDate(year, 12, 24), // December 24
  ];

  for (const dateStr of candidates) {
    const p = parseIsoDate(dateStr)!;
    const dow = dayOfWeekUtc(p.year, p.month, p.day);
    if (dow !== 0 && dow !== 6 && !holidays.has(dateStr)) {
      early.add(dateStr);
    }
  }

  EARLY_CLOSE_CACHE.set(year, early);
  return early;
}

export function isTradingDay(nyDateStr: string): boolean {
  const parsed = parseIsoDate(nyDateStr);
  if (!parsed) return false;
  const dow = dayOfWeekUtc(parsed.year, parsed.month, parsed.day);
  if (dow === 0 || dow === 6) return false;
  return !getNyseHolidays(parsed.year).has(nyDateStr);
}

export interface SessionHours {
  openMinute: number; // minutes from midnight ET (570 = 09:30)
  closeMinute: number; // minutes from midnight ET (960 = 16:00, 780 = 13:00)
}

export function getSessionHours(nyDateStr: string): SessionHours | null {
  if (!isTradingDay(nyDateStr)) return null;
  const year = Number(nyDateStr.slice(0, 4));
  const closeMinute = getNyseEarlyCloses(year).has(nyDateStr) ? 13 * 60 : 16 * 60;
  return { openMinute: 9 * 60 + 30, closeMinute };
}

/**
 * Prices stamped up to this long after the close still belong to the session: the closing auction
 * print is reported at (or just after) the closing time (R82).
 */
export const CLOSE_PRINT_GRACE_MS = 5_000;

/** The regular session of a NY trading date as epoch ms [open, close], or null if closed (D2). */
export function sessionWindow(nyDateStr: string): { open: number; close: number } | null {
  const hours = getSessionHours(nyDateStr);
  if (!hours) return null;
  return {
    open: nyDateTimeToUtcMs(nyDateStr, Math.floor(hours.openMinute / 60), hours.openMinute % 60),
    close: nyDateTimeToUtcMs(nyDateStr, Math.floor(hours.closeMinute / 60), hours.closeMinute % 60),
  };
}

/**
 * True if `timeMs` falls in its day's regular session (D2): 09:30 to the close, plus `graceMs`
 * for the closing auction print. Pre-market and after-hours times are false (R82).
 */
export function isInRegularSession(timeMs: number, graceMs: number = CLOSE_PRINT_GRACE_MS): boolean {
  const w = sessionWindow(toNewYorkDateString(timeMs));
  return w !== null && timeMs >= w.open && timeMs <= w.close + graceMs;
}

/**
 * True iff `now` falls during the NYSE regular session (09:30 to close, D2).
 */
export function isMarketOpen(now: Date | number): boolean {
  const p = toNewYorkParts(now);
  const hours = getSessionHours(p.dateStr);
  if (!hours) return false;
  const mins = p.hour * 60 + p.minute;
  return mins >= hours.openMinute && mins < hours.closeMinute;
}

/**
 * Most recent trading session that has started (today if trading day & >= 09:30 ET, else prior trading day).
 */
export function latestSessionDate(now: Date | number): string {
  const p = toNewYorkParts(now);
  const hours = getSessionHours(p.dateStr);
  if (hours && p.hour * 60 + p.minute >= hours.openMinute) {
    return p.dateStr;
  }
  let cursor = addCalendarDays(p.dateStr, -1);
  while (!isTradingDay(cursor)) {
    cursor = addCalendarDays(cursor, -1);
  }
  return cursor;
}

/**
 * Most recent completed trading session (today if trading day & >= close time ET, else prior trading day).
 */
export function previousCompletedSessionDate(now: Date | number): string {
  const p = toNewYorkParts(now);
  const hours = getSessionHours(p.dateStr);
  if (hours && p.hour * 60 + p.minute >= hours.closeMinute) {
    return p.dateStr;
  }
  let cursor = addCalendarDays(p.dateStr, -1);
  while (!isTradingDay(cursor)) {
    cursor = addCalendarDays(cursor, -1);
  }
  return cursor;
}

/**
 * True if `timestampMs` is strictly after the close of its trading day (or on a non-trading day).
 */
export function isAfterSessionClose(timestampMs: number): boolean {
  const p = toNewYorkParts(timestampMs);
  const hours = getSessionHours(p.dateStr);
  if (!hours) return true;
  return p.hour * 60 + p.minute >= hours.closeMinute;
}
