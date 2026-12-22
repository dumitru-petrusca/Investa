import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { Decimal, Rational } from '../src/decimal.js';
import {
  addLotToHoldings,
  buildExportFile,
  computePortfolioTotals,
  computeRowMetrics,
  computeWeight,
  exportFilename,
  formatMoney,
  formatQuantity,
  formatSignedMoney,
  formatSignedPercent,
  formatWeight,
  holdingDayDelta,
  holdingGainDelta,
  holdingQuantity,
  holdingValue,
  isQuoteStale,
  lotGainDelta,
  lotValue,
  MESSAGES,
  nextSortState,
  removeHoldingFromList,
  removeLotFromHoldings,
  sortRowMetrics,
  updateLotInHoldings,
  validateAndParseImport,
  validateBuyDate,
  validateCostBasis,
  validateQuantity,
  validateTicker,
} from '../src/logic.js';
import {
  getNyseEarlyCloses,
  getNyseHolidays,
  isMarketOpen,
  isTradingDay,
  nyDateTimeToUtcMs,
  toNewYorkDateString,
} from '../src/marketCalendar.js';
import {
  loadPersistedState,
  parsePersistedState,
  savePersistedState,
  STORAGE_KEY,
  type StorageLike,
} from '../src/storage.js';
import type { Holding, Quote } from '../src/types.js';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

function makeMemoryStorage(): StorageLike & { data: Map<string, string>; failWrites: boolean } {
  const data = new Map<string, string>();
  const store = {
    data,
    failWrites: false,
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => {
      if (store.failWrites) throw new Error('QuotaExceededError');
      data.set(k, v);
    },
    removeItem: (k: string) => {
      data.delete(k);
    },
  };
  return store;
}

test('[R24] exact decimal and rational arithmetic avoids binary floating-point errors', () => {
  assert.equal(Decimal.from('0.1').add(Decimal.from('0.2')).toString(), '0.3');
  // Half away from zero rounding
  assert.equal(Decimal.from('1.005').toFixed(2), '1.01');
  assert.equal(Decimal.from('-1.005').toFixed(2), '-1.01');
  assert.equal(Decimal.from('2.5').toFixed(0), '3');
  assert.equal(Decimal.from('-2.5').toFixed(0), '-3');
  // Exact rational rounding without intermediate double rounding
  const r = new Rational(1n, 200n); // 0.005
  assert.equal(r.toFixed(2), '0.01');
});

test('[E1] [R13] [R14] AAPL qty 10 @ 150, price 200, prevClose 190', () => {
  const h: Holding = {
    ticker: 'AAPL',
    lots: [{ quantity: '10', costBasis: '150', buyDate: null }],
  };
  const q: Quote = { ticker: 'AAPL', price: '200', prevClose: '190', asOf: Date.now() };

  const val = holdingValue(h, q)!;
  const day = holdingDayDelta(q)!;
  const gain = holdingGainDelta(h, q)!;

  assert.equal(formatMoney(val, true), '$2,000');
  assert.equal(formatSignedPercent(day).text, '+5.26%');
  assert.equal(formatSignedPercent(day).sign, 'pos');
  assert.equal(formatSignedPercent(gain).text, '+33.33%');
  assert.equal(formatSignedPercent(gain).sign, 'pos');
});

test('[E2] [R11] [R12] portfolio totals, day delta, gain delta, and weights', () => {
  const holdings: Holding[] = [
    { ticker: 'AAPL', lots: [{ quantity: '10', costBasis: '150', buyDate: null }] },
    { ticker: 'MSFT', lots: [{ quantity: '5', costBasis: null, buyDate: null }] },
  ];
  const quotes: Record<string, Quote> = {
    AAPL: { ticker: 'AAPL', price: '200', prevClose: '190', asOf: 1000 },
    MSFT: { ticker: 'MSFT', price: '400', prevClose: '410', asOf: 1000 },
  };
  const totals = computePortfolioTotals(holdings, quotes);
  assert.equal(formatMoney(totals.totalValue, true), '$4,000');
  assert.equal(formatSignedPercent(totals.dayDelta!).text, '+1.27%');
  assert.equal(formatSignedPercent(totals.gainDelta!).text, '+33.33%');
  assert.equal(formatWeight(computeWeight(holdingValue(holdings[0]!, quotes.AAPL), totals.totalValue)!), '50.0%');
  assert.equal(formatWeight(computeWeight(holdingValue(holdings[1]!, quotes.MSFT), totals.totalValue)!), '50.0%');
});

