import { Decimal } from './decimal.js';
import {
  MAX_INSTRUCTIONS,
  MAX_REMINDERS,
  validateCostBasis,
  validateInstruction,
  validatePeerList,
  validateQuantity,
  validateReminderFields,
  validateSaleFields,
  validateTicker,
} from './logic.js';
import { parseIsoDate, toNewYorkDateString } from './marketCalendar.js';
import {
  DEFAULT_GEMINI_MODEL,
  type AnalystData,
  type AnalystRatingMonth,
  type EarningsEvent,
  type EarningsHour,
  type EpsQuarter,
  type EventsCache,
  type FomcMeeting,
  type Holding,
  type Lot,
  type NewsDigest,
  type NewsItem,
  type PeerMeta,
  type PersistedState,
  type Quote,
  type Reminder,
  type Sale,
  type Settings,
  type TickerEvents,
} from './types.js';

export const STORAGE_KEY = 'portfolioTracker.v1';
export const EVENTS_STORAGE_KEY = 'portfolioTracker.events.v1';

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export function defaultSettings(): Settings {
  return {
    finnhubKey: '',
    twelveDataKey: '',
    alpacaKeyId: '',
    alpacaSecretKey: '',
    geminiKey: '',
    geminiModel: DEFAULT_GEMINI_MODEL,
    notify: false,
  };
}

export function defaultPersistedState(): PersistedState {
  return {
    holdings: [],
    sales: [],
    instructions: [],
    reminders: [],
    quotes: {},
    lastRefresh: null,
    settings: defaultSettings(),
    peerOverrides: {},
  };
}

export function defaultEventsCache(): EventsCache {
  return {
    tickers: {},
    peers: {},
    fomc: {
      meetings: [],
      fetchedAt: null,
      failedAt: null,
    },
    notifications: {
      sent: {},
      plateauActive: {},
      newsNegActive: {},
    },
  };
}

function sanitizeLot(raw: unknown): Lot | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const qtyStr =
    typeof obj.quantity === 'string'
      ? obj.quantity
      : typeof obj.quantity === 'number' && Number.isFinite(obj.quantity)
        ? String(obj.quantity)
        : '';
  const qRes = validateQuantity(qtyStr);
  if (!qRes.ok) return null;

  let costBasis: string | null = null;
  if (obj.costBasis !== null && obj.costBasis !== undefined && obj.costBasis !== '') {
    const cbStr =
      typeof obj.costBasis === 'string'
        ? obj.costBasis
        : typeof obj.costBasis === 'number' && Number.isFinite(obj.costBasis)
          ? String(obj.costBasis)
          : '';
    const cRes = validateCostBasis(cbStr);
    if (!cRes.ok) return null;
    costBasis = cRes.value;
  }

  let buyDate: string | null = null;
  if (obj.buyDate !== null && obj.buyDate !== undefined && obj.buyDate !== '') {
    if (typeof obj.buyDate !== 'string' || !parseIsoDate(obj.buyDate.trim())) {
      return null;
    }
    buyDate = obj.buyDate.trim();
  }

  return {
    quantity: qRes.value,
    costBasis,
    buyDate,
  };
}

function sanitizeHolding(raw: unknown): Holding | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (typeof obj.ticker !== 'string') return null;
  const tRes = validateTicker(obj.ticker);
  if (!tRes.ok) return null;

  // Multi-lot format
  if (Array.isArray(obj.lots)) {
    const lots: Lot[] = [];
    for (const rawLot of obj.lots) {
      const lot = sanitizeLot(rawLot);
      if (lot) lots.push(lot);
    }
    if (lots.length === 0) return null;
    return { ticker: tRes.value, lots };
  }

  // Legacy single-lot holding format (R48)
  const legacyLot = sanitizeLot(obj);
  if (!legacyLot) return null;
  return { ticker: tRes.value, lots: [legacyLot] };
}

function sanitizeSale(raw: unknown, todayNy: string, fallbackId: string): Sale | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const res = validateSaleFields(
    {
      ticker: obj.ticker,
      quantity: obj.quantity,
      costBasis: obj.costBasis,
      buyDate: obj.buyDate,
      sellPrice: obj.sellPrice,
      sellDate: obj.sellDate,
    },
    todayNy,
  );
  if (!res.ok) return null;
  const id = typeof obj.id === 'string' && obj.id.trim() ? obj.id : fallbackId;
  return { id, ...res.value };
}

