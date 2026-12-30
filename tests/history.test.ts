import test from 'node:test';
import assert from 'node:assert/strict';
import { formatAxisLabel, formatHourLabel, formatPointTime } from '../src/chartView.js';

import {
  buildPortfolioSeries,
  buildTickerSeries,
  computeGridlines,
  computeRangeChange,
  formatPointPurchases,
  horizonCutoffNyDate,
  type TickerHistoryMap,
} from '../src/history.js';
import {
  evaluateCacheFreshness,
  extend1DWithQuote,
  hasSplitOrAdjustmentMismatch,
  horizonToBucket,
  INTRADAY_FORMAT,
  RateLimiter,
  syncBucketForTicker,
} from '../src/historySource.js';
import { MemoryHistoryStore, seriesKey } from '../src/historyStore.js';
import { formatMoney, formatSignedMoney, formatSignedPercent } from '../src/logic.js';
import { nyDateTimeToUtcMs } from '../src/marketCalendar.js';
import type { CachedSeries, HistoryBucket, HistoryPoint, Holding, Quote } from '../src/types.js';

function makeSeries(
  ticker: string,
  bucket: HistoryBucket,
  entries: Array<[string, string, number?, number?]>,
): CachedSeries {
  const points: HistoryPoint[] = entries.map(([nyDate, close, h = 16, m = 0]) => ({
    nyDate,
    close,
    time: nyDateTimeToUtcMs(nyDate, h, m),
  }));
  return {
    key: seriesKey(ticker, bucket),
    ticker,
    bucket,
    points,
    newestTime: points.length > 0 ? points[points.length - 1]!.time : 0,
    updatedAt: points.length > 0 ? points[points.length - 1]!.time : 0,
    sessionDate: bucket === '1D' && points.length > 0 ? points[points.length - 1]!.nyDate : undefined,
    intradayFormat: bucket === '1D' || bucket === '5D' ? INTRADAY_FORMAT : undefined,
  };
}

/** 5-minute bars stamped at bar end (D9) from `fromMin` to `toMin` minutes after midnight ET. */
function fiveMinBars(nyDate: string, fromMin: number, toMin: number, close: string): Array<[string, string, number, number]> {
  const out: Array<[string, string, number, number]> = [];
  for (let m = fromMin; m <= toMin; m += 5) out.push([nyDate, close, Math.floor(m / 60), m % 60]);
  return out;
}

test('[R33] [R70] [D9] 2M-5M start n calendar months back, use the daily 1Y cache, and draw month lines', () => {
  const now = nyDateTimeToUtcMs('2026-12-16', 12, 0);
  assert.equal(horizonCutoffNyDate('2M', now), '2026-10-16');
  assert.equal(horizonCutoffNyDate('3M', now), '2026-09-16');
  assert.equal(horizonCutoffNyDate('4M', now), '2026-08-16');
  assert.equal(horizonCutoffNyDate('5M', now), '2026-07-16');
  for (const h of ['2M', '3M', '4M', '5M'] as const) {
    assert.equal(horizonToBucket(h), '1Y');
  }
  const pts = ['2026-10-29', '2026-10-30', '2026-11-02', '2026-11-03', '2026-12-01'].map((d) => ({
    time: nyDateTimeToUtcMs(d, 16, 0),
    nyDate: d,
    value: { toNumber: () => 100 } as never,
    purchases: [],
  }));
  assert.deepEqual(computeGridlines(pts, '2M'), [
    { index: 2, strong: false },
    { index: 4, strong: false },
  ]);
});

test('[E12] [R32] [R35] 1M portfolio chart change +8.11% (+$300)', () => {
  const holdings: Holding[] = [
    { ticker: 'AAPL', lots: [{ quantity: '10', costBasis: null, buyDate: null }] },
    { ticker: 'MSFT', lots: [{ quantity: '5', costBasis: null, buyDate: null }] },
  ];
  const now = nyDateTimeToUtcMs('2026-11-29', 12, 0);
  const quotes: Record<string, Quote> = {
    AAPL: { ticker: 'AAPL', price: '200', prevClose: '195', asOf: nyDateTimeToUtcMs('2026-11-27', 13, 0) },
    MSFT: { ticker: 'MSFT', price: '400', prevClose: '395', asOf: nyDateTimeToUtcMs('2026-11-27', 13, 0) },
  };
  const history: TickerHistoryMap = {
    AAPL: {
      '1Y': makeSeries('AAPL', '1Y', [
        ['2026-11-02', '180'],
        ['2026-11-27', '200'],
      ]),
    },
    MSFT: {
      '1Y': makeSeries('MSFT', '1Y', [
        ['2026-11-02', '380'],
        ['2026-11-27', '400'],
      ]),
    },
  };

  const res = buildPortfolioSeries(holdings, quotes, history, '1M', now);
  assert.equal(formatMoney(res.points[0]!.value, true), '$3,700');
  assert.equal(formatMoney(res.points[res.points.length - 1]!.value, true), '$4,000');
  assert.equal(formatSignedPercent(res.change!.pctChange!).text, '+8.11%');
  assert.equal(formatSignedMoney(res.change!.dollarChange, true).text, '+$300');
  assert.equal(res.hasAnyBuyDate, false);
});

