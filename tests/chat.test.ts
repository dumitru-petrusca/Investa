import test from 'node:test';
import assert from 'node:assert/strict';

import type { AgentContextSnapshot } from '../src/agentTools.js';
import {
  computeChatScrollTop,
  computeScaledDimensions,
  MAX_TOOL_CALLS_PER_QUESTION,
  runChatTurn,
} from '../src/chat.js';
import { MESSAGES } from '../src/logic.js';
import { nyDateTimeToUtcMs } from '../src/marketCalendar.js';
import { fetchQuote } from '../src/priceSource.js';
import { defaultEventsCache, defaultSettings } from '../src/storage.js';
import type { ToolCallBadge } from '../src/types.js';

function makeCtx(): AgentContextSnapshot {
  const now = nyDateTimeToUtcMs('2026-11-29', 12, 0);
  return {
    holdings: [{ ticker: 'AAPL', lots: [{ quantity: '10', costBasis: '150', buyDate: null }] }],
    sales: [],
    instructions: [],
    reminders: [],
    quotes: { AAPL: { ticker: 'AAPL', price: '200', prevClose: '190', asOf: now } },
    failed: new Set(),
    settings: { ...defaultSettings(), finnhubKey: 'fh', geminiKey: 'gm' },
    peerOverrides: {},
    eventsCache: defaultEventsCache(),
    historyByTicker: {},
    notificationPermission: 'default',
    fedFunds: null,
    fedFundsFailed: false,
    now,
  };
}

test('[E8] [R19] [D1] PriceSource unreachable vs unknown ticker error distinction', async () => {
  const netFailFetch: typeof fetch = async () => {
    throw new Error('ECONNREFUSED');
  };
  const r1 = await fetchQuote('TSLA', 'key', netFailFetch);
  assert.equal(r1.status, 'error');
  assert.equal(MESSAGES.verifyFailed('TSLA'), "Couldn't verify TSLA right now — try again");

  const unknownFetch: typeof fetch = async () =>
    new Response(JSON.stringify({ c: 0, pc: 0, t: 0 }), { status: 200 });
  const r2 = await fetchQuote('ZZZZ', 'key', unknownFetch);
  assert.equal(r2.status, 'unknown');
  assert.equal(MESSAGES.unknownTicker('ZZZZ'), "ZZZZ isn't a known ticker");

  const okFetch: typeof fetch = async () =>
    new Response(JSON.stringify({ c: 250.5, pc: 248, t: 1764345600 }), { status: 200 });
  const r3 = await fetchQuote('TSLA', 'key', okFetch);
  assert.equal(r3.status, 'ok');
  if (r3.status === 'ok') {
    assert.equal(r3.quote.price, '250.5');
    assert.equal(r3.quote.prevClose, '248');
  }
});

test('[E15] [R51] [R52] [D11] chat tool loop executes read tools, gates writes behind Apply/Cancel, and captures Search Suggestions HTML', async () => {
  const ctx = makeCtx();
  const badges: ToolCallBadge[] = [];
  const cardDescriptions: string[] = [];
  const sentBodies: Array<Record<string, unknown>> = [];

  let step = 0;
  const fakeFetch: typeof fetch = async (_url, init) => {
    sentBodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
    step += 1;
    if (step === 1) {
      return new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                role: 'model',
                parts: [{ functionCall: { name: 'add_lot', args: { ticker: 'AAPL', quantity: '5', costBasis: '180' } } }],
              },
            },
          ],
        }),
        { status: 200 },
      );
    }
    return new Response(
      JSON.stringify({
        candidates: [
          {
            content: { role: 'model', parts: [{ text: 'Added 5 shares of AAPL at $180.00.' }] },
            groundingMetadata: { searchEntryPoint: { renderedContent: '<div>Search</div>' } },
          },
        ],
      }),
      { status: 200 },
    );
  };

  const res = await runChatTurn({
    question: 'add 5 AAPL at 180',
    attachments: [],
    history: [],
    apiKey: 'gm',
    model: 'gemini-4-hydrogen',
    systemPrompt: 'Advisor prompt',
    getContext: () => ctx,
    onToolUsed: (b) => badges.push(b),
    onRequestWriteConfirmation: async (action) => {
      cardDescriptions.push(action.description);
      return { status: 'applied' };
    },
    fetchImpl: fakeFetch,
  });

  assert.deepEqual(cardDescriptions, ['Add lot: AAPL, 5 shares @ $180.00']);
  assert.equal(badges.length, 1);
  assert.equal(res.answer, 'Added 5 shares of AAPL at $180.00.');
  assert.equal(res.searchEntryPointHtml, '<div>Search</div>');

  // Verify response reported "applied" back to Gemini
  const secondContents = sentBodies[1]!.contents as Array<{ parts: Array<{ functionResponse?: { response: Record<string, unknown> } }> }>;
  const fnResp = secondContents[secondContents.length - 1]!.parts[0]!.functionResponse!;
  assert.deepEqual(fnResp.response, { status: 'applied' });
});

