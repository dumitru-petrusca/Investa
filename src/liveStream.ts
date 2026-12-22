import { Decimal } from './decimal.js';
import { isInRegularSession, latestSessionDate } from './marketCalendar.js';
import type { Quote } from './types.js';

/**
 * Real-time trade stream from Finnhub's WebSocket API (R82, D18).
 * - URL: wss://ws.finnhub.io?token=<key>; the key is sent only to finnhub.io (R79).
 * - Subscribes with {"type":"subscribe","symbol":T} for up to 50 held tickers.
 * - Trades arrive as {"type":"trade","data":[{"s":T,"p":price,"t":ms,"v":volume}]}; Finnhub
 *   also sends {"type":"ping"} keep-alives and {"type":"error","msg":...}.
 * - Trades are batched: the newest trade per ticker is delivered at most once per flush
 *   interval (1 s), so a burst of ticks causes one re-render.
 * - Dropped connections reconnect with exponential backoff (2 s doubling to 60 s).
 */

export const FINNHUB_WS_URL = 'wss://ws.finnhub.io';
export const MAX_LIVE_SYMBOLS = 50;
export const LIVE_FLUSH_MS = 1_000;
export const RECONNECT_BASE_MS = 2_000;
export const RECONNECT_MAX_MS = 60_000;

export interface LiveTrade {
  ticker: string;
  price: string;
  time: number; // epoch ms
}

export type LiveStatus = 'off' | 'connecting' | 'open';

/** Minimal WebSocket surface, so tests can inject a fake. */
export interface SocketLike {
  readonly readyState: number;
  send(data: string): void;
  close(): void;
  onopen: ((ev: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onclose: ((ev: unknown) => void) | null;
  onerror: ((ev: unknown) => void) | null;
}

export type SocketFactory = (url: string) => SocketLike;

export interface TimerApi {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(id: unknown): void;
}

const SOCKET_OPEN = 1;

export type ParsedLiveMessage =
  | { kind: 'trades'; trades: LiveTrade[] }
  | { kind: 'ping' }
  | { kind: 'error'; message: string }
  | { kind: 'ignored' };

/** Parses one Finnhub WebSocket message; invalid trades (non-positive price, bad time) are dropped. */
export function parseLiveMessage(raw: unknown): ParsedLiveMessage {
  if (typeof raw !== 'string') return { kind: 'ignored' };
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return { kind: 'ignored' };
  }
  if (typeof data !== 'object' || data === null || Array.isArray(data)) return { kind: 'ignored' };
  const obj = data as Record<string, unknown>;
  if (obj.type === 'ping') return { kind: 'ping' };
  if (obj.type === 'error') {
    return { kind: 'error', message: typeof obj.msg === 'string' ? obj.msg : 'stream error' };
  }
  if (obj.type !== 'trade' || !Array.isArray(obj.data)) return { kind: 'ignored' };

  const trades: LiveTrade[] = [];
  for (const item of obj.data) {
    if (typeof item !== 'object' || item === null) continue;
    const t = item as Record<string, unknown>;
    if (typeof t.s !== 'string' || t.s === '') continue;
    const price =
      typeof t.p === 'number' || typeof t.p === 'string' ? Decimal.tryParse(t.p) : null;
    if (!price || !price.isPositive()) continue;
    if (typeof t.t !== 'number' || !Number.isFinite(t.t) || t.t <= 0) continue;
    trades.push({ ticker: t.s.toUpperCase(), price: price.toString(), time: t.t });
  }
  return { kind: 'trades', trades };
}

/**
 * Applies a live trade to a ticker's quote (R82): the price and asOf move forward; prevClose
 * is kept (it comes from the 60-second quote refresh, D1). A trade older than the quote is
 * ignored. A ticker without a quote gets one with no prevClose (its Day shows "—", R11).
 */
export function applyTradeToQuote(existing: Quote | undefined, trade: LiveTrade): Quote | null {
  // R82, D2: only regular-session trades (plus the closing print) move the price; pre-market and
  // after-hours trades are ignored, like the day's official change
  if (!isInRegularSession(trade.time)) return null;
  if (existing && trade.time < existing.asOf) return null;
  if (existing && existing.price === trade.price && existing.asOf === trade.time) return null;
  return {
    ticker: trade.ticker,
    price: trade.price,
    prevClose: existing?.prevClose ?? null,
    asOf: trade.time,
  };
}

/**
 * True when a trade at `tradeTime` starts a later grid slot than the quote at `quoteAsOf`, i.e.
 * the quote's price was the last one of its slot (R82, D10: recorded as that slot's 1D point).
 */
export function startsNewSlot(quoteAsOf: number, tradeTime: number, gridMs: number): boolean {
  return Math.ceil(tradeTime / gridMs) > Math.ceil(quoteAsOf / gridMs);
}

/**
 * Merges a polled quote with the current one (R82): if the current quote is newer (set by a
 * live trade), its price and asOf are kept and only prevClose is taken from the poll.
 */
export function mergePolledQuote(existing: Quote | undefined, polled: Quote): Quote {
  if (!existing) return polled;
  const existingRegular = isInRegularSession(existing.asOf);
  const polledRegular = isInRegularSession(polled.asOf);
  if (existingRegular !== polledRegular) {
    // R82: a regular-session price wins over a pre-market/after-hours one of the same session;
    // an extended-hours poll is used only when we have nothing from its session yet
    const existingSession = latestSessionDate(existing.asOf);
    const polledSession = latestSessionDate(polled.asOf);
    if (polledRegular) return polledSession >= existingSession ? polled : existing;
    return existingSession >= polledSession ? existing : polled;
  }
  if (existing.asOf > polled.asOf) {
    return { ...existing, prevClose: polled.prevClose ?? existing.prevClose };
  }
  return polled;
}

export interface LivePriceStreamOptions {
  socketFactory: SocketFactory;
  onTrades: (trades: LiveTrade[]) => void;
  onStatus: (status: LiveStatus) => void;
  timers?: TimerApi;
  flushMs?: number;
}

export class LivePriceStream {
  private readonly socketFactory: SocketFactory;
  private readonly onTrades: (trades: LiveTrade[]) => void;
  private readonly onStatus: (status: LiveStatus) => void;
  private readonly timers: TimerApi;
  private readonly flushMs: number;

