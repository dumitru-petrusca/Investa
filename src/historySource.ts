import { Decimal } from './decimal.js';
import type { HistoryStore } from './historyStore.js';
import { seriesKey } from './historyStore.js';
import {
  getSessionHours,
  isAfterSessionClose,
  isInRegularSession,
  isMarketOpen,
  latestSessionDate,
  nyDateTimeToUtcMs,
  parseIsoDate,
  previousCompletedSessionDate,
  toNewYorkDateString,
} from './marketCalendar.js';
import type { FetchLike } from './priceSource.js';
import type { CachedSeries, HistoryBucket, HistoryPoint, Horizon, Quote } from './types.js';

const TWELVE_DATA_URL = 'https://api.twelvedata.com/time_series';
const REQUEST_TIMEOUT_MS = 15_000;
const RATE_LIMIT_MAX = 8;
const RATE_LIMIT_WINDOW_MS = 61_000; // slightly over 60s to respect 8/min safely
const TEN_MIN_MS = 10 * 60 * 1000;

export const ALL_BUCKETS: readonly HistoryBucket[] = ['1D', '5D', '1Y', '5Y', 'MAX'];

export function horizonToBucket(horizon: Horizon): HistoryBucket {
  switch (horizon) {
    case '1D':
      return '1D';
    case '5D':
      return '5D';
    case '1M':
    case '2M':
    case '3M':
    case '4M':
    case '5M':
    case '6M':
    case 'YTD':
    case '1Y':
      return '1Y';
    case '2Y':
    case '3Y':
    case '4Y':
    case '5Y':
      return '5Y';
    case 'MAX':
      return 'MAX';
  }
}

interface BucketConfig {
  interval: string;
  fullOutputSize: number;
  incrementalOutputSize: number;
  intraday: boolean;
  /** Bar length in minutes for intraday buckets (D9). */
  barMinutes?: number;
}

/** Current intraday cache format (D9); see CachedSeries.intradayFormat. */
export const INTRADAY_FORMAT = 2;

const BUCKET_CONFIG: Record<HistoryBucket, BucketConfig> = {
  '1D': { interval: '5min', fullOutputSize: 120, incrementalOutputSize: 120, intraday: true, barMinutes: 5 },
  '5D': { interval: '30min', fullOutputSize: 90, incrementalOutputSize: 40, intraday: true, barMinutes: 30 },
  '1Y': { interval: '1day', fullOutputSize: 270, incrementalOutputSize: 60, intraday: false },
  '5Y': { interval: '1week', fullOutputSize: 270, incrementalOutputSize: 30, intraday: false },
  MAX: { interval: '1month', fullOutputSize: 5000, incrementalOutputSize: 24, intraday: false },
};

/**
 * Sliding-window client-side rate limiter (D9: 8 requests/minute).
 */
export class RateLimiter {
  private timestamps: number[] = [];
  private chain: Promise<void> = Promise.resolve();
  private readonly maxPerWindow: number;
  private readonly windowMs: number;
  private readonly nowFn: () => number;
  private readonly sleepFn: (ms: number, signal?: AbortSignal) => Promise<void>;

  constructor(
    maxPerWindow = RATE_LIMIT_MAX,
    windowMs = RATE_LIMIT_WINDOW_MS,
    nowFn: () => number = Date.now,
    sleepFn?: (ms: number, signal?: AbortSignal) => Promise<void>,
  ) {
    this.maxPerWindow = maxPerWindow;
    this.windowMs = windowMs;
    this.nowFn = nowFn;
    this.sleepFn =
      sleepFn ??
      ((ms, signal) =>
        new Promise((resolve, reject) => {
          if (signal?.aborted) {
            reject(new DOMException('Aborted', 'AbortError'));
            return;
          }
          const id = setTimeout(() => {
            signal?.removeEventListener('abort', onAbort);
            resolve();
          }, ms);
          const onAbort = () => {
            clearTimeout(id);
            reject(new DOMException('Aborted', 'AbortError'));
          };
          signal?.addEventListener('abort', onAbort, { once: true });
        }));
  }

