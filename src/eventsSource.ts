import { Decimal } from './decimal.js';
import { RateLimiter } from './historySource.js';
import { addCalendarDays, formatIsoDate, parseIsoDate, toNewYorkDateString } from './marketCalendar.js';
import type { FetchLike } from './priceSource.js';
import type {
  AnalystRatingMonth,
  EarningsEvent,
  EarningsHour,
  EpsQuarter,
  FomcMeeting,
  NewsItem,
} from './types.js';

const FINNHUB_BASE = 'https://finnhub.io/api/v1';
const REQUEST_TIMEOUT_MS = 12_000;
const EVENTS_RATE_LIMIT_MAX = 20; // D12: 20 calls/min so quotes keep most of 60/min
const EVENTS_RATE_LIMIT_WINDOW_MS = 61_000;

export function createEventsRateLimiter(
  nowFn?: () => number,
  sleepFn?: (ms: number, signal?: AbortSignal) => Promise<void>,
): RateLimiter {
  return new RateLimiter(EVENTS_RATE_LIMIT_MAX, EVENTS_RATE_LIMIT_WINDOW_MS, nowFn, sleepFn);
}

async function finnhubGetJson(
  pathAndQuery: string,
  apiKey: string,
  fetchImpl: FetchLike,
  signal?: AbortSignal,
): Promise<{ ok: true; data: unknown } | { ok: false; reason: string }> {
  if (!apiKey) return { ok: false, reason: 'missing API key' };
  const sep = pathAndQuery.includes('?') ? '&' : '?';
  const url = `${FINNHUB_BASE}${pathAndQuery}${sep}token=${encodeURIComponent(apiKey)}`;

  const controller = new AbortController();
  const onOuterAbort = () => controller.abort();
  signal?.addEventListener('abort', onOuterAbort, { once: true });
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

  try {
    const resp = await fetchImpl(url, { signal: controller.signal });
    if (!resp.ok) {
      if (resp.status === 401 || resp.status === 403) return { ok: false, reason: 'API key rejected' };
      if (resp.status === 429) return { ok: false, reason: 'rate limited' };
      return { ok: false, reason: `HTTP ${resp.status}` };
    }
    const data: unknown = await resp.json();
    return { ok: true, data };
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError' && signal?.aborted) {
      throw err;
    }
    return { ok: false, reason: 'network error' };
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onOuterAbort);
  }
}

/**
 * Fetches upcoming earnings for `ticker` from yesterday to 3 months ahead (R54, D12).
 */
export async function fetchTickerEarnings(
  ticker: string,
  apiKey: string,
  now: number = Date.now(),
  fetchImpl: FetchLike = fetch,
  signal?: AbortSignal,
): Promise<{ ok: true; earnings: EarningsEvent[] } | { ok: false; reason: string }> {
  const today = toNewYorkDateString(now);
  const from = addCalendarDays(today, -1);
  const to = addCalendarDays(today, 92);
  const path = `/calendar/earnings?symbol=${encodeURIComponent(ticker)}&from=${from}&to=${to}`;
  const res = await finnhubGetJson(path, apiKey, fetchImpl, signal);
  if (!res.ok) return res;

  const obj = res.data as Record<string, unknown> | null;
  const list = obj && typeof obj === 'object' && Array.isArray(obj.earningsCalendar)
    ? obj.earningsCalendar
    : [];

  const seen = new Set<string>();
  const earnings: EarningsEvent[] = [];
  for (const raw of list) {
    if (typeof raw !== 'object' || raw === null) continue;
    const item = raw as Record<string, unknown>;
    const sym = typeof item.symbol === 'string' ? item.symbol.trim().toUpperCase() : '';
    if (sym && sym !== ticker) continue;
    if (typeof item.date !== 'string' || !parseIsoDate(item.date)) continue;
    const rawHour = typeof item.hour === 'string' ? item.hour.trim().toLowerCase() : '';
    const hour: EarningsHour =
      rawHour === 'bmo' || rawHour === 'amc' || rawHour === 'dmh' ? rawHour : '';
    const key = `${item.date}:${hour}`;
    if (seen.has(key)) continue;
    seen.add(key);
    earnings.push({ date: item.date, hour });
  }
  earnings.sort((a, b) => a.date.localeCompare(b.date));
  return { ok: true, earnings };
}

/**
 * Fetches the latest 5 news headlines from the past 7 days for `ticker` (R54, D12).
 */
