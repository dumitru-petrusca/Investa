import { Decimal, Rational } from './decimal.js';
import { formatMoney, formatQuantity } from './logic.js';
import {
  CLOSE_PRINT_GRACE_MS,
  formatIsoDate,
  getSessionHours,
  nyDateTimeToUtcMs,
  sessionWindow,
  parseIsoDate,
  toNewYorkDateString,
  toNewYorkParts,
} from './marketCalendar.js';
import type {
  CachedSeries,
  HistoryBucket,
  HistoryPoint,
  Holding,
  Horizon,
  Lot,
  Quote,
} from './types.js';
import { horizonToBucket } from './historySource.js';

export interface PurchaseEvent {
  ticker: string;
  quantity: string;
  costBasis: string | null;
  buyDate: string;
  valueAtStart: Decimal; // lot.quantity * price at first point where it starts counting
}

export interface ChartPoint {
  time: number;
  nyDate: string;
  value: Decimal;
  purchases: PurchaseEvent[];
}

export interface ChartChange {
  dollarChange: Decimal;
  pctChange: Rational | null;
  purchasedInRange: Decimal;
  baselineValue: Decimal;
  usedPrevClose: boolean;
}

export type ChartGridline = { time: number } | { index: number; strong: boolean };

export interface ChartSeriesResult {
  mode: 'portfolio' | 'ticker';
  ticker?: string;
  horizon: Horizon;
  points: ChartPoint[];
  change: ChartChange | null;
  previousClose: Decimal | null;
  excludedTickers: string[];
  hasAnyBuyDate: boolean;
  gridlines: ChartGridline[];
}

function subtractMonths(isoDate: string, months: number): string {
  const p = parseIsoDate(isoDate);
  if (!p) return isoDate;
  const totalMonths = p.year * 12 + (p.month - 1) - months;
  const year = Math.floor(totalMonths / 12);
  const month = (totalMonths % 12) + 1;
  const maxDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
  const day = Math.min(p.day, maxDay);
  return formatIsoDate(year, month, day);
}

export function horizonCutoffNyDate(horizon: Horizon, now: number): string | null {
  const today = toNewYorkDateString(now);
  switch (horizon) {
    case '1D':
    case '5D':
    case 'MAX':
      return null;
    case '1M':
      return subtractMonths(today, 1);
    case '2M':
      return subtractMonths(today, 2);
    case '3M':
      return subtractMonths(today, 3);
    case '4M':
      return subtractMonths(today, 4);
    case '5M':
      return subtractMonths(today, 5);
    case '6M':
      return subtractMonths(today, 6);
    case 'YTD':
      return `${today.slice(0, 4)}-01-01`;
    case '1Y':
      return subtractMonths(today, 12);
    case '2Y':
      return subtractMonths(today, 24);
    case '3Y':
      return subtractMonths(today, 36);
    case '4Y':
      return subtractMonths(today, 48);
    case '5Y':
      return subtractMonths(today, 60);
  }
}

export interface TickerHistoryMap {
  [ticker: string]: Partial<Record<HistoryBucket, CachedSeries>>;
}

/**
 * Extracts raw price points for one ticker for the requested horizon from cached buckets.
 * For 5D, combines cached 5D completed sessions with current day's 1D points (R39).
 */
/** Intraday chart grids (D10): 1D uses 5-minute points, 5D uses 30-minute points. */
export const ONE_DAY_GRID_MS = 5 * 60_000;
export const FIVE_DAY_GRID_MS = 30 * 60_000;

export function intradayGridMs(horizon: Horizon): number | null {
  if (horizon === '1D') return ONE_DAY_GRID_MS;
  if (horizon === '5D') return FIVE_DAY_GRID_MS;
  return null;
}

/**
 * Puts intraday points on a fixed grid (D10): one point per `gridMs` slot, the latest one,
 * stamped at the slot's end once that slot is over (`now` past it); the newest slot, still
 * running, keeps the point's real time. Fetched bars are already on the grid (stamped at their
 * end, D9); this folds in the extra quote/stream samples so the line has the same 5-minute
 * shape as the official chart instead of a denser, noisier tail.
 */
