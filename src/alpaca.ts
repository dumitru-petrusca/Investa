import { Decimal } from './decimal.js';

export interface AlpacaKeys { keyId: string; secretKey: string }
export interface AlpacaBar { time: number; open: string; close: string; low?: string }
export interface AlpacaTrade { time: number; price: string }

export class AlpacaError extends Error {
  readonly status: number;

  constructor(status = 502) {
    super(`Alpaca request failed (${status})`);
    this.status = status;
  }
}

const BATCH_SIZE = 100;
const MAX_PAGES = 5;

function* batches(symbols: readonly string[]) {
  const unique = [...new Set(symbols.filter(s => /^[A-Z0-9.-]{1,10}$/.test(s)))];
  for (let i = 0; i < unique.length; i += BATCH_SIZE) yield unique.slice(i, i + BATCH_SIZE);
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function price(value: unknown): string | undefined {
  if (typeof value !== 'number' && typeof value !== 'string') return;
  // Bound input size and exponents before expanding an external decimal.
  if (String(value).length > 64 || !Number.isFinite(Number(value)) || Number(value) <= 0) return;
  return Decimal.tryParse(value)?.toString();
}

function timestamp(value: unknown): number {
  // Alpaca uses RFC 3339 with up to nanosecond precision.
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d\d:\d\d:\d\d(?:\.\d{1,9})?(?:Z|[+-]\d\d:\d\d)$/.test(value)) return NaN;
  return Date.parse(value);
}

async function request(
  endpoint: 'bars' | 'trades/latest', params: URLSearchParams, keys: AlpacaKeys, fetchImpl: typeof fetch,
): Promise<Record<string, unknown>> {
  try {
    const response = await fetchImpl(`https://data.alpaca.markets/v2/stocks/${endpoint}?${params}`, {
      headers: { 'APCA-API-KEY-ID': keys.keyId, 'APCA-API-SECRET-KEY': keys.secretKey },
      redirect: 'error',
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) throw new AlpacaError(response.status);
    const body: unknown = await response.json();
    if (!isObject(body)) throw new AlpacaError();
    return body;
  } catch (error) {
    // Never forward upstream content, headers or transport errors.
    throw error instanceof AlpacaError ? error : new AlpacaError();
  }
}

export async function fetchAlpacaBars(
  symbols: readonly string[], start: number, end: number, keys: AlpacaKeys, fetchImpl: typeof fetch,
): Promise<Record<string, AlpacaBar[]>> {
  const result: Record<string, AlpacaBar[]> = {};
  for (const batch of batches(symbols)) {
    const params = new URLSearchParams({
      symbols: batch.join(','), timeframe: '5Min', adjustment: 'raw', limit: '10000', feed: 'iex',
      start: new Date(start).toISOString(), end: new Date(end).toISOString(),
    });
    const seen = new Set<string>();
    for (;;) {
      const { bars, next_page_token: token } = await request('bars', params, keys, fetchImpl);
      if (!isObject(bars)) throw new AlpacaError();
      for (const symbol of batch) {
        const rows = bars[symbol];
        if (!Array.isArray(rows)) continue;
        for (const row of rows) {
          if (!isObject(row)) continue;
          const time = timestamp(row.t);
          if (!(time >= start && time <= end) || time % 300_000 !== 0) continue;
          const open = price(row.o);
          const close = price(row.c);
          const low = price(row.l);
          if (open && close) (result[symbol] ??= []).push({ time, open, close, low });
        }
      }
      if (token == null) break;
      if (typeof token !== 'string' || !token || seen.has(token) || seen.size >= MAX_PAGES - 1) {
        throw new AlpacaError();
      }
      seen.add(token);
      params.set('page_token', token);
    }
  }
  for (const rows of Object.values(result)) rows.sort((a, b) => a.time - b.time);
  return result;
}

export async function fetchAlpacaTrades(
  symbols: readonly string[], keys: AlpacaKeys, fetchImpl: typeof fetch,
): Promise<Record<string, AlpacaTrade>> {
  const result: Record<string, AlpacaTrade> = {};
  for (const batch of batches(symbols)) {
    const params = new URLSearchParams({ symbols: batch.join(','), feed: 'iex' });
    const { trades } = await request('trades/latest', params, keys, fetchImpl);
    if (!isObject(trades)) throw new AlpacaError();
    for (const symbol of batch) {
      const row = trades[symbol];
      if (!isObject(row)) continue;
      const time = timestamp(row.t);
      const value = price(row.p);
      if (time > 0 && value) result[symbol] = { time, price: value };
    }
  }
  return result;
}
