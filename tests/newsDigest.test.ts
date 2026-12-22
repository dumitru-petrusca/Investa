import test from 'node:test';
import assert from 'node:assert/strict';

import { buildRowPills, evaluateNotifications, syncPendingNewsDigests } from '../src/events.js';
import { nyDateTimeToUtcMs } from '../src/marketCalendar.js';
import { computeHeadlinesHash, parseNewsDigestResponse } from '../src/newsDigest.js';
import { defaultEventsCache } from '../src/storage.js';
import type { Holding, NewsItem } from '../src/types.js';

test('[E22] [R65] [R66] [R75] [D15] batched AI news digest dims unrelated headlines, sets colored News pill, and fires Negative notification once', async () => {
  const now = nyDateTimeToUtcMs('2026-11-29', 12, 0);
  const holdings: Holding[] = [
    { ticker: 'GOOG', lots: [{ quantity: '10', costBasis: null, buyDate: null }] },
  ];
  const headlines1: NewsItem[] = [
    {
      headline: 'Alphabet launches next-gen AI chip',
      source: 'Reuters',
      datetime: now - 3600_000,
      url: 'https://example.com/1',
      summary: 'Strong demand reported.',
    },
    {
      headline: 'GoodRx settlement claim deadline is coming up',
      source: 'Blog',
      datetime: now - 7200_000,
      url: 'https://example.com/2',
      summary: 'GoodRx class action deadline.',
    },
  ];

  const cache = defaultEventsCache();
  cache.tickers.GOOG = { name: 'Alphabet Inc.', news: headlines1 };

  let requestCount = 0;
  let nextSentiment: 'Positive' | 'Negative' | 'Neutral' = 'Positive';

  const fakeFetch: typeof fetch = async (input, init) => {
    requestCount += 1;
    const url = String(input);
    assert.match(url, /generativelanguage\.googleapis\.com/);
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    assert.equal('tools' in body, false); // D15: no tools
    const payload = {
      digests: [
        {
          ticker: 'GOOG',
          sentiment: nextSentiment,
          summary:
            nextSentiment === 'Positive'
              ? 'Alphabet announced strong AI chip demand.'
              : 'Regulatory pressure weighs on Alphabet.',
          items: [
            { index: 1, sentiment: nextSentiment, relevant: true },
            { index: 2, sentiment: 'Neutral', relevant: false },
          ],
        },
      ],
    };
    return new Response(
      JSON.stringify({
        candidates: [{ content: { parts: [{ text: JSON.stringify(payload) }] } }],
      }),
      { status: 200 },
    );
  };

  await syncPendingNewsDigests(holdings, cache, 'gem-key', 'gemini-4-hydrogen', () => {}, fakeFetch, () => now);
  assert.equal(requestCount, 1);

  const digest = cache.tickers.GOOG!.newsDigest!;
  assert.equal(digest.sentiment, 'Positive');
  assert.equal(digest.items[1]!.relevant, false); // GoodRx marked unrelated -> dimmed!

  // Re-running with unchanged headlines makes NO additional request (R65)
  await syncPendingNewsDigests(holdings, cache, 'gem-key', 'gemini-4-hydrogen', () => {}, fakeFetch, () => now + 1000);
  assert.equal(requestCount, 1);

  // Positive -> green "News" pill
  const pillsPos = buildRowPills('GOOG', cache.tickers.GOOG, undefined, now);
  const newsPill = pillsPos.find((p) => p.kind === 'news')!;
  assert.equal(newsPill.label, 'News');
  assert.equal(newsPill.tone, 'pos');
  assert.equal(newsPill.srSuffix, ' (positive news)');

  // Neutral -> NO "News" pill (R65)
  cache.tickers.GOOG!.newsDigest = { ...digest, sentiment: 'Neutral' };
  const pillsNeutral = buildRowPills('GOOG', cache.tickers.GOOG, undefined, now);
  assert.equal(pillsNeutral.find((p) => p.kind === 'news'), undefined);

  // Later headlines turn Negative -> red pill + ONE notification (R66, E22)
  nextSentiment = 'Negative';
  cache.tickers.GOOG!.news = [
    {
      headline: 'Antitrust ruling hits Alphabet',
      source: 'Reuters',
      datetime: now + 5000,
      url: 'https://example.com/3',
      summary: 'Court issues order.',
    },
    headlines1[1]!,
  ];
  await syncPendingNewsDigests(holdings, cache, 'gem-key', 'gemini-4-hydrogen', () => {}, fakeFetch, () => now + 6000);
  assert.equal(requestCount, 2);
  assert.equal(cache.tickers.GOOG!.newsDigest!.sentiment, 'Negative');

  const n1 = evaluateNotifications(holdings, cache, {}, {}, now + 6000);
  assert.equal(n1.notifications.length, 1);
  assert.match(n1.notifications[0]!.title, /GOOG: Negative news/);
  cache.notifications = n1.nextHistory;

  // Still Negative -> does NOT notify again
  const n2 = evaluateNotifications(holdings, cache, {}, {}, now + 12000);
  assert.equal(n2.notifications.length, 0);
});

test('[D15] malformed or missing entries in news digest response are safely ignored', () => {
  const req = [
    {
      ticker: 'AAPL',
      name: 'Apple',
      news: [{ headline: 'A', source: 'S', datetime: 1000, url: '', summary: '' }],
      headlinesHash: computeHeadlinesHash([{ headline: 'A', source: 'S', datetime: 1000, url: '', summary: '' }]),
    },
  ];
  const invalid = JSON.stringify({
    digests: [{ ticker: 'AAPL', sentiment: 'InvalidMood', summary: 'hi', items: [] }],
  });
  assert.deepEqual(parseNewsDigestResponse(invalid, req, 2000), {});
  assert.deepEqual(parseNewsDigestResponse('not json', req, 2000), {});
});