test('[E3] [R2] [R46] adding already-held ticker trims/uppercases and appends second lot', () => {
  const t = validateTicker(' aapl ');
  assert.equal(t.ok, true);
  if (!t.ok) return;
  assert.equal(t.value, 'AAPL');

  let holdings: Holding[] = [
    { ticker: 'AAPL', lots: [{ quantity: '10', costBasis: '150', buyDate: null }] },
  ];
  holdings = addLotToHoldings(holdings, t.value, { quantity: '5', costBasis: null, buyDate: null });
  assert.equal(holdings.length, 1);
  assert.equal(holdings[0]!.lots.length, 2);
  assert.equal(holdingQuantity(holdings[0]!).toString(), '15');
});

test('[E4] [R8] failed ticker keeps last quote, becomes Stale, and still counts in TotalValue', () => {
  const holdings: Holding[] = [
    { ticker: 'AAPL', lots: [{ quantity: '10', costBasis: '150', buyDate: null }] },
    { ticker: 'MSFT', lots: [{ quantity: '5', costBasis: null, buyDate: null }] },
  ];
  const quotes: Record<string, Quote> = {
    AAPL: { ticker: 'AAPL', price: '200', prevClose: '190', asOf: 1000 },
    MSFT: { ticker: 'MSFT', price: '400', prevClose: '410', asOf: 1000 },
  };
  const failed = new Set(['MSFT']);
  const closedMarketTime = nyDateTimeToUtcMs('2026-11-29', 12, 0); // Sunday

  assert.equal(isQuoteStale('MSFT', quotes.MSFT, failed, closedMarketTime), true);
  assert.equal(isQuoteStale('AAPL', quotes.AAPL, failed, closedMarketTime), false);
  const totals = computePortfolioTotals(holdings, quotes);
  assert.equal(formatMoney(totals.totalValue, true), '$4,000');
  assert.equal(MESSAGES.refreshError(['MSFT']), "Couldn't refresh MSFT. Showing last known prices.");
});

test('[E5] [R3] invalid quantities rejected with D7 field error', () => {
  for (const bad of ['0', '-3', 'abc', '', '1.1234567']) {
    const res = validateQuantity(bad);
    assert.equal(res.ok, false, `Expected "${bad}" to be rejected`);
    if (!res.ok) assert.equal(res.error, MESSAGES.invalidQuantity);
  }
});

test('[E6] [R25] tiny delta rounding to 0.00% shows "0.00%" neutral, never +0.00% or -0.00%', () => {
  const qPos: Quote = { ticker: 'T', price: '100.003', prevClose: '100.00', asOf: 1000 };
  const qNeg: Quote = { ticker: 'T', price: '99.997', prevClose: '100.00', asOf: 1000 };
  const fmtPos = formatSignedPercent(holdingDayDelta(qPos)!);
  const fmtNeg = formatSignedPercent(holdingDayDelta(qNeg)!);
  assert.deepEqual(fmtPos, { text: '0.00%', sign: 'zero' });
  assert.deepEqual(fmtNeg, { text: '0.00%', sign: 'zero' });
  assert.deepEqual(formatSignedMoney(Decimal.from('-0.001'), false), { text: '$0.00', sign: 'zero' });
});