test('[E23] [R35] [R11] 1D chart measures change from previous close with dashed reference line', () => {
  const holdings: Holding[] = [
    { ticker: 'AAPL', lots: [{ quantity: '10', costBasis: '150', buyDate: null }] },
  ];
  const now = nyDateTimeToUtcMs('2026-11-27', 12, 0);
  const quotes: Record<string, Quote> = {
    AAPL: { ticker: 'AAPL', price: '200', prevClose: '190', asOf: now },
  };
  const history: TickerHistoryMap = {
    AAPL: {
      '1D': makeSeries('AAPL', '1D', [
        ['2026-11-27', '195', 9, 30],
        ['2026-11-27', '198', 11, 0],
      ]),
    },
  };

  const res = buildPortfolioSeries(holdings, quotes, history, '1D', now);
  assert.equal(res.change!.usedPrevClose, true);
  assert.equal(formatMoney(res.previousClose!, true), '$1,900');
  assert.equal(formatSignedPercent(res.change!.pctChange!).text, '+5.26%');
  assert.equal(formatSignedMoney(res.change!.dollarChange, true).text, '+$100');
});

test('[E24] [R67] range selection computes change between selected points', () => {
  const holdings: Holding[] = [
    { ticker: 'AAPL', lots: [{ quantity: '10', costBasis: null, buyDate: null }] },
  ];
  const now = nyDateTimeToUtcMs('2026-11-29', 12, 0);
  const history: TickerHistoryMap = {
    AAPL: {
      '1Y': makeSeries('AAPL', '1Y', [
        ['2026-11-02', '370'],
        ['2026-11-03', '380'],
        ['2026-11-20', '399'],
        ['2026-11-27', '400'],
      ]),
    },
  };
  const series = buildPortfolioSeries(holdings, {}, history, '1M', now);
  const sel = computeRangeChange(series.points, 1, 2)!;
  assert.equal(formatSignedPercent(sel.pctChange!).text, '+5.00%');
  assert.equal(formatSignedMoney(sel.dollarChange, true).text, '+$190');
});

test('[E25] [R32] [R35] [R37] buyDate step-up excludes purchased shares from change and delays start when all lots have buyDates', () => {
  const now = nyDateTimeToUtcMs('2026-11-29', 12, 0);
  const history: TickerHistoryMap = {
    GOOG: {
      '1Y': makeSeries('GOOG', '1Y', [
        ['2026-11-06', '240'],
        ['2026-11-09', '250'],
        ['2026-11-10', '260'],
        ['2026-11-11', '262'],
      ]),
    },
  };

  // Case 1: lot 1 has no buyDate, lot 2 bought Nov 10
  const holdings1: Holding[] = [
    {
      ticker: 'GOOG',
      lots: [
        { quantity: '10', costBasis: null, buyDate: null },
        { quantity: '5', costBasis: '255', buyDate: '2026-11-10' },
      ],
    },
  ];
  const res1 = buildPortfolioSeries(holdings1, {}, history, '1M', now);
  assert.deepEqual(
    res1.points.map((p) => formatMoney(p.value, true)),
    ['$2,400', '$2,500', '$3,900', '$3,930'],
  );
  assert.equal(formatMoney(res1.change!.purchasedInRange, true), '$1,300');
  assert.equal(formatSignedMoney(res1.change!.dollarChange, true).text, '+$230');
  assert.equal(formatSignedPercent(res1.change!.pctChange!).text, '+6.22%');
  assert.equal(res1.hasAnyBuyDate, true);

  // Case 2: lot 1 was ALSO bought Nov 10 -> line starts Nov 10 (R37)
  const holdings2: Holding[] = [
    {
      ticker: 'GOOG',
      lots: [
        { quantity: '10', costBasis: null, buyDate: '2026-11-10' },
        { quantity: '5', costBasis: '255', buyDate: '2026-11-10' },
      ],
    },
  ];
  const res2 = buildPortfolioSeries(holdings2, {}, history, '1M', now);
  assert.equal(res2.points[0]!.nyDate, '2026-11-10');
  assert.equal(res2.points.length, 2);
});