export function snapToIntradayGrid(
  points: readonly HistoryPoint[],
  gridMs: number,
  now: number,
): HistoryPoint[] {
  const bySlot = new Map<number, HistoryPoint>();
  for (const p of points) {
    const slotEnd = Math.ceil(p.time / gridMs) * gridMs;
    const prev = bySlot.get(slotEnd);
    if (!prev || p.time >= prev.time) bySlot.set(slotEnd, p);
  }
  return [...bySlot.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([slotEnd, p]) => (slotEnd <= now && p.time !== slotEnd ? { ...p, time: slotEnd } : p));
}

/**
 * Keeps intraday points inside their day's regular session (D10, R82): pre-market and
 * after-hours points are dropped, and a closing print stamped just after the close
 * (CLOSE_PRINT_GRACE_MS) is drawn at the close.
 */
export function regularSessionOnly(points: readonly HistoryPoint[]): HistoryPoint[] {
  const out: HistoryPoint[] = [];
  for (const p of points) {
    const w = sessionWindow(p.nyDate);
    if (!w || p.time < w.open || p.time > w.close + CLOSE_PRINT_GRACE_MS) continue;
    out.push(p.time > w.close ? { ...p, time: w.close } : p);
  }
  return out;
}

/** A live quote's time on an intraday chart: a stamp after its day's close is drawn at the close. */
function liveTimeInSession(asOf: number): number {
  const w = sessionWindow(toNewYorkDateString(asOf));
  return w && asOf > w.close ? w.close : asOf;
}

/** True if `time` lies inside a grid slot that has not ended yet (not on a slot boundary). */
function inRunningSlot(time: number, other: number, gridMs: number): boolean {
  return time % gridMs !== 0 && Math.ceil(time / gridMs) === Math.ceil(other / gridMs);
}

export function getRawPointsForHorizon(
  buckets: Partial<Record<HistoryBucket, CachedSeries>> | undefined,
  horizon: Horizon,
  now: number,
): HistoryPoint[] {
  if (!buckets) return [];

  if (horizon === '5D') {
    const s5d = buckets['5D']?.points ?? [];
    const s1d = buckets['1D']?.points ?? [];
    const last5dDate = s5d.length > 0 ? s5d[s5d.length - 1]!.nyDate : '';
    // D10: today's part comes from 1D, folded onto the same 30-minute grid as earlier days
    const extra1d = snapToIntradayGrid(
      regularSessionOnly(s1d.filter((p) => p.nyDate > last5dDate)),
      FIVE_DAY_GRID_MS,
      now,
    );
    const combined = [...s5d, ...extra1d].sort((a, b) => a.time - b.time);
    const uniqueDates = [...new Set(combined.map((p) => p.nyDate))].sort();
    const keepDates = new Set(uniqueDates.slice(-5));
    return combined.filter((p) => keepDates.has(p.nyDate));
  }

  const bucket = horizonToBucket(horizon);
  const pts = buckets[bucket]?.points ?? [];
  if (pts.length === 0) return [];

  if (horizon === '1D') {
    const latestDate = pts[pts.length - 1]!.nyDate;
    return snapToIntradayGrid(
      regularSessionOnly(pts.filter((p) => p.nyDate === latestDate)),
      ONE_DAY_GRID_MS,
      now,
    );
  }

  const cutoff = horizonCutoffNyDate(horizon, now);
  if (!cutoff) return [...pts];
  return pts.filter((p) => p.nyDate >= cutoff);
}

/**
 * Computes change between two point indices `[startIdx, endIdx]` (R35, R67, E24, E25).
 * Excludes shares bought strictly after `startIdx` and on or before `endIdx`.
 */