test('[E7] [R9] [R12] [R29] holding with no quote excluded from totals with partial note', () => {
  const holdings: Holding[] = [
    { ticker: 'AAPL', lots: [{ quantity: '10', costBasis: '150', buyDate: null }] },
    { ticker: 'NVDA', lots: [{ quantity: '2', costBasis: '100', buyDate: null }] },
  ];
  const quotes: Record<string, Quote> = {
    AAPL: { ticker: 'AAPL', price: '200', prevClose: '190', asOf: 1000 },
  };
  const totals = computePortfolioTotals(holdings, quotes);
  assert.equal(formatMoney(totals.totalValue, true), '$2,000');
  assert.equal(formatSignedPercent(totals.gainDelta!).text, '+33.33%');
  assert.deepEqual(totals.missingQuoteTickers, ['NVDA']);
  assert.equal(totals.isPartial, true);

  // R29: non-empty holdings with zero quotes -> $0 + partial note
  const emptyQuotesTotals = computePortfolioTotals(holdings, {});
  assert.equal(formatMoney(emptyQuotesTotals.totalValue, true), '$0');
  assert.equal(emptyQuotesTotals.dayDelta, null);
  assert.equal(emptyQuotesTotals.gainDelta, null);
  assert.deepEqual(emptyQuotesTotals.missingQuoteTickers, ['AAPL', 'NVDA']);
});

test('[E10] [R30] [D8] comma thousands separators accepted only in valid 3-digit integer groups', () => {
  assert.deepEqual(validateQuantity('3,816'), { ok: true, value: '3816' });
  assert.deepEqual(validateCostBasis('$1,234.50'), { ok: true, value: '1234.5' });
  assert.deepEqual(validateQuantity('1,234,567.125'), { ok: true, value: '1234567.125' });

  for (const bad of ['38,16', '3,8160', ',816', '3,816,', '1,234.56,7']) {
    assert.equal(validateQuantity(bad).ok, false, `Expected "${bad}" rejected`);
    assert.equal(validateCostBasis(bad).ok, false, `Expected "${bad}" rejected`);
  }

  // Buy date validation (R3)
  assert.deepEqual(validateBuyDate('2026-11-29', '2026-11-29'), { ok: true, value: '2026-11-29' });
  assert.equal(validateBuyDate('2026-11-30', '2026-11-29').ok, false);
  assert.equal(validateBuyDate('2026-02-30', '2026-11-29').ok, false);
});

test('[E13] [E14] [R46] [R47] [R12] [R28] multi-lot holding & uncosted lot metrics', () => {
  const aapl: Holding = {
    ticker: 'AAPL',
    lots: [
      { quantity: '10', costBasis: '150', buyDate: null },
      { quantity: '5', costBasis: '180', buyDate: null },
    ],
  };
  const q: Quote = { ticker: 'AAPL', price: '200', prevClose: '190', asOf: 1000 };
  const totalVal = holdingValue(aapl, q)!;
  assert.equal(holdingQuantity(aapl).toString(), '15');
  assert.equal(formatMoney(totalVal, true), '$3,000');
  assert.equal(formatSignedPercent(holdingGainDelta(aapl, q)!).text, '+25.00%');

  // Lot 1 & Lot 2 metrics (E13)
  assert.equal(formatMoney(Decimal.from(aapl.lots[0]!.costBasis!), false), '$150.00');
  assert.equal(formatMoney(Decimal.from(aapl.lots[1]!.costBasis!), false), '$180.00');
  assert.equal(formatSignedPercent(lotGainDelta(aapl.lots[0]!, q)!).text, '+33.33%');
  assert.equal(formatSignedPercent(lotGainDelta(aapl.lots[1]!, q)!).text, '+11.11%');
  assert.equal(formatWeight(computeWeight(lotValue(aapl.lots[0]!, q), totalVal)!), '66.7%');
  assert.equal(formatWeight(computeWeight(lotValue(aapl.lots[1]!, q), totalVal)!), '33.3%');
  assert.equal(formatSignedPercent(holdingDayDelta(q)!).text, '+5.26%');

  // E14: one costed lot, one uncosted lot
  const mixed: Holding = {
    ticker: 'AAPL',
    lots: [
      { quantity: '10', costBasis: '150', buyDate: null },
      { quantity: '5', costBasis: null, buyDate: null },
    ],
  };
  assert.equal(formatSignedPercent(holdingGainDelta(mixed, q)!).text, '+33.33%');
  assert.equal(lotGainDelta(mixed.lots[1]!, q), null);
});