export async function fetchCompanyNews(
  ticker: string,
  apiKey: string,
  now: number = Date.now(),
  fetchImpl: FetchLike = fetch,
  signal?: AbortSignal,
): Promise<{ ok: true; news: NewsItem[] } | { ok: false; reason: string }> {
  const today = toNewYorkDateString(now);
  const from = addCalendarDays(today, -7);
  const path = `/company-news?symbol=${encodeURIComponent(ticker)}&from=${from}&to=${today}`;
  const res = await finnhubGetJson(path, apiKey, fetchImpl, signal);
  if (!res.ok) return res;

  if (!Array.isArray(res.data)) return { ok: true, news: [] };

  const items: NewsItem[] = [];
  const seenTitles = new Set<string>();
  for (const raw of res.data) {
    if (typeof raw !== 'object' || raw === null) continue;
    const o = raw as Record<string, unknown>;
    const headline = typeof o.headline === 'string' ? o.headline.trim() : '';
    const dtSec = typeof o.datetime === 'number' && Number.isFinite(o.datetime) ? o.datetime : 0;
    if (!headline || dtSec <= 0) continue;
    const dedupe = headline.toLowerCase();
    if (seenTitles.has(dedupe)) continue;
    seenTitles.add(dedupe);
    const rawUrl = typeof o.url === 'string' ? o.url.trim() : '';
    const safeUrl = /^https?:\/\//i.test(rawUrl) ? rawUrl : '';
    items.push({
      headline,
      source: typeof o.source === 'string' ? o.source.trim() : '',
      datetime: dtSec * 1000,
      url: safeUrl,
      summary: typeof o.summary === 'string' ? o.summary.trim() : '',
    });
  }
  items.sort((a, b) => b.datetime - a.datetime);
  return { ok: true, news: items.slice(0, 5) };
}

/**
 * Fetches company profile from Finnhub /stock/profile2. Empty object means ETF/fund (D14).
 */
export async function fetchStockProfile(
  ticker: string,
  apiKey: string,
  fetchImpl: FetchLike = fetch,
  signal?: AbortSignal,
): Promise<{ ok: true; isEtf: boolean; name: string | null } | { ok: false; reason: string }> {
  const res = await finnhubGetJson(
    `/stock/profile2?symbol=${encodeURIComponent(ticker)}`,
    apiKey,
    fetchImpl,
    signal,
  );
  if (!res.ok) return res;
  if (typeof res.data !== 'object' || res.data === null || Array.isArray(res.data)) {
    return { ok: true, isEtf: true, name: null };
  }
  const obj = res.data as Record<string, unknown>;
  const name = typeof obj.name === 'string' && obj.name.trim() ? obj.name.trim() : null;
  const isEtf = !name;
  return { ok: true, isEtf, name };
}

/**
 * Fallback name lookup for ETFs/funds via Finnhub /search (D14).
 */
export async function fetchSymbolSearchName(
  ticker: string,
  apiKey: string,
  fetchImpl: FetchLike = fetch,
  signal?: AbortSignal,
): Promise<{ ok: true; name: string | null } | { ok: false; reason: string }> {
  const res = await finnhubGetJson(
    `/search?q=${encodeURIComponent(ticker)}`,
    apiKey,
    fetchImpl,
    signal,
  );
  if (!res.ok) return res;
  const obj = res.data as Record<string, unknown> | null;
  const list = obj && typeof obj === 'object' && Array.isArray(obj.result) ? obj.result : [];
  for (const raw of list) {
    if (typeof raw !== 'object' || raw === null) continue;
    const item = raw as Record<string, unknown>;
    const sym = typeof item.symbol === 'string' ? item.symbol.trim().toUpperCase() : '';
    const disp = typeof item.displaySymbol === 'string' ? item.displaySymbol.trim().toUpperCase() : '';
    if (sym === ticker || disp === ticker) {
      const desc = typeof item.description === 'string' && item.description.trim() ? item.description.trim() : null;
      return { ok: true, name: desc };
    }
  }
  return { ok: true, name: null };
}

/**
 * Fetches same-industry peers from Finnhub /stock/peers (R60, D14).
 */