  async schedule<T>(fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    let release!: () => void;
    const prev = this.chain;
    this.chain = new Promise<void>((r) => {
      release = r;
    });

    await prev;
    try {
      while (true) {
        if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
        const now = this.nowFn();
        this.timestamps = this.timestamps.filter((t) => now - t < this.windowMs);
        if (this.timestamps.length < this.maxPerWindow) {
          this.timestamps.push(now);
          break;
        }
        const oldest = this.timestamps[0]!;
        const waitMs = Math.max(50, this.windowMs - (now - oldest));
        await this.sleepFn(waitMs, signal);
      }
    } finally {
      release();
    }

    return fn();
  }
}

/**
 * Parses a Twelve Data datetime string in America/New_York time ("YYYY-MM-DD" or "YYYY-MM-DD HH:MM:SS").
 */
export function parseTwelveDataDatetime(raw: string): { time: number; nyDate: string } | null {
  const s = raw.trim();
  const dateOnly = /^(\d{4}-\d{2}-\d{2})$/.exec(s);
  if (dateOnly) {
    const nyDate = dateOnly[1]!;
    if (!parseIsoDate(nyDate)) return null;
    const hours = getSessionHours(nyDate);
    const closeHour = hours ? Math.floor(hours.closeMinute / 60) : 16;
    return { time: nyDateTimeToUtcMs(nyDate, closeHour, 0, 0), nyDate };
  }
  const full = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?$/.exec(s);
  if (full) {
    const nyDate = full[1]!;
    if (!parseIsoDate(nyDate)) return null;
    const hh = Number(full[2]);
    const mm = Number(full[3]);
    const ss = full[4] ? Number(full[4]) : 0;
    return { time: nyDateTimeToUtcMs(nyDate, hh, mm, ss), nyDate };
  }
  return null;
}

export type TimeSeriesFetchResult =
  | { status: 'ok'; points: HistoryPoint[] }
  | { status: 'no_history' }
  | { status: 'error'; reason: string };

/**
 * Twelve Data labels intraday bars by their START time, but a bar's close is the price at its
 * END. Points are stamped at the bar's end (capped at the session close) so the line lines up
 * with real time and with live quote points (D9). E.g. the 12:10 5-minute bar -> 12:15.
 */
export function intradayBarEndTime(startTime: number, nyDate: string, barMinutes: number): number {
  const end = startTime + barMinutes * 60_000;
  const hours = getSessionHours(nyDate);
  if (!hours) return end;
  const close = nyDateTimeToUtcMs(nyDate, Math.floor(hours.closeMinute / 60), hours.closeMinute % 60);
  return Math.min(end, close);
}

/** True if `time` is the regular-session open (09:30 ET) of `nyDate`. */
function isSessionOpenTime(time: number, nyDate: string): boolean {
  const hours = getSessionHours(nyDate);
  if (!hours) return false;
  return time === nyDateTimeToUtcMs(nyDate, Math.floor(hours.openMinute / 60), hours.openMinute % 60);
}

/**
 * A bar still in progress when it was fetched ends in the future; it is stamped at the fetch
 * time instead (its close is the price at that moment), so no point lies ahead of now (D9).
 */
export function capPointsAt(points: readonly HistoryPoint[], fetchedAt: number): HistoryPoint[] {
  return points.map((p) => (p.time > fetchedAt ? { ...p, time: fetchedAt } : p));
}

/**
 * Calls Twelve Data GET /time_series (D9).
 */
