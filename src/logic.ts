import { Decimal, Rational } from './decimal.js';
import { isMarketOpen, parseIsoDate, toNewYorkDateString } from './marketCalendar.js';
import type {
  ExportFile,
  ExportedReminder,
  ExportedSale,
  Holding,
  Lot,
  Quote,
  Reminder,
  ReminderRepeat,
  Sale,
  SortColumn,
  SortDirection,
  SortState,
} from './types.js';
import { REMINDER_REPEATS } from './types.js';

export const MESSAGES = {
  invalidTicker: 'Enter a valid ticker: 1–10 letters, digits, "." or "-".',
  unknownTicker: (ticker: string) => `${ticker} isn't a known ticker`,
  verifyFailed: (ticker: string) => `Couldn't verify ${ticker} right now — try again`,
  invalidQuantity: 'Enter a number of shares greater than 0, with up to 6 decimals.',
  invalidCostBasis:
    'Enter a cost per share greater than 0, with up to 4 decimals, or leave it empty.',
  invalidBuyDate: "Enter a buy date that isn't in the future, or leave it empty.",
  invalidSellPrice: 'Enter a sell price per share greater than 0, with up to 4 decimals.',
  invalidSellDate: "Enter a sell date that isn't in the future or before the buy date.",
  invalidInstruction: 'An instruction is 1 to 300 characters of text.',
  tooManyInstructions: 'At most 50 instructions can be remembered; forget one first.',
  invalidReminderText: 'Enter a reminder of 1 to 120 characters.',
  invalidReminderDate: 'Enter a reminder date as YYYY-MM-DD.',
  reminderInPast: "A one-time reminder needs a date that isn't in the past.",
  invalidReminderRepeat: 'Repeat must be none, weekly, monthly, quarterly, or yearly.',
  tooManyReminders: 'At most 50 reminders can be kept; remove one first.',
  refreshError: (tickers: string[]) =>
    `Couldn't refresh ${tickers.join(', ')}. Showing last known prices.`,
  missingFinnhubKey: 'Prices need a free Finnhub API key. Add it in Settings',
  partialTotals: (tickers: string[]) => `Totals are partial — no price yet for ${tickers.join(', ')}.`,
  saveFailed:
    "Couldn't save your portfolio in this browser (storage is full or blocked), so changes will be lost when this tab closes. Export it from Settings to keep a copy.",
  missingTwelveDataKey: 'The chart needs a free Twelve Data API key.',
  fedFundsError: "Couldn't load the fed funds rate.",
  chartExcludes: (tickers: string[]) =>
    `Chart excludes ${tickers.join(', ')} (no price history for this range).`,
  historyError: (failed: Array<{ ticker: string; reason: string }>) =>
    `Couldn't load history for ${failed.map((f) => `${f.ticker} (${f.reason})`).join(', ')}.`,
} as const;

export const STALE_MS = 15 * 60 * 1000;
export const MAX_PEERS = 10;
export const MAX_INSTRUCTIONS = 50;
export const MAX_INSTRUCTION_LENGTH = 300;
export const MAX_REMINDERS = 50;
export const MAX_REMINDER_LENGTH = 120;

/** Validates reminder fields (R98); a one-time reminder cannot be in the past. */
export function validateReminderFields(
  raw: { text: unknown; date: unknown; repeat: unknown; ticker: unknown },
  todayNy: string,
): ValidationResult<ExportedReminder> {
  const text = typeof raw.text === 'string' ? raw.text.replace(/\s+/g, ' ').trim() : '';
  if (!text || text.length > MAX_REMINDER_LENGTH) {
    return { ok: false, error: MESSAGES.invalidReminderText };
  }
  const repeatRaw =
    raw.repeat === undefined || raw.repeat === null || raw.repeat === ''
      ? 'none'
      : typeof raw.repeat === 'string'
        ? raw.repeat.trim().toLowerCase()
        : '';
  if (!(REMINDER_REPEATS as readonly string[]).includes(repeatRaw)) {
    return { ok: false, error: MESSAGES.invalidReminderRepeat };
  }
  const repeat = repeatRaw as ReminderRepeat;
  const date = typeof raw.date === 'string' ? raw.date.trim() : '';
  if (!parseIsoDate(date)) return { ok: false, error: MESSAGES.invalidReminderDate };
  if (repeat === 'none' && date < todayNy) return { ok: false, error: MESSAGES.reminderInPast };
  let ticker: string | null = null;
  if (raw.ticker !== undefined && raw.ticker !== null && raw.ticker !== '') {
    if (typeof raw.ticker !== 'string') return { ok: false, error: MESSAGES.invalidTicker };
    const t = validateTicker(raw.ticker);
    if (!t.ok) return t;
    ticker = t.value;
  }
  return { ok: true, value: { text, date, repeat, ticker } };
}