test('[E26] [R68] [R64] shared purchase marker tooltip for Portfolio and single-ticker charts', () => {
  const now = nyDateTimeToUtcMs('2026-11-29', 12, 0);
  const holdings: Holding[] = [
    {
      ticker: 'GOOG',
      lots: [
        { quantity: '10', costBasis: null, buyDate: null },
        { quantity: '5', costBasis: '255', buyDate: '2026-11-10' },
      ],
    },
    {
      ticker: 'VOO',
      lots: [
        { quantity: '1', costBasis: null, buyDate: null },
        { quantity: '2', costBasis: null, buyDate: '2026-11-10' },
      ],
    },
  ];
  const history: TickerHistoryMap = {
    GOOG: {
      '1Y': makeSeries('GOOG', '1Y', [
        ['2026-11-09', '250'],
        ['2026-11-10', '260'],
      ]),
    },
    VOO: {
      '1Y': makeSeries('VOO', '1Y', [
        ['2026-11-09', '500'],
        ['2026-11-10', '510'],
      ]),
    },
  };

  const port = buildPortfolioSeries(holdings, {}, history, '1M', now);
  const nov10Port = port.points.find((p) => p.nyDate === '2026-11-10')!;
  assert.equal(formatPointPurchases(nov10Port.purchases, 'portfolio'), 'Bought GOOG 5 sh, VOO 2 sh');

  const googChart = buildTickerSeries(holdings[0]!, undefined, history, '1M', now);
  const nov10Goog = googChart.points.find((p) => p.nyDate === '2026-11-10')!;
  assert.equal(formatPointPurchases(nov10Goog.purchases, 'ticker'), 'Bought 5 sh @ $255.00');
});

test('[E55] [R70] [D10] 1D marks every whole hour through the close regardless of available prices', () => {
  for (const [nyDate, close] of [['2026-12-07', 16], ['2026-06-08', 16], ['2026-11-27', 13]] as const) {
    const point = (h: number, m: number) => ({ nyDate, time: nyDateTimeToUtcMs(nyDate, h, m) });
    const expected = Array.from({ length: close - 9 }, (_, i) => ({ time: point(10 + i, 0).time }));
    const lines = computeGridlines([point(9, 30)], '1D');
    assert.deepEqual(lines, expected);
    const labels = lines.map(line => 'time' in line && formatHourLabel(line.time, point(close, 0).time));
    assert.deepEqual(labels, close === 13 ? ['7 AM', '8 AM', '9 AM', '']
      : ['7 AM', '8 AM', '9 AM', '10 AM', '11 AM', '12 PM', '']);
    assert.deepEqual(computeGridlines([point(9, 30), point(11, 20)], '1D'), expected);
    assert.deepEqual(computeGridlines([point(9, 30), point(close, 0)], '1D'), expected);
  }
  assert.deepEqual(computeGridlines([], '1D'), []);
});

test('[E56] [R70] [D10] 5D labels each trading day once, including a partial last session', () => {
  const points = [18, 18, 21, 21, 22, 22, 23, 23, 24].map((day, i) => {
    const nyDate = `2026-12-${day}`;
    return { nyDate, time: nyDateTimeToUtcMs(nyDate, i % 2 ? 13 : 9, 30) };
  });
  const lines = computeGridlines(points, '5D');
  assert.deepEqual(lines, [0, 2, 4, 6, 8].map(index => ({ index, strong: false })));
  assert.deepEqual(lines.map(line => 'index' in line && formatAxisLabel(points[line.index]!, '5D')),
    ['Dec 18', 'Dec 21', 'Dec 22', 'Dec 23', 'Dec 24']);
  assert.deepEqual(computeGridlines(points.slice(0, 1), '5D'), [{ index: 0, strong: false }]);
  assert.deepEqual(computeGridlines([], '5D'), []);
});