test('[E9] [R4] [R51] invalid write tool in chat loop is rejected directly without triggering confirmation card', async () => {
  const ctx = makeCtx();
  let cardShown = false;
  let step = 0;

  const fakeFetch: typeof fetch = async (_url, init) => {
    step += 1;
    if (step === 1) {
      return new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                role: 'model',
                parts: [{ functionCall: { name: 'update_lot', args: { ticker: 'AAPL', lot: 1, costBasis: '0' } } }],
              },
            },
          ],
        }),
        { status: 200 },
      );
    }
    const body = JSON.parse(String(init?.body)) as { contents: Array<{ parts: Array<{ functionResponse?: { response: Record<string, unknown> } }> }> };
    const resp = body.contents[body.contents.length - 1]!.parts[0]!.functionResponse!.response;
    assert.equal(resp.status, 'error');
    return new Response(
      JSON.stringify({
        candidates: [{ content: { role: 'model', parts: [{ text: 'Cost basis must be > 0.' }] } }],
      }),
      { status: 200 },
    );
  };

  const res = await runChatTurn({
    question: 'set AAPL lot 1 cost basis to 0',
    attachments: [],
    history: [],
    apiKey: 'gm',
    model: 'gemini-4-hydrogen',
    systemPrompt: 'Advisor',
    getContext: () => ctx,
    onToolUsed: () => {},
    onRequestWriteConfirmation: async () => {
      cardShown = true;
      return { status: 'applied' };
    },
    fetchImpl: fakeFetch,
  });

  assert.equal(cardShown, false);
  assert.equal(res.answer, 'Cost basis must be > 0.');
});

test('[R52] chat enforces hard cap of 20 tool calls per question', async () => {
  const ctx = makeCtx();
  let toolExecutions = 0;
  let callNum = 0;

  const fakeFetch: typeof fetch = async (_url, init) => {
    callNum += 1;
    const body = JSON.parse(String(init?.body)) as { tools: Array<Record<string, unknown>> };
    const hasFunctions = body.tools.some((t) => 'functionDeclarations' in t);
    if (!hasFunctions) {
      return new Response(
        JSON.stringify({
          candidates: [{ content: { role: 'model', parts: [{ text: 'Final answer after cap.' }] } }],
        }),
        { status: 200 },
      );
    }
    return new Response(
      JSON.stringify({
        candidates: [
          {
            content: {
              role: 'model',
              parts: [{ functionCall: { name: 'get_portfolio_summary', args: {} } }],
            },
          },
        ],
      }),
      { status: 200 },
    );
  };

  const res = await runChatTurn({
    question: 'loop forever',
    attachments: [],
    history: [],
    apiKey: 'gm',
    model: 'gemini-4-hydrogen',
    systemPrompt: 'Advisor',
    getContext: () => ctx,
    onToolUsed: () => {
      toolExecutions += 1;
    },
    onRequestWriteConfirmation: async () => ({ status: 'cancelled' }),
    fetchImpl: fakeFetch,
  });

  assert.equal(toolExecutions, MAX_TOOL_CALLS_PER_QUESTION);
  assert.equal(callNum, MAX_TOOL_CALLS_PER_QUESTION + 1);
  assert.equal(res.answer, 'Final answer after cap.');
});

test('[R53] images larger than 2048px downscale preserving aspect ratio', () => {
  assert.deepEqual(computeScaledDimensions(1024, 768), { width: 1024, height: 768, scaled: false });
  assert.deepEqual(computeScaledDimensions(4096, 2048), { width: 2048, height: 1024, scaled: true });
  assert.deepEqual(computeScaledDimensions(1500, 3000), { width: 1024, height: 2048, scaled: true });
});

test('[D11] [R41] [R42] requests combining google_search with functions enable server-side tool invocations and echo call ids', async () => {
  const ctx = makeCtx();
  const bodies: Array<Record<string, unknown>> = [];
  let callNum = 0;
  const fakeFetch: typeof fetch = async (_url, init) => {
    callNum += 1;
    bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
    const parts =
      callNum === 1
        ? [{ functionCall: { id: 'call-1', name: 'get_portfolio_summary', args: {} } }]
        : [{ text: 'NVDA and MU fell on chip-sector news.' }];
    return new Response(JSON.stringify({ candidates: [{ content: { role: 'model', parts } }] }), {
      status: 200,
    });
  };

  const res = await runChatTurn({
    question: 'Why is NVDA & MU down?',
    attachments: [],
    history: [],
    apiKey: 'KEY',
    model: 'gemini-4-hydrogen',
    systemPrompt: 'sys',
    getContext: () => ctx,
    onToolUsed: () => {},
    onRequestWriteConfirmation: async () => ({ status: 'cancelled' }),
    fetchImpl: fakeFetch,
  });

  assert.equal(res.answer, 'NVDA and MU fell on chip-sector news.');
  const first = bodies[0]!;
  assert.deepEqual(first.toolConfig, { includeServerSideToolInvocations: true });
  assert.ok((first.tools as Array<Record<string, unknown>>).some((t) => 'google_search' in t));
  const second = bodies[1]! as { contents: Array<{ parts: Array<Record<string, unknown>> }> };
  const fr = second.contents.at(-1)!.parts[0]!.functionResponse as { id?: string; name: string };
  assert.equal(fr.id, 'call-1');
  assert.equal(fr.name, 'get_portfolio_summary');
});

test('[R44] chat scroll preserves position when scrolled up and auto-scrolls when near bottom or forced', () => {
  // User scrolled up reading older messages: keep previous scrollTop on re-render
  assert.equal(
    computeChatScrollTop({
      prevScrollTop: 120,
      prevScrollHeight: 1000,
      prevClientHeight: 400,
      nextScrollHeight: 1200,
    }),
    120,
  );

  // User already near bottom (within 40px): follow to the new bottom
  assert.equal(
    computeChatScrollTop({
      prevScrollTop: 580,
      prevScrollHeight: 1000,
      prevClientHeight: 400,
      nextScrollHeight: 1200,
    }),
    1200,
  );

  // Explicit forceBottom (e.g. sending a new message): jump to bottom even if scrolled up
  assert.equal(
    computeChatScrollTop({
      prevScrollTop: 120,
      prevScrollHeight: 1000,
      prevClientHeight: 400,
      nextScrollHeight: 1200,
      forceBottom: true,
    }),
    1200,
  );
});
