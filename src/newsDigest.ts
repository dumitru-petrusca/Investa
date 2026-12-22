import type { FetchLike } from './priceSource.js';
import type {
  DigestSentiment,
  HeadlineSentiment,
  NewsDigest,
  NewsDigestItem,
  NewsItem,
} from './types.js';

const GEMINI_BASE = 'https://generativelanguage.googleapis.com/v1beta/models';
const REQUEST_TIMEOUT_MS = 30_000;

export function computeHeadlinesHash(news: readonly NewsItem[]): string {
  return news.map((n) => `${n.datetime}|${n.headline}|${n.url}`).join('\n');
}

export interface DigestRequestTicker {
  ticker: string;
  name: string | null;
  news: NewsItem[];
  headlinesHash: string;
}

const VALID_DIGEST_SENTIMENTS = new Set<string>(['Positive', 'Neutral', 'Negative', 'Mixed']);
const VALID_ITEM_SENTIMENTS = new Set<string>(['Positive', 'Neutral', 'Negative']);

const RESPONSE_SCHEMA = {
  type: 'OBJECT',
  properties: {
    digests: {
      type: 'ARRAY',
      items: {
        type: 'OBJECT',
        properties: {
          ticker: { type: 'STRING' },
          sentiment: {
            type: 'STRING',
            enum: ['Positive', 'Neutral', 'Negative', 'Mixed'],
          },
          summary: { type: 'STRING' },
          items: {
            type: 'ARRAY',
            items: {
              type: 'OBJECT',
              properties: {
                index: { type: 'INTEGER' },
                sentiment: {
                  type: 'STRING',
                  enum: ['Positive', 'Neutral', 'Negative'],
                },
                relevant: { type: 'BOOLEAN' },
              },
              required: ['index', 'sentiment', 'relevant'],
            },
          },
        },
        required: ['ticker', 'sentiment', 'summary', 'items'],
      },
    },
  },
  required: ['digests'],
};

/**
 * Validates and parses Gemini's structured news digest JSON output (D15).
 * Invalid or missing ticker entries are ignored so they show no digest and retry later.
 */
export function parseNewsDigestResponse(
  rawText: string,
  requested: readonly DigestRequestTicker[],
  now: number,
): Record<string, NewsDigest> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return {};
  }
  if (typeof parsed !== 'object' || parsed === null) return {};
  const obj = parsed as Record<string, unknown>;
  if (!Array.isArray(obj.digests)) return {};

  const reqByTicker = new Map<string, DigestRequestTicker>();
  for (const r of requested) reqByTicker.set(r.ticker, r);

  const result: Record<string, NewsDigest> = {};

  for (const rawEntry of obj.digests) {
    if (typeof rawEntry !== 'object' || rawEntry === null) continue;
    const e = rawEntry as Record<string, unknown>;
    if (typeof e.ticker !== 'string') continue;
    const ticker = e.ticker.trim().toUpperCase();
    const req = reqByTicker.get(ticker);
    if (!req) continue;

    if (typeof e.sentiment !== 'string' || !VALID_DIGEST_SENTIMENTS.has(e.sentiment)) continue;
    const summary = typeof e.summary === 'string' ? e.summary.trim() : '';
    if (!summary) continue;
    if (!Array.isArray(e.items)) continue;

    const maxIdx = req.news.length;
    const seenIdx = new Set<number>();
    const validItems: NewsDigestItem[] = [];
    for (const rawIt of e.items) {
      if (typeof rawIt !== 'object' || rawIt === null) continue;
      const it = rawIt as Record<string, unknown>;
      const index = typeof it.index === 'number' && Number.isInteger(it.index) ? it.index : -1;
      if (index < 1 || index > maxIdx || seenIdx.has(index)) continue;
      if (typeof it.sentiment !== 'string' || !VALID_ITEM_SENTIMENTS.has(it.sentiment)) continue;
      if (typeof it.relevant !== 'boolean') continue;
      seenIdx.add(index);
      validItems.push({
        index,
        sentiment: it.sentiment as HeadlineSentiment,
        relevant: it.relevant,
      });
    }

    if (validItems.length === 0) continue;
    validItems.sort((a, b) => a.index - b.index);

    result[ticker] = {
      headlinesHash: req.headlinesHash,
      sentiment: e.sentiment as DigestSentiment,
      summary,
      items: validItems,
      fetchedAt: now,
    };
  }

  return result;
}

/**
 * Requests a batched AI news digest for all changed tickers in ONE Gemini call (R65, D15).
 * Sends only tickers, names, and numbered headlines — never holdings or API keys.
 */
export async function fetchNewsDigest(
  requested: readonly DigestRequestTicker[],
  apiKey: string,
  model: string,
  fetchImpl: FetchLike = fetch,
  nowFn: () => number = Date.now,
  signal?: AbortSignal,
): Promise<{ ok: true; digests: Record<string, NewsDigest> } | { ok: false; reason: string }> {
  if (!apiKey || requested.length === 0) {
    return { ok: true, digests: {} };
  }

  const lines: string[] = [
    'Analyze the recent news headlines below for each stock/ETF.',
    'For each ticker, provide:',
    '1. Overall sentiment for the company ("Positive", "Neutral", "Negative", or "Mixed") based ONLY on headlines that are actually about that company/fund.',
    '2. A concise 1-2 sentence summary of the relevant news.',
    '3. For each numbered headline, its sentiment ("Positive", "Neutral", or "Negative") and whether it is actually about the company/fund (relevant: true/false). Mark unrelated ticker-collision or generic articles as relevant: false.',
    '',
  ];

  for (const r of requested) {
    lines.push(`Ticker: ${r.ticker}${r.name ? ` (${r.name})` : ''}`);
    r.news.forEach((n, i) => {
      const dateStr = new Date(n.datetime).toISOString().slice(0, 10);
      const summaryBit = n.summary ? ` — ${n.summary.slice(0, 240)}` : '';
      lines.push(`  ${i + 1}. [${dateStr}${n.source ? ` · ${n.source}` : ''}] ${n.headline}${summaryBit}`);
    });
    lines.push('');
  }

  const body = {
    contents: [{ role: 'user', parts: [{ text: lines.join('\n') }] }],
    generationConfig: {
      thinkingConfig: { thinkingLevel: 'LOW' },
      responseMimeType: 'application/json',
      responseSchema: RESPONSE_SCHEMA,
    },
  };

  const url = `${GEMINI_BASE}/${encodeURIComponent(model)}:generateContent`;
  const controller = new AbortController();
  const onOuterAbort = () => controller.abort();
  signal?.addEventListener('abort', onOuterAbort, { once: true });
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

  try {
    const resp = await fetchImpl(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': apiKey,
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    if (!resp.ok) {
      return { ok: false, reason: `HTTP ${resp.status}` };
    }
    const json = (await resp.json()) as {
      candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
    };
    const text = json.candidates?.[0]?.content?.parts?.map((p) => p.text ?? '').join('') ?? '';
    if (!text) return { ok: false, reason: 'empty response' };
    const digests = parseNewsDigestResponse(text, requested, nowFn());
    return { ok: true, digests };
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError' && signal?.aborted) {
      throw err;
    }
    return { ok: false, reason: 'network error' };
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onOuterAbort);
  }
}
