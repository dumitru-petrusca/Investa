/**
 * Realized sales (R89–R93, D20): per-sale cost, proceeds, gain and holding-period term; per-year
 * totals; selling all or part of an open lot; and the wash-sale hint for the agent.
 */
import { Decimal, Rational } from './decimal.js';
import { removeLotFromHoldings } from './logic.js';
import { addCalendarDays, formatIsoDate, parseIsoDate } from './marketCalendar.js';
import type { Holding, Sale } from './types.js';

export type SaleTerm = 'short' | 'long' | 'unknown';

export const TERM_LABELS: Record<SaleTerm, string> = {
  short: 'Short-term',
  long: 'Long-term',
  unknown: 'Unknown',
};

/** Days before and after a loss sale in which a purchase of the same ticker is flagged (R93). */
export const WASH_SALE_WINDOW_DAYS = 30;

export interface SaleMetrics {
  sale: Sale;
  quantity: Decimal;
  /** quantity x costBasis, or null when the cost basis is unset. */
  cost: Decimal | null;
  /** quantity x sellPrice. */
  proceeds: Decimal;
  /** proceeds - cost, or null when the cost basis is unset. */
  gain: Decimal | null;
  /** gain / cost, or null when the cost basis is unset. */
  gainPct: Rational | null;
  term: SaleTerm;
  /** Calendar year of sellDate. */
  year: number;
}

export interface SalesSummary {
  /** The year summarized, or null for all years. */
  year: number | null;
  count: number;
  shortTerm: Decimal;
  longTerm: Decimal;
  /** Gains of sales with a cost basis but no buy date; counted in `net` only. */
  unknownTerm: Decimal;
  /** shortTerm + longTerm + unknownTerm. */
  net: Decimal;
  /** Sales left out of every total because their cost basis is unset. */
  missingCostCount: number;
  unknownTermCount: number;
}

export function newSaleId(now: number = Date.now()): string {
  return `${now}-${Math.random().toString(36).slice(2, 8)}`;
}

/** The same calendar date one year later (Feb 29 -> Mar 1). */
function addCalendarYear(dateStr: string): string {
  const p = parseIsoDate(dateStr);
  if (!p) return dateStr;
  const d = new Date(Date.UTC(p.year + 1, p.month - 1, p.day));
  return formatIsoDate(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate());
}

/**
 * Long-term when the shares were held more than one year: the sell date is after the first
 * anniversary of the buy date (E46). Unknown without a buy date.
 */
export function saleTerm(buyDate: string | null, sellDate: string): SaleTerm {
  if (!buyDate) return 'unknown';
  return sellDate > addCalendarYear(buyDate) ? 'long' : 'short';
}

export function saleYear(sale: Sale): number {
  return parseIsoDate(sale.sellDate)?.year ?? 0;
}

export function computeSaleMetrics(sale: Sale): SaleMetrics {
  const quantity = Decimal.from(sale.quantity);
  const proceeds = quantity.mul(Decimal.from(sale.sellPrice));
  let cost: Decimal | null = null;
  let gain: Decimal | null = null;
  let gainPct: Rational | null = null;
  if (sale.costBasis) {
    cost = quantity.mul(Decimal.from(sale.costBasis));
    gain = proceeds.sub(cost);
    gainPct = cost.isPositive() ? Rational.fromDecimals(gain, cost) : null;
  }
  return {
    sale,
    quantity,
    cost,
    proceeds,
    gain,
    gainPct,
    term: saleTerm(sale.buyDate, sale.sellDate),
    year: saleYear(sale),
  };
}

/**
 * Display and numbering order (R89, R92): newest sell date first; among equal dates the most
 * recently added first.
 */
export function sortSalesNewestFirst(sales: readonly Sale[]): Sale[] {
  return sales
    .map((sale, index) => ({ sale, index }))
    .sort((a, b) => {
      if (a.sale.sellDate !== b.sale.sellDate) return a.sale.sellDate < b.sale.sellDate ? 1 : -1;
      return b.index - a.index;
    })
    .map((x) => x.sale);
}

/** Distinct sale years, newest first. */
export function salesYears(sales: readonly Sale[]): number[] {
  const years = new Set<number>();
  for (const s of sales) years.add(saleYear(s));
  return [...years].sort((a, b) => b - a);
}

/** The year shown first (R89): the current year when it has sales, else the newest year with any. */
export function defaultSalesYear(sales: readonly Sale[], todayNy: string): number | null {
  const years = salesYears(sales);
  if (years.length === 0) return null;
  const current = parseIsoDate(todayNy)?.year ?? 0;
  return years.includes(current) ? current : years[0]!;
}