export function computeRangeChange(
  points: readonly ChartPoint[],
  startIdx: number,
  endIdx: number,
): ChartChange | null {
  if (points.length === 0) return null;
  const lo = Math.max(0, Math.min(startIdx, endIdx));
  const hi = Math.min(points.length - 1, Math.max(startIdx, endIdx));
  const firstVal = points[lo]!.value;
  const lastVal = points[hi]!.value;

  let purchasedInRange = Decimal.ZERO;
  for (let i = lo + 1; i <= hi; i++) {
    for (const p of points[i]!.purchases) {
      purchasedInRange = purchasedInRange.add(p.valueAtStart);
    }
  }

  const dollarChange = lastVal.sub(firstVal).sub(purchasedInRange);
  const base = firstVal.add(purchasedInRange);
  const pctChange = base.isPositive() ? Rational.fromDecimals(dollarChange, base) : null;

  return {
    dollarChange,
    pctChange,
    purchasedInRange,
    baselineValue: firstVal,
    usedPrevClose: false,
  };
}

/** R70: 1D follows the session clock; longer horizons follow the plotted points. */
export function computeGridlines(points: readonly Pick<ChartPoint, 'time' | 'nyDate'>[], horizon: Horizon): ChartGridline[] {
  const lines: ChartGridline[] = [];
  if (horizon === '1D') {
    const domain = oneDayTimeDomain(points, horizon);
    if (!domain) return [];
    const hour = 60 * 60_000;
    const first = (Math.floor(domain.start / hour) + 1) * hour;
    for (let time = first; time <= domain.end; time += hour) lines.push({ time });
    return lines;
  }
  if (!points.length) return [];
  // On 5D the grid supplies every date label, including the first session (E56).
  if (horizon === '5D') lines.push({ index: 0, strong: false });

  let prev = toNewYorkParts(points[0]!.time);
  for (let i = 1; i < points.length; i++) {
    const cur = toNewYorkParts(points[i]!.time);
    const newYear = cur.year !== prev.year;
    const newMonth = newYear || cur.month !== prev.month;
    const newQuarter = newYear || Math.floor((cur.month - 1) / 3) !== Math.floor((prev.month - 1) / 3);
    const newDay = cur.dateStr !== prev.dateStr;

    switch (horizon) {
      case '5D':
      case '1M':
        if (newDay) lines.push({ index: i, strong: newMonth });
        break;
      case '2M':
      case '3M':
      case '4M':
      case '5M':
      case '6M':
      case 'YTD':
      case '1Y':
      case '2Y':
        if (newMonth) lines.push({ index: i, strong: newYear });
        break;
      case '3Y':
      case '4Y':
        if (newQuarter) lines.push({ index: i, strong: newYear });
        break;
      case '5Y':
      case 'MAX':
        if (newYear) lines.push({ index: i, strong: false });
        break;
    }
    prev = cur;
  }

  return lines;
}

/**
 * Formats purchase details for a hovered chart point tooltip (R68, E26).
 */
export function formatPointPurchases(
  purchases: readonly PurchaseEvent[],
  mode: 'portfolio' | 'ticker',
): string {
  if (purchases.length === 0) return '';
  if (mode === 'ticker') {
    const parts = purchases.map((p) => {
      const qtyStr = formatQuantity(Decimal.from(p.quantity));
      if (p.costBasis) {
        return `${qtyStr} sh @ ${formatMoney(Decimal.from(p.costBasis), false)}`;
      }
      return `${qtyStr} sh`;
    });
    return `Bought ${parts.join(', ')}`;
  }

  // Portfolio mode: group/preserve order of tickers
  const byTicker = new Map<string, Decimal>();
  for (const p of purchases) {
    const prev = byTicker.get(p.ticker) ?? Decimal.ZERO;
    byTicker.set(p.ticker, prev.add(Decimal.from(p.quantity)));
  }
  const parts = [...byTicker.entries()].map(([ticker, qty]) => `${ticker} ${formatQuantity(qty)} sh`);
  return `Bought ${parts.join(', ')}`;
}

/**
 * Builds the Portfolio chart series over `horizon` (R32–R38, R68, R70, D10).
 */
