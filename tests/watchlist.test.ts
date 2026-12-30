import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { AddressInfo } from 'node:net';
import { sessionWindow } from '../src/marketCalendar.js';
import { BAR_MS, strategyRun, WatchlistSession, watchlistSymbols } from '../src/watchlist.js';
import { WatchlistFeed } from '../src/watchlistFeed.js';
import { createAppServer } from '../src/server.js';
import { defaultPersistedState, parsePersistedState, savePersistedState } from '../src/storage.js';

const rootDir = fileURLToPath(new URL('../../', import.meta.url));
const csv = readFileSync(`${rootDir}watchlist-100.csv`, 'utf8');
const stocks = watchlistSymbols(csv);
const date = '2026-12-29';
const examplePicks = ['COP', 'OXY', 'MSFT', 'MU', 'GS', 'JPM', 'CAT', 'RTX', 'NEM', 'NUE'];
const { open, close } = sessionWindow(date)!;
const names = Array.from({ length: 100 }, (_, i) => `T${String(i).padStart(2, '0')}`);
const alpaca = { keyId: 'example-id', secretKey: 'example-secret' };
const bar = (price: string, end: string, time = open) => ({ time, open: price, close: end });

function sample() {
  const session = new WatchlistSession(names, date, null);
  const bars = Object.fromEntries(names.map((symbol, i) => [symbol, [
    // Different price levels make an accidental price-weighted average detectable.
    i < 10 ? bar('10', '10.30') : i < 90 ? bar('105', '105') : bar('1000', '990'),
  ]]));
  session.loadBars(bars, open + BAR_MS);
  return session;
}

test('[D23] [R103] the CSV selects 100 distinct tickers, not ETFs, headers, or quoted extra fields', () => {
  assert.equal(stocks.length, 100);
  assert.equal(new Set(stocks).size, 100);
  assert.ok(!stocks.includes('SPY') && !stocks.includes('GOOG') && !stocks.includes('GOOGL'));
  const fixture = '\uFEFFTicker,Company\r\n' + names.map(t => `"${t}","Example,\nInc."`).join('\r\n');
  assert.deepEqual(watchlistSymbols(fixture), names);
  for (const replacement of ['T01', 'SPY', 'bad ticker', '']) {
    assert.throws(() => watchlistSymbols(fixture.replace('T00', replacement)));
  }
  assert.throws(() => watchlistSymbols('Ticker\nAAPL'));
});

test('[E59] [E61] [R103] open-based equal weights and current groups exclude SPY even when it leads', () => {
  const session = sample();
  const original = session.snapshot(open + BAR_MS);
  assert.deepEqual(original.points, [
    { time: open, all: 0, allStrategy: 0, allCount: 100, allStops: [], best: 0, worst: 0, selected: null, selectedCount: 0, strategy: null, pair: null, stops: [], spy: null },
    { time: open + BAR_MS, all: 0.2, allStrategy: 0.28, allCount: 100, allStops: names.slice(-10), best: 3, worst: -1, selected: null, selectedCount: 0, strategy: null, pair: null, stops: [], spy: null },
  ]);
  assert.deepEqual(original.best, names.slice(0, 10));
  assert.deepEqual(original.worst, names.slice(-10).reverse());
  session.loadBars({ SPY: [bar('600', '603')] }, open + BAR_MS);
  assert.equal(session.snapshot(open + BAR_MS).points.at(-1)!.spy, 0.5);
  const time = open + BAR_MS + 1000;
  session.applyTrades({ SPY: { time, price: '660' } }, time);
  const changed = session.snapshot(time);
  assert.equal(changed.covered, 100);
  assert.deepEqual(changed.best, original.best);
  assert.deepEqual(changed.points.at(-1), { time, all: 0.2, allStrategy: 0.28, allCount: 100, allStops: [], best: 3, worst: -1, selected: null, selectedCount: 0, strategy: null, pair: null, stops: [], spy: 10 });
});

