import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AddressInfo } from 'node:net';

import os from 'node:os';

import { createAppServer, FED_FOMC_URL, FRED_DFF_URL } from '../src/server.js';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

test('[D4] [D13] local server serves static files with Cache-Control: no-cache and caches /api/fomc for 6h', async () => {
  let upstreamCalls = 0;
  let now = 1_000_000;
  const fakeFetch: typeof fetch = async (input) => {
    assert.equal(String(input), FED_FOMC_URL);
    upstreamCalls += 1;
    return new Response('<h4>2026 FOMC Meetings</h4><div>December 8-9*</div>', { status: 200 });
  };

  const server = createAppServer({ rootDir: ROOT_DIR, fetchImpl: fakeFetch, nowFn: () => now });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  const base = `http://127.0.0.1:${port}`;

  try {
    // Index HTML served with Cache-Control: no-cache (D4)
    const rIndex = await fetch(`${base}/`);
    assert.equal(rIndex.status, 200);
    assert.equal(rIndex.headers.get('cache-control'), 'no-cache');
    const html = await rIndex.text();
    assert.match(html, /<title>Investa<\/title>/);

    // Compiled TS module served cleanly
    const rApp = await fetch(`${base}/dist/src/app.js`);
    assert.equal(rApp.status, 200);
    assert.equal(rApp.headers.get('cache-control'), 'no-cache');

    // System prompt served cleanly (D11)
    const rPrompt = await fetch(`${base}/prompts/system-prompt.md`);
    assert.equal(rPrompt.status, 200);

    // /api/fomc fetches Fed URL once and caches for 6h (D13)
    const rFomc1 = await fetch(`${base}/api/fomc`);
    assert.equal(rFomc1.status, 200);
    assert.match(await rFomc1.text(), /December 8-9\*/);
    assert.equal(upstreamCalls, 1);

    // Second call within 6 hours uses cache
    now += 2 * 60 * 60 * 1000;
    const rFomc2 = await fetch(`${base}/api/fomc`);
    assert.equal(rFomc2.status, 200);
    assert.equal(upstreamCalls, 1);

    // After 6 hours, refetches
    now += 5 * 60 * 60 * 1000;
    const rFomc3 = await fetch(`${base}/api/fomc`);
    assert.equal(rFomc3.status, 200);
    assert.equal(upstreamCalls, 2);

    // Path traversal blocked even with raw HTTP request
    const travStatus = await new Promise<number>((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port, path: '/%2e%2e/%2e%2e/etc/passwd' }, (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      });
      req.on('error', reject);
      req.end();
    });
    assert.equal(travStatus, 403);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  }
});