test('[E28] [R70] vertical gridlines for 1Y (month, Jan stronger), 1M (day), and 5Y (year), never at index 0', () => {
  const makePts = (dates: string[]) =>
    dates.map((d) => ({
      time: nyDateTimeToUtcMs(d, 16, 0),
      nyDate: d,
      value: { toNumber: () => 100 } as never,
      purchases: [],
    }));

  // 1Y: Dec 1 2025 -> Nov 27 2026
  const pts1Y = makePts([
    '2025-12-01',
    '2025-12-15',
    '2026-01-02',
    '2026-02-02',
    '2026-03-02',
  ]);
  const gl1Y = computeGridlines(pts1Y, '1Y');
  assert.deepEqual(gl1Y, [
    { index: 2, strong: true }, // January (new year -> stronger)
    { index: 3, strong: false },
    { index: 4, strong: false },
  ]);

  // 1M: each trading day after the first, new month stronger
  const pts1M = makePts(['2026-10-30', '2026-11-02', '2026-11-03']);
  assert.deepEqual(computeGridlines(pts1M, '1M'), [
    { index: 1, strong: true },
    { index: 2, strong: false },
  ]);

  // 5Y: year lines only
  const pts5Y = makePts(['2024-06-01', '2024-12-01', '2025-01-06', '2026-01-05']);
  assert.deepEqual(computeGridlines(pts5Y, '5Y'), [
    { index: 2, strong: false },
    { index: 3, strong: false },
  ]);
});

test('[D10] [R37] 1D excludes holding on older session; newly listed holding bought after IPO does not delay start', () => {
  const now = nyDateTimeToUtcMs('2026-11-27', 12, 0);
  const holdings: Holding[] = [
    { ticker: 'AAPL', lots: [{ quantity: '10', costBasis: null, buyDate: null }] },
    { ticker: 'OLD', lots: [{ quantity: '5', costBasis: null, buyDate: null }] },
  ];
  const history: TickerHistoryMap = {
    AAPL: { '1D': makeSeries('AAPL', '1D', [['2026-11-27', '200', 10, 0]]) },
    OLD: { '1D': makeSeries('OLD', '1D', [['2026-11-25', '50', 10, 0]]) },
  };
  const res = buildPortfolioSeries(holdings, {}, history, '1D', now);
  assert.deepEqual(res.excludedTickers, ['OLD']);
  assert.equal(res.points.length, 1);

  // R37: holding whose lots were all bought on or after its first price does not delay start
  const h2: Holding[] = [
    { ticker: 'AAPL', lots: [{ quantity: '10', costBasis: null, buyDate: null }] },
    { ticker: 'NEWIPO', lots: [{ quantity: '5', costBasis: '100', buyDate: '2026-11-20' }] },
  ];
  const hist2: TickerHistoryMap = {
    AAPL: {
      '1Y': makeSeries('AAPL', '1Y', [
        ['2026-11-05', '180'],
        ['2026-11-15', '190'],
        ['2026-11-20', '200'],
      ]),
    },
    NEWIPO: {
      '1Y': makeSeries('NEWIPO', '1Y', [
        ['2026-11-15', '95'],
        ['2026-11-20', '100'],
      ]),
    },
  };
  const res2 = buildPortfolioSeries(h2, {}, hist2, '1M', now);
  assert.equal(res2.points[0]!.nyDate, '2026-11-05');
  assert.equal(formatMoney(res2.points[0]!.value, true), '$1,800');
  assert.equal(formatMoney(res2.points[2]!.value, true), '$2,500');
});