test('[E69] [R108] [R106] the 100-stock simulation locks in dips, excludes SPY and needs no research picks', () => {
  const session = new WatchlistSession(stocks, date, null);
  const at = open + BAR_MS;
  const flat = Object.fromEntries(stocks.map(t => [t, [bar('100', '100')]]));
  session.loadBars({ ...flat, SPY: [bar('100', '80')],
    MU: [{ ...bar('100', '103'), low: '99.75' }], AAPL: [bar('50', '51')] }, at);
  const initial = session.snapshot(at).points.at(-1)!;
  assert.equal(initial.all, 0.05);
  assert.equal(initial.allStrategy, 0.02);
  assert.equal(initial.strategy, null);
  assert.deepEqual(initial.allStops, ['MU']);
  assert.deepEqual(initial.stops, []);
  session.applyTrades({ MU: { time: at + 1, price: '93' } }, at + 1);
  const repeated = session.snapshot(at + 1).points.at(-1)!;
  assert.equal(repeated.allStrategy, 0.02);
  assert.deepEqual(repeated.allStops, []);
  session.applyTrades(Object.fromEntries(stocks.map(t => [t, { time: at + 2, price: '40' }])), at + 2);
  const sold = session.snapshot(at + 2);
  assert.equal(sold.points.at(-1)!.allStrategy, -0.25);
  assert.equal(sold.points.at(-1)!.allStops.length, 99);
  assert.deepEqual(sold.points.flatMap(p => p.allStops).sort(), [...stocks].sort());
});

test('[E70] [R108] [R106] All 100 exits at −0.25% while Strategy waits for −1% on the same stock', () => {
  const session = new WatchlistSession(stocks, date, ['COP']);
  const at = open + BAR_MS;
  session.loadBars({ COP: [{ ...bar('100', '100'), low: '99.751' }] }, at);
  assert.deepEqual(session.snapshot(at).points.at(-1)!.allStops, []);
  session.applyTrades({ COP: { time: at + 1, price: '99.751' } }, at + 1);
  assert.deepEqual(session.snapshot(at + 1).points.at(-1)!.allStops, []);
  session.applyTrades({ COP: { time: at + 2, price: '99.75' } }, at + 2);
  const hit = session.snapshot(at + 2).points.at(-1)!;
  assert.deepEqual(hit.allStops, ['COP']);
  assert.deepEqual(hit.stops, []);
  session.applyTrades({ COP: { time: at + 3, price: '102' } }, at + 3);
  const rebound = session.snapshot(at + 3).points.at(-1)!;
  assert.equal(rebound.allStrategy, 0); // One −0.25% stop at 1% weight rounds from −0.0025%.
  assert.equal(rebound.strategy, 0.2);
  session.applyTrades({ COP: { time: at + BAR_MS + 1, price: '99' } }, at + BAR_MS + 1);
  const final = session.snapshot(at + BAR_MS + 1);
  assert.deepEqual(final.points.at(-1)!.stops, ['COP']);
  assert.deepEqual(final.points.at(-1)!.allStops, []);
  assert.deepEqual(final.points.flatMap(p => p.allStops), ['COP']);
  assert.equal(final.points.at(-1)!.strategy, -0.1);
});

function frozenPicks(runDate: string, version: number) {
  const file = `${rootDir}research/${runDate}-v${version}/picks.md`;
  if (!existsSync(file)) return null;
  const report = readFileSync(file, 'utf8');
  return [...report.matchAll(/^\| \d+ \| (?:\*\*)?([A-Z]+)(?:\*\*)? \| 10% \|/gm)].map(m => m[1]!);
}

test('[E73] [R105] [R106] active Dec 30 v6 replay matches frozen ASML pick with 90% cash and ignores non-pick stops', () => {
  const runDate = '2026-12-30';
  const run = strategyRun(runDate)!;
  assert.equal(run.version, 6);
  assert.equal(run.replay, true);
  assert.equal(run.partialResearch, true);
  const picks = ['ASML'];
  const fromDisk = frozenPicks(runDate, run.version);
  if (fromDisk) assert.deepEqual(run.tickers, fromDisk);
  assert.deepEqual(run.tickers, picks);
  assert.ok(picks.every(t => stocks.includes(t)));
  const session = new WatchlistSession(stocks, runDate);
  const at = session.window.open + BAR_MS;
  session.loadBars(Object.fromEntries(stocks.map(t => [t, [{
    ...bar('100', t === 'ASML' ? '102' : '100', session.window.open),
    low: t === 'FTNT' || t === 'OXY' ? '99' : '100',
  }]])), at);
  const up = session.snapshot(at).points.at(-1)!;
  assert.equal(up.selectedCount, 1);
  assert.equal(up.strategy, 0.2);
  assert.deepEqual(up.stops, []);
  session.applyTrades({ ASML: { time: at + 1, price: '99' } }, at + 1);
  session.applyTrades({ ASML: { time: at + 2, price: '103' } }, at + 2);
  const stopped = session.snapshot(at + 2).points.at(-1)!;
  assert.equal(stopped.strategy, -0.1);
  assert.deepEqual(stopped.stops, ['ASML']);
});