test('[R26] [R27] quantity formatting & column sorting with nulls always last and ticker tiebreak', () => {
  assert.equal(formatQuantity(Decimal.from('10')), '10');
  assert.equal(formatQuantity(Decimal.from('0.5000')), '0.5');
  assert.equal(formatQuantity(Decimal.from('1250.125')), '1,250.125');

  const holdings: Holding[] = [
    { ticker: 'ZZZ', lots: [{ quantity: '10', costBasis: null, buyDate: null }] },
    { ticker: 'BBB', lots: [{ quantity: '10', costBasis: '100', buyDate: null }] },
    { ticker: 'AAA', lots: [{ quantity: '10', costBasis: '100', buyDate: null }] },
  ];
  const quotes: Record<string, Quote> = {
    ZZZ: { ticker: 'ZZZ', price: '100', prevClose: '100', asOf: 1000 },
    BBB: { ticker: 'BBB', price: '100', prevClose: '100', asOf: 1000 },
    AAA: { ticker: 'AAA', price: '100', prevClose: '100', asOf: 1000 },
  };
  const totals = computePortfolioTotals(holdings, quotes);
  const rows = computeRowMetrics(holdings, quotes, new Set(), 1000, totals.totalValue);

  // Sort by gainDelta asc: AAA, BBB tied at 0% (tiebreak ticker asc), ZZZ (null) still LAST
  const asc = sortRowMetrics(rows, { column: 'gainDelta', direction: 'asc' });
  assert.deepEqual(
    asc.map((r) => r.holding.ticker),
    ['AAA', 'BBB', 'ZZZ'],
  );
  // Sort by gainDelta desc: ZZZ (null) STILL LAST
  const desc = sortRowMetrics(rows, { column: 'gainDelta', direction: 'desc' });
  assert.deepEqual(
    desc.map((r) => r.holding.ticker),
    ['AAA', 'BBB', 'ZZZ'],
  );

  // Clicking column header rules (R27)
  let s = nextSortState({ column: 'value', direction: 'desc' }, 'ticker');
  assert.deepEqual(s, { column: 'ticker', direction: 'asc' });
  s = nextSortState(s, 'ticker');
  assert.deepEqual(s, { column: 'ticker', direction: 'desc' });
  s = nextSortState(s, 'dayDelta');
  assert.deepEqual(s, { column: 'dayDelta', direction: 'desc' });
});

test('[R4] [R5] lot update, lot removal (last lot removes holding), and holding removal', () => {
  const holdings: Holding[] = [
    {
      ticker: 'AAPL',
      lots: [
        { quantity: '10', costBasis: '150', buyDate: '2024-03-03' },
        { quantity: '5', costBasis: '180', buyDate: null },
      ],
    },
  ];
  const updated = updateLotInHoldings(holdings, 'AAPL', 1, {
    quantity: '12',
    costBasis: null,
    buyDate: null,
  })!;
  assert.equal(updated[0]!.lots[0]!.quantity, '12');
  assert.equal(updated[0]!.lots[0]!.costBasis, null);

  const r1 = removeLotFromHoldings(updated, 'AAPL', 2)!;
  assert.equal(r1.removedHolding, false);
  assert.equal(r1.holdings[0]!.lots.length, 1);

  const r2 = removeLotFromHoldings(r1.holdings, 'AAPL', 1)!;
  assert.equal(r2.removedHolding, true);
  assert.equal(r2.holdings.length, 0);

  const r3 = removeHoldingFromList(holdings, 'AAPL')!;
  assert.equal(r3.length, 0);
});