test('[R39] 1D cache freshness, split detection refetch, and 1D quote extension', async () => {
  // 1D saved after close -> fresh until next session opens
  const afterClose = nyDateTimeToUtcMs('2026-11-25', 16, 30);
  const cachedAfterClose: CachedSeries = {
    ...makeSeries('AAPL', '1D', fiveMinBars('2026-11-25', 9 * 60 + 35, 16 * 60, '200')),
    updatedAt: afterClose,
    sessionDate: '2026-11-25',
  };
  // Still closed on Thanksgiving Nov 26 -> fresh!
  assert.equal(
    evaluateCacheFreshness(cachedAfterClose, '1D', nyDateTimeToUtcMs('2026-11-26', 11, 0)),
    'fresh',
  );
  // New session opens Friday Nov 27 at 09:30 -> discard_and_refetch!
  assert.equal(
    evaluateCacheFreshness(cachedAfterClose, '1D', nyDateTimeToUtcMs('2026-11-27', 9, 35)),
    'discard_and_refetch',
  );

  // Split detection triggers full refetch (R39)
  const store = new MemoryHistoryStore();
  const initial = makeSeries('NVDA', '1Y', [
    ['2026-11-20', '1000'],
    ['2026-11-23', '1020'],
    ['2026-11-24', '1040'],
  ]);
  initial.updatedAt = nyDateTimeToUtcMs('2026-11-24', 16, 5);
  await store.put(initial);

  assert.equal(
    hasSplitOrAdjustmentMismatch(initial.points, [
      { nyDate: '2026-11-24', close: '104', time: nyDateTimeToUtcMs('2026-11-24', 16, 0) },
    ]),
    true,
  );

  const calls: string[] = [];
  const fakeFetch: typeof fetch = async (input) => {
    const url = String(input);
    calls.push(url);
    const values = url.includes('start_date=')
      ? [
          { datetime: '2026-11-24', close: '104' }, // 10:1 split!
          { datetime: '2026-11-25', close: '106' },
        ]
      : [
          { datetime: '2026-11-20', close: '100' },
          { datetime: '2026-11-23', close: '102' },
          { datetime: '2026-11-24', close: '104' },
          { datetime: '2026-11-25', close: '106' },
        ];
    return new Response(JSON.stringify({ status: 'ok', values }), { status: 200 });
  };

  const limiter = new RateLimiter(8, 60_000, () => 0, async () => {});
  const syncRes = await syncBucketForTicker('NVDA', '1Y', 'key', store, limiter, {
    fetchImpl: fakeFetch,
    nowFn: () => nyDateTimeToUtcMs('2026-11-25', 17, 0),
  });
  assert.equal(syncRes.status, 'ok');
  assert.equal(calls.length, 2); // 1 incremental + 1 full refetch after split detected!
  const stored = await store.get('NVDA', '1Y');
  assert.equal(stored!.points[0]!.close, '100');
  assert.equal(stored!.points[3]!.close, '106');

  // Extend 1D with live quote
  const sessTime = nyDateTimeToUtcMs('2026-11-27', 11, 0);
  await store.put(makeSeries('AAPL', '1D', [['2026-11-27', '199', 10, 0]]));
  const ext = await extend1DWithQuote(
    { ticker: 'AAPL', price: '201', prevClose: '195', asOf: sessTime },
    store,
    sessTime,
  );
  assert.equal(ext!.points.length, 2);
  assert.equal(ext!.points[1]!.close, '201');
});

test('[E36] [R68] [R32] a weekend buyDate is marked once, at the first trading point that counts the lot', () => {
  const now = nyDateTimeToUtcMs('2026-11-06', 12, 0);
  const holdings: Holding[] = [
    {
      ticker: 'GOOG',
      lots: [
        { quantity: '10', costBasis: null, buyDate: null },
        { quantity: '5', costBasis: null, buyDate: '2026-10-25' },
      ],
    },
  ];
  const history: TickerHistoryMap = {
    GOOG: {
      '1Y': makeSeries('GOOG', '1Y', [
        ['2026-10-23', '240'],
        ['2026-10-26', '250'],
        ['2026-10-27', '252'],
      ]),
    },
  };

  const port = buildPortfolioSeries(holdings, {}, history, '1M', now);
  const marked = port.points.filter((p) => p.purchases.length > 0);
  assert.equal(marked.length, 1);
  assert.equal(marked[0]!.nyDate, '2026-10-26');
  assert.equal(formatMoney(marked[0]!.value, true), '$3,750');
  const oct23 = port.points.find((p) => p.nyDate === '2026-10-23')!;
  assert.equal(formatMoney(oct23.value, true), '$2,400');
  assert.equal(oct23.purchases.length, 0);
});

test('[E38] [D10] the 1D x axis spans the whole session, so the line ends partway during the day', async () => {
  const { oneDayTimeDomain } = await import('../src/history.js');
  const day = '2026-12-07';
  const pts = [
    { time: nyDateTimeToUtcMs(day, 9, 30), nyDate: day },
    { time: nyDateTimeToUtcMs(day, 11, 0), nyDate: day },
    { time: nyDateTimeToUtcMs(day, 12, 36), nyDate: day },
  ];
  const d = oneDayTimeDomain(pts, '1D')!;
  assert.equal(d.start, nyDateTimeToUtcMs(day, 9, 30));
  assert.equal(d.end, nyDateTimeToUtcMs(day, 16, 0));
  const frac = (pts[2]!.time - d.start) / (d.end - d.start);
  assert.equal(frac.toFixed(3), (186 / 390).toFixed(3));

  assert.equal(formatAxisLabel({ time: d.start, nyDate: day }, '1D'), '6:30 AM');
  assert.equal(formatAxisLabel({ time: d.end, nyDate: day }, '1D'), '1:00 PM');
  assert.equal(formatPointTime(pts[2]!, '1D'), 'Dec 7, 9:36 AM PST');

  // Early close (day after Thanksgiving): 1:00 PM ET is 10:00 AM PST.
  const early = '2026-11-27';
  const e = oneDayTimeDomain([{ time: nyDateTimeToUtcMs(early, 10, 0), nyDate: early }], '1D')!;
  assert.equal(e.end, nyDateTimeToUtcMs(early, 13, 0));
  assert.equal(formatAxisLabel({ time: e.end, nyDate: early }, '1D'), '10:00 AM');

  const summer = { nyDate: '2026-06-08', time: nyDateTimeToUtcMs('2026-06-08', 9, 30) };
  assert.equal(formatAxisLabel(summer, '1D'), '6:30 AM');
  assert.equal(formatPointTime(summer, '1D'), 'Jun 8, 6:30 AM PDT');
  assert.equal(formatPointTime(summer, '5D'), 'Jun 8, 6:30 AM PDT');
  assert.equal(formatAxisLabel(summer, '5D'), 'Jun 8');
  assert.equal(formatPointTime(summer, '1M'), 'Jun 8, 2026');

  // Other horizons keep even spacing
  assert.equal(oneDayTimeDomain(pts, '5D'), null);
});


