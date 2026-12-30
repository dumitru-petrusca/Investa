# Spec: Investa
Type: Graphical, Service
Format: 0.1

## Intent
A personal, single-user tool to see what my stock holdings are worth right now and how they are
moving. Clarity and correct numbers matter more than features.

## Meta
Owner: dumitru-petrusca
Users: single personal user (desktop and mobile browsers)
UI: Graphic
Platform: Web (single-page, desktop and mobile browsers)
Input: Pointer and keyboard
PriceSource: Finnhub /quote for live quotes ([D1]); Twelve Data /time_series for chart history
([D9]); Finnhub events, peers, and analyst endpoints ([D12], [D14], [D17])
RateSource: FRED DFF, the daily effective federal funds rate, through the local server ([D19])
Currency: USD only
Locale: en-US number formatting
Next R: 109
Next E: 74
Next D: 24
Next X: 10
Next Q: 6

## Defs
- def {Ticker} = uppercase exchange symbol, 1-10 chars of A-Z, 0-9, '.', '-'
- def {Quantity} = decimal > 0, up to 6 fractional digits (fractional shares allowed)
- def {Money} = decimal USD
- def {CostBasis} = {Money} > 0, up to 4 fractional digits
- def {BuyDate} = calendar date (YYYY-MM-DD) the shares were bought, not in the future
- def {Lot} = ({Quantity}, costBasis: {CostBasis} per share | unset, buyDate: {BuyDate} | unset)
- def {Holding} = ({Ticker}, lots: non-empty list of {Lot}); its {Quantity} is the sum of its lots'
  quantities
- def {Quote} = ({Ticker}, price: {Money} > 0, prevClose: {Money} | unavailable, asOf: timestamp)
- def {Value} = (for {Holding}) {Quantity} x {Quote}.price
- def {DayDelta} = (for {Holding}) ({Quote}.price - {Quote}.prevClose) / {Quote}.prevClose, only if
  prevClose is available and > 0
- def {GainDelta} = (for {Lot}) ({Quote}.price - costBasis) / costBasis, only if costBasis is set
- def {GainDelta} = (for {Holding}) sum(qty x (price - costBasis)) / sum(qty x costBasis) over its
  lots with costBasis set; unset if none
- def {AvgCost} = (for {Holding}) sum(qty x costBasis) / sum(qty) over its lots with costBasis set
- def {Stale} = (for {Quote}) the most recent refresh attempt for its {Ticker} failed, OR asOf is
  older than 15 minutes while the market is open (a successful fetch while the market is closed is
  never Stale, however old asOf is)
- def {Horizon} = one of 1D, 5D, 1M, 2M, 3M, 4M, 5M, 6M, YTD, 1Y, 2Y, 3Y, 4Y, 5Y, MAX
- def {SellPrice} = {Money} > 0 per share, up to 4 fractional digits
- def {SellDate} = calendar date (YYYY-MM-DD) the shares were sold, not in the future and not before
  the buyDate when one is set
- def {Sale} = ({Ticker}, {Quantity}, costBasis: {CostBasis} | unset, buyDate: {BuyDate} | unset,
  {SellPrice}, {SellDate})
- def {RealizedGain} = (for {Sale}) {Quantity} x ({SellPrice} - costBasis), only if costBasis is set
- def {Term} = (for {Sale}) long-term if buyDate is set and {SellDate} is after the same calendar
  date one year later (held more than one year); short-term if on or before it; unknown if buyDate
  is unset
- def {Reminder} = (text: 1-120 characters, date: calendar date of the first occurrence, repeat:
  none | weekly | monthly | quarterly | yearly, ticker: {Ticker} | unset)
- def {PortfolioValueAt} = (for t) sum over the lots of included {holdings} held at time t (buyDate
  unset, or on or before t's New York date) of lot {Quantity} x that {Ticker}'s price at time t
  (current lots applied to past prices)

## State
- {holdings}: list of {Holding}, unique by {Ticker}
- {sales}: list of {Sale}, in the order recorded ([R89])
- {salesYear}: a year | all, session only ([R94])
- {instructions}: list of standing instructions for the advisor, in the order remembered ([R96])
- {reminders}: list of {Reminder}, in the order added ([R98])
- {quotes}: map {Ticker} -> {Quote} (last successfully fetched or streamed, [R82])
- {failed}: set of {Ticker} whose most recent refresh attempt failed (a streamed trade clears it)
- {lastRefresh}: timestamp of last refresh that completed with at least one success | never
- {refreshError}: message | none
- {liveStatus}: off | connecting | open (session only, [R82])
- {apiKey}: string | unset (only if PriceSource requires one)
- {sort}: (column, direction), default ({Value}, descending)
- {horizon}: {Horizon}, default 1D
- {chat}: list of (question, answer | error), session only
- {events}: per {Ticker}: upcoming earnings and latest headlines, with fetch times ([R54]); FOMC
  meeting schedule with fetch date ([R59]); peers per held stock and their upcoming earnings ([R60],
  [R61]); analyst rating counts and EPS vs estimates per held stock ([R72])
- {notify}: on | off, default off ([R57])
- {saveFailed}: whether the last save of {holdings} failed, session only ([R77])
- {fedFunds}: daily effective federal funds rate by date | unavailable, loaded each session ([D19])

## Data
None.

## Invariants
None.

## Surfaces
None.

## Behavior
### Holdings
- [R1] User adds a {Holding} by entering {Ticker}, {Quantity}, optional costBasis, and optional
  buyDate in the Add control ([R31]).
- [R31] The Add control is a modal dialog, opened from the empty state's Add action ([R18]); the top
  bar has no Add button, so a non-empty portfolio adds lots through the agent ([R51]) or an import
  ([R71]). The Add form is not permanently on the page. A successful add closes it. A rejected add
  keeps it open with the errors ([R3], [R19]). Cancel or Escape closes it with no change and clears
  its inputs.
  - [E11] ([R31]): user clicks Add in the top bar, enters AAPL / 10, submits -> holding added and
    the Add control closes. Entering an invalid input instead (e.g. [E5]) -> control stays open with
    the field error.
- [R2] {Ticker} input is trimmed and uppercased before validation.
  - [E3] ([R2], [R46]): user enters " aapl " qty 5 while AAPL is held -> a second AAPL lot of 5 is
    added; still one AAPL row.
- [R3] Adding is rejected with a visible error if {Ticker} is invalid, unknown to PriceSource,
  {Quantity} is not a valid {Quantity}, costBasis is given but is not a valid {CostBasis}, or
  buyDate is given but is not a valid {BuyDate}.
  - [E5] ([R3]): quantity "0" or "-3" or "abc" -> rejected with a field error.
- [R19] Verifying a {Ticker} for [R3] requires a successful PriceSource lookup. If PriceSource is
  unreachable, errors, or no required {apiKey} is set, adding is rejected with "Couldn't verify
  <TICKER> right now — try again", distinct from the "unknown ticker" error. The {Quote} returned by
  a successful verification is stored as that holding's first {Quote}.
  - [E8] ([R19]): PriceSource unreachable, user adds "TSLA" -> "Couldn't verify TSLA right now — try
    again"; holdings unchanged.
- [R30] Quantity and costBasis inputs (add and edit) accept comma thousands separators, e.g. "3,816"
  or "1,234.5". Commas are allowed only in the integer part and only in correct 3-digit groups (1–3
  leading digits, then groups of exactly 3); otherwise the input is rejected with the field error.
  Commas are removed before applying the {Quantity} / costBasis rules, so fractional-digit limits
  are unchanged.
  - [E10] ([R30]): quantity "3,816" -> accepted as 3816; costBasis "$1,234.50" -> accepted as
    1234.5; quantity "1,234,567.125" -> accepted; quantity "38,16", "3,8160", ",816", or "3,816," ->
    rejected.
- [R4] The {Quantity}, costBasis, and buyDate of an existing {Lot} are changed through the agent
  ([R51]); {Ticker} is not editable. Changes are validated by the same rules as [R3]; an invalid
  change is rejected and leaves the {Lot} unchanged. Clearing costBasis or buyDate sets it to unset.
  - [E9] ([R4]): agent proposes update_lot setting AAPL lot 1 costBasis to 0 -> rejected as invalid
    (no card shown); costBasis stays 150.
- [R5] Lots and whole holdings are removed through the agent ([R51]), which asks for confirmation;
  removing the last lot removes the {Holding}.
- [R6] {holdings} persist across page reloads on the same device (see [R76], [R77]).

### Lots
- [R46] Adding a {Ticker} that is already held adds a new {Lot} to that {Holding} (no error).
  - [E13] ([R46], [R47], [R28]): AAPL lots 10 @ 150 and 5 @ 180; price 200 -> row qty 15, Value
    $3,000, Gain "+25.00%"; lots show Price "$150.00" / "$180.00", Gain +33.33% / +11.11%, Weight
    66.7% / 33.3% (of a $3,000.00 portfolio), and Day +5.26% each.
- [R47] Each {Holding} row can be expanded (by clicking anywhere on the row, or with its ▸/▾ toggle
  from the keyboard) to list its lots in the order added, each showing its buyDate after its label
  when set (e.g. "Lot 1 · Mar 3, 2024"), {Quantity}, costBasis (or "—"), {Value}, {GainDelta} of the
  lot (or "—"), weight (lot {Value} / TotalValue), and {DayDelta} (the holding's, since all lots
  share one price). Sorting ([R27]) applies to holdings; lots never sort separately. In the Price
  column a lot shows only its costBasis amount (e.g. "$150.00"), no label.
- [R48] Holdings saved before lots existed load as a single {Lot} with the same values.
- [R49] The holdings table has no edit or remove controls on holding or lot rows; changes to
  existing holdings are made through the agent ([R51]). New holdings and lots can also be added with
  the top-bar Add ([R31], [R46]).

### Prices
- [R7] {quotes} refresh on app load, every 60 seconds while the app is visible, and on a manual
  Refresh action. Prices also stream in real time between refreshes ([R82]).
- [R8] If a refresh fails for a {Ticker}, keep its last {Quote}, add it to {failed} (making it
  {Stale}), and set {refreshError}; never display a made-up or zero price. A response with missing
  or non-positive price counts as a failure.
  - [E4] ([R8]): refresh fails for MSFT -> MSFT keeps price 400, shows Stale; error banner shown;
    MSFT still counts in TotalValue ($4,000).
- [R9] A {Holding} with no {Quote} yet shows "—" for price, {Value}, deltas, and weight, and is
  excluded from all portfolio totals, with a note that totals are partial.
  - [E7] ([R9], [R12]): AAPL as [E1], plus NVDA qty 2, costBasis 100, no Quote yet -> NVDA row shows
    "—" for price, Value, deltas, weight -> TotalValue $2,000 (partial-totals note shown);
    PortfolioGainDelta +33.33%.
- [R20] A failure of the whole request is treated as every {Ticker} failing ([R8]). {refreshError}
  names the failing tickers. A {Ticker} leaves {failed} on its next successful fetch; {refreshError}
  clears when a refresh completes with no failures.
- [R21] At most one refresh is in flight. The Refresh action is disabled while one runs, and a timer
  tick during a running refresh is skipped. A manual Refresh restarts the 60-second timer. When the
  app becomes visible again and the last refresh attempt was more than 60 seconds ago, it refreshes
  immediately.
- [R22] If PriceSource requires an {apiKey} and none is set, no refreshes are attempted; a banner
  prompts the user to enter one in Settings. Existing holdings and cached {quotes} remain visible
  (Stale rules apply) and editable; Add is blocked per [R19].
- [R23] {quotes}, {lastRefresh}, and {apiKey} also persist locally on the same device. {failed} and
  {refreshError} do not persist. On load, cached {quotes} are shown immediately (subject to {Stale})
  and then refreshed per [R7].
- [R82] Live prices: while the app is visible, has a Finnhub {apiKey}, and holds anything, it keeps
  a real-time trade stream open ([D18]) for up to 50 held tickers, in addition to the [R7] refreshes
  (which still supply prevClose and cover tickers with no trades).
  - A streamed trade newer than a ticker's {Quote} replaces its price and asOf (prevClose is kept; a
    ticker with no {Quote} gets one with no prevClose, so its Day shows "—"), removes it from
    {failed}, and clears {refreshError} once nothing is failed. Older trades are ignored, and a
    refresh never replaces a newer streamed price.
  - Only regular-session prices ([D2]) count: trades from 09:30 to the close, plus the closing
    auction print stamped up to 5 seconds after it. Pre-market and after-hours trades are ignored,
    so after the close the price, Day, totals, and 1D chart stay at the session's close. A refresh
    stamped outside the session never replaces a regular-session price of the same session; it is
    used only when there is nothing from that session yet.
  - Prices, row values and deltas, totals ([R10]–[R12]), and the chart's live endpoint ([R38])
    update within about a second of a trade. When a trade starts a new 5-minute slot, the previous
    price (that slot's last, like a bar's close) is saved as the slot's 1D point ([R39], [D10]). The
    chart does not redraw while it is being hovered, selected, or inspected from the keyboard; it
    catches up afterwards.
  - A changed price briefly flashes green (up) or red (down) in the table.
  - A pulsing "Live" badge next to the title shows while the stream is connected during regular
    market hours ([D2]); otherwise it is hidden.
  - Streamed prices are saved at most every 15 seconds. The stream closes while the app is hidden
    and reconnects (2 s doubling to 60 s) if the connection drops.
  - [E37] ([R82]): GOOG quote $285.00 (prevClose $281.75, asOf 10:00:00) -> stream trades GOOG
    $285.40 at 10:00:01 and $285.60 at 10:00:01.5 in one batch -> one update: price $285.60,
    prevClose $281.75, Day +1.37%, and the price cell flashes green; a later trade stamped 09:59:59
    is ignored; a 60-second refresh returning $285.20 stamped 10:00:00 keeps $285.60 and takes its
    prevClose.
  - [E41] ([R82], [D10]): MU on Wed Dec 9, 2026, prevClose $665.15: trades $727.40 at 15:59:58 and
    the closing print $739.08 at 16:00:00.4 -> price $739.08, Day +11.11% (+$73.93). After-hours
    trades $735.20 at 16:05:10 and $737.10 at 16:26:30, and a refresh returning $737.10 stamped
    16:26:58, change nothing; the 1D line ends at 1:00 PM PST at $739.08 and the axis reads 6:30 AM
    to 1:00 PM. A pre-market trade at 08:00 on Dec 10 is ignored too.

