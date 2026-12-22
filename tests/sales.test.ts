import test from 'node:test';
import assert from 'node:assert/strict';

import {
  buildChatContextSummary,
  executeReadTool,
  prepareWriteToolCall,
  type AgentContextSnapshot,
} from '../src/agentTools.js';
import {
  buildExportFile,
  formatSignedPercent,
  MESSAGES,
  validateAndParseImport,
  validateSellDate,
  validateSellPrice,
} from '../src/logic.js';
import { nyDateTimeToUtcMs } from '../src/marketCalendar.js';
import {
  computeSaleMetrics,
  defaultSalesYear,
  possibleWashSale,
  saleTerm,
  salesTotalsNote,
  salesYears,
  sellLotFromHoldings,
  sortSalesNewestFirst,
  summarizeSales,
} from '../src/sales.js';
import { defaultEventsCache, defaultSettings, parsePersistedState } from '../src/storage.js';
import type { Holding, Sale } from '../src/types.js';

const TODAY = '2026-12-16';

// E45: AAPL 5 @ 150 bought Mar 3, 2024, sold Dec 10, 2026 @ 200
const AAPL_SALE: Sale = {
  id: 's-aapl',
  ticker: 'AAPL',
  quantity: '5',
  costBasis: '150',
  buyDate: '2024-03-03',
  sellPrice: '200',
  sellDate: '2026-12-10',
};
// E47: MSFT 10 @ 410 bought Jun 1, 2026, sold Sep 1, 2026 @ 400 (short-term loss)
const MSFT_SALE: Sale = {
  id: 's-msft',
  ticker: 'MSFT',
  quantity: '10',
  costBasis: '410',
  buyDate: '2026-06-01',
  sellPrice: '400',
  sellDate: '2026-09-01',
};
// E47: TSLA 2 sold Jul 15, 2026 @ 300, no cost or buy date
const TSLA_SALE: Sale = {
  id: 's-tsla',
  ticker: 'TSLA',
  quantity: '2',
  costBasis: null,
  buyDate: null,
  sellPrice: '300',
  sellDate: '2026-07-15',
};
const E47_SALES: Sale[] = [AAPL_SALE, MSFT_SALE, TSLA_SALE];

function makeCtx(overrides: Partial<AgentContextSnapshot> = {}): AgentContextSnapshot {
  const now = nyDateTimeToUtcMs(TODAY, 12, 0);
  return {
    holdings: [{ ticker: 'AAPL', lots: [{ quantity: '10', costBasis: '150', buyDate: '2024-03-03' }] }],
    sales: [],
    instructions: [],
    reminders: [],
    quotes: { AAPL: { ticker: 'AAPL', price: '200', prevClose: '190', asOf: now } },
    failed: new Set(),
    settings: { ...defaultSettings(), finnhubKey: 'fh', geminiKey: 'gm' },
    peerOverrides: {},
    eventsCache: defaultEventsCache(),
    historyByTicker: {},
    notificationPermission: 'default',
    fedFunds: null,
    fedFundsFailed: false,
    now,
    ...overrides,
  };
}

test('[E46] [R90] term: long-term only when sold after the first anniversary of the buy date', () => {
  assert.equal(saleTerm('2025-03-03', '2026-03-03'), 'short');
  assert.equal(saleTerm('2025-03-03', '2026-03-04'), 'long');
  assert.equal(saleTerm('2025-03-03', '2025-06-01'), 'short');
  assert.equal(saleTerm(null, '2026-03-04'), 'unknown');
  // D20: Feb 29's anniversary is Mar 1
  assert.equal(saleTerm('2024-02-29', '2025-03-01'), 'short');
  assert.equal(saleTerm('2024-02-29', '2025-03-02'), 'long');
});

test('[E45] [R95] a sale row: cost, proceeds, gain, gain % and term as displayed', () => {
  const m = computeSaleMetrics(AAPL_SALE);
  assert.equal(m.cost!.toFixed(2), '750.00');
  assert.equal(m.proceeds.toFixed(2), '1000.00');
  assert.equal(m.gain!.toFixed(2), '250.00');
  assert.equal(formatSignedPercent(m.gainPct!).text, '+33.33%');
  assert.equal(m.term, 'long');
  assert.equal(m.year, 2026);

  const noCost = computeSaleMetrics(TSLA_SALE);
  assert.equal(noCost.cost, null);
  assert.equal(noCost.gain, null);
  assert.equal(noCost.proceeds.toFixed(2), '600.00');
  assert.equal(noCost.term, 'unknown');
});