export async function fetchStockPeers(
  ticker: string,
  apiKey: string,
  fetchImpl: FetchLike = fetch,
  signal?: AbortSignal,
): Promise<{ ok: true; peers: string[] } | { ok: false; reason: string }> {
  const res = await finnhubGetJson(
    `/stock/peers?symbol=${encodeURIComponent(ticker)}`,
    apiKey,
    fetchImpl,
    signal,
  );
  if (!res.ok) return res;
  if (!Array.isArray(res.data)) return { ok: true, peers: [] };
  const peers: string[] = [];
  const seen = new Set<string>([ticker]);
  for (const raw of res.data) {
    if (typeof raw !== 'string') continue;
    const t = raw.trim().toUpperCase();
    if (!t || seen.has(t) || !/^[A-Z0-9.-]{1,10}$/.test(t)) continue;
    seen.add(t);
    peers.push(t);
  }
  return { ok: true, peers };
}

/**
 * Fetches monthly analyst recommendation counts from Finnhub /stock/recommendation (R72, D17).
 * Ignores months with zero total ratings and keeps the latest 4 months.
 */
export async function fetchAnalystRecommendations(
  ticker: string,
  apiKey: string,
  fetchImpl: FetchLike = fetch,
  signal?: AbortSignal,
): Promise<{ ok: true; recommendations: AnalystRatingMonth[] } | { ok: false; reason: string }> {
  const res = await finnhubGetJson(
    `/stock/recommendation?symbol=${encodeURIComponent(ticker)}`,
    apiKey,
    fetchImpl,
    signal,
  );
  if (!res.ok) return res;
  if (!Array.isArray(res.data)) return { ok: true, recommendations: [] };

  const months: AnalystRatingMonth[] = [];
  for (const raw of res.data) {
    if (typeof raw !== 'object' || raw === null) continue;
    const o = raw as Record<string, unknown>;
    if (typeof o.period !== 'string' || !parseIsoDate(o.period)) continue;
    const toInt = (v: unknown) =>
      typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.trunc(v) : 0;
    const strongBuy = toInt(o.strongBuy);
    const buy = toInt(o.buy);
    const hold = toInt(o.hold);
    const sell = toInt(o.sell);
    const strongSell = toInt(o.strongSell);
    if (strongBuy + buy + hold + sell + strongSell === 0) continue; // D17: ignore zero-rating months
    months.push({ period: o.period, strongBuy, buy, hold, sell, strongSell });
  }
  months.sort((a, b) => b.period.localeCompare(a.period));
  return { ok: true, recommendations: months.slice(0, 4) };
}

/**
 * Fetches recent quarterly EPS actual vs estimate from Finnhub /stock/earnings (R72, D17).
 * Ignores quarters without both actual and estimate.
 */
export async function fetchAnalystEarnings(
  ticker: string,
  apiKey: string,
  fetchImpl: FetchLike = fetch,
  signal?: AbortSignal,
): Promise<{ ok: true; earnings: EpsQuarter[] } | { ok: false; reason: string }> {
  const res = await finnhubGetJson(
    `/stock/earnings?symbol=${encodeURIComponent(ticker)}`,
    apiKey,
    fetchImpl,
    signal,
  );
  if (!res.ok) return res;
  if (!Array.isArray(res.data)) return { ok: true, earnings: [] };

  const quarters: EpsQuarter[] = [];
  for (const raw of res.data) {
    if (typeof raw !== 'object' || raw === null) continue;
    const o = raw as Record<string, unknown>;
    if (typeof o.period !== 'string' || !parseIsoDate(o.period)) continue;
    if (o.actual === null || o.actual === undefined || o.estimate === null || o.estimate === undefined) {
      continue;
    }
    const act = Decimal.tryParse(o.actual as string | number);
    const est = Decimal.tryParse(o.estimate as string | number);
    if (!act || !est) continue;
    const quarter =
      typeof o.quarter === 'number' && o.quarter >= 1 && o.quarter <= 4
        ? Math.trunc(o.quarter)
        : Math.floor((Number(o.period.slice(5, 7)) - 1) / 3) + 1;
    const year =
      typeof o.year === 'number' && o.year >= 1900
        ? Math.trunc(o.year)
        : Number(o.period.slice(0, 4));
    quarters.push({
      period: o.period,
      quarter,
      year,
      actual: act.toString(),
      estimate: est.toString(),
    });
  }
  quarters.sort((a, b) => b.period.localeCompare(a.period));
  return { ok: true, earnings: quarters };
}

// --- FOMC Calendar Parsing (R59, D13, E19) ---

const MONTH_MAP: Record<string, number> = {
  jan: 1,
  january: 1,
  feb: 2,
  february: 2,
  mar: 3,
  march: 3,
  apr: 4,
  april: 4,
  may: 5,
  jun: 6,
  june: 6,
  jul: 7,
  july: 7,
  aug: 8,
  august: 8,
  sep: 9,
  sept: 9,
  september: 9,
  oct: 10,
  october: 10,
  nov: 11,
  november: 11,
  dec: 12,
  december: 12,
};