function sanitizeQuote(raw: unknown, fallbackTicker: string): Quote | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const rawTicker = typeof obj.ticker === 'string' ? obj.ticker : fallbackTicker;
  const tRes = validateTicker(rawTicker);
  if (!tRes.ok) return null;

  const priceDec =
    typeof obj.price === 'string' || typeof obj.price === 'number'
      ? Decimal.tryParse(obj.price)
      : null;
  if (!priceDec || !priceDec.isPositive()) return null;

  let prevClose: string | null = null;
  if (obj.prevClose !== null && obj.prevClose !== undefined) {
    const pcDec =
      typeof obj.prevClose === 'string' || typeof obj.prevClose === 'number'
        ? Decimal.tryParse(obj.prevClose)
        : null;
    if (pcDec && pcDec.isPositive()) {
      prevClose = pcDec.toString();
    }
  }

  const asOf = typeof obj.asOf === 'number' && Number.isFinite(obj.asOf) && obj.asOf > 0 ? obj.asOf : null;
  if (asOf === null) return null;

  return {
    ticker: tRes.value,
    price: priceDec.toString(),
    prevClose,
    asOf,
  };
}

export function parsePersistedState(
  rawJson: string | null,
  todayNy: string = toNewYorkDateString(Date.now()),
): PersistedState {
  if (!rawJson) return defaultPersistedState();
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return defaultPersistedState();
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return defaultPersistedState();
  }
  const obj = parsed as Record<string, unknown>;

  // Holdings (deduplicated by ticker, merging lots if duplicates exist)
  const holdings: Holding[] = [];
  const indexByTicker = new Map<string, number>();
  if (Array.isArray(obj.holdings)) {
    for (const rawH of obj.holdings) {
      const h = sanitizeHolding(rawH);
      if (!h) continue;
      const existing = indexByTicker.get(h.ticker);
      if (existing !== undefined) {
        holdings[existing]!.lots.push(...h.lots);
      } else {
        indexByTicker.set(h.ticker, holdings.length);
        holdings.push(h);
      }
    }
  }

  // Sales (R89): invalid entries are dropped; a missing id gets one
  const sales: Sale[] = [];
  if (Array.isArray(obj.sales)) {
    obj.sales.forEach((rawS, i) => {
      const s = sanitizeSale(rawS, todayNy, `sale-${i + 1}`);
      if (s) sales.push(s);
    });
  }

  // Instructions (R96): invalid or extra entries are dropped
  const instructions: string[] = [];
  if (Array.isArray(obj.instructions)) {
    for (const raw of obj.instructions) {
      const res = validateInstruction(raw);
      if (res.ok && instructions.length < MAX_INSTRUCTIONS) instructions.push(res.value);
    }
  }

  // Reminders (R98): invalid or extra entries are dropped; a missing id gets one
  const reminders: Reminder[] = [];
  if (Array.isArray(obj.reminders)) {
    obj.reminders.forEach((rawR, i) => {
      if (typeof rawR !== 'object' || rawR === null || Array.isArray(rawR)) return;
      const o = rawR as Record<string, unknown>;
      const res = validateReminderFields({ text: o.text, date: o.date, repeat: o.repeat, ticker: o.ticker }, '0000-00-00');
      if (res.ok && reminders.length < MAX_REMINDERS) {
        const id = typeof o.id === 'string' && o.id.trim() ? o.id : `reminder-${i + 1}`;
        reminders.push({ id, ...res.value });
      }
    });
  }

  // Quotes (only keep valid quotes for currently held tickers)
  const quotes: Record<string, Quote> = {};
  if (typeof obj.quotes === 'object' && obj.quotes !== null && !Array.isArray(obj.quotes)) {
    for (const [k, v] of Object.entries(obj.quotes as Record<string, unknown>)) {
      const q = sanitizeQuote(v, k);
      if (q && indexByTicker.has(q.ticker)) {
        quotes[q.ticker] = q;
      }
    }
  }

  const lastRefresh =
    typeof obj.lastRefresh === 'number' && Number.isFinite(obj.lastRefresh) && obj.lastRefresh > 0
      ? obj.lastRefresh
      : null;

  // Settings (accept both nested `settings` and legacy top-level keys)
  const rawSettings =
    typeof obj.settings === 'object' && obj.settings !== null && !Array.isArray(obj.settings)
      ? (obj.settings as Record<string, unknown>)
      : {};
  const str = (a: unknown, b: unknown, fallback = ''): string => {
    if (typeof a === 'string') return a.trim();
    if (typeof b === 'string') return b.trim();
    return fallback;
  };
  const finnhubKey = str(rawSettings.finnhubKey, obj.apiKey ?? obj.finnhubKey);
  const twelveDataKey = str(rawSettings.twelveDataKey, obj.twelveDataKey);
  const geminiKey = str(rawSettings.geminiKey, obj.geminiKey);
  const geminiModel =
    str(rawSettings.geminiModel, obj.geminiModel, DEFAULT_GEMINI_MODEL) || DEFAULT_GEMINI_MODEL;
  const notify =
    typeof rawSettings.notify === 'boolean'
      ? rawSettings.notify
      : typeof obj.notify === 'boolean'
        ? obj.notify
        : false;

  // Peer overrides (only keep valid overrides for currently held tickers)
  const peerOverrides: Record<string, string[]> = {};
  if (
    typeof obj.peerOverrides === 'object' &&
    obj.peerOverrides !== null &&
    !Array.isArray(obj.peerOverrides)
  ) {
    for (const [rawKey, rawVal] of Object.entries(obj.peerOverrides as Record<string, unknown>)) {
      const kRes = validateTicker(rawKey);
      if (!kRes.ok || !indexByTicker.has(kRes.value) || !Array.isArray(rawVal)) continue;
      const strItems = rawVal.filter((x): x is string => typeof x === 'string');
      const listRes = validatePeerList(strItems);
      if (listRes.ok) {
        const filtered = listRes.value.filter((p) => p !== kRes.value);
        if (filtered.length > 0) {
          peerOverrides[kRes.value] = filtered;
        }
      }
    }
  }

  return {
    holdings,
    sales,
    instructions,
    reminders,
    quotes,
    lastRefresh,
    settings: {
      finnhubKey,
      twelveDataKey,
      alpacaKeyId: str(rawSettings.alpacaKeyId, ''),
      alpacaSecretKey: str(rawSettings.alpacaSecretKey, ''),
      geminiKey,
      geminiModel,
      notify,
    },
    peerOverrides,
  };
}