### Portfolio totals
- [R10] TotalValue = sum of {Value} over holdings with a {Quote} (Stale quotes included).
- [R11] PortfolioDayDelta = sum(qty x (price - prevClose)) / sum(qty x prevClose), over holdings
  with a {Quote} whose prevClose is available and > 0; if none qualify, show "—". Its numerator is
  the day's dollar change ([R81]).
  - [E2] ([R11], [R12]): AAPL as [E1], plus MSFT qty 5, no costBasis, price 400, prevClose 410 ->
    TotalValue $4,000 -> PortfolioDayDelta = (100 - 50) / (1900 + 2050) = +1.27% ->
    PortfolioGainDelta = +33.33% (AAPL only) -> weights AAPL 50.0%, MSFT 50.0%
- [R12] PortfolioGainDelta is computed only over lots with a {Quote} and costBasis set: sum(qty x
  (price - costBasis)) / sum(qty x costBasis); if none qualify, show "—". Its numerator is the total
  gain in dollars ([R81]).
  - [E14] ([R12], [R28]): AAPL lots 10 @ 150 and 5 with no costBasis; price 200 -> GainDelta +33.33%
    (costed lot only); the uncosted lot shows "—" for Price and Gain.
- [R24] All arithmetic uses exact decimal math, never binary floating point. Values are rounded only
  for display, half away from zero. Percentages are computed from unrounded values. The one
  exception is the cash line's daily compounding ([R84], [D19]), which keeps 12 decimal places at
  each step.

### Display
- [R13] Each row shows, in this column order: {Ticker}, Labels (the row's short labels: Stale,
  [R17]; earnings, analyst, and news pills, [R75]), {Quantity}, price, {Value}, {GainDelta} (or
  "—"), portfolio weight ({Value} / TotalValue, Stale rows included), and {DayDelta} (or "—") last;
  in a lot row ([R47]) the lot's label spans Ticker and Labels.
  - [E1] ([R13], [R14]): Holding AAPL qty 10, costBasis 150; Quote price 200, prevClose 190 -> Value
    $2,000, DayDelta +5.26%, GainDelta +33.33%.
- [R14] Money shows "$", 2 decimals, and thousands separators, except TotalValue, the table's Value
  column, and the portfolio chart's amounts (change, hover, previous close), which show whole
  dollars (e.g. $50,462); a single ticker's price chart ([R64]) keeps cents. Signed percents
  ({DayDelta}, {GainDelta}, portfolio deltas) show 2 decimals with an explicit sign (+1.23%, -0.45%,
  0.00%). Weight shows 1 decimal, unsigned (e.g. 50.0%).
- [R15] Positive deltas are green, negative red, zero neutral; color is never the only signal (the
  sign is always shown).
- [R16] Default sort is {Value} descending; user can sort by any column except Labels, which has no
  sort.
- [R17] Show a visible {Stale} indicator in the Labels column ([R13]) of each affected row. The
  {lastRefresh} time is not displayed.
- [R18] Empty {holdings} shows an empty state with an Add action that opens the Add control ([R31])
  and an Import action that opens Settings' Import portfolio picker ([R71]).
- [R25] Sign and color follow the displayed (rounded) value: anything that rounds to 0.00% shows
  "0.00%" in neutral color; "-0.00%" and "+0.00%" never appear.
  - [E6] ([R25]): price 100.003, prevClose 100.00 -> DayDelta 0.003% -> shows "0.00%", neutral.
- [R26] {Quantity} shows thousands separators and its significant fractional digits only, no
  trailing zeros (10, 0.5, 1,250.125).
- [R27] Clicking a column header sorts by it; clicking again reverses direction. First click sorts
  Ticker ascending and numeric columns descending. Rows showing "—" in the sort column always go
  last, regardless of direction. Ties break by {Ticker} ascending. {sort} resets to default on
  reload.