export function buildPortfolioSeries(
  holdings: readonly Holding[],
  quotes: Readonly<Record<string, Quote>>,
  historyByTicker: TickerHistoryMap,
  horizon: Horizon,
  now: number = Date.now(),
): ChartSeriesResult {
  const hasAnyBuyDate = holdings.some((h) => h.lots.some((l) => l.buyDate !== null));
  if (holdings.length === 0) {
    return {
      mode: 'portfolio',
      horizon,
      points: [],
      change: null,
      previousClose: null,
      excludedTickers: [],
      hasAnyBuyDate,
      gridlines: [],
    };
  }

  // Step 1: gather raw points per holding
  const rawByTicker = new Map<string, HistoryPoint[]>();
  const excludedTickers: string[] = [];

  for (const h of holdings) {
    const pts = getRawPointsForHorizon(historyByTicker[h.ticker], horizon, now);
    if (pts.length === 0) {
      excludedTickers.push(h.ticker);
    } else {
      rawByTicker.set(h.ticker, pts);
    }
  }

  // D10: for 1D, exclude any holding whose latest session differs from the newest session across holdings
  let charted1DSession: string | null = null;
  if (horizon === '1D' && rawByTicker.size > 0) {
    let newestSession = '';
    for (const pts of rawByTicker.values()) {
      const sess = pts[pts.length - 1]!.nyDate;
      if (sess > newestSession) newestSession = sess;
    }
    charted1DSession = newestSession;
    for (const h of holdings) {
      const pts = rawByTicker.get(h.ticker);
      if (!pts) continue;
      if (pts[pts.length - 1]!.nyDate !== newestSession) {
        rawByTicker.delete(h.ticker);
        excludedTickers.push(h.ticker);
      }
    }
  }

  const includedHoldings = holdings.filter((h) => rawByTicker.has(h.ticker));
  if (includedHoldings.length === 0) {
    return {
      mode: 'portfolio',
      horizon,
      points: [],
      change: null,
      previousClose: null,
      excludedTickers,
      hasAnyBuyDate,
      gridlines: [],
    };
  }

  // Step 2: build sorted union timeline + append live quote endpoint (R38)
  const timeToDate = new Map<number, string>();
  let maxHistTime = 0;
  for (const pts of rawByTicker.values()) {
    for (const p of pts) {
      timeToDate.set(p.time, p.nyDate);
      if (p.time > maxHistTime) maxHistTime = p.time;
    }
  }

  // Live endpoint timestamp: use max(quote.asOf) for included holdings if newer or at end,
  // ensuring the final point uses live quotes (R38)
  const allIncludedHaveQuotes = includedHoldings.every((h) => quotes[h.ticker] !== undefined);
  const gridMs = intradayGridMs(horizon);
  let liveTime: number | null = null;
  let liveNyDate: string | null = null;
  if (allIncludedHaveQuotes) {
    let maxQuoteAsOf = 0;
    for (const h of includedHoldings) {
      const q = quotes[h.ticker]!;
      // D10: intraday charts end at the close, even for a quote stamped after it
      const asOf = gridMs !== null ? liveTimeInSession(q.asOf) : q.asOf;
      if (asOf > maxQuoteAsOf) maxQuoteAsOf = asOf;
    }
    const quoteDate = toNewYorkDateString(maxQuoteAsOf);
    // For 1D, keep the live point on the charted session if quote is from that session or newer
    if (horizon !== '1D' || !charted1DSession || quoteDate >= charted1DSession) {
      liveTime = maxQuoteAsOf > maxHistTime ? maxQuoteAsOf : maxHistTime;
      liveNyDate =
        maxQuoteAsOf > maxHistTime ? quoteDate : (timeToDate.get(maxHistTime) ?? quoteDate);
      timeToDate.set(liveTime, liveNyDate);
    }
  }

  // D10: inside the still-running grid slot, the live endpoint (quotes) replaces each
  // holding's own latest sample, so the line ends with one point per slot plus "now"
  if (gridMs !== null && liveTime !== null) {
    for (const t of [...timeToDate.keys()]) {
      if (t < liveTime && inRunningSlot(t, liveTime, gridMs)) timeToDate.delete(t);
    }
  }

  const timeline = [...timeToDate.entries()]
    .map(([time, nyDate]) => ({ time, nyDate }))
    .sort((a, b) => a.time - b.time);

  // Step 3: determine valid start time (R37)
  // For each included holding, it delays start to its firstPriceTime UNLESS all its lots have
  // a buyDate >= nyDate(firstPriceTime).
  let minStartTime = timeline[0]!.time;
  let allLotsHaveBuyDate = true;
  let earliestBuyDate: string | null = null;

  for (const h of includedHoldings) {
    const pts = rawByTicker.get(h.ticker)!;
    const firstPt = pts[0]!;
    let allHoldingLotsAfterFirstPrice = true;
    for (const lot of h.lots) {
      if (lot.buyDate === null) {
        allLotsHaveBuyDate = false;
        allHoldingLotsAfterFirstPrice = false;
      } else {
        if (earliestBuyDate === null || lot.buyDate < earliestBuyDate) {
          earliestBuyDate = lot.buyDate;
        }
        if (lot.buyDate < firstPt.nyDate) {
          allHoldingLotsAfterFirstPrice = false;
        }
      }
    }
    if (!allHoldingLotsAfterFirstPrice && firstPt.time > minStartTime) {
      minStartTime = firstPt.time;
    }
  }

  // Filter timeline starting at minStartTime and (if every lot has a buyDate) not before earliestBuyDate
  const activeTimeline = timeline.filter((t) => {
    if (t.time < minStartTime) return false;
    if (allLotsHaveBuyDate && earliestBuyDate && t.nyDate < earliestBuyDate) return false;
    return true;
  });

  if (activeTimeline.length === 0) {
    return {
      mode: 'portfolio',
      horizon,
      points: [],
      change: null,
      previousClose: null,
      excludedTickers,
      hasAnyBuyDate,
      gridlines: [],
    };
  }

  // Step 4: evaluate PortfolioValueAt(t) with carry-forward prices (never interpolated, R38)
  const cursors = new Map<string, number>();
  const lastPrices = new Map<string, Decimal>();
  for (const h of includedHoldings) {
    cursors.set(h.ticker, 0);
  }

  const firstRangeDate = activeTimeline[0]!.nyDate;
  const lastRangeDate = activeTimeline[activeTimeline.length - 1]!.nyDate;

  // Track lots with a buyDate inside the charted range so we record the exact first point where they start counting (R32, R68)
  interface TrackedLot {
    ticker: string;
    lot: Lot;
    marked: boolean;
  }
  const trackedLots: TrackedLot[] = [];
  for (const h of includedHoldings) {
    for (const lot of h.lots) {
      if (lot.buyDate !== null && lot.buyDate >= firstRangeDate && lot.buyDate <= lastRangeDate) {
        trackedLots.push({ ticker: h.ticker, lot, marked: false });
      }
    }
  }

  const points: ChartPoint[] = [];
  for (let ti = 0; ti < activeTimeline.length; ti++) {
    const { time, nyDate } = activeTimeline[ti]!;
    const isFinalLive = liveTime !== null && ti === activeTimeline.length - 1;

    // Advance carry-forward price for each ticker
    for (const h of includedHoldings) {
      const pts = rawByTicker.get(h.ticker)!;
      let idx = cursors.get(h.ticker)!;
      while (idx < pts.length && pts[idx]!.time <= time) {
        lastPrices.set(h.ticker, Decimal.from(pts[idx]!.close));
        idx += 1;
      }
      cursors.set(h.ticker, idx);
      if (isFinalLive) {
        const q = quotes[h.ticker];
        if (q) {
          lastPrices.set(h.ticker, Decimal.from(q.price));
        }
      }
    }

    let total = Decimal.ZERO;
    for (const h of includedHoldings) {
      const price = lastPrices.get(h.ticker);
      if (!price) continue;
      for (const lot of h.lots) {
        if (lot.buyDate === null || lot.buyDate <= nyDate) {
          total = total.add(Decimal.from(lot.quantity).mul(price));
        }
      }
    }

    const purchases: PurchaseEvent[] = [];
    for (const tl of trackedLots) {
      if (!tl.marked && tl.lot.buyDate! <= nyDate) {
        const price = lastPrices.get(tl.ticker);
        if (price) {
          tl.marked = true;
          purchases.push({
            ticker: tl.ticker,
            quantity: tl.lot.quantity,
            costBasis: tl.lot.costBasis,
            buyDate: tl.lot.buyDate!,
            valueAtStart: Decimal.from(tl.lot.quantity).mul(price),
          });
        }
      }
    }

    points.push({ time, nyDate, value: total, purchases });
  }

  // Step 5: compute change (R35) & 1D Previous Close line (E23)
  let previousClose: Decimal | null = null;
  let change: ChartChange | null = null;

  if (horizon === '1D' && charted1DSession && points.length > 0) {
    const canUsePrevClose = includedHoldings.every((h) => {
      const q = quotes[h.ticker];
      if (!q || !q.prevClose) return false;
      const pc = Decimal.from(q.prevClose);
      if (!pc.isPositive()) return false;
      // Quote must belong to the charted session (R35)
      return toNewYorkDateString(q.asOf) === charted1DSession;
    });

    if (canUsePrevClose) {
      let prevTotal = Decimal.ZERO;
      for (const h of includedHoldings) {
        const prev = Decimal.from(quotes[h.ticker]!.prevClose!);
        for (const lot of h.lots) {
          if (lot.buyDate === null || lot.buyDate <= charted1DSession) {
            prevTotal = prevTotal.add(Decimal.from(lot.quantity).mul(prev));
          }
        }
      }
      if (prevTotal.isPositive()) {
        previousClose = prevTotal;
        const lastVal = points[points.length - 1]!.value;
        const dollarChange = lastVal.sub(prevTotal);
        change = {
          dollarChange,
          pctChange: Rational.fromDecimals(dollarChange, prevTotal),
          purchasedInRange: Decimal.ZERO,
          baselineValue: prevTotal,
          usedPrevClose: true,
        };
      }
    }
  }

  if (!change && points.length > 0) {
    change = computeRangeChange(points, 0, points.length - 1);
  }

  return {
    mode: 'portfolio',
    horizon,
    points,
    change,
    previousClose,
    excludedTickers,
    hasAnyBuyDate,
    gridlines: computeGridlines(points, horizon),
  };
}

