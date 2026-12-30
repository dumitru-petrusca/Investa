import type { AlpacaBar, AlpacaTrade } from './alpaca.js';
import { Decimal, Rational } from './decimal.js';
import { latestSessionDate, sessionWindow } from './marketCalendar.js';

export const BAR_MS = 5 * 60_000;
export const WATCHLIST_SIZE = 100;
export const BENCHMARK = 'SPY';
// R105: mirror only frozen research runs. An explicit empty basket is different from no run.
interface ResearchRun { tickers: readonly string[]; replay: boolean; version: number; partialResearch: boolean }
const runs: ReadonlyMap<string, ResearchRun> = new Map([
  ['2026-12-29', {
    tickers: ['FTNT', 'VST', 'AMZN', 'NUE', 'GE', 'GILD', 'CVX', 'V', 'PANW', 'LNG'],
    replay: true, version: 5, partialResearch: true,
  }],
  ['2026-12-30', {
    tickers: ['ASML'],
    replay: true, version: 6, partialResearch: true,
  }],
]);
export function strategyRun(date: string): ResearchRun | undefined { return runs.get(date); }

export const PAIR_TICKERS: readonly string[] = ['COP', 'OXY'];
export const STRATEGY_STOP_BPS = 100;
export const ALL_STOP_BPS = 25;
const stopReturns = {
  strategy: new Rational(-BigInt(STRATEGY_STOP_BPS), 10_000n),
  allStrategy: new Rational(-BigInt(ALL_STOP_BPS), 10_000n),
};
type StopKind = keyof typeof stopReturns;
type StopTimes = Record<StopKind, number | null>;

// Each strategy locks its own first crossing, including earlier dips discovered on backfill.
function observeStops(times: StopTimes, time: number, value: Rational): void {
  for (const kind of ['strategy', 'allStrategy'] as const) {
    const prior = times[kind];
    if ((prior === null || time < prior) && value.cmp(stopReturns[kind]) <= 0) times[kind] = time;
  }
}

export interface WatchlistPoint {
  time: number;
  all: number;
  allStrategy: number;
  allStops: string[];
  allCount: number;
  selected: number | null;
  selectedCount: number;
  strategy: number | null;
  pair: number | null;
  stops: string[];
  best: number | null;
  worst: number | null;
  spy: number | null;
}

export interface WatchlistSnapshot {
  date: string;
  open: number;
  close: number;
  asOf: number;
  total: number;
  covered: number;
  missing: string[];
  stale: string[];
  best: string[];
  worst: string[];
  points: WatchlistPoint[];
  error: string | null;
  live: boolean;
}

export function emptyWatchlist(now: number, error: string | null = null): WatchlistSnapshot {
  const date = latestSessionDate(now);
  return { date, ...sessionWindow(date)!, asOf: 0, total: WATCHLIST_SIZE, covered: 0,
    missing: [], stale: [], best: [], worst: [], points: [], error, live: false };
}

// Only the first field matters. The rest of a row may contain quoted commas or line breaks.
export function watchlistSymbols(csv: string): string[] {
  const rows = csv.replace(/^\uFEFF/, '').split(/\r?\n/);
  const symbols: string[] = [];
  let quoted = false;
  for (const row of rows) {
    if (!quoted && row.trim()) {
      const first = row.split(',', 1)[0]!.trim().replace(/^"([^"]+)"$/, '$1');
      symbols.push(first);
    }
    for (const ch of row) if (ch === '"') quoted = !quoted;
  }
  if (quoted || symbols.shift() !== 'Ticker' || symbols.includes(BENCHMARK) || symbols.length !== WATCHLIST_SIZE ||
      new Set(symbols).size !== WATCHLIST_SIZE || symbols.some(s => !/^[A-Z0-9.-]{1,10}$/.test(s))) {
    throw new Error('Invalid watchlist');
  }
  return symbols;
}

interface Series {
  symbol: string;
  open: Decimal;
  samples: Map<number, Rational>;
  time: number;
  latest: Rational;
  stoppedAt: StopTimes;
}

function change(price: string, open: Decimal): Rational {
  return Rational.fromDecimals(Decimal.from(price).sub(open), open);
}

// R24: add exact fractions, not rounded individual percentages. Only the plotted
// percentage (in percentage points, not a ratio) crosses into JS number space.
function mean(values: Rational[], slots = values.length): number | null {
  if (!values.length) return null;
  let n = 0n, d = 1n;
  for (const value of values) {
    n = n * value.den + value.num * d;
    d *= value.den;
  }
  return Number(new Rational(n * 100n, d * BigInt(slots)).toFixed(2));
}

/** One IEX session, separate from holdings, saved lots and the portfolio price cache. */
export class WatchlistSession {
  private readonly series = new Map<string, Series>();
  readonly window: { open: number; close: number };

  constructor(readonly symbols: readonly string[], readonly date: string,
    private readonly picks: readonly string[] | null = strategyRun(date)?.tickers ?? null) {
    this.window = sessionWindow(date)!;
  }

  get covered(): number { return this.series.size - Number(this.series.has(BENCHMARK)); }