/** A standing instruction for the advisor (R96): trimmed, single-spaced, 1-300 characters. */
export function validateInstruction(raw: unknown): ValidationResult<string> {
  const s = typeof raw === 'string' ? raw.replace(/\s+/g, ' ').trim() : '';
  if (!s || s.length > MAX_INSTRUCTION_LENGTH) {
    return { ok: false, error: MESSAGES.invalidInstruction };
  }
  return { ok: true, value: s };
}

export type ValidationResult<T> = { ok: true; value: T } | { ok: false; error: string };

export function normalizeTicker(raw: string): string {
  return raw.trim().toUpperCase();
}

export function validateTicker(raw: string): ValidationResult<string> {
  const ticker = normalizeTicker(raw);
  if (!/^[A-Z0-9.-]{1,10}$/.test(ticker)) {
    return { ok: false, error: MESSAGES.invalidTicker };
  }
  return { ok: true, value: ticker };
}

/**
 * Parses a positive decimal number with strict comma thousands-separator validation (R30)
 * and maximum fractional digits.
 */
function parsePositiveDecimalInput(
  raw: string,
  maxDecimals: number,
  allowDollarSign: boolean,
): Decimal | null {
  let s = raw.trim();
  if (!s) return null;
  if (allowDollarSign && s.startsWith('$')) {
    s = s.slice(1).trim();
  }
  if (!s) return null;
  // Reject explicit signs or whitespace inside
  if (s.startsWith('+') || s.startsWith('-') || /\s/.test(s)) return null;

  const dotParts = s.split('.');
  if (dotParts.length > 2) return null;
  const intPart = dotParts[0]!;
  const fracPart = dotParts[1];

  if (fracPart !== undefined) {
    // Fractional part cannot be empty or contain commas/non-digits
    if (!/^\d+$/.test(fracPart)) return null;
    if (fracPart.length > maxDecimals) return null;
  }

  if (intPart.includes(',')) {
    // Must be valid 3-digit comma groups (1-3 leading digits, then groups of exactly 3)
    if (!/^\d{1,3}(?:,\d{3})+$/.test(intPart)) return null;
  } else {
    if (!/^\d*$/.test(intPart)) return null;
    if (intPart === '' && fracPart === undefined) return null;
  }

  const normalizedInt = intPart.replaceAll(',', '') || '0';
  const normalized = fracPart !== undefined ? `${normalizedInt}.${fracPart}` : normalizedInt;
  const dec = Decimal.tryParse(normalized);
  if (!dec || !dec.isPositive()) return null;
  return dec;
}

export function validateQuantity(raw: string): ValidationResult<string> {
  const dec = parsePositiveDecimalInput(raw, 6, false);
  if (!dec) {
    return { ok: false, error: MESSAGES.invalidQuantity };
  }
  return { ok: true, value: dec.toString() };
}

export function validateCostBasis(raw: string | null | undefined): ValidationResult<string | null> {
  if (raw === null || raw === undefined || raw.trim() === '') {
    return { ok: true, value: null };
  }
  const dec = parsePositiveDecimalInput(raw, 4, true);
  if (!dec) {
    return { ok: false, error: MESSAGES.invalidCostBasis };
  }
  return { ok: true, value: dec.toString() };
}

export function validateBuyDate(
  raw: string | null | undefined,
  todayNy: string = toNewYorkDateString(Date.now()),
): ValidationResult<string | null> {
  if (raw === null || raw === undefined || raw.trim() === '') {
    return { ok: true, value: null };
  }
  const s = raw.trim();
  const parsed = parseIsoDate(s);
  if (!parsed || s > todayNy) {
    return { ok: false, error: MESSAGES.invalidBuyDate };
  }
  return { ok: true, value: s };
}

/** {SellPrice}: like {CostBasis}, required (R91, R92). */
export function validateSellPrice(raw: string | null | undefined): ValidationResult<string> {
  const dec = raw === null || raw === undefined ? null : parsePositiveDecimalInput(raw, 4, true);
  if (!dec) {
    return { ok: false, error: MESSAGES.invalidSellPrice };
  }
  return { ok: true, value: dec.toString() };
}

/** {SellDate}: required, not in the future, and not before the buyDate when one is set (R91, R92). */
export function validateSellDate(
  raw: string | null | undefined,
  buyDate: string | null,
  todayNy: string = toNewYorkDateString(Date.now()),
): ValidationResult<string> {
  const s = typeof raw === 'string' ? raw.trim() : '';
  const parsed = s ? parseIsoDate(s) : null;
  if (!parsed || s > todayNy || (buyDate !== null && s < buyDate)) {
    return { ok: false, error: MESSAGES.invalidSellDate };
  }
  return { ok: true, value: s };
}

