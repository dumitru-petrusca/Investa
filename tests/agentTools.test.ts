import test from 'node:test';
import assert from 'node:assert/strict';

import {
  buildChatContextSummary,
  executeReadTool,
  prepareWriteToolCall,
  type AgentContextSnapshot,
} from '../src/agentTools.js';
import { nyDateTimeToUtcMs } from '../src/marketCalendar.js';
import { defaultEventsCache, defaultSettings } from '../src/storage.js';
import type { Holding } from '../src/types.js';

function makeCtx(): AgentContextSnapshot {
  const now = nyDateTimeToUtcMs('2026-11-29', 12, 0);
  const eventsCache = defaultEventsCache();
  eventsCache.tickers.AAPL = {
    name: 'Apple Inc.',
    isEtf: false,
    autoPeers: ['MSFT', 'GOOG'],
    analysts: {
      fetchedAt: now,
      recommendations: [
        { period: '2026-11-01', strongBuy: 10, buy: 10, hold: 5, sell: 0, strongSell: 0 },
      ],
      earnings: [
        { period: '2026-09-30', quarter: 3, year: 2026, actual: '1.85', estimate: '1.78' },
      ],
    },
  };
  return {
    holdings: [
      {
        ticker: 'AAPL',
        lots: [
          { quantity: '10', costBasis: '150', buyDate: '2024-03-03' },
          { quantity: '5', costBasis: null, buyDate: null },
        ],
      },
    ],
    sales: [],
    instructions: [],
    reminders: [],
    quotes: {
      AAPL: { ticker: 'AAPL', price: '200', prevClose: '190', asOf: now },
    },
    failed: new Set(),
    settings: {
      ...defaultSettings(),
      finnhubKey: 'SECRET_FINNHUB',
      twelveDataKey: 'SECRET_TWELVE',
      alpacaKeyId: 'SECRET_ALPACA_ID',
      alpacaSecretKey: 'SECRET_ALPACA_KEY',
      geminiKey: 'SECRET_GEMINI',
    },
    peerOverrides: {},
    eventsCache,
    historyByTicker: {},
    notificationPermission: 'default',
    fedFunds: null,
    fedFundsFailed: false,
    now,
  };
}

test('[R42] [R50] [R58] [R74] [R79] read tools return formatted data and NEVER leak API keys or EPS amounts', () => {
  const ctx = makeCtx();

  const summaryText = buildChatContextSummary(ctx);
  assert.match(summaryText, /AAPL/);
  assert.match(summaryText, /\$3,000/);
  assert.equal(summaryText.includes('SECRET_'), false);

  const settingsRes = executeReadTool('get_settings', {}, ctx);
  const settingsJson = JSON.stringify(settingsRes);
  assert.equal(settingsJson.includes('SECRET_'), false);
  assert.deepEqual(settingsRes.apiKeysSet, { finnhub: true, twelveData: true, alpaca: true, gemini: true });

  const holdingsRes = executeReadTool('get_holdings', {}, ctx) as { holdings: Array<Record<string, unknown>> };
  assert.equal(holdingsRes.holdings[0]!.value, '$3,000');
  assert.equal(holdingsRes.holdings[0]!.price, '$200.00');
  assert.equal(holdingsRes.holdings[0]!.dayDelta, '+5.26%');

  const eventsRes = executeReadTool('get_events', { ticker: 'AAPL' }, ctx);
  const eventsJson = JSON.stringify(eventsRes);
  assert.match(eventsJson, /\+3\.93%/);
  // R74: EPS dollar/currency amounts must NOT be included
  assert.equal(eventsJson.includes('1.85'), false);
  assert.equal(eventsJson.includes('1.78'), false);

  // R50: get_price_history says when not loaded yet
  const histRes = executeReadTool('get_price_history', { horizon: '1M' }, ctx);
  assert.equal(histRes.loaded, false);
});

test('[E9] [R4] [R51] invalid update_lot rejected before confirmation card is shown', () => {
  const holdings: Holding[] = [
    { ticker: 'AAPL', lots: [{ quantity: '10', costBasis: '150', buyDate: null }] },
  ];
  const res = prepareWriteToolCall(
    'update_lot',
    { ticker: 'AAPL', lot: 1, costBasis: '0' },
    holdings,
    '2026-11-29',
  );
  assert.equal(res.ok, false);
  // Clearing costBasis with empty string is allowed (R4)
  const clearRes = prepareWriteToolCall(
    'update_lot',
    { ticker: 'AAPL', lot: 1, costBasis: '' },
    holdings,
    '2026-11-29',
  );
  assert.equal(clearRes.ok, true);
});

