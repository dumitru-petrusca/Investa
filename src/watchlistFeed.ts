import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { AlpacaError, fetchAlpacaBars, fetchAlpacaTrades, type AlpacaKeys } from './alpaca.js';
import type { ServerOptions } from './server.js';
import { latestSessionDate } from './marketCalendar.js';
import { BAR_MS, BENCHMARK, emptyWatchlist, WatchlistSession, watchlistSymbols, type WatchlistSnapshot } from './watchlist.js';

const setup = 'Add your Alpaca API Key ID and Secret Key in Settings to see the watchlist.';

/** One demand-driven session per local server, shared across tabs. No background subscription. */
export class WatchlistFeed {
  private session?: WatchlistSession;
  private cached?: WatchlistSnapshot;
  private pending?: Promise<WatchlistSnapshot>;
  private nextUpdate = 0;
  private nextBars = 0;
  private readonly now: () => number;

  constructor(private readonly options: ServerOptions) {
    this.now = options.nowFn ?? Date.now;
  }

  read(keys = this.options.alpaca): Promise<WatchlistSnapshot> {
    if (this.pending) return this.pending;
    const now = this.now();
    const date = latestSessionDate(now);
    if (this.cached?.date === date && now < this.nextUpdate) return Promise.resolve(this.cached);
    if (!keys?.keyId || !keys.secretKey) return Promise.resolve(emptyWatchlist(now, setup));
    this.pending = this.update(date, now, keys).then(snapshot => {
      this.cached = snapshot;
      return snapshot;
    }).finally(() => { this.pending = undefined; });
    return this.pending;
  }

  private async update(date: string, now: number, keys: AlpacaKeys): Promise<WatchlistSnapshot> {
    if (this.session?.date !== date) {
      try {
        const csv = await readFile(path.join(this.options.rootDir, 'watchlist-100.csv'), 'utf8');
        this.session = new WatchlistSession(watchlistSymbols(csv), date);
        this.nextBars = 0;
      } catch {
        this.nextUpdate = now + 60_000;
        return emptyWatchlist(now, 'Check watchlist-100.csv: expected 100 unique stock tickers, excluding SPY.');
      }
    }
    const session = this.session;
    const { open, close } = session.window;
    const active = now < close;
    const fetchImpl = this.options.fetchImpl ?? fetch;
    // Avoid a second upstream cycle from another tab, allowing small timer jitter.
    this.nextUpdate = active ? Math.min(now + 950, close) : Infinity;
    const needBars = now >= this.nextBars || !active;
    const end = Math.min(now, close - 1);
    const batch = async (symbols: readonly string[]) => {
      // Fetch the trade and the occasional backfill concurrently. Never let an
      // old response override a newer live observation.
      const [history, trades] = await Promise.allSettled([
        needBars ? fetchAlpacaBars(symbols, open, end, keys, fetchImpl) : undefined,
        active ? fetchAlpacaTrades(symbols, keys, fetchImpl) : undefined,
      ]);
      if (history.status === 'fulfilled' && history.value) session.loadBars(history.value, now);
      if (trades.status === 'fulfilled' && trades.value) session.applyTrades(trades.value, this.now());
      if (history.status === 'rejected') throw history.reason;
      if (trades.status === 'rejected') throw trades.reason;
    };
    const [stocks, spy] = await Promise.allSettled([batch(session.symbols), batch([BENCHMARK])]);
    const finished = this.now();
    if (latestSessionDate(finished) !== date) return emptyWatchlist(finished);
    if (needBars) {
      // The opening bar may not yet be published. Later, refresh just after each
      // interval, and recheck the final bar once the provider has settled it.
      const boundary = (Math.floor(now / BAR_MS) + 1) * BAR_MS;
      this.nextBars = session.covered < session.symbols.length || spy.status === 'rejected'
        ? now + 30_000 : boundary + 3_000;
      if (now < open + BAR_MS && session.covered < session.symbols.length) this.nextBars = now + 10_000;
      if (!active && now < close + 60_000) this.nextUpdate = close + 60_000;
    }
    let error: string | null = null;
    if (stocks.status === 'rejected' || spy.status === 'rejected') {
      const failures = [stocks, spy].flatMap(result => result.status === 'rejected' && result.reason instanceof AlpacaError
        ? [result.reason.status] : []);
      const status = failures.find(code => [401, 403, 429].includes(code)) ?? 502;
      const target = stocks.status === 'rejected' ? 'Watchlist' : 'SPY';
      error = status === 401 || status === 403 ? 'Alpaca rejected the keys or IEX access. Check your Alpaca keys in Settings.'
        : status === 429 ? 'Alpaca rate limit reached. Retrying in one minute.'
        : `${target} update failed. Last known values may be stale. Retrying…`;
      // A benchmark outage must not slow down the stock rankings. Respect account-wide backoff.
      if (status !== 502) this.nextUpdate = finished + 60_000;
      else if (stocks.status === 'rejected' || !active) this.nextUpdate = finished + 5_000;
      if (needBars) this.nextBars = Math.max(this.nextUpdate, finished + 10_000);
    } else if (!session.covered) {
      error = active ? 'Waiting for regular-session IEX opening prices…' : 'No IEX bars available for this session.';
      this.nextUpdate = active ? Math.min(this.nextBars, close) : finished + 60_000;
    }
    return session.snapshot(finished, error);
  }
}
