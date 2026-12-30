import { emptyWatchlist, type WatchlistSnapshot } from './watchlist.js';
import { WatchlistView } from './watchlistView.js';
import type { Settings } from './types.js';
import { isMarketOpen, latestSessionDate } from './marketCalendar.js';

/** Poll only while the portfolio is visible. The server shares the IEX requests across tabs. */
export class WatchlistController {
  private enabled = false;
  private keyId = '';
  private secretKey = '';
  private timer?: number;
  private request?: AbortController;
  private last?: WatchlistSnapshot;
  private readonly view: WatchlistView;

  constructor(root: HTMLElement) {
    this.view = new WatchlistView(root);
    document.addEventListener('visibilitychange', () => this.sync());
  }

  configure(enabled: boolean, { alpacaKeyId, alpacaSecretKey }: Settings): void {
    const changed = this.keyId !== alpacaKeyId || this.secretKey !== alpacaSecretKey;
    if (!changed && this.enabled === enabled) return;
    if (changed) this.last = undefined;
    this.keyId = alpacaKeyId;
    this.secretKey = alpacaSecretKey;
    this.enabled = enabled;
    this.sync();
  }

  private sync(): void {
    window.clearTimeout(this.timer);
    this.request?.abort();
    if (!this.enabled || document.hidden) return;
    if (!this.last || this.last.date !== latestSessionDate(Date.now())) this.last = emptyWatchlist(Date.now());
    this.view.render(this.last);
    void this.poll();
  }

  private async poll(): Promise<void> {
    const start = Date.now();
    const request = new AbortController();
    this.request = request;
    const timeout = window.setTimeout(() => request.abort(), 15_000);
    let next: WatchlistSnapshot;
    try {
      const headers = new Headers();
      if (this.keyId && this.secretKey) {
        headers.set('APCA-API-KEY-ID', this.keyId);
        headers.set('APCA-API-SECRET-KEY', this.secretKey);
      }
      const response = await fetch('/api/watchlist', {
        headers, signal: request.signal, cache: 'no-store', mode: 'same-origin', redirect: 'error',
      });
      if (!response.ok) throw new Error('Watchlist unavailable');
      next = await response.json() as WatchlistSnapshot;
    } catch {
      const last = this.last?.date === latestSessionDate(Date.now()) ? this.last : emptyWatchlist(Date.now());
      next = { ...last, live: false, error: 'Watchlist unavailable. Retrying…' };
    } finally {
      window.clearTimeout(timeout);
    }
    if (request !== this.request || !this.enabled || document.hidden) return;
    this.request = undefined;
    this.last = next;
    this.view.render(next);
    const now = Date.now();
    // Align idle checks with minute boundaries so a tab left open starts at the bell.
    const active = isMarketOpen(now) || isMarketOpen(start);
    const delay = active ? Math.max(0, 1000 - (now - start)) : 60_000 - now % 60_000;
    this.timer = window.setTimeout(() => void this.poll(), delay);
  }
}