export function loadPersistedState(storage: StorageLike = localStorage): PersistedState {
  try {
    return parsePersistedState(storage.getItem(STORAGE_KEY));
  } catch {
    return defaultPersistedState();
  }
}

export function savePersistedState(
  state: PersistedState,
  storage: StorageLike = localStorage,
): boolean {
  try {
    const payload = {
      holdings: state.holdings,
      sales: state.sales,
      instructions: state.instructions,
      reminders: state.reminders,
      quotes: state.quotes,
      lastRefresh: state.lastRefresh,
      settings: state.settings,
      peerOverrides: state.peerOverrides,
    };
    storage.setItem(STORAGE_KEY, JSON.stringify(payload));
    return true;
  } catch {
    return false;
  }
}

// --- Events Cache Persistence (D12, R76) ---

function isNum(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v);
}

function sanitizeEarningsList(raw: unknown): EarningsEvent[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: EarningsEvent[] = [];
  for (const item of raw) {
    if (typeof item !== 'object' || item === null) continue;
    const o = item as Record<string, unknown>;
    if (typeof o.date !== 'string' || !parseIsoDate(o.date)) continue;
    const hour: EarningsHour =
      o.hour === 'bmo' || o.hour === 'amc' || o.hour === 'dmh' ? o.hour : '';
    out.push({ date: o.date, hour });
  }
  return out;
}

function sanitizeNewsList(raw: unknown): NewsItem[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: NewsItem[] = [];
  for (const item of raw) {
    if (typeof item !== 'object' || item === null) continue;
    const o = item as Record<string, unknown>;
    if (typeof o.headline !== 'string' || !isNum(o.datetime)) continue;
    out.push({
      headline: o.headline,
      source: typeof o.source === 'string' ? o.source : '',
      datetime: o.datetime,
      url: typeof o.url === 'string' ? o.url : '',
      summary: typeof o.summary === 'string' ? o.summary : '',
    });
  }
  return out;
}