  private socket: SocketLike | null = null;
  private apiKey = '';
  private subscribed = new Set<string>();
  private wanted: string[] = [];
  private pending = new Map<string, LiveTrade>();
  private flushTimer: unknown = null;
  private reconnectTimer: unknown = null;
  private reconnectDelay = RECONNECT_BASE_MS;
  private running = false;
  private status: LiveStatus = 'off';

  constructor(options: LivePriceStreamOptions) {
    this.socketFactory = options.socketFactory;
    this.onTrades = options.onTrades;
    this.onStatus = options.onStatus;
    this.timers = options.timers ?? {
      setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
      clearTimeout: (id) => globalThis.clearTimeout(id as ReturnType<typeof setTimeout>),
    };
    this.flushMs = options.flushMs ?? LIVE_FLUSH_MS;
  }

  get currentStatus(): LiveStatus {
    return this.status;
  }

  get key(): string {
    return this.apiKey;
  }

  /** Starts (or restarts with a new key) and subscribes to `tickers` (first 50). */
  start(apiKey: string, tickers: readonly string[]): void {
    if (this.running && apiKey === this.apiKey) {
      this.setTickers(tickers);
      return;
    }
    this.stop();
    this.running = true;
    this.apiKey = apiKey;
    this.wanted = normalizeTickers(tickers);
    this.connect();
  }

  /** Updates subscriptions to match `tickers` without reconnecting. */
  setTickers(tickers: readonly string[]): void {
    this.wanted = normalizeTickers(tickers);
    this.syncSubscriptions();
  }

  stop(): void {
    this.running = false;
    if (this.reconnectTimer !== null) {
      this.timers.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.flushTimer !== null) {
      this.timers.clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    this.pending.clear();
    const s = this.socket;
    this.socket = null;
    this.subscribed.clear();
    if (s) {
      s.onopen = null;
      s.onmessage = null;
      s.onclose = null;
      s.onerror = null;
      try {
        s.close();
      } catch {
        // ignore
      }
    }
    this.setStatus('off');
  }

  private connect(): void {
    if (!this.running) return;
    this.setStatus('connecting');
    let socket: SocketLike;
    try {
      socket = this.socketFactory(`${FINNHUB_WS_URL}?token=${encodeURIComponent(this.apiKey)}`);
    } catch {
      this.scheduleReconnect();
      return;
    }
    this.socket = socket;
    this.subscribed.clear();

    socket.onopen = () => {
      if (this.socket !== socket) return;
      this.reconnectDelay = RECONNECT_BASE_MS;
      this.setStatus('open');
      this.syncSubscriptions();
    };
    socket.onmessage = (ev) => {
      if (this.socket !== socket) return;
      const msg = parseLiveMessage(ev.data);
      if (msg.kind !== 'trades') return;
      for (const t of msg.trades) {
        if (!this.subscribed.has(t.ticker)) continue;
        const prev = this.pending.get(t.ticker);
        if (!prev || t.time >= prev.time) this.pending.set(t.ticker, t);
      }
      this.scheduleFlush();
    };
    socket.onclose = () => {
      if (this.socket !== socket) return;
      this.socket = null;
      this.subscribed.clear();
      this.scheduleReconnect();
    };
    socket.onerror = () => {
      // onclose follows and handles reconnecting
    };
  }

  private scheduleReconnect(): void {
    if (!this.running) return;
    this.setStatus('connecting');
    const delay = this.reconnectDelay;
    this.reconnectDelay = Math.min(this.reconnectDelay * 2, RECONNECT_MAX_MS);
    this.reconnectTimer = this.timers.setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delay);
  }

  private syncSubscriptions(): void {
    const s = this.socket;
    if (!s || s.readyState !== SOCKET_OPEN) return;
    const want = new Set(this.wanted);
    for (const t of [...this.subscribed]) {
      if (!want.has(t)) {
        s.send(JSON.stringify({ type: 'unsubscribe', symbol: t }));
        this.subscribed.delete(t);
        this.pending.delete(t);
      }
    }
    for (const t of this.wanted) {
      if (!this.subscribed.has(t)) {
        s.send(JSON.stringify({ type: 'subscribe', symbol: t }));
        this.subscribed.add(t);
      }
    }
  }

  private scheduleFlush(): void {
    if (this.flushTimer !== null || this.pending.size === 0) return;
    this.flushTimer = this.timers.setTimeout(() => {
      this.flushTimer = null;
      const batch = [...this.pending.values()];
      this.pending.clear();
      if (batch.length > 0) this.onTrades(batch);
    }, this.flushMs);
  }

  private setStatus(status: LiveStatus): void {
    if (this.status === status) return;
    this.status = status;
    this.onStatus(status);
  }
}

function normalizeTickers(tickers: readonly string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const t of tickers) {
    const u = t.toUpperCase();
    if (seen.has(u)) continue;
    seen.add(u);
    out.push(u);
    if (out.length >= MAX_LIVE_SYMBOLS) break;
  }
  return out;
}
