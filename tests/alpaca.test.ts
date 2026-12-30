import test from 'node:test';
import assert from 'node:assert/strict';

import { AlpacaError, fetchAlpacaBars, fetchAlpacaTrades } from '../src/alpaca.js';

const keys = { keyId: 'fixture-id', secretKey: 'fixture-secret' };
const t = '2026-12-07T14:30:00Z';
const start = Date.parse(t);
const end = start + 300_000;
const bar = { t, o: 50, c: '50.1300', l: '49.500' };

test('[D23] [R106] [R103] five-minute raw IEX bars include lows and span inclusive bounds across pages', async () => {
  const urls: URL[] = [];
  const bars = await fetchAlpacaBars(['AAA', 'BBB'], start, end, keys, async input => {
    urls.push(new URL(String(input)));
    return Response.json(urls.length === 1 ? {
      bars: {
        AAA: [null, { ...bar, t: '2026-12-07T14:25:00Z' }, { ...bar, t: new Date(end).toISOString() },
          { ...bar, t: '2026-12-07T14:31:00Z' }],
        BBB: [{ ...bar, o: -1 }, { ...bar, c: 'invalid' }],
        OTHER: [bar],
      },
      next_page_token: 'a+/b=',
    } : {
      bars: { AAA: [bar, { ...bar, t: '2026-12-07T14:40:00Z' }] },
      next_page_token: null,
    });
  });
  assert.equal(urls.length, 2);
  const expected = {
    symbols: 'AAA,BBB', start: new Date(start).toISOString(), end: new Date(end).toISOString(),
    timeframe: '5Min', adjustment: 'raw', limit: '10000', feed: 'iex',
  };
  assert.equal(urls[0]!.pathname, '/v2/stocks/bars');
  assert.deepEqual(Object.fromEntries(urls[0]!.searchParams), expected);
  assert.deepEqual(Object.fromEntries(urls[1]!.searchParams), { ...expected, page_token: 'a+/b=' });
  assert.deepEqual(bars, { AAA: [start, end].map(time => ({ time, open: '50', close: '50.13', low: '49.5' })) });
});

test('[D23] [R104] [R79] one IEX latest-trade request for 100 unique symbols; keys only in headers', async () => {
  const symbols = Array.from({ length: 100 }, (_, i) => `S${i}`);
  const requests: Request[] = [];
  const trade = { t: '2026-12-07T14:30:00.123456789Z', p: 25.5 };
  const trades = await fetchAlpacaTrades([...symbols, 'S0', '__proto__', 'constructor', 'X,Y'], keys, async (url, init) => {
    assert.ok(init?.signal instanceof AbortSignal);
    requests.push(new Request(url, init));
    return Response.json({ trades: {
      S0: trade, S99: { t, p: '0.012300' }, S1: { t, p: 0 }, S2: { t, p: '1e9999999' },
      S3: { t: 'bad', p: 1 }, S4: null, S5: { t, p: true }, S6: { t: '2026', p: 5 },
      OTHER: trade, ['__proto__']: trade, constructor: trade,
    } });
  });
  assert.equal(requests.length, 1);
  const [req] = requests;
  assert.ok(req);
  const url = new URL(req.url);
  assert.equal(url.origin + url.pathname, 'https://data.alpaca.markets/v2/stocks/trades/latest');
  assert.deepEqual(Object.fromEntries(url.searchParams), { symbols: symbols.join(','), feed: 'iex' });
  assert.deepEqual(Object.fromEntries(req.headers), {
    'apca-api-key-id': keys.keyId, 'apca-api-secret-key': keys.secretKey,
  });
  assert.equal(req.redirect, 'error');
  assert.deepEqual(trades, { S0: { time: start + 123, price: '25.5' }, S99: { time: start, price: '0.0123' } });
});

test('[D23] [R104] [R79] safe errors preserve HTTP status but never echo provider or network text', async () => {
  for (const status of [401, 403, 429, 503]) {
    const fetchImpl = async () => new Response(keys.secretKey, { status });
    await assert.rejects(fetchAlpacaTrades(['AAA'], keys, fetchImpl), error =>
      error instanceof AlpacaError && error.status === status && !String(error).includes(keys.secretKey));
  }
  const failures: (typeof fetch)[] = [
    async () => { throw new Error(keys.secretKey); },
    async () => new Response(keys.secretKey),
    async () => Response.json(null),
    async () => Response.json({ trades: [] }),
    async () => Response.json({}),
  ];
  for (const fetchImpl of failures) {
    await assert.rejects(fetchAlpacaTrades(['AAA'], keys, fetchImpl), error =>
      error instanceof AlpacaError && error.status === 502 && !String(error).includes(keys.secretKey));
  }
});

test('[D23] [R104] reject broken or unbounded bar pagination rather than returning partial history', async () => {
  for (const body of [{ bars: null }, { bars: {}, next_page_token: 1 }]) {
    await assert.rejects(fetchAlpacaBars(['AAA'], start, end, keys, async () => Response.json(body)), { status: 502 });
  }
  for (const repeat of [true, false]) {
    let pages = 0;
    await assert.rejects(fetchAlpacaBars(['AAA'], start, end, keys, async () => {
      pages++;
      if (pages > 5) return Response.json({ bars: {} });
      return Response.json({ bars: { AAA: [bar] }, next_page_token: repeat ? 'same' : String(pages) });
    }), { status: 502 });
    assert.equal(pages, repeat ? 2 : 5);
  }
});