export async function fetchTimeSeries(
  ticker: string,
  bucket: HistoryBucket,
  apiKey: string,
  options: {
    startDate?: string;
    outputSize?: number;
    fetchImpl?: FetchLike;
    signal?: AbortSignal;
  } = {},
): Promise<TimeSeriesFetchResult> {
  if (!apiKey) {
    return { status: 'error', reason: 'missing API key' };
  }

  const cfg = BUCKET_CONFIG[bucket];
  const params = new URLSearchParams({
    symbol: ticker,
    interval: cfg.interval,
    outputsize: String(options.outputSize ?? (options.startDate ? cfg.incrementalOutputSize : cfg.fullOutputSize)),
    timezone: 'America/New_York',
    order: 'ASC',
    apikey: apiKey,
  });
  if (options.startDate) {
    params.set('start_date', options.startDate);
  }

  const url = `${TWELVE_DATA_URL}?${params.toString()}`;
  const controller = new AbortController();
  const onOuterAbort = () => controller.abort();
  options.signal?.addEventListener('abort', onOuterAbort, { once: true });
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

  try {
    const resp = await (options.fetchImpl ?? fetch)(url, { signal: controller.signal });
    if (!resp.ok) {
      if (resp.status === 401 || resp.status === 403) {
        return { status: 'error', reason: 'API key rejected' };
      }
      if (resp.status === 429) {
        return { status: 'error', reason: 'rate limited' };
      }
      if (resp.status === 400 || resp.status === 404) {
        return { status: 'no_history' };
      }
      return { status: 'error', reason: `HTTP ${resp.status}` };
    }

    let data: unknown;
    try {
      data = await resp.json();
    } catch {
      return { status: 'error', reason: 'invalid response' };
    }

    if (typeof data !== 'object' || data === null || Array.isArray(data)) {
      return { status: 'error', reason: 'invalid response' };
    }
    const obj = data as Record<string, unknown>;

    if (obj.status === 'error') {
      const code = typeof obj.code === 'number' ? obj.code : Number(obj.code);
      if (code === 400 || code === 404) {
        return { status: 'no_history' };
      }
      if (code === 401 || code === 403) {
        return { status: 'error', reason: 'API key rejected' };
      }
      if (code === 429) {
        return { status: 'error', reason: 'rate limited' };
      }
      const msg = typeof obj.message === 'string' && obj.message.trim() ? obj.message.trim() : 'provider error';
      return { status: 'error', reason: msg };
    }

    if (!Array.isArray(obj.values) || obj.values.length === 0) {
      return { status: 'no_history' };
    }

    const points: HistoryPoint[] = [];
    for (const raw of obj.values) {
      if (typeof raw !== 'object' || raw === null) continue;
      const item = raw as Record<string, unknown>;
      if (typeof item.datetime !== 'string') continue;
      const dt = parseTwelveDataDatetime(item.datetime);
      if (!dt) continue;
      const closeDec =
        typeof item.close === 'string' || typeof item.close === 'number'
          ? Decimal.tryParse(item.close)
          : null;
      if (!closeDec || !closeDec.isPositive()) continue;
      if (cfg.barMinutes && isSessionOpenTime(dt.time, dt.nyDate)) {
        // D9: the session's first bar also gives the opening price, charted at 09:30
        const openDec =
          typeof item.open === 'string' || typeof item.open === 'number'
            ? Decimal.tryParse(item.open)
            : null;
        if (openDec && openDec.isPositive()) {
          points.push({ time: dt.time, nyDate: dt.nyDate, close: openDec.toString() });
        }
      }
      points.push({
        time: cfg.barMinutes ? intradayBarEndTime(dt.time, dt.nyDate, cfg.barMinutes) : dt.time,
        nyDate: dt.nyDate,
        close: closeDec.toString(),
      });
    }

    if (points.length === 0) {
      return { status: 'no_history' };
    }

    points.sort((a, b) => a.time - b.time);
    return { status: 'ok', points };
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') {
      if (options.signal?.aborted) throw err;
      return { status: 'error', reason: 'timed out' };
    }
    return { status: 'error', reason: 'network error' };
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener('abort', onOuterAbort);
  }
}