test('[R39] [D10] a mid-day 1D built only from quotes is refetched so the line starts at the open', () => {
  const now = nyDateTimeToUtcMs('2026-12-07', 12, 36);
  const quoteOnly: CachedSeries = {
    ...makeSeries('GOOG', '1D', [
      ['2026-12-07', '285.10', 11, 36],
      ['2026-12-07', '285.14', 11, 37],
    ]),
    updatedAt: nyDateTimeToUtcMs('2026-12-07', 12, 35),
    sessionDate: '2026-12-07',
  };
  assert.equal(evaluateCacheFreshness(quoteOnly, '1D', now), 'background_refetch');

  const fromOpen: CachedSeries = {
    ...makeSeries('GOOG', '1D', fiveMinBars('2026-12-07', 9 * 60 + 35, 12 * 60 + 35, '285.14')),
    updatedAt: nyDateTimeToUtcMs('2026-12-07', 12, 35),
    sessionDate: '2026-12-07',
  };
  assert.equal(evaluateCacheFreshness(fromOpen, '1D', now), 'fresh');
});

test('[E39] [D9] [R39] intraday bars are stamped at their end; gaps and old caches are refetched; the live tail is kept', async () => {
  const { intradayBarEndTime, fetchTimeSeries } = await import('../src/historySource.js');
  const day = '2026-12-07';
  // 12:10 5-minute bar -> 12:15; 15:30 30-minute bar -> 16:00; capped at the close
  assert.equal(intradayBarEndTime(nyDateTimeToUtcMs(day, 12, 10), day, 5), nyDateTimeToUtcMs(day, 12, 15));
  assert.equal(intradayBarEndTime(nyDateTimeToUtcMs(day, 15, 30), day, 30), nyDateTimeToUtcMs(day, 16, 0));
  assert.equal(intradayBarEndTime(nyDateTimeToUtcMs('2026-11-27', 12, 45), '2026-11-27', 30), nyDateTimeToUtcMs('2026-11-27', 13, 0));

  const fakeFetch: typeof fetch = async () =>
    new Response(
      JSON.stringify({
        status: 'ok',
        values: [
          { datetime: '2026-12-07 12:05:00', close: '140.04' },
          { datetime: '2026-12-07 12:10:00', close: '139.80' },
        ],
      }),
      { status: 200 },
    );
  const res = await fetchTimeSeries('GWRE', '1D', 'KEY', { fetchImpl: fakeFetch });
  assert.equal(res.status, 'ok');
  if (res.status === 'ok') {
    assert.deepEqual(
      res.points.map((p) => p.time),
      [nyDateTimeToUtcMs(day, 12, 10), nyDateTimeToUtcMs(day, 12, 15)],
    );
  }

  const now = nyDateTimeToUtcMs(day, 13, 19);
  // A 30-minute gap (app hidden 12:45-13:15) -> refetch
  const gapped: CachedSeries = {
    ...makeSeries('GOOG', '1D', [...fiveMinBars(day, 9 * 60 + 35, 12 * 60 + 45, '285'), [day, '286', 13, 15]]),
    updatedAt: nyDateTimeToUtcMs(day, 13, 15),
  };
  assert.equal(evaluateCacheFreshness(gapped, '1D', now), 'background_refetch');
  // A cache saved before bar-end stamping -> full refetch once
  const legacy: CachedSeries = { ...makeSeries('GOOG', '5D', [[day, '285', 12, 0]]), intradayFormat: undefined };
  assert.equal(evaluateCacheFreshness(legacy, '5D', now), 'missing');

  // Full 1D refetch keeps same-session quote points newer than the last fetched bar
  const store = new MemoryHistoryStore();
  await store.put({
    ...makeSeries('GWRE', '1D', [[day, '139.50', 12, 20], [day, '139.40', 12, 21]]),
    updatedAt: nyDateTimeToUtcMs(day, 12, 21),
  });
  const refetched = await syncBucketForTicker('GWRE', '1D', 'KEY', store, new RateLimiter(), {
    fetchImpl: fakeFetch,
    nowFn: () => nyDateTimeToUtcMs(day, 12, 22),
    force: true,
  });
  assert.ok(refetched.status === 'ok');
  if (refetched.status === 'ok') {
    assert.deepEqual(
      refetched.series!.points.map((p) => p.close),
      ['140.04', '139.8', '139.50', '139.40'],
    );
    assert.equal(refetched.series!.intradayFormat, INTRADAY_FORMAT);
  }
});