/**
 * Builds a single-ticker price chart series over `horizon` (R64, R68, R70).
 */
export function buildTickerSeries(
  holding: Holding,
  quote: Quote | undefined,
  historyByTicker: TickerHistoryMap,
  horizon: Horizon,
  now: number = Date.now(),
): ChartSeriesResult {
  const rawPts = getRawPointsForHorizon(historyByTicker[holding.ticker], horizon, now);
  if (rawPts.length === 0) {
    return {
      mode: 'ticker',
      ticker: holding.ticker,
      horizon,
      points: [],
      change: null,
      previousClose: null,
      excludedTickers: [holding.ticker],
      hasAnyBuyDate: holding.lots.some((l) => l.buyDate !== null),
      gridlines: [],
    };
  }

  const charted1DSession = horizon === '1D' ? rawPts[rawPts.length - 1]!.nyDate : null;
  const pts: HistoryPoint[] = [...rawPts];

  // Append or update newest point with live quote (R38, R64)
  if (quote) {
    const qDate = toNewYorkDateString(quote.asOf);
    if (horizon !== '1D' || !charted1DSession || qDate >= charted1DSession) {
      const last = pts[pts.length - 1]!;
      const gridMs = intradayGridMs(horizon);
      // D10: intraday charts end at the close, even for a quote stamped after it
      const liveAsOf = gridMs !== null ? liveTimeInSession(quote.asOf) : quote.asOf;
      if (liveAsOf > last.time) {
        const livePoint = { time: liveAsOf, nyDate: qDate, close: quote.price };
        // D10: the live price replaces the running slot's own sample (one point per slot)
        if (gridMs !== null && inRunningSlot(last.time, liveAsOf, gridMs)) {
          pts[pts.length - 1] = livePoint;
        } else {
          pts.push(livePoint);
        }
      } else {
        pts[pts.length - 1] = { ...last, close: quote.price };
      }
    }
  }

  const firstDate = pts[0]!.nyDate;
  const lastDate = pts[pts.length - 1]!.nyDate;

  const trackedLots = holding.lots
    .filter((l) => l.buyDate !== null && l.buyDate >= firstDate && l.buyDate <= lastDate)
    .map((lot) => ({ lot, marked: false }));

  const chartPoints: ChartPoint[] = pts.map((p) => {
    const price = Decimal.from(p.close);
    const purchases: PurchaseEvent[] = [];
    for (const tl of trackedLots) {
      if (!tl.marked && tl.lot.buyDate! <= p.nyDate) {
        tl.marked = true;
        purchases.push({
          ticker: holding.ticker,
          quantity: tl.lot.quantity,
          costBasis: tl.lot.costBasis,
          buyDate: tl.lot.buyDate!,
          valueAtStart: Decimal.ZERO, // Single ticker chart shows price change, not portfolio cash flows
        });
      }
    }
    return { time: p.time, nyDate: p.nyDate, value: price, purchases };
  });

  let previousClose: Decimal | null = null;
  let change: ChartChange | null = null;

  if (
    horizon === '1D' &&
    charted1DSession &&
    quote &&
    quote.prevClose &&
    toNewYorkDateString(quote.asOf) === charted1DSession
  ) {
    const pc = Decimal.from(quote.prevClose);
    if (pc.isPositive()) {
      previousClose = pc;
      const lastVal = chartPoints[chartPoints.length - 1]!.value;
      const dollarChange = lastVal.sub(pc);
      change = {
        dollarChange,
        pctChange: Rational.fromDecimals(dollarChange, pc),
        purchasedInRange: Decimal.ZERO,
        baselineValue: pc,
        usedPrevClose: true,
      };
    }
  }

  if (!change && chartPoints.length > 0) {
    const firstVal = chartPoints[0]!.value;
    const lastVal = chartPoints[chartPoints.length - 1]!.value;
    const dollarChange = lastVal.sub(firstVal);
    change = {
      dollarChange,
      pctChange: firstVal.isPositive() ? Rational.fromDecimals(dollarChange, firstVal) : null,
      purchasedInRange: Decimal.ZERO,
      baselineValue: firstVal,
      usedPrevClose: false,
    };
  }

  return {
    mode: 'ticker',
    ticker: holding.ticker,
    horizon,
    points: chartPoints,
    change,
    previousClose,
    excludedTickers: [],
    hasAnyBuyDate: holding.lots.some((l) => l.buyDate !== null),
    gridlines: computeGridlines(chartPoints, horizon),
  };
}


/**
 * Time span of the 1D chart's x axis (D10): the whole regular session of the charted day
 * (09:30 to 16:00 ET, or the early close), widened if any point falls outside it. During the
 * session the line ends at the latest point and approaches the close as the day goes on.
 * Returns null for other horizons (their points are evenly spaced) or a non-trading day.
 */
export function oneDayTimeDomain(
  points: readonly { time: number; nyDate: string }[],
  horizon: string,
): { start: number; end: number } | null {
  if (horizon !== '1D' || points.length === 0) return null;
  const day = points[points.length - 1]!.nyDate;
  const hours = getSessionHours(day);
  if (!hours) return null;
  const open = nyDateTimeToUtcMs(day, Math.floor(hours.openMinute / 60), hours.openMinute % 60);
  const close = nyDateTimeToUtcMs(day, Math.floor(hours.closeMinute / 60), hours.closeMinute % 60);
  const start = Math.min(open, points[0]!.time);
  const end = Math.max(close, points[points.length - 1]!.time);
  return end > start ? { start, end } : null;
}