/**
 * Checks whether a cached series is stale and needs an update (R39).
 */
export function evaluateCacheFreshness(
  cached: CachedSeries | null,
  bucket: HistoryBucket,
  now: number,
): 'fresh' | 'discard_and_refetch' | 'background_refetch' | 'incremental' | 'missing' {
  if (!cached) return 'missing';

  // D9: intraday caches saved before bar-end stamping are refetched once
  if ((bucket === '1D' || bucket === '5D') && cached.intradayFormat !== INTRADAY_FORMAT && !cached.noHistory) {
    return 'missing';
  }

  if (bucket === '1D') {
    const latestSess = latestSessionDate(now);
    // Discard and refetch if a new session has opened since cached 1D was saved
    if (!cached.sessionDate || cached.sessionDate < latestSess) {
      return 'discard_and_refetch';
    }
    if (cached.noHistory) {
      return 'background_refetch';
    }
    // R39: a session built only from quotes (e.g. the app opened mid-day and a quote refresh
    // ran before history loaded) starts late; refetch so the line covers the session from the open
    const sessHours = getSessionHours(latestSess);
    const firstPoint = cached.points[0];
    if (sessHours && firstPoint) {
      const openMs = nyDateTimeToUtcMs(
        latestSess,
        Math.floor(sessHours.openMinute / 60),
        sessHours.openMinute % 60,
      );
      if (firstPoint.time - openMs > TEN_MIN_MS && now - openMs > TEN_MIN_MS) {
        return 'background_refetch';
      }
      // A gap of more than 10 minutes between points (e.g. the app was hidden, so no quotes
      // were recorded) is filled from history
      for (let i = 1; i < cached.points.length; i++) {
        if (cached.points[i]!.time - cached.points[i - 1]!.time > TEN_MIN_MS) {
          return 'background_refetch';
        }
      }
    }
    // Saved after session close -> needs no requests until next session opens
    const updatedNyDate = toNewYorkDateString(cached.updatedAt);
    if (updatedNyDate > latestSess || (updatedNyDate === latestSess && isAfterSessionClose(cached.updatedAt))) {
      return 'fresh';
    }
    // Saved during market hours more than 10 minutes ago -> refetch in background
    if (now - cached.updatedAt > TEN_MIN_MS) {
      return 'background_refetch';
    }
    return 'fresh';
  }

  // Non-1D buckets: only completed sessions are cached
  const targetCompleted = previousCompletedSessionDate(now);
  const hours = getSessionHours(targetCompleted);
  const closeHour = hours ? Math.floor(hours.closeMinute / 60) : 16;
  const targetCloseMs = nyDateTimeToUtcMs(targetCompleted, closeHour, 0, 0);

  if (cached.updatedAt >= targetCloseMs) {
    return 'fresh';
  }
  if (cached.noHistory || cached.points.length === 0) {
    return 'missing';
  }
  return 'incremental';
}

/**
 * Checks whether overlapping cached points diverge from fresh points (e.g. after a stock split, R39).
 */
export function hasSplitOrAdjustmentMismatch(
  cachedPoints: readonly HistoryPoint[],
  freshPoints: readonly HistoryPoint[],
): boolean {
  const cachedByTime = new Map<number, Decimal>();
  for (const p of cachedPoints) {
    cachedByTime.set(p.time, Decimal.from(p.close));
  }
  const threshold = Decimal.from('0.001'); // 0.1%
  for (const fp of freshPoints) {
    const oldVal = cachedByTime.get(fp.time);
    if (!oldVal) continue;
    const newVal = Decimal.from(fp.close);
    const diff = newVal.sub(oldVal).abs();
    // diff / oldVal > 0.001  <==>  diff > oldVal * 0.001
    if (diff.cmp(oldVal.mul(threshold)) > 0) {
      return true;
    }
  }
  return false;
}