test('[E27] [E29] [R69] [R71] [D16] export format, import validation, duplicate merge, and any real portfolio-<date>.json in the workspace', () => {
  const holdings: Holding[] = [
    {
      ticker: 'AAPL',
      lots: [
        { quantity: '10', costBasis: '150', buyDate: '2024-03-03' },
        { quantity: '5', costBasis: null, buyDate: null },
      ],
    },
  ];
  const nov29 = nyDateTimeToUtcMs('2026-11-29', 15, 0);
  const exp = buildExportFile(holdings, { AAPL: ['MSFT', 'GOOG'] }, nov29);
  assert.equal(exportFilename(nov29), 'portfolio-2026-11-29.json');
  assert.equal(exp.app, 'Investa');
  assert.equal(exp.format, 1);
  assert.deepEqual(exp.holdings[0]!.lots, [
    { quantity: '10', costBasis: '150', buyDate: '2024-03-03' },
    { quantity: '5', costBasis: null, buyDate: null },
  ]);
  assert.equal('settings' in exp, false);
  assert.equal('apiKey' in exp, false);

  // Round-trip import
  const parsed = validateAndParseImport(JSON.stringify(exp), '2026-11-29');
  assert.equal(parsed.ok, true);
  if (parsed.ok) {
    assert.equal(parsed.value.holdings.length, 1);
    assert.deepEqual(parsed.value.peerOverrides, { AAPL: ['MSFT', 'GOOG'] });
  }

  // E29: invalid lot quantity names ticker + lot number + D7 error
  const badExport = {
    ...exp,
    holdings: [{ ticker: 'AAPL', lots: [{ quantity: '0', costBasis: null, buyDate: null }] }],
    peerOverrides: {},
  };
  const badRes = validateAndParseImport(JSON.stringify(badExport), '2026-11-29');
  assert.equal(badRes.ok, false);
  if (!badRes.ok) {
    assert.match(badRes.error, /^AAPL lot 1: Enter a number of shares greater than 0/);
  }

  // R71: manual peers for ticker NOT in file are rejected
  const badPeer = { ...exp, peerOverrides: { NVDA: ['AMD'] } };
  assert.equal(validateAndParseImport(JSON.stringify(badPeer), '2026-11-29').ok, false);

  // D16: a wrong app name is rejected; the pre-rename name still imports
  const wrongApp = validateAndParseImport(JSON.stringify({ ...exp, app: 'Other' }), '2026-11-29');
  assert.deepEqual(wrongApp, { ok: false, error: 'Invalid backup file: "app" must be "Investa".' });

  // R71: duplicate tickers in file are merged (R46); an older "PortfolioTracker" export is accepted
  const dupExport = {
    app: 'PortfolioTracker',
    format: 1,
    exportedAt: '2026-11-29T12:00:00Z',
    holdings: [
      { ticker: 'aapl', lots: [{ quantity: '10', costBasis: '150', buyDate: null }] },
      { ticker: 'AAPL', lots: [{ quantity: '5', costBasis: '180', buyDate: null }] },
    ],
    peerOverrides: {},
  };
  const dupRes = validateAndParseImport(JSON.stringify(dupExport), '2026-11-29');
  assert.equal(dupRes.ok, true);
  if (dupRes.ok) {
    assert.equal(dupRes.value.holdings.length, 1);
    assert.equal(dupRes.value.holdings[0]!.lots.length, 2);
  }

  // Any real export kept in the workspace root (portfolio-<date>.json) MUST parse cleanly
  const realFiles = fs
    .readdirSync(ROOT_DIR)
    .filter((f) => /^portfolio-\d{4}-\d{2}-\d{2}\.json$/.test(f))
    .sort();
  for (const file of realFiles) {
    const realJson = fs.readFileSync(path.join(ROOT_DIR, file), 'utf8');
    const realRes = validateAndParseImport(realJson, '2099-01-01');
    assert.equal(realRes.ok, true, realRes.ok ? '' : `${file}: ${realRes.error}`);
    if (realRes.ok) {
      assert.ok(realRes.value.holdings.length > 0, `${file} has holdings`);
      for (const [t, peers] of Object.entries(realRes.value.peerOverrides)) {
        assert.ok(realRes.value.holdings.some((h) => h.ticker === t), `${file}: peers only for held ${t}`);
        assert.ok(peers.length > 0 && peers.length <= 10);
      }
    }
  }
});