test('[D5] [R13] [R16] [R31] [R49] [R79] [R80] index.html has inline favicon, modal dialogs, R13 column order, and accessible controls', () => {
  const html = fs.readFileSync(path.join(ROOT_DIR, 'index.html'), 'utf8');

  // D5: inline data:image/svg+xml favicon (no /favicon.ico request)
  assert.match(html, /<link rel="icon" href="data:image\/svg\+xml,/);

  // R13 exact column order: Ticker, Labels, Quantity, Price, Value, Gain, Weight, Day; all but
  // Labels sort (R16)
  const colMatches = [...html.matchAll(/data-sort="([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(colMatches, ['ticker', 'quantity', 'price', 'value', 'gainDelta', 'weight', 'dayDelta']);
  const thead = /<thead>([\s\S]*?)<\/thead>/.exec(html)?.[1] ?? '';
  const headers = [...thead.matchAll(/<th[^>]*>([\s\S]*?)<\/th>/g)].map((m) => (m[1] ?? '').replace(/<[^>]+>/g, '').trim());
  assert.deepEqual(headers, ['Ticker', 'Labels', 'Quantity', 'Price', 'Value', 'Gain', 'Weight', 'Day']);

  // R31 & R80: modal <dialog> elements for Add and Settings
  assert.match(html, /<dialog id="add-dialog"/);
  assert.match(html, /<dialog id="settings-dialog"/);

  // R69 & R71: Export and Import portfolio controls in Settings
  assert.match(html, /id="btn-export"/);
  assert.match(html, /id="btn-import"/);

  // R79: Search Suggestions iframe in app.ts has sandbox WITHOUT allow-scripts
  const appTs = fs.readFileSync(path.join(ROOT_DIR, 'src', 'app.ts'), 'utf8');
  assert.match(appTs, /setAttribute\('sandbox', 'allow-popups allow-popups-to-escape-sandbox'\)/);
  assert.equal(appTs.includes('allow-scripts'), false);
});

test('[R56] Upcoming strip sits below the holdings table, above the chat panel, one item per line', () => {
  const html = fs.readFileSync(path.join(ROOT_DIR, 'index.html'), 'utf8');
  const tableIdx = html.indexOf('aria-label="Holdings"');
  const stripIdx = html.indexOf('id="upcoming-strip"');
  const chatIdx = html.indexOf('id="chat-panel"');
  assert.ok(tableIdx > 0 && stripIdx > tableIdx && chatIdx > stripIdx);

  const css = fs.readFileSync(path.join(ROOT_DIR, 'styles.css'), 'utf8');
  const rule = /\.upcoming-strip\s*\{([^}]*)\}/.exec(css)?.[1] ?? '';
  assert.match(rule, /flex-direction:\s*column/);
});

test('[E35] [R81] [R14] [R11] [R12] portfolio totals render as three separate panels at the top, deltas with whole-dollar amounts', async () => {
  const { Decimal, Rational } = await import('../src/decimal.js');
  const { computePortfolioTotals, formatMoney, formatSignedMoney, formatSignedPercent } = await import('../src/logic.js');
  const { executeReadTool } = await import('../src/agentTools.js');
  const { defaultEventsCache, defaultSettings } = await import('../src/storage.js');
  assert.equal(formatMoney(Decimal.from('2107079.40'), true), '$2,107,079');
  assert.deepEqual(formatSignedPercent(Rational.fromDecimal(Decimal.from('-0.001234'))), { text: '-0.12%', sign: 'neg' });
  assert.deepEqual(formatSignedPercent(Rational.fromDecimal(Decimal.from('0.288461'))), { text: '+28.85%', sign: 'pos' });
  assert.deepEqual(formatSignedMoney(Decimal.from('-2603.70'), true), { text: '-$2,604', sign: 'neg' });
  assert.deepEqual(formatSignedMoney(Decimal.from('471812.25'), true), { text: '+$471,812', sign: 'pos' });

  // The dollar amounts are the deltas' numerators (R11, R12): 10 AAPL @ 150, price 200, prevClose 190
  const holdings = [{ ticker: 'AAPL', lots: [{ quantity: '10', costBasis: '150', buyDate: null }] }];
  const quotes = { AAPL: { ticker: 'AAPL', price: '200', prevClose: '190', asOf: 1 } };
  const totals = computePortfolioTotals(holdings, quotes);
  assert.equal(totals.dayDollar!.toFixed(2), '100.00');
  assert.equal(totals.gainDollar!.toFixed(2), '500.00');
  assert.equal(computePortfolioTotals(holdings, {}).dayDollar, null);
  const summary = executeReadTool('get_portfolio_summary', {}, {
    holdings,
    sales: [],
    instructions: [],
    reminders: [],
    quotes,
    failed: new Set(),
    settings: defaultSettings(),
    peerOverrides: {},
    eventsCache: defaultEventsCache(),
    historyByTicker: {},
    notificationPermission: 'default',
    fedFunds: null,
    fedFundsFailed: false,
    now: 1,
  }) as Record<string, unknown>;
  assert.equal(summary.portfolioDayDollars, '+$100');
  assert.equal(summary.portfolioGainDollars, '+$500');

  const html = fs.readFileSync(path.join(ROOT_DIR, 'index.html'), 'utf8');
  const summaryIdx = html.indexOf('class="summary-bar"');
  const chartIdx = html.indexOf('id="chart-panel"');
  assert.ok(summaryIdx > 0 && summaryIdx < chartIdx, 'totals sit above the chart');
  const summaryHtml = html.slice(summaryIdx, chartIdx);
  const panels = [...summaryHtml.matchAll(/<div class="card summary-stat[^"]*">\s*<span class="summary-label">([^<]+)<\/span>\s*<span id="([^"]+)"/g)]
    .map((m) => [m[1], m[2]]);
  assert.deepEqual(panels, [['Total Value', 'total-value'], ['Day', 'total-day'], ['Total Gain', 'total-gain']]);
  assert.match(summaryHtml, /<span id="total-day-dollars" class="summary-delta-dollars tabular" hidden>/);
  assert.match(summaryHtml, /<span id="total-gain-dollars" class="summary-delta-dollars tabular" hidden>/);
  const appTs = fs.readFileSync(path.join(ROOT_DIR, 'src', 'app.ts'), 'utf8');
  assert.match(appTs, /const money = formatSignedMoney\(dollars, true\);/);

  const css = fs.readFileSync(path.join(ROOT_DIR, 'styles.css'), 'utf8');
  const rule = /\.summary-bar\s*\{([^}]*)\}/.exec(css)?.[1] ?? '';
  assert.match(rule, /grid-template-columns:\s*repeat\(3,/);
  assert.match(css, /\.summary-delta-dollars\s*\{/);
});

test('[E25] [R32] [D10] chart has no subtitle or purchased-in-range note and spans the full panel width', () => {
  const chartTs = fs.readFileSync(path.join(ROOT_DIR, 'src', 'chartView.ts'), 'utf8');
  assert.doesNotMatch(chartTs, /of shares bought in this range/);
  assert.doesNotMatch(chartTs, /Based on current/);

  const css = fs.readFileSync(path.join(ROOT_DIR, 'styles.css'), 'utf8');
  const rule = /\.chart-svg\s*\{([^}]*)\}/.exec(css)?.[1] ?? '';
  assert.match(rule, /width:\s*100%/);
  assert.doesNotMatch(rule, /max-height/);
});

test('[D5] [R56] refined theme hides [hidden] elements, uses gradient chart areas, and heads the Upcoming strip', () => {
  const css = fs.readFileSync(path.join(ROOT_DIR, 'styles.css'), 'utf8');
  assert.match(css, /\[hidden\]\s*\{\s*display:\s*none\s*!important;/);
  assert.match(css, /\.chart-area\.is-pos\s*\{\s*fill:\s*url\(#pt-area-pos\)/);
  assert.match(css, /\.upcoming-strip::before\s*\{\s*content:\s*'Upcoming'/);

  const chartTs = fs.readFileSync(path.join(ROOT_DIR, 'src', 'chartView.ts'), 'utf8');
  assert.match(chartTs, /pt-area-\$\{tone\}/);
});

test('[D10] [R33] [R35] [R64] tickers on top with time range right under it, at the right; the change, with the ticker name above it, at the left', () => {
  const css = fs.readFileSync(path.join(ROOT_DIR, 'styles.css'), 'utf8');
  assert.match(css, /\.chart-controls-row > \.chart-heading\s*\{\s*margin-right:\s*auto;/);
  const chartTs = fs.readFileSync(path.join(ROOT_DIR, 'src', 'chartView.ts'), 'utf8');
  assert.match(chartTs, /controlsRow\.prepend\(heading\)/);
  // R64: the ticker name is added to the heading before the change, so it shows above it
  const titleIdx = chartTs.indexOf('heading.appendChild(tickerTitle)');
  const changeIdx = chartTs.indexOf('heading.appendChild(changeWrap)');
  assert.ok(titleIdx > 0 && titleIdx < changeIdx);
  // D10, R64: one right-aligned column: the ticker selector first, the horizon selector directly under it
  assert.match(chartTs, /selectors\.append\(tickerNav, horizonNav\)/);
  // R64: "Portfolio" appears first in the ticker selector, before held tickers
  const portBtnIdx = chartTs.indexOf('tickerNav.appendChild(portBtn)');
  const tickerBtnIdx = chartTs.indexOf('tickerNav.appendChild(btn)');
  assert.ok(portBtnIdx > 0 && portBtnIdx < tickerBtnIdx);
  const col = /\.chart-selectors\s*\{([^}]*)\}/.exec(css)?.[1] ?? '';
  assert.match(col, /flex-direction:\s*column/);
  assert.match(col, /align-items:\s*flex-end/);
});

test('[E54] [R64] [D10] long names truncate without pushing selectors down and remain readable on hover', () => {
  const css = fs.readFileSync(path.join(ROOT_DIR, 'styles.css'), 'utf8');
  const heading = /\.chart-controls-row > \.chart-heading\s*\{([^}]*)\}/.exec(css)?.[1] ?? '';
  assert.match(heading, /flex-grow:\s*1;/);
  assert.match(heading, /min-width:\s*0;/);
  const title = [...css.matchAll(/\.chart-ticker-title\s*\{([^}]*)\}/g)].map(m => m[1]).join('');
  assert.match(title, /contain:\s*inline-size;/);
  assert.match(title, /white-space:\s*nowrap;/);
  assert.match(title, /overflow:\s*hidden;/);
  assert.match(title, /text-overflow:\s*ellipsis;/);
  const chartTs = fs.readFileSync(path.join(ROOT_DIR, 'src', 'chartView.ts'), 'utf8');
  assert.match(chartTs, /tickerTitle\.title = tickerTitle\.textContent/);
});

test('[E55] [R70] [D10] hourly lines have a higher contrast stroke and centered axis labels', () => {
  const css = fs.readFileSync(path.join(ROOT_DIR, 'styles.css'), 'utf8');
  const hour = /\.chart-gridline\.is-hour\s*\{([^}]*)\}/.exec(css)?.[1] ?? '';
  assert.match(hour, /stroke:\s*var\(--border-strong\)/);
  assert.match(hour, /opacity:\s*1;/);
  assert.match(css, /\.chart-hour-labels > span\s*\{[^}]*translateX\(-50%\)/);
});

test('[E56] [R70] [D10] daily dividers share the hourly stroke and dates stay inside the axis', () => {
  const css = fs.readFileSync(path.join(ROOT_DIR, 'styles.css'), 'utf8');
  assert.match(css, /\.chart-gridline\.is-day,\s*\.chart-gridline\.is-hour\s*\{[^}]*stroke:\s*var\(--border-strong\)/);
  assert.match(css, /\.chart-day-labels > span\s*\{[^}]*left:\s*clamp\(2em, var\(--tick-x\), 100% - 2em\)/);
});

test('[D10] [R37] [R39] notes sit in the x-axis row, and the chart keeps only a small margin below the plot', () => {
  const chartTs = fs.readFileSync(path.join(ROOT_DIR, 'src', 'chartView.ts'), 'utf8');
  assert.match(chartTs, /xAxis\.append\(startLbl, notesEl, endLbl\)/);
  assert.match(chartTs, /const VIEW_H = 228;/);
  assert.match(chartTs, /const PAD_BOTTOM = 4;/);
  const css = fs.readFileSync(path.join(ROOT_DIR, 'styles.css'), 'utf8');
  assert.doesNotMatch(css, /\.chart-notes\s*\{/);
  assert.match(css, /\.chart-axis-notes\s*\{[^}]*flex:\s*1/);
});

test('[D5] panels inside the portfolio view are spaced apart', () => {
  const css = fs.readFileSync(path.join(ROOT_DIR, 'styles.css'), 'utf8');
  const rule = /#portfolio-main\s*\{([^}]*)\}/.exec(css)?.[1] ?? '';
  assert.match(rule, /display:\s*flex/);
  assert.match(rule, /gap:\s*16px/);
});

test('[R17] [D5] top bar has a large title and no "Updated" time', () => {
  const html = fs.readFileSync(path.join(ROOT_DIR, 'index.html'), 'utf8');
  assert.doesNotMatch(html, /id="last-refresh"/);
  const appTs = fs.readFileSync(path.join(ROOT_DIR, 'src', 'app.ts'), 'utf8');
  assert.doesNotMatch(appTs, /`Updated \$\{/);
  const css = fs.readFileSync(path.join(ROOT_DIR, 'styles.css'), 'utf8');
  const rules = [...css.matchAll(/\n\.app-title\s*\{([^}]*)\}/g)].map((m) => m[1] ?? '');
  assert.match(rules[rules.length - 1] ?? '', /font-size:\s*1\.5rem/);
});

test('[R31] [R18] top bar has no Add button; the empty state still opens the Add dialog', () => {
  const html = fs.readFileSync(path.join(ROOT_DIR, 'index.html'), 'utf8');
  assert.doesNotMatch(html, /id="btn-add"/);
  assert.match(html, /id="btn-empty-add"/);
  assert.match(html, /<dialog id="add-dialog"/);
  const appTs = fs.readFileSync(path.join(ROOT_DIR, 'src', 'app.ts'), 'utf8');
  assert.match(appTs, /el\('btn-empty-add'\)\.addEventListener\('click', \(\) => this\.openAddModal\(\)\)/);
});

test('[D5] [D10] chart selectors are text-only with an underline indicator on the active item', () => {
  const css = fs.readFileSync(path.join(ROOT_DIR, 'styles.css'), 'utf8');
  const groups = [...css.matchAll(/\n\.segmented-group\s*\{([^}]*)\}/g)].map((m) => m[1] ?? '');
  assert.match(groups[groups.length - 1] ?? '', /background:\s*none/);
  assert.match(css, /\.seg-btn\.is-active::after\s*\{[^}]*height:\s*2px/);
});

test('[D5] [R81] total panels have no colored top stripes', () => {
  const css = fs.readFileSync(path.join(ROOT_DIR, 'styles.css'), 'utf8');
  assert.doesNotMatch(css, /\.summary-[a-z]+(:has\([^)]*\))?::after/);
});

test('[R53] [D5] attach button is a large "+", and the one-line composer grows with its text', () => {
  const html = fs.readFileSync(path.join(ROOT_DIR, 'index.html'), 'utf8');
  assert.match(html, /id="btn-chat-attach"[^>]*aria-label="Attach images[^"]*"[^>]*><span aria-hidden="true">\+<\/span><\/button>/);
  assert.doesNotMatch(html, /\+Img/);
  assert.match(html, /id="chat-input"\s+rows="1"/);
  const css = fs.readFileSync(path.join(ROOT_DIR, 'styles.css'), 'utf8');
  assert.match(css, /\.btn-attach\s*\{[^}]*font-size:\s*1\.375rem/);
  const appTs = fs.readFileSync(path.join(ROOT_DIR, 'src', 'app.ts'), 'utf8');
  assert.match(appTs, /chatInput\.addEventListener\('input', autoGrow\)/);
});

test('[R82] Live badge sits next to the title (hidden until streaming) and price changes flash', () => {
  const html = fs.readFileSync(path.join(ROOT_DIR, 'index.html'), 'utf8');
  assert.match(html, /<h1 class="app-title">Investa<\/h1>\s*<span id="live-indicator" class="live-indicator"[^>]*hidden>/);
  const css = fs.readFileSync(path.join(ROOT_DIR, 'styles.css'), 'utf8');
  assert.match(css, /@keyframes flash-up/);
  assert.match(css, /@keyframes flash-down/);
  assert.match(css, /@keyframes live-pulse/);
  const appTs = fs.readFileSync(path.join(ROOT_DIR, 'src', 'app.ts'), 'utf8');
  assert.match(appTs, /mergePolledQuote\(this\.persisted\.quotes\[t\], result\.quotes\[t\]!\)/);
  assert.match(appTs, /if \(!this\.chartView\.isInteracting\(\)\) this\.renderChart\(\);/);
});

test('[D5] holdings table text is one step larger than the page text (0.9375rem rows, 0.75rem headers)', () => {
  const css = fs.readFileSync(path.join(ROOT_DIR, 'styles.css'), 'utf8');
  const table = [...css.matchAll(/\n\.holdings-table\s*\{([^}]*)\}/g)].map((m) => m[1] ?? '');
  assert.match(table.at(-1) ?? '', /font-size:\s*0\.9375rem/);
  const head = [...css.matchAll(/\n\.holdings-table thead th\s*\{([^}]*)\}/g)].map((m) => m[1] ?? '');
  assert.match(head.at(-1) ?? '', /font-size:\s*0\.75rem/);
});

test('[D5] all text sizes are rem-based and scaled by one 115% root size; placeholders use the muted color', () => {
  const css = fs.readFileSync(path.join(ROOT_DIR, 'styles.css'), 'utf8');
  assert.doesNotMatch(css, /font-size:\s*[\d.]+px/);
  assert.match(css, /\nhtml\s*\{\s*font-size:\s*115%;\s*\}/);
  const body = [...css.matchAll(/\nbody\s*\{([^}]*)\}/g)].map((m) => m[1] ?? '').join('');
  assert.match(body, /font-size:\s*0\.875rem/); // 14px design size -> 16.1px at the default 16px
  assert.match(css, /::placeholder\s*\{\s*color:\s*var\(--text-muted\);\s*opacity:\s*1;/);
});

test('[E62] [R78] [R80] Settings has labeled, masked fields for both Alpaca credentials', () => {
  const html = fs.readFileSync(path.join(ROOT_DIR, 'index.html'), 'utf8');
  const form = html.slice(html.indexOf('id="settings-form"')).split('</form>')[0]!;
  for (const id of ['set-alpaca-key-id', 'set-alpaca-secret']) {
    assert.ok(form.includes(`<label for="${id}">`));
    assert.ok(form.includes(`<input id="${id}" type="password" autocomplete="off"`));
  }
});

test('[E57] [E58] [R102] expanded Analysts shows the bars without a rating or total header', () => {
  const app = fs.readFileSync(path.join(ROOT_DIR, 'src', 'app.ts'), 'utf8');
  const section = app.slice(app.indexOf("k.textContent = 'Analysts'"), app.indexOf('// R74: Latest reported quarter'));
  assert.match(section, /vWrap\.appendChild\(bars\)/);
  assert.match(section, /String\(bar\.count\)/);
  assert.doesNotMatch(section, /analyst-summary|Total:|% rating|distribution\.(rating|total)/);
});

test('[R102] [D17] analyst bars use compact rows with no extra vertical gap', () => {
  const css = fs.readFileSync(path.join(ROOT_DIR, 'styles.css'), 'utf8');
  const grid = /\.analyst-bars\s*\{([^}]*display:\s*grid;[^}]*)\}/.exec(css)?.[1] ?? '';
  assert.match(grid, /line-height:\s*1\.2;/);
  assert.match(grid, /margin:\s*0\.2rem 0;/);
  assert.doesNotMatch(grid, /(?:^|\s)(?:row-)?gap:/);
});

test('[R13] [R17] [R47] [R75] row labels sit in their own column after Ticker; lot labels span both', () => {
  const appTs = fs.readFileSync(path.join(ROOT_DIR, 'src', 'app.ts'), 'utf8');
  assert.match(appTs, /tr\.append\(tdTicker, tdLabels, tdQty, tdPrice, tdValue, tdGain, tdWeight, tdDay\)/);
  // Stale and the pills go into the Labels cell, not the ticker cell
  assert.match(appTs, /labelsWrap\.appendChild\(stalePill\)/);
  assert.match(appTs, /labelsWrap\.appendChild\(span\)/);
  assert.doesNotMatch(appTs, /tickerWrap\.appendChild\((stalePill|span)\)/);
  // Detail rows span all 8 columns; a lot's label spans Ticker + Labels
  assert.match(appTs, /td\.colSpan = 8;/);
  assert.match(appTs, /tdLabel\.colSpan = 2;/);
  const css = fs.readFileSync(path.join(ROOT_DIR, 'styles.css'), 'utf8');
  assert.match(css, /\.row-labels\s*\{[^}]*display:\s*flex/);
});

test('[D5] [R13] number columns shrink to their contents so the Labels column keeps its pills on one line; Value stays bold', () => {
  const css = fs.readFileSync(path.join(ROOT_DIR, 'styles.css'), 'utf8');
  assert.match(css, /\.holdings-table th\.num\s*\{\s*width:\s*1%;/);
  assert.match(css, /\.holding-row td\.num,\s*\.lot-row td\.num\s*\{\s*padding-left:\s*10px;\s*padding-right:\s*10px;/);
  assert.match(css, /\.holdings-table thead th\.num \.sort-btn\s*\{\s*padding-left:\s*10px;\s*padding-right:\s*10px;/);
  // Bold Value by class, not by position (the Labels column shifted positions)
  assert.match(css, /\.holding-row td\.col-value\s*\{\s*font-weight:\s*600;/);
  assert.doesNotMatch(css, /\.holding-row td:nth-child\(/);
  const appTs = fs.readFileSync(path.join(ROOT_DIR, 'src', 'app.ts'), 'utf8');
  assert.match(appTs, /tdValue\.className = 'num col-value'/);
  // Headers share one case: no uppercase on the table header cells
  const head = [...css.matchAll(/\n\.holdings-table thead th\s*\{([^}]*)\}/g)].map((m) => m[1] ?? '').join('');
  assert.doesNotMatch(head, /text-transform:\s*uppercase/);
});

test('[D19] [R85] /api/fed-funds serves FRED\'s DFF CSV, caches it 12 hours, and falls back to DFF.csv', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pt-dff-'));
  const fileCsv = 'observation_date,DFF\n2026-12-08,3.89\n';
  const fredCsv = 'observation_date,DFF\n2026-12-08,3.89\n2026-12-09,3.89\n';
  let now = 1_000_000;
  let calls = 0;
  let mode: 'ok' | 'fail' | 'html' = 'ok';
  const fakeFetch: typeof fetch = async (input) => {
    assert.equal(String(input), FRED_DFF_URL);
    calls += 1;
    if (mode === 'fail') throw new Error('offline');
    return new Response(mode === 'html' ? '<html>maintenance</html>' : fredCsv, { status: 200 });
  };
  const start = async () => {
    const server = createAppServer({ rootDir: dir, fetchImpl: fakeFetch, nowFn: () => now });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    return { server, url: `http://127.0.0.1:${port}/api/fed-funds` };
  };

  // FRED answers: served and cached for 12 hours
  let { server, url } = await start();
  try {
    let r = await fetch(url);
    assert.equal(r.status, 200);
    assert.equal(r.headers.get('x-fed-funds-source'), 'fred');
    assert.equal(await r.text(), fredCsv);
    now += 11 * 60 * 60 * 1000;
    r = await fetch(url);
    assert.equal(r.headers.get('x-fed-funds-source'), 'cache');
    assert.equal(calls, 1);
  } finally {
    server.close();
  }

  // FRED down, no copy yet: the bundled DFF.csv; without it, the R85 message
  mode = 'fail';
  ({ server, url } = await start());
  try {
    let r = await fetch(url);
    assert.equal(r.status, 502);
    assert.equal(await r.text(), "Couldn't load the fed funds rate.");
    fs.writeFileSync(path.join(dir, 'DFF.csv'), fileCsv);
    now += 31 * 60 * 1000; // FRED is retried after 30 minutes
    mode = 'html'; // a non-CSV answer counts as a failure too
    r = await fetch(url);
    assert.equal(r.status, 200);
    assert.equal(r.headers.get('x-fed-funds-source'), 'file');
    assert.equal(await r.text(), fileCsv);
  } finally {
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('[R83] [R84] [R85] charts draw the rate step line on an unlabeled 0-based scale and the cash line; failures are noted', () => {
  const chartTs = fs.readFileSync(path.join(ROOT_DIR, 'src', 'chartView.ts'), 'utf8');
  assert.match(chartTs, /class: 'chart-rate-line'/);
  assert.match(chartTs, /class: 'chart-cash-line'/);
  assert.match(chartTs, /Math\.max\(Number\(overlay\.peakRate\), 1\) \* 1\.12/); // 0-based scale, at least 1%
  // R83: no scale labels ("Fed funds", the peak, the latest rate, 0%) and no extra right padding
  assert.doesNotMatch(chartTs, /'Fed funds'|chart-rate-label|chart-rate-caption|PAD_RIGHT_RATE_AXIS/);
  assert.match(chartTs, /notes\.push\(MESSAGES\.fedFundsError\)/);
  assert.match(chartTs, /Fed funds \$\{formatRate\(fed\.rates\[this\.hoverIdx\]!\)\} · Cash \$\{formatMoney\(/);
  const appTs = fs.readFileSync(path.join(ROOT_DIR, 'src', 'app.ts'), 'utf8');
  assert.match(appTs, /fetch\('\.\/api\/fed-funds'\)/);
  assert.match(appTs, /fedOverlay: this\.fedOverlayFor\(series\)/);
  const css = fs.readFileSync(path.join(ROOT_DIR, 'styles.css'), 'utf8');
  assert.match(css, /\.chart-rate-line\s*\{[^}]*stroke-dasharray/);
  assert.match(css, /\.chart-cash-line\s*\{[^}]*stroke-dasharray/);
});

test('[R87] [R88] [R43] [R86] [D11] the advisor prompt sets the user profile, role, answer style, and even-handedness; every answer is labeled', () => {
  const prompt = fs.readFileSync(path.join(ROOT_DIR, 'prompts', 'system-prompt.md'), 'utf8');
  // R43: role and goals
  assert.match(prompt, /guide them through investing decisions/);
  assert.match(prompt, /minimize risk while maximizing returns/);
  assert.match(prompt, /prevent rash decisions/);
  assert.match(prompt, /recommend acting proactively/);
  assert.match(prompt, /Google search, articles, news, FED data, industry publications, analysts reports/);
  // R86: answer style
  assert.match(prompt, /Keep answers brief and limited to what the user asked, unless including additional context/);
  assert.match(prompt, /Never invent or estimate missing prices/);
  assert.match(prompt, /Do not include disclaimers like "Not financial advice\."/);
  assert.match(prompt, /Ask short follow-up questions, only if really helpful/);
  // R87: even-handed — holding is valid, one-line risk flag, assumptions and confidence, skeptical of ratings/news
  assert.match(prompt, /Recommend holding when no change is needed, and flag any significant risk in one line even if not asked\./);
  assert.match(prompt, /State your key assumptions and confidence, and weigh analyst ratings and news skeptically against the data\./);
  assert.match(prompt, /report-style sections, other unrequested warnings or background/);
  // R88: the user's profile stays generic; personal details come from remembered instructions
  assert.match(prompt, /Risk tolerance: medium\. Time horizon: 6–12 months or longer\./);
  assert.match(prompt, /use them when they appear in the Standing instructions/);
  assert.match(prompt, /ask once in a short follow-up and offer to remember the answer/);
  assert.doesNotMatch(prompt, /married|California|\$\d{3}k|Employer:/);
  assert.match(prompt, /Minimize taxes when recommending sales \(e\.g\. favor selling lots held over a year, and offset gains with losses\)\./);
  const appTs = fs.readFileSync(path.join(ROOT_DIR, 'src', 'app.ts'), 'utf8');
  assert.match(appTs, /label\.textContent = 'AI-generated — may be wrong'/);
});

test('[R89] [R94] [R95] [R90] the Realized Sales panel sits between the holdings area and the chat, with a year selector, totals, and the sale columns', () => {
  const html = fs.readFileSync(path.join(ROOT_DIR, 'index.html'), 'utf8');
  const mainIdx = html.indexOf('id="portfolio-main"');
  const salesIdx = html.indexOf('id="sales-card"');
  const chatIdx = html.indexOf('id="chat-panel"');
  assert.ok(mainIdx > 0 && salesIdx > mainIdx && chatIdx > salesIdx);
  // Outside portfolio-main, so it shows even with no holdings (R89)
  const mainClose = html.indexOf('<!-- Realized Sales');
  assert.ok(mainClose > 0 && html.lastIndexOf('</div>', mainClose) < salesIdx);
  assert.match(html, /<section id="sales-card" class="card sales-card" aria-label="Realized sales" hidden>/);
  assert.match(html, /<h2 class="section-title">Realized Sales<\/h2>/);
  assert.match(html, /id="sales-years" class="segmented-group sales-years" role="group" aria-label="Tax year"/);
  assert.match(html, /id="sales-summary"/);
  const headers = [...html.matchAll(/<table class="holdings-table sales-table">[\s\S]*?<\/thead>/g)][0]![0]!
    .match(/<th[^>]*>([^<]+)<\/th>/g)!
    .map((h) => h.replace(/<[^>]+>/g, ''));
  assert.deepEqual(headers, ['Ticker', 'Quantity', 'Bought', 'Sold', 'Cost', 'Proceeds', 'Gain', 'Gain %', 'Term']);
  assert.match(html, /Exports holdings, lots, realized sales, advisor memory, and manual peers as JSON\./);

  const css = fs.readFileSync(path.join(ROOT_DIR, 'styles.css'), 'utf8');
  assert.match(css, /\.pill-term-short/);
  assert.match(css, /\.pill-term-long/);
  assert.match(css, /\.sales-total-value/);

  const appTs = fs.readFileSync(path.join(ROOT_DIR, 'src', 'app.ts'), 'utf8');
  assert.match(appTs, /this\.renderSalesPanel\(\);\n\s*this\.syncChatAvailability\(\);/);
  assert.match(appTs, /addTotal\('Short-term', summary\.shortTerm\);/);
  assert.match(appTs, /addTotal\('Long-term', summary\.longTerm\);/);
  assert.match(appTs, /addTotal\('Net', summary\.net\);/);

  const prompt = fs.readFileSync(path.join(ROOT_DIR, 'prompts', 'system-prompt.md'), 'utf8');
  assert.match(prompt, /`get_sales`/);
  assert.match(prompt, /`sell_lot`/);
  assert.match(prompt, /`record_sale`/);
});

test('[R97] [R96] Settings lists remembered instructions with Forget buttons; the prompt explains remember/forget', () => {
  const html = fs.readFileSync(path.join(ROOT_DIR, 'index.html'), 'utf8');
  assert.match(html, /<legend>Advisor memory<\/legend>/);
  assert.match(html, /id="instructions-empty"[^>]*>Nothing remembered yet\.<\/p>/);
  assert.match(html, /<ul id="instructions-list" class="instructions-list" aria-label="Remembered instructions"><\/ul>/);
  const appTs = fs.readFileSync(path.join(ROOT_DIR, 'src', 'app.ts'), 'utf8');
  assert.match(appTs, /btn\.textContent = 'Forget';/);
  assert.match(appTs, /btn\.addEventListener\('click', \(\) => this\.forgetInstruction\(text\)\);/);
  assert.match(appTs, /this\.renderInstructionsList\(\);\n\s*this\.clearImportUi\(\);/);
  const prompt = fs.readFileSync(path.join(ROOT_DIR, 'prompts', 'system-prompt.md'), 'utf8');
  assert.match(prompt, /`remember_instruction`/);
  assert.match(prompt, /`forget_instruction`/);
});