test('[E72] [R105] [R106] prior Dec 29 v5 line matches ten-stock allocation and ignores OXY stops', () => {
  const run = strategyRun(date)!;
  assert.equal(run.version, 5);
  assert.equal(run.replay, true);
  const picks = ['FTNT', 'VST', 'AMZN', 'NUE', 'GE', 'GILD', 'CVX', 'V', 'PANW', 'LNG'];
  assert.deepEqual(run.tickers, picks);
  assert.equal(new Set(picks).size, 10);
  assert.ok(picks.every(t => stocks.includes(t)));
  const session = new WatchlistSession(stocks, date);
  session.loadBars(Object.fromEntries(stocks.map(t => [t, [{ ...bar('100', t === 'FTNT' ? '102' : '100'),
    low: t === 'VST' || t === 'OXY' ? '99' : '100' }]])), open + BAR_MS);
  const point = session.snapshot(open + BAR_MS).points.at(-1)!;
  assert.equal(point.selectedCount, 10);
  assert.equal(point.strategy, 0.1);
  assert.deepEqual(point.stops, ['VST']);
});

test('[E71] [R105] [R106] prior v4 ten-stock allocation ignores OXY stops', () => {
  const picks = ['AMT', 'VST', 'NUE', 'MU', 'SLB', 'DG', 'BBY', 'COP', 'MRK', 'V'];
  const session = new WatchlistSession(stocks, date, picks);
  session.loadBars(Object.fromEntries(stocks.map(t => [t, [{ ...bar('100', t === 'AMT' ? '102' : '100'),
    low: t === 'VST' || t === 'OXY' ? '99' : '100' }]])), open + BAR_MS);
  const point = session.snapshot(open + BAR_MS).points.at(-1)!;
  assert.equal(point.selectedCount, 10);
  assert.equal(point.strategy, 0.1);
  assert.deepEqual(point.stops, ['VST']);
});

test('[E68] [R105] [R106] prior v3 keeps 80% cash and only marks COP and OXY stops', () => {
  const picks = ['COP', 'OXY'];
  const session = new WatchlistSession(stocks, date, picks);
  const at = open + BAR_MS;
  session.loadBars({ COP: [bar('50', '51')], OXY: [bar('200', '202')], MU: [bar('100', '90')] }, at);
  const first = session.snapshot(at).points.at(-1)!;
  assert.equal(first.selectedCount, 2);
  assert.equal(first.strategy, 0.3);
  assert.equal(first.allStrategy, 0.03);
  assert.deepEqual(first.allStops, ['MU']);
  assert.deepEqual(first.stops, []);
  session.applyTrades({ COP: { time: at + 1, price: '49.5' }, OXY: { time: at + 1, price: '198' } }, at + 1);
  const last = session.snapshot(at + 1).points.at(-1)!;
  assert.equal(last.strategy, -0.2);
  assert.deepEqual(last.stops, ['COP', 'OXY']);
});

test('[E68] [R105] [R24] each pick keeps its 10% weight and only the total return is rounded', () => {
  const session = new WatchlistSession(stocks, date, ['COP', 'OXY']);
  const at = open + BAR_MS;
  session.loadBars({ COP: [bar('100', '100.0249')] }, at);
  assert.equal(session.snapshot(at).points.at(-1)!.strategy, 0);
  session.loadBars({ OXY: [bar('100', '100.025')] }, at);
  assert.equal(session.snapshot(at).points.at(-1)!.strategy, 0); // 0.00499%
  session.applyTrades({ COP: { time: at + 1, price: '100.025' } }, at + 1);
  assert.equal(session.snapshot(at + 1).points.at(-1)!.strategy, 0.01); // 0.005%
});