test('[E40] [D9] [D10] GOOG 1D starts at the open, never runs ahead of now, and keeps one point per 5 minutes', async () => {
  const day = '2026-12-08';
  const at = (h: number, m: number, s = 0) => nyDateTimeToUtcMs(day, h, m, s);
  const fakeFetch: typeof fetch = async () =>
    new Response(
      JSON.stringify({
        status: 'ok',
        values: [
          { datetime: `${day} 09:30:00`, open: '286.39', close: '283.58' },
          { datetime: `${day} 09:35:00`, open: '283.60', close: '285.20' },
          { datetime: `${day} 10:40:00`, open: '281.00', close: '280.03' },
          { datetime: `${day} 10:45:00`, open: '280.10', close: '280.60' }, // still running at 10:47:12
        ],
      }),
      { status: 200 },
    );
  const store = new MemoryHistoryStore();
  const fetched = await syncBucketForTicker('GOOG', '1D', 'KEY', store, new RateLimiter(), {
    fetchImpl: fakeFetch,
    nowFn: () => at(10, 47, 12),
    force: true,
  });
  assert.ok(fetched.status === 'ok');
  // Open at 09:30, bars at their end, the running bar at the fetch time (not 10:50)
  assert.deepEqual(
    fetched.series!.points.map((p) => [p.time, p.close]),
    [
      [at(9, 30), '286.39'],
      [at(9, 35), '283.58'],
      [at(9, 40), '285.2'],
      [at(10, 45), '280.03'],
      [at(10, 47, 12), '280.6'],
    ],
  );

  // Quote samples between bars (every refresh) are stored as they come
  let series = fetched.series!;
  for (const [h, m, s, price] of [
    [10, 49, 36, '279.96'],
    [10, 54, 36, '280.60'],
    [10, 57, 54, '279.90'],
    [11, 2, 48, '280.40'],
  ] as const) {
    const q: Quote = { ticker: 'GOOG', price, prevClose: '283.98', asOf: at(h, m, s) };
    series = (await extend1DWithQuote(q, store, at(h, m, s) + 1000))!;
  }

  const now = at(11, 3, 40);
  const quote: Quote = { ticker: 'GOOG', price: '280.59', prevClose: '283.98', asOf: at(11, 3, 36) };
  const holding: Holding = { ticker: 'GOOG', lots: [{ quantity: '1', costBasis: null, buyDate: null }] };
  const chart = buildTickerSeries(holding, quote, { GOOG: { '1D': series } }, '1D', now);
  assert.deepEqual(
    chart.points.map((p) => [p.time, p.value.toString()]),
    [
      [at(9, 30), '286.39'],
      [at(9, 35), '283.58'],
      [at(9, 40), '285.2'],
      [at(10, 45), '280.03'],
      [at(10, 50), '279.96'],
      [at(10, 55), '280.6'],
      [at(11, 0), '279.9'],
      [at(11, 3, 36), '280.59'], // the live price replaces the running slot's 11:02:48 sample
    ],
  );
  assert.equal(formatSignedPercent(chart.change!.pctChange!).text, '-1.19%');
});