test('[E47] [R90] [R94] year totals, the missing-cost note, year list and default year', () => {
  const s = summarizeSales(E47_SALES, 2026);
  assert.equal(s.count, 3);
  assert.equal(s.shortTerm.toFixed(0), '-100');
  assert.equal(s.longTerm.toFixed(0), '250');
  assert.equal(s.net.toFixed(0), '150');
  assert.equal(s.missingCostCount, 1);
  assert.equal(salesTotalsNote(s), '1 sale without cost basis not totaled');

  // A sale with cost but no buy date counts in net only
  const unknownTerm: Sale = { ...TSLA_SALE, id: 's-t2', costBasis: '250' };
  const s2 = summarizeSales([AAPL_SALE, unknownTerm], null);
  assert.equal(s2.unknownTerm.toFixed(0), '100');
  assert.equal(s2.net.toFixed(0), '350');
  assert.equal(salesTotalsNote(s2), '1 without buy date counted in net only');

  // Other years are left out
  assert.equal(summarizeSales(E47_SALES, 2025).count, 0);
  assert.equal(salesTotalsNote(summarizeSales([AAPL_SALE], 2026)), null);

  const older: Sale = { ...MSFT_SALE, id: 's-old', buyDate: '2023-01-05', sellDate: '2024-02-02' };
  assert.deepEqual(salesYears([...E47_SALES, older]), [2026, 2024]);
  assert.equal(defaultSalesYear([...E47_SALES, older], TODAY), 2026);
  assert.equal(defaultSalesYear([older], TODAY), 2024);
  assert.equal(defaultSalesYear([], TODAY), null);

  // R94: newest sell date first; same date -> most recently recorded first
  const sameDay: Sale = { ...AAPL_SALE, id: 's-same', ticker: 'GOOG' };
  assert.deepEqual(
    sortSalesNewestFirst([...E47_SALES, sameDay]).map((x) => x.id),
    ['s-same', 's-aapl', 's-msft', 's-tsla'],
  );
});

test('[R91] [R92] sell price and sell date validation messages', () => {
  assert.deepEqual(validateSellPrice('$1,234.5'), { ok: true, value: '1234.5' });
  assert.equal(validateSellPrice('0').ok, false);
  assert.equal(validateSellPrice('').ok, false);
  assert.equal(validateSellPrice('1.12345').ok, false);
  assert.equal((validateSellPrice('abc') as { error: string }).error, MESSAGES.invalidSellPrice);

  assert.deepEqual(validateSellDate('2026-12-16', null, TODAY), { ok: true, value: '2026-12-16' });
  assert.equal(validateSellDate('2026-12-17', null, TODAY).ok, false); // future
  assert.equal(validateSellDate('2026-05-01', '2026-06-01', TODAY).ok, false); // before buy
  assert.deepEqual(validateSellDate('2026-06-01', '2026-06-01', TODAY), { ok: true, value: '2026-06-01' });
  assert.equal((validateSellDate('', null, TODAY) as { error: string }).error, MESSAGES.invalidSellDate);
});

test('[E48] [R91] sell_lot: card text, partial sale shrinks the lot, full sale removes it', () => {
  const holdings: Holding[] = [
    { ticker: 'AAPL', lots: [{ quantity: '10', costBasis: '150', buyDate: '2024-03-03' }] },
  ];

  const partial = prepareWriteToolCall(
    'sell_lot',
    { ticker: 'aapl', lot: 1, quantity: '4', sellPrice: '200' },
    holdings,
    TODAY,
  );
  assert.ok(partial.ok);
  assert.equal(partial.description, 'Sell AAPL lot 1: 4 shares of 10 @ $200.00 on Dec 16, 2026');
  assert.deepEqual(partial.normalizedArgs, {
    ticker: 'AAPL',
    lot: 1,
    quantity: '4',
    sellPrice: '200',
    sellDate: '2026-12-16',
  });

  const applied = sellLotFromHoldings(holdings, 'AAPL', 1, '4', '200', '2026-12-16', 'id-1');
  assert.ok(applied);
  assert.equal(applied.removedHolding, false);
  assert.deepEqual(applied.holdings, [
    { ticker: 'AAPL', lots: [{ quantity: '6', costBasis: '150', buyDate: '2024-03-03' }] },
  ]);
  assert.deepEqual(applied.sale, {
    id: 'id-1',
    ticker: 'AAPL',
    quantity: '4',
    costBasis: '150',
    buyDate: '2024-03-03',
    sellPrice: '200',
    sellDate: '2026-12-16',
  });

  // Whole lot (quantity omitted) of a single-lot holding
  const all = prepareWriteToolCall('sell_lot', { ticker: 'AAPL', lot: 1, sellPrice: '200' }, holdings, TODAY);
  assert.ok(all.ok);
  assert.equal(all.description, 'Sell AAPL lot 1: 10 shares @ $200.00 on Dec 16, 2026 (removes AAPL holding)');
  const allApplied = sellLotFromHoldings(holdings, 'AAPL', 1, '10', '200', '2026-12-16', 'id-2');
  assert.ok(allApplied);
  assert.equal(allApplied.removedHolding, true);
  assert.deepEqual(allApplied.holdings, []);

  // Too many shares, bad lot, sell date before the lot's buy date
  const tooMany = prepareWriteToolCall(
    'sell_lot',
    { ticker: 'AAPL', lot: 1, quantity: '12', sellPrice: '200' },
    holdings,
    TODAY,
  );
  assert.deepEqual(tooMany, { ok: false, error: "AAPL lot 1 has 10 shares; can't sell 12." });
  assert.equal(sellLotFromHoldings(holdings, 'AAPL', 1, '12', '200', TODAY, 'x'), null);
  assert.equal(prepareWriteToolCall('sell_lot', { ticker: 'AAPL', lot: 2, sellPrice: '200' }, holdings, TODAY).ok, false);
  const early = prepareWriteToolCall(
    'sell_lot',
    { ticker: 'AAPL', lot: 1, sellPrice: '200', sellDate: '2024-01-01' },
    holdings,
    TODAY,
  );
  assert.deepEqual(early, { ok: false, error: MESSAGES.invalidSellDate });
});