test('[E15] [E21] [R51] [R63] write tool confirmation card descriptions match spec', () => {
  const holdings: Holding[] = [
    { ticker: 'AAPL', lots: [{ quantity: '10', costBasis: '150', buyDate: null }] },
    { ticker: 'HOOD', lots: [{ quantity: '72', costBasis: '139.575', buyDate: '2025-10-10' }] },
  ];

  const addCard = prepareWriteToolCall(
    'add_lot',
    { ticker: 'aapl', quantity: '5', costBasis: '180' },
    holdings,
    '2026-11-29',
  );
  assert.equal(addCard.ok, true);
  if (addCard.ok) {
    assert.equal(addCard.description, 'Add lot: AAPL, 5 shares @ $180.00');
  }

  const peerCard = prepareWriteToolCall(
    'set_peers',
    { ticker: 'HOOD', peers: ['COIN', 'SOFI'] },
    holdings,
    '2026-11-29',
  );
  assert.equal(peerCard.ok, true);
  if (peerCard.ok) {
    assert.equal(peerCard.description, 'Set HOOD peers: COIN, SOFI (replaces automatic)');
  }

  const clearPeers = prepareWriteToolCall('set_peers', { ticker: 'HOOD', peers: [] }, holdings, '2026-11-29');
  assert.equal(clearPeers.ok, true);
  if (clearPeers.ok) {
    assert.match(clearPeers.description, /Clear HOOD manual peers/);
  }
});

test('[E44] [R50] [R84] [R83] [R85] get_price_history adds the fed funds rate and cash line for 1M and longer', async () => {
  const { parseFedFundsCsv } = await import('../src/fedFunds.js');
  const rows = ['observation_date,DFF'];
  for (let d = 25; d <= 54; d++) {
    const day = new Date(Date.UTC(2026, 10, d));
    rows.push(`${day.toISOString().slice(0, 10)},3.60`);
  }
  const at = (date: string) => nyDateTimeToUtcMs(date, 16, 0);
  const holding: Holding = { ticker: 'TSLA', lots: [{ quantity: '2', costBasis: null, buyDate: null }] };
  const ctx: AgentContextSnapshot = {
    ...makeCtx(),
    holdings: [holding],
    quotes: { TSLA: { ticker: 'TSLA', price: '110.00', prevClose: '108.00', asOf: at('2026-12-11') } },
    historyByTicker: {
      TSLA: {
        '1Y': {
          key: 'TSLA:1Y',
          ticker: 'TSLA',
          bucket: '1Y',
          points: [
            { time: at('2026-12-01'), nyDate: '2026-12-01', close: '100.00' },
            { time: at('2026-12-11'), nyDate: '2026-12-11', close: '110.00' },
          ],
          newestTime: at('2026-12-11'),
          updatedAt: at('2026-12-11'),
        },
      },
    },
    fedFunds: parseFedFundsCsv(rows.join('\n')),
    now: nyDateTimeToUtcMs('2026-12-11', 17, 0),
  };

  const res = executeReadTool('get_price_history', { horizon: '1M', ticker: 'TSLA' }, ctx) as {
    fedFunds: Record<string, unknown>;
    points: Array<Record<string, string>>;
  };
  assert.deepEqual(res.fedFunds, {
    loaded: true,
    startRate: '3.60%',
    latestRate: '3.60%',
    peakRate: '3.60%',
    cash: { startValue: '$100.00', endValue: '$100.10', change: '+0.10%' },
  });
  assert.deepEqual(
    res.points.map((p) => [p.date, p.price, p.fedFundsRate, p.cash]),
    [
      ['2026-12-01', '$100.00', '3.60%', '$100.00'],
      ['2026-12-11', '$110.00', '3.60%', '$100.10'],
    ],
  );

  // The Portfolio chart: whole dollars, like the chart (2 shares: $200 -> $220, cash $200 -> $200)
  const port = executeReadTool('get_price_history', { horizon: '1M' }, ctx) as {
    fedFunds: { cash: Record<string, string> };
    points: Array<Record<string, string>>;
  };
  assert.deepEqual(port.fedFunds.cash, { startValue: '$200', endValue: '$200', change: '+0.10%' });
  assert.equal(port.points.at(-1)!.cash, '$200');

  // 1D and 5D have none; a failed load says so (R85)
  assert.equal('fedFunds' in executeReadTool('get_price_history', { horizon: '1D', ticker: 'TSLA' }, ctx), false);
  const failed = executeReadTool('get_price_history', { horizon: '1M', ticker: 'TSLA' }, {
    ...ctx,
    fedFunds: null,
    fedFundsFailed: true,
  }) as { fedFunds: Record<string, unknown> };
  assert.deepEqual(failed.fedFunds, { loaded: false, message: "Couldn't load the fed funds rate." });
});