test('[E67] [R105] [R106] prior v2 picks still simulate ten equal slots and stop markers', () => {
  const picks = ['COP', 'OXY', 'MU', 'NVDA', 'AMZN', 'COST', 'FDX', 'VRT', 'META', 'ABBV'];
  assert.equal(new Set(picks).size, 10);
  assert.ok(picks.every(t => stocks.includes(t)));
  const session = new WatchlistSession(stocks, date, picks);
  session.loadBars(Object.fromEntries(stocks.map(t => [t, [{ ...bar('100', '100'),
    low: t === 'MU' || t === 'XOM' ? '99' : '100' }]])), open + BAR_MS);
  const last = session.snapshot(open + BAR_MS).points.at(-1)!;
  assert.equal(last.selectedCount, 10);
  assert.equal(last.strategy, -0.1);
  assert.deepEqual(last.stops, ['MU']);
});

test('[E66] [R105] [R106] an explicit cash replay has no sales; an absent selection is not zero performance', () => {
  const session = new WatchlistSession(stocks, date, []);
  session.loadBars({ COP: [bar('100', '70')], OXY: [bar('100', '120')] }, close);
  const snap = session.snapshot(close);
  assert.ok(snap.points.length >= 2);
  assert.ok(snap.points.every(p => p.strategy === 0 && !p.stops.length && p.selectedCount === 0));
  assert.equal(snap.points.at(-1)!.pair, 9.5);
  const next = new WatchlistSession(stocks, '2026-12-30', null);
  next.loadBars({ COP: [bar('100', '70', next.window.open)] }, next.window.close);
  assert.equal(next.snapshot(next.window.close).points.at(-1)!.strategy, null);
});

test('[E63] [R105] [R104] fixed picks keep equal weights as the best and worst groups change', () => {
  assert.ok(examplePicks.every(symbol => stocks.includes(symbol)));
  const session = new WatchlistSession(stocks, date, examplePicks);
  const at = open + BAR_MS;
  session.loadBars(Object.fromEntries(stocks.map(symbol => [symbol,
    [symbol === 'COP' ? bar('50', '51') : bar('200', '200')]])), at);
  const first = session.snapshot(at);
  assert.equal(first.points[0]!.selected, 0);
  assert.equal(first.points[1]!.selected, 0.2);
  assert.equal(first.points[1]!.selectedCount, 10);
  assert.equal(first.points[1]!.all, 0.02);
  session.applyTrades({ NVDA: { time: at + 1000, price: '240' } }, at + 1000);
  const changed = session.snapshot(at + 1000);
  assert.equal(changed.best[0], 'NVDA');
  assert.equal(changed.points.at(-1)!.selected, 0.2);
  session.applyTrades({ OXY: { time: at + 2000, price: '198' } }, at + 2000);
  assert.equal(session.snapshot(at + 2000).points.at(-1)!.selected, 0.1);
});

test('[E63] [R105] [D23] incomplete selection shows the contributing count at each point, never a fake zero', () => {
  const session = new WatchlistSession(stocks, date, ['COP', 'OXY']);
  session.loadBars({ NVDA: [bar('100', '110')], COP: [bar('100', '102', open + BAR_MS)],
    OXY: [bar('50', '49.8', open + BAR_MS)] }, open + 2 * BAR_MS);
  const result = session.snapshot(open + 2 * BAR_MS);
  assert.deepEqual(result.points.map(p => [p.selectedCount, p.selected, p.strategy]), [[0, null, null], [2, 0, 0], [2, 0.8, 0.16]]);
  assert.equal(result.points.at(-1)!.best, null);
});

test('[E65] [R107] [R106] COP and OXY each use 50% of capital, with stops independent of the other eight picks', () => {
  const session = new WatchlistSession(stocks, date, ['LNG']);
  const at = open + BAR_MS;
  session.loadBars({ COP: [bar('50', '51')], LNG: [bar('100', '80')] }, at);
  assert.equal(session.snapshot(at).points.at(-1)!.pair, null);
  session.loadBars({ OXY: [bar('200', '202')] }, at);
  assert.deepEqual(session.snapshot(at).points.map(p => p.pair), [0, 1.5]);
  session.applyTrades({ COP: { time: at + 1, price: '49.5' } }, at + 1);
  session.applyTrades({ COP: { time: at + 2, price: '51' } }, at + 2);
  assert.equal(session.snapshot(at + 2).points.at(-1)!.pair, 0);
  session.applyTrades({ OXY: { time: at + 3, price: '197' } }, at + 3);
  const final = session.snapshot(at + 3).points.at(-1)!;
  assert.equal(final.pair, -1);
  assert.equal(final.strategy, -0.1);
  assert.deepEqual(final.stops, []);
});