export function mergePoints(
  existing: readonly HistoryPoint[],
  incoming: readonly HistoryPoint[],
): HistoryPoint[] {
  const byTime = new Map<number, HistoryPoint>();
  for (const p of existing) byTime.set(p.time, p);
  for (const p of incoming) byTime.set(p.time, p);
  return [...byTime.values()].sort((a, b) => a.time - b.time);
}

/**
 * Filters points for storage according to R39:
 * - 1D: only points from the latest trading session present in the series.
 * - Non-1D: only completed sessions (`nyDate <= previousCompletedSessionDate(now)`).
 */
export function filterPointsForBucket(
  points: readonly HistoryPoint[],
  bucket: HistoryBucket,
  now: number,
): { points: HistoryPoint[]; sessionDate?: string } {
  if (points.length === 0) return { points: [] };

  if (bucket === '1D') {
    const newestNyDate = points[points.length - 1]!.nyDate;
    const sessionPoints = points.filter((p) => p.nyDate === newestNyDate);
    return { points: sessionPoints, sessionDate: newestNyDate };
  }

  const completedCutoff = previousCompletedSessionDate(now);
  const completed = points.filter((p) => p.nyDate <= completedCutoff);
  if (bucket === '5D') {
    // Keep at most last 5 distinct trading dates
    const uniqueDates = [...new Set(completed.map((p) => p.nyDate))].sort();
    const keep = new Set(uniqueDates.slice(-5));
    return { points: completed.filter((p) => keep.has(p.nyDate)) };
  }
  return { points: completed };
}

/**
 * Updates a single (ticker, bucket) entry in the HistoryStore with incremental fetching and split detection (R39).
 */
export async function syncBucketForTicker(
  ticker: string,
  bucket: HistoryBucket,
  apiKey: string,
  store: HistoryStore,
  limiter: RateLimiter,
  options: {
    fetchImpl?: FetchLike;
    nowFn?: () => number;
    signal?: AbortSignal;
    force?: boolean;
  } = {},
): Promise<{ status: 'ok' | 'no_history' | 'cached'; series: CachedSeries | null } | { status: 'error'; reason: string }> {
  const nowFn = options.nowFn ?? Date.now;
  const now = nowFn();
  const existing = await store.get(ticker, bucket);
  const freshness = options.force ? 'missing' : evaluateCacheFreshness(existing, bucket, now);

  if (freshness === 'fresh' && existing) {
    return { status: 'cached', series: existing };
  }

  const doFullFetch = async (): Promise<
    { status: 'ok' | 'no_history'; series: CachedSeries } | { status: 'error'; reason: string }
  > => {
    const res = await limiter.schedule(
      () => fetchTimeSeries(ticker, bucket, apiKey, { fetchImpl: options.fetchImpl, signal: options.signal }),
      options.signal,
    );
    const fetchedNow = nowFn();
    if (res.status === 'error') return res;
    if (res.status === 'no_history') {
      const emptySeries: CachedSeries = {
        key: seriesKey(ticker, bucket),
        ticker,
        bucket,
        points: [],
        newestTime: 0,
        updatedAt: fetchedNow,
        sessionDate: bucket === '1D' ? latestSessionDate(fetchedNow) : undefined,
        noHistory: true,
      };
      await store.put(emptySeries);
      return { status: 'no_history', series: emptySeries };
    }

    const filtered = filterPointsForBucket(capPointsAt(res.points, fetchedNow), bucket, fetchedNow);
    let pts = filtered.points;
    // R39: keep quote/stream points newer than the last fetched bar (the live tail of today)
    if (
      bucket === '1D' &&
      existing &&
      existing.sessionDate === filtered.sessionDate &&
      pts.length > 0
    ) {
      const lastFetched = pts[pts.length - 1]!.time;
      pts = [...pts, ...existing.points.filter((p) => p.time > lastFetched)];
    }
    const saved: CachedSeries = {
      key: seriesKey(ticker, bucket),
      ticker,
      bucket,
      points: pts,
      newestTime: pts.length > 0 ? pts[pts.length - 1]!.time : 0,
      updatedAt: fetchedNow,
      sessionDate: filtered.sessionDate,
      noHistory: pts.length === 0,
      intradayFormat: bucket === '1D' || bucket === '5D' ? INTRADAY_FORMAT : undefined,
    };
    await store.put(saved);
    return { status: pts.length > 0 ? 'ok' : 'no_history', series: saved };
  };

  if (freshness === 'incremental' && existing && existing.points.length > 0) {
    // Compare last few cached points with fresh data (R39)
    const overlapIdx = Math.max(0, existing.points.length - 4);
    const anchorDate = existing.points[overlapIdx]!.nyDate;
    const res = await limiter.schedule(
      () =>
        fetchTimeSeries(ticker, bucket, apiKey, {
          startDate: anchorDate,
          fetchImpl: options.fetchImpl,
          signal: options.signal,
        }),
      options.signal,
    );
    const fetchedNow = nowFn();
    if (res.status === 'error') return res;
    if (res.status === 'no_history') {
      // No newer points; mark updatedAt so we don't re-poll today
      const untouched: CachedSeries = { ...existing, updatedAt: fetchedNow };
      await store.put(untouched);
      return { status: 'ok', series: untouched };
    }

    const filteredFresh = filterPointsForBucket(capPointsAt(res.points, fetchedNow), bucket, fetchedNow).points;
    if (hasSplitOrAdjustmentMismatch(existing.points, filteredFresh)) {
      // Split or retroactive adjustment detected -> refetch in full (R39)
      return doFullFetch();
    }

    const merged = filterPointsForBucket(mergePoints(existing.points, filteredFresh), bucket, fetchedNow).points;
    const updated: CachedSeries = {
      ...existing,
      points: merged,
      newestTime: merged.length > 0 ? merged[merged.length - 1]!.time : existing.newestTime,
      updatedAt: fetchedNow,
      noHistory: merged.length === 0,
    };
    await store.put(updated);
    return { status: updated.points.length > 0 ? 'ok' : 'no_history', series: updated };
  }

  return doFullFetch();
}