const MONTH_NAME_RE =
  '(?:January|February|March|April|May|June|July|August|September|October|November|December|Jan|Feb|Mar|Apr|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec)';

/**
 * Parses the Federal Reserve's FOMC calendars HTML page into decision dates (D13, E19).
 * Handles "<year> FOMC Meetings" sections, cross-month ranges ("Apr/May 30-1"),
 * "*" for Summary of Economic Projections, and skips notation votes.
 */
export function parseFomcHtml(html: string): FomcMeeting[] {
  const byDate = new Map<string, FomcMeeting>();
  const sectionRe = /(\d{4})\s+FOMC\s+Meetings/gi;
  const sections: Array<{ year: number; start: number; end: number }> = [];

  let match: RegExpExecArray | null;
  while ((match = sectionRe.exec(html)) !== null) {
    const year = Number(match[1]);
    if (sections.length > 0) {
      sections[sections.length - 1]!.end = match.index;
    }
    sections.push({ year, start: match.index + match[0].length, end: html.length });
  }

  for (const sec of sections) {
    const chunk = html.slice(sec.start, sec.end);
    // Prefer splitting by fomc-meeting row if present, otherwise by block-level lines
    const hasMeetingRows = /fomc-meeting/i.test(chunk);
    const blocks = hasMeetingRows
      ? chunk.split(/<div[^>]*class="[^"]*row[^"]*fomc-meeting[^"]*"[^>]*>/i).slice(1)
      : chunk
          .replace(/<script[\s\S]*?<\/script>/gi, '')
          .replace(/<style[\s\S]*?<\/style>/gi, '')
          .split(/<\/(?:div|p|li|tr|h[1-6])>|<br\s*\/?>/i);

    const entryRe = new RegExp(
      `\\b(${MONTH_NAME_RE})(?:\\s*/\\s*(${MONTH_NAME_RE}))?\\.?\\s+(\\d{1,2})(?:\\s*[-–—]\\s*(\\d{1,2}))?(\\*)?`,
      'i',
    );

    for (const block of blocks) {
      const text = block
        .replace(/<[^>]+>/g, ' ')
        .replace(/&nbsp;/gi, ' ')
        .replace(/&ndash;|&mdash;/gi, '-')
        .replace(/\s+/g, ' ')
        .trim();
      if (!text) continue;
      if (/notation\s+vote|cancelled|canceled/i.test(text)) continue;

      const m = entryRe.exec(text);
      if (!m) continue;
      const month1 = MONTH_MAP[m[1]!.toLowerCase()];
      const month2 = m[2] ? MONTH_MAP[m[2].toLowerCase()] : undefined;
      if (!month1) continue;

      const day1 = Number(m[3]);
      const day2 = m[4] ? Number(m[4]) : day1;
      const hasProjections = m[5] === '*';

      const decisionMonth = month2 ?? month1;
      const decisionYear = month2 && month2 < month1 ? sec.year + 1 : sec.year;
      const iso = formatIsoDate(decisionYear, decisionMonth, day2);
      if (!parseIsoDate(iso)) continue;

      // Preserve projections flag if duplicate
      const prev = byDate.get(iso);
      byDate.set(iso, {
        date: iso,
        hasProjections: hasProjections || (prev?.hasProjections ?? false),
      });
    }
  }

  return [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date));
}

export async function fetchFomcMeetings(
  fetchImpl: FetchLike = fetch,
  signal?: AbortSignal,
): Promise<{ ok: true; meetings: FomcMeeting[] } | { ok: false; reason: string }> {
  const controller = new AbortController();
  const onOuterAbort = () => controller.abort();
  signal?.addEventListener('abort', onOuterAbort, { once: true });
  const timer = setTimeout(() => controller.abort(), 16_000);

  try {
    const resp = await fetchImpl('/api/fomc', { signal: controller.signal });
    if (!resp.ok) return { ok: false, reason: `HTTP ${resp.status}` };
    const html = await resp.text();
    const meetings = parseFomcHtml(html);
    if (meetings.length === 0) {
      return { ok: false, reason: 'no meetings parsed' };
    }
    return { ok: true, meetings };
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError' && signal?.aborted) {
      throw err;
    }
    return { ok: false, reason: 'network error' };
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onOuterAbort);
  }
}