test('[E64] [R106] [R105] a recovered intrabar stop locks only the sold tenth, with no re-entry', () => {
  const session = new WatchlistSession(stocks, date, examplePicks);
  const flat = Object.fromEntries(examplePicks.map(t => [t, [bar('100', '100')]]));
  session.loadBars({ ...flat,
    COP: [{ ...bar('100', '101'), low: '99' }, bar('101', '95', open + BAR_MS)],
    OXY: [{ ...bar('100', '100'), low: '99.001' }],
    NVDA: [bar('100', '80')],
  }, open + 2 * BAR_MS);
  const { points } = session.snapshot(open + 2 * BAR_MS);
  assert.deepEqual(points.map(p => [p.selected, p.strategy, p.stops]), [
    [0, 0, []], [0.1, -0.1, ['COP']], [-0.5, -0.1, []],
  ]);
});

test('[R106] [R104] live stops group in one interval, survive a rebound and backfill, then reset next session', () => {
  const session = new WatchlistSession(stocks, date, ['COP', 'OXY', 'LNG']);
  const bars = { COP: [bar('50', '50')], OXY: [bar('25', '25')], LNG: [bar('100', '100')] };
  const time = open + BAR_MS + 1000;
  session.loadBars(bars, time);
  session.applyTrades({ COP: { time, price: '49.5001' } }, time);
  assert.deepEqual(session.snapshot(time).points.at(-1)!.stops, []);
  session.applyTrades({ COP: { time: time + 1, price: '49.50' }, OXY: { time: time + 1, price: '23' } }, time + 1);
  const sold = session.snapshot(time + 1).points.at(-1)!;
  assert.equal(sold.strategy, -0.2);
  assert.deepEqual(sold.stops, ['COP', 'OXY']);
  session.applyTrades({ COP: { time: time + 2, price: '55' }, LNG: { time: time + 2, price: '105' } }, time + 2);
  session.loadBars(bars, open + 2 * BAR_MS);
  const recovered = session.snapshot(open + 2 * BAR_MS);
  assert.equal(recovered.points.at(-1)!.strategy, 0.3);
  assert.deepEqual(recovered.points.flatMap(p => p.stops), ['COP', 'OXY']);
  const tomorrow = new WatchlistSession(stocks, '2026-12-30', ['COP']);
  tomorrow.loadBars({ COP: [bar('50', '51', tomorrow.window.open)] }, tomorrow.window.close);
  assert.equal(tomorrow.snapshot(tomorrow.window.close).points.at(-1)!.strategy, 0.2);
});

test('[E60] [R104] [R103] new trade re-ranks the whole path; stale, future and after-hours prints are ignored', () => {
  const session = sample();
  const time = open + BAR_MS + 1000;
  session.applyTrades({ T99: { time, price: '1040' }, T98: { time: time + 5000, price: '1500' } }, time);
  session.applyTrades({ T99: { time: time - 1, price: '700' } }, time);
  session.applyTrades({ T99: { time: close + 1000, price: '700' } }, close + 1000);
  const result = session.snapshot(time);
  assert.equal(result.best[0], 'T99');
  assert.ok(!result.worst.includes('T99'));
  assert.equal(result.points[1]!.best, 2.6);
  assert.equal(result.points.at(-1)!.best, 3.1);
  assert.equal(result.asOf, time);
  assert.equal(result.live, true);
  assert.equal(session.snapshot(time + 16 * 60_000).stale.length, 100);
});

test('[R103] [R104] [D23] partial coverage skips stocks without opens and waits for 20 stocks to rank', () => {
  const session = new WatchlistSession(names, date, null);
  session.loadBars({ T00: [bar('50', '51')], T01: [bar('50', '52', open + BAR_MS)] }, open + BAR_MS * 2);
  session.applyTrades({ T02: { price: '50', time: open + 1 } }, open + BAR_MS * 2);
  const result = session.snapshot(open + BAR_MS * 2);
  assert.equal(result.covered, 2);
  assert.equal(result.missing.length, 98);
  assert.deepEqual(result.best, []);
  assert.deepEqual(result.worst, []);
  assert.deepEqual(result.points.at(-1), { time: open + BAR_MS * 2, all: 3, allStrategy: 0.06, allCount: 2, allStops: [], best: null, worst: null, selected: null, selectedCount: 0, strategy: null, pair: null, stops: [], spy: null });
  const twenty = new WatchlistSession(names.slice(0, 20), date);
  twenty.loadBars(Object.fromEntries(names.map(t => [t, [bar('10', '10')]])), open + BAR_MS);
  const ranked = twenty.snapshot(open + BAR_MS);
  assert.deepEqual(ranked.best, names.slice(0, 10));
  assert.deepEqual(ranked.worst, names.slice(10, 20).reverse());
});