export function validateLotInputs(
  quantityRaw: string,
  costBasisRaw: string | null | undefined,
  buyDateRaw: string | null | undefined,
  todayNy?: string,
): { ok: true; lot: Lot } | { ok: false; errors: { quantity?: string; costBasis?: string; buyDate?: string } } {
  const q = validateQuantity(quantityRaw);
  const c = validateCostBasis(costBasisRaw);
  const d = validateBuyDate(buyDateRaw, todayNy);
  const errors: { quantity?: string; costBasis?: string; buyDate?: string } = {};
  if (!q.ok) errors.quantity = q.error;
  if (!c.ok) errors.costBasis = c.error;
  if (!d.ok) errors.buyDate = d.error;
  if (!q.ok || !c.ok || !d.ok) {
    return { ok: false, errors };
  }
  return {
    ok: true,
    lot: {
      quantity: q.value,
      costBasis: c.value,
      buyDate: d.value,
    },
  };
}

// --- Calculations (R10, R11, R12, R24, R29, R47) ---

export function holdingQuantity(holding: Holding): Decimal {
  let sum = Decimal.ZERO;
  for (const lot of holding.lots) {
    sum = sum.add(Decimal.from(lot.quantity));
  }
  return sum;
}

export function lotValue(lot: Lot, quote: Quote | undefined): Decimal | null {
  if (!quote) return null;
  return Decimal.from(lot.quantity).mul(Decimal.from(quote.price));
}

export function holdingValue(holding: Holding, quote: Quote | undefined): Decimal | null {
  if (!quote) return null;
  return holdingQuantity(holding).mul(Decimal.from(quote.price));
}

export function holdingDayDelta(quote: Quote | undefined): Rational | null {
  if (!quote || !quote.prevClose) return null;
  const prev = Decimal.from(quote.prevClose);
  if (!prev.isPositive()) return null;
  const price = Decimal.from(quote.price);
  return Rational.fromDecimals(price.sub(prev), prev);
}

export function lotGainDelta(lot: Lot, quote: Quote | undefined): Rational | null {
  if (!quote || !lot.costBasis) return null;
  const cost = Decimal.from(lot.costBasis);
  if (!cost.isPositive()) return null;
  const price = Decimal.from(quote.price);
  return Rational.fromDecimals(price.sub(cost), cost);
}

export function holdingGainDelta(holding: Holding, quote: Quote | undefined): Rational | null {
  if (!quote) return null;
  const price = Decimal.from(quote.price);
  let gainSum = Decimal.ZERO;
  let costSum = Decimal.ZERO;
  for (const lot of holding.lots) {
    if (!lot.costBasis) continue;
    const qty = Decimal.from(lot.quantity);
    const cost = Decimal.from(lot.costBasis);
    gainSum = gainSum.add(qty.mul(price.sub(cost)));
    costSum = costSum.add(qty.mul(cost));
  }
  if (!costSum.isPositive()) return null;
  return Rational.fromDecimals(gainSum, costSum);
}

export function holdingAvgCost(holding: Holding): Rational | null {
  let costSum = Decimal.ZERO;
  let qtySum = Decimal.ZERO;
  for (const lot of holding.lots) {
    if (!lot.costBasis) continue;
    const qty = Decimal.from(lot.quantity);
    const cost = Decimal.from(lot.costBasis);
    costSum = costSum.add(qty.mul(cost));
    qtySum = qtySum.add(qty);
  }
  if (!qtySum.isPositive()) return null;
  return Rational.fromDecimals(costSum, qtySum);
}

export interface PortfolioTotals {
  totalValue: Decimal;
  dayDelta: Rational | null;
  gainDelta: Rational | null;
  /** sum(qty x (price - prevClose)) over the holdings counted in dayDelta (R11), or null. */
  dayDollar: Decimal | null;
  /** sum(qty x (price - costBasis)) over the lots counted in gainDelta (R12), or null. */
  gainDollar: Decimal | null;
  missingQuoteTickers: string[];
  isPartial: boolean;
}

export function computePortfolioTotals(
  holdings: readonly Holding[],
  quotes: Readonly<Record<string, Quote>>,
): PortfolioTotals {
  let totalValue = Decimal.ZERO;
  let dayNum = Decimal.ZERO;
  let dayDen = Decimal.ZERO;
  let gainNum = Decimal.ZERO;
  let gainDen = Decimal.ZERO;
  const missingQuoteTickers: string[] = [];

  for (const h of holdings) {
    const q = quotes[h.ticker];
    if (!q) {
      missingQuoteTickers.push(h.ticker);
      continue;
    }
    const price = Decimal.from(q.price);
    const qty = holdingQuantity(h);
    totalValue = totalValue.add(qty.mul(price));

    if (q.prevClose) {
      const prev = Decimal.from(q.prevClose);
      if (prev.isPositive()) {
        dayNum = dayNum.add(qty.mul(price.sub(prev)));
        dayDen = dayDen.add(qty.mul(prev));
      }
    }

    for (const lot of h.lots) {
      if (!lot.costBasis) continue;
      const lq = Decimal.from(lot.quantity);
      const cost = Decimal.from(lot.costBasis);
      gainNum = gainNum.add(lq.mul(price.sub(cost)));
      gainDen = gainDen.add(lq.mul(cost));
    }
  }

  return {
    totalValue,
    dayDelta: dayDen.isPositive() ? Rational.fromDecimals(dayNum, dayDen) : null,
    gainDelta: gainDen.isPositive() ? Rational.fromDecimals(gainNum, gainDen) : null,
    dayDollar: dayDen.isPositive() ? dayNum : null,
    gainDollar: gainDen.isPositive() ? gainNum : null,
    missingQuoteTickers,
    isPartial: missingQuoteTickers.length > 0,
  };
}