/**
 * Extends cached 1D history with a fresh quote on each quote refresh (R39).
 */
export async function extend1DWithQuote(
  quote: Quote,
  store: HistoryStore,
  now: number = Date.now(),
): Promise<CachedSeries | null> {
  const existing = await store.get(quote.ticker, '1D');
  // R82, D10: the 1D chart holds the regular session only (no pre-market/after-hours points)
  if (!isInRegularSession(quote.asOf)) {
    return existing;
  }
  const latestSess = latestSessionDate(now);
  const quoteNyDate = toNewYorkDateString(quote.asOf);

  // Only extend if quote belongs to the latest trading session
  if (quoteNyDate !== latestSess) {
    return existing;
  }

  // If existing 1D is from an older session, discard its points first
  const basePoints =
    existing && existing.sessionDate === latestSess ? existing.points : [];

  const newPoint: HistoryPoint = {
    time: quote.asOf,
    nyDate: quoteNyDate,
    close: quote.price,
  };

  // Only append/update if >= newest cached point (or if basePoints empty while market is open)
  if (basePoints.length === 0 && !isMarketOpen(now)) {
    return existing;
  }

  const merged = mergePoints(basePoints, [newPoint]);
  const updated: CachedSeries = {
    key: seriesKey(quote.ticker, '1D'),
    ticker: quote.ticker,
    bucket: '1D',
    points: merged,
    newestTime: merged[merged.length - 1]!.time,
    updatedAt: now,
    sessionDate: latestSess,
    noHistory: false,
    // Keep the format of fetched bars (an older one still triggers a refetch, D9)
    intradayFormat:
      existing && existing.sessionDate === latestSess ? existing.intradayFormat : INTRADAY_FORMAT,
  };
  await store.put(updated);
  return updated;
}
