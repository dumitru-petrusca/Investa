import type { AgentContextSnapshot, PreparedWriteAction } from './agentTools.js';
import {
  ALLOWED_IMAGE_MIMES,
  computeChatScrollTop,
  loadSystemPrompt,
  MAX_IMAGE_ATTACHMENTS,
  prepareImageAttachment,
  runChatTurn,
  type GeminiContent,
  type WriteConfirmationResult,
} from './chat.js';
import { ChartView } from './chartView.js';
import { WatchlistController } from './watchlistController.js';
import { Decimal, type Rational } from './decimal.js';
import { buildFedOverlay, parseFedFundsCsv, type FedFundsSeries, type FedOverlay } from './fedFunds.js';
import {
  applyTradeToQuote,
  LivePriceStream,
  mergePolledQuote,
  startsNewSlot,
  type LiveStatus,
  type LiveTrade,
  type SocketLike,
} from './liveStream.js';
import {
  buildAnalystDistribution,
  buildRowPills,
  buildUpcomingStrip,
  clearFinnhubFailureWaits,
  clearGeminiFailureWaits,
  computeAlerts,
  computeEpsSurprise,
  evaluateNotifications,
  formatEarningsHour,
  getEffectivePeers,
  getNextUpcomingEarnings,
  pruneEventsCache,
  syncEventsBackground,
  syncPendingNewsDigests,
} from './events.js';
import { createEventsRateLimiter } from './eventsSource.js';
import {
  ONE_DAY_GRID_MS,
  buildPortfolioSeries,
  buildTickerSeries,
  type ChartSeriesResult,
  type TickerHistoryMap,
} from './history.js';
import {
  ALL_BUCKETS,
  evaluateCacheFreshness,
  extend1DWithQuote,
  horizonToBucket,
  RateLimiter,
  syncBucketForTicker,
} from './historySource.js';
import { IndexedDbHistoryStore } from './historyStore.js';
import {
  addLotToHoldings,
  buildExportFile,
  computePortfolioTotals,
  computeRowMetrics,
  computeWeight,
  exportFilename,
  formatIsoDateFull,
  formatIsoDateMonthDay,
  formatMoney,
  formatQuantity,
  formatSignedMoney,
  formatSignedPercent,
  formatWeight,
  holdingDayDelta,
  lotGainDelta,
  lotValue,
  MESSAGES,
  nextSortState,
  removeHoldingFromList,
  removeLotFromHoldings,
  sortRowMetrics,
  updateLotInHoldings,
  validateAndParseImport,
  validateLotInputs,
  validateTicker,
  type HoldingRowMetrics,
  type ParsedImport,
} from './logic.js';
import { renderMarkdown } from './markdown.js';
import { isMarketOpen, latestSessionDate, toNewYorkDateString } from './marketCalendar.js';
import { fetchAllQuotes, fetchQuote } from './priceSource.js';
import { newReminderId, pruneExpiredReminders } from './reminders.js';
import {
  computeSaleMetrics,
  defaultSalesYear,
  newSaleId,
  salesTotalsNote,
  salesYears,
  sellLotFromHoldings,
  sortSalesNewestFirst,
  summarizeSales,
  TERM_LABELS,
} from './sales.js';
import {
  EVENTS_STORAGE_KEY,
  loadEventsCache,
  loadPersistedState,
  parseEventsCache,
  parsePersistedState,
  saveEventsCache,
  savePersistedState,
  STORAGE_KEY,
} from './storage.js';
import {
  DEFAULT_GEMINI_MODEL,
  type ActiveAlerts,
  type ChatAttachment,
  type ChatTurn,
  type EventsCache,
  type HistoryBucket,
  type Horizon,
  type Lot,
  type PendingWriteCard,
  type PersistedState,
  type Reminder,
  type Sale,
  type SortColumn,
  type SortState,
} from './types.js';

const REFRESH_INTERVAL_MS = 60_000; // R7
const STALE_TICK_MS = 30_000; // D6
const LIVE_PERSIST_MS = 15_000; // R82: save streamed prices at most every 15 s

function el<T extends HTMLElement>(id: string): T {
  const node = document.getElementById(id);
  if (!node) throw new Error(`Missing DOM element #${id}`);
  return node as T;
}

class InvestaApp {
  private persisted: PersistedState;
  private eventsCache: EventsCache;
  private readonly historyStore = new IndexedDbHistoryStore();
  private historyByTicker: TickerHistoryMap = {};
  private readonly historyLimiter = new RateLimiter();
  private readonly eventsLimiter = createEventsRateLimiter();

  // Session-only state (R23, R27, R33, R44, R64, R76, R77)
  private failed = new Set<string>();
  private refreshError: string | null = null;
  private saveFailed = false;
  private refreshInFlight = false;
  private lastRefreshAttemptAt = 0;
  private sort: SortState = { column: 'value', direction: 'desc' };
  private horizon: Horizon = '1D';
  private chartTicker: string | null = null; // null = Portfolio
  private expandedRows = new Set<string>();
  private knownSessionDate = latestSessionDate(Date.now());
  // R89: the tax year shown in Realized Sales ('all' = every year; null = not chosen yet)
  private salesYearChoice: number | 'all' | null = null;

  // History sync tracking
  private historyAbort: AbortController | null = null;
  private historyLoadingProgress: { done: number; total: number } | null = null;
  private historyUpdating = false;
  private historyErrorFailed: Array<{ ticker: string; reason: string }> = [];

  // Events sync tracking
  private eventsAbort: AbortController | null = null;

  // Chat session state
  private systemPrompt: string | null = null;
  private chatTurns: ChatTurn[] = [];
  private chatHistory: GeminiContent[] = [];
  private pendingAttachments: ChatAttachment[] = [];
  private chatInFlight = false;
  private chatAbort: AbortController | null = null;
  private pendingCardResolvers = new Map<string, (res: WriteConfirmationResult) => void>();

  // Pending import confirmation
  private pendingImport: { fileName: string; parsed: ParsedImport } | null = null;

  // Fed funds rate for the chart overlays (R83–R85, D19), loaded each session
  private fedFunds: FedFundsSeries | null = null;
  private fedFundsFailed = false;
  private fedOverlayMemo: { key: string; overlay: FedOverlay | null } | null = null;

  // Live price stream (R82, D18)
  private readonly liveStream: LivePriceStream;
  private liveStatus: LiveStatus = 'off';
  private lastLivePersistAt = 0;
  private livePersistTimer: number | null = null;
  private renderedPrices = new Map<string, string>();

  // Timers
  private refreshTimerId: number | null = null;
  private staleTimerId: number | null = null;

  // Components & DOM
  private readonly chartView: ChartView;
  private readonly watchlist = new WatchlistController(el('watchlist-panel'));

  constructor() {
    this.liveStream = new LivePriceStream({
      socketFactory: (url) => new WebSocket(url) as unknown as SocketLike,
      onTrades: (trades) => this.handleLiveTrades(trades),
      onStatus: (status) => {
        this.liveStatus = status;
        this.renderLiveIndicator();
      },
    });
    this.persisted = loadPersistedState();
    this.eventsCache = pruneEventsCache(
      loadEventsCache(),
      this.persisted.holdings,
      this.persisted.peerOverrides,
    );

    this.chartView = new ChartView(el('chart-panel'), {
      onSelectHorizon: (h) => {
        if (this.horizon === h) return;
        this.horizon = h;
        this.historyErrorFailed = [];
        this.renderChart();
        void this.syncHistory(false);
      },
      onSelectTicker: (t) => {
        if (this.chartTicker === t) return;
        this.chartTicker = t;
        this.renderChart();
      },
      onRetry: () => {
        this.historyErrorFailed = [];
        void this.syncHistory(true);
      },
      onOpenSettings: () => this.openSettingsModal(),
    });

    this.bindUiEvents();
    this.bindMultiTabSync();
    this.bindTimersAndVisibility();
    void this.bootstrap();
  }

  private async bootstrap(): Promise<void> {
    await this.loadCachedHistoryFromDb();
    this.renderAll();

    // R7: Refresh quotes on app load (unless missing Finnhub key, R22)
    if (this.persisted.settings.finnhubKey && this.persisted.holdings.length > 0) {
      void this.refreshQuotes(false);
    }

    // R39: Sync history asynchronously without blocking UI
    void this.syncHistory(false);

    // R54, R59, R60, R65, R72: Sync events & FOMC in background
    void this.syncEvents();

    // R83–R85, D19: fed funds rate for the chart overlays
    void this.loadFedFunds();
  }

  /** Loads the daily fed funds rate from the local server (D19); on failure the chart notes it (R85). */
  private async loadFedFunds(): Promise<void> {
    try {
      const resp = await fetch('./api/fed-funds');
      const parsed = resp.ok ? parseFedFundsCsv(await resp.text()) : null;
      if (parsed) {
        this.fedFunds = parsed;
        this.fedFundsFailed = false;
      } else if (!this.fedFunds) {
        this.fedFundsFailed = true;
      }
    } catch {
      if (!this.fedFunds) this.fedFundsFailed = true;
    }
    this.fedOverlayMemo = null;
    this.renderChart();
  }

  /** The overlays for a series, recomputed only when its dates, start value, or purchases change. */
  private fedOverlayFor(series: ChartSeriesResult | null): FedOverlay | null {
    if (!series || !this.fedFunds || series.points.length === 0) return null;
    const pts = series.points;
    let purchased = Decimal.ZERO;
    for (const p of pts) for (const pe of p.purchases) purchased = purchased.add(pe.valueAtStart);
    const key = [
      series.mode,
      series.ticker ?? '',
      series.horizon,
      pts.length,
      pts[0]!.nyDate,
      pts[0]!.value.toString(),
      pts[pts.length - 1]!.nyDate,
      purchased.toString(),
      this.fedFunds.lastDate,
    ].join('|');
    if (this.fedOverlayMemo?.key !== key) {
      this.fedOverlayMemo = { key, overlay: buildFedOverlay(series, this.fedFunds) };
    }
    return this.fedOverlayMemo.overlay;
  }

  // --- Persistence Helpers (R6, R23, R76, R77) ---

  private persistState(): void {
    const ok = savePersistedState(this.persisted);
    if (this.saveFailed !== !ok) {
      this.saveFailed = !ok;
      this.renderBanners();
    } else if (!ok) {
      this.saveFailed = true;
    }
  }

  private persistEvents(): void {
    saveEventsCache(this.eventsCache);
  }

  private bindMultiTabSync(): void {
    window.addEventListener('storage', (e) => {
      if (e.key === STORAGE_KEY) {
        const prevSettings = this.persisted.settings;
        const prevTickers = new Set(this.persisted.holdings.map((h) => h.ticker));
        const next = parsePersistedState(e.newValue);
        const nextTickers = new Set(next.holdings.map((h) => h.ticker));

        this.persisted = next;

        // Drop session data for removed tickers (R5, R76)
        for (const t of prevTickers) {
          if (!nextTickers.has(t)) {
            this.failed.delete(t);
            this.expandedRows.delete(t);
            delete this.historyByTicker[t];
            if (this.chartTicker === t) this.chartTicker = null;
            void this.historyStore.deleteTicker(t);
          }
        }
        this.eventsCache = pruneEventsCache(
          this.eventsCache,
          this.persisted.holdings,
          this.persisted.peerOverrides,
        );

        const finnhubChanged = prevSettings.finnhubKey !== next.settings.finnhubKey;
        const twelveChanged = prevSettings.twelveDataKey !== next.settings.twelveDataKey;
        const geminiChanged =
          prevSettings.geminiKey !== next.settings.geminiKey ||
          prevSettings.geminiModel !== next.settings.geminiModel;

        this.renderAll();

        // R76 + R78: Handle key changes adopted from another tab
        if (finnhubChanged) {
          clearFinnhubFailureWaits(this.eventsCache);
          if (next.settings.finnhubKey) {
            void this.refreshQuotes(false);
            void this.syncEvents();
          }
        }
        if (geminiChanged) {
          clearGeminiFailureWaits(this.eventsCache);
          if (next.settings.geminiKey) {
            void this.syncDigestOnly();
          }
        }
        if (twelveChanged && next.settings.twelveDataKey) {
          void this.syncHistory(true);
        } else if (next.holdings.some((h) => !prevTickers.has(h.ticker))) {
          void this.loadCachedHistoryFromDb().then(() => {
            this.renderChart();
            void this.syncHistory(false);
            void this.syncEvents();
          });
        }
      } else if (e.key === EVENTS_STORAGE_KEY) {
        this.eventsCache = pruneEventsCache(
          parseEventsCache(e.newValue),
          this.persisted.holdings,
          this.persisted.peerOverrides,
        );
        this.renderUpcomingStrip();
        this.renderTable();
        this.renderChart();
      }
    });
  }