export function computeWeight(value: Decimal | null, totalValue: Decimal): Rational | null {
  if (value === null || !totalValue.isPositive()) return null;
  return Rational.fromDecimals(value, totalValue);
}

export function isQuoteStale(
  ticker: string,
  quote: Quote | undefined,
  failed: ReadonlySet<string>,
  now: number,
): boolean {
  if (!quote) return false;
  if (failed.has(ticker)) return true;
  if (isMarketOpen(now) && now - quote.asOf > STALE_MS) return true;
  return false;
}

// --- Formatting (R14, R15, R25, R26) ---

export type SignClass = 'pos' | 'neg' | 'zero';

export interface SignedFormatted {
  text: string;
  sign: SignClass;
}

function addThousandsCommas(intDigits: string): string {
  return intDigits.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

export function formatMoney(value: Decimal, wholeDollars = false): string {
  const dp = wholeDollars ? 0 : 2;
  const fixed = value.toFixed(dp);
  const neg = fixed.startsWith('-');
  const unsigned = neg ? fixed.slice(1) : fixed;
  const [intPart = '0', fracPart] = unsigned.split('.');
  const formatted = fracPart !== undefined ? `${addThousandsCommas(intPart)}.${fracPart}` : addThousandsCommas(intPart);
  return neg ? `-$${formatted}` : `$${formatted}`;
}

export function formatSignedMoney(value: Decimal, wholeDollars = false): SignedFormatted {
  const dp = wholeDollars ? 0 : 2;
  const rounded = value.round(dp);
  if (rounded.isZero()) {
    return { text: wholeDollars ? '$0' : '$0.00', sign: 'zero' };
  }
  const fixed = rounded.abs().toFixed(dp);
  const [intPart = '0', fracPart] = fixed.split('.');
  const formatted = fracPart !== undefined ? `${addThousandsCommas(intPart)}.${fracPart}` : addThousandsCommas(intPart);
  if (rounded.isPositive()) {
    return { text: `+$${formatted}`, sign: 'pos' };
  }
  return { text: `-$${formatted}`, sign: 'neg' };
}

export function formatSignedPercent(ratio: Rational, dp = 2): SignedFormatted {
  const pct = ratio.mulInt(100n);
  const rounded = pct.roundToDecimal(dp);
  if (rounded.isZero()) {
    const zeroText = dp > 0 ? `0.${'0'.repeat(dp)}%` : '0%';
    return { text: zeroText, sign: 'zero' };
  }
  const absText = rounded.abs().toFixed(dp);
  if (rounded.isPositive()) {
    return { text: `+${absText}%`, sign: 'pos' };
  }
  return { text: `-${absText}%`, sign: 'neg' };
}

export function formatWeight(ratio: Rational): string {
  const pct = ratio.mulInt(100n);
  const rounded = pct.roundToDecimal(1);
  return `${rounded.toFixed(1)}%`;
}

export function formatQuantity(value: Decimal): string {
  const s = value.toString();
  const neg = s.startsWith('-');
  const unsigned = neg ? s.slice(1) : s;
  const [intPart = '0', fracPart] = unsigned.split('.');
  const withCommas = addThousandsCommas(intPart);
  const formatted = fracPart !== undefined ? `${withCommas}.${fracPart}` : withCommas;
  return neg ? `-${formatted}` : formatted;
}

const SHORT_MONTHS = [
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'May',
  'Jun',
  'Jul',
  'Aug',
  'Sep',
  'Oct',
  'Nov',
  'Dec',
] as const;

export function formatIsoDateFull(isoDate: string): string {
  const p = parseIsoDate(isoDate);
  if (!p) return isoDate;
  return `${SHORT_MONTHS[p.month - 1]} ${p.day}, ${p.year}`;
}

export function formatIsoDateMonthDay(isoDate: string): string {
  const p = parseIsoDate(isoDate);
  if (!p) return isoDate;
  return `${SHORT_MONTHS[p.month - 1]} ${p.day}`;
}

export function formatMonthYear(isoDate: string): string {
  const p = parseIsoDate(isoDate);
  if (!p) return isoDate;
  return `${SHORT_MONTHS[p.month - 1]} ${p.year}`;
}

// --- Sorting (R16, R27) ---

export interface HoldingRowMetrics {
  holding: Holding;
  quote: Quote | undefined;
  quantity: Decimal;
  price: Decimal | null;
  value: Decimal | null;
  gainDelta: Rational | null;
  weight: Rational | null;
  dayDelta: Rational | null;
  stale: boolean;
}

export function computeRowMetrics(
  holdings: readonly Holding[],
  quotes: Readonly<Record<string, Quote>>,
  failed: ReadonlySet<string>,
  now: number,
  totalValue: Decimal,
): HoldingRowMetrics[] {
  return holdings.map((holding) => {
    const quote = quotes[holding.ticker];
    const quantity = holdingQuantity(holding);
    const price = quote ? Decimal.from(quote.price) : null;
    const value = holdingValue(holding, quote);
    const gainDelta = holdingGainDelta(holding, quote);
    const weight = computeWeight(value, totalValue);
    const dayDelta = holdingDayDelta(quote);
    const stale = isQuoteStale(holding.ticker, quote, failed, now);
    return { holding, quote, quantity, price, value, gainDelta, weight, dayDelta, stale };
  });
}

export function nextSortState(current: SortState, clickedColumn: SortColumn): SortState {
  if (current.column === clickedColumn) {
    return { column: clickedColumn, direction: current.direction === 'asc' ? 'desc' : 'asc' };
  }
  return {
    column: clickedColumn,
    direction: clickedColumn === 'ticker' ? 'asc' : 'desc',
  };
}

export function sortRowMetrics(
  rows: readonly HoldingRowMetrics[],
  sort: SortState,
): HoldingRowMetrics[] {
  const dir: 1 | -1 = sort.direction === 'asc' ? 1 : -1;
  return [...rows].sort((a, b) => {
    if (sort.column === 'ticker') {
      return a.holding.ticker.localeCompare(b.holding.ticker) * dir;
    }

    const compareNullable = <T>(
      va: T | null,
      vb: T | null,
      cmp: (x: T, y: T) => number,
    ): number => {
      // Rows showing "—" always go last, regardless of direction (R27)
      if (va === null && vb === null) {
        return a.holding.ticker.localeCompare(b.holding.ticker);
      }
      if (va === null) return 1;
      if (vb === null) return -1;
      const diff = cmp(va, vb) * dir;
      if (diff !== 0) return diff;
      return a.holding.ticker.localeCompare(b.holding.ticker);
    };

    switch (sort.column) {
      case 'quantity':
        return compareNullable(a.quantity, b.quantity, (x, y) => x.cmp(y));
      case 'price':
        return compareNullable(a.price, b.price, (x, y) => x.cmp(y));
      case 'value':
        return compareNullable(a.value, b.value, (x, y) => x.cmp(y));
      case 'gainDelta':
        return compareNullable(a.gainDelta, b.gainDelta, (x, y) => x.cmp(y));
      case 'weight':
        return compareNullable(a.weight, b.weight, (x, y) => x.cmp(y));
      case 'dayDelta':
        return compareNullable(a.dayDelta, b.dayDelta, (x, y) => x.cmp(y));
    }
  });
}

// --- Mutations (R4, R5, R46, R63) ---

export function addLotToHoldings(
  holdings: readonly Holding[],
  ticker: string,
  lot: Lot,
): Holding[] {
  const idx = holdings.findIndex((h) => h.ticker === ticker);
  if (idx === -1) {
    return [...holdings, { ticker, lots: [lot] }];
  }
  return holdings.map((h, i) => (i === idx ? { ticker: h.ticker, lots: [...h.lots, lot] } : h));
}

export function updateLotInHoldings(
  holdings: readonly Holding[],
  ticker: string,
  lotNumber1Based: number,
  updatedLot: Lot,
): Holding[] | null {
  const idx = holdings.findIndex((h) => h.ticker === ticker);
  if (idx === -1) return null;
  const h = holdings[idx]!;
  const lotIdx = lotNumber1Based - 1;
  if (lotIdx < 0 || lotIdx >= h.lots.length) return null;
  return holdings.map((item, i) =>
    i === idx
      ? {
          ticker: item.ticker,
          lots: item.lots.map((l, j) => (j === lotIdx ? updatedLot : l)),
        }
      : item,
  );
}

export function removeLotFromHoldings(
  holdings: readonly Holding[],
  ticker: string,
  lotNumber1Based: number,
): { holdings: Holding[]; removedHolding: boolean } | null {
  const idx = holdings.findIndex((h) => h.ticker === ticker);
  if (idx === -1) return null;
  const h = holdings[idx]!;
  const lotIdx = lotNumber1Based - 1;
  if (lotIdx < 0 || lotIdx >= h.lots.length) return null;
  if (h.lots.length === 1) {
    return {
      holdings: holdings.filter((_, i) => i !== idx),
      removedHolding: true,
    };
  }
  return {
    holdings: holdings.map((item, i) =>
      i === idx ? { ticker: item.ticker, lots: item.lots.filter((_, j) => j !== lotIdx) } : item,
    ),
    removedHolding: false,
  };
}

export function removeHoldingFromList(holdings: readonly Holding[], ticker: string): Holding[] | null {
  const exists = holdings.some((h) => h.ticker === ticker);
  if (!exists) return null;
  return holdings.filter((h) => h.ticker !== ticker);
}

export function validatePeerList(rawPeers: readonly string[]): ValidationResult<string[]> {
  const cleaned: string[] = [];
  const seen = new Set<string>();
  for (const raw of rawPeers) {
    const res = validateTicker(raw);
    if (!res.ok) {
      return { ok: false, error: `Invalid peer "${raw}": ${res.error}` };
    }
    if (!seen.has(res.value)) {
      seen.add(res.value);
      cleaned.push(res.value);
    }
  }
  if (cleaned.length > MAX_PEERS) {
    return { ok: false, error: `At most ${MAX_PEERS} manual peers are allowed per holding.` };
  }
  return { ok: true, value: cleaned };
}

// --- Export / Import (R69, R71, D16, E27, E29) ---

export function buildExportFile(
  holdings: readonly Holding[],
  peerOverrides: Readonly<Record<string, string[]>>,
  now: Date | number = Date.now(),
  sales: readonly Sale[] = [],
  instructions: readonly string[] = [],
  reminders: readonly Reminder[] = [],
): ExportFile {
  const heldSet = new Set(holdings.map((h) => h.ticker));
  const cleanOverrides: Record<string, string[]> = {};
  for (const [ticker, peers] of Object.entries(peerOverrides)) {
    if (heldSet.has(ticker) && peers.length > 0) {
      cleanOverrides[ticker] = [...peers];
    }
  }
  return {
    app: 'Investa',
    format: 1,
    exportedAt: (typeof now === 'number' ? new Date(now) : now).toISOString(),
    holdings: holdings.map((h) => ({
      ticker: h.ticker,
      lots: h.lots.map((l) => ({
        quantity: l.quantity,
        costBasis: l.costBasis,
        buyDate: l.buyDate,
      })),
    })),
    peerOverrides: cleanOverrides,
    sales: sales.map(
      (s): ExportedSale => ({
        ticker: s.ticker,
        quantity: s.quantity,
        costBasis: s.costBasis,
        buyDate: s.buyDate,
        sellPrice: s.sellPrice,
        sellDate: s.sellDate,
      }),
    ),
    instructions: [...instructions],
    reminders: reminders.map(
      (r): ExportedReminder => ({ text: r.text, date: r.date, repeat: r.repeat, ticker: r.ticker }),
    ),
  };
}

export function exportFilename(now: Date | number = Date.now()): string {
  return `portfolio-${toNewYorkDateString(now)}.json`;
}

export interface ParsedImport {
  holdings: Holding[];
  peerOverrides: Record<string, string[]>;
  sales: ExportedSale[];
  instructions: string[];
  reminders: ExportedReminder[];
}

function decimalInput(v: unknown): string | null | undefined {
  if (v === null || v === undefined) return null;
  if (typeof v === 'string') return v;
  if (typeof v === 'number' && Number.isFinite(v)) return String(v);
  return undefined;
}

/**
 * Validates one sale's fields by the [R91]/[R92] rules (shared by import, storage, and the agent).
 */
export function validateSaleFields(
  raw: {
    ticker: unknown;
    quantity: unknown;
    costBasis: unknown;
    buyDate: unknown;
    sellPrice: unknown;
    sellDate: unknown;
  },
  todayNy: string,
): ValidationResult<ExportedSale> {
  if (typeof raw.ticker !== 'string') return { ok: false, error: MESSAGES.invalidTicker };
  const tRes = validateTicker(raw.ticker);
  if (!tRes.ok) return tRes;

  const qIn = decimalInput(raw.quantity);
  const qRes = validateQuantity(qIn ?? '');
  if (!qRes.ok) return qRes;

  const cbIn = decimalInput(raw.costBasis);
  if (cbIn === undefined) return { ok: false, error: MESSAGES.invalidCostBasis };
  const cRes = validateCostBasis(cbIn);
  if (!cRes.ok) return cRes;

  if (raw.buyDate !== null && raw.buyDate !== undefined && typeof raw.buyDate !== 'string') {
    return { ok: false, error: MESSAGES.invalidBuyDate };
  }
  const dRes = validateBuyDate(raw.buyDate as string | null | undefined, todayNy);
  if (!dRes.ok) return dRes;

  const spIn = decimalInput(raw.sellPrice);
  const pRes = validateSellPrice(spIn ?? '');
  if (!pRes.ok) return pRes;

  const sdRes = validateSellDate(
    typeof raw.sellDate === 'string' ? raw.sellDate : '',
    dRes.value,
    todayNy,
  );
  if (!sdRes.ok) return sdRes;

  return {
    ok: true,
    value: {
      ticker: tRes.value,
      quantity: qRes.value,
      costBasis: cRes.value,
      buyDate: dRes.value,
      sellPrice: pRes.value,
      sellDate: sdRes.value,
    },
  };
}

export function validateAndParseImport(
  rawJson: string,
  todayNy: string = toNewYorkDateString(Date.now()),
): ValidationResult<ParsedImport> {
  let data: unknown;
  try {
    data = JSON.parse(rawJson);
  } catch {
    return { ok: false, error: 'File is not valid JSON.' };
  }

  if (typeof data !== 'object' || data === null || Array.isArray(data)) {
    return { ok: false, error: 'Invalid backup file: expected a JSON object.' };
  }
  const obj = data as Record<string, unknown>;
  // D16: files from before the rename say "PortfolioTracker" and still import
  if (obj.app !== 'Investa' && obj.app !== 'PortfolioTracker') {
    return { ok: false, error: 'Invalid backup file: "app" must be "Investa".' };
  }
  if (obj.format !== 1) {
    return { ok: false, error: 'Unsupported backup format: expected format 1.' };
  }
  if (!Array.isArray(obj.holdings)) {
    return { ok: false, error: 'Invalid backup file: "holdings" must be an array.' };
  }

  const mergedHoldings: Holding[] = [];
  const holdingIndex = new Map<string, number>();

  for (let hi = 0; hi < obj.holdings.length; hi++) {
    const rawH = obj.holdings[hi];
    if (typeof rawH !== 'object' || rawH === null || Array.isArray(rawH)) {
      return { ok: false, error: `Holding #${hi + 1}: expected an object.` };
    }
    const hObj = rawH as Record<string, unknown>;
    if (typeof hObj.ticker !== 'string') {
      return { ok: false, error: `Holding #${hi + 1}: ${MESSAGES.invalidTicker}` };
    }
    const tickerRes = validateTicker(hObj.ticker);
    if (!tickerRes.ok) {
      return { ok: false, error: `Holding #${hi + 1}: ${tickerRes.error}` };
    }
    const ticker = tickerRes.value;

    if (!Array.isArray(hObj.lots) || hObj.lots.length === 0) {
      return { ok: false, error: `${ticker}: must have at least one lot.` };
    }

    const validatedLots: Lot[] = [];
    for (let li = 0; li < hObj.lots.length; li++) {
      const rawLot = hObj.lots[li];
      const lotLabel = `${ticker} lot ${li + 1}`;
      if (typeof rawLot !== 'object' || rawLot === null || Array.isArray(rawLot)) {
        return { ok: false, error: `${lotLabel}: expected an object.` };
      }
      const lObj = rawLot as Record<string, unknown>;

      const qtyStr =
        typeof lObj.quantity === 'string'
          ? lObj.quantity
          : typeof lObj.quantity === 'number' && Number.isFinite(lObj.quantity)
            ? String(lObj.quantity)
            : '';
      const qRes = validateQuantity(qtyStr);
      if (!qRes.ok) {
        return { ok: false, error: `${lotLabel}: ${qRes.error}` };
      }

      let cbInput: string | null;
      if (lObj.costBasis === null || lObj.costBasis === undefined) {
        cbInput = null;
      } else if (typeof lObj.costBasis === 'string') {
        cbInput = lObj.costBasis;
      } else if (typeof lObj.costBasis === 'number' && Number.isFinite(lObj.costBasis)) {
        cbInput = String(lObj.costBasis);
      } else {
        return { ok: false, error: `${lotLabel}: ${MESSAGES.invalidCostBasis}` };
      }
      const cRes = validateCostBasis(cbInput);
      if (!cRes.ok) {
        return { ok: false, error: `${lotLabel}: ${cRes.error}` };
      }

      let bdInput: string | null;
      if (lObj.buyDate === null || lObj.buyDate === undefined) {
        bdInput = null;
      } else if (typeof lObj.buyDate === 'string') {
        bdInput = lObj.buyDate;
      } else {
        return { ok: false, error: `${lotLabel}: ${MESSAGES.invalidBuyDate}` };
      }
      const dRes = validateBuyDate(bdInput, todayNy);
      if (!dRes.ok) {
        return { ok: false, error: `${lotLabel}: ${dRes.error}` };
      }

      validatedLots.push({
        quantity: qRes.value,
        costBasis: cRes.value,
        buyDate: dRes.value,
      });
    }

    // Merge duplicate tickers (R71 -> R46)
    const existingIdx = holdingIndex.get(ticker);
    if (existingIdx !== undefined) {
      mergedHoldings[existingIdx]!.lots.push(...validatedLots);
    } else {
      holdingIndex.set(ticker, mergedHoldings.length);
      mergedHoldings.push({ ticker, lots: validatedLots });
    }
  }

  const peerOverrides: Record<string, string[]> = {};
  if (obj.peerOverrides !== undefined && obj.peerOverrides !== null) {
    if (typeof obj.peerOverrides !== 'object' || Array.isArray(obj.peerOverrides)) {
      return { ok: false, error: 'Invalid backup file: "peerOverrides" must be an object.' };
    }
    const rawOverrides = obj.peerOverrides as Record<string, unknown>;
    for (const [rawKey, rawVal] of Object.entries(rawOverrides)) {
      const keyRes = validateTicker(rawKey);
      if (!keyRes.ok) {
        return { ok: false, error: `peerOverrides "${rawKey}": ${keyRes.error}` };
      }
      const key = keyRes.value;
      if (!holdingIndex.has(key)) {
        return {
          ok: false,
          error: `peerOverrides "${key}": manual peers are only allowed for holdings in the file.`,
        };
      }
      if (!Array.isArray(rawVal)) {
        return { ok: false, error: `peerOverrides "${key}": expected an array of peer tickers.` };
      }
      const strPeers: string[] = [];
      for (const item of rawVal) {
        if (typeof item !== 'string') {
          return { ok: false, error: `peerOverrides "${key}": peer tickers must be strings.` };
        }
        strPeers.push(item);
      }
      const listRes = validatePeerList(strPeers);
      if (!listRes.ok) {
        return { ok: false, error: `peerOverrides "${key}": ${listRes.error}` };
      }
      // Exclude self; held tickers are skipped dynamically per R63 (also strip self here)
      const filtered = listRes.value.filter((p) => p !== key);
      if (filtered.length > 0) {
        peerOverrides[key] = filtered;
      }
    }
  }

  // Sales (R89): optional in older files; each validated like a lot plus its sale fields
  const sales: ExportedSale[] = [];
  if (obj.sales !== undefined && obj.sales !== null) {
    if (!Array.isArray(obj.sales)) {
      return { ok: false, error: 'Invalid backup file: "sales" must be an array.' };
    }
    for (let si = 0; si < obj.sales.length; si++) {
      const rawS = obj.sales[si];
      const label = `Sale #${si + 1}`;
      if (typeof rawS !== 'object' || rawS === null || Array.isArray(rawS)) {
        return { ok: false, error: `${label}: expected an object.` };
      }
      const sObj = rawS as Record<string, unknown>;
      const res = validateSaleFields(
        {
          ticker: sObj.ticker,
          quantity: sObj.quantity,
          costBasis: sObj.costBasis,
          buyDate: sObj.buyDate,
          sellPrice: sObj.sellPrice,
          sellDate: sObj.sellDate,
        },
        todayNy,
      );
      if (!res.ok) {
        const tickerLabel = typeof sObj.ticker === 'string' ? ` (${normalizeTicker(sObj.ticker)})` : '';
        return { ok: false, error: `${label}${tickerLabel}: ${res.error}` };
      }
      sales.push(res.value);
    }
  }

  // Instructions (R96): optional; each validated, at most 50
  const instructions: string[] = [];
  if (obj.instructions !== undefined && obj.instructions !== null) {
    if (!Array.isArray(obj.instructions)) {
      return { ok: false, error: 'Invalid backup file: "instructions" must be an array.' };
    }
    for (let ii = 0; ii < obj.instructions.length; ii++) {
      const res = validateInstruction(obj.instructions[ii]);
      if (!res.ok) return { ok: false, error: `Instruction #${ii + 1}: ${res.error}` };
      instructions.push(res.value);
    }
    if (instructions.length > MAX_INSTRUCTIONS) {
      return { ok: false, error: `Invalid backup file: ${MESSAGES.tooManyInstructions}` };
    }
  }

  // Reminders (R98): optional; validated without the past-date rule's today (imports keep history)
  const reminders: ExportedReminder[] = [];
  if (obj.reminders !== undefined && obj.reminders !== null) {
    if (!Array.isArray(obj.reminders)) {
      return { ok: false, error: 'Invalid backup file: "reminders" must be an array.' };
    }
    for (let ri = 0; ri < obj.reminders.length; ri++) {
      const rawR = obj.reminders[ri];
      if (typeof rawR !== 'object' || rawR === null || Array.isArray(rawR)) {
        return { ok: false, error: `Reminder #${ri + 1}: expected an object.` };
      }
      const rObj = rawR as Record<string, unknown>;
      const res = validateReminderFields(
        { text: rObj.text, date: rObj.date, repeat: rObj.repeat, ticker: rObj.ticker },
        '0000-00-00',
      );
      if (!res.ok) return { ok: false, error: `Reminder #${ri + 1}: ${res.error}` };
      reminders.push(res.value);
    }
    if (reminders.length > MAX_REMINDERS) {
      return { ok: false, error: `Invalid backup file: ${MESSAGES.tooManyReminders}` };
    }
  }

  return { ok: true, value: { holdings: mergedHoldings, peerOverrides, sales, instructions, reminders } };
}