function sanitizeNewsDigest(raw: unknown): NewsDigest | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined;
  const o = raw as Record<string, unknown>;
  if (typeof o.headlinesHash !== 'string' || typeof o.summary !== 'string' || !isNum(o.fetchedAt)) {
    return undefined;
  }
  if (
    o.sentiment !== 'Positive' &&
    o.sentiment !== 'Neutral' &&
    o.sentiment !== 'Negative' &&
    o.sentiment !== 'Mixed'
  ) {
    return undefined;
  }
  if (!Array.isArray(o.items)) return undefined;
  const items: NewsDigest['items'] = [];
  for (const it of o.items) {
    if (typeof it !== 'object' || it === null) continue;
    const io = it as Record<string, unknown>;
    if (!isNum(io.index) || typeof io.relevant !== 'boolean') continue;
    if (io.sentiment !== 'Positive' && io.sentiment !== 'Neutral' && io.sentiment !== 'Negative') {
      continue;
    }
    items.push({ index: io.index, sentiment: io.sentiment, relevant: io.relevant });
  }
  return {
    headlinesHash: o.headlinesHash,
    sentiment: o.sentiment,
    summary: o.summary,
    items,
    fetchedAt: o.fetchedAt,
  };
}

function sanitizeAnalysts(raw: unknown): AnalystData | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined;
  const o = raw as Record<string, unknown>;
  if (!isNum(o.fetchedAt)) return undefined;
  const recommendations: AnalystRatingMonth[] = [];
  if (Array.isArray(o.recommendations)) {
    for (const r of o.recommendations) {
      if (typeof r !== 'object' || r === null) continue;
      const ro = r as Record<string, unknown>;
      if (
        typeof ro.period === 'string' &&
        isNum(ro.strongBuy) &&
        isNum(ro.buy) &&
        isNum(ro.hold) &&
        isNum(ro.sell) &&
        isNum(ro.strongSell)
      ) {
        recommendations.push({
          period: ro.period,
          strongBuy: ro.strongBuy,
          buy: ro.buy,
          hold: ro.hold,
          sell: ro.sell,
          strongSell: ro.strongSell,
        });
      }
    }
  }
  const earnings: EpsQuarter[] = [];
  if (Array.isArray(o.earnings)) {
    for (const e of o.earnings) {
      if (typeof e !== 'object' || e === null) continue;
      const eo = e as Record<string, unknown>;
      if (
        typeof eo.period === 'string' &&
        isNum(eo.quarter) &&
        isNum(eo.year) &&
        typeof eo.actual === 'string' &&
        typeof eo.estimate === 'string' &&
        Decimal.tryParse(eo.actual) &&
        Decimal.tryParse(eo.estimate)
      ) {
        earnings.push({
          period: eo.period,
          quarter: eo.quarter,
          year: eo.year,
          actual: eo.actual,
          estimate: eo.estimate,
        });
      }
    }
  }
  return { recommendations, earnings, fetchedAt: o.fetchedAt };
}