export function summarizeSales(sales: readonly Sale[], year: number | null): SalesSummary {
  let shortTerm = Decimal.ZERO;
  let longTerm = Decimal.ZERO;
  let unknownTerm = Decimal.ZERO;
  let missingCostCount = 0;
  let unknownTermCount = 0;
  let count = 0;
  for (const sale of sales) {
    const m = computeSaleMetrics(sale);
    if (year !== null && m.year !== year) continue;
    count += 1;
    if (m.gain === null) {
      missingCostCount += 1;
      continue;
    }
    if (m.term === 'short') shortTerm = shortTerm.add(m.gain);
    else if (m.term === 'long') longTerm = longTerm.add(m.gain);
    else {
      unknownTerm = unknownTerm.add(m.gain);
      unknownTermCount += 1;
    }
  }
  return {
    year,
    count,
    shortTerm,
    longTerm,
    unknownTerm,
    net: shortTerm.add(longTerm).add(unknownTerm),
    missingCostCount,
    unknownTermCount,
  };
}

/** Note for totals that leave sales out or cannot classify them (R90), or null. */
export function salesTotalsNote(s: SalesSummary): string | null {
  const bits: string[] = [];
  if (s.missingCostCount > 0) {
    bits.push(`${s.missingCostCount} sale${s.missingCostCount === 1 ? '' : 's'} without cost basis not totaled`);
  }
  if (s.unknownTermCount > 0) {
    bits.push(`${s.unknownTermCount} without buy date counted in net only`);
  }
  return bits.length > 0 ? bits.join('; ') : null;
}

/**
 * Sells `quantity` shares of a lot (R91): the sale copies the lot's cost basis and buy date; the
 * lot shrinks by that many shares, or is removed when all of it is sold (removing the holding
 * when it was the last lot). Returns null when the lot does not exist or has too few shares.
 */
export function sellLotFromHoldings(
  holdings: readonly Holding[],
  ticker: string,
  lotNumber1Based: number,
  quantity: string,
  sellPrice: string,
  sellDate: string,
  id: string,
): { holdings: Holding[]; sale: Sale; removedHolding: boolean } | null {
  const idx = holdings.findIndex((h) => h.ticker === ticker);
  if (idx === -1) return null;
  const holding = holdings[idx]!;
  const lot = holding.lots[lotNumber1Based - 1];
  if (!lot) return null;
  const sellQty = Decimal.from(quantity);
  const lotQty = Decimal.from(lot.quantity);
  const cmp = sellQty.cmp(lotQty);
  if (cmp > 0 || !sellQty.isPositive()) return null;

  const sale: Sale = {
    id,
    ticker,
    quantity: sellQty.toString(),
    costBasis: lot.costBasis,
    buyDate: lot.buyDate,
    sellPrice,
    sellDate,
  };

  if (cmp === 0) {
    const res = removeLotFromHoldings(holdings, ticker, lotNumber1Based);
    if (!res) return null;
    return { holdings: res.holdings, sale, removedHolding: res.removedHolding };
  }

  const remaining = lotQty.sub(sellQty).toString();
  const nextHoldings = holdings.map((h, i) =>
    i === idx
      ? {
          ticker: h.ticker,
          lots: h.lots.map((l, j) => (j === lotNumber1Based - 1 ? { ...l, quantity: remaining } : l)),
        }
      : h,
  );
  return { holdings: nextHoldings, sale, removedHolding: false };
}

/**
 * Wash-sale hint (R93): a loss sale with another purchase of the same ticker (an open lot, or a
 * later-sold lot) dated within 30 calendar days before or after the sell date. A hint only, not
 * a tax determination.
 */
export function possibleWashSale(
  sale: Sale,
  holdings: readonly Holding[],
  sales: readonly Sale[],
): boolean {
  const m = computeSaleMetrics(sale);
  if (!m.gain || !m.gain.isNegative()) return false;
  const from = addCalendarDays(sale.sellDate, -WASH_SALE_WINDOW_DAYS);
  const to = addCalendarDays(sale.sellDate, WASH_SALE_WINDOW_DAYS);
  const inWindow = (d: string | null): boolean => d !== null && d >= from && d <= to;
  const holding = holdings.find((h) => h.ticker === sale.ticker);
  if (holding && holding.lots.some((l) => inWindow(l.buyDate))) return true;
  return sales.some((s) => s.id !== sale.id && s.ticker === sale.ticker && inWindow(s.buyDate));
}
