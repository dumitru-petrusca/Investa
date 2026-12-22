import { Decimal, Rational } from './decimal.js';
import type { ChartSeriesResult } from './history.js';
import { parseIsoDate } from './marketCalendar.js';
import type { Horizon } from './types.js';

/**
 * Effective federal funds rate (FRED series DFF, D19) and the chart overlays built from it:
 * the rate as a step line (R83) and a cash benchmark line compounded at that rate (R84).
 */

/**
 * The daily rate series, compressed into runs of days with the same rate. FRED publishes a value
 * for every calendar day; a day after the last observation uses the last rate (R85).
 */
export interface FedFundsSeries {
  /** UTC day number (days since 1970-01-01) where each run starts, ascending. */
  starts: number[];
  /** Rate in percent for each run, exactly as published (e.g. "3.89"). */
  rates: string[];
  /** ISO dates of the first and last published observations. */
  firstDate: string;
  lastDate: string;
}

export interface FedOverlay {
  /** The rate (percent, as published) on each chart point's New York date. */
  rates: string[];
  /** Cash benchmark value at each chart point, in the chart's own units (R84). */
  cash: Decimal[];
  /** Cash change over the range, computed like R35: (last − first − purchases) / (first + purchases). */
  cashChange: Rational | null;
  /** Highest and latest rate in the range, for the right-hand scale labels (R83). */
  peakRate: string;
  latestRate: string;
}

const DAY_MS = 86_400_000;
/** Each night earns rate / 360 (the money-market actual/360 convention used for fed funds). */
const DAYS_PER_YEAR = Decimal.from(36000); // 360 days x 100 (the rate is in percent)
/** Precision kept while compounding (R24, R84). */
const FACTOR_DP = 16;
const CASH_DP = 12;

function dayNumber(isoDate: string): number | null {
  const p = parseIsoDate(isoDate);
  if (!p) return null;
  return Math.round(Date.UTC(p.year, p.month - 1, p.day) / DAY_MS);
}

/** A rate for display with 2 decimals, e.g. "3.60%" (R83, R84). */
export function formatRate(rate: string): string {
  return `${Decimal.from(rate).toFixed(2)}%`;
}

/** The overlays appear on 1M and longer; within 1D and 5D the rate cannot change (R83). */
export function showsFedOverlay(horizon: Horizon): boolean {
  return horizon !== '1D' && horizon !== '5D';
}

/**
 * Parses FRED's DFF CSV ("observation_date,DFF" or "DATE,DFF" header, one "YYYY-MM-DD,rate" row per
 * day). Rows with a missing value ("." or empty) or a malformed date/rate are skipped. Returns null if
 * the header is not DFF or no row is usable.
 */
export function parseFedFundsCsv(text: string): FedFundsSeries | null {
  const lines = text.split(/\r?\n/);
  const header = lines.find((l) => l.trim() !== '');
  if (!header || !/(^|,)\s*DFF\s*$/i.test(header.trim())) return null;

  const rows: Array<{ day: number; date: string; rate: string }> = [];
  for (const line of lines) {
    const [rawDate, rawRate] = line.split(',');
    if (rawDate === undefined || rawRate === undefined) continue;
    const date = rawDate.trim();
    const rate = rawRate.trim();
    if (!/^-?\d+(\.\d+)?$/.test(rate)) continue;
    const day = dayNumber(date);
    if (day === null) continue;
    rows.push({ day, date, rate: Decimal.from(rate).toString() });
  }
  if (rows.length === 0) return null;
  rows.sort((a, b) => a.day - b.day);

  const starts: number[] = [];
  const rates: string[] = [];
  for (const r of rows) {
    if (rates.length > 0 && rates[rates.length - 1] === r.rate) continue;
    starts.push(r.day);
    rates.push(r.rate);
  }
  return { starts, rates, firstDate: rows[0]!.date, lastDate: rows[rows.length - 1]!.date };
}