  private bindTimersAndVisibility(): void {
    this.restartRefreshTimer();

    // D6: re-evaluate Stale indicators every 30s while visible, and detect new trading session (R39)
    this.staleTimerId = window.setInterval(() => {
      if (document.visibilityState !== 'visible') return;
      this.renderLiveIndicator();
      this.renderTable();

      const curSess = latestSessionDate(Date.now());
      if (curSess !== this.knownSessionDate) {
        this.knownSessionDate = curSess;
        void this.syncHistory(false);
        void this.syncEvents();
        void this.loadFedFunds(); // D19: a new day's rate
      }
    }, STALE_TICK_MS);

    // R21: when app becomes visible again and last refresh attempt was >60s ago, refresh immediately
    document.addEventListener('visibilitychange', () => {
      this.syncLiveStream(); // R82: stream only while the app is visible
      if (document.visibilityState !== 'visible') return;
      this.renderLiveIndicator();
      this.renderTable();
      if (
        this.persisted.settings.finnhubKey &&
        this.persisted.holdings.length > 0 &&
        Date.now() - this.lastRefreshAttemptAt > REFRESH_INTERVAL_MS
      ) {
        void this.refreshQuotes(false);
      }
      const curSess = latestSessionDate(Date.now());
      if (curSess !== this.knownSessionDate) {
        this.knownSessionDate = curSess;
        void this.syncHistory(false);
      } else if (isMarketOpen(Date.now())) {
        // R39: fill any 1D gap left while the app was hidden (no quotes were recorded then)
        void this.syncHistory(false);
      }
    });
  }

  private restartRefreshTimer(): void {
    if (this.refreshTimerId !== null) {
      window.clearInterval(this.refreshTimerId);
    }
    this.refreshTimerId = window.setInterval(() => {
      if (document.visibilityState !== 'visible') return;
      if (this.refreshInFlight) return; // R21: timer tick skipped while refresh runs
      if (!this.persisted.settings.finnhubKey || this.persisted.holdings.length === 0) return;
      void this.refreshQuotes(false);
    }, REFRESH_INTERVAL_MS);
  }

  // --- Quotes Refresh (R7, R8, R20, R21, R22, D1, D6) ---

  private async refreshQuotes(isManual: boolean): Promise<void> {
    if (this.refreshInFlight) return; // R21: at most one refresh in flight
    const apiKey = this.persisted.settings.finnhubKey;
    if (!apiKey || this.persisted.holdings.length === 0) return;

    if (isManual) {
      this.restartRefreshTimer(); // R21: manual refresh restarts 60s timer
    }

    this.refreshInFlight = true;
    this.lastRefreshAttemptAt = Date.now();
    this.updateRefreshButton();

    const tickers = this.persisted.holdings.map((h) => h.ticker);
    try {
      const result = await fetchAllQuotes(tickers, apiKey);
      const now = Date.now();

      const heldSet = new Set(this.persisted.holdings.map((h) => h.ticker));
      for (const t of result.succeeded) {
        if (!heldSet.has(t)) continue;
        // R82: a newer streamed price is kept; the poll still supplies prevClose
        const q = mergePolledQuote(this.persisted.quotes[t], result.quotes[t]!);
        this.persisted.quotes[t] = q;
        this.failed.delete(t);
        // R39: extend cached 1D with each quote refresh
        const updated1D = await extend1DWithQuote(q, this.historyStore, now);
        if (updated1D) {
          this.historyByTicker[t] = { ...(this.historyByTicker[t] ?? {}), '1D': updated1D };
        }
      }

      for (const t of result.failed) {
        if (heldSet.has(t)) {
          this.failed.add(t);
        }
      }

      if (result.succeeded.length > 0) {
        this.persisted.lastRefresh = now;
      }

      if (result.failed.length > 0) {
        this.refreshError = MESSAGES.refreshError(result.failed);
      } else {
        this.refreshError = null;
      }

      this.persistState();
      this.checkAndFireNotifications();
      this.renderAll();
    } catch {
      // R20: failure of whole request treated as every ticker failing
      for (const t of tickers) this.failed.add(t);
      this.refreshError = MESSAGES.refreshError(tickers);
      this.renderAll();
    } finally {
      this.refreshInFlight = false;
      this.updateRefreshButton();
    }
  }

  private updateRefreshButton(): void {
    const btn = el<HTMLButtonElement>('btn-refresh');
    const canRefresh = Boolean(this.persisted.settings.finnhubKey) && this.persisted.holdings.length > 0;
    btn.disabled = this.refreshInFlight || !canRefresh;
    btn.textContent = this.refreshInFlight ? 'Refreshing…' : 'Refresh';
  }

  // --- History Cache & Sync (R39, D9, D10) ---

  private async loadCachedHistoryFromDb(): Promise<void> {
    const all = await this.historyStore.getAll();
    const heldSet = new Set(this.persisted.holdings.map((h) => h.ticker));
    const map: TickerHistoryMap = {};
    const now = Date.now();

    for (const s of all) {
      if (!heldSet.has(s.ticker)) {
        void this.historyStore.deleteTicker(s.ticker);
        continue;
      }
      // R39: discard 1D immediately if a new session has opened since it was saved
      if (s.bucket === '1D' && evaluateCacheFreshness(s, '1D', now) === 'discard_and_refetch') {
        continue;
      }
      if (!map[s.ticker]) map[s.ticker] = {};
      map[s.ticker]![s.bucket] = s;
    }
    this.historyByTicker = map;
  }

  private async syncHistory(forceSelected: boolean): Promise<void> {
    const apiKey = this.persisted.settings.twelveDataKey;
    if (!apiKey || this.persisted.holdings.length === 0) {
      this.historyUpdating = false;
      this.historyLoadingProgress = null;
      this.renderChart();
      return;
    }

    this.historyAbort?.abort();
    const ac = new AbortController();
    this.historyAbort = ac;

    const selectedBucket = horizonToBucket(this.horizon);
    const otherBuckets = ALL_BUCKETS.filter((b) => b !== selectedBucket);
    const orderedBuckets: HistoryBucket[] = [selectedBucket, ...otherBuckets];

    const tickers = this.persisted.holdings.map((h) => h.ticker);
    const now = Date.now();

    // Count work needed for selected bucket for progress indicator (D9)
    const selectedTasks: Array<{ ticker: string; bucket: HistoryBucket }> = [];
    for (const t of tickers) {
      const cached = this.historyByTicker[t]?.[selectedBucket] ?? null;
      const fresh = forceSelected ? 'missing' : evaluateCacheFreshness(cached, selectedBucket, now);
      if (fresh !== 'fresh') {
        selectedTasks.push({ ticker: t, bucket: selectedBucket });
      }
    }

    if (selectedTasks.length > 0) {
      this.historyUpdating = true;
      this.historyLoadingProgress = { done: 0, total: selectedTasks.length };
      this.historyErrorFailed = [];
      this.renderChart();
    }

    const selectedFailed: Array<{ ticker: string; reason: string }> = [];
    let selectedDone = 0;

    try {
      for (const bucket of orderedBuckets) {
        const isSelected = bucket === selectedBucket;
        for (const ticker of tickers) {
          if (ac.signal.aborted) return;
          const cached = this.historyByTicker[ticker]?.[bucket] ?? null;
          const force = isSelected && forceSelected;
          const fresh = force ? 'missing' : evaluateCacheFreshness(cached, bucket, Date.now());
          if (fresh === 'fresh') continue;

          const res = await syncBucketForTicker(
            ticker,
            bucket,
            apiKey,
            this.historyStore,
            this.historyLimiter,
            { signal: ac.signal, force },
          );
          if (ac.signal.aborted) return;

          if (res.status === 'error') {
            if (isSelected) {
              selectedFailed.push({ ticker, reason: res.reason });
            }
          } else if (res.series) {
            if (!this.historyByTicker[ticker]) this.historyByTicker[ticker] = {};
            this.historyByTicker[ticker]![bucket] = res.series;
          }

          if (isSelected) {
            selectedDone += 1;
            this.historyLoadingProgress = { done: selectedDone, total: selectedTasks.length };
            this.renderChart();
          }

          // Recompute ATH/Plateau alerts when 1Y or MAX updates (R55)
          if (bucket === '1Y' || bucket === 'MAX') {
            this.checkAndFireNotifications();
            this.renderUpcomingStrip();
            this.renderTable();
          }
        }

        if (isSelected) {
          this.historyUpdating = false;
          this.historyLoadingProgress = null;
          this.historyErrorFailed = selectedFailed;
          this.renderChart();
        }
      }
    } catch (err) {
      if (err instanceof Error && err.name === 'AbortError') return;
    } finally {
      if (this.historyAbort === ac) {
        this.historyUpdating = false;
        this.historyLoadingProgress = null;
        this.renderChart();
      }
    }
  }

  // --- Events, Peers, Analysts, FOMC & News Digest Sync (R54-R66, R72) ---

  private async syncEvents(): Promise<void> {
    this.eventsAbort?.abort();
    const ac = new AbortController();
    this.eventsAbort = ac;

    try {
      await syncEventsBackground({
        holdings: this.persisted.holdings,
        peerOverrides: this.persisted.peerOverrides,
        finnhubKey: this.persisted.settings.finnhubKey,
        geminiKey: this.persisted.settings.geminiKey,
        geminiModel: this.persisted.settings.geminiModel,
        cache: this.eventsCache,
        limiter: this.eventsLimiter,
        signal: ac.signal,
        onUpdate: () => {
          if (ac.signal.aborted) return;
          this.checkAndFireNotifications();
          this.persistEvents();
          this.renderUpcomingStrip();
          this.renderTable();
          this.renderChart();
        },
      });
    } catch (err) {
      if (err instanceof Error && err.name === 'AbortError') return;
    }
  }

  private async syncDigestOnly(): Promise<void> {
    const { geminiKey, geminiModel } = this.persisted.settings;
    if (!geminiKey) return;
    try {
      await syncPendingNewsDigests(
        this.persisted.holdings,
        this.eventsCache,
        geminiKey,
        geminiModel,
        () => {
          this.checkAndFireNotifications();
          this.persistEvents();
          this.renderTable();
        },
      );
    } catch {
      // ignore abort
    }
  }

  // --- Alerts & Browser Notifications (R55, R57, R62, R66) ---

  private getAlertsByTicker(now = Date.now()): Record<string, ActiveAlerts> {
    const out: Record<string, ActiveAlerts> = {};
    for (const h of this.persisted.holdings) {
      out[h.ticker] = computeAlerts(this.persisted.quotes[h.ticker], this.historyByTicker[h.ticker], now);
    }
    return out;
  }