test('[E30] [D2] NYSE holidays, early closes, and Stale market-hours evaluation', () => {
  // Thanksgiving 2026 is Nov 26 (4th Thursday of Nov)
  const hol2026 = getNyseHolidays(2026);
  assert.equal(hol2026.has('2026-11-26'), true);
  assert.equal(isTradingDay('2026-11-26'), false);
  const thanksgiving11am = nyDateTimeToUtcMs('2026-11-26', 11, 0);
  assert.equal(isMarketOpen(thanksgiving11am), false);

  // Quote from Nov 25 is NOT Stale on Thanksgiving (market closed)
  const nov25Quote: Quote = {
    ticker: 'AAPL',
    price: '200',
    prevClose: '195',
    asOf: nyDateTimeToUtcMs('2026-11-25', 16, 0),
  };
  assert.equal(isQuoteStale('AAPL', nov25Quote, new Set(), thanksgiving11am), false);

  // Nov 27, 2026 (day after Thanksgiving): early close at 13:00 ET
  const early2026 = getNyseEarlyCloses(2026);
  assert.equal(early2026.has('2026-11-27'), true);
  assert.equal(isMarketOpen(nyDateTimeToUtcMs('2026-11-27', 12, 59)), true);
  assert.equal(isMarketOpen(nyDateTimeToUtcMs('2026-11-27', 13, 0)), false);
  assert.equal(isMarketOpen(nyDateTimeToUtcMs('2026-11-27', 14, 0)), false);

  // Stale when market IS open and quote older than 15 minutes
  const openTime = nyDateTimeToUtcMs('2026-11-27', 11, 0);
  const oldQuote: Quote = { ticker: 'AAPL', price: '200', prevClose: '195', asOf: openTime - 16 * 60_000 };
  const freshQuote: Quote = { ticker: 'AAPL', price: '200', prevClose: '195', asOf: openTime - 10 * 60_000 };
  assert.equal(isQuoteStale('AAPL', oldQuote, new Set(), openTime), true);
  assert.equal(isQuoteStale('AAPL', freshQuote, new Set(), openTime), false);

  // D2: New Year's Day on Saturday (e.g. 2022-01-01) is NOT observed
  const hol2022 = getNyseHolidays(2022);
  assert.equal(hol2022.has('2022-01-01'), false);
  assert.equal(hol2022.has('2021-12-31'), false);
  // Juneteenth from 2022 (2022-06-19 is Sunday -> observed Monday 2022-06-20)
  assert.equal(hol2022.has('2022-06-20'), true);
  assert.equal(getNyseHolidays(2021).has('2021-06-18'), false);
  // Good Friday 2026 is April 3 (Easter is April 5, 2026)
  assert.equal(hol2026.has('2026-04-03'), true);
  assert.equal(toNewYorkDateString(thanksgiving11am), '2026-11-26');
});

test('[E32] [E33] [R48] [R76] [R77] [D3] legacy lot migration, corrupt entry dropping, and storage quota failure', () => {
  // R48 legacy holding without lots array + corrupt entries dropped individually (D3)
  const raw = JSON.stringify({
    holdings: [
      { ticker: 'aapl', quantity: '10', costBasis: '150', buyDate: '2024-03-03' },
      { ticker: 'BAD TICKER!', quantity: '5' },
      { ticker: 'MSFT', lots: [{ quantity: '-1' }, { quantity: '3', costBasis: '400', buyDate: null }] },
    ],
    quotes: {
      AAPL: { ticker: 'AAPL', price: '200', prevClose: '190', asOf: 1000 },
      ORPHAN: { ticker: 'ORPHAN', price: '50', prevClose: null, asOf: 1000 },
    },
    apiKey: 'legacy-finnhub-key',
  });
  const parsed = parsePersistedState(raw);
  assert.equal(parsed.holdings.length, 2);
  assert.deepEqual(parsed.holdings[0], {
    ticker: 'AAPL',
    lots: [{ quantity: '10', costBasis: '150', buyDate: '2024-03-03' }],
  });
  assert.deepEqual(parsed.holdings[1], {
    ticker: 'MSFT',
    lots: [{ quantity: '3', costBasis: '400', buyDate: null }],
  });
  assert.equal(parsed.quotes.ORPHAN, undefined);
  assert.equal(parsed.settings.finnhubKey, 'legacy-finnhub-key');

  // E33 (R77): save failure detected cleanly and clears on subsequent success
  const storage = makeMemoryStorage();
  storage.failWrites = true;
  assert.equal(savePersistedState(parsed, storage), false);

  storage.failWrites = false;
  assert.equal(savePersistedState(parsed, storage), true);
  assert.ok(storage.data.get(STORAGE_KEY));

  // E32 (R76): tab B adopting tab A's saved state preserves new lot
  const loadedByTabB = loadPersistedState(storage);
  assert.equal(loadedByTabB.holdings[0]!.lots[0]!.quantity, '10');
});