test('[R24] [R103] unrounded performance breaks ties before averaging and rounding for display', () => {
  const session = new WatchlistSession(names, date);
  session.loadBars(Object.fromEntries(names.map(t => [t, [bar('100', t === 'T99' ? '100.0049' : '100.001')]])), open + BAR_MS);
  assert.equal(session.snapshot(open + BAR_MS).best[0], 'T99');
  const pair = new WatchlistSession(['A', 'B'], date);
  pair.loadBars({ A: [bar('100', '100.005')], B: [bar('100', '100.001')] }, open + BAR_MS);
  assert.equal(pair.snapshot(open + BAR_MS).points.at(-1)!.all, 0);
});

test('[E60] [E61] [R104] [D23] shared polling runs once per second, caches bars and isolates SPY failures', async () => {
  let now = open + BAR_MS + 1000;
  let failSpy = false;
  let rateLimited = false;
  let bars = 0, trades = 0;
  const feed = new WatchlistFeed({ rootDir, alpaca, nowFn: () => now, fetchImpl: async input => {
    const url = new URL(String(input));
    const symbols = url.searchParams.get('symbols')!.split(',');
    const benchmark = symbols[0] === 'SPY';
    assert.deepEqual(symbols, benchmark ? ['SPY'] : stocks);
    if (url.pathname.endsWith('/bars')) {
      bars++;
      return Response.json({ bars: Object.fromEntries(symbols.map(t => [t, [{ t: new Date(open).toISOString(), o: 100, c: 101 }]])) });
    }
    trades++;
    if (rateLimited || (benchmark && failSpy)) return new Response('not echoed', { status: rateLimited ? 429 : 503 });
    return Response.json({ trades: Object.fromEntries(symbols.map(t => [t, { t: new Date(now).toISOString(), p: benchmark ? 99 : 102 }])) });
  } });
  const [a, b] = await Promise.all([feed.read(), feed.read()]);
  assert.equal(a, b);
  assert.equal(a.points.at(-1)!.spy, -1);
  assert.equal(a.points.at(-1)!.all, 2);
  now += 500;
  await feed.read();
  assert.equal(trades, 2);
  now += 500;
  failSpy = true;
  const degraded = await feed.read();
  assert.equal(degraded.covered, 100);
  assert.match(degraded.error!, /SPY/);
  assert.equal(degraded.asOf, now);
  assert.equal(trades, 4);
  assert.equal(bars, 2);
  now += 1_000;
  assert.equal((await feed.read()).asOf, now);
  now += 1_000;
  rateLimited = true;
  const held = await feed.read();
  assert.match(held.error!, /rate limit/);
  assert.equal(held.live, false);
  assert.equal(held.asOf, now - 1_000);
  assert.equal(held.points.at(-1)!.all, degraded.points.at(-1)!.all);
  now += 59_000;
  await feed.read();
  assert.equal(trades, 8);
});

test('[R104] [D23] [D2] closed markets reuse the last regular session; next open resets the cache', async () => {
  const early = sessionWindow('2026-11-27')!;
  let now = early.close + 120_000;
  const calls: URL[] = [];
  const feed = new WatchlistFeed({ rootDir, alpaca, nowFn: () => now, fetchImpl: async input => {
    const url = new URL(String(input));
    calls.push(url);
    if (!url.pathname.endsWith('/bars')) return Response.json({ trades: {} });
    return Response.json({ bars: { [stocks[0]!]: [{t: new Date(early.open).toISOString(), o: 90, c: 100}] } });
  } });
  const first = await feed.read();
  assert.equal(first.date, '2026-11-27');
  assert.equal(first.live, false);
  assert.equal(calls[0]!.searchParams.get('end'), new Date(early.close - 1).toISOString());
  now = Date.parse('2026-11-30T14:29:00Z');
  assert.equal((await feed.read()).date, first.date);
  assert.equal(calls.length, 2);
  now += 61_000;
  const next = await feed.read();
  assert.equal(next.date, '2026-11-30');
  assert.equal(next.points.length, 0);
  assert.equal(calls.length, 6);
});