  private checkAndFireNotifications(): void {
    const now = Date.now();
    const alertsByTicker = this.getAlertsByTicker(now);
    const { notifications, nextHistory } = evaluateNotifications(
      this.persisted.holdings,
      this.eventsCache,
      alertsByTicker,
      this.persisted.peerOverrides,
      now,
      this.persisted.reminders,
    );

    const canFire =
      this.persisted.settings.notify &&
      typeof Notification !== 'undefined' &&
      Notification.permission === 'granted';

    if (!canFire) return;

    if (notifications.length > 0) {
      this.eventsCache.notifications = nextHistory;
      this.persistEvents();
      for (const n of notifications) {
        try {
          new Notification(n.title, { body: n.body, tag: n.tag });
        } catch {
          // ignore browser notification errors
        }
      }
    } else {
      // Still persist state transitions (e.g. plateau or negative news ending)
      this.eventsCache.notifications = nextHistory;
      this.persistEvents();
    }
  }

  // --- Live Prices (R82, D18) ---

  /** Streams while the app is visible, has a Finnhub key, and holds something. */
  private syncLiveStream(): void {
    const key = this.persisted.settings.finnhubKey;
    const tickers = this.persisted.holdings.map((h) => h.ticker);
    if (!key || tickers.length === 0 || document.visibilityState !== 'visible') {
      this.liveStream.stop();
      return;
    }
    this.liveStream.start(key, tickers);
  }

  private handleLiveTrades(trades: LiveTrade[]): void {
    const heldSet = new Set(this.persisted.holdings.map((h) => h.ticker));
    let changed = false;
    const now = Date.now();
    for (const trade of trades) {
      if (!heldSet.has(trade.ticker)) continue;
      const prev = this.persisted.quotes[trade.ticker];
      const next = applyTradeToQuote(prev, trade);
      if (!next) continue;
      // R82, D10: when a trade starts a new 5-minute slot, the previous price was that slot's
      // last one (its "close", like a fetched bar); save it as the slot's 1D point
      if (prev && startsNewSlot(prev.asOf, trade.time, ONE_DAY_GRID_MS)) {
        const closedSlot = prev;
        void extend1DWithQuote(closedSlot, this.historyStore, now).then((updated) => {
          if (updated) {
            this.historyByTicker[closedSlot.ticker] = {
              ...(this.historyByTicker[closedSlot.ticker] ?? {}),
              '1D': updated,
            };
          }
        });
      }
      this.persisted.quotes[trade.ticker] = next;
      this.failed.delete(trade.ticker);
      changed = true;
    }
    if (!changed) return;

    if (this.failed.size === 0) this.refreshError = null;
    this.scheduleLivePersist();
    this.renderSummary();
    this.renderTable();
    this.renderLiveIndicator();
    // Keep the chart still while the user hovers or selects; it catches up on the next batch.
    if (!this.chartView.isInteracting()) this.renderChart();
  }

  private scheduleLivePersist(): void {
    if (this.livePersistTimer !== null) return;
    const wait = Math.max(0, LIVE_PERSIST_MS - (Date.now() - this.lastLivePersistAt));
    this.livePersistTimer = window.setTimeout(() => {
      this.livePersistTimer = null;
      this.lastLivePersistAt = Date.now();
      this.persistState();
      this.checkAndFireNotifications();
      this.renderBanners();
    }, wait);
  }

  /** "Live" shows while the stream is connected during regular market hours (R82). */
  private renderLiveIndicator(): void {
    const node = document.getElementById('live-indicator');
    if (!node) return;
    node.hidden = !(this.liveStatus === 'open' && isMarketOpen(Date.now()));
  }

  // --- Rendering ---

  private renderAll(): void {
    this.syncLiveStream();
    this.renderLiveIndicator();
    this.updateRefreshButton();
    this.renderBanners();

    const empty = this.persisted.holdings.length === 0;
    el('empty-state').hidden = !empty;
    el('portfolio-main').hidden = empty;
    this.watchlist.configure(!empty, this.persisted.settings);

    if (!empty) {
      if (this.chartTicker && !this.persisted.holdings.some((h) => h.ticker === this.chartTicker)) {
        this.chartTicker = null;
      }
      this.renderSummary();
      this.renderChart();
      this.renderUpcomingStrip();
      this.renderTable();
    }

    this.renderSalesPanel();
    this.syncChatAvailability();
  }

  private renderBanners(): void {
    const box = el('banners');
    box.innerHTML = '';

    // R77: Save failed banner (stays until a later save succeeds)
    if (this.saveFailed) {
      const b = document.createElement('div');
      b.className = 'banner banner-error';
      b.setAttribute('role', 'alert');
      const msg = document.createElement('span');
      msg.textContent = MESSAGES.saveFailed;
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'link-btn';
      btn.textContent = 'Open Settings';
      btn.addEventListener('click', () => this.openSettingsModal());
      b.append(msg, btn);
      box.appendChild(b);
    }

    // R22: Missing Finnhub API key banner
    if (!this.persisted.settings.finnhubKey) {
      const b = document.createElement('div');
      b.className = 'banner banner-warn';
      b.setAttribute('role', 'status');
      const msg = document.createElement('span');
      msg.textContent = MESSAGES.missingFinnhubKey;
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'link-btn';
      btn.textContent = 'Open Settings';
      btn.addEventListener('click', () => this.openSettingsModal());
      b.append(msg, btn);
      box.appendChild(b);
    }

    // R8, R20: Refresh error banner
    if (this.refreshError) {
      const b = document.createElement('div');
      b.className = 'banner banner-error';
      b.setAttribute('role', 'alert');
      b.textContent = this.refreshError;
      box.appendChild(b);
    }
  }

  private renderSummary(): void {
    const totals = computePortfolioTotals(this.persisted.holdings, this.persisted.quotes);

    // R10, R14, R29: TotalValue whole dollars ($0 if non-empty holdings with no quotes)
    el('total-value').textContent = formatMoney(totals.totalValue, true);

    // R81: each delta panel shows the percent and, under it, the dollar amount in whole dollars
    const renderDelta = (
      pctId: string,
      dollarId: string,
      pct: Rational | null,
      dollars: Decimal | null,
    ): void => {
      const pctEl = el(pctId);
      const dollarEl = el(dollarId);
      if (pct && dollars) {
        const fmt = formatSignedPercent(pct);
        pctEl.textContent = fmt.text;
        pctEl.className = `summary-delta tabular num-${fmt.sign}`;
        const money = formatSignedMoney(dollars, true);
        dollarEl.textContent = money.text;
        dollarEl.className = `summary-delta-dollars tabular num-${money.sign}`;
        dollarEl.hidden = false;
      } else {
        pctEl.textContent = '—';
        pctEl.className = 'summary-delta tabular num-zero';
        dollarEl.textContent = '';
        dollarEl.hidden = true;
      }
    };
    renderDelta('total-day', 'total-day-dollars', totals.dayDelta, totals.dayDollar);
    renderDelta('total-gain', 'total-gain-dollars', totals.gainDelta, totals.gainDollar);

    const partialEl = el('partial-note');
    if (totals.isPartial) {
      partialEl.textContent = MESSAGES.partialTotals(totals.missingQuoteTickers);
      partialEl.hidden = false;
    } else {
      partialEl.hidden = true;
    }
  }

  private getSortedRows(): HoldingRowMetrics[] {
    const now = Date.now();
    const totals = computePortfolioTotals(this.persisted.holdings, this.persisted.quotes);
    const metrics = computeRowMetrics(
      this.persisted.holdings,
      this.persisted.quotes,
      this.failed,
      now,
      totals.totalValue,
    );
    return sortRowMetrics(metrics, this.sort);
  }

  private renderChart(): void {
    if (this.persisted.holdings.length === 0) return;
    const now = Date.now();
    const sortedRows = this.getSortedRows();
    const orderedTickers = sortedRows.map((r) => r.holding.ticker);

    let series = null;
    let tickerName: string | null = null;

    // D10: if history failed for any holding in current horizon, draw no portfolio line
    const hasHardError =
      this.historyErrorFailed.length > 0 &&
      (this.chartTicker === null ||
        this.historyErrorFailed.some((f) => f.ticker === this.chartTicker));

    if (!hasHardError) {
      if (this.chartTicker) {
        const holding = this.persisted.holdings.find((h) => h.ticker === this.chartTicker);
        if (holding) {
          tickerName = this.eventsCache.tickers[holding.ticker]?.name ?? null;
          series = buildTickerSeries(
            holding,
            this.persisted.quotes[holding.ticker],
            this.historyByTicker,
            this.horizon,
            now,
          );
        }
      } else {
        series = buildPortfolioSeries(
          this.persisted.holdings,
          this.persisted.quotes,
          this.historyByTicker,
          this.horizon,
          now,
        );
      }
    }

    this.chartView.render({
      horizon: this.horizon,
      selectedTicker: this.chartTicker,
      orderedTickers,
      tickerName,
      series,
      hasTwelveDataKey: Boolean(this.persisted.settings.twelveDataKey),
      loadingProgress: this.historyLoadingProgress,
      isUpdating: this.historyUpdating,
      errorFailed: this.historyErrorFailed,
      fedOverlay: this.fedOverlayFor(series),
      fedFundsFailed: this.fedFundsFailed,
    });
  }

  private renderUpcomingStrip(): void {
    const strip = el('upcoming-strip');
    const now = Date.now();
    // R99: one-time reminders whose day has passed are dropped
    const pruned = pruneExpiredReminders(this.persisted.reminders, toNewYorkDateString(now));
    if (pruned.length !== this.persisted.reminders.length) {
      this.persisted.reminders = pruned;
      this.persistState();
    }
    const alerts = this.getAlertsByTicker(now);
    const items = buildUpcomingStrip(
      this.persisted.holdings,
      this.eventsCache,
      alerts,
      this.persisted.peerOverrides,
      now,
      this.persisted.reminders,
    );

    if (items.length === 0) {
      strip.hidden = true;
      strip.innerHTML = '';
      return;
    }

    strip.hidden = false;
    strip.innerHTML = '';
    for (const item of items) {
      const chip = document.createElement('span');
      chip.className = `strip-chip is-${item.kind}`;
      chip.textContent = item.text;
      strip.appendChild(chip);
    }
  }