test('[D10] today in 5D uses 30-minute points; the Portfolio 1D tail is one point per slot plus now', async () => {
  const { getRawPointsForHorizon } = await import('../src/history.js');
  const prevDay = '2026-12-07';
  const day = '2026-12-08';
  const now = nyDateTimeToUtcMs(day, 10, 17);
  const buckets = {
    '5D': makeSeries('GOOG', '5D', [
      [prevDay, '284', 9, 30],
      [prevDay, '285', 10, 0],
      [prevDay, '283.98', 16, 0],
    ]),
    '1D': makeSeries('GOOG', '1D', [[day, '286.39', 9, 30], ...fiveMinBars(day, 9 * 60 + 35, 10 * 60 + 15, '284')]),
  };
  const fiveDay = getRawPointsForHorizon(buckets, '5D', now).filter((p) => p.nyDate === day);
  assert.deepEqual(
    fiveDay.map((p) => p.time),
    [nyDateTimeToUtcMs(day, 9, 30), nyDateTimeToUtcMs(day, 10, 0), nyDateTimeToUtcMs(day, 10, 15)],
  );

  // Portfolio 1D: each holding's own sample inside the running slot gives way to the live endpoint
  const t = (h: number, m: number, s = 0) => nyDateTimeToUtcMs(day, h, m, s);
  const holdings: Holding[] = [
    { ticker: 'AAA', lots: [{ quantity: '10', costBasis: null, buyDate: null }] },
    { ticker: 'BBB', lots: [{ quantity: '1', costBasis: null, buyDate: null }] },
  ];
  const history: TickerHistoryMap = {
    AAA: { '1D': makeSeries('AAA', '1D', [[day, '100', 10, 45], [day, '101', 11, 1]]) },
    BBB: { '1D': makeSeries('BBB', '1D', [[day, '50', 10, 45], [day, '51', 11, 2]]) },
  };
  history.AAA!['1D']!.points[1]!.time = t(11, 1, 10);
  history.BBB!['1D']!.points[1]!.time = t(11, 2, 20);
  const quotes: Record<string, Quote> = {
    AAA: { ticker: 'AAA', price: '102', prevClose: '99', asOf: t(11, 3, 0) },
    BBB: { ticker: 'BBB', price: '52', prevClose: '49', asOf: t(11, 3, 30) },
  };
  const port = buildPortfolioSeries(holdings, quotes, history, '1D', t(11, 3, 40));
  assert.deepEqual(
    port.points.map((p) => [p.time, formatMoney(p.value, true)]),
    [
      [t(10, 45), '$1,050'],
      [t(11, 3, 30), '$1,072'],
    ],
  );
});

test('[E41] [D10] [R82] the 1D chart ends at the close: after-hours points are left out, the closing print is drawn at 1:00 PM PST', async () => {
  const { oneDayTimeDomain } = await import('../src/history.js');
  const day = '2026-12-09';
  const at = (h: number, m: number, s = 0) => nyDateTimeToUtcMs(day, h, m, s);
  const series = makeSeries('MU', '1D', [[day, '664.64', 9, 30], ...fiveMinBars(day, 9 * 60 + 35, 16 * 60, '727.40')]);
  // Saved before the fix: the closing print plus after-hours samples
  series.points.push(
    { time: at(16, 0) + 400, nyDate: day, close: '739.08' },
    { time: at(16, 5, 10), nyDate: day, close: '735.20' },
    { time: at(16, 26, 30), nyDate: day, close: '737.10' },
  );
  const holding: Holding = { ticker: 'MU', lots: [{ quantity: '50', costBasis: null, buyDate: null }] };
  const quote: Quote = { ticker: 'MU', price: '739.08', prevClose: '665.15', asOf: at(16, 0) + 400 };
  const chart = buildTickerSeries(holding, quote, { MU: { '1D': series } }, '1D', at(16, 27));
  assert.ok(chart.points.every((p) => p.time <= at(16, 0)));
  assert.deepEqual([chart.points.at(-1)!.time, chart.points.at(-1)!.value.toString()], [at(16, 0), '739.08']);
  assert.equal(formatSignedPercent(chart.change!.pctChange!).text, '+11.11%');
  assert.equal(oneDayTimeDomain(chart.points, '1D')!.end, at(16, 0));
  assert.equal(formatAxisLabel(chart.points.at(-1)!, '1D'), '1:00 PM');

  // A quote stamped after hours (used only when nothing else exists) is still drawn at the close
  const late: Quote = { ...quote, price: '737.10', asOf: at(16, 26, 58) };
  const chart2 = buildTickerSeries(holding, late, { MU: { '1D': series } }, '1D', at(16, 27));
  assert.equal(chart2.points.at(-1)!.time, at(16, 0));

  // The Portfolio 1D ends at the close too
  const port = buildPortfolioSeries([holding], { MU: late }, { MU: { '1D': series } }, '1D', at(16, 27));
  assert.equal(port.points.at(-1)!.time, at(16, 0));
});
