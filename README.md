# Investa

**Investa is a new breed of AI-driven investment portfolio managers.**

Personal single-user web app to track stock and ETF holdings, live prices, multi-lot performance, interactive history charts, upcoming events/earnings/analysts/peers, and an AI portfolio advisor — implemented in strict TypeScript with zero runtime dependencies.

## Setup & Usage

Requires Node.js 20+ (tested on Node 26).

```bash
npm install
npm start
```

Open `http://127.0.0.1:8000` (override port with `PORT=3000 npm start`).

### Live watchlist (optional)

Open **Settings → API Keys**, enter your [Alpaca paper](https://app.alpaca.markets/) **API Key ID** and **Secret Key**, then save. The watchlist reconnects immediately. Clear both fields and save to remove the browser copy. If both fields are empty, the server can still use `APCA_API_KEY_ID` and `APCA_API_SECRET_KEY` from its environment.

The watchlist compares equal-weight percentage returns from each stock's first regular-session **IEX** open, not the official auction. The four lines are **Best 10**, **Worst 10**, **S&P 500 (SPY)** and **Strategy**. Best and worst lines follow the **current** ten members back to the open, not a portfolio chosen in advance. All 100 stocks remain eligible for ranking, but their overall average is not plotted. IEX covers one venue, so opens and last trades may differ from consolidated prices. The visible page checks for new trades each second, not every stock trades each second. Five-minute bars fill in history. Missing opens are omitted, not priced at zero. Before the bell, the last session is shown.

**Strategy** uses only the frozen basket for the displayed session. Each qualifying stock starts at 10% of capital with a −1% stop from its IEX open; unused slots remain in cash. The active [December 30 V6 replay](research/2026-12-30-v6/picks.md) allocates 10% to ASML and holds 90% cash (December 29 retains its prior 10-stock V5 replay). Its return is measured on total starting capital. The reconstruction used partial historical evidence after the market opened, not a forward test. Dates without a run show no Strategy return. A live trade or a completed five-minute bar’s low can trigger a stop even if the stock recovers. Dots mark intervals with sales; inspect a dot for the tickers. Each stopped position stays in cash at −1% until the close, without re-entry or redistribution. This assumes exact fills, no costs or slippage, and never submits orders.

### Running Tests & Typechecking

```bash
npm test
npm run typecheck
```

### Importing Your Portfolio JSON

1. Click **Import portfolio JSON** from the empty state, or open **Settings → Import portfolio**.
2. Select an Investa backup file (a `portfolio-<YYYY-MM-DD>.json` export from Settings).
3. Confirm the replacement prompt. The file is validated completely before replacing existing holdings and manual peers.

### API Keys (Settings)

Settings keys are stored in plain text in this browser’s `localStorage`, not in portfolio exports. Use a trusted local browser profile.

- **Finnhub** (free personal tier): live quotes plus a real-time trade WebSocket stream (`R82`), earnings calendar, company news, company/ETF profiles, peers, and analyst ratings/EPS surprises.
- **Alpaca** (Basic IEX): the local Investa server forwards watchlist credentials only to Alpaca market data. No account or trading API is used.
- **Twelve Data** (free personal tier): historical price series for charts (queued client-side under 8 calls/minute and cached in IndexedDB).
- **Google AI Studio Gemini**: advisor chat (with Google Search grounding and confirmation-gated portfolio write tools) and batched AI news digests. Default model: `gemini-4-hydrogen`.

## File Layout

- `spec/spec.md` — Source-of-truth specification (Format 0.1).
- `DFF.csv` — FRED's daily effective federal funds rate (since 1954), the fallback when FRED can't be reached (`D19`).
- `index.html`, `styles.css` — Single-page UI, responsive light/dark layout, accessible modal dialogs, inline SVG favicon.
- `prompts/system-prompt.md` — Advisor system prompt loaded at runtime.
- [premarket-research.md](prompts/premarket-research.md) — V7 runs a neutral two-sided sector-first pass and point-in-time screen across all 12 research groups calibrated on 2025–2026 post-open base rates (prioritizing primary SEC 8-K Item 2.02/7.01/8.01 disclosures and Day-1/Day-2 cyber breach peer waves; avoiding 8-K Item 1.01/routine contract fades, price-only 1D group waves, standalone upgrades, M&A drag, and overnight PT cuts; not penalizing baseline volatility alone), followed by cross-group calibration, blind skeptic deductions, and a 50.0 cash floor. Equity prices stop at the previous regular close; news stops 30 minutes before the open. Select 0–10 paper picks at 10% each (0 picks / 100% cash is first-class), cap sectors and underlying events at 20%, keep unused capital in cash and apply a −1% stop per stock. The standalone instructions do not run automatically or replace frozen replays.
- `src/types.ts` — Shared TypeScript domain types.
- `src/decimal.ts` — Exact `BigInt` decimal and rational arithmetic with half-away-from-zero display rounding (`R24`).
- `src/marketCalendar.ts` — Rule-based NYSE trading calendar, holidays, early closes, and `America/New_York` time helpers (`D2`).
- `src/logic.ts` — Input validation (`R2`, `R3`, `R30`, sale fields), portfolio/lot calculations, formatting, sorting, mutations, and D16 JSON export/import (`R69`, `R71`).
- `src/sales.ts` — Realized sales: holding-period term, per-sale and per-year gain totals, selling part of a lot, and the wash-sale hint (`R89`–`R95`, `D20`).
- Advisor memory (`R96`, `R97`, `D21`): standing instructions the user asks the advisor to remember live in `localStorage` with the holdings, are listed (with Forget) in Settings, and ride along with every chat question.
- `src/reminders.ts` — User reminders added through the agent (one-time or weekly/monthly/quarterly/yearly): next occurrences for the Upcoming strip and notifications (`R98`–`R101`, `D22`).
- `src/storage.ts` — `localStorage` persistence (`portfolioTracker.v1`, `portfolioTracker.events.v1`), corrupt-entry resilience, legacy lot migration (`R48`), and multi-tab sync (`R76`).
- `src/priceSource.ts` — Finnhub `/quote` client (`D1`).
- `src/fedFunds.ts` — Effective federal funds rate (FRED `DFF`) parsing, the rate step line and the cash line compounded at that rate for 1M+ charts (`R83`–`R85`, `D19`).
- `src/liveStream.ts` — Finnhub WebSocket trade stream: subscriptions (max 50), 1 s batching, reconnect backoff, and quote merge rules (`R82`, `D18`).
- `src/historyStore.ts` — IndexedDB cache with in-memory fallback (`R39`).
- `src/historySource.ts` — Twelve Data `/time_series` client with 8/min rate limiter, incremental updates, split detection, and 1D quote extension (`D9`, `R39`).
- `src/history.ts` — Portfolio and per-ticker chart series, buy-date step-ups, purchase markers, range selection math, and vertical gridlines.
- `research/YYYY-MM-DD/` — Frozen watchlist, evidence, per-stock screen and paper selection. The dated entries in `src/watchlist.ts` designate the active frozen version. Creating another research folder does not automatically switch the Strategy line.
- `watchlist-100.csv` — 100 unique tickers in the first column, loaded each session or on server restart. SPY is separate.
- `src/alpaca.ts`, `src/watchlistFeed.ts`, `src/watchlist.ts` — IEX data client, server-side session cache and exact return calculations for `GET /api/watchlist` (`D23`).
- `src/watchlistController.ts`, `src/watchlistView.ts`, `watchlist.css` — visible-tab updates and interactive watchlist comparison (`R103`, `R104`).
- `src/chartView.ts` — Plain SVG interactive chart (hover, keyboard arrows, drag/Shift+arrow range selection). Intraday labels use Pacific time (PST/PDT); the 1D grid marks whole hours through the close, including upcoming hours. The 5D grid labels each trading day at its first point. Market sessions follow New York time.
- `src/eventsSource.ts` — Finnhub events/peers/analysts fetchers (20/min limiter) and FOMC schedule HTML parser (`D12`–`D14`, `D17`).
- `src/events.ts` — ATH/Plateau alerts, analyst consensus & EPS surprises, peers, upcoming strip, row pills, browser notifications, and background sync. Five horizontal bars show the latest counts (Strong Buy, Buy, Hold, Sell, Strong Sell). Hover over the consensus pill for monthly changes.
- `src/newsDigest.ts` — Batched Gemini JSON news digest (`R65`, `D15`).
- `src/markdown.ts` — Safe Markdown renderer escaping raw HTML and restricting links to `http(s)` (`R45`, `R79`).
- `src/agentTools.ts` — Gemini read/write tool declarations, context summary, read executors, and write pre-validation (`R50`–`R52`, `R58`).
- `src/chat.ts` — Gemini `generateContent` tool loop (max 20 calls), Google Search grounding, and 2048px image downscaling (`R41`–`R45`, `R51`–`R53`).
- `src/app.ts` — Main browser UI controller and lifecycle coordinator.
- `src/server.ts` — Local Node HTTP server serving static assets with `Cache-Control: no-cache`, proxying `GET /api/fomc` with a 6-hour in-memory cache (`D4`, `D13`), and serving `GET /api/fed-funds` from FRED's public DFF CSV (12-hour cache, falling back to `DFF.csv`, `D19`).
- `tests/*.test.ts` — Unit and integration tests linked to the living spec by bracketed IDs.

## Implementation Choices & Notes

- **Zero runtime dependencies**: TypeScript (`strict: true`, `noUncheckedIndexedAccess: true`) compiles directly via `tsc` to standard browser ES modules in `dist/` and a Node server (`dist/src/server.js`).
- **Exact financial math**: All money, share, percentage, weight, and ratio calculations use exact `BigInt`-backed `Decimal` and `Rational` arithmetic; rounding happens only once for display, half away from zero.
- **Realized sales**: sold shares live in a separate Realized Sales table (per tax year, with short-term / long-term / net totals; long-term = held more than one year). The agent sells lots (`sell_lot`), logs past trades (`record_sale`), and reads them back with `get_sales`, which also flags possible wash sales (another purchase of the same ticker within 30 days of a loss) — a hint, not tax advice (`R89`–`R95`).
- **Fed funds overlays**: charts of 1M and longer show the daily effective federal funds rate (dashed step line on its own unlabeled 0-based scale; the rate shows on hover) and a cash line (the chart's starting value, plus purchases on the Portfolio chart, compounded daily at that rate). The server refreshes the rate from FRED (no key) and falls back to the bundled `DFF.csv` (`R83`–`R85`, `D19`). The advisor's `get_price_history` tool returns the same rate and cash values (`R50`).
- **Live prices**: a Finnhub WebSocket streams trades while the app is visible; the 60-second `/quote` refresh stays on as a backup and the source of previous close. Only regular-session trades count (09:30 to the close, plus the closing print); pre-market and after-hours trades are ignored (`R82`).
- **Security**: All external text and AI answers are HTML-escaped; Markdown links allow `http(s)` only; Google Search Suggestions render in a sandboxed iframe without `allow-scripts`; API keys never leave their own provider endpoint.