  /**
   * Realized Sales panel (R89, R90): hidden without sales; otherwise a year selector, the
   * short-term / long-term / net totals, and one row per sale, newest first.
   */
  private renderSalesPanel(): void {
    const card = el('sales-card');
    const sales = this.persisted.sales;
    if (sales.length === 0) {
      card.hidden = true;
      this.salesYearChoice = null;
      return;
    }
    card.hidden = false;
    const todayNy = toNewYorkDateString(Date.now());
    const years = salesYears(sales);
    if (this.salesYearChoice === null || (this.salesYearChoice !== 'all' && !years.includes(this.salesYearChoice))) {
      this.salesYearChoice = defaultSalesYear(sales, todayNy) ?? 'all';
    }
    const year = this.salesYearChoice === 'all' ? null : this.salesYearChoice;

    // Year selector, styled like the chart selectors (D10)
    const nav = el('sales-years');
    nav.innerHTML = '';
    const choices: Array<number | 'all'> = [...years, 'all'];
    for (const c of choices) {
      const btn = document.createElement('button');
      btn.type = 'button';
      const active = c === this.salesYearChoice;
      btn.className = `seg-btn${active ? ' is-active' : ''}`;
      btn.textContent = c === 'all' ? 'All' : String(c);
      btn.setAttribute('aria-pressed', String(active));
      btn.addEventListener('click', () => {
        if (this.salesYearChoice === c) return;
        this.salesYearChoice = c;
        this.renderSalesPanel();
      });
      nav.appendChild(btn);
    }

    // Totals line (R90)
    const summary = summarizeSales(sales, year);
    const totalsEl = el('sales-summary');
    totalsEl.innerHTML = '';
    const addTotal = (label: string, value: Decimal): void => {
      const item = document.createElement('span');
      item.className = 'sales-total';
      const lab = document.createElement('span');
      lab.className = 'sales-total-label';
      lab.textContent = label;
      const fmt = formatSignedMoney(value, true);
      const val = document.createElement('span');
      val.className = `sales-total-value tabular num-${fmt.sign}`;
      val.textContent = fmt.text;
      item.append(lab, val);
      totalsEl.appendChild(item);
    };
    addTotal('Short-term', summary.shortTerm);
    addTotal('Long-term', summary.longTerm);
    addTotal('Net', summary.net);
    const note = salesTotalsNote(summary);
    if (note) {
      const n = document.createElement('span');
      n.className = 'sales-total-note';
      n.textContent = note;
      totalsEl.appendChild(n);
    }

    // Rows (R89)
    const tbody = el('sales-tbody');
    tbody.innerHTML = '';
    const rows = sortSalesNewestFirst(sales).filter((s) => year === null || computeSaleMetrics(s).year === year);
    for (const sale of rows) {
      const m = computeSaleMetrics(sale);
      const tr = document.createElement('tr');
      tr.className = 'sale-row';

      const tdTicker = document.createElement('td');
      const sym = document.createElement('span');
      sym.className = 'ticker-symbol';
      sym.textContent = sale.ticker;
      tdTicker.appendChild(sym);

      const tdQty = document.createElement('td');
      tdQty.className = 'num';
      tdQty.textContent = formatQuantity(m.quantity);

      const tdBought = document.createElement('td');
      tdBought.className = 'sale-date';
      tdBought.textContent = sale.buyDate ? formatIsoDateFull(sale.buyDate) : '—';

      const tdSold = document.createElement('td');
      tdSold.className = 'sale-date';
      tdSold.textContent = formatIsoDateFull(sale.sellDate);

      const tdCost = document.createElement('td');
      tdCost.className = 'num';
      tdCost.textContent = m.cost ? formatMoney(m.cost, false) : '—';
      if (sale.costBasis) tdCost.title = `${formatMoney(Decimal.from(sale.costBasis), false)} per share`;

      const tdProceeds = document.createElement('td');
      tdProceeds.className = 'num';
      tdProceeds.textContent = formatMoney(m.proceeds, false);
      tdProceeds.title = `${formatMoney(Decimal.from(sale.sellPrice), false)} per share`;

      const tdGain = document.createElement('td');
      tdGain.className = 'num col-value';
      const tdPct = document.createElement('td');
      tdPct.className = 'num';
      if (m.gain && m.gainPct) {
        const g = formatSignedMoney(m.gain, false);
        tdGain.textContent = g.text;
        tdGain.classList.add(`num-${g.sign}`);
        const p = formatSignedPercent(m.gainPct);
        tdPct.textContent = p.text;
        tdPct.classList.add(`num-${p.sign}`);
      } else {
        tdGain.textContent = '—';
        tdPct.textContent = '—';
        tdGain.classList.add('num-zero');
        tdPct.classList.add('num-zero');
      }

      const tdTerm = document.createElement('td');
      const pill = document.createElement('span');
      pill.className = `pill pill-term-${m.term}`;
      pill.textContent = m.term === 'short' ? 'ST' : m.term === 'long' ? 'LT' : '—';
      pill.title =
        m.term === 'unknown'
          ? 'Holding period unknown (no buy date)'
          : `${TERM_LABELS[m.term]} (held ${m.term === 'long' ? 'more than' : 'up to'} one year)`;
      const sr = document.createElement('span');
      sr.className = 'sr-only';
      sr.textContent = ` ${TERM_LABELS[m.term]}`;
      pill.appendChild(sr);
      tdTerm.appendChild(pill);

      tr.append(tdTicker, tdQty, tdBought, tdSold, tdCost, tdProceeds, tdGain, tdPct, tdTerm);
      tbody.appendChild(tr);
    }
  }

  private renderTable(): void {
    const now = Date.now();
    const todayNy = toNewYorkDateString(now);
    const totals = computePortfolioTotals(this.persisted.holdings, this.persisted.quotes);
    const rows = this.getSortedRows();
    const alertsByTicker = this.getAlertsByTicker(now);
    const heldSet = new Set(this.persisted.holdings.map((h) => h.ticker));

    // Update header sort states (R27, R80)
    document.querySelectorAll<HTMLTableCellElement>('th[data-sort]').forEach((th) => {
      const col = th.dataset.sort as SortColumn;
      const ind = th.querySelector('.sort-ind');
      if (col === this.sort.column) {
        th.setAttribute('aria-sort', this.sort.direction === 'asc' ? 'ascending' : 'descending');
        if (ind) ind.textContent = this.sort.direction === 'asc' ? '▲' : '▼';
      } else {
        th.setAttribute('aria-sort', 'none');
        if (ind) ind.textContent = '';
      }
    });

    const tbody = el('holdings-tbody');
    tbody.innerHTML = '';

    for (const r of rows) {
      const ticker = r.holding.ticker;
      const expanded = this.expandedRows.has(ticker);
      const te = this.eventsCache.tickers[ticker];
      const alerts = alertsByTicker[ticker];

      // Main holding row (R13, R47, R49, R75)
      const tr = document.createElement('tr');
      tr.className = 'holding-row';
      tr.addEventListener('click', () => this.toggleRowExpanded(ticker));

      // Col 1: toggle + Ticker (R47)
      const tdTicker = document.createElement('td');
      const tickerWrap = document.createElement('div');
      tickerWrap.className = 'ticker-cell';

      const toggleBtn = document.createElement('button');
      toggleBtn.type = 'button';
      toggleBtn.className = 'expand-toggle';
      toggleBtn.textContent = expanded ? '▾' : '▸';
      toggleBtn.setAttribute('aria-expanded', String(expanded));
      toggleBtn.setAttribute('aria-label', `${expanded ? 'Collapse' : 'Expand'} ${ticker} details and lots`);
      toggleBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        this.toggleRowExpanded(ticker);
      });

      const symSpan = document.createElement('span');
      symSpan.className = 'ticker-symbol';
      symSpan.textContent = ticker;

      tickerWrap.append(toggleBtn, symSpan);
      tdTicker.appendChild(tickerWrap);

      // Col 2: Labels — Stale + short pills in their own column (R13, R17, R56, R65, R73, R75)
      const tdLabels = document.createElement('td');
      tdLabels.className = 'labels-cell';
      const labelsWrap = document.createElement('div');
      labelsWrap.className = 'row-labels';

      if (r.stale) {
        const stalePill = document.createElement('span');
        stalePill.className = 'pill pill-stale';
        stalePill.textContent = 'Stale';
        stalePill.title = 'Price may be out of date';
        labelsWrap.appendChild(stalePill);
      }

      const pills = buildRowPills(ticker, te, alerts, now);
      for (const pill of pills) {
        const span = document.createElement('span');
        span.className = `pill pill-${pill.tone}`;
        span.title = pill.title;
        if (pill.srPrefix) {
          const sr = document.createElement('span');
          sr.className = 'sr-only';
          sr.textContent = pill.srPrefix;
          span.appendChild(sr);
        }
        span.appendChild(document.createTextNode(pill.label));
        if (pill.srSuffix) {
          const sr = document.createElement('span');
          sr.className = 'sr-only';
          sr.textContent = pill.srSuffix;
          span.appendChild(sr);
        }
        labelsWrap.appendChild(span);
      }
      tdLabels.appendChild(labelsWrap);

      // Col 3: Quantity (R26)
      const tdQty = document.createElement('td');
      tdQty.className = 'num';
      tdQty.textContent = formatQuantity(r.quantity);

      // Col 4: Price (R14: 2 decimals, or "—")
      const tdPrice = document.createElement('td');
      tdPrice.className = 'num';
      tdPrice.textContent = r.price ? formatMoney(r.price, false) : '—';
      // R82: briefly flash the price green/red when it changes
      if (r.price) {
        const priceStr = r.price.toString();
        const prevStr = this.renderedPrices.get(ticker);
        if (prevStr !== undefined && prevStr !== priceStr) {
          const up = r.price.cmp(Decimal.from(prevStr)) > 0;
          tdPrice.classList.add(up ? 'price-flash-up' : 'price-flash-down');
        }
        this.renderedPrices.set(ticker, priceStr);
      }

      // Col 5: Value (R14: whole dollars, or "—")
      const tdValue = document.createElement('td');
      tdValue.className = 'num col-value'; // bold (D5)
      tdValue.textContent = r.value ? formatMoney(r.value, true) : '—';

      // Col 6: Gain (R28: percentage only, no cost text)
      const tdGain = document.createElement('td');
      tdGain.className = 'num';
      if (r.gainDelta) {
        const fmt = formatSignedPercent(r.gainDelta);
        tdGain.textContent = fmt.text;
        tdGain.classList.add(`num-${fmt.sign}`);
      } else {
        tdGain.textContent = '—';
        tdGain.classList.add('num-zero');
      }

      // Col 7: Weight (R14: 1 decimal unsigned)
      const tdWeight = document.createElement('td');
      tdWeight.className = 'num';
      tdWeight.textContent = r.weight ? formatWeight(r.weight) : '—';

      // Col 8: Day delta (last column per R13)
      const tdDay = document.createElement('td');
      tdDay.className = 'num';
      if (r.dayDelta) {
        const fmt = formatSignedPercent(r.dayDelta);
        tdDay.textContent = fmt.text;
        tdDay.classList.add(`num-${fmt.sign}`);
      } else {
        tdDay.textContent = '—';
        tdDay.classList.add('num-zero');
      }

      tr.append(tdTicker, tdLabels, tdQty, tdPrice, tdValue, tdGain, tdWeight, tdDay);
      tbody.appendChild(tr);

