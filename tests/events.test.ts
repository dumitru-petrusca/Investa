import test from 'node:test';
import assert from 'node:assert/strict';

import {
  buildAnalystDistribution,
  buildRowPills,
  buildUpcomingStrip,
  clearFinnhubFailureWaits,
  computeAlerts,
  computeConsensus,
  computeEpsSurprise,
  evaluateNotifications,
  formatAnalystsLine,
  getEffectivePeers,
  syncEventsBackground,
} from '../src/events.js';
import { createEventsRateLimiter, parseFomcHtml } from '../src/eventsSource.js';
import type { TickerHistoryMap } from '../src/history.js';
import { seriesKey } from '../src/historyStore.js';
import { nyDateTimeToUtcMs } from '../src/marketCalendar.js';
import { defaultEventsCache } from '../src/storage.js';
import type { AnalystData, Holding, Quote } from '../src/types.js';

test('[E16] [R54] [R56] [R75] GWRE earnings strip text and short row pill with hover & screen-reader text', () => {
  const holdings: Holding[] = [
    { ticker: 'GWRE', lots: [{ quantity: '10', costBasis: null, buyDate: null }] },
  ];
  const cache = defaultEventsCache();
  cache.tickers.GWRE = {
    earnings: [{ date: '2026-12-03', hour: 'amc' }],
  };
  const now = nyDateTimeToUtcMs('2026-11-28', 12, 0);

  const strip = buildUpcomingStrip(holdings, cache, {}, {}, now);
  assert.equal(strip.length, 1);
  assert.equal(strip[0]!.kind, 'held-earnings');
  assert.equal(strip[0]!.text, 'Dec 3 · GWRE earnings (after close)');

  const pills = buildRowPills('GWRE', cache.tickers.GWRE, undefined, now);
  assert.equal(pills.length, 1);
  assert.equal(pills[0]!.label, 'Dec 3');
  assert.equal(pills[0]!.tone, 'held-earnings');
  assert.equal(pills[0]!.title, 'Earnings Dec 3 (after close)');
  assert.equal(`${pills[0]!.srPrefix ?? ''}${pills[0]!.label}`, 'Earnings Dec 3');
});

test('[E17] [E18] [R55] Plateau (±3% over 3M) and ATH (above every cached close) alerts', () => {
  const now = nyDateTimeToUtcMs('2026-11-29', 12, 0);
  const buckets: TickerHistoryMap[string] = {
    '1Y': {
      key: seriesKey('TEST', '1Y'),
      ticker: 'TEST',
      bucket: '1Y',
      points: [
        { nyDate: '2026-06-15', close: '90', time: nyDateTimeToUtcMs('2026-06-15', 16, 0) },
        { nyDate: '2026-08-30', close: '100', time: nyDateTimeToUtcMs('2026-08-30', 16, 0) },
        { nyDate: '2026-11-27', close: '101', time: nyDateTimeToUtcMs('2026-11-27', 16, 0) },
      ],
      newestTime: nyDateTimeToUtcMs('2026-11-27', 16, 0),
      updatedAt: now,
    },
    MAX: {
      key: seriesKey('TEST', 'MAX'),
      ticker: 'TEST',
      bucket: 'MAX',
      points: [
        { nyDate: '2024-01-01', close: '200', time: nyDateTimeToUtcMs('2024-01-01', 16, 0) },
        { nyDate: '2026-10-01', close: '250', time: nyDateTimeToUtcMs('2026-10-01', 16, 0) },
      ],
      newestTime: nyDateTimeToUtcMs('2026-10-01', 16, 0),
      updatedAt: now,
    },
  };

  // E17: +2.00% -> Plateau, +4.00% -> no Plateau
  const q102: Quote = { ticker: 'TEST', price: '102', prevClose: '100', asOf: now };
  const q104: Quote = { ticker: 'TEST', price: '104', prevClose: '100', asOf: now };
  assert.equal(computeAlerts(q102, buckets, now).plateau, true);
  assert.equal(computeAlerts(q104, buckets, now).plateau, false);

  // E18: highest cached close $250 -> $251 ATH, $249 none, $250 none
  const q251: Quote = { ticker: 'TEST', price: '251', prevClose: '245', asOf: now };
  const q249: Quote = { ticker: 'TEST', price: '249', prevClose: '245', asOf: now };
  const q250: Quote = { ticker: 'TEST', price: '250', prevClose: '245', asOf: now };
  assert.equal(computeAlerts(q251, buckets, now).ath, true);
  assert.equal(computeAlerts(q249, buckets, now).ath, false);
  assert.equal(computeAlerts(q250, buckets, now).ath, false);
});

