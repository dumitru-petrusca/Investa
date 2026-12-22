import { Decimal } from './decimal.js';
import type { Quote } from './types.js';

export type FetchLike = typeof fetch;

const FINNHUB_QUOTE_URL = 'https://finnhub.io/api/v1/quote';
const REQUEST_TIMEOUT_MS = 10_000;

export type QuoteFetchResult =
  | { status: 'ok'; quote: Quote }
  | { status: 'unknown' }
  | { status: 'error'; reason: string };

/**
 * Fetches a single quote from Finnhub GET /api/v1/quote (D1).
 * Timeout: 10s. API key is sent only to finnhub.io (R79).
 */
export async function fetchQuote(
  ticker: string,
  apiKey: string,
  fetchImpl: FetchLike = fetch,
  nowFn: () => number = Date.now,
): Promise<QuoteFetchResult> {
  if (!apiKey) {
    return { status: 'error', reason: 'missing API key' };
  }

  const url = `${FINNHUB_QUOTE_URL}?symbol=${encodeURIComponent(ticker)}&token=${encodeURIComponent(apiKey)}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

  try {
    const resp = await fetchImpl(url, { signal: controller.signal });
    if (!resp.ok) {
      if (resp.status === 401 || resp.status === 403) {
        return { status: 'error', reason: 'API key rejected' };
      }
      if (resp.status === 429) {
        return { status: 'error', reason: 'rate limited' };
      }
      return { status: 'error', reason: `HTTP ${resp.status}` };
    }

    let data: unknown;
    try {
      data = await resp.json();
    } catch {
      return { status: 'error', reason: 'invalid response' };
    }

    if (typeof data !== 'object' || data === null || Array.isArray(data)) {
      return { status: 'error', reason: 'invalid response' };
    }
    const obj = data as Record<string, unknown>;

    // D1: c -> price (c <= 0 or missing -> unknown when adding, failure during refresh)
    const rawC = obj.c;
    const priceDec =
      typeof rawC === 'number' || typeof rawC === 'string' ? Decimal.tryParse(rawC) : null;
    if (!priceDec || !priceDec.isPositive()) {
      return { status: 'unknown' };
    }

    // D1: pc -> prevClose (pc <= 0 or missing -> unavailable)
    const rawPc = obj.pc;
    const pcDec =
      typeof rawPc === 'number' || typeof rawPc === 'string' ? Decimal.tryParse(rawPc) : null;
    const prevClose = pcDec && pcDec.isPositive() ? pcDec.toString() : null;

    // D1: t (unix seconds) -> asOf (missing or <= 0 -> time of fetch)
    const rawT = obj.t;
    const asOf =
      typeof rawT === 'number' && Number.isFinite(rawT) && rawT > 0 ? rawT * 1000 : nowFn();

    return {
      status: 'ok',
      quote: {
        ticker,
        price: priceDec.toString(),
        prevClose,
        asOf,
      },
    };
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') {
      return { status: 'error', reason: 'timed out' };
    }
    return { status: 'error', reason: 'network error' };
  } finally {
    clearTimeout(timer);
  }
}

export interface BatchQuotesResult {
  quotes: Record<string, Quote>;
  failed: string[];
  succeeded: string[];
}

/**
 * Fetches quotes for all given tickers in parallel (D6).
 * Both 'unknown' (c <= 0 or missing) and 'error' count as refresh failures (R8, D1).
 */
export async function fetchAllQuotes(
  tickers: readonly string[],
  apiKey: string,
  fetchImpl: FetchLike = fetch,
  nowFn: () => number = Date.now,
): Promise<BatchQuotesResult> {
  const results = await Promise.all(
    tickers.map(async (ticker) => ({
      ticker,
      res: await fetchQuote(ticker, apiKey, fetchImpl, nowFn),
    })),
  );

  const quotes: Record<string, Quote> = {};
  const failed: string[] = [];
  const succeeded: string[] = [];

  for (const { ticker, res } of results) {
    if (res.status === 'ok') {
      quotes[ticker] = res.quote;
      succeeded.push(ticker);
    } else {
      failed.push(ticker);
    }
  }

  return { quotes, failed, succeeded };
}
