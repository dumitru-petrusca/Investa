import test from 'node:test';
import assert from 'node:assert/strict';

import { formatSignedPercent } from '../src/logic.js';
import { Decimal, Rational } from '../src/decimal.js';
import {
  applyTradeToQuote,
  FINNHUB_WS_URL,
  LivePriceStream,
  MAX_LIVE_SYMBOLS,
  mergePolledQuote,
  parseLiveMessage,
  RECONNECT_BASE_MS,
  type LiveStatus,
  type LiveTrade,
  type SocketLike,
  type TimerApi,
} from '../src/liveStream.js';
import { nyDateTimeToUtcMs } from '../src/marketCalendar.js';
import type { Quote } from '../src/types.js';

class FakeSocket implements SocketLike {
  readyState = 0;
  sent: unknown[] = [];
  closed = false;
  onopen: ((ev: unknown) => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onclose: ((ev: unknown) => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;
  constructor(readonly url: string) {}
  send(data: string): void {
    this.sent.push(JSON.parse(data));
  }
  close(): void {
    this.closed = true;
  }
  open(): void {
    this.readyState = 1;
    this.onopen?.({});
  }
  receive(obj: unknown): void {
    this.onmessage?.({ data: JSON.stringify(obj) });
  }
  drop(): void {
    this.readyState = 3;
    this.onclose?.({});
  }
}

class FakeTimers implements TimerApi {
  private nextId = 1;
  tasks = new Map<number, { fn: () => void; ms: number }>();
  setTimeout(fn: () => void, ms: number): unknown {
    const id = this.nextId++;
    this.tasks.set(id, { fn, ms });
    return id;
  }
  clearTimeout(id: unknown): void {
    this.tasks.delete(id as number);
  }
  runAll(): number[] {
    const delays: number[] = [];
    for (const [id, t] of [...this.tasks]) {
      this.tasks.delete(id);
      delays.push(t.ms);
      t.fn();
    }
    return delays;
  }
}

function setup() {
  const sockets: FakeSocket[] = [];
  const timers = new FakeTimers();
  const batches: LiveTrade[][] = [];
  const statuses: LiveStatus[] = [];
  const stream = new LivePriceStream({
    socketFactory: (url) => {
      const s = new FakeSocket(url);
      sockets.push(s);
      return s;
    },
    onTrades: (t) => batches.push(t),
    onStatus: (s) => statuses.push(s),
    timers,
  });
  return { stream, sockets, timers, batches, statuses };
}

const t10 = nyDateTimeToUtcMs('2026-12-07', 10, 0);

test('[D18] [R82] parses Finnhub trade, ping, and error messages, dropping invalid trades', () => {
  const msg = parseLiveMessage(
    JSON.stringify({
      type: 'trade',
      data: [
        { s: 'GOOG', p: 285.4, t: t10 + 1000, v: 10 },
        { s: 'VOO', p: 0, t: t10, v: 1 },
        { s: 'NVDA', p: 130.8, v: 1 },
      ],
    }),
  );
  assert.deepEqual(msg, { kind: 'trades', trades: [{ ticker: 'GOOG', price: '285.4', time: t10 + 1000 }] });
  assert.deepEqual(parseLiveMessage('{"type":"ping"}'), { kind: 'ping' });
  assert.deepEqual(parseLiveMessage('{"type":"error","msg":"Invalid API key"}'), {
    kind: 'error',
    message: 'Invalid API key',
  });
  assert.deepEqual(parseLiveMessage('not json'), { kind: 'ignored' });
});

test('[E37] [R82] newest trade per batch updates price and keeps prevClose; older trades and polls do not regress it', () => {
  const quote: Quote = { ticker: 'GOOG', price: '285', prevClose: '281.75', asOf: t10 };
  const { stream, sockets, timers, batches } = setup();
  stream.start('KEY', ['GOOG']);
  sockets[0]!.open();
  sockets[0]!.receive({
    type: 'trade',
    data: [
      { s: 'GOOG', p: 285.4, t: t10 + 1000, v: 5 },
      { s: 'GOOG', p: 285.6, t: t10 + 1500, v: 5 },
    ],
  });
  timers.runAll();
  assert.equal(batches.length, 1);
  assert.deepEqual(batches[0], [{ ticker: 'GOOG', price: '285.6', time: t10 + 1500 }]);

  const updated = applyTradeToQuote(quote, batches[0]![0]!)!;
  assert.deepEqual(updated, { ticker: 'GOOG', price: '285.6', prevClose: '281.75', asOf: t10 + 1500 });
  const day = Rational.fromDecimals(
    Decimal.from(updated.price).sub(Decimal.from(updated.prevClose!)),
    Decimal.from(updated.prevClose!),
  );
  assert.equal(formatSignedPercent(day).text, '+1.37%');

  // Older trade ignored
  assert.equal(applyTradeToQuote(updated, { ticker: 'GOOG', price: '284', time: t10 - 1000 }), null);

  // A 60-second refresh with an older timestamp keeps the streamed price but takes prevClose
  const polled: Quote = { ticker: 'GOOG', price: '285.2', prevClose: '281.80', asOf: t10 };
  assert.deepEqual(mergePolledQuote(updated, polled), {
    ticker: 'GOOG',
    price: '285.6',
    prevClose: '281.80',
    asOf: t10 + 1500,
  });
  // A newer poll wins
  const newer: Quote = { ticker: 'GOOG', price: '286', prevClose: '281.75', asOf: t10 + 60_000 };
  assert.deepEqual(mergePolledQuote(updated, newer), newer);

  // A ticker with no quote gets one with no prevClose (Day shows "—")
  assert.deepEqual(applyTradeToQuote(undefined, { ticker: 'MU', price: '674.8', time: t10 }), {
    ticker: 'MU',
    price: '674.8',
    prevClose: null,
    asOf: t10,
  });
});

test('[R82] [D18] subscribes up to 50 held tickers, follows holding changes, and ignores unsubscribed symbols', () => {
  const { stream, sockets, timers, batches, statuses } = setup();
  const many = Array.from({ length: 60 }, (_, i) => `T${i}`);
  stream.start('my key', many);
  assert.equal(sockets[0]!.url, `${FINNHUB_WS_URL}?token=my%20key`);
  assert.deepEqual(statuses, ['connecting']);
  sockets[0]!.open();
  assert.deepEqual(statuses, ['connecting', 'open']);
  assert.equal(sockets[0]!.sent.length, MAX_LIVE_SYMBOLS);
  assert.deepEqual(sockets[0]!.sent[0], { type: 'subscribe', symbol: 'T0' });

  sockets[0]!.sent = [];
  stream.setTickers(['T0', 'NEW']);
  assert.equal(sockets[0]!.sent.filter((m) => (m as { type: string }).type === 'unsubscribe').length, 49);
  assert.deepEqual(sockets[0]!.sent.at(-1), { type: 'subscribe', symbol: 'NEW' });

  sockets[0]!.receive({ type: 'trade', data: [{ s: 'T5', p: 10, t: t10, v: 1 }] });
  timers.runAll();
  assert.equal(batches.length, 0);
});

test('[R82] reconnects with backoff after a drop, stops cleanly, and restarts on a new key', () => {
  const { stream, sockets, timers, statuses } = setup();
  stream.start('KEY', ['GOOG']);
  sockets[0]!.open();
  sockets[0]!.drop();
  assert.equal(statuses.at(-1), 'connecting');
  assert.deepEqual(timers.runAll(), [RECONNECT_BASE_MS]);
  assert.equal(sockets.length, 2);
  sockets[1]!.drop();
  assert.deepEqual(timers.runAll(), [RECONNECT_BASE_MS * 2]);
  sockets[2]!.open();
  assert.deepEqual(sockets[2]!.sent, [{ type: 'subscribe', symbol: 'GOOG' }]);

  stream.start('KEY', ['GOOG']); // same key: no reconnect
  assert.equal(sockets.length, 3);
  stream.start('OTHER', ['GOOG']); // new key: reconnect
  assert.equal(sockets[2]!.closed, true);
  assert.equal(sockets.length, 4);

  stream.stop();
  assert.equal(sockets[3]!.closed, true);
  assert.equal(statuses.at(-1), 'off');
  assert.equal(timers.tasks.size, 0);
});

test('[R82] [D10] a trade in a later 5-minute slot closes the previous slot', async () => {
  const { startsNewSlot } = await import('../src/liveStream.js');
  const slot = 5 * 60_000;
  const at = (m: number, s: number) => nyDateTimeToUtcMs('2026-12-08', 10, m, s);
  assert.equal(startsNewSlot(at(49, 58), at(50, 1), slot), true);
  assert.equal(startsNewSlot(at(45, 1), at(49, 59), slot), false);
  assert.equal(startsNewSlot(at(50, 0), at(50, 0) + 500, slot), true); // 10:50:00 ends its slot
});

test('[D2] [R82] the regular session runs from 09:30 to the close, plus 5 s for the closing print', async () => {
  const { isInRegularSession, CLOSE_PRINT_GRACE_MS } = await import('../src/marketCalendar.js');
  const day = '2026-12-09';
  assert.equal(CLOSE_PRINT_GRACE_MS, 5000);
  assert.equal(isInRegularSession(nyDateTimeToUtcMs(day, 9, 29, 59)), false);
  assert.equal(isInRegularSession(nyDateTimeToUtcMs(day, 9, 30)), true);
  assert.equal(isInRegularSession(nyDateTimeToUtcMs(day, 16, 0, 5)), true);
  assert.equal(isInRegularSession(nyDateTimeToUtcMs(day, 16, 0, 6)), false);
  assert.equal(isInRegularSession(nyDateTimeToUtcMs('2026-11-27', 13, 0, 4)), true); // early close
  assert.equal(isInRegularSession(nyDateTimeToUtcMs('2026-11-27', 13, 1)), false);
  assert.equal(isInRegularSession(nyDateTimeToUtcMs('2026-12-12', 12, 0)), false); // Saturday
});

test('[E41] [R82] [D2] pre-market and after-hours prices never replace the regular close', () => {
  const day = '2026-12-09';
  const at = (h: number, m: number, s = 0) => nyDateTimeToUtcMs(day, h, m, s);
  let q: Quote = { ticker: 'MU', price: '727.40', prevClose: '665.15', asOf: at(15, 59, 58) };
  // The closing print, stamped 0.4 s after the close, still counts
  q = applyTradeToQuote(q, { ticker: 'MU', price: '739.08', time: at(16, 0) + 400 })!;
  assert.equal(q.price, '739.08');
  // After-hours trades are ignored
  assert.equal(applyTradeToQuote(q, { ticker: 'MU', price: '735.20', time: at(16, 5, 10) }), null);
  assert.equal(applyTradeToQuote(q, { ticker: 'MU', price: '737.10', time: at(16, 26, 30) }), null);
  const day$ = Decimal.from(q.price).sub(Decimal.from(q.prevClose!));
  assert.equal(day$.toString(), '73.93');
  assert.equal(formatSignedPercent(Rational.fromDecimals(day$, Decimal.from(q.prevClose!))).text, '+11.11%');

  // An after-hours refresh keeps the close; a regular one replaces an earlier after-hours price
  const afterHoursPoll: Quote = { ticker: 'MU', price: '737.10', prevClose: '665.15', asOf: at(16, 26, 58) };
  assert.deepEqual(mergePolledQuote(q, afterHoursPoll), q);
  const closePoll: Quote = { ticker: 'MU', price: '739.08', prevClose: '665.15', asOf: at(16, 0) };
  assert.deepEqual(mergePolledQuote(afterHoursPoll, closePoll), closePoll);

  // Next morning before the open: pre-market trades and refreshes leave the close alone
  const preMarket = nyDateTimeToUtcMs('2026-12-10', 8, 0);
  assert.equal(applyTradeToQuote(q, { ticker: 'MU', price: '741.00', time: preMarket }), null);
  assert.deepEqual(
    mergePolledQuote(q, { ticker: 'MU', price: '741.00', prevClose: '739.08', asOf: preMarket }),
    q,
  );

  // With nothing from today's session yet, an after-hours refresh is the best price available
  const yesterday: Quote = { ticker: 'MU', price: '665.15', prevClose: '650.00', asOf: nyDateTimeToUtcMs('2026-12-08', 16, 0) };
  assert.deepEqual(mergePolledQuote(yesterday, afterHoursPoll), afterHoursPoll);
});