test('[E19] [R59] [D13] FOMC HTML parser handles projections, cross-month ranges, notation votes, strip & notifications', () => {
  const sampleHtml = `
    <div class="panel">
      <h4>2026 FOMC Meetings</h4>
      <div class="row fomc-meeting">
        <div class="fomc-meeting__month"><strong>April/May</strong></div>
        <div class="fomc-meeting__date">30-1</div>
      </div>
      <div class="row fomc-meeting">
        <div class="fomc-meeting__month"><strong>June</strong></div>
        <div class="fomc-meeting__date">10 (Notation Vote)</div>
      </div>
      <div class="row fomc-meeting">
        <div class="fomc-meeting__month"><strong>December</strong></div>
        <div class="fomc-meeting__date">8-9*</div>
      </div>
    </div>
  `;
  const meetings = parseFomcHtml(sampleHtml);
  assert.deepEqual(meetings, [
    { date: '2026-05-01', hasProjections: false },
    { date: '2026-12-09', hasProjections: true },
  ]);

  const cache = defaultEventsCache();
  cache.fomc = { meetings, fetchedAt: 1000, failedAt: null };
  const nov28 = nyDateTimeToUtcMs('2026-11-28', 12, 0);
  const strip = buildUpcomingStrip([], cache, {}, {}, nov28);
  assert.equal(strip[0]!.text, 'Dec 9 · FOMC rate decision (with projections)');

  // E19: notifications fire on Dec 8 (day before) AND Dec 9 (day of), once per day
  const dec8 = nyDateTimeToUtcMs('2026-12-08', 10, 0);
  const n1 = evaluateNotifications([], cache, {}, {}, dec8);
  assert.equal(n1.notifications.length, 1);
  cache.notifications = n1.nextHistory;
  assert.equal(evaluateNotifications([], cache, {}, {}, dec8).notifications.length, 0);

  const dec9 = nyDateTimeToUtcMs('2026-12-09', 10, 0);
  const n2 = evaluateNotifications([], cache, {}, {}, dec9);
  assert.equal(n2.notifications.length, 1);
});

test('[E20] [E21] [R60] [R61] [R63] automatic peers cap at 10 excluding held, ETFs have none, manual overrides replace automatic', () => {
  const holdings: Holding[] = [
    { ticker: 'NVDA', lots: [{ quantity: '10', costBasis: null, buyDate: null }] },
    { ticker: 'MU', lots: [{ quantity: '5', costBasis: null, buyDate: null }] },
    { ticker: 'VOO', lots: [{ quantity: '2', costBasis: null, buyDate: null }] },
    { ticker: 'HOOD', lots: [{ quantity: '10', costBasis: null, buyDate: null }] },
  ];
  const heldSet = new Set(holdings.map((h) => h.ticker));
  const cache = defaultEventsCache();
  cache.tickers.NVDA = {
    isEtf: false,
    autoPeers: [
      'NVDA',
      'AMD',
      'AVGO',
      'QCOM',
      'INTC',
      'MU',
      'TXN',
      'MRVL',
      'ADI',
      'NXPI',
      'ON',
      'MCHP',
      'ARM',
    ].filter((t) => t !== 'NVDA'),
  };
  cache.tickers.VOO = { isEtf: true };
  cache.tickers.HOOD = { isEtf: false, autoPeers: ['MS', 'SCHW'] };
  cache.peers.AVGO = { earnings: [{ date: '2026-12-10', hour: 'amc' }] };

  const nvdaPeers = getEffectivePeers('NVDA', heldSet, cache.tickers.NVDA, {});
  assert.deepEqual(nvdaPeers.peers, [
    'AMD',
    'AVGO',
    'QCOM',
    'INTC',
    'TXN',
    'MRVL',
    'ADI',
    'NXPI',
    'ON',
    'MCHP',
  ]);
  assert.equal(nvdaPeers.peers.includes('MU'), false);
  assert.equal(nvdaPeers.peers.includes('ARM'), false);

  // VOO (ETF) -> no automatic peers
  const vooPeers = getEffectivePeers('VOO', heldSet, cache.tickers.VOO, {});
  assert.equal(vooPeers.source, 'etf');
  assert.deepEqual(vooPeers.peers, []);

  // Peer earnings strip format (E20)
  const nov28 = nyDateTimeToUtcMs('2026-11-28', 12, 0);
  const strip = buildUpcomingStrip(holdings, cache, {}, {}, nov28);
  assert.equal(strip[0]!.text, 'Dec 10 · AVGO earnings (after close) · peer of NVDA');

  // E21: manual peer override replaces automatic; clearing restores automatic
  const hoodManual = getEffectivePeers('HOOD', heldSet, cache.tickers.HOOD, {
    HOOD: ['COIN', 'SOFI'],
  });
  assert.equal(hoodManual.source, 'manual');
  assert.deepEqual(hoodManual.peers, ['COIN', 'SOFI']);

  const hoodCleared = getEffectivePeers('HOOD', heldSet, cache.tickers.HOOD, {});
  assert.equal(hoodCleared.source, 'auto');
  assert.deepEqual(hoodCleared.peers, ['MS', 'SCHW']);
});