test('[E49] [R92] record_sale, update_sale and remove_sale cards and rejections', () => {
  const rec = prepareWriteToolCall(
    'record_sale',
    {
      ticker: 'nvda',
      quantity: '3',
      sellPrice: '130',
      sellDate: '2026-11-05',
      costBasis: '100',
      buyDate: '2025-01-10',
    },
    [],
    TODAY,
  );
  assert.ok(rec.ok);
  assert.equal(
    rec.description,
    'Record sale: NVDA, 3 shares @ $130.00 on Nov 5, 2026, cost $100.00, bought Jan 10, 2025',
  );
  assert.deepEqual(rec.normalizedArgs, {
    ticker: 'NVDA',
    quantity: '3',
    costBasis: '100',
    buyDate: '2025-01-10',
    sellPrice: '130',
    sellDate: '2026-11-05',
  });

  const future = prepareWriteToolCall(
    'record_sale',
    { ticker: 'NVDA', quantity: '3', sellPrice: '130', sellDate: '2026-12-31' },
    [],
    TODAY,
  );
  assert.deepEqual(future, { ok: false, error: MESSAGES.invalidSellDate });
  const beforeBuy = prepareWriteToolCall(
    'record_sale',
    { ticker: 'NVDA', quantity: '3', sellPrice: '130', sellDate: '2024-12-31', buyDate: '2025-01-10' },
    [],
    TODAY,
  );
  assert.deepEqual(beforeBuy, { ok: false, error: MESSAGES.invalidSellDate });

  // Sale numbers come from the newest-first order: 1 = AAPL (Dec 10), 2 = MSFT, 3 = TSLA
  const upd = prepareWriteToolCall(
    'update_sale',
    { sale: 2, sellPrice: '405', buyDate: '' },
    [],
    TODAY,
    E47_SALES,
  );
  assert.ok(upd.ok);
  assert.equal(upd.description, 'Update sale 2 (MSFT): clear buy date, sold @ $405.00');
  assert.deepEqual(upd.normalizedArgs, {
    id: 's-msft',
    updatedSale: { ...MSFT_SALE, buyDate: null, sellPrice: '405' },
  });
  assert.equal(prepareWriteToolCall('update_sale', { sale: 2 }, [], TODAY, E47_SALES).ok, false);
  assert.equal(prepareWriteToolCall('update_sale', { sale: 4, quantity: '1' }, [], TODAY, E47_SALES).ok, false);

  const rem = prepareWriteToolCall('remove_sale', { sale: 3 }, [], TODAY, E47_SALES);
  assert.ok(rem.ok);
  assert.equal(rem.description, 'Remove sale 3: TSLA, 2 shares @ $300.00 on Jul 15, 2026');
  assert.deepEqual(rem.normalizedArgs, { id: 's-tsla' });
});