export function parseEventsCache(rawJson: string | null): EventsCache {
  if (!rawJson) return defaultEventsCache();
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return defaultEventsCache();
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return defaultEventsCache();
  }
  const obj = parsed as Record<string, unknown>;
  const out = defaultEventsCache();

  if (typeof obj.tickers === 'object' && obj.tickers !== null && !Array.isArray(obj.tickers)) {
    for (const [ticker, val] of Object.entries(obj.tickers as Record<string, unknown>)) {
      if (typeof val !== 'object' || val === null || Array.isArray(val)) continue;
      const v = val as Record<string, unknown>;
      const entry: TickerEvents = {};
      if (typeof v.name === 'string' || v.name === null) entry.name = v.name;
      if (typeof v.isEtf === 'boolean') entry.isEtf = v.isEtf;
      if (isNum(v.profileFetchedAt)) entry.profileFetchedAt = v.profileFetchedAt;
      if (isNum(v.profileFailedAt)) entry.profileFailedAt = v.profileFailedAt;
      const earnings = sanitizeEarningsList(v.earnings);
      if (earnings) entry.earnings = earnings;
      if (isNum(v.earningsFetchedAt)) entry.earningsFetchedAt = v.earningsFetchedAt;
      if (isNum(v.earningsFailedAt)) entry.earningsFailedAt = v.earningsFailedAt;
      const news = sanitizeNewsList(v.news);
      if (news) entry.news = news;
      if (isNum(v.newsFetchedAt)) entry.newsFetchedAt = v.newsFetchedAt;
      if (isNum(v.newsFailedAt)) entry.newsFailedAt = v.newsFailedAt;
      const digest = sanitizeNewsDigest(v.newsDigest);
      if (digest) entry.newsDigest = digest;
      if (isNum(v.newsDigestFailedAt)) entry.newsDigestFailedAt = v.newsDigestFailedAt;
      if (Array.isArray(v.autoPeers)) {
        entry.autoPeers = v.autoPeers.filter((p): p is string => typeof p === 'string');
      }
      if (isNum(v.peersFetchedAt)) entry.peersFetchedAt = v.peersFetchedAt;
      if (isNum(v.peersFailedAt)) entry.peersFailedAt = v.peersFailedAt;
      const analysts = sanitizeAnalysts(v.analysts);
      if (analysts) entry.analysts = analysts;
      if (isNum(v.analystsFailedAt)) entry.analystsFailedAt = v.analystsFailedAt;
      out.tickers[ticker] = entry;
    }
  }

  if (typeof obj.peers === 'object' && obj.peers !== null && !Array.isArray(obj.peers)) {
    for (const [peer, val] of Object.entries(obj.peers as Record<string, unknown>)) {
      if (typeof val !== 'object' || val === null || Array.isArray(val)) continue;
      const v = val as Record<string, unknown>;
      const entry: PeerMeta = {};
      if (typeof v.name === 'string' || v.name === null) entry.name = v.name;
      if (isNum(v.nameFetchedAt)) entry.nameFetchedAt = v.nameFetchedAt;
      if (isNum(v.nameFailedAt)) entry.nameFailedAt = v.nameFailedAt;
      const earnings = sanitizeEarningsList(v.earnings);
      if (earnings) entry.earnings = earnings;
      if (isNum(v.earningsFetchedAt)) entry.earningsFetchedAt = v.earningsFetchedAt;
      if (isNum(v.earningsFailedAt)) entry.earningsFailedAt = v.earningsFailedAt;
      out.peers[peer] = entry;
    }
  }

  if (typeof obj.fomc === 'object' && obj.fomc !== null && !Array.isArray(obj.fomc)) {
    const f = obj.fomc as Record<string, unknown>;
    const meetings: FomcMeeting[] = [];
    if (Array.isArray(f.meetings)) {
      for (const m of f.meetings) {
        if (typeof m !== 'object' || m === null) continue;
        const mo = m as Record<string, unknown>;
        if (typeof mo.date === 'string' && parseIsoDate(mo.date) && typeof mo.hasProjections === 'boolean') {
          meetings.push({ date: mo.date, hasProjections: mo.hasProjections });
        }
      }
    }
    out.fomc = {
      meetings,
      fetchedAt: isNum(f.fetchedAt) ? f.fetchedAt : null,
      failedAt: isNum(f.failedAt) ? f.failedAt : null,
    };
  }

  if (
    typeof obj.notifications === 'object' &&
    obj.notifications !== null &&
    !Array.isArray(obj.notifications)
  ) {
    const n = obj.notifications as Record<string, unknown>;
    if (typeof n.sent === 'object' && n.sent !== null && !Array.isArray(n.sent)) {
      for (const [k, v] of Object.entries(n.sent as Record<string, unknown>)) {
        if (isNum(v)) out.notifications.sent[k] = v;
      }
    }
    if (
      typeof n.plateauActive === 'object' &&
      n.plateauActive !== null &&
      !Array.isArray(n.plateauActive)
    ) {
      for (const [k, v] of Object.entries(n.plateauActive as Record<string, unknown>)) {
        if (typeof v === 'boolean') out.notifications.plateauActive[k] = v;
      }
    }
    if (
      typeof n.newsNegActive === 'object' &&
      n.newsNegActive !== null &&
      !Array.isArray(n.newsNegActive)
    ) {
      for (const [k, v] of Object.entries(n.newsNegActive as Record<string, unknown>)) {
        if (typeof v === 'boolean') out.notifications.newsNegActive[k] = v;
      }
    }
  }

  return out;
}

export function loadEventsCache(storage: StorageLike = localStorage): EventsCache {
  try {
    return parseEventsCache(storage.getItem(EVENTS_STORAGE_KEY));
  } catch {
    return defaultEventsCache();
  }
}

export function saveEventsCache(
  cache: EventsCache,
  storage: StorageLike = localStorage,
): boolean {
  try {
    storage.setItem(EVENTS_STORAGE_KEY, JSON.stringify(cache));
    return true;
  } catch {
    return false;
  }
}