test('[E31] [R72] [R73] [R74] [R75] [D17] NVDA consensus & MoM delta, EPS surprise (NVDA & TSM, no currency amounts), estimate 0 omitted', () => {
  const nvdaAnalysts: AnalystData = {
    fetchedAt: 1000,
    recommendations: [
      { period: '2026-11-01', strongBuy: 12, buy: 28, hold: 8, sell: 1, strongSell: 0 },
      { period: '2026-10-01', strongBuy: 12, buy: 26, hold: 9, sell: 1, strongSell: 0 },
    ],
    earnings: [
      { period: '2026-09-30', quarter: 3, year: 2026, actual: '1.85', estimate: '1.78' },
    ],
  };

  const consensus = computeConsensus(nvdaAnalysts.recommendations[0]!)!;
  assert.equal(consensus.label, 'Buy');
  assert.equal(consensus.tone, 'pos');
  assert.equal(consensus.meanFormatted, '1.96');

  assert.equal(
    formatAnalystsLine(nvdaAnalysts),
    'Buy: 12 Strong Buy · 28 Buy · 8 Hold · 1 Sell (Nov 2026 · vs Oct 2026: +2 Buy, -1 Hold)',
  );

  const nvdaEps = computeEpsSurprise(nvdaAnalysts.earnings[0]!)!;
  assert.equal(nvdaEps.line, 'Q3 2026: EPS beat by +3.93%');

  // TSM in TWD: percentage-only, no "$" amount!
  const tsmEps = computeEpsSurprise({
    period: '2026-09-30',
    quarter: 3,
    year: 2026,
    actual: '29.43',
    estimate: '29.241',
  })!;
  assert.equal(tsmEps.line, 'Q3 2026: EPS beat by +0.65%');
  assert.equal(tsmEps.line.includes('$'), false);

  // Estimate 0 -> no line (R74)
  assert.equal(
    computeEpsSurprise({ period: '2026-09-30', quarter: 3, year: 2026, actual: '0.1', estimate: '0' }),
    null,
  );

  // Row pill (R75)
  const pills = buildRowPills(
    'NVDA',
    { isEtf: false, analysts: nvdaAnalysts },
    undefined,
    nyDateTimeToUtcMs('2026-11-29', 12, 0),
  );
  const analystPill = pills.find((p) => p.kind === 'analysts')!;
  assert.equal(analystPill.label, 'Buy');
  assert.equal(analystPill.tone, 'pos');
  assert.equal(analystPill.srPrefix, 'Analysts: ');
  assert.ok(analystPill.title.includes(formatAnalystsLine(nvdaAnalysts)!));
});

