import test from 'node:test';
import assert from 'node:assert/strict';

import { Decimal } from '../src/decimal.js';
import {
  buildFedOverlay,
  formatRate,
  growthBetween,
  parseFedFundsCsv,
  rateOn,
  showsFedOverlay,
  type FedFundsSeries,
} from '../src/fedFunds.js';
import type { ChartPoint, ChartSeriesResult, PurchaseEvent } from '../src/history.js';
import { formatSignedPercent } from '../src/logic.js';
import { nyDateTimeToUtcMs } from '../src/marketCalendar.js';
import type { Horizon } from '../src/types.js';

/** A DFF CSV with one value per calendar day from `from` (inclusive) for `days` days. */
function dffCsv(from: string, days: number, rate: string): string {
  const rows = ['observation_date,DFF'];
  const start = Date.parse(`${from}T00:00:00Z`);
  for (let i = 0; i < days; i++) {
    rows.push(`${new Date(start + i * 86_400_000).toISOString().slice(0, 10)},${rate}`);
  }
  return rows.join('\n') + '\n';
}

function point(nyDate: string, value: string, purchases: PurchaseEvent[] = []): ChartPoint {
  return { time: nyDateTimeToUtcMs(nyDate, 16, 0), nyDate, value: Decimal.from(value), purchases };
}

function series(mode: 'portfolio' | 'ticker', horizon: Horizon, points: ChartPoint[]): ChartSeriesResult {
  return {
    mode,
    ticker: mode === 'ticker' ? 'TSLA' : undefined,
    horizon,
    points,
    change: null,
    previousClose: null,
    excludedTickers: [],
    hasAnyBuyDate: false,
    gridlines: [],
  };
}

const flat360: FedFundsSeries = parseFedFundsCsv(dffCsv('2026-11-25', 30, '3.60'))!;

test('[D19] [R85] parses the DFF CSV, skipping missing values; the last rate carries forward, none before the first', () => {
  const csv = 'observation_date,DFF\n1954-07-01,1.13\n1954-07-02,.\n1954-07-03,1.25\nbad,row\n2026-12-08,3.89\n2026-12-09,3.89\n';
  const s = parseFedFundsCsv(csv)!;
  assert.equal(s.firstDate, '1954-07-01');
  assert.equal(s.lastDate, '2026-12-09');
  assert.equal(rateOn(s, '1954-07-02'), '1.13'); // "." skipped: the previous value carries forward
  assert.equal(rateOn(s, '1954-07-03'), '1.25');
  assert.equal(rateOn(s, '2026-12-10'), '3.89'); // after the last published day
  assert.equal(rateOn(s, '1954-06-30'), null); // before July 1, 1954
  assert.equal(formatRate('3.6'), '3.60%');
  assert.equal(parseFedFundsCsv('<html>not a csv</html>'), null);
  assert.equal(parseFedFundsCsv('DATE,DFF\n'), null);
});

test('[E42] [R84] [R83] ticker chart: cash grows $100.00 -> $100.10 over 10 nights at 3.60%, flat 3.60% rate line', () => {
  const overlay = buildFedOverlay(
    series('ticker', '1M', [point('2026-12-01', '100.00'), point('2026-12-11', '110.00')]),
    flat360,
  )!;
  assert.deepEqual(overlay.rates.map(formatRate), ['3.60%', '3.60%']);
  assert.equal(formatRate(overlay.peakRate), '3.60%');
  assert.equal(formatRate(overlay.latestRate), '3.60%');
  assert.equal(overlay.cash[0]!.toFixed(2), '100.00');
  assert.equal(overlay.cash[1]!.toFixed(2), '100.10');
  assert.equal(formatSignedPercent(overlay.cashChange!).text, '+0.10%');
});

test('[E43] [R84] Portfolio chart: money put in at a purchase earns the rate from its start point', () => {
  const lot: PurchaseEvent = {
    ticker: 'VOO',
    quantity: '1',
    costBasis: null,
    buyDate: '2026-12-06',
    valueAtStart: Decimal.from('500.00'),
  };
  const overlay = buildFedOverlay(
    series('portfolio', '1M', [
      point('2026-12-01', '1000.00'),
      point('2026-12-06', '1500.00', [lot]),
      point('2026-12-11', '1520.00'),
    ]),
    flat360,
  )!;
  assert.equal(overlay.cash[2]!.toFixed(2), '1501.25'); // $1,000 x 1.0001^10 + $500 x 1.0001^5
  assert.equal(formatSignedPercent(overlay.cashChange!).text, '+0.08%');
});

test('[R83] [R85] no overlays on 1D or 5D, or when the chart starts before the first published rate', () => {
  assert.equal(showsFedOverlay('1D'), false);
  assert.equal(showsFedOverlay('5D'), false);
  assert.equal(showsFedOverlay('1M'), true);
  assert.equal(showsFedOverlay('MAX'), true);
  const pts = [point('2026-12-01', '100'), point('2026-12-02', '101')];
  assert.equal(buildFedOverlay(series('ticker', '1D', pts), flat360), null);
  assert.equal(buildFedOverlay(series('ticker', '5D', pts), flat360), null);
  const early = [point('2026-11-20', '100'), point('2026-12-02', '101')]; // series starts Nov 25
  assert.equal(buildFedOverlay(series('ticker', '6M', early), flat360), null);
});

test('[R24] [D19] [R84] compounding: each night earns rate / 360, with 16-decimal growth factors', () => {
  assert.equal(growthBetween(flat360, '2026-12-01', '2026-12-11')!.toFixed(16), '1.0010004501200210');
  assert.equal(growthBetween(flat360, '2026-12-11', '2026-12-11')!.toString(), '1');
  // A rate change applies from its own night on
  const stepped = parseFedFundsCsv('observation_date,DFF\n2026-12-01,3.60\n2026-12-02,3.60\n2026-12-03,7.20\n')!;
  // nights Dec 1, 2 at 3.60% (x1.0001 each), Dec 3 at 7.20% (x1.0002)
  assert.equal(growthBetween(stepped, '2026-12-01', '2026-12-04')!.toFixed(12), '1.000400050002');
});