function runIndexAt(series: FedFundsSeries, day: number): number {
  const { starts } = series;
  if (day < starts[0]!) return -1;
  let lo = 0;
  let hi = starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (starts[mid]! <= day) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

/** The rate on a New York date: the last published value on or before it; null before July 1954. */
export function rateOn(series: FedFundsSeries, isoDate: string): string | null {
  const day = dayNumber(isoDate);
  if (day === null) return null;
  const idx = runIndexAt(series, day);
  return idx < 0 ? null : series.rates[idx]!;
}

const factorCache = new Map<string, Decimal>();

/** Growth over one night at `rate` percent: 1 + rate / 36000. */
function nightFactor(rate: string): Decimal {
  let f = factorCache.get(rate);
  if (!f) {
    f = Rational.fromDecimals(DAYS_PER_YEAR.add(Decimal.from(rate)), DAYS_PER_YEAR).roundToDecimal(FACTOR_DP);
    factorCache.set(rate, f);
  }
  return f;
}

function powRounded(base: Decimal, n: number): Decimal {
  let result = Decimal.ONE;
  let b = base;
  let k = n;
  while (k > 0) {
    if (k & 1) result = result.mul(b).round(FACTOR_DP);
    k >>= 1;
    if (k > 0) b = b.mul(b).round(FACTOR_DP);
  }
  return result;
}

/**
 * Growth of cash held from the night of `fromDate` up to (not including) the night of `toDate`:
 * each night earns that day's rate / 360 (R84).
 */
export function growthBetween(series: FedFundsSeries, fromDate: string, toDate: string): Decimal | null {
  const from = dayNumber(fromDate);
  const to = dayNumber(toDate);
  if (from === null || to === null) return null;
  if (to <= from) return Decimal.ONE;
  let idx = runIndexAt(series, from);
  if (idx < 0) return null;
  let factor = Decimal.ONE;
  let day = from;
  while (day < to) {
    const nextStart = idx + 1 < series.starts.length ? series.starts[idx + 1]! : Number.POSITIVE_INFINITY;
    const runEnd = Math.min(nextStart, to);
    factor = factor.mul(powRounded(nightFactor(series.rates[idx]!), runEnd - day)).round(FACTOR_DP);
    day = runEnd;
    if (runEnd === nextStart) idx += 1;
  }
  return factor;
}

/**
 * Builds the rate and cash overlays for a chart series (R83, R84), or null on 1D/5D, for an empty
 * series, or when the chart starts before the first published rate (R85).
 */
export function buildFedOverlay(series: ChartSeriesResult, fed: FedFundsSeries): FedOverlay | null {
  if (!showsFedOverlay(series.horizon)) return null;
  const pts = series.points;
  if (pts.length === 0) return null;

  const rates: string[] = [];
  for (const p of pts) {
    const r = rateOn(fed, p.nyDate);
    if (r === null) return null;
    rates.push(r);
  }

  let cashValue = pts[0]!.value;
  let purchased = Decimal.ZERO;
  const cash: Decimal[] = [cashValue];
  for (let i = 1; i < pts.length; i++) {
    const g = growthBetween(fed, pts[i - 1]!.nyDate, pts[i]!.nyDate);
    if (g === null) return null;
    cashValue = cashValue.mul(g).round(CASH_DP);
    // Portfolio chart: money put in at a purchase earns the rate from its start point (R32, R84)
    for (const p of pts[i]!.purchases) {
      cashValue = cashValue.add(p.valueAtStart);
      purchased = purchased.add(p.valueAtStart);
    }
    cash.push(cashValue);
  }

  const base = pts[0]!.value.add(purchased);
  const cashChange = base.isPositive() ? Rational.fromDecimals(cashValue.sub(base), base) : null;

  let peak = rates[0]!;
  for (const r of rates) if (Decimal.from(r).cmp(Decimal.from(peak)) > 0) peak = r;

  return { rates, cash, cashChange, peakRate: peak, latestRate: rates[rates.length - 1]! };
}