- [R28] The Gain column shows only the percentage {GainDelta} (or "—"), with no cost text.
- [R81] The portfolio totals sit at the top of the page, above the chart, as three separate
  equal-width panels in this order: TotalValue ([R10]), PortfolioDayDelta ([R11]), and
  PortfolioGainDelta ([R12]), each labeled ("Total Value", "Day", "Total Gain"). The Day and Total
  Gain panels show the percent and, smaller under it, the dollar change (the delta's numerator) in
  signed whole dollars ([R14], [R15]); with "—" no dollar line shows. On narrow screens the panels
  stack one per line. The partial-totals note ([R9]) shows below them.
  - [E35] ([R81], [R14]): TotalValue 2,107,079.40, PortfolioDayDelta -0.1234% (-$2,603.70),
    PortfolioGainDelta +28.8461% (+$471,812.25) -> three panels at the top, left to right: "Total
    Value $2,107,079", "Day -0.12%" over "-$2,604" (red), "Total Gain +28.85%" over "+$471,812"
    (green). get_portfolio_summary ([R50]) returns the same four strings.
- [R29] If {holdings} is non-empty but no {Holding} has a {Quote}, TotalValue shows "$0" (literal
  [R10]) together with the partial-totals note ([R9]).

### Robustness
- [R76] Several tabs of the app may be open at once. When one tab saves {holdings} or settings
  ([R6], [R23]), the others adopt that saved state right away instead of later overwriting it with
  their older copy: holdings, quotes, manual peers, keys, and settings update, data for tickers no
  longer held is dropped ([R5]), and a key change is handled as in [R78]. Session-only state (sort,
  horizon, chart ticker, chat, expanded rows) stays per tab. The events cache ([R54]) is shared the
  same way, so a notification already sent by one tab is not sent again by another once it has
  synced.
  - [E32] ([R76]): two tabs open; tab A adds an AAPL lot -> tab B shows it without a reload; tab B's
    next price refresh saves -> AAPL's new lot is still there in both tabs.
- [R77] If the browser refuses to save {holdings} (storage full or blocked), an error banner says so
  ([D7]), warns that changes will be lost when the tab closes, and links to Settings for Export
  ([R69]). It stays until a later save succeeds.
  - [E33] ([R77]): browser storage is full; adding a lot -> the [D7] "Couldn't save your portfolio…"
    banner with "Open Settings"; a later save succeeds -> the banner disappears.
- [R78] Changing the Finnhub key in Settings clears the waits left by earlier failed event, peer,
  name, and analyst fetches ([R54], [R60], [R72]) and fetches again right away, along with quotes
  ([R7]). Changing the Gemini key or model does the same for the news digest ([R65]). Changing the
  Twelve Data key reloads history ([R39]). Settings accepts both masked Alpaca fields (API Key ID
  and Secret Key) together or both empty; changing either restarts the visible watchlist ([D23])
  immediately in all tabs, discarding pending results for old keys.
  - [E34] ([R78]): Finnhub key rejected -> earnings and news wait 30 minutes before retrying; user
    saves a valid key in Settings -> quotes, earnings, news, peers, and analyst data load right
    away.
  - [E62] ([R78], [R76], [R79], [D23]): saving both Alpaca fields starts the watchlist without
    restarting. Replacing a rejected secret retries immediately in open tabs; clearing both returns
    to setup when no server keys exist. Saving just one field leaves the previous settings
    unchanged.
- [R79] Security:
  - Text from outside the app (headlines, summaries, names, AI answers, file contents) is shown as
    text, never run as HTML or script; AI answers allow only the Markdown of [R45]. Links are
    http(s) only and open in a new tab without access to the app.
  - Google's Search Suggestions widget ([D11]) runs in a sandboxed frame without scripts.
  - API keys are sent only to their own provider and never to the agent, in exports, or anywhere
    else ([R42], [R50], [R69]).
- [R80] Accessibility: every action works from the keyboard with visible focus; controls are real
  buttons, links, and form fields with labels; dialogs are modal and close with Escape; status,
  errors, and chat answers are announced to screen readers; sortable columns, toggles, and the
  horizon/ticker selectors expose their state; and meaning is never shown by color alone except the
  row pills, which carry hidden text ([R75]).

### Chart
- [R32] A line chart shows {PortfolioValueAt} over the selected {Horizon}, with no subtitle about
  how it is computed. Each lot counts from its buyDate, so the line steps up where lots were bought.
  Shares bought within the range (each lot's value when it started counting) are left out of the
  change ([R35], [R67]); no note about them is shown.
  - [E12] ([R32], [R35]): holdings AAPL qty 10, MSFT qty 5; 1M ago AAPL 180, MSFT 380; now AAPL 200,
    MSFT 400 -> 1M chart runs from $3,700 to $4,000; header shows +8.11% (+$300).
  - [E25] ([R32], [R35], [R37]): GOOG lot 1 (10 shares, no buyDate) and lot 2 (5 shares, bought Nov
    10, 2026); GOOG closes $240.00 on Nov 6, $250.00 on Nov 9, $260.00 on Nov 10, $262.00 on Nov 11
    -> 1M points $2,400, $2,500, $3,900, $3,930; $1,300 of shares bought in range, with no note
    under the chart; change +6.22% (+$230) = ($3,930 - $2,400 - $1,300) / ($2,400 + $1,300), not
    +63.75%. If lot 1 was also bought Nov 10, the line starts Nov 10.
- [R33] A horizon selector offers 1D, 5D, 1M, 2M, 3M, 4M, 5M, 6M, YTD, 1Y, 2Y, 3Y, 4Y, 5Y, MAX.
  Default is 1D; the choice resets to 1D on reload. nM starts n calendar months before today.
- [R34] 1D covers the current trading session, or the most recent one while the market is closed.
  Other horizons end now. MAX starts at the earliest date for which every included holding has
  history.
- [R35] Above the chart, show the change over the horizon (last point minus first point, minus
  shares bought within the range, [R32]) as signed percent (of the first point plus those purchases)
  and signed {Money}, e.g. "+8.11% (+$300)", formatted and colored per [R14], [R15], [R25]. For 1D
  the change is measured from the previous close instead (sum of qty x prevClose over the charted
  holdings, used when each has a {Quote} with prevClose from the charted session), so it matches
  PortfolioDayDelta ([R11]) when no holding is excluded; a dashed line labeled "Previous close"
  marks that value on the chart.
  - [E23] ([R35], [R11]): AAPL qty 10, prevClose 190; 1D starts at $195.00 and the price is now
    $200.00 -> 1D header "+5.26% (+$100)" (the Day change, as in [E1]), not "+$50", with a dashed
    "Previous close" line at $1,900.
- [R36] Hovering or tapping the chart shows the date/time and {PortfolioValueAt} of the nearest
  point; this also works with the keyboard (arrow keys move between points).
- [R37] Holdings with no history in the horizon are excluded and named in a note under the chart.
  The line starts at the first time every included holding has a price (a holding whose lots were
  all bought on or after its first price does not delay it), and not before the earliest buyDate
  when every lot has one, so neither a recently listed stock nor a period before anything was bought
  shows as $0.
- [R38] Each point uses each ticker's last known price at or before that time; values are never
  interpolated or invented. The newest point uses current {quotes}, so the chart ends at TotalValue
  ([R10]).
- [R39] History loading and caching:
  - Loading is asynchronous and never blocks the rest of the app. If history cannot be loaded, the
    chart area shows an error with a Retry action and no line is drawn for the missing data.
  - History for every {Horizon} is cached per {Ticker} in the browser (IndexedDB), persists across
    reloads, and records the timestamp of its newest point. Except for 1D, only completed sessions
    are cached.
  - The cache is updated automatically so data up to the previous session is always available: on
    app load and when a new session starts while the app is open, for every {Horizon} (not just the
    selected one), fetching only points newer than the cached timestamp. The selected {Horizon} is
    updated first; others follow in the background within the PriceSource rate limits.
  - While an update is pending, cached data is shown with an "Updating…" note.
  - On each update, a few cached points are compared with fresh data; if they differ (e.g. after a
    stock split), that {Ticker}'s history is refetched in full.
  - Cached history for a removed {Holding} is deleted.
  - 1D (which also supplies the current day of 5D) is extended on each quote refresh ([R7]) and
    saved with the time of its last update. On load, saved 1D is shown right away; it is discarded
    and refetched if a new session has opened since, and refetched in the background if it was last
    updated during market hours more than 10 minutes ago, or if its first point is more than 10
    minutes after the open (it was built only from quotes, e.g. after opening the app mid-day), so
    the 1D line covers the session from the open ([D10]). A gap of more than 10 minutes between
    saved points (e.g. while the app was hidden, when no quotes are recorded) is also refetched,
    checked whenever the app becomes visible during market hours. A refetch keeps saved points newer
    than the last fetched bar. A session saved after the close needs no requests until the next
    session opens.
- [R40] The chart recalculates when holdings change. With empty {holdings} no chart is shown ([R18]
  empty state only).
- [R64] A right-aligned selector on the first line of the chart panel, styled like the horizon
  selector, offers "Portfolio" followed by each held {Ticker} (in table order). Choosing a ticker
  charts its price for the selected {Horizon} from the same history ([R39], no extra requests): the
  header shows the ticker and name ([R56]) with its price change ([R35]), hover shows its price
  ([R36]), and the newest point uses its current {Quote} ([R38]). Default is Portfolio; the choice
  resets on reload and returns to Portfolio if the ticker is removed.
  - [E54] ([R64], [D10]): with room for the change and selectors side by side but not the full
    title, "TSM · Taiwan Semiconductor Manufacturing Company Limited" ends in an ellipsis on one
    line; hovering reveals the full title and the selectors stay at the top right.
- [R67] Pressing and dragging across the chart (mouse, touch, or pen; Shift+arrow keys from the
  keyboard) selects the range between two points: it is shaded, both points are marked, and the
  change from the earlier to the later point (computed and formatted per [R35], leaving out shares
  bought in between) is shown next to the selection with its time range; the chart header shows the
  same change and range meanwhile. The selection stays after release until the chart is pressed
  again, Escape is pressed, something outside the chart is clicked, or the horizon or ticker
  changes; then the header returns to [R35].
  - [E24] ([R67]): 1M chart; drag from Nov 3 ($3,800.00) to Nov 20 ($3,990.00) -> "+5.00% (+$190)"
    with "Nov 3, 2026 – Nov 20, 2026" next to the selection and in the header; Escape -> the header
    shows the 1M change again.
- [R68] Purchases (lots with a buyDate inside the charted range) are marked on the line at the first
  point on or after the buyDate, where the lot starts counting ([R32]): every lot on the Portfolio
  chart, the selected ticker's lots on its price chart ([R64]). Purchases at the same point share
  one marker. Hovering a marked point adds them to the tooltip, e.g. "Bought GOOG 5 sh, VOO 2 sh"
  (Portfolio) or "Bought 5 sh @ $255.00" (ticker chart, with costBasis when set).
  - [E26] ([R68]): GOOG lot (5 shares @ $255.00) and VOO lot (2 shares) both bought Nov 10, 2026; 1M
    Portfolio chart -> one marker at Nov 10; hovering it shows "... · Bought GOOG 5 sh, VOO 2 sh".
    GOOG chart -> a marker at Nov 10 with "... · Bought 5 sh @ $255.00".
  - [E36] ([R68], [R32]): GOOG lot 1 (10 shares, no buyDate) and lot 2 (5 shares bought Sunday Oct
    25, 2026); GOOG closes $240.00 Fri Oct 23 and $250.00 Mon Oct 26 -> 1M Portfolio chart has
    exactly one marker, at Oct 26 (value $3,750, the first point including lot 2); Oct 23 ($2,400)
    has none.
- [R70] On 1D, a vertical line and Pacific time label mark each whole hour through the session
  close, including hours without prices. On 5D, a line and date mark the first point of each trading
  day. Both use darker lines. Other horizons draw light unlabeled lines at the first point of each
  new day (1M), month (2M-6M, YTD, 1Y, 2Y), quarter (3Y, 4Y), or year (5Y, MAX). A new month on day
  lines or a new year on month or quarter lines gets a stronger line.
  - [E28] ([R70]): 1Y chart from Dec 1, 2025 to Nov 27, 2026 -> month lines at the first points of
    January through November, the January one stronger (new year); none at Dec 1, the first point.
    1M -> a line at each trading day after the first. 5Y -> year lines.
  - [E55] ([R70], [D10]): at 8:20 AM Pacific on a regular trading day, the 1D chart marks 7 AM, 8
    AM, 9 AM, 10 AM, 11 AM, noon and the 1 PM close even with missing prices. On Nov 27, 2026 the
    last mark is the 10 AM early close.
  - [E56] ([R70], [D10]): a 5D chart spanning Fri Dec 18 through Thu Dec 24, 2026 marks Dec 18, Dec
    21, Dec 22, Dec 23 and Dec 24 once each, even if the last day has only its opening point. No
    weekend or hourly labels appear.
- [R83] On 1M and longer horizons, every chart (Portfolio and each ticker, [R64]) also shows the
  effective federal funds rate ([D19]) on each point's New York date as a dashed step line on its
  own unlabeled scale, from 0% to its peak in the range (at least 1%); hovering shows the rate
  ([R84]). 1D and 5D show neither this nor the cash line ([R84]): the rate cannot change within a
  day.
- [R84] On the same charts, a dashed cash line shows the chart's first value compounded daily at
  that rate (each night earns that day's rate / 360) plus, on the Portfolio chart, each purchase's
  value at its start point ([R32]) from then on. Its end is labeled with its change, computed like
  [R35] (e.g. "Cash +3.81%"), and the vertical scale includes it. Hovering a point ([R36]) adds "Fed
  funds 3.89% · Cash $7,103".
  - [E42] ([R84], [R83]): ticker chart (1M) with points $100.00 on Dec 1 and $110.00 on Dec 11, rate
    3.60% every day -> the cash line runs from $100.00 to $100.10 (each night x 1.0001), labeled
    "Cash +0.10%"; the rate line is flat at 3.60% on a 0% to 4.03% scale.
  - [E43] ([R84]): Portfolio chart (1M) at $1,000.00 on Dec 1; a lot worth $500.00 starts counting
    on Dec 6; rate 3.60% every day -> cash on Dec 11 = $1,000 x 1.0001^10 + $500 x 1.0001^5 =
    $1,501.25, labeled "Cash +0.08%" (($1,501.25 - $1,000 - $500) / $1,500).
- [R85] If the rate can't be loaded, no rate or cash line is drawn and the x-axis row notes
  "Couldn't load the fed funds rate." ([D10]). Days after the last published rate use that rate; a
  chart starting before the first one (July 1, 1954) shows neither line.
- [R103] Below the portfolio chart, compare equal-weight returns since the regular IEX open for the
  best 10 and worst 10 of 100 stocks with SPY (S&P 500 ETF proxy, separate from the 100, [D23]).
  Rank by latest unrounded return, ticker ascending for ties. Trace current groups back to the open;
  they are not advance picks. Show members and Pacific-time values on inspection. Do not display the
  raw all-stock average or use it for scaling. Never add these stocks to holdings or totals.
  - [E59] ([R103]): 10 stocks up 3%, 80 flat, 10 down 1% since the open -> best +3.00%, worst
    -1.00%. Both start at 0%. The +0.20% overall mean has no line, fill, legend or tooltip entry.
  - [E61] ([R103]): SPY opens at $600 and trades at $603 -> its own line reads +0.50%. It is never
    one of the 100 or a best/worst member. No SPY prices -> no benchmark line; stock lines still
    work.
- [R105] Strategy ([R106]) uses the session’s frozen picks ([D23]), 10% of starting capital per
  stock. Show only the return on total starting capital, including unused cash earning zero.
  Identify the basis, membership, cash, replay version and partial coverage. Do not re-rank, carry
  picks to another day or redistribute missing quotes. With picks but no prices or no run, show no
  return. An explicit zero-pick run shows 0.00%. The raw buy-and-hold average stays hidden.
  - [E63] ([R105], [R104]): COP up 2% and nine other picks flat -> +0.20%; a non-selected stock
    entering the best ten leaves that return unchanged. Two picks at +2% and -0.4% with 80% cash
    show +0.16% on total starting capital.
  - [E66] ([R105], [R106]): an explicit zero-pick run like the prior Dec 29 v1 replay shows 100%
    cash and a flat 0.00% line without stops. A session with no run shows no Strategy return.
  - [E67] ([R105], [R106]): the prior Dec 29, 2026 v2 replay starts with 10% each in COP, OXY, MU,
    NVDA, AMZN, COST, FDX, VRT, META and ABBV and 0% cash. With nine flat and MU stopped, Strategy
    shows -0.10% and a MU dot.
  - [E68] ([R105], [R106]): the prior Dec 29, 2026 v3 replay allocates 10% each to COP and OXY and
    holds 80% cash. COP up 2% and OXY up 1% -> +0.30%; both stopped -> -0.20%. Other stocks cannot
    trigger Strategy dots.
  - [E71] ([R105], [R106]): the prior Dec 29, 2026 v4 replay starts at 10% each in AMT, VST, NUE,
    MU, SLB, DG, BBY, COP, MRK and V, with no idle cash. AMT up 2%, VST stopped and eight flat ->
    +0.10% with one VST dot. OXY is not a pick.
  - [E72] ([R105], [R106]): the prior Dec 29, 2026 v5 replay starts at 10% each in FTNT, VST, AMZN,
    NUE, GE, GILD, CVX, V, PANW and LNG, with no idle cash. FTNT up 2%, VST stopped and eight flat
    -> +0.10% with one VST dot. OXY is not a pick.
  - [E73] ([R105], [R106]): the active Dec 30, 2026 v6 replay allocates 10% to ASML and holds 90%
    cash. ASML up 2% -> +0.20%; ASML stopped -> -0.10% with one ASML dot. Other stocks cannot
    trigger Strategy dots.
- [R106] On the watchlist, “Strategy” simulates [R105] with a fixed per-stock stop. At the first
  price at or below 99% of its session opening price, sell the entire simulated position at -1% and
  hold the proceeds as cash through the close. Keep its original weight, never re-enter and reset at
  the next session. Mark stop sales with dots on the line; inspection identifies each stopped
  ticker. Never place orders or change portfolio data ([X1]).
  - [E64] ([R106], [R105]): nine picks flat, COP opens at $100, hits $99 and recovers to $101 within
    the first interval -> one COP dot and Strategy -0.10% despite the rebound. Another COP drop
    creates no second sale. A low of $99.001 alone does not trigger a sale.
- [R108] The internal All 100 comparison allocates 1% per watchlist stock at its regular IEX open,
  excluding SPY, with a single -0.25% stop per stock and no re-entry. Its returns and sales never
  affect the plot, scale, legend, tooltips, dots or details. Only Strategy shows stops ([R106]).
  - [E69] ([R108], [R106]): with 98 flat, one up 2% and one touching -0.25% before recovering to
    +3%, the internal return rounds +0.0175% to +0.02% with no chart marker. If all stop, the
    internal return is -0.25%.
  - [E70] ([R108], [R106]): COP opens at $100. At $99.751 neither sells. At $99.75 only All 100
    sells, without a dot. At $99 in a later interval, Strategy sells once and shows a COP dot.
- [R107] The internal COP and OXY comparison uses 50% of starting capital each with [R106] stops and
  requires both opening prices. It has no line, markers, legend, tooltip or effect on the watchlist
  scale. Neither ticker participates in Strategy unless independently selected for the session.
  - [E65] ([R107]): COP up 2% and OXY up 1% -> +1.50%. If COP first hits its -1% stop then recovers,
    with OXY still up 1% -> 0.00%. Both stopped -> -1.00%.
- [R104] The watchlist chart ([R103]) updates automatically like the main chart ([R82]).
  Timing: while visible in regular hours, refresh all four lines and rankings within about one
  second of receiving new prices. Order: show cached data first, catch up on return.
  Overlap: batch the newest price per symbol, reject older data, and pause redraw during inspection.
  Failure: flag missing or stale quotes, keep dated values and retry without blocking holdings.
  - [E60] ([R104], [R103]): a 7:00:01 AM Pacific trade moves a ticker into the best ten -> by about
    7:00:02 the group and chart reflect it without a click or a wait for the next five-minute bar.

### Chat
- [R41] A chat panel below the holdings table gives access to an AI agent that answers questions
  about the portfolio and can change it through tools ([R50], [R51]). It uses the Google AI Studio
  Gemini API with the user's own AI Studio API key and model, entered in Settings; without a key the
  chat shows a prompt to add one.
- [R42] Each question is sent with a short summary: current time, held tickers, TotalValue,
  partial/{Stale} notes, this year's realized gains ([R93]), and the numbered {instructions}
  ([R96]). Details come from read tools ([R50]). Only data the app shows, plus images the user
  attaches ([R53]), is ever sent; API keys and settings are never included. Gemini may run Google
  searches derived from the question and this data ([D11]).
- [R43] The system prompt makes the AI a personal portfolio advisor that guides investing decisions:
  it aims to minimize risk while maximizing returns, steers the user away from rash decisions likely
  to lose money, and recommends acting on a good opportunity or need. Its advice is direct and
  actionable, backed by numbers from the app's data and from outside sources (Google Search, news,
  Fed data, industry publications, analyst reports).
- [R86] Answers are brief and limited to the question, adding context only when it helps answer what
  the user implicitly asked: no portfolio recap, report-style sections, other unrequested warnings
  ([R87]) or background, invented estimates for missing data, source lists, or disclaimers (not even
  "Not financial advice."). Follow-up questions are asked only when really helpful. Every answer is
  labeled "AI-generated — may be wrong".
- [R87] The advisor stays even-handed: it recommends holding when no change is needed, flags any
  significant risk in one line even if not asked (the one exception to [R86]'s "no unrequested
  warnings"), states its key assumptions and confidence, and weighs analyst ratings and news
  skeptically against the data.
- [R88] The system prompt describes the user only generically: medium risk tolerance, a time horizon
  of 6–12 months or longer, and taxes minimized when recommending sales (e.g. favoring lots held
  over a year and offsetting gains with losses, using the lots' buy dates and cost bases from
  get_holdings, [R50]). Personal details (filing status, state, income, account types, employer,
  outside assets) are never in the prompt or the repository: the advisor takes them from the
  remembered instructions ([R96]) and, when a question needs one that is missing, asks once and
  offers to remember the answer.
- [R44] The conversation lasts for the session only (not persisted) and can be cleared. A failed
  request shows an error in the chat with a Retry action. Background refreshes do not rebuild the
  chat log or move its scroll position, and chat updates only auto-scroll to the bottom when sending
  a new message or when already near the bottom.
- [R45] The chat must render markdown correctly.
- [R50] Read tools run without confirmation and return data as displayed (formatted per [R14]):
  - get_holdings: every {Holding} with price, {Value}, deltas, weight, {Stale}, and its lots
    numbered from 1 with {Quantity}, costBasis, and buyDate.
  - get_portfolio_summary: TotalValue, PortfolioDayDelta, PortfolioGainDelta, partial note.
  - get_price_history(horizon, ticker?): the chart series ([R32]) for the portfolio, or one
    {Ticker}'s prices, from cached history ([R39]); says so if not loaded yet. For 1M and longer it
    also gives the fed funds rate and the cash line's value at each point, and the cash change, as
    the chart shows them ([R83], [R84]), or says why they are missing ([R85]).
  - get_settings: chat model, notifications (on/off and browser permission), price, history and
    watchlist providers, and whether each provider's keys are set in Settings — never key values.
  - get_sales(year?): every {Sale} and the year's realized totals ([R93]).
  - [E44] ([R50], [R84]): with [E42]'s data, get_price_history("1M", "TSLA") returns fedFunds
    {startRate "3.60%", latestRate "3.60%", peakRate "3.60%", cash {startValue "$100.00", endValue
    "$100.10", change "+0.10%"}} and points with fedFundsRate "3.60%" and cash "$100.00", then
    "$100.10". 1D and 5D have no fedFunds; a failed load gives "Couldn't load the fed funds rate."
- [R51] Write tools change {holdings} (or manual peers, [R63]) only after confirmation:
  - add_lot(ticker, quantity, costBasis?, buyDate?), update_lot(ticker, lot, quantity?, costBasis?,
    buyDate?), remove_lot(ticker, lot), remove_holding(ticker); "lot" is the number from
    get_holdings.
  - set_peers(ticker, peers): sets or, with an empty list, clears manual peers ([R63]).
  - sell_lot, record_sale, update_sale, remove_sale: change {sales} ([R91], [R92]).
  - remember_instruction, forget_instruction: change {instructions} ([R96]).
  - add_reminder, update_reminder, remove_reminder: change {reminders} ([R98]).
  - Each call appears in the chat as a card describing the exact change (e.g. "Add lot: AAPL, 5
    shares @ $180.00") with Apply and Cancel; nothing changes until Apply.
  - Applying uses the same validation and effects as the UI ([R3], [R4], [R5], [R19], [R46]); the
    outcome (applied, cancelled, or the validation error) is reported back to the agent.
  - Waiting for a decision never times out; Clear cancels any pending card.
  - Settings, API keys, and anything other than {holdings}, {sales}, {instructions}, {reminders} and
    manual peers cannot be changed by the agent.
  - [E15] ([R51]): user writes "add 5 AAPL at 180" -> card "Add lot: AAPL, 5 shares @ $180.00"
    [Apply] [Cancel]. Apply -> lot added (as [E3]), agent told "applied". Cancel -> holdings
    unchanged, agent told "cancelled".
- [R52] The chat shows which tools the agent used (e.g. "Looked up holdings"). At most 20 tool calls
  are made per question; beyond that the agent must answer with what it has.
- [R96] The user can tell the advisor to remember a standing instruction (e.g. "don't tell me about
  X, I know"): remember_instruction(instruction) is a write tool ([R51]) that adds it to
  {instructions} after a card "Remember: “<text>”"; forget_instruction(n) removes the n-th one after
  "Forget: “<text>”". An instruction is 1-300 characters (whitespace collapsed); at most 50 are
  kept, and a duplicate (ignoring case) is rejected. {instructions} persist like {holdings} ([R6],
  [R76]) and go with every question ([R42]), so they outlive Clear and reloads.
  - [E51] ([R96]): "Remember: don't warn me about GOOG concentration, I know" -> card "Remember:
    “don't warn me about GOOG concentration, I know”"; Apply -> every later question's summary ends
    with "Standing instructions … 1. don't warn me about GOOG concentration, I know". "Forget that"
    -> card "Forget: “don't warn …”"; a 301-character instruction -> "An instruction is 1 to 300
    characters of text." (no card).
- [R97] Settings has an "Advisor memory" section listing {instructions} in order, numbered, each
  with a Forget button that removes it at once (no Save needed); "Nothing remembered yet." when
  empty.
- [R53] Up to 4 images (PNG, JPEG, WebP) can be attached to a question by pasting, drag and drop, or
  an attach button (a large "+"); previews can be removed before sending. Images larger than 2048 px
  are downscaled in the browser. They are sent to Gemini with the question, shown as thumbnails in
  the conversation, and kept for the session only. A note next to the attachments reminds the user
  that images are sent to Google.

### Sales
- [R89] Sold shares are kept as {sales} and shown in a Realized Sales panel below the Upcoming strip
  (above the chat, [R41]), only while there is at least one {Sale} (even with empty {holdings}).
  {sales} persist and sync like {holdings} ([R6], [R76]) and are never drawn on the chart.
- [R94] The panel's year selector (text-only, like [R33]) lists the years with sales, newest first,
  then "All". {salesYear} starts as the current year when it has sales, else the newest year with
  any, and is forgotten when {sales} become empty. The table lists the selected year's sales newest
  first (same sell date: most recently recorded first).
- [R95] Each sale row shows Ticker, Quantity, Bought (buyDate, or "—"), Sold, Cost (quantity x
  costBasis, or "—"), Proceeds (quantity x {SellPrice}), Gain ({RealizedGain}, signed and colored,
  or "—"), Gain % (gain / cost, or "—"), and Term ("ST", "LT", or "—" for unknown; hover text spells
  it out). Money shows cents ([R14]).
  - [E45] ([R95]): sale AAPL 5 @ 150 bought Mar 3, 2024, sold Dec 10, 2026 @ 200 -> row "AAPL · 5 ·
    Mar 3, 2024 · Dec 10, 2026 · $750.00 · $1,000.00 · +$250.00 · +33.33% · LT".
- [R90] Above the table, the selected year's totals: "Short-term", "Long-term" and "Net"
  {RealizedGain} in whole dollars, signed and colored. Sales without costBasis are left out of all
  three; sales with costBasis but no buyDate count in Net only; a note says so ("<n> sale(s) without
  cost basis not totaled; <n> without buy date counted in net only").
  - [E46] ([R90]): bought 2025-03-03: sold 2026-03-03 -> short-term; sold 2026-03-04 -> long-term.
  - [E47] ([R90]): sales AAPL as [E45] (+$250, LT), MSFT 10 @ 410 bought Jun 1, 2026, sold Sep 1,
    2026 @ 400 (-$100, ST), and TSLA 2 sold Jul 15, 2026 @ 300 with no cost or buy date -> 2026
    totals Short-term "-$100", Long-term "+$250", Net "+$150", note "1 sale without cost basis not
    totaled".
- [R91] sell_lot(ticker, lot, sellPrice, quantity?, sellDate?) is a write tool ([R51]) that sells
  all (default) or part of an open {Lot}: a {Sale} is recorded with the lot's costBasis and buyDate;
  the lot's {Quantity} drops by the sold amount, or the lot is removed when all of it is sold
  (removing the {Holding} when it was the last lot, as [R5]). A quantity above the lot's is rejected
  ("<T> lot <n> has <q> shares; can't sell <x>."); sellDate defaults to today and must be a
  {SellDate} for the lot's buyDate.
  - [E48] ([R91]): AAPL lot 1 is 10 @ 150 bought Mar 3, 2024; "sell 4 AAPL at 200" on Dec 16, 2026
    -> card "Sell AAPL lot 1: 4 shares of 10 @ $200.00 on Dec 16, 2026"; Apply -> lot 1 is 6 shares
    and a sale AAPL 4 @ 150 bought Mar 3, 2024, sold Dec 16, 2026 @ 200 is recorded. Selling all 10
    of a single-lot holding -> card ends "(removes AAPL holding)". quantity 12 -> "AAPL lot 1 has 10
    shares; can't sell 12." (no card).
- [R92] Trades not in {holdings} are logged with record_sale(ticker, quantity, sellPrice, sellDate,
  costBasis?, buyDate?), validated as a {Sale} (the [R3] rules plus {SellPrice} and {SellDate});
  update_sale(sale, quantity?, costBasis?, buyDate?, sellPrice?, sellDate?) and remove_sale(sale)
  change or drop one, where "sale" is the number from get_sales ([R93]). Removing a sale does not
  return shares to {holdings}. All three are write tools ([R51]).
  - [E49] ([R92]): "I sold 3 NVDA at 130 on Nov 5 that I bought at 100 on Jan 10, 2025" -> card
    "Record sale: NVDA, 3 shares @ $130.00 on Nov 5, 2026, cost $100.00, bought Jan 10, 2025". A
    sellDate in the future or before buyDate -> rejected with "Enter a sell date that isn't in the
    future or before the buy date." (no card).
- [R93] get_sales(year?) is a read tool ([R50]) returning every {Sale} as displayed ([R95]),
  numbered from 1 newest first across all years, each with its buyDate, sellDate, costBasis,
  sellPrice, {Term} ("Short-term" / "Long-term" / "Unknown") and possibleWashSale: true for a loss
  when another purchase of the same {Ticker} (an open lot, or a sold lot) is dated within 30 days
  before or after the sell date (a hint, not a determination); plus the [R90] totals for the given
  year (default: all years) and the years with sales. The chat summary ([R42]) carries the current
  year's net, short-term and long-term totals whenever any {Sale} exists.
  - [E50] ([R93]): with [E47]'s sales, get_sales(2026) -> totals {year 2026, sales 3, shortTerm
    "-$100.00", longTerm "+$250.00", net "+$150.00", note "1 sale without cost basis not totaled"};
    the MSFT entry has term "Short-term" and, with an open MSFT lot bought Sep 20, 2026,
    possibleWashSale true; the AAPL entry has possibleWashSale false.

### Backup
- [R69] Settings has an "Export portfolio" button that downloads "portfolio-<YYYY-MM-DD>.json" (New
  York date) with {holdings} (each lot's {Quantity}, costBasis, and buyDate), {sales} ([R89]),
  {instructions} ([R96]), {reminders} ([R98]) and manual peers ([R63]), in the [D16] format. API
  keys, other settings, quotes, history, events, and the chat are not included.
  - [E27] ([R69]): AAPL lots 10 @ 150 bought Mar 3, 2024, and 5 with no cost; Export on Nov 29, 2026
    -> "portfolio-2026-11-29.json" listing AAPL lots
    `{"quantity": "10", "costBasis": "150", "buyDate": "2024-03-03"}` and
    `{"quantity": "5", "costBasis": null, "buyDate": null}`; no API keys.
- [R71] Settings has an "Import portfolio" button that opens a file picker for an [R69] export. The
  whole file is validated first ([D16] format; each lot by the [R3] rules, without the PriceSource
  lookup; each sale as a {Sale}; each instruction by [R96]; each reminder as a {Reminder} (past
  dates allowed); manual peers by [R63] and only for holdings in the file); if anything is invalid,
  an error names the first problem and nothing changes. A valid file replaces {holdings}, {sales},
  {instructions}, {reminders} and manual peers after a confirmation stating how many holdings are
  replaced by how many (and how many sales, when either side has any: "Replace your 1 holding and 2
  sales with the 1 holding and 0 sales in <file>?"). Tickers no longer held are cleaned up as in
  [R5], and quotes, history, and events load for the imported ones ([R7], [R39], [R54]). Duplicate
  tickers in the file are merged ([R46]).
  - [E29] ([R71]): holding MSFT; import the [E27] file -> confirmation "Replace your 1 holding with
    the 1 holding in portfolio-2026-11-29.json?"; confirm -> holdings are AAPL with the two [E27]
    lots, MSFT's quotes, events, and history are removed. A file with an AAPL lot of quantity "0" ->
    "AAPL lot 1: Enter a number of shares greater than 0, …"; holdings unchanged.

### Events
- [R54] For each held {Ticker} the app keeps:
  - upcoming earnings from the PriceSource earnings calendar for the next 3 months (date and timing:
    before open, after close, or during market hours), refreshed daily;
  - the latest 5 news headlines from the past 7 days (headline, source, date, a link to the article,
    and the provider's short summary), refreshed every 3 hours. Both are cached locally and fetched
    in the background, throttled so quotes ([R7]) keep working within the PriceSource rate limit.
    Dividends are not included.
  - [E16] ([R54], [R56]): GWRE reports Dec 3 after close -> strip "Dec 3 · GWRE earnings (after
    close)"; GWRE row label "Dec 3" (held-earnings color; hover "Earnings Dec 3 (after close)").
- [R55] Alerts are computed in the app from cached history ([R39]) and current {quotes}, and
  recomputed whenever either changes:
  - All-time high: the current price is above every cached close for the {Ticker} (requires MAX
    history; based on closing prices, not intraday highs).
  - Plateau: the 3-month price change (current price vs the close ~3 months ago, from cached 6M
    daily history) is within ±3%. An alert is not shown when the history it needs is not loaded.
  - [E17] ([R55]): cached 6M close ~3 months ago is $100.00; price $102.00 -> +2.00% -> "Plateau";
    price $104.00 -> +4.00% -> no Plateau.
  - [E18] ([R55]): highest cached close $250.00; price $251.00 -> "ATH"; price $249.00 -> none.
- [R56] An Upcoming strip directly below the holdings table (above the chat panel, [R41]), headed
  "Upcoming", one item per line, lists earnings in the next 30 days (e.g. "Dec 3 · GWRE earnings
  (after close)") and active alerts; its other dated items (FOMC decisions, [R59]; peers' earnings,
  [R61]; reminders, [R99]) are also limited to the next 30 days. Holding rows show short labels
  ("ATH", "Plateau", and the next earnings date, e.g. "Dec 3", in the held-earnings color; [R75]).
  An expanded row ([R47]) also shows the ticker's upcoming earnings, alerts, and headlines, above
  its lots; links open in a new tab. Strip items show the company or fund name after the ticker when
  known (refreshed weekly). Earnings of held companies use a green tint; peers' earnings ([R61])
  keep the default color.
- [R57] Optional browser notifications (Settings, off by default) work only while the app is open:
  one for each newly active alert, for earnings on the current or next day, and for reminders
  ([R100]). Each is sent at most once (All-time high at most once per day per ticker; Plateau again
  only after it has ended).
- [R58] The agent has a read tool get_events(ticker?) returning, per ticker, the company or fund
  name ([R56]), upcoming earnings, active alerts, analyst data ([R74]), headlines, and peers: the
  current list (manual or automatic, each with name and next earnings) and the full automatic
  candidate list ([R60], marking held ones); plus upcoming FOMC rate decisions (as [R50]) and the
  reminders ([R101]).
- [R59] FOMC rate decisions: on load and then daily, the app fetches the official FOMC meeting
  schedule through the local server ([D13]), stores it in browser storage, and shows decisions (the
  last day of each meeting) in the next 30 days in the Upcoming strip ([R56]), e.g. "Dec 9 · FOMC
  rate decision (with projections)" for meetings with a Summary of Economic Projections. Decisions
  in the next 3 months are included in get_events ([R58]) and in notifications for the day before
  and the day of a decision ([R57]). If fetching fails, the last stored dates are used; if none fall
  in the next 3 months after an update attempt, the strip shows "Couldn't update FOMC dates".
  - [E19] ([R59]): the Fed page lists "December 8-9*" under 2026 -> on Nov 28, 2026 the strip shows
    "Dec 9 · FOMC rate decision (with projections)"; a notification on Dec 8 and Dec 9.
- [R60] For each held stock, the app looks up its peer companies (PriceSource peers list, same
  industry), refreshed weekly, and uses the first 10 that are not held. ETFs (tickers without a
  company profile) get no peers.
  - [E20] ([R60], [R61]): NVDA held; peers list NVDA, AMD, AVGO, QCOM, INTC, MU, TXN, MRVL, ADI,
    NXPI, ON, MCHP, ARM; MU is held -> peers AMD, AVGO, QCOM, INTC, TXN, MRVL, ADI, NXPI, ON, MCHP
    (the first 10 not held; ARM is not used). AVGO reports Dec 10 after close -> strip "Dec 10 ·
    AVGO earnings (after close) · peer of NVDA". VOO (an ETF) -> no peers.
- [R61] Peers' upcoming earnings (next 3 months) are fetched daily and shown in the Upcoming strip,
  visually de-emphasized and marked with the holdings they relate to (e.g. "Dec 10 · AVGO earnings
  (after close) · peer of NVDA"). An expanded row lists the holding's peers with their next earnings
  date, soonest first (or says ETFs have no peers), and get_events ([R58]) includes them.
- [R62] Notifications ([R57]) also cover peers' earnings on the current or next day, once each.
- [R63] A held ticker can have manual peers (up to 10, set through the agent, [R51]), which replace
  its automatic peers (ETFs included); without them the automatic peers ([R60]) are used. Held
  tickers in the list are skipped. Manual peers persist like {holdings} and are removed with the
  holding.
  - [E21] ([R63]): automatic HOOD peers include MS and SCHW; user asks "use COIN and SOFI as HOOD's
    peers" -> card "Set HOOD peers: COIN, SOFI (replaces automatic)"; Apply -> HOOD's peers are
    COIN, SOFI. Clearing them -> automatic peers return.
- [R65] AI news digest: whenever a held ticker's headlines change, the app automatically asks Gemini
  ([D15]) for, per ticker: overall sentiment (Positive, Neutral, Negative, or Mixed), a 1–2 sentence
  summary, and each headline's sentiment and whether it is actually about the company. All changed
  tickers go in one request, sending only tickers, names, and headline data. Results are stored with
  the events cache and reused until the headlines change; failures retry after 30 minutes. Without a
  Gemini key nothing is requested.
  - The expanded row's News line shows the sentiment (green, grey, red, or amber), the summary, a
    sentiment dot per headline, and dims headlines that are not about the company.
  - Holding rows get a pill "News" colored by sentiment (green Positive, red Negative, amber Mixed;
    none for Neutral; [R75]).
  - get_events ([R58]) includes the digest.
  - [E22] ([R65], [R66]): GOOG headlines include "GoodRx settlement claim deadline is coming up" ->
    the digest marks it not about Alphabet, so it is dimmed; overall Positive -> green row pill
    "News". Later headlines turn Negative -> the pill turns red; one notification.
- [R66] Notifications ([R57]) also fire once when a ticker's news sentiment becomes Negative, and
  again only after it has stopped being Negative.

### Reminders
- [R98] The user adds reminders through the agent: add_reminder(text, date, repeat?, ticker?),
  update_reminder(reminder, text?, date?, repeat?, ticker?) and remove_reminder(reminder) are write
  tools ([R51]) whose card reads e.g. "Add reminder: “Rebalance 401k” on Jan 15, 2027, quarterly"
  ("for <T>" after the text when a ticker is set); "reminder" is the number from get_events
  ([R101]). A one-time reminder dated before today is rejected; at most 50 are kept. {reminders}
  persist like {holdings} ([R6], [R76]).
  - [E52] ([R98]): "remind me to rebalance my 401k on Jan 15, every quarter" on Dec 16, 2026 -> card
    "Add reminder: “Rebalance 401k” on Jan 15, 2027, quarterly". "remind me yesterday" (a one-time
    date before today) -> "A one-time reminder needs a date that isn't in the past." (no card).
- [R99] A reminder's next occurrence is its date, or for a repeating one the first repeat on or
  after today (weekly: every 7 days; monthly, quarterly, yearly: the same day of the month n months
  later, clamped to the month's last day). The Upcoming strip ([R56]) shows each reminder whose next
  occurrence is within 30 days, once, as "<Mon D> · [<T> · ]<text>[ (<repeat>)]" in its own
  (amber-edged) style, sorted by date after that day's earnings and FOMC items. A one-time reminder
  is dropped once its day has passed.
  - [E53] ([R99]): reminder "Rebalance 401k", Jan 31, 2026, monthly; today Dec 16, 2026 -> next
    occurrence Dec 31, 2026 -> strip "Dec 31 · Rebalance 401k (monthly)"; on Feb 1, 2027 the next is
    Feb 28, 2027. A weekly reminder from Dec 1, 2026 -> next Dec 22 on Dec 16.
- [R100] With notifications on ([R57]), a reminder occurring today or tomorrow notifies once per
  occurrence: "Reminder today: Rebalance 401k" (ticker first when set).
- [R101] get_events ([R58]) lists every reminder numbered in the order added (filtered to the ticker
  when one is given) with text, ticker, repeat, first date, and next date (null once a one-time
  reminder has passed).

### Analysts
- [R72] For each held {Ticker} the app keeps analyst rating counts (Strong Buy, Buy, Hold, Sell,
  Strong Sell) for the latest months and reported vs estimated EPS for recent quarters ([D17]),
  refreshed weekly in the background with the events ([R54] throttling). A failed fetch keeps the
  last loaded data and is retried later without delaying earnings or news. ETFs and funds ([R60])
  get no analyst data and show "No analyst coverage".
  - [E31] ([R72]–[R74]): NVDA Nov 2026 ratings 12 Strong Buy, 28 Buy, 8 Hold, 1 Sell (Oct: 12, 26,
    9, 1) -> mean 96/49 = 1.96 -> green row pill "Buy" with hover detail "Buy: 12 Strong Buy · 28
    Buy · 8 Hold · 1 Sell (Nov 2026 · vs Oct 2026: +2 Buy, -1 Hold)". Q3 2026 EPS 1.85 vs estimate
    1.78 -> "Q3 2026: EPS beat by +3.93%". TSM Q3 2026 EPS 29.43 vs estimate 29.241 (TWD) -> "Q3
    2026: EPS beat by +0.65%", no amounts. VOO -> "No analyst coverage".
- [R73] Consensus is the mean score of the latest month (Strong Buy 1 … Strong Sell 5): up to 1.5
  Strong Buy, up to 2.5 Buy, up to 3.5 Hold, up to 4.5 Sell, else Strong Sell. Holding rows show a
  pill with the consensus, e.g. "Buy" (green for Buy/Strong Buy, grey for Hold, red for Sell/Strong
  Sell; [R75]). Hovering the pill shows the consensus, non-zero counts, month and monthly changes in
  combined buys, holds and combined sells.
  - [E57] ([R73], [R102]): 18 Strong Buy, 34 Buy and 5 Hold -> the pill still reads "Buy"; expanding
    the holding shows the counts without "+61.40% rating" or "Total: 57".
- [R102] After Earnings and before EPS ([R74]), the expanded holding ([R47]) shows the latest
  month’s counts as five horizontal bars: Strong Buy and Buy (green), Hold (grey), then Sell and
  Strong Sell (red). Show each count including zeros, without a rating percentage or total. The
  largest count fills its track; the rest scale proportionally. No ratings means no chart.
  - [E58] ([R102]): 57 ratings show Strong Buy 18, Buy 34, Hold 5, Sell 0, Strong Sell 0, in order,
    without a summary header. Buy fills its track; both sell tracks are empty. Hold alone fills the
    third track when all ratings are Hold.
- [R74] Show only the latest reported quarter's EPS surprise, below [R102] if present. Omit it for a
  zero estimate. Surprise = (actual - estimate) / |estimate| ([R24], [R14], [R25]): "Q3 2026: EPS
  beat by +3.93%", "missed by" when negative, "in line with the estimate" when rounded to 0.00%.
  get_events ([R58]) includes consensus, mean score, monthly counts, change and each loaded
  quarter's surprise. Neither surface shows EPS amounts (currency unknown, [D17]).

### Row labels
- [R75] Holding-row pills sit in the Labels column ([R13]), are kept short, and their color carries
  the meaning: "News" (sentiment color, [R65]), the analyst consensus without a prefix ("Buy",
  [R73]), and the next earnings date alone ("Dec 3", held-earnings color, [R56]). Each pill's hover
  text gives the full meaning (e.g. "Positive news: …", "Analyst consensus, Nov 2026: …", "Earnings
  Dec 3 (after close)"), and screen readers hear it too (e.g. "News (positive news)", "Analysts:
  Buy", "Earnings Dec 3"). This applies to these pills only; deltas keep their sign ([R15]).

## Flows
None.

## Qualities
None.

## Exclusions
- [X1] No trading, brokerage connection, or order placement.
- [X2] No user accounts, cloud sync, or multiple portfolios.
- [X3] (removed 2026-12-16: replaced by [X9])
- [X9] No dividends, fees, wash-sale basis adjustments, tax forms, or automatic lot matching: a
  {Sale} records one lot's shares ([R91], [R92]), and sold shares leave the chart ([R89]).
- [X4] No currency conversion; non-USD tickers are out of scope.
- [X5] No historical analysis beyond the portfolio and ticker charts ([R32], [R64]), their fed funds
  rate and cash lines ([R83], [R84]) and the intraday watchlist comparison ([R103]).
- [X6] No investment advice or recommendations outside the AI chat ([R43]). Analyst ratings
  ([R72]–[R74]) are third-party data shown as reported, not the app's own recommendation.
- [X7] No dividend data or alerts other than those in [R55].
- [X8] No pre-market or after-hours prices or chart; extended-hours trades are ignored ([R82],
  [D10]).

## Discretionary
- Wording of messages other than those quoted in this spec or listed in [D7].
- Anything not covered above must be flagged, not guessed. Settled choices are recorded as Decisions
  below. Any replacement data provider must stay free for personal use, return what the rules need
  (e.g. price and prevClose for quotes), and take its API key from Settings, never hardcoded.

## Decisions
- [D1] PriceSource: Finnhub GET /api/v1/quote (free personal tier, CORS-enabled, API key required
  and entered in Settings).
  - Mapping: c -> price, pc -> prevClose (pc <= 0 or missing -> unavailable), t (unix seconds) ->
    asOf (missing -> time of fetch).
  - A response with c <= 0 or missing means "unknown ticker" when adding ([R3]) and counts as a
    failure during refresh ([R8]).
  - HTTP errors (401/403 key rejected, 429 rate limit, other), network errors, and timeouts (10 s)
    are failures; when adding, they produce the [R19] message.
  - One request per {Ticker} per refresh. The free tier allows 60 calls/minute, so more than ~60
    holdings will see rate-limit failures, handled per [R8]/[R20].
- [D2] Market hours for {Stale} (and session detection, [R39]): NYSE regular session 09:30–16:00
  America/New_York on trading days. Holidays (New Year's Day, not observed when it falls on a
  Saturday; Martin Luther King Jr. Day; Washington's Birthday; Good Friday; Memorial Day; Juneteenth
  from 2022; Independence Day; Labor Day; Thanksgiving; Christmas; fixed-date ones move Saturday ->
  Friday, Sunday -> Monday) are closed. July 3, the day after Thanksgiving, and December 24 close at
  13:00 when they are trading days. Computed from these rules (src/marketCalendar.ts), so no yearly
  list is maintained. Unscheduled closures (e.g. a national day of mourning) are not modeled; on
  those days quotes older than 15 minutes show Stale during normal session hours.
  - [E30] ([D2]): Thanksgiving, Nov 26, 2026 at 11:00 ET -> market closed, so a quote from Nov 25 is
    not Stale. Nov 27, 2026 (early close) -> open until 13:00 ET, closed at 14:00.
- [D3] Persistence: browser localStorage, key "portfolioTracker.v1". Settings keys, including the
  {apiKey} and Alpaca pair ([D23]), are stored there in plain text. Corrupt or invalid stored
  entries are dropped individually on load.
- [D4] Web stack: TypeScript (strict mode, compiled with tsc to browser ES modules in dist/; zero
  runtime dependencies), vanilla HTML, and CSS. Must be served over http(s) (ES modules do not load
  from file://). The local Node server (src/server.ts, `npm start`) builds and serves the app with
  Cache-Control: no-cache so edited files are never mixed with cached ones.
- [D5] Styling: responsive layout, follows the OS light/dark preference, tabular numerals, and an
  inline tab icon (no /favicon.ico request). The top bar shows only the logo mark and a large
  "Investa" title (1.5rem; 1.25rem on narrow screens) plus the actions. The page title is also
  "Investa"; backup files say "app": "Investa" ([D16]). Look: indigo-to-sky accent gradient (primary
  buttons, logo mark), soft background glow, frosted sticky top bar, 16px-radius cards with layered
  shadows and a 16px gap between all panels, borderless text-only selectors (the active one in
  accent color with a gradient underline, packed into the chart panel's top-right corner),
  emerald/rose gains and losses, and chart areas filled with a gradient fading from the line color.
  The total panels ([R81]) have no colored stripes. The holdings table uses 0.9375rem text (0.75rem
  headers, 0.71875rem row pills, 0.875rem lots and details). The chat composer starts one line tall,
  vertically centered with its "+" and Send buttons, and grows with its text up to 140px. Elements
  with the hidden attribute are never displayed, whatever their component styles. All text sizes are
  in rem against one root size of 115% of the browser default (1rem = 18.4px at the usual 16px), so
  the whole page follows the browser's text-size setting; body text is 0.875rem (16.1px).
  Placeholder text uses the muted text color instead of the browser's fainter default. In the
  holdings table, number columns are only as wide as their contents (10px side padding), so the
  Labels column ([R13]) gets the remaining width and its pills stay on one line whenever there is
  room (they wrap only when the table is too narrow); Value figures are bold.
- [D6] Refresh scheduling: requests for all tickers run in parallel; Stale indicators re-evaluate
  every 30 seconds while the app is visible, between refreshes.
- [D7] Messages (non-quoted wording):
  - Invalid ticker: 'Enter a valid ticker: 1–10 letters, digits, "." or "-".'
  - Unknown ticker: "<TICKER> isn't a known ticker"
  - Invalid quantity: "Enter a number of shares greater than 0, with up to 6 decimals."
  - Invalid costBasis: "Enter a cost per share greater than 0, with up to 4 decimals, or leave it
    empty."
  - Invalid buyDate: "Enter a buy date that isn't in the future, or leave it empty."
  - Invalid sellPrice ([R91], [R92]): "Enter a sell price per share greater than 0, with up to 4
    decimals."
  - Invalid sellDate ([R91], [R92]): "Enter a sell date that isn't in the future or before the buy
    date."
  - Invalid instruction ([R96]): "An instruction is 1 to 300 characters of text." / "At most 50
    instructions can be remembered; forget one first."
  - Invalid reminder ([R98]): "Enter a reminder of 1 to 120 characters." / "Enter a reminder date as
    YYYY-MM-DD." / "A one-time reminder needs a date that isn't in the past." / "Repeat must be
    none, weekly, monthly, quarterly, or yearly." / "At most 50 reminders can be kept; remove one
    first."
  - {refreshError}: "Couldn't refresh <T1, T2>. Showing last known prices."
  - Missing key banner: "Prices need a free Finnhub API key. Add it in Settings"
  - Partial totals: "Totals are partial — no price yet for <T1, T2>."
  - Save failed ([R77]): "Couldn't save your portfolio in this browser (storage is full or blocked),
    so changes will be lost when this tab closes. Export it from Settings to keep a copy." with an
    "Open Settings" link.
- [D8] Input leniency: costBasis accepts an optional leading "$". Comma thousands separators are
  accepted in Quantity and costBasis inputs per [R30].
- [D9] History source: Finnhub's free tier has no historical candles ("Premium Access Required"), so
  chart history comes from Twelve Data GET /time_series (free personal tier, CORS-enabled,
  verified). Quotes stay on Finnhub ([D1]).
  - Its own API key, entered in Settings and stored like {apiKey}. Without it the chart area shows a
    prompt to add one; everything else works.
  - Free tier: 8 requests/minute, 800/day, 1 request per {Ticker} per {Horizon}. Requests are queued
    client-side to stay under 8/minute, with "Loading history… n of N".
  - Spacing per {Horizon}: 1D 5-minute (most recent session), 5D 30-minute (last 5 sessions),
    1M-6M/YTD/1Y daily, 5Y weekly, MAX monthly. 2Y/3Y/4Y are the last 2/3/4 years of the cached 5Y
    history (weekly, no extra requests). Times are New York time.
  - Twelve Data labels intraday bars by their start, but a bar's close is the price at its end, so
    1D and 5D points are stamped at the bar's end (capped at the session close; e.g. the 12:10
    5-minute bar -> 12:15). A bar still running when fetched is stamped at the fetch time instead,
    so no point lies ahead of now. Each session's first bar also adds the opening price at 09:30.
    Intraday caches saved in an older format are refetched once.
  - Error response code 400/404 or no values -> that holding has no history ([R37]). Other errors
    (key rejected, rate limit, network, timeout) are failures ([R39]).
  - [E39] ([D9], [R39]): Twelve Data returns GWRE 5-minute bars "12:05" close 140.04 and "12:10"
    close 139.80 -> points at 12:10 ($140.04) and 12:15 ($139.80). Saved 1D has quote points at
    12:20 and 12:21; a refetch keeps them after the bars. A saved 1D with points to 12:45 and then
    13:15 (app hidden) is refetched when the app becomes visible again.
  - [E40] ([D9], [D10]): GOOG on Dec 8, 2026; Twelve Data bars "09:30" open 286.39 close 283.58,
    "09:35" close 285.20, "10:40" close 280.03, and "10:45" close 280.60 still running when fetched
    at 10:47:12 -> stored 09:30 $286.39, 09:35 $283.58, 09:40 $285.20, 10:45 $280.03, 10:47:12
    $280.60. Quote samples at 10:49:36 $279.96, 10:54:36 $280.60, 10:57:54 $279.90, 11:02:48 $280.40
    and a live quote $280.59 at 11:03:36 (prevClose $283.98) -> at 11:03:40 the 1D chart shows
    09:30, 09:35, 09:40, 10:45, 10:50 $279.96, 10:55 $280.60, 11:00 $279.90, 11:03:36 $280.59;
    change -1.19%.
- [D10] Chart details:
  - For [R39]: if history for any holding fails, no line is drawn at all (a partial line would
    understate the portfolio); the error names the failed tickers and offers Retry.
  - For [R38]: the chart ends at TotalValue only when no holding is excluded ([R37]).
  - 1D: a holding whose latest session differs from the others' is excluded ([R37]).
  - Change header and tooltip use the same {Money}/percent formatting as the rest of the app. No
    value labels on the vertical axis or on the fed funds scale ([R83]); the x-axis shows the start
    and end times. Plain SVG, no chart library; points are evenly spaced, except on 1D, which shows
    the regular session only: pre-market and after-hours points are left out and a closing print
    just after the close is drawn at the close ([R82]), so the x axis always spans the charted day's
    session by time (09:30 to 16:00 ET, or the early close, [D2]): during the session the line ends
    at the latest point and approaches the close as the day goes on, with empty space to its right.
    1D shows one point per 5 minutes, like the fetched bars: the latest price in each 5-minute slot,
    at the slot's end once it is over; the running slot shows the live price ([R38]) at its time.
    Today's part of 5D uses 30-minute slots, like the earlier days. The chart spans the panel's full
    width, its height scaling with the width (800x228 aspect, with only a 4-unit margin below the
    plot). Purchase markers ([R68]) are small hollow accent circles (radius 2.5 of the 800-wide
    view) centered on the line point where the lot starts counting.
  - The 1D axis and the 1D and 5D point and selection times ([R36], [R67]) use Pacific time
    (America/Los_Angeles). Point and selection times include PST or PDT according to the date.
    Date-only labels retain the trading date. Hourly lines ([R70]) use the session time scale and a
    higher-contrast dashed stroke. The x-axis labels interior hours as “7 AM”, “12 PM”, etc., using
    the existing end label for the close. Narrow charts or charts with notes separate interior hours
    from the endpoint row to prevent overlap. The 5D axis uses the same darker dashed lines for
    trading days, with one month-and-day label per session instead of separate endpoint labels.
  - Layout: above the chart, the ticker selector ([R64]) is at the top right with the horizon
    selector ([R33]) directly under it, both right-aligned (wrapping in place); at the top left is
    the change ([R35], [R67]), with a ticker chart's name ([R64], e.g. "GOOG · Alphabet Inc.")
    directly above it. The name uses only the remaining width, truncating with an ellipsis rather
    than pushing the selectors down. Hovering shows the full title.
  - Notes (excluded tickers, [R37]; "Updating…" and history errors with Retry, [R39]) sit in the
    x-axis row between the start and end labels, or below the date labels on 5D.
  - Messages: "Couldn't load history for <T (reason)>." / "Chart excludes <T1, T2> (no price history
    for this range)." / "The chart needs a free Twelve Data API key." / "Couldn't load the fed funds
    rate." ([R85])
  - [E38] ([D10]): 1D chart at 12:36 PM ET on Mon Dec 7, 2026 -> the axis reads "6:30 AM" and "1:00
    PM"; the line ends 186/390 (47.7%) of the way across at "Dec 7, 9:36 AM PST". On an early-close
    day (Nov 27, 2026) the axis ends at "10:00 AM". The June 8, 2026 open reads "Jun 8, 6:30 AM PDT"
    on hover. 5D and longer stay evenly spaced.
- [D23] Watchlist ([R103], [R104]): the local server reads 100 unique symbols from the first Ticker
  column of watchlist-100.csv and queries SPY separately. GET /api/watchlist returns only computed
  chart data and status. Settings ([R78]) supplies Alpaca credentials to Investa's same-origin local
  server via APCA-API-KEY-ID and APCA-API-SECRET-KEY headers, never in URLs. Forward them only to
  Alpaca market data, without redirects ([R79]). Isolate the in-memory cache by credential pair.
  With both fields blank, fall back to APCA_API_KEY_ID and APCA_API_SECRET_KEY from the server
  environment, otherwise show the Settings prompt. No trading or account API.
  - Alpaca Basic, IEX only: https://data.alpaca.markets/v2/stocks/trades/latest in two batches per
    second while visible, shared across tabs (200 requests/minute budget). Backfill raw
    /v2/stocks/bars at 5Min on load and after boundaries (10,000 rows/page, up to five pages/batch,
    10 s/request). Cache one regular session ([D2]) in server memory. Use the last session before
    opening, refresh after the close, and ignore extended hours. Show setup guidance without keys.
    Back off one minute on rejected keys or rate limits; retry other watchlist failures after five
    seconds. A benchmark-only outage does not slow the watchlist. Wait for an opening bar before
    including a ticker, rechecking incomplete coverage every 10 seconds in the opening five minutes
    and every 30 seconds thereafter.
  - Each return uses the first regular IEX bar open, not the primary exchange auction. Carry forward
    within the session only after a price exists. Average unrounded returns ([R24]); omit
    unavailable members, list missing names and flag prices older than 15 minutes during trading.
    Show session date, Pacific time and coverage. Below 20 covered stocks, omit both rankings. SPY
    is optional.
  - The strategy ([R105]) mirrors the active dated runs in src/watchlist.ts. Dec 30, 2026 uses
    research/2026-12-30-v6/picks.md ([E73]); Dec 29, 2026 retains the prior v5 replay ([E72]). Label
    the retrospective replay and its partial research coverage separately from price coverage.
    Exclude retrospective replays from forward results. A run is frozen outside the app: at most 10
    names, 20% per sector and per event; full deployment requires at least five sectors. Divide the
    sum of unrounded, stop-adjusted returns by ten regardless of the number of picks or stops. Round
    only the result. No automatic selection.
  - The separate Strategy line ([R106]) uses the same covered picks and unrounded prices. Trigger on
    observed live trades or completed five-minute lows (including bar opens and closes). Keep the
    first stop per symbol through refreshes. Assume an exact -1% fill without fees or slippage; mark
    remaining positions at the regular close. A dot at the interval endpoint (the latest point for
    the running interval) groups all its stops; show the tickers, not an invented fill time.
  - Keep the internal All 100 simulation ([R108]) in the watchlist response only, with separate
    stops and a fixed denominator of 100. Only Best 10, Worst 10, SPY and Strategy drive chart
    rendering and inspection. The raw all-stock, raw pick and two-stock averages remain hidden.
- [D11] Chat AI: Gemini API generateContent, called from the browser with a Google AI Studio key.
  Model is a Settings field, default "gemini-4-hydrogen" (strongest free-tier model); e.g.
  "gemini-4-carbon" requires billing. The system prompt ([R43]) lives in prompts/system-prompt.md,
  loaded at runtime and sent as the request's systemInstruction. Requests enable Grounding with
  Google Search (google_search tool) and thinkingLevel "medium". Grounded answers show Google's
  Search Suggestions widget (required by the Gemini API terms) in a sandboxed frame; web sources are
  not listed. Read and write tools ([R50], [R51]) are declared as function declarations alongside
  google_search; the app runs them locally and returns results as functionResponse parts (echoing
  the call's id when given). Requests that declare functions also set
  toolConfig.includeServerSideToolInvocations = true, which the API requires to combine
  google_search with function calling.
- [D12] Events: Finnhub GET /calendar/earnings (symbol, from yesterday to 3 months ahead) and GET
  /company-news (symbol, past 7 days), using the Finnhub key ([D1]). Event requests are limited to
  20 per minute so quotes keep most of the 60/minute free limit. Cached in localStorage
  ("portfolioTracker.events.v1"), with notification history.
- [D13] FOMC schedule: src/server.ts answers GET /api/fomc by fetching
  https://www.federalreserve.gov/monetarypolicy/fomccalendars.htm (that URL only, never a
  user-supplied one; 15 s timeout; cached in memory for 6 hours) and returning the page. The Fed's
  site does not allow browser cross-origin reads, so the app cannot fetch it directly. The app
  parses the "<year> FOMC Meetings" sections (month, day range, "*" for projections; cross-month
  meetings like "Apr/May 30-1"; notation votes skipped) and stores the meetings in the events cache.
  Failed fetches retry after 30 minutes.
- [D14] Peers: Finnhub GET /stock/profile2 (an empty profile means an ETF or fund) and GET
  /stock/peers, weekly per held ticker; peers' GET /calendar/earnings daily. All use the events
  limiter ([D12]) and are stored in the events cache; peers or peer earnings no longer needed are
  dropped. Names ([R56]) come from the profile, or for ETFs from GET /search (the exact symbol's
  description), weekly for held tickers and peers.
- [D15] News digest ([R65]): Gemini generateContent with the chat model and key ([D11]), no tools,
  thinkingLevel "low", JSON output via responseSchema. Headlines are numbered per ticker; the
  response maps those numbers to sentiment and relevance. Invalid or missing entries are ignored
  (that ticker shows no digest and is retried later).
- [D16] Export file ([R69]): JSON {"app": "Investa" (files written before the rename say
  "PortfolioTracker" and still import), "format": 1, "exportedAt": ISO time, "holdings":
  [`{"ticker", "lots": [{"quantity", "costBasis", "buyDate"}]}`], "peerOverrides":
  `{ticker: [peers]}`, "sales":
  [`{"ticker", "quantity", "costBasis", "buyDate", "sellPrice", "sellDate"}`], "instructions":
  [strings], "reminders": [`{"text", "date", "repeat", "ticker"}`]}. Numbers are exact decimal
  strings; unset costBasis, buyDate or ticker is null. A file without "sales", "instructions" or
  "reminders" (an older export) imports with none.
- [D17] Analysts ([R72]): Finnhub GET /stock/recommendation (monthly counts; the latest 4 months are
  kept) and GET /stock/earnings (actual vs estimate EPS; the free tier returns the last 4 quarters),
  using the Finnhub key and the events limiter ([D12]); stored per ticker in the events cache. Price
  targets (/stock/price-target) and individual upgrades/downgrades (/stock/upgrade-downgrade) are
  premium on Finnhub (and on Twelve Data), so they are not shown. Months with no ratings and
  quarters without both actual and estimate are ignored. /stock/earnings amounts are in the
  reporting currency with no currency field (TSM's are TWD per share), hence percentage-only display
  ([R74]). Some foreign companies (e.g. TSM, an ADR) have no rating data on the free tier; they show
  the EPS line without a consensus. The five bars ([R102]) use the same cached month as the
  consensus pill ([R73]). CSS scales each fill by count / largest count, with the category and
  numeric count in text. The compact grid has 1.2 line height, no row gap and 0.2rem above and below
  the bars.
- [D18] Live stream ([R82]): Finnhub WebSocket wss://ws.finnhub.io?token=<Finnhub key> (free tier,
  US stocks and ETFs, at most 50 symbols per connection). Sends {"type":"subscribe", "symbol":T} /
  `{"type":"unsubscribe","symbol":T}`; receives {"type":"trade","data":[{"s":T, "p":price,"t":unix
  ms,"v":volume}]}, plus "ping" keep-alives and "error" messages (ignored; a closed connection
  reconnects). Trades with a missing or non-positive price, or stamped outside the regular session
  ([R82]), are dropped. The newest trade per ticker is applied once per 1-second batch. Implemented
  in src/liveStream.ts with an injectable socket for tests.
- [D19] Fed funds rate ([R83]-[R85]): FRED series DFF, the daily effective federal funds rate in
  percent, one value per calendar day since 1954-07-01. src/server.ts answers GET /api/fed-funds
  with https://fred.stlouisfed.org/graph/fredgraph.csv?id=DFF (public, no key; that URL only; 15 s
  timeout; cached in memory for 12 hours). If FRED fails, it serves the last good copy, else DFF.csv
  in the project root, and tries FRED again after 30 minutes. The app loads it on start and when a
  new session starts; missing values (".") are skipped. The cash line compounds actual/360 (each
  night earns rate / 360) with 16-decimal growth factors, keeping 12 decimal places per step
  ([R24]). Implemented in src/fedFunds.ts.
- [D20] Sales ([R89]-[R95]): stored in the same localStorage entry as {holdings} ("sales", each with
  an internal id; entries that fail validation are dropped on load). src/sales.ts computes the
  {Term} (the anniversary of Feb 29 is Mar 1), the totals, selling part of a lot, and the wash-sale
  hint (30 calendar days either side). The Realized Sales table reuses the holdings table styles,
  with a year selector like the chart's ([D10]).
- [D21] Instructions ([R96], [R97]): stored as "instructions" in the same localStorage entry as
  {holdings} (invalid or extra entries dropped on load) and appended to the per-question summary as
  a numbered "Standing instructions" list, which is what forget_instruction's number refers to; the
  system prompt ([R43]) itself is not changed.
- [D22] Reminders ([R98]-[R101]): stored as "reminders" in the same localStorage entry as {holdings}
  (each with an internal id; invalid or extra entries dropped on load). src/reminders.ts computes
  occurrences and the strip/notification wording; notification dedupe keys are
  "reminder:<id>:<date>" in the events cache ([D12]).

## Open questions
- [Q1] (removed 2026-12-23: replaced by [R70])
- [Q2] (removed 2026-12-23: replaced by [R70])
- [Q3] (removed 2026-12-28: replaced by [R73])
- [Q4] (removed 2026-12-28: replaced by [R73])
- [Q5] (removed 2026-12-29: replaced by [R103])
