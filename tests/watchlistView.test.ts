import test from 'node:test';
import assert from 'node:assert/strict';
import { stopLabel, strategyHint, watchlistReturn, watchlistScale } from '../src/watchlistView.js';

test('[E73] [E72] [E66] [R105] strategy hints show active v6 replay, prior v5 replay, and missing sessions', () => {
  assert.equal(strategyHint('2026-12-30'), 'Retrospective replay v6 · ASML (10% each, −1% stop) · 90% starting cash · Return on total starting capital · Partial research coverage');
  assert.equal(strategyHint('2026-12-29'), 'Retrospective replay v5 · FTNT · VST · AMZN · NUE · GE · GILD · CVX · V · PANW · LNG (10% each, −1% stop) · 0% starting cash · Return on total starting capital · Partial research coverage');
  assert.match(strategyHint('2000-01-03'), /No frozen selection/);
});

test('[E59] [R103] watchlist returns are signed percentage points, unavailable groups are not zero', () => {
  assert.deepEqual([0.2, 3, -1, 0, null].map(watchlistReturn), ['+0.20%', '+3.00%', '-1.00%', '0.00%', '—']);
});

test('[E59] [R103] [R105] [R107] overall, raw picks and pair averages do not affect the visible lines’ scale', () => {
  const { y } = watchlistScale({
    date: '2026-12-29', open: 1, close: 10, asOf: 5, total: 100, covered: 2,
    missing: [], stale: [], best: [], worst: [], error: null, live: false,
    points: [{ time: 5, all: 12, allStrategy: 0.1, allCount: 2, allStops: [], best: null, worst: null, selected: -8, selectedCount: 3, strategy: -1, pair: 6, stops: ['COP'], spy: 1 }],
  });
  assert.equal(y(0), 50);
  assert.ok(y(12) < 0 && y(6) < 0 && y(-8) > 100);
});

test('[E69] [E64] [R108] [R106] All 100 stops do not affect the chart scale or Strategy sale labels', () => {
  const point = { time: 2, all: 0, allStrategy: -0.4, allCount: 100, allStops: ['COP', 'MU', 'OXY'], best: null, worst: null, selected: 0.4, selectedCount: 10,
    strategy: -0.2, pair: -0.2, stops: ['COP', 'OXY'], spy: 0 };
  const { y } = watchlistScale({
    date: '2026-12-29', open: 1, close: 10, asOf: 2, total: 100, covered: 10,
    missing: [], stale: [], best: [], worst: [], points: [point], error: null, live: true,
  });
  assert.ok(y(point.strategy) > y(0) && y(point.strategy) < 100);
  assert.ok(y(point.allStrategy) > 100);
  assert.equal(stopLabel(point), '−1% stops: COP, OXY');
  assert.equal(stopLabel({ ...point, stops: [] }), '');
  assert.equal(stopLabel({ ...point, stops: [], allStops: [] }), '');
});

test('[E60] [R104] [R103] [R105] inspection includes the fixed picks and a live point one second after a bar', () => {
  const open = Date.parse('2026-12-29T06:30:00-08:00');
  const bar = open + 30 * 60_000;
  const close = open + 390 * 60_000;
  const { x, y, nearest } = watchlistScale({
    date: '2026-12-29', open, close, asOf: bar + 1000, covered: 100, total: 100,
    missing: [], stale: [], best: [], worst: [], error: null, live: true,
    points: [
      { time: open, all: 0, allStrategy: 0, allCount: 100, allStops: [], best: 0, worst: 0, selected: 0, selectedCount: 10, strategy: 0, pair: 0, stops: [], spy: 0 },
      { time: bar, all: 0.2, allStrategy: 0.2, allCount: 100, allStops: [], best: 3, worst: -1, selected: 4, selectedCount: 10, strategy: 4, pair: 0.3, stops: [], spy: 0.1 },
      { time: bar + 1000, all: 0.22, allStrategy: 0.22, allCount: 100, allStops: [], best: 3.2, worst: -1, selected: 4, selectedCount: 10, strategy: 4, pair: 0.3, stops: [], spy: 0.1 },
    ],
  });
  assert.ok(Math.abs((x(bar) - x(open)) / (x(close) - x(open)) - 30 / 390) < 1e-9);
  assert.ok(y(3.2) < y(0) && y(0) < y(-1));
  assert.ok(y(4) > 0 && y(4) < y(3.2));
  assert.equal(nearest(x(bar - 60_000)), 1);
  assert.equal(nearest(x(bar + 800)), 2);
  assert.equal(nearest(x(close)), 2);
});