test('[E50] [R93] [R42] get_sales totals, numbering, wash-sale hint, and the chat summary line', () => {
  const ctx = makeCtx({
    sales: E47_SALES,
    holdings: [
      { ticker: 'AAPL', lots: [{ quantity: '10', costBasis: '150', buyDate: '2024-03-03' }] },
      { ticker: 'MSFT', lots: [{ quantity: '5', costBasis: '395', buyDate: '2026-09-20' }] },
    ],
  });
  const out = executeReadTool('get_sales', { year: 2026 }, ctx) as {
    years: number[];
    totals: Record<string, unknown>;
    sales: Array<Record<string, unknown>>;
  };
  assert.deepEqual(out.years, [2026]);
  assert.deepEqual(out.totals, {
    year: 2026,
    sales: 3,
    shortTerm: '-$100.00',
    longTerm: '+$250.00',
    net: '+$150.00',
    note: '1 sale without cost basis not totaled',
  });
  assert.deepEqual(
    out.sales.map((s) => [s.sale, s.ticker, s.term, s.possibleWashSale]),
    [
      [1, 'AAPL', 'Long-term', false],
      [2, 'MSFT', 'Short-term', true],
      [3, 'TSLA', 'Unknown', false],
    ],
  );
  assert.deepEqual(out.sales[0], {
    sale: 1,
    ticker: 'AAPL',
    quantity: '5',
    buyDate: '2024-03-03',
    sellDate: '2026-12-10',
    costBasis: '$150.00',
    sellPrice: '$200.00',
    cost: '$750.00',
    proceeds: '$1,000.00',
    gain: '+$250.00',
    gainPercent: '+33.33%',
    term: 'Long-term',
    possibleWashSale: false,
  });
  assert.equal(out.sales[2]!.gain, null);

  // Without the replacement lot there is no wash-sale hint; a gain never has one
  assert.equal(possibleWashSale(MSFT_SALE, [], E47_SALES), false);
  assert.equal(possibleWashSale(AAPL_SALE, ctx.holdings, E47_SALES), false);
  // A later-sold lot bought inside the window also counts
  const rebuy: Sale = { ...MSFT_SALE, id: 's-m2', buyDate: '2026-09-25', sellDate: '2026-10-30' };
  assert.equal(possibleWashSale(MSFT_SALE, [], [...E47_SALES, rebuy]), true);

  const all = executeReadTool('get_sales', {}, ctx) as { totals: { year: unknown } };
  assert.equal(all.totals.year, 'all');
  assert.ok('error' in (executeReadTool('get_sales', { year: 'abc' }, ctx) as object));

  const summary = buildChatContextSummary(ctx);
  assert.match(summary, /Realized gains 2026: net \+\$150 \(short-term -\$100, long-term \+\$250; 3 sales; 1 sale without cost basis not totaled\)/);
  assert.doesNotMatch(buildChatContextSummary(makeCtx()), /Realized gains/);
});

test('[R69] [R71] [D16] sales round-trip through export and import; invalid sales name the problem', () => {
  const file = buildExportFile(
    [{ ticker: 'AAPL', lots: [{ quantity: '10', costBasis: '150', buyDate: '2024-03-03' }] }],
    {},
    nyDateTimeToUtcMs(TODAY, 12, 0),
    E47_SALES,
  );
  assert.equal(file.sales.length, 3);
  assert.ok(!('id' in file.sales[0]!));
  assert.deepEqual(file.sales[2], {
    ticker: 'TSLA',
    quantity: '2',
    costBasis: null,
    buyDate: null,
    sellPrice: '300',
    sellDate: '2026-07-15',
  });

  const parsed = validateAndParseImport(JSON.stringify(file), TODAY);
  assert.ok(parsed.ok);
  assert.deepEqual(parsed.value.sales, file.sales);

  // Older export without "sales"
  const { sales: _dropped, ...legacy } = file;
  const legacyParsed = validateAndParseImport(JSON.stringify(legacy), TODAY);
  assert.ok(legacyParsed.ok);
  assert.deepEqual(legacyParsed.value.sales, []);

  const bad = { ...file, sales: [file.sales[0], { ...file.sales[1], sellDate: '2026-05-01' }] };
  const badRes = validateAndParseImport(JSON.stringify(bad), TODAY);
  assert.deepEqual(badRes, { ok: false, error: `Sale #2 (MSFT): ${MESSAGES.invalidSellDate}` });
  const notArray = validateAndParseImport(JSON.stringify({ ...file, sales: {} }), TODAY);
  assert.deepEqual(notArray, { ok: false, error: 'Invalid backup file: "sales" must be an array.' });
});

test('[R89] [D20] stored sales load with their ids, invalid entries are dropped, old state has none', () => {
  const raw = JSON.stringify({
    holdings: [{ ticker: 'AAPL', lots: [{ quantity: '10', costBasis: '150', buyDate: null }] }],
    sales: [
      AAPL_SALE,
      { ticker: 'MSFT', quantity: '1', sellPrice: '10', sellDate: '2026-01-02' }, // no id -> gets one
      { ...MSFT_SALE, id: 'bad', quantity: '0' }, // invalid -> dropped
    ],
  });
  const state = parsePersistedState(raw, TODAY);
  assert.equal(state.sales.length, 2);
  assert.deepEqual(state.sales[0], AAPL_SALE);
  assert.equal(state.sales[1]!.ticker, 'MSFT');
  assert.equal(state.sales[1]!.costBasis, null);
  assert.ok(state.sales[1]!.id.length > 0);

  const old = parsePersistedState(JSON.stringify({ holdings: [] }), TODAY);
  assert.deepEqual(old.sales, []);
});