test('[E59] [E61] [R103] [D23] full trading day has an opening point and 78 completed intervals', () => {
  const session = new WatchlistSession(stocks, date);
  const bars = Object.fromEntries([...stocks, 'SPY'].map((symbol, i) => [symbol,
    Array.from({ length: 78 }, (_, j) => bar(String(100 + i), String(100 + i + j), open + j * BAR_MS)),
  ]));
  session.loadBars(bars, close);
  const result = session.snapshot(close);
  assert.equal(result.asOf, close);
  assert.equal(result.points.length, 79);
  assert.equal(result.points.at(-1)!.spy, 38.5);
  assert.equal(result.covered, 100);
  assert.equal(result.live, false);
  assert.deepEqual(result.best, stocks.slice(0, 10));
});

test('[E62] [R78] [D3] Alpaca fields start blank, persist together, and can be cleared', () => {
  const state = defaultPersistedState();
  let raw = '';
  const storage = { getItem: () => raw, setItem: (_: string, value: string) => { raw = value; }, removeItem: () => {} };
  assert.equal(parsePersistedState('{"settings":{}}').settings.alpacaKeyId, '');
  assert.equal(parsePersistedState('{"settings":{"alpacaSecretKey":1}}').settings.alpacaSecretKey, '');
  state.settings.alpacaKeyId = alpaca.keyId;
  state.settings.alpacaSecretKey = alpaca.secretKey;
  assert.ok(savePersistedState(state, storage));
  assert.deepEqual(parsePersistedState(raw).settings, state.settings);
  assert.ok(savePersistedState(defaultPersistedState(), storage));
  assert.ok(!raw.includes(alpaca.keyId) && !raw.includes(alpaca.secretKey));
});

test('[E62] [R78] [R79] [D23] changing a rejected secret reloads immediately and clearing keys isolates the cache', async () => {
  let calls = 0;
  const server = createAppServer({ rootDir, nowFn: () => close + 120_000, fetchImpl: async (url, init) => {
    calls++;
    const headers = new Headers(init?.headers);
    assert.equal(headers.get('apca-api-key-id'), alpaca.keyId);
    assert.equal(new URL(String(url)).origin, 'https://data.alpaca.markets');
    assert.ok(!String(url).includes(alpaca.secretKey));
    if (headers.get('apca-api-secret-key') !== alpaca.secretKey) return new Response('bad key', { status: 401 });
    return Response.json({ bars: { [stocks[0]!]: [{ t: new Date(open).toISOString(), o: 50, c: 51 }] } });
  } });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/watchlist`;
    const headers = { 'APCA-API-KEY-ID': alpaca.keyId, 'APCA-API-SECRET-KEY': 'old-secret' };
    const rejected = await (await fetch(url, { headers })).json();
    assert.match(rejected.error, /rejected/);
    headers['APCA-API-SECRET-KEY'] = alpaca.secretKey;
    const result = await (await fetch(url, { headers })).json();
    assert.equal(result.covered, 1);
    assert.equal(result.error, null);
    assert.ok(!JSON.stringify(result).includes(alpaca.secretKey));
    await fetch(url, { headers });
    const cleared = await (await fetch(url)).json();
    assert.equal(cleared.covered, 0);
    assert.match(cleared.error, /Settings/);
    assert.equal((await fetch(url, { headers: { 'APCA-API-KEY-ID': alpaca.keyId } })).status, 400);
    assert.equal(calls, 4);
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

test('[R79] [D23] no keys give setup guidance without calling Alpaca; upstream errors never disclose secrets', async () => {
  const noKeys = new WatchlistFeed({ rootDir, fetchImpl: async () => assert.fail('unexpected call') });
  assert.match((await noKeys.read()).error!, /Alpaca API Key ID and Secret Key in Settings/);
  const server = createAppServer({ rootDir, alpaca, nowFn: () => open + BAR_MS,
    fetchImpl: async () => new Response(alpaca.secretKey, { status: 401 }) });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const port = (server.address() as AddressInfo).port;
    const response = await fetch(`http://127.0.0.1:${port}/api/watchlist`);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    const body = await response.text();
    assert.ok(!body.includes(alpaca.secretKey) && !body.includes(alpaca.keyId));
    assert.match(JSON.parse(body).error, /rejected/);
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});