  // IEX returns bar START times. Its first regular bar provides the baseline;
  // never substitute a mid-day latest trade for a missing open.
  loadBars(bars: Record<string, AlpacaBar[]>, fetchedAt: number): void {
    const { open, close } = this.window;
    for (const symbol of [...this.symbols, BENCHMARK]) {
      const valid = bars[symbol]?.filter(b => b.time >= open && b.time < close && b.time <= fetchedAt);
      const first = valid?.[0];
      if (!valid || !first) continue;
      const base = Decimal.from(first.open);
      const samples = new Map<number, Rational>([[first.time, new Rational(0n, 1n)]]);
      const prior = this.series.get(symbol);
      const sameOpen = prior?.open.cmp(base) === 0;
      // R106, R108: retain live stops even if a later history response omits a trade.
      const stoppedAt: StopTimes = sameOpen ? prior.stoppedAt : { strategy: null, allStrategy: null };
      let latest = samples.get(first.time)!;
      let time = first.time;
      for (const bar of valid) {
        const end = bar.time + BAR_MS;
        if (end <= fetchedAt) {
          time = end;
          latest = change(bar.close, base);
          samples.set(time, latest);
          // A candle can fall through the stop and recover before its close.
          if (symbol !== BENCHMARK) {
            observeStops(stoppedAt, end, latest);
            observeStops(stoppedAt, end, change(bar.low ?? bar.open, base));
          }
        }
      }
      // A partial candle does not give a trade timestamp. Prefer the live endpoint
      // whenever it is newer than the last completed candle.
      if (sameOpen && prior.time > time) {
        time = prior.time;
        latest = prior.latest;
      }
      this.series.set(symbol, { symbol, open: base, samples, time, latest, stoppedAt });
    }
  }

  applyTrades(trades: Record<string, AlpacaTrade>, now: number): void {
    for (const s of this.series.values()) {
      const trade = trades[s.symbol];
      if (!trade || trade.time <= s.time || trade.time > now || trade.time > this.window.close) continue;
      // Keep the previous slot's last live observation until the next bars refresh.
      const boundary = (Math.floor(s.time / BAR_MS) + 1) * BAR_MS;
      if (trade.time >= boundary && s.time % BAR_MS !== 0) s.samples.set(boundary, s.latest);
      s.latest = change(trade.price, s.open);
      s.time = trade.time;
      if (s.symbol !== BENCHMARK) observeStops(s.stoppedAt, s.time, s.latest);
      if (s.time % BAR_MS === 0) s.samples.set(s.time, s.latest);
    }
  }

  snapshot(now: number, error: string | null = null): WatchlistSnapshot {
    const spy = this.series.get(BENCHMARK);
    const ranked = [...this.series.values()].filter(s => s.symbol !== BENCHMARK).sort((a, b) =>
      b.latest.cmp(a.latest) || (a.symbol < b.symbol ? -1 : a.symbol > b.symbol ? 1 : 0));
    const selected = (this.picks ?? []).flatMap(symbol => this.series.get(symbol) ?? []);
    const comparison = PAIR_TICKERS.flatMap(symbol => this.series.get(symbol) ?? []);
    const best = ranked.length >= 20 ? ranked.slice(0, 10) : [];
    const worst = ranked.length >= 20 ? ranked.slice(-10).reverse() : [];
    const asOf = Math.max(spy?.time ?? 0, ...ranked.map(s => s.time));
    const current = new Map<Series, Rational>();
    const points: WatchlistPoint[] = [];
    const { open, close } = this.window;
    const returns = (group: Series[]) => group.flatMap(s => current.get(s) ?? []);
    // Apply today's *current* membership to the whole path. Carry prices forward
    // through quiet intervals, but never backfill before the first observation.
    let benchmark: Rational | undefined;
    for (let time = open; time <= asOf; time = Math.min(time + BAR_MS, asOf)) {
      for (const s of ranked) {
        const value = time === asOf ? s.latest : s.samples.get(time);
        if (value) current.set(s, value);
      }
      const all = mean([...current.values()]);
      benchmark = time === asOf ? spy?.latest : spy?.samples.get(time) ?? benchmark;
      if (all !== null) {
        const picks = returns(selected);
        const previousTime = points.at(-1)?.time ?? open;
        const stoppedReturns = (group: Series[], kind: StopKind, sales?: string[]) => group.flatMap(s => {
          const exit = s.stoppedAt[kind];
          if (exit === null || exit > time) return current.get(s) ?? [];
          if (exit > previousTime) sales?.push(s.symbol);
          return stopReturns[kind];
        });
        const allStops: string[] = [], stops: string[] = [];
        const allStrategy = mean(stoppedReturns(ranked, 'allStrategy', allStops), WATCHLIST_SIZE)!;
        const pair = stoppedReturns(comparison, 'strategy');
        // Each pick contributes 10% of its return; the unused slots earn zero.
        const strategy = this.picks === null ? null : this.picks.length === 0 ? 0 : mean(stoppedReturns(selected, 'strategy', stops), 10);
        points.push({ time, all, allStrategy, allStops: allStops.sort(), allCount: current.size,
          selected: mean(picks), selectedCount: picks.length, strategy, stops,
          pair: pair.length === PAIR_TICKERS.length ? mean(pair) : null,
          best: mean(returns(best)), worst: mean(returns(worst)), spy: benchmark ? mean([benchmark]) : null });
      }
      if (time === asOf) break;
    }
    const active = now >= open && now < close;
    const stale = ranked.filter(s => active && now - s.time > 15 * 60_000).map(s => s.symbol);
    if (active && spy && now - spy.time > 15 * 60_000) stale.push(BENCHMARK);
    return {
      date: this.date, open, close, asOf, total: this.symbols.length, covered: ranked.length,
      missing: this.symbols.filter(s => !this.series.has(s)), stale,
      best: best.map(s => s.symbol), worst: worst.map(s => s.symbol), points, error,
      live: active && !error && ranked.length > 0 && !stale.length,
    };
  }
}