      // Expanded details + lots (R47, R56, R61, R65, R72–R74)
      if (expanded) {
        tbody.appendChild(this.buildDetailRow(ticker, te, alerts, heldSet, todayNy));

        const holdingDay = holdingDayDelta(r.quote);
        const holdingDayFmt = holdingDay ? formatSignedPercent(holdingDay) : null;

        r.holding.lots.forEach((lot, idx) => {
          tbody.appendChild(
            this.buildLotRow(lot, idx + 1, r.quote, totals.totalValue, holdingDayFmt),
          );
        });
      }
    }
  }

  private buildDetailRow(
    ticker: string,
    te: EventsCache['tickers'][string] | undefined,
    alerts: ActiveAlerts | undefined,
    heldSet: ReadonlySet<string>,
    todayNy: string,
  ): HTMLTableRowElement {
    const tr = document.createElement('tr');
    tr.className = 'detail-row';
    const td = document.createElement('td');
    td.colSpan = 8; // all columns, Labels included (R13)

    const block = document.createElement('div');
    block.className = 'detail-block';

    // Company/fund name
    if (te?.name) {
      const nameEl = document.createElement('div');
      nameEl.className = 'detail-company';
      nameEl.textContent = `${ticker} — ${te.name}`;
      block.appendChild(nameEl);
    }

    // Alerts
    if (alerts?.ath || alerts?.plateau) {
      const line = document.createElement('div');
      line.className = 'detail-line';
      const k = document.createElement('span');
      k.className = 'detail-key';
      k.textContent = 'Alerts';
      const vals: string[] = [];
      if (alerts.ath) vals.push('All-time high (above every cached close)');
      if (alerts.plateau) vals.push('Plateau (3-month change within ±3%)');
      const v = document.createElement('span');
      v.textContent = vals.join(' · ');
      line.append(k, v);
      block.appendChild(line);
    }

    // Earnings (R56)
    const nextE = getNextUpcomingEarnings(te?.earnings, todayNy, 92);
    {
      const line = document.createElement('div');
      line.className = 'detail-line';
      const k = document.createElement('span');
      k.className = 'detail-key';
      k.textContent = 'Earnings';
      const v = document.createElement('span');
      if (nextE) {
        const timing = formatEarningsHour(nextE.hour);
        v.textContent = `${formatIsoDateFull(nextE.date)}${timing ? ` (${timing})` : ''}`;
      } else {
        v.textContent = 'None scheduled in the next 3 months';
      }
      line.append(k, v);
      block.appendChild(line);
    }

    // Analysts line AFTER Earnings (R72, R73, R74, D17, E31)
    {
      const line = document.createElement('div');
      line.className = 'detail-line';
      const k = document.createElement('span');
      k.className = 'detail-key';
      k.textContent = 'Analysts';
      const vWrap = document.createElement('div');

      if (te?.isEtf) {
        vWrap.textContent = 'No analyst coverage';
      } else if (te?.analysts) {
        const distribution = buildAnalystDistribution(te.analysts.recommendations[0]);
        if (distribution) {
          vWrap.className = 'analyst-detail';
          const bars = document.createElement('ul');
          bars.className = 'analyst-bars';
          bars.setAttribute('aria-label', 'Analyst ratings');
          for (const bar of distribution.bars) {
            const row = document.createElement('li');
            const label = document.createElement('span');
            label.textContent = bar.label;
            const track = document.createElement('span');
            track.className = `analyst-track is-${bar.tone}`;
            track.setAttribute('aria-hidden', 'true');
            track.style.setProperty('--fill', `calc(100% * ${bar.count} / ${distribution.peak})`);
            const count = document.createElement('span');
            count.textContent = String(bar.count);
            row.append(label, track, count);
            bars.appendChild(row);
          }
          vWrap.appendChild(bars);
        }
        // R74: Latest reported quarter's EPS surprise only (no amounts!)
        const latestQ = te.analysts.earnings[0];
        if (latestQ) {
          const eps = computeEpsSurprise(latestQ);
          if (eps) {
            const eDiv = document.createElement('div');
            eDiv.textContent = eps.line;
            vWrap.appendChild(eDiv);
          }
        }
        if (vWrap.childElementCount === 0) {
          vWrap.textContent = 'No analyst coverage';
        }
      } else {
        vWrap.textContent = 'Loading…';
      }

      line.append(k, vWrap);
      block.appendChild(line);
    }

    // News + AI digest (R56, R65, R79)
    if (te?.news && te.news.length > 0) {
      const line = document.createElement('div');
      line.className = 'detail-line';
      const k = document.createElement('span');
      k.className = 'detail-key';
      k.textContent = 'News';

      const body = document.createElement('div');
      const digest = te.newsDigest;
      const digestByIdx = new Map<number, { sentiment: string; relevant: boolean }>();
      if (digest) {
        for (const it of digest.items) {
          digestByIdx.set(it.index, { sentiment: it.sentiment, relevant: it.relevant });
        }
        const sumRow = document.createElement('div');
        const pill = document.createElement('span');
        const tone =
          digest.sentiment === 'Positive'
            ? 'pos'
            : digest.sentiment === 'Negative'
              ? 'neg'
              : digest.sentiment === 'Mixed'
                ? 'amber'
                : 'neutral';
        pill.className = `pill pill-${tone}`;
        pill.textContent = digest.sentiment;
        sumRow.append(pill, document.createTextNode(' ' + digest.summary));
        body.appendChild(sumRow);
      }

      const ul = document.createElement('ul');
      ul.className = 'news-list';
      te.news.forEach((n, idx) => {
        const li = document.createElement('li');
        const itemDigest = digestByIdx.get(idx + 1);
        li.className = `news-item${itemDigest && !itemDigest.relevant ? ' is-irrelevant' : ''}`;

        if (itemDigest) {
          const dot = document.createElement('span');
          dot.className = `news-dot is-${itemDigest.sentiment}`;
          dot.title = `${itemDigest.sentiment}${itemDigest.relevant ? '' : ' (not directly about company)'}`;
          li.appendChild(dot);
        }

        if (n.url && /^https?:\/\//i.test(n.url)) {
          const a = document.createElement('a');
          a.className = 'news-link';
          a.href = n.url;
          a.target = '_blank';
          a.rel = 'noopener noreferrer';
          a.textContent = n.headline;
          li.appendChild(a);
        } else {
          const span = document.createElement('span');
          span.textContent = n.headline;
          li.appendChild(span);
        }

        const meta = document.createElement('span');
        meta.className = 'news-meta';
        const dStr = formatIsoDateMonthDay(toNewYorkDateString(n.datetime));
        meta.textContent = n.source ? `${n.source} · ${dStr}` : dStr;
        li.appendChild(meta);
        ul.appendChild(li);
      });

      body.appendChild(ul);
      line.append(k, body);
      block.appendChild(line);
    }

    // Peers (R60, R61, R63)
    {
      const eff = getEffectivePeers(ticker, heldSet, te, this.persisted.peerOverrides);
      const line = document.createElement('div');
      line.className = 'detail-line';
      const k = document.createElement('span');
      k.className = 'detail-key';
      k.textContent = eff.source === 'manual' ? 'Peers (manual)' : 'Peers';
      const v = document.createElement('span');

      if (eff.source === 'etf') {
        v.textContent = 'ETFs have no peers';
      } else if (eff.peers.length === 0) {
        v.textContent = 'None';
      } else {
        // R61: sort peers with next earnings date, soonest first
        const enriched = eff.peers.map((p) => {
          const pm = this.eventsCache.peers[p];
          const ne = getNextUpcomingEarnings(pm?.earnings, todayNy, 92);
          return { ticker: p, name: pm?.name ?? null, nextDate: ne?.date ?? null };
        });
        enriched.sort((a, b) => {
          if (a.nextDate && b.nextDate) return a.nextDate.localeCompare(b.nextDate);
          if (a.nextDate) return -1;
          if (b.nextDate) return 1;
          return a.ticker.localeCompare(b.ticker);
        });
        v.textContent = enriched
          .map((p) => {
            const nameBit = p.name ? ` (${p.name})` : '';
            const earnBit = p.nextDate ? ` · ${formatIsoDateMonthDay(p.nextDate)}` : '';
            return `${p.ticker}${nameBit}${earnBit}`;
          })
          .join(', ');
      }
      line.append(k, v);
      block.appendChild(line);
    }

    td.appendChild(block);
    tr.appendChild(td);
    return tr;
  }

  private buildLotRow(
    lot: Lot,
    lotNumber: number,
    quote: PersistedState['quotes'][string] | undefined,
    totalValue: Decimal,
    holdingDayFmt: { text: string; sign: 'pos' | 'neg' | 'zero' } | null,
  ): HTMLTableRowElement {
    const tr = document.createElement('tr');
    tr.className = 'lot-row';

    // Cols 1–2: Lot label + buyDate when set, across the Ticker and Labels columns (R47)
    const tdLabel = document.createElement('td');
    tdLabel.className = 'lot-label-cell';
    tdLabel.colSpan = 2;
    tdLabel.textContent = lot.buyDate
      ? `Lot ${lotNumber} · ${formatIsoDateFull(lot.buyDate)}`
      : `Lot ${lotNumber}`;

    // Col 3: Quantity
    const tdQty = document.createElement('td');
    tdQty.className = 'num';
    tdQty.textContent = formatQuantity(Decimal.from(lot.quantity));

    // Col 4: Price column shows ONLY costBasis amount (e.g. "$150.00") or "—", no label (R47, E13, E14)
    const tdCost = document.createElement('td');
    tdCost.className = 'num';
    tdCost.textContent = lot.costBasis ? formatMoney(Decimal.from(lot.costBasis), false) : '—';

    // Col 5: Lot Value (whole dollars)
    const lv = lotValue(lot, quote);
    const tdVal = document.createElement('td');
    tdVal.className = 'num';
    tdVal.textContent = lv ? formatMoney(lv, true) : '—';

    // Col 6: Lot GainDelta
    const lg = lotGainDelta(lot, quote);
    const tdGain = document.createElement('td');
    tdGain.className = 'num';
    if (lg) {
      const fmt = formatSignedPercent(lg);
      tdGain.textContent = fmt.text;
      tdGain.classList.add(`num-${fmt.sign}`);
    } else {
      tdGain.textContent = '—';
    }

    // Col 7: Lot Weight
    const lw = computeWeight(lv, totalValue);
    const tdWeight = document.createElement('td');
    tdWeight.className = 'num';
    tdWeight.textContent = lw ? formatWeight(lw) : '—';

    // Col 8: Holding's DayDelta (R47)
    const tdDay = document.createElement('td');
    tdDay.className = 'num';
    if (holdingDayFmt) {
      tdDay.textContent = holdingDayFmt.text;
      tdDay.classList.add(`num-${holdingDayFmt.sign}`);
    } else {
      tdDay.textContent = '—';
    }

    tr.append(tdLabel, tdQty, tdCost, tdVal, tdGain, tdWeight, tdDay);
    return tr;
  }

  private toggleRowExpanded(ticker: string): void {
    if (this.expandedRows.has(ticker)) {
      this.expandedRows.delete(ticker);
    } else {
      this.expandedRows.add(ticker);
    }
    this.renderTable();
  }

  // --- Chat Panel Rendering & Execution (R41-R45, R50-R53, R79, D11) ---

  private syncChatAvailability(): boolean {
    const hasKey = Boolean(this.persisted.settings.geminiKey);
    el('chat-no-key').hidden = hasKey;
    el('chat-active').hidden = !hasKey;
    el<HTMLButtonElement>('btn-chat-clear').hidden = !hasKey;
    return hasKey;
  }

  private renderChatPanel(scrollToBottom = false): void {
    if (!this.syncChatAvailability()) return;

    this.renderAttachmentPreviews();

    const msgContainer = el('chat-messages');
    const prevScrollTop = msgContainer.scrollTop;
    const prevScrollHeight = msgContainer.scrollHeight;
    const prevClientHeight = msgContainer.clientHeight;
    msgContainer.innerHTML = '';

    for (const turn of this.chatTurns) {
      const turnEl = document.createElement('div');
      turnEl.className = 'chat-turn';

      // User question + image thumbnails (R53)
      const userBubble = document.createElement('div');
      userBubble.className = 'chat-user-bubble';
      userBubble.textContent = turn.question;

      if (turn.attachments.length > 0) {
        const thumbs = document.createElement('div');
        thumbs.className = 'chat-user-thumbs';
        for (const att of turn.attachments) {
          const img = document.createElement('img');
          img.className = 'chat-thumb';
          img.src = att.dataUrl;
          img.alt = att.name;
          thumbs.appendChild(img);
        }
        userBubble.appendChild(thumbs);
      }
      turnEl.appendChild(userBubble);

      // Tool usage badges (R52)
      if (turn.toolsUsed.length > 0) {
        const toolsRow = document.createElement('div');
        toolsRow.className = 'chat-tools-row';
        for (const badge of turn.toolsUsed) {
          const b = document.createElement('span');
          b.className = 'tool-badge';
          b.textContent = badge.label;
          toolsRow.appendChild(b);
        }
        turnEl.appendChild(toolsRow);
      }

      // Write confirmation cards (R51)
      for (const card of turn.writeCards) {
        turnEl.appendChild(this.buildWriteCardElement(card));
      }

      // Pending indicator
      if (turn.pending) {
        const waitingCard = turn.writeCards.some((c) => c.status === 'pending');
        const p = document.createElement('div');
        p.className = 'chat-thinking';
        p.textContent = waitingCard ? 'Waiting for your confirmation…' : 'Thinking…';
        turnEl.appendChild(p);
      }

      // Assistant answer (R43, R45, R79, D11)
      if (turn.answer) {
        const ansBubble = document.createElement('div');
        ansBubble.className = 'chat-assistant-bubble';

        const mdDiv = document.createElement('div');
        mdDiv.className = 'chat-md';
        mdDiv.innerHTML = renderMarkdown(turn.answer);
        ansBubble.appendChild(mdDiv);

        // D11 & R79: Google Search Suggestions widget in a sandboxed frame WITHOUT scripts
        if (turn.searchEntryPointHtml) {
          const frame = document.createElement('iframe');
          frame.className = 'search-suggestions-frame';
          frame.title = 'Google Search Suggestions';
          frame.setAttribute('sandbox', 'allow-popups allow-popups-to-escape-sandbox');
          frame.srcdoc = turn.searchEntryPointHtml;
          ansBubble.appendChild(frame);
        }

        const label = document.createElement('div');
        label.className = 'ai-disclaimer';
        label.textContent = 'AI-generated — may be wrong';
        ansBubble.appendChild(label);

        turnEl.appendChild(ansBubble);
      }

      // Error with Retry button (R44)
      if (turn.error) {
        const errBox = document.createElement('div');
        errBox.className = 'chat-error-box';
        errBox.setAttribute('role', 'alert');
        const msg = document.createElement('span');
        msg.textContent = turn.error;
        const retryBtn = document.createElement('button');
        retryBtn.type = 'button';
        retryBtn.className = 'btn btn-secondary btn-sm';
        retryBtn.textContent = 'Retry';
        retryBtn.disabled = this.chatInFlight;
        retryBtn.addEventListener('click', () => {
          void this.retryChatTurn(turn);
        });
        errBox.append(msg, retryBtn);
        turnEl.appendChild(errBox);
      }

      msgContainer.appendChild(turnEl);
    }

    el<HTMLButtonElement>('btn-chat-send').disabled = this.chatInFlight;
    msgContainer.scrollTop = computeChatScrollTop({
      prevScrollTop,
      prevScrollHeight,
      prevClientHeight,
      nextScrollHeight: msgContainer.scrollHeight,
      forceBottom: scrollToBottom,
    });
  }

  private buildWriteCardElement(card: PendingWriteCard): HTMLElement {
    const div = document.createElement('div');
    div.className = 'write-card';

    const desc = document.createElement('span');
    desc.className = 'write-card-desc';
    desc.textContent = card.description;
    div.appendChild(desc);

    if (card.status === 'pending') {
      const actions = document.createElement('div');
      actions.className = 'write-card-actions';

      const applyBtn = document.createElement('button');
      applyBtn.type = 'button';
      applyBtn.className = 'btn btn-primary btn-sm';
      applyBtn.textContent = 'Apply';
      applyBtn.addEventListener('click', () => {
        applyBtn.disabled = true;
        cancelBtn.disabled = true;
        void this.resolveWriteCard(card, true);
      });

      const cancelBtn = document.createElement('button');
      cancelBtn.type = 'button';
      cancelBtn.className = 'btn btn-secondary btn-sm';
      cancelBtn.textContent = 'Cancel';
      cancelBtn.addEventListener('click', () => {
        applyBtn.disabled = true;
        cancelBtn.disabled = true;
        void this.resolveWriteCard(card, false);
      });

      actions.append(applyBtn, cancelBtn);
      div.appendChild(actions);
    } else {
      const status = document.createElement('span');
      status.className = `write-card-status is-${card.status}`;
      status.textContent =
        card.status === 'applied'
          ? 'Applied'
          : card.status === 'cancelled'
            ? 'Cancelled'
            : card.errorMessage || 'Error';
      div.appendChild(status);
    }

    return div;
  }

  private async resolveWriteCard(card: PendingWriteCard, apply: boolean): Promise<void> {
    const resolver = this.pendingCardResolvers.get(card.id);
    if (!resolver) return;
    this.pendingCardResolvers.delete(card.id);

    if (!apply) {
      card.status = 'cancelled';
      this.renderChatPanel();
      resolver({ status: 'cancelled' });
      return;
    }

    const res = await this.executeApprovedWrite(card);
    if (res.status === 'applied') {
      card.status = 'applied';
    } else {
      card.status = 'error';
      card.errorMessage = res.error;
    }
    this.renderAll();
    this.renderChatPanel();
    resolver(res);
  }

  /**
   * Executes a user-confirmed write action using the exact same validation and effects as the UI (R51).
   */
  private async executeApprovedWrite(card: PendingWriteCard): Promise<WriteConfirmationResult> {
    const args = card.args;
    switch (card.tool) {
      case 'add_lot': {
        const ticker = String(args.ticker);
        const lot: Lot = {
          quantity: String(args.quantity),
          costBasis: (args.costBasis as string | null) ?? null,
          buyDate: (args.buyDate as string | null) ?? null,
        };
        // R19: Verify ticker via PriceSource and store first quote
        const apiKey = this.persisted.settings.finnhubKey;
        if (!apiKey) {
          return { status: 'error', error: MESSAGES.verifyFailed(ticker) };
        }
        const quoteRes = await fetchQuote(ticker, apiKey);
        if (quoteRes.status === 'unknown') {
          return { status: 'error', error: MESSAGES.unknownTicker(ticker) };
        }
        if (quoteRes.status === 'error') {
          return { status: 'error', error: MESSAGES.verifyFailed(ticker) };
        }
        this.persisted.holdings = addLotToHoldings(this.persisted.holdings, ticker, lot);
        this.persisted.quotes[ticker] = quoteRes.quote;
        this.failed.delete(ticker);
        this.persistState();
        void this.syncHistory(false);
        void this.syncEvents();
        return { status: 'applied' };
      }

      case 'update_lot': {
        const ticker = String(args.ticker);
        const lotNum = Number(args.lot);
        const updatedLot = args.updatedLot as Lot;
        const next = updateLotInHoldings(this.persisted.holdings, ticker, lotNum, updatedLot);
        if (!next) {
          return { status: 'error', error: `Could not find ${ticker} lot ${lotNum}.` };
        }
        this.persisted.holdings = next;
        this.persistState();
        return { status: 'applied' };
      }

      case 'remove_lot': {
        const ticker = String(args.ticker);
        const lotNum = Number(args.lot);
        const res = removeLotFromHoldings(this.persisted.holdings, ticker, lotNum);
        if (!res) {
          return { status: 'error', error: `Could not find ${ticker} lot ${lotNum}.` };
        }
        this.persisted.holdings = res.holdings;
        if (res.removedHolding) {
          await this.cleanupRemovedTicker(ticker);
        }
        this.persistState();
        return { status: 'applied' };
      }

      case 'remove_holding': {
        const ticker = String(args.ticker);
        const next = removeHoldingFromList(this.persisted.holdings, ticker);
        if (!next) {
          return { status: 'error', error: `${ticker} is not currently held.` };
        }
        this.persisted.holdings = next;
        await this.cleanupRemovedTicker(ticker);
        this.persistState();
        return { status: 'applied' };
      }

      case 'set_peers': {
        const ticker = String(args.ticker);
        if (!this.persisted.holdings.some((h) => h.ticker === ticker)) {
          return { status: 'error', error: `${ticker} is not currently held.` };
        }
        const peers = args.peers as string[];
        if (peers.length === 0) {
          delete this.persisted.peerOverrides[ticker];
        } else {
          this.persisted.peerOverrides[ticker] = peers;
        }
        this.eventsCache = pruneEventsCache(
          this.eventsCache,
          this.persisted.holdings,
          this.persisted.peerOverrides,
        );
        this.persistState();
        this.persistEvents();
        void this.syncEvents();
        return { status: 'applied' };
      }

      case 'sell_lot': {
        // R91: the sale copies the lot's cost basis and buy date; the lot shrinks or goes
        const ticker = String(args.ticker);
        const lotNum = Number(args.lot);
        const res = sellLotFromHoldings(
          this.persisted.holdings,
          ticker,
          lotNum,
          String(args.quantity),
          String(args.sellPrice),
          String(args.sellDate),
          newSaleId(),
        );
        if (!res) {
          return { status: 'error', error: `Could not sell ${ticker} lot ${lotNum}.` };
        }
        this.persisted.holdings = res.holdings;
        this.persisted.sales = [...this.persisted.sales, res.sale];
        if (res.removedHolding) {
          await this.cleanupRemovedTicker(ticker);
        }
        this.persistState();
        return { status: 'applied' };
      }

      case 'record_sale': {
        const sale: Sale = {
          id: newSaleId(),
          ticker: String(args.ticker),
          quantity: String(args.quantity),
          costBasis: (args.costBasis as string | null) ?? null,
          buyDate: (args.buyDate as string | null) ?? null,
          sellPrice: String(args.sellPrice),
          sellDate: String(args.sellDate),
        };
        this.persisted.sales = [...this.persisted.sales, sale];
        this.persistState();
        return { status: 'applied' };
      }

      case 'update_sale': {
        const id = String(args.id);
        const updated = args.updatedSale as Sale;
        if (!this.persisted.sales.some((s) => s.id === id)) {
          return { status: 'error', error: 'Could not find that sale.' };
        }
        this.persisted.sales = this.persisted.sales.map((s) => (s.id === id ? { ...updated, id } : s));
        this.persistState();
        return { status: 'applied' };
      }

      case 'remove_sale': {
        const id = String(args.id);
        if (!this.persisted.sales.some((s) => s.id === id)) {
          return { status: 'error', error: 'Could not find that sale.' };
        }
        this.persisted.sales = this.persisted.sales.filter((s) => s.id !== id);
        this.persistState();
        return { status: 'applied' };
      }

      case 'remember_instruction': {
        // R96: appended; the agent sees the list with every question
        this.persisted.instructions = [...this.persisted.instructions, String(args.instruction)];
        this.persistState();
        this.renderInstructionsList();
        return { status: 'applied' };
      }

      case 'forget_instruction': {
        const text = String(args.instruction);
        if (!this.persisted.instructions.includes(text)) {
          return { status: 'error', error: 'Could not find that instruction.' };
        }
        this.forgetInstruction(text);
        return { status: 'applied' };
      }

      case 'add_reminder': {
        const r: Reminder = {
          id: newReminderId(),
          text: String(args.text),
          date: String(args.date),
          repeat: args.repeat as Reminder['repeat'],
          ticker: (args.ticker as string | null) ?? null,
        };
        this.persisted.reminders = [...this.persisted.reminders, r];
        this.persistState();
        this.renderUpcomingStrip();
        return { status: 'applied' };
      }

      case 'update_reminder': {
        const id = String(args.id);
        const updated = args.updatedReminder as Reminder;
        if (!this.persisted.reminders.some((r) => r.id === id)) {
          return { status: 'error', error: 'Could not find that reminder.' };
        }
        this.persisted.reminders = this.persisted.reminders.map((r) => (r.id === id ? { ...updated, id } : r));
        this.persistState();
        this.renderUpcomingStrip();
        return { status: 'applied' };
      }

      case 'remove_reminder': {
        const id = String(args.id);
        if (!this.persisted.reminders.some((r) => r.id === id)) {
          return { status: 'error', error: 'Could not find that reminder.' };
        }
        this.persisted.reminders = this.persisted.reminders.filter((r) => r.id !== id);
        this.persistState();
        this.renderUpcomingStrip();
        return { status: 'applied' };
      }
    }
  }

  private forgetInstruction(text: string): void {
    this.persisted.instructions = this.persisted.instructions.filter((i) => i !== text);
    this.persistState();
    this.renderInstructionsList();
  }

  /** Settings > Advisor memory (R97): the remembered instructions, each with a Forget button. */
  private renderInstructionsList(): void {
    const list = el('instructions-list');
    const empty = el('instructions-empty');
    list.innerHTML = '';
    const items = this.persisted.instructions;
    empty.hidden = items.length > 0;
    items.forEach((text, i) => {
      const li = document.createElement('li');
      li.className = 'instruction-item';
      const num = document.createElement('span');
      num.className = 'instruction-num';
      num.textContent = `${i + 1}.`;
      const body = document.createElement('span');
      body.className = 'instruction-text';
      body.textContent = text;
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'btn btn-secondary btn-sm';
      btn.textContent = 'Forget';
      btn.setAttribute('aria-label', `Forget instruction ${i + 1}: ${text}`);
      btn.addEventListener('click', () => this.forgetInstruction(text));
      li.append(num, body, btn);
      list.appendChild(li);
    });
  }

  private async cleanupRemovedTicker(ticker: string): Promise<void> {
    delete this.persisted.quotes[ticker];
    delete this.persisted.peerOverrides[ticker];
    this.failed.delete(ticker);
    this.expandedRows.delete(ticker);
    delete this.historyByTicker[ticker];
    if (this.chartTicker === ticker) this.chartTicker = null;
    await this.historyStore.deleteTicker(ticker);
    this.eventsCache = pruneEventsCache(
      this.eventsCache,
      this.persisted.holdings,
      this.persisted.peerOverrides,
    );
    this.persistEvents();
  }

  private buildAgentContext(): AgentContextSnapshot {
    const permission =
      typeof Notification !== 'undefined' ? Notification.permission : 'unsupported';
    return {
      holdings: this.persisted.holdings,
      sales: this.persisted.sales,
      instructions: this.persisted.instructions,
      reminders: this.persisted.reminders,
      quotes: this.persisted.quotes,
      failed: this.failed,
      settings: this.persisted.settings,
      peerOverrides: this.persisted.peerOverrides,
      eventsCache: this.eventsCache,
      historyByTicker: this.historyByTicker,
      notificationPermission: permission,
      fedFunds: this.fedFunds, // R50, R83, R84
      fedFundsFailed: this.fedFundsFailed,
      now: Date.now(),
    };
  }

  private async submitChatQuestion(question: string, attachments: ChatAttachment[]): Promise<void> {
    if (this.chatInFlight) return;
    const trimmed = question.trim();
    if (!trimmed && attachments.length === 0) return;

    const turn: ChatTurn = {
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      question: trimmed || '(Attached image)',
      attachments: [...attachments],
      toolsUsed: [],
      writeCards: [],
      pending: true,
    };
    this.chatTurns.push(turn);
    await this.executeChatTurn(turn, true);
  }

  private async retryChatTurn(turn: ChatTurn): Promise<void> {
    if (this.chatInFlight) return;
    turn.error = undefined;
    turn.toolsUsed = [];
    turn.writeCards = [];
    turn.pending = true;
    await this.executeChatTurn(turn, false);
  }

  private async executeChatTurn(turn: ChatTurn, scrollToBottom = false): Promise<void> {
    this.chatInFlight = true;
    this.chatAbort = new AbortController();
    const signal = this.chatAbort.signal;
    this.renderChatPanel(scrollToBottom);

    try {
      if (this.systemPrompt === null) {
        this.systemPrompt = await loadSystemPrompt();
      }

      const result = await runChatTurn({
        question: turn.question,
        attachments: turn.attachments,
        history: this.chatHistory,
        apiKey: this.persisted.settings.geminiKey,
        model: this.persisted.settings.geminiModel,
        systemPrompt: this.systemPrompt,
        getContext: () => this.buildAgentContext(),
        onToolUsed: (badge) => {
          turn.toolsUsed.push(badge);
          this.renderChatPanel();
        },
        onRequestWriteConfirmation: (action: Extract<PreparedWriteAction, { ok: true }>) => {
          const card: PendingWriteCard = {
            id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
            tool: action.tool,
            args: action.normalizedArgs,
            description: action.description,
            status: 'pending',
          };
          turn.writeCards.push(card);
          this.renderChatPanel();
          return new Promise<WriteConfirmationResult>((resolve) => {
            this.pendingCardResolvers.set(card.id, resolve);
          });
        },
        signal,
      });

      this.chatHistory = result.nextHistory;
      turn.answer = result.answer;
      turn.searchEntryPointHtml = result.searchEntryPointHtml;
    } catch (err) {
      if (err instanceof Error && err.name === 'AbortError') {
        return;
      }
      turn.error = err instanceof Error ? err.message : 'Request failed.';
    } finally {
      turn.pending = false;
      this.chatInFlight = false;
      this.chatAbort = null;
      this.renderChatPanel();
    }
  }

  private clearChat(): void {
    // R51: Clear cancels any pending confirmation cards
    for (const [cardId, resolve] of this.pendingCardResolvers.entries()) {
      resolve({ status: 'cancelled' });
      this.pendingCardResolvers.delete(cardId);
    }
    this.chatAbort?.abort();
    this.chatAbort = null;
    this.chatInFlight = false;
    this.chatTurns = [];
    this.chatHistory = [];
    this.pendingAttachments = [];
    this.renderChatPanel();
  }

  private renderAttachmentPreviews(): void {
    const bar = el('chat-attachments-bar');
    const list = el('chat-previews');
    list.innerHTML = '';
    bar.hidden = this.pendingAttachments.length === 0;

    for (const att of this.pendingAttachments) {
      const wrap = document.createElement('div');
      wrap.className = 'preview-item';
      const img = document.createElement('img');
      img.className = 'chat-thumb';
      img.src = att.dataUrl;
      img.alt = att.name;
      const rm = document.createElement('button');
      rm.type = 'button';
      rm.className = 'preview-remove';
      rm.setAttribute('aria-label', `Remove ${att.name}`);
      rm.textContent = '×';
      rm.addEventListener('click', () => {
        this.pendingAttachments = this.pendingAttachments.filter((a) => a.id !== att.id);
        this.renderAttachmentPreviews();
      });
      wrap.append(img, rm);
      list.appendChild(wrap);
    }
  }

  private async handleImageFiles(files: Iterable<File>): Promise<void> {
    const errEl = el('chat-attach-error');
    errEl.hidden = true;
    errEl.textContent = '';

    for (const file of files) {
      if (this.pendingAttachments.length >= MAX_IMAGE_ATTACHMENTS) {
        errEl.textContent = `You can attach at most ${MAX_IMAGE_ATTACHMENTS} images per question.`;
        errEl.hidden = false;
        break;
      }
      if (!ALLOWED_IMAGE_MIMES.has(file.type as ChatAttachment['mimeType'])) {
        errEl.textContent = 'Only PNG, JPEG, and WebP images can be attached.';
        errEl.hidden = false;
        continue;
      }
      try {
        const att = await prepareImageAttachment(file);
        this.pendingAttachments.push(att);
      } catch (e) {
        errEl.textContent = e instanceof Error ? e.message : 'Could not attach image.';
        errEl.hidden = false;
      }
    }
    this.renderAttachmentPreviews();
  }

  // --- Add Modal (R1, R2, R3, R19, R30, R31, R46) ---

  private openAddModal(): void {
    this.resetAddForm();
    el<HTMLInputElement>('add-date').max = toNewYorkDateString(Date.now());
    const dialog = el<HTMLDialogElement>('add-dialog');
    dialog.showModal();
    el<HTMLInputElement>('add-ticker').focus();
  }

  private resetAddForm(): void {
    el<HTMLFormElement>('add-form').reset();
    for (const id of ['err-add-ticker', 'err-add-quantity', 'err-add-cost', 'err-add-date', 'err-add-general']) {
      const p = el(id);
      p.textContent = '';
      p.hidden = true;
    }
    const submitBtn = el<HTMLButtonElement>('btn-add-submit');
    submitBtn.disabled = false;
    submitBtn.textContent = 'Add';
  }

  private closeAddModal(): void {
    const dialog = el<HTMLDialogElement>('add-dialog');
    if (dialog.open) dialog.close();
    this.resetAddForm();
  }

  private async handleAddSubmit(e: SubmitEvent): Promise<void> {
    e.preventDefault();
    const showErr = (id: string, msg: string | undefined) => {
      const node = el(id);
      node.textContent = msg ?? '';
      node.hidden = !msg;
    };

    showErr('err-add-general', undefined);

    const tickerRaw = el<HTMLInputElement>('add-ticker').value;
    const qtyRaw = el<HTMLInputElement>('add-quantity').value;
    const costRaw = el<HTMLInputElement>('add-cost').value;
    const dateRaw = el<HTMLInputElement>('add-date').value;

    const tickerRes = validateTicker(tickerRaw);
    const lotRes = validateLotInputs(qtyRaw, costRaw, dateRaw, toNewYorkDateString(Date.now()));

    showErr('err-add-ticker', tickerRes.ok ? undefined : tickerRes.error);
    showErr('err-add-quantity', lotRes.ok ? undefined : lotRes.errors.quantity);
    showErr('err-add-cost', lotRes.ok ? undefined : lotRes.errors.costBasis);
    showErr('err-add-date', lotRes.ok ? undefined : lotRes.errors.buyDate);

    if (!tickerRes.ok || !lotRes.ok) return;

    const ticker = tickerRes.value;
    const apiKey = this.persisted.settings.finnhubKey;
    if (!apiKey) {
      // R19 & R22: Add blocked without Finnhub key
      showErr('err-add-general', MESSAGES.verifyFailed(ticker));
      return;
    }

    const submitBtn = el<HTMLButtonElement>('btn-add-submit');
    submitBtn.disabled = true;
    submitBtn.textContent = 'Verifying…';

    try {
      const quoteRes = await fetchQuote(ticker, apiKey);
      if (quoteRes.status === 'unknown') {
        showErr('err-add-ticker', MESSAGES.unknownTicker(ticker));
        return;
      }
      if (quoteRes.status === 'error') {
        showErr('err-add-general', MESSAGES.verifyFailed(ticker));
        return;
      }

      // R19 & R46: store returned quote and add holding/lot
      this.persisted.holdings = addLotToHoldings(this.persisted.holdings, ticker, lotRes.lot);
      this.persisted.quotes[ticker] = quoteRes.quote;
      this.failed.delete(ticker);
      this.persistState();
      this.closeAddModal();
      this.renderAll();

      void this.syncHistory(false);
      void this.syncEvents();
    } finally {
      submitBtn.disabled = false;
      submitBtn.textContent = 'Add';
    }
  }

  // --- Settings & Backup/Restore Modal (R22, R41, R57, R69, R71, R78) ---

  private openSettingsModal(triggerImportPicker = false): void {
    const s = this.persisted.settings;
    el<HTMLInputElement>('set-finnhub').value = s.finnhubKey;
    el<HTMLInputElement>('set-twelvedata').value = s.twelveDataKey;
    el<HTMLInputElement>('set-alpaca-key-id').value = s.alpacaKeyId;
    el<HTMLInputElement>('set-alpaca-secret').value = s.alpacaSecretKey;
    el<HTMLInputElement>('set-gemini').value = s.geminiKey;
    el<HTMLInputElement>('set-gemini-model').value = s.geminiModel;
    el<HTMLInputElement>('set-notify').checked = s.notify;
    this.updateNotifyPermissionNote();
    this.renderInstructionsList();
    this.clearImportUi();

    const dialog = el<HTMLDialogElement>('settings-dialog');
    dialog.showModal();
    if (triggerImportPicker) {
      el<HTMLInputElement>('import-file-input').click();
    } else {
      el<HTMLInputElement>('set-finnhub').focus();
    }
  }

  private closeSettingsModal(): void {
    const dialog = el<HTMLDialogElement>('settings-dialog');
    if (dialog.open) dialog.close();
    this.clearImportUi();
  }

  private updateNotifyPermissionNote(): void {
    const note = el('notify-permission-note');
    if (typeof Notification === 'undefined') {
      note.textContent = 'Browser notifications are not supported in this browser.';
    } else if (Notification.permission === 'granted') {
      note.textContent = 'Browser permission: granted.';
    } else if (Notification.permission === 'denied') {
      note.textContent = 'Browser permission: blocked in browser settings.';
    } else {
      note.textContent = 'Browser permission will be requested when enabled.';
    }
  }

  private async handleSettingsSave(e: SubmitEvent): Promise<void> {
    e.preventDefault();
    const prev = { ...this.persisted.settings };
    const nextFinnhub = el<HTMLInputElement>('set-finnhub').value.trim();
    const nextTwelve = el<HTMLInputElement>('set-twelvedata').value.trim();
    const keyField = el<HTMLInputElement>('set-alpaca-key-id');
    const secretField = el<HTMLInputElement>('set-alpaca-secret');
    const alpacaKeyId = keyField.value.trim();
    const alpacaSecretKey = secretField.value.trim();
    if (Boolean(alpacaKeyId) !== Boolean(alpacaSecretKey)) {
      const missing = alpacaKeyId ? secretField : keyField;
      missing.setCustomValidity('Enter both Alpaca keys or clear both fields.');
      missing.reportValidity();
      missing.setCustomValidity('');
      return;
    }
    const nextGemini = el<HTMLInputElement>('set-gemini').value.trim();
    const nextModel = el<HTMLInputElement>('set-gemini-model').value.trim() || DEFAULT_GEMINI_MODEL;
    const nextNotify = el<HTMLInputElement>('set-notify').checked;

    if (nextNotify && typeof Notification !== 'undefined' && Notification.permission === 'default') {
      try {
        await Notification.requestPermission();
      } catch {
        // ignore
      }
    }

    this.persisted.settings = {
      finnhubKey: nextFinnhub,
      twelveDataKey: nextTwelve,
      alpacaKeyId,
      alpacaSecretKey,
      geminiKey: nextGemini,
      geminiModel: nextModel,
      notify: nextNotify,
    };
    this.persistState();
    this.closeSettingsModal();
    this.renderAll();

    // R78: Clear failure waits & refetch right away when keys/model change
    if (nextFinnhub !== prev.finnhubKey) {
      clearFinnhubFailureWaits(this.eventsCache);
      this.persistEvents();
      if (nextFinnhub) {
        void this.refreshQuotes(false);
        void this.syncEvents();
      }
    }
    if (nextGemini !== prev.geminiKey || nextModel !== prev.geminiModel) {
      clearGeminiFailureWaits(this.eventsCache);
      this.persistEvents();
      if (nextGemini) {
        void this.syncDigestOnly();
      }
    }
    if (nextTwelve !== prev.twelveDataKey) {
      this.historyErrorFailed = [];
      if (nextTwelve) {
        void this.syncHistory(true);
      }
    }
  }

  private handleExportPortfolio(): void {
    const now = Date.now();
    const data = buildExportFile(
      this.persisted.holdings,
      this.persisted.peerOverrides,
      now,
      this.persisted.sales,
      this.persisted.instructions,
      this.persisted.reminders,
    );
    const blob = new Blob([JSON.stringify(data, null, 2) + '\n'], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = exportFilename(now);
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  }

  private clearImportUi(): void {
    this.pendingImport = null;
    const err = el('import-error');
    err.textContent = '';
    err.hidden = true;
    el('import-confirm').hidden = true;
    el<HTMLInputElement>('import-file-input').value = '';
  }

  private async handleImportFileSelected(file: File): Promise<void> {
    this.clearImportUi();
    let text: string;
    try {
      text = await file.text();
    } catch {
      const err = el('import-error');
      err.textContent = 'Could not read the selected file.';
      err.hidden = false;
      return;
    }

    const res = validateAndParseImport(text, toNewYorkDateString(Date.now()));
    if (!res.ok) {
      const err = el('import-error');
      err.textContent = res.error;
      err.hidden = false;
      return;
    }

    this.pendingImport = { fileName: file.name, parsed: res.value };
    const curCount = this.persisted.holdings.length;
    const nextCount = res.value.holdings.length;
    const curWord = curCount === 1 ? 'holding' : 'holdings';
    const nextWord = nextCount === 1 ? 'holding' : 'holdings';
    const curSales = this.persisted.sales.length;
    const nextSales = res.value.sales.length;
    const salesWord = (n: number): string => (n === 1 ? 'sale' : 'sales');
    // R71: sales are mentioned only when either side has any
    const withSales = curSales > 0 || nextSales > 0;
    const curText = withSales ? `${curCount} ${curWord} and ${curSales} ${salesWord(curSales)}` : `${curCount} ${curWord}`;
    const nextText = withSales
      ? `${nextCount} ${nextWord} and ${nextSales} ${salesWord(nextSales)}`
      : `${nextCount} ${nextWord}`;
    el('import-confirm-text').textContent = `Replace your ${curText} with the ${nextText} in ${file.name}?`;
    el('import-confirm').hidden = false;
  }

  private async applyPendingImport(): Promise<void> {
    if (!this.pendingImport) return;
    const { parsed } = this.pendingImport;
    const nextTickers = new Set(parsed.holdings.map((h) => h.ticker));
    const removedTickers = this.persisted.holdings
      .map((h) => h.ticker)
      .filter((t) => !nextTickers.has(t));

    // Clean up tickers no longer held (R71 -> R5)
    for (const t of removedTickers) {
      delete this.persisted.quotes[t];
      this.failed.delete(t);
      this.expandedRows.delete(t);
      delete this.historyByTicker[t];
      if (this.chartTicker === t) this.chartTicker = null;
      await this.historyStore.deleteTicker(t);
    }

    this.persisted.holdings = parsed.holdings;
    this.persisted.peerOverrides = parsed.peerOverrides;
    this.persisted.sales = parsed.sales.map((s, i) => ({ id: newSaleId(Date.now() + i), ...s }));
    this.persisted.instructions = parsed.instructions;
    this.persisted.reminders = parsed.reminders.map((r, i) => ({ id: newReminderId(Date.now() + i), ...r }));
    this.salesYearChoice = null;
    this.eventsCache = pruneEventsCache(
      this.eventsCache,
      this.persisted.holdings,
      this.persisted.peerOverrides,
    );
    this.refreshError = null;
    this.historyErrorFailed = [];

    this.persistState();
    this.persistEvents();
    this.closeSettingsModal();
    this.renderAll();

    // Load quotes, history, and events for imported holdings (R71)
    if (this.persisted.settings.finnhubKey && this.persisted.holdings.length > 0) {
      void this.refreshQuotes(true);
    }
    void this.syncHistory(false);
    void this.syncEvents();
  }

  // --- UI Event Wiring ---

  private bindUiEvents(): void {
    el('btn-refresh').addEventListener('click', () => void this.refreshQuotes(true));
    el('btn-empty-add').addEventListener('click', () => this.openAddModal());
    el('btn-empty-import').addEventListener('click', () => this.openSettingsModal(true));
    el('btn-settings').addEventListener('click', () => this.openSettingsModal(false));
    el('btn-chat-open-settings').addEventListener('click', () => this.openSettingsModal(false));

    // Sortable table headers (R16, R27)
    document.querySelectorAll<HTMLTableCellElement>('th[data-sort]').forEach((th) => {
      const btn = th.querySelector('button');
      const col = th.dataset.sort as SortColumn;
      btn?.addEventListener('click', () => {
        this.sort = nextSortState(this.sort, col);
        this.renderTable();
        this.renderChart(); // R64: ticker selector matches table order
      });
    });

    // Add modal events (R31)
    const addDialog = el<HTMLDialogElement>('add-dialog');
    el('add-form').addEventListener('submit', (e) => void this.handleAddSubmit(e as SubmitEvent));
    el('btn-add-cancel').addEventListener('click', () => this.closeAddModal());
    el('btn-add-close').addEventListener('click', () => this.closeAddModal());
    addDialog.addEventListener('cancel', () => this.resetAddForm());

    // Settings modal events
    const settingsDialog = el<HTMLDialogElement>('settings-dialog');
    el('settings-form').addEventListener('submit', (e) => void this.handleSettingsSave(e as SubmitEvent));
    el('btn-settings-cancel').addEventListener('click', () => this.closeSettingsModal());
    el('btn-settings-close').addEventListener('click', () => this.closeSettingsModal());
    settingsDialog.addEventListener('cancel', () => this.clearImportUi());
    el('set-notify').addEventListener('change', () => this.updateNotifyPermissionNote());

    // Export & Import (R69, R71)
    el('btn-export').addEventListener('click', () => this.handleExportPortfolio());
    el('btn-import').addEventListener('click', () => el<HTMLInputElement>('import-file-input').click());
    el<HTMLInputElement>('import-file-input').addEventListener('change', (e) => {
      const input = e.currentTarget as HTMLInputElement;
      const file = input.files?.[0];
      if (file) void this.handleImportFileSelected(file);
    });
    el('btn-import-apply').addEventListener('click', () => void this.applyPendingImport());
    el('btn-import-cancel').addEventListener('click', () => this.clearImportUi());

    // Chat events (R41, R44, R53)
    el('btn-chat-clear').addEventListener('click', () => this.clearChat());
    const chatInput = el<HTMLTextAreaElement>('chat-input');
    // The composer starts one line tall, centered with its buttons, and grows with its text.
    const autoGrow = (): void => {
      chatInput.style.height = 'auto';
      chatInput.style.height = `${Math.min(chatInput.scrollHeight, 140)}px`;
    };
    chatInput.addEventListener('input', autoGrow);
    el('chat-form').addEventListener('submit', (e) => {
      e.preventDefault();
      const q = chatInput.value;
      const atts = [...this.pendingAttachments];
      if (!q.trim() && atts.length === 0) return;
      chatInput.value = '';
      autoGrow();
      this.pendingAttachments = [];
      void this.submitChatQuestion(q, atts);
    });
    chatInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        el<HTMLFormElement>('chat-form').requestSubmit();
      }
    });

    // Image attachments: button, paste, drag-and-drop (R53)
    const fileInput = el<HTMLInputElement>('chat-file-input');
    el('btn-chat-attach').addEventListener('click', () => fileInput.click());
    fileInput.addEventListener('change', () => {
      if (fileInput.files && fileInput.files.length > 0) {
        void this.handleImageFiles(Array.from(fileInput.files));
        fileInput.value = '';
      }
    });
    chatInput.addEventListener('paste', (e) => {
      const items = e.clipboardData?.items;
      if (!items) return;
      const imgFiles: File[] = [];
      for (const item of Array.from(items)) {
        if (item.kind === 'file' && item.type.startsWith('image/')) {
          const f = item.getAsFile();
          if (f) imgFiles.push(f);
        }
      }
      if (imgFiles.length > 0) {
        e.preventDefault();
        void this.handleImageFiles(imgFiles);
      }
    });
    const dropzone = el('chat-dropzone');
    dropzone.addEventListener('dragover', (e) => {
      e.preventDefault();
      dropzone.classList.add('is-dragover');
    });
    dropzone.addEventListener('dragleave', () => {
      dropzone.classList.remove('is-dragover');
    });
    dropzone.addEventListener('drop', (e) => {
      e.preventDefault();
      dropzone.classList.remove('is-dragover');
      if (e.dataTransfer?.files && e.dataTransfer.files.length > 0) {
        void this.handleImageFiles(Array.from(e.dataTransfer.files));
      }
    });
  }
}

new InvestaApp();