test('[E58] [E57] [R102] [R73] five analyst bars keep zero counts, scale to the peak and put Hold third', () => {
  const month = { period: '2026-12-01', strongBuy: 18, buy: 34, hold: 5, sell: 0, strongSell: 0 };
  const chart = buildAnalystDistribution(month)!;
  assert.equal(computeConsensus(month)?.label, 'Buy');
  assert.equal(chart.peak, 34);
  assert.deepEqual(chart.bars.map(b => [b.label, b.count, b.tone]), [
    ['Strong Buy', 18, 'pos'], ['Buy', 34, 'pos'], ['Hold', 5, 'neutral'],
    ['Sell', 0, 'neg'], ['Strong Sell', 0, 'neg'],
  ]);
  const holds = { ...month, strongBuy: 0, buy: 0 };
  const neutral = buildAnalystDistribution(holds)!;
  assert.equal(neutral.peak, 5);
  assert.equal(neutral.bars[2].count, neutral.peak);
  const sells = buildAnalystDistribution({ ...holds, sell: 7, strongSell: 12 })!;
  assert.deepEqual(sells.bars.map(b => b.count), [0, 0, 5, 7, 12]);
  assert.equal(buildAnalystDistribution({ ...holds, hold: 0 }), null);
  assert.equal(buildAnalystDistribution(undefined), null);
});

test('[E34] [R78] changing Finnhub key clears 30-min failure waits and retries immediately', async () => {
  const now = nyDateTimeToUtcMs('2026-11-29', 12, 0);
  const holdings: Holding[] = [
    { ticker: 'AAPL', lots: [{ quantity: '10', costBasis: null, buyDate: null }] },
  ];
  const cache = defaultEventsCache();
  cache.fomc.fetchedAt = now; // skip FOMC
  let callCount = 0;
  let rejectKey = true;

  const fakeFetch: typeof fetch = async (input) => {
    const url = String(input);
    callCount += 1;
    if (rejectKey) {
      return new Response('Unauthorized', { status: 401 });
    }
    if (url.includes('/calendar/earnings')) {
      return new Response(JSON.stringify({ earningsCalendar: [] }), { status: 200 });
    }
    if (url.includes('/company-news')) {
      return new Response(JSON.stringify([]), { status: 200 });
    }
    if (url.includes('/stock/profile2')) {
      return new Response(JSON.stringify({ name: 'Apple Inc.' }), { status: 200 });
    }
    if (url.includes('/stock/peers')) {
      return new Response(JSON.stringify(['MSFT']), { status: 200 });
    }
    return new Response(JSON.stringify([]), { status: 200 });
  };

  const limiter = createEventsRateLimiter(() => now, async () => {});

  // 1. Bad key fails -> sets 30-min failure wait
  await syncEventsBackground({
    holdings,
    peerOverrides: {},
    finnhubKey: 'bad',
    geminiKey: '',
    geminiModel: 'gemini-4-hydrogen',
    cache,
    limiter,
    onUpdate: () => {},
    fetchImpl: fakeFetch,
    nowFn: () => now,
  });
  const countAfterFail = callCount;
  assert.ok(cache.tickers.AAPL!.earningsFailedAt !== undefined);

  // 2. Retrying immediately WITHOUT clearing waits makes zero requests
  await syncEventsBackground({
    holdings,
    peerOverrides: {},
    finnhubKey: 'bad',
    geminiKey: '',
    geminiModel: 'gemini-4-hydrogen',
    cache,
    limiter,
    onUpdate: () => {},
    fetchImpl: fakeFetch,
    nowFn: () => now + 60_000,
  });
  assert.equal(callCount, countAfterFail);

  // 3. Key changed -> clearFinnhubFailureWaits -> loads immediately!
  rejectKey = false;
  clearFinnhubFailureWaits(cache);
  await syncEventsBackground({
    holdings,
    peerOverrides: {},
    finnhubKey: 'good',
    geminiKey: '',
    geminiModel: 'gemini-4-hydrogen',
    cache,
    limiter,
    onUpdate: () => {},
    fetchImpl: fakeFetch,
    nowFn: () => now + 60_000,
  });
  assert.ok(callCount > countAfterFail);
  assert.equal(cache.tickers.AAPL!.name, 'Apple Inc.');
  assert.equal(cache.tickers.AAPL!.earningsFailedAt, undefined);
});
