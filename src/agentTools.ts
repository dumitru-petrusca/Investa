import { Decimal } from './decimal.js';
import {
  computeAlerts,
  computeAnalystMonthDelta,
  computeConsensus,
  computeEpsSurprise,
  formatEarningsHour,
  getEffectivePeers,
  getNextUpcomingEarnings,
} from './events.js';
import { buildFedOverlay, formatRate, showsFedOverlay, type FedFundsSeries } from './fedFunds.js';
import {
  buildPortfolioSeries,
  buildTickerSeries,
  type ChartSeriesResult,
  type TickerHistoryMap,
} from './history.js';
import {
  computePortfolioTotals,
  computeRowMetrics,
  computeWeight,
  formatIsoDateFull,
  formatMoney,
  formatQuantity,
  formatSignedMoney,
  formatSignedPercent,
  formatWeight,
  holdingQuantity,
  lotGainDelta,
  lotValue,
  MAX_INSTRUCTIONS,
  MAX_REMINDERS,
  MESSAGES,
  normalizeTicker,
  validateBuyDate,
  validateCostBasis,
  validateInstruction,
  validatePeerList,
  validateQuantity,
  validateReminderFields,
  validateSaleFields,
  validateSellDate,
  validateSellPrice,
  validateTicker,
} from './logic.js';
import { addCalendarDays, toNewYorkDateString, toNewYorkParts } from './marketCalendar.js';
import { nextOccurrence, REPEAT_LABELS } from './reminders.js';
import {
  computeSaleMetrics,
  possibleWashSale,
  salesTotalsNote,
  salesYears,
  sortSalesNewestFirst,
  summarizeSales,
  TERM_LABELS,
} from './sales.js';
import {
  HORIZONS,
  type EventsCache,
  type Holding,
  type Horizon,
  type Lot,
  type Quote,
  type Reminder,
  type Sale,
  type Settings,
  type WriteToolName,
} from './types.js';

export const READ_TOOL_NAMES = new Set<string>([
  'get_holdings',
  'get_portfolio_summary',
  'get_price_history',
  'get_settings',
  'get_events',
  'get_sales',
]);

export const WRITE_TOOL_NAMES = new Set<WriteToolName>([
  'add_lot',
  'update_lot',
  'remove_lot',
  'remove_holding',
  'set_peers',
  'sell_lot',
  'record_sale',
  'update_sale',
  'remove_sale',
  'remember_instruction',
  'forget_instruction',
  'add_reminder',
  'update_reminder',
  'remove_reminder',
]);

export function isWriteTool(name: string): name is WriteToolName {
  return WRITE_TOOL_NAMES.has(name as WriteToolName);
}

/**
 * Gemini functionDeclarations for all read (R50, R58) and write (R51) tools.
 */
export const AGENT_TOOL_DECLARATIONS = [
  {
    name: 'get_holdings',
    description:
      'Return every held stock/ETF with displayed quantity, price, value, gain %, day %, weight %, stale status, and its lots numbered from 1.',
    parameters: { type: 'OBJECT', properties: {} },
  },
  {
    name: 'get_portfolio_summary',
    description:
      'Return portfolio TotalValue, PortfolioDayDelta, PortfolioGainDelta, and whether totals are partial.',
    parameters: { type: 'OBJECT', properties: {} },
  },
  {
    name: 'get_price_history',
    description:
      'Return the cached chart price series and change for the portfolio or a single held ticker over a horizon. For 1M and longer it also returns the effective federal funds rate and a cash line (the starting value compounded daily at that rate, plus purchases on the portfolio chart) at each point, with the cash change over the range.',
    parameters: {
      type: 'OBJECT',
      properties: {
        horizon: {
          type: 'STRING',
          enum: [...HORIZONS],
          description: 'Chart horizon: 1D, 5D, 1M, 2M, 3M, 4M, 5M, 6M, YTD, 1Y, 2Y, 3Y, 4Y, 5Y, or MAX.',
        },
        ticker: {
          type: 'STRING',
          description: 'Optional held ticker symbol. Omit for the whole portfolio chart.',
        },
      },
      required: ['horizon'],
    },
  },
  {
    name: 'get_settings',
    description:
      'Return chat model, notification settings and permission, data providers, and whether each API key is configured (never key values).',
    parameters: { type: 'OBJECT', properties: {} },
  },
  {
    name: 'get_events',
    description:
      'Return upcoming earnings, active alerts (ATH/Plateau), analyst ratings & EPS surprises, news headlines & AI digest, peers, upcoming FOMC rate decisions, and the user\'s reminders (numbered from 1, with each one\'s next date).',
    parameters: {
      type: 'OBJECT',
      properties: {
        ticker: {
          type: 'STRING',
          description: 'Optional held ticker to filter to a single holding.',
        },
      },
    },
  },
  {
    name: 'get_sales',
    description:
      'Return realized sales (sold shares) as the Realized Sales table shows them, numbered from 1 newest first across all years: quantity, buy and sell dates, cost basis, sell price, cost, proceeds, gain, gain %, short-term/long-term term, and a possible wash-sale flag; plus the short-term, long-term and net realized totals for the requested year (default: all years). Use it for realized gains, tax-loss harvesting, and wash-sale questions.',
    parameters: {
      type: 'OBJECT',
      properties: {
        year: {
          type: 'INTEGER',
          description: 'Optional tax year (e.g. 2026) to total; the list always includes every sale.',
        },
      },
    },
  },
  {
    name: 'add_lot',
    description:
      'Propose adding a new lot (or new holding if not yet held). Requires user confirmation before applying.',
    parameters: {
      type: 'OBJECT',
      properties: {
        ticker: { type: 'STRING', description: 'Exchange ticker symbol, e.g. AAPL.' },
        quantity: { type: 'STRING', description: 'Number of shares (> 0, up to 6 decimals).' },
        costBasis: {
          type: 'STRING',
          description: 'Optional cost per share in USD (> 0, up to 4 decimals).',
        },
        buyDate: {
          type: 'STRING',
          description: 'Optional purchase date in YYYY-MM-DD format (not in the future).',
        },
      },
      required: ['ticker', 'quantity'],
    },
  },
  {
    name: 'update_lot',
    description:
      'Propose editing quantity, costBasis, or buyDate of an existing lot (1-based lot number from get_holdings). Pass empty string to clear costBasis or buyDate. Requires user confirmation.',
    parameters: {
      type: 'OBJECT',
      properties: {
        ticker: { type: 'STRING', description: 'Held ticker symbol.' },
        lot: { type: 'INTEGER', description: '1-based lot number from get_holdings.' },
        quantity: { type: 'STRING', description: 'Optional new quantity (> 0, up to 6 decimals).' },
        costBasis: {
          type: 'STRING',
          description: 'Optional new cost basis per share, or "" to clear it.',
        },
        buyDate: {
          type: 'STRING',
          description: 'Optional new buy date YYYY-MM-DD, or "" to clear it.',
        },
      },
      required: ['ticker', 'lot'],
    },
  },
  {
    name: 'remove_lot',
    description:
      'Propose removing a single lot by its 1-based number from get_holdings (removing the last lot removes the holding). Requires user confirmation.',
    parameters: {
      type: 'OBJECT',
      properties: {
        ticker: { type: 'STRING', description: 'Held ticker symbol.' },
        lot: { type: 'INTEGER', description: '1-based lot number from get_holdings.' },
      },
      required: ['ticker', 'lot'],
    },
  },
  {
    name: 'remove_holding',
    description: 'Propose removing an entire holding and all its lots. Requires user confirmation.',
    parameters: {
      type: 'OBJECT',
      properties: {
        ticker: { type: 'STRING', description: 'Held ticker symbol.' },
      },
      required: ['ticker'],
    },
  },
  {
    name: 'set_peers',
    description:
      'Propose setting manual peer tickers (up to 10) for a held ticker, or passing an empty list to clear manual peers and restore automatic peers. Requires user confirmation.',
    parameters: {
      type: 'OBJECT',
      properties: {
        ticker: { type: 'STRING', description: 'Held ticker symbol.' },
        peers: {
          type: 'ARRAY',
          items: { type: 'STRING' },
          description: 'Up to 10 peer ticker symbols, or [] to clear manual peers.',
        },
      },
      required: ['ticker', 'peers'],
    },
  },
  {
    name: 'sell_lot',
    description:
      'Propose selling all or part of an existing lot (1-based lot number from get_holdings): the sold shares move to Realized Sales with the lot\'s cost basis and buy date, and the lot shrinks or is removed. Requires user confirmation.',
    parameters: {
      type: 'OBJECT',
      properties: {
        ticker: { type: 'STRING', description: 'Held ticker symbol.' },
        lot: { type: 'INTEGER', description: '1-based lot number from get_holdings.' },
        quantity: {
          type: 'STRING',
          description: 'Optional number of shares to sell (> 0, at most the lot\'s quantity). Omit to sell the whole lot.',
        },
        sellPrice: { type: 'STRING', description: 'Sale price per share in USD (> 0, up to 4 decimals).' },
        sellDate: {
          type: 'STRING',
          description: 'Optional sale date YYYY-MM-DD (not in the future, not before the buy date). Defaults to today.',
        },
      },
      required: ['ticker', 'lot', 'sellPrice'],
    },
  },
  {
    name: 'record_sale',
    description:
      'Propose recording a past sale of shares that are not in the holdings (bought and already sold). Requires user confirmation.',
    parameters: {
      type: 'OBJECT',
      properties: {
        ticker: { type: 'STRING', description: 'Exchange ticker symbol, e.g. AAPL.' },
        quantity: { type: 'STRING', description: 'Number of shares sold (> 0, up to 6 decimals).' },
        sellPrice: { type: 'STRING', description: 'Sale price per share in USD (> 0, up to 4 decimals).' },
        sellDate: { type: 'STRING', description: 'Sale date YYYY-MM-DD (not in the future, not before buyDate).' },
        costBasis: { type: 'STRING', description: 'Optional cost per share in USD (> 0, up to 4 decimals).' },
        buyDate: { type: 'STRING', description: 'Optional purchase date YYYY-MM-DD (not in the future).' },
      },
      required: ['ticker', 'quantity', 'sellPrice', 'sellDate'],
    },
  },
  {
    name: 'update_sale',
    description:
      'Propose editing a recorded sale (1-based sale number from get_sales). Pass empty string to clear costBasis or buyDate. Requires user confirmation.',
    parameters: {
      type: 'OBJECT',
      properties: {
        sale: { type: 'INTEGER', description: '1-based sale number from get_sales.' },
        quantity: { type: 'STRING', description: 'Optional new number of shares (> 0, up to 6 decimals).' },
        costBasis: { type: 'STRING', description: 'Optional new cost per share, or "" to clear it.' },
        buyDate: { type: 'STRING', description: 'Optional new buy date YYYY-MM-DD, or "" to clear it.' },
        sellPrice: { type: 'STRING', description: 'Optional new sale price per share.' },
        sellDate: { type: 'STRING', description: 'Optional new sale date YYYY-MM-DD.' },
      },
      required: ['sale'],
    },
  },
  {
    name: 'remove_sale',
    description:
      'Propose removing a recorded sale (1-based sale number from get_sales). The shares do not return to the holdings. Requires user confirmation.',
    parameters: {
      type: 'OBJECT',
      properties: {
        sale: { type: 'INTEGER', description: '1-based sale number from get_sales.' },
      },
      required: ['sale'],
    },
  },
  {
    name: 'remember_instruction',
    description:
      'Propose remembering a standing instruction or preference from the user for all future conversations (e.g. "Don\'t warn me about GOOG concentration, I know"). Phrase it in the user\'s words, 1-300 characters. Requires user confirmation.',
    parameters: {
      type: 'OBJECT',
      properties: {
        instruction: { type: 'STRING', description: 'The instruction to remember.' },
      },
      required: ['instruction'],
    },
  },
  {
    name: 'forget_instruction',
    description:
      'Propose forgetting a remembered instruction, by its 1-based number from the Standing instructions list in the portfolio context. Requires user confirmation.',
    parameters: {
      type: 'OBJECT',
      properties: {
        instruction: { type: 'INTEGER', description: '1-based number of the instruction to forget.' },
      },
      required: ['instruction'],
    },
  },
  {
    name: 'add_reminder',
    description:
      'Propose a reminder that appears in the Upcoming list (and notifies, if enabled) on its date: one-time, or repeating weekly, monthly, quarterly or yearly from that date. Requires user confirmation.',
    parameters: {
      type: 'OBJECT',
      properties: {
        text: { type: 'STRING', description: 'What to remind, 1-120 characters, e.g. "Rebalance 401k".' },
        date: { type: 'STRING', description: 'First (or only) date, YYYY-MM-DD. A one-time reminder cannot be in the past.' },
        repeat: {
          type: 'STRING',
          enum: ['none', 'weekly', 'monthly', 'quarterly', 'yearly'],
          description: 'How it repeats; default none.',
        },
        ticker: { type: 'STRING', description: 'Optional ticker the reminder is about.' },
      },
      required: ['text', 'date'],
    },
  },
  {
    name: 'update_reminder',
    description:
      'Propose changing a reminder (1-based number from get_events). Pass "" as ticker to clear it. Requires user confirmation.',
    parameters: {
      type: 'OBJECT',
      properties: {
        reminder: { type: 'INTEGER', description: '1-based reminder number from get_events.' },
        text: { type: 'STRING', description: 'Optional new text.' },
        date: { type: 'STRING', description: 'Optional new first date YYYY-MM-DD.' },
        repeat: { type: 'STRING', enum: ['none', 'weekly', 'monthly', 'quarterly', 'yearly'], description: 'Optional new repeat.' },
        ticker: { type: 'STRING', description: 'Optional new ticker, or "" to clear it.' },
      },
      required: ['reminder'],
    },
  },
  {
    name: 'remove_reminder',
    description: 'Propose removing a reminder (1-based number from get_events). Requires user confirmation.',
    parameters: {
      type: 'OBJECT',
      properties: {
        reminder: { type: 'INTEGER', description: '1-based reminder number from get_events.' },
      },
      required: ['reminder'],
    },
  },
] as const;

export interface AgentContextSnapshot {
  holdings: Holding[];
  sales: Sale[];
  /** Standing instructions (R96), sent with every question. */
  instructions: string[];
  reminders: Reminder[];
  quotes: Record<string, Quote>;
  failed: Set<string>;
  settings: Settings;
  peerOverrides: Record<string, string[]>;
  eventsCache: EventsCache;
  historyByTicker: TickerHistoryMap;
  notificationPermission: string;
  now: number;
  /** Daily fed funds rate (D19), or null if not loaded; `fedFundsFailed` if loading failed (R85). */
  fedFunds: FedFundsSeries | null;
  fedFundsFailed: boolean;
}

/**
 * The fed funds rate and cash line for a chart series, as the chart shows them (R50, R83, R84):
 * a summary plus per-point values (indexed like series.points), or a note why they're missing.
 * 1D and 5D have none.
 */
function fedFundsForTool(
  series: ChartSeriesResult,
  ctx: AgentContextSnapshot,
  wholeDollars: boolean,
): { summary: Record<string, unknown> | null; perPoint: ((i: number) => Record<string, string>) | null } {
  if (!showsFedOverlay(series.horizon)) return { summary: null, perPoint: null };
  if (!ctx.fedFunds) {
    return {
      summary: { loaded: false, message: ctx.fedFundsFailed ? MESSAGES.fedFundsError : 'The fed funds rate is not loaded yet.' },
      perPoint: null,
    };
  }
  const overlay = buildFedOverlay(series, ctx.fedFunds);
  if (!overlay) {
    return { summary: { loaded: false, message: 'No fed funds rate for this range.' }, perPoint: null };
  }
  const last = overlay.cash.length - 1;
  return {
    summary: {
      loaded: true,
      startRate: formatRate(overlay.rates[0]!),
      latestRate: formatRate(overlay.latestRate),
      peakRate: formatRate(overlay.peakRate),
      cash: {
        startValue: formatMoney(overlay.cash[0]!, wholeDollars),
        endValue: formatMoney(overlay.cash[last]!, wholeDollars),
        change: overlay.cashChange ? formatSignedPercent(overlay.cashChange).text : '—',
      },
    },
    perPoint: (i) => ({
      fedFundsRate: formatRate(overlay.rates[i]!),
      cash: formatMoney(overlay.cash[i]!, wholeDollars),
    }),
  };
}

/**
 * Short summary sent with every user chat message (R42).
 * Contains only displayed data, never API keys or settings.
 */
export function buildChatContextSummary(ctx: AgentContextSnapshot): string {
  const parts = toNewYorkParts(ctx.now);
  const totals = computePortfolioTotals(ctx.holdings, ctx.quotes);
  const rows = computeRowMetrics(ctx.holdings, ctx.quotes, ctx.failed, ctx.now, totals.totalValue);
  const tickers = ctx.holdings.map((h) => h.ticker);
  const staleTickers = rows.filter((r) => r.stale).map((r) => r.holding.ticker);

  const lines: string[] = [
    `Current time (America/New_York): ${parts.dateStr} ${String(parts.hour).padStart(2, '0')}:${String(parts.minute).padStart(2, '0')}`,
    `Held tickers (${tickers.length}): ${tickers.length > 0 ? tickers.join(', ') : 'none'}`,
    `TotalValue: ${formatMoney(totals.totalValue, true)}`,
  ];
  if (totals.isPartial) {
    lines.push(`Partial totals note: ${MESSAGES.partialTotals(totals.missingQuoteTickers)}`);
  }
  if (staleTickers.length > 0) {
    lines.push(`Stale quotes: ${staleTickers.join(', ')}`);
  }
  // R93: realized gains so far this year, when any sale is recorded
  if (ctx.sales.length > 0) {
    const year = parts.year;
    const s = summarizeSales(ctx.sales, year);
    if (s.count === 0) {
      lines.push(`Realized gains ${year}: no sales yet (${ctx.sales.length} in earlier years; see get_sales)`);
    } else {
      lines.push(
        `Realized gains ${year}: net ${formatSignedMoney(s.net, true).text} (short-term ${formatSignedMoney(s.shortTerm, true).text}, long-term ${formatSignedMoney(s.longTerm, true).text}; ${s.count} sale${s.count === 1 ? '' : 's'}${salesTotalsNote(s) ? `; ${salesTotalsNote(s)}` : ''})`,
      );
    }
  }
  // R96: standing instructions the user asked the advisor to remember
  if (ctx.instructions.length > 0) {
    lines.push('Standing instructions from the user (follow them; forget_instruction uses these numbers):');
    ctx.instructions.forEach((ins, i) => lines.push(`${i + 1}. ${ins}`));
  }
  return lines.join('\n');
}

export function describeToolUsage(name: string, args: Record<string, unknown>): string {
  switch (name) {
    case 'get_holdings':
      return 'Looked up holdings';
    case 'get_portfolio_summary':
      return 'Checked portfolio summary';
    case 'get_price_history': {
      const h = typeof args.horizon === 'string' ? args.horizon : '';
      const t = typeof args.ticker === 'string' && args.ticker.trim() ? ` for ${normalizeTicker(args.ticker)}` : '';
      return `Checked ${h || 'price'} history${t}`.trim();
    }
    case 'get_settings':
      return 'Checked settings';
    case 'get_events': {
      const t = typeof args.ticker === 'string' && args.ticker.trim() ? ` for ${normalizeTicker(args.ticker)}` : '';
      return `Checked events${t}`;
    }
    case 'get_sales': {
      const y = typeof args.year === 'number' || (typeof args.year === 'string' && args.year.trim()) ? ` for ${String(args.year).trim()}` : '';
      return `Looked up sales${y}`;
    }
    case 'add_lot':
      return 'Proposed adding a lot';
    case 'update_lot':
      return 'Proposed updating a lot';
    case 'remove_lot':
      return 'Proposed removing a lot';
    case 'remove_holding':
      return 'Proposed removing a holding';
    case 'set_peers':
      return 'Proposed updating peers';
    case 'sell_lot':
      return 'Proposed selling a lot';
    case 'record_sale':
      return 'Proposed recording a sale';
    case 'update_sale':
      return 'Proposed updating a sale';
    case 'remove_sale':
      return 'Proposed removing a sale';
    case 'remember_instruction':
      return 'Proposed remembering an instruction';
    case 'forget_instruction':
      return 'Proposed forgetting an instruction';
    case 'add_reminder':
      return 'Proposed adding a reminder';
    case 'update_reminder':
      return 'Proposed updating a reminder';
    case 'remove_reminder':
      return 'Proposed removing a reminder';
    default:
      return `Called ${name}`;
  }
}

// --- Read Tool Execution (R50, R58, R74, R79) ---

export function executeReadTool(
  name: string,
  args: Record<string, unknown>,
  ctx: AgentContextSnapshot,
): Record<string, unknown> {
  switch (name) {
    case 'get_holdings': {
      const totals = computePortfolioTotals(ctx.holdings, ctx.quotes);
      const rows = computeRowMetrics(ctx.holdings, ctx.quotes, ctx.failed, ctx.now, totals.totalValue);
      return {
        holdings: rows.map((r) => ({
          ticker: r.holding.ticker,
          name: ctx.eventsCache.tickers[r.holding.ticker]?.name ?? null,
          quantity: formatQuantity(r.quantity),
          price: r.price ? formatMoney(r.price, false) : '—',
          value: r.value ? formatMoney(r.value, true) : '—',
          dayDelta: r.dayDelta ? formatSignedPercent(r.dayDelta).text : '—',
          gainDelta: r.gainDelta ? formatSignedPercent(r.gainDelta).text : '—',
          weight: r.weight ? formatWeight(r.weight) : '—',
          stale: r.stale,
          lots: r.holding.lots.map((lot, idx) => {
            const lv = lotValue(lot, r.quote);
            const lg = lotGainDelta(lot, r.quote);
            const lw = computeWeight(lv, totals.totalValue);
            return {
              lot: idx + 1,
              quantity: formatQuantity(Decimal.from(lot.quantity)),
              costBasis: lot.costBasis ? formatMoney(Decimal.from(lot.costBasis), false) : null,
              buyDate: lot.buyDate,
              value: lv ? formatMoney(lv, true) : '—',
              gainDelta: lg ? formatSignedPercent(lg).text : '—',
              weight: lw ? formatWeight(lw) : '—',
            };
          }),
        })),
      };
    }

    case 'get_portfolio_summary': {
      const totals = computePortfolioTotals(ctx.holdings, ctx.quotes);
      return {
        holdingCount: ctx.holdings.length,
        totalValue: formatMoney(totals.totalValue, true),
        portfolioDayDelta: totals.dayDelta ? formatSignedPercent(totals.dayDelta).text : '—',
        portfolioDayDollars: totals.dayDollar ? formatSignedMoney(totals.dayDollar, true).text : '—',
        portfolioGainDelta: totals.gainDelta ? formatSignedPercent(totals.gainDelta).text : '—',
        portfolioGainDollars: totals.gainDollar ? formatSignedMoney(totals.gainDollar, true).text : '—',
        partialNote: totals.isPartial ? MESSAGES.partialTotals(totals.missingQuoteTickers) : null,
      };
    }

    case 'get_price_history': {
      const rawHorizon = typeof args.horizon === 'string' ? args.horizon.trim().toUpperCase() : '';
      if (!HORIZONS.includes(rawHorizon as Horizon)) {
        return { error: `Invalid horizon "${rawHorizon}". Use one of: ${HORIZONS.join(', ')}.` };
      }
      const horizon = rawHorizon as Horizon;
      const rawTicker = typeof args.ticker === 'string' ? args.ticker.trim() : '';

      if (rawTicker) {
        const ticker = normalizeTicker(rawTicker);
        const holding = ctx.holdings.find((h) => h.ticker === ticker);
        if (!holding) {
          return { error: `${ticker} is not currently held in the portfolio.` };
        }
        const series = buildTickerSeries(holding, ctx.quotes[ticker], ctx.historyByTicker, horizon, ctx.now);
        if (series.points.length === 0) {
          return {
            loaded: false,
            ticker,
            horizon,
            message: `Price history for ${ticker} (${horizon}) is not loaded yet.`,
          };
        }
        const first = series.points[0]!;
        const last = series.points[series.points.length - 1]!;
        const step = Math.max(1, Math.ceil(series.points.length / 60));
        const sampledIdx = series.points.map((_, i) => i).filter((i) => i % step === 0 || i === series.points.length - 1);
        const fed = fedFundsForTool(series, ctx, false);
        return {
          loaded: true,
          ticker,
          horizon,
          startDate: first.nyDate,
          endDate: last.nyDate,
          startPrice: formatMoney(first.value, false),
          endPrice: formatMoney(last.value, false),
          change: series.change
            ? {
                dollar: formatSignedMoney(series.change.dollarChange, false).text,
                percent: series.change.pctChange
                  ? formatSignedPercent(series.change.pctChange).text
                  : '—',
                usedPrevClose: series.change.usedPrevClose,
              }
            : null,
          ...(fed.summary ? { fedFunds: fed.summary } : {}),
          points: sampledIdx.map((i) => {
            const p = series.points[i]!;
            return {
              date: p.nyDate,
              time: new Date(p.time).toISOString(),
              price: formatMoney(p.value, false),
              ...(fed.perPoint ? fed.perPoint(i) : {}),
            };
          }),
        };
      }

      const series = buildPortfolioSeries(ctx.holdings, ctx.quotes, ctx.historyByTicker, horizon, ctx.now);
      if (series.points.length === 0) {
        return {
          loaded: false,
          horizon,
          message: `Portfolio history for ${horizon} is not loaded yet.`,
        };
      }
      const first = series.points[0]!;
      const last = series.points[series.points.length - 1]!;
      const step = Math.max(1, Math.ceil(series.points.length / 60));
      const sampledIdx = series.points.map((_, i) => i).filter((i) => i % step === 0 || i === series.points.length - 1);
      const fed = fedFundsForTool(series, ctx, true);
      return {
        loaded: true,
        horizon,
        startDate: first.nyDate,
        endDate: last.nyDate,
        startValue: formatMoney(first.value, true),
        endValue: formatMoney(last.value, true),
        change: series.change
          ? {
              dollar: formatSignedMoney(series.change.dollarChange, true).text,
              percent: series.change.pctChange
                ? formatSignedPercent(series.change.pctChange).text
                : '—',
              excludedPurchases: series.change.purchasedInRange.isPositive()
                ? formatMoney(series.change.purchasedInRange, true)
                : null,
              usedPrevClose: series.change.usedPrevClose,
            }
          : null,
        excludedTickers: series.excludedTickers,
        ...(fed.summary ? { fedFunds: fed.summary } : {}),
        points: sampledIdx.map((i) => {
          const p = series.points[i]!;
          return {
            date: p.nyDate,
            time: new Date(p.time).toISOString(),
            value: formatMoney(p.value, true),
            ...(fed.perPoint ? fed.perPoint(i) : {}),
          };
        }),
      };
    }

    case 'get_settings': {
      // R50 & R79: NEVER expose API key values
      return {
        chatModel: ctx.settings.geminiModel,
        notifications: {
          enabled: ctx.settings.notify,
          browserPermission: ctx.notificationPermission,
        },
        providers: {
          prices: 'Finnhub',
          history: 'Twelve Data',
          watchlist: 'Alpaca IEX',
          chat: 'Google AI Studio Gemini',
        },
        apiKeysSet: {
          finnhub: Boolean(ctx.settings.finnhubKey),
          twelveData: Boolean(ctx.settings.twelveDataKey),
          alpaca: Boolean(ctx.settings.alpacaKeyId && ctx.settings.alpacaSecretKey),
          gemini: Boolean(ctx.settings.geminiKey),
        },
      };
    }

    case 'get_events': {
      const filterTicker =
        typeof args.ticker === 'string' && args.ticker.trim()
          ? normalizeTicker(args.ticker)
          : null;
      const todayNy = toNewYorkDateString(ctx.now);
      const max3M = addCalendarDays(todayNy, 92);
      const heldSet = new Set(ctx.holdings.map((h) => h.ticker));
      const targetHoldings = filterTicker
        ? ctx.holdings.filter((h) => h.ticker === filterTicker)
        : ctx.holdings;

      const byTicker: Record<string, unknown> = {};
      for (const h of targetHoldings) {
        const te = ctx.eventsCache.tickers[h.ticker];
        const alerts = computeAlerts(ctx.quotes[h.ticker], ctx.historyByTicker[h.ticker], ctx.now);
        const activeAlerts: string[] = [];
        if (alerts.ath) activeAlerts.push('All-time high');
        if (alerts.plateau) activeAlerts.push('Plateau (±3% over 3 months)');

        const upcomingEarnings = (te?.earnings ?? [])
          .filter((e) => e.date >= todayNy && e.date <= max3M)
          .map((e) => ({ date: e.date, timing: formatEarningsHour(e.hour) || 'unspecified' }));

        // Analysts (R74: consensus + mean score, monthly counts, change, all loaded quarters with surprise %, NO amounts)
        let analystsPayload: unknown = null;
        if (te?.isEtf) {
          analystsPayload = { coverage: 'No analyst coverage (ETF/fund)' };
        } else if (te?.analysts) {
          const latest = te.analysts.recommendations[0];
          const consensus = latest ? computeConsensus(latest) : null;
          const change = latest
            ? computeAnalystMonthDelta(latest, te.analysts.recommendations[1])
            : null;
          const quarters = te.analysts.earnings
            .map((q) => {
              const info = computeEpsSurprise(q);
              if (!info) return null;
              return {
                period: q.period,
                quarter: info.quarterLabel,
                surprisePercent: info.surprisePercent,
                summary: info.line,
              };
            })
            .filter((x): x is NonNullable<typeof x> => x !== null);
          analystsPayload = {
            consensus: consensus
              ? { label: consensus.label, meanScore: consensus.meanFormatted, totalAnalysts: consensus.total }
              : null,
            monthlyCounts: te.analysts.recommendations,
            monthOverMonthChange: change ? change.formatted : null,
            epsSurprises: quarters, // No EPS amounts per R74
          };
        }

        const effPeers = getEffectivePeers(h.ticker, heldSet, te, ctx.peerOverrides);
        const currentPeers = effPeers.peers.map((p) => {
          const pm = ctx.eventsCache.peers[p];
          const nextE = getNextUpcomingEarnings(pm?.earnings, todayNy, 92);
          return {
            ticker: p,
            name: pm?.name ?? null,
            nextEarnings: nextE
              ? { date: nextE.date, timing: formatEarningsHour(nextE.hour) || 'unspecified' }
              : null,
          };
        });
        const automaticCandidates = (te?.autoPeers ?? []).map((p) => ({
          ticker: p,
          held: heldSet.has(p),
        }));

        byTicker[h.ticker] = {
          name: te?.name ?? null,
          isEtf: Boolean(te?.isEtf),
          upcomingEarnings,
          alerts: activeAlerts,
          analysts: analystsPayload,
          headlines: (te?.news ?? []).map((n) => ({
            headline: n.headline,
            source: n.source,
            date: toNewYorkDateString(n.datetime),
            url: n.url,
            summary: n.summary,
          })),
          newsDigest: te?.newsDigest
            ? {
                sentiment: te.newsDigest.sentiment,
                summary: te.newsDigest.summary,
                items: te.newsDigest.items,
              }
            : null,
          peers: {
            source: effPeers.source,
            current: currentPeers,
            automaticCandidates,
          },
        };
      }

      const fomcDecisions = ctx.eventsCache.fomc.meetings
        .filter((m) => m.date >= todayNy && m.date <= max3M)
        .map((m) => ({ date: m.date, hasProjections: m.hasProjections }));

      return {
        tickers: byTicker,
        fomcDecisions,
        // R101: every reminder, numbered in stored order, with its next date
        reminders: ctx.reminders
          .map((r, i) => ({
            reminder: i + 1,
            text: r.text,
            ticker: r.ticker,
            repeat: r.repeat,
            firstDate: r.date,
            nextDate: nextOccurrence(r, todayNy),
          }))
          .filter((r) => filterTicker === null || r.ticker === filterTicker),
      };
    }

    case 'get_sales': {
      // R93: the table's rows and totals, numbered newest first across all years
      const rawYear = args.year;
      let year: number | null = null;
      if (rawYear !== undefined && rawYear !== null && rawYear !== '') {
        const y = typeof rawYear === 'number' ? rawYear : Number(String(rawYear).trim());
        if (!Number.isInteger(y) || y < 1900 || y > 9999) {
          return { error: `Invalid year "${String(rawYear)}".` };
        }
        year = y;
      }
      const ordered = sortSalesNewestFirst(ctx.sales);
      const summary = summarizeSales(ctx.sales, year);
      return {
        years: salesYears(ctx.sales),
        totals: {
          year: year ?? 'all',
          sales: summary.count,
          shortTerm: formatSignedMoney(summary.shortTerm, false).text,
          longTerm: formatSignedMoney(summary.longTerm, false).text,
          net: formatSignedMoney(summary.net, false).text,
          note: salesTotalsNote(summary),
        },
        sales: ordered.map((sale, i) => {
          const m = computeSaleMetrics(sale);
          return {
            sale: i + 1,
            ticker: sale.ticker,
            quantity: formatQuantity(m.quantity),
            buyDate: sale.buyDate,
            sellDate: sale.sellDate,
            costBasis: sale.costBasis ? formatMoney(Decimal.from(sale.costBasis), false) : null,
            sellPrice: formatMoney(Decimal.from(sale.sellPrice), false),
            cost: m.cost ? formatMoney(m.cost, false) : null,
            proceeds: formatMoney(m.proceeds, false),
            gain: m.gain ? formatSignedMoney(m.gain, false).text : null,
            gainPercent: m.gainPct ? formatSignedPercent(m.gainPct).text : null,
            term: TERM_LABELS[m.term],
            possibleWashSale: possibleWashSale(sale, ctx.holdings, ctx.sales),
          };
        }),
      };
    }

    default:
      return { error: `Unknown tool: ${name}` };
  }
}

// --- Write Tool Pre-Validation & Card Formatting (R4, R5, R51, R63, E9, E15, E21) ---

export type PreparedWriteAction =
  | {
      ok: true;
      tool: WriteToolName;
      description: string;
      normalizedArgs: Record<string, unknown>;
    }
  | { ok: false; error: string };

function pluralShares(qtyStr: string): string {
  const formatted = formatQuantity(Decimal.from(qtyStr));
  return formatted === '1' ? '1 share' : `${formatted} shares`;
}

function asOptionalString(v: unknown): string | undefined {
  if (v === undefined) return undefined;
  if (v === null) return '';
  if (typeof v === 'string') return v;
  if (typeof v === 'number' && Number.isFinite(v)) return String(v);
  return undefined;
}

/**
 * Validates a write tool call BEFORE showing a confirmation card (E9).
 * Returns a human-readable card description on success (E15, E21), or an error string
 * to send back directly to the agent with no card shown.
 */
export function prepareWriteToolCall(
  tool: WriteToolName,
  args: Record<string, unknown>,
  holdings: readonly Holding[],
  todayNy: string = toNewYorkDateString(Date.now()),
  sales: readonly Sale[] = [],
  instructions: readonly string[] = [],
  reminders: readonly Reminder[] = [],
): PreparedWriteAction {
  switch (tool) {
    case 'add_lot': {
      const rawTicker = asOptionalString(args.ticker) ?? '';
      const tRes = validateTicker(rawTicker);
      if (!tRes.ok) return { ok: false, error: tRes.error };

      const rawQty = asOptionalString(args.quantity) ?? '';
      const qRes = validateQuantity(rawQty);
      if (!qRes.ok) return { ok: false, error: qRes.error };

      const rawCb = asOptionalString(args.costBasis);
      const cRes = validateCostBasis(rawCb);
      if (!cRes.ok) return { ok: false, error: cRes.error };

      const rawBd = asOptionalString(args.buyDate);
      const dRes = validateBuyDate(rawBd, todayNy);
      if (!dRes.ok) return { ok: false, error: dRes.error };

      let desc = `Add lot: ${tRes.value}, ${pluralShares(qRes.value)}`;
      if (cRes.value) desc += ` @ ${formatMoney(Decimal.from(cRes.value), false)}`;
      if (dRes.value) desc += `, bought ${formatIsoDateFull(dRes.value)}`;

      return {
        ok: true,
        tool,
        description: desc,
        normalizedArgs: {
          ticker: tRes.value,
          quantity: qRes.value,
          costBasis: cRes.value,
          buyDate: dRes.value,
        },
      };
    }

    case 'update_lot': {
      const rawTicker = asOptionalString(args.ticker) ?? '';
      const tRes = validateTicker(rawTicker);
      if (!tRes.ok) return { ok: false, error: tRes.error };
      const holding = holdings.find((h) => h.ticker === tRes.value);
      if (!holding) return { ok: false, error: `${tRes.value} is not currently held.` };

      const lotNum = typeof args.lot === 'number' ? args.lot : Number(args.lot);
      if (!Number.isInteger(lotNum) || lotNum < 1 || lotNum > holding.lots.length) {
        return {
          ok: false,
          error: `${tRes.value} has ${holding.lots.length} lot(s); lot ${String(args.lot)} does not exist.`,
        };
      }
      const existing = holding.lots[lotNum - 1]!;

      const hasQty = args.quantity !== undefined;
      const hasCb = args.costBasis !== undefined;
      const hasBd = args.buyDate !== undefined;
      if (!hasQty && !hasCb && !hasBd) {
        return { ok: false, error: 'Specify at least one field to update (quantity, costBasis, or buyDate).' };
      }

      let nextQty = existing.quantity;
      if (hasQty) {
        const qRes = validateQuantity(asOptionalString(args.quantity) ?? '');
        if (!qRes.ok) return { ok: false, error: qRes.error };
        nextQty = qRes.value;
      }

      let nextCb = existing.costBasis;
      if (hasCb) {
        const rawCb = asOptionalString(args.costBasis);
        const cRes = validateCostBasis(rawCb);
        if (!cRes.ok) return { ok: false, error: cRes.error };
        nextCb = cRes.value;
      }

      let nextBd = existing.buyDate;
      if (hasBd) {
        const rawBd = asOptionalString(args.buyDate);
        const dRes = validateBuyDate(rawBd, todayNy);
        if (!dRes.ok) return { ok: false, error: dRes.error };
        nextBd = dRes.value;
      }

      const changes: string[] = [];
      if (hasQty) changes.push(pluralShares(nextQty));
      if (hasCb) {
        changes.push(
          nextCb ? `cost ${formatMoney(Decimal.from(nextCb), false)}` : 'clear cost basis',
        );
      }
      if (hasBd) {
        changes.push(nextBd ? `bought ${formatIsoDateFull(nextBd)}` : 'clear buy date');
      }

      const updatedLot: Lot = { quantity: nextQty, costBasis: nextCb, buyDate: nextBd };
      return {
        ok: true,
        tool,
        description: `Update ${tRes.value} lot ${lotNum}: ${changes.join(', ')}`,
        normalizedArgs: {
          ticker: tRes.value,
          lot: lotNum,
          updatedLot,
        },
      };
    }

    case 'remove_lot': {
      const rawTicker = asOptionalString(args.ticker) ?? '';
      const tRes = validateTicker(rawTicker);
      if (!tRes.ok) return { ok: false, error: tRes.error };
      const holding = holdings.find((h) => h.ticker === tRes.value);
      if (!holding) return { ok: false, error: `${tRes.value} is not currently held.` };

      const lotNum = typeof args.lot === 'number' ? args.lot : Number(args.lot);
      if (!Number.isInteger(lotNum) || lotNum < 1 || lotNum > holding.lots.length) {
        return {
          ok: false,
          error: `${tRes.value} has ${holding.lots.length} lot(s); lot ${String(args.lot)} does not exist.`,
        };
      }
      const target = holding.lots[lotNum - 1]!;
      let detail = pluralShares(target.quantity);
      if (target.costBasis) detail += ` @ ${formatMoney(Decimal.from(target.costBasis), false)}`;
      if (target.buyDate) detail += `, bought ${formatIsoDateFull(target.buyDate)}`;
      const lastBit = holding.lots.length === 1 ? ` (removes ${tRes.value} holding)` : '';

      return {
        ok: true,
        tool,
        description: `Remove ${tRes.value} lot ${lotNum} (${detail})${lastBit}`,
        normalizedArgs: { ticker: tRes.value, lot: lotNum },
      };
    }

    case 'remove_holding': {
      const rawTicker = asOptionalString(args.ticker) ?? '';
      const tRes = validateTicker(rawTicker);
      if (!tRes.ok) return { ok: false, error: tRes.error };
      const holding = holdings.find((h) => h.ticker === tRes.value);
      if (!holding) return { ok: false, error: `${tRes.value} is not currently held.` };
      const totalQty = holdingQuantity(holding);
      const lotWord = holding.lots.length === 1 ? '1 lot' : `${holding.lots.length} lots`;
      return {
        ok: true,
        tool,
        description: `Remove holding: ${tRes.value} (${lotWord}, ${pluralShares(totalQty.toString())})`,
        normalizedArgs: { ticker: tRes.value },
      };
    }

    case 'set_peers': {
      const rawTicker = asOptionalString(args.ticker) ?? '';
      const tRes = validateTicker(rawTicker);
      if (!tRes.ok) return { ok: false, error: tRes.error };
      const holding = holdings.find((h) => h.ticker === tRes.value);
      if (!holding) return { ok: false, error: `${tRes.value} is not currently held.` };

      if (!Array.isArray(args.peers)) {
        return { ok: false, error: 'peers must be an array of ticker symbols.' };
      }
      const rawPeers: string[] = [];
      for (const p of args.peers) {
        if (typeof p !== 'string') return { ok: false, error: 'Each peer must be a ticker string.' };
        rawPeers.push(p);
      }
      const listRes = validatePeerList(rawPeers);
      if (!listRes.ok) return { ok: false, error: listRes.error };

      const peers = listRes.value.filter((p) => p !== tRes.value);
      const desc =
        peers.length > 0
          ? `Set ${tRes.value} peers: ${peers.join(', ')} (replaces automatic)`
          : `Clear ${tRes.value} manual peers (restore automatic)`;

      return {
        ok: true,
        tool,
        description: desc,
        normalizedArgs: { ticker: tRes.value, peers },
      };
    }

    case 'sell_lot': {
      const rawTicker = asOptionalString(args.ticker) ?? '';
      const tRes = validateTicker(rawTicker);
      if (!tRes.ok) return { ok: false, error: tRes.error };
      const holding = holdings.find((h) => h.ticker === tRes.value);
      if (!holding) return { ok: false, error: `${tRes.value} is not currently held.` };

      const lotNum = typeof args.lot === 'number' ? args.lot : Number(args.lot);
      if (!Number.isInteger(lotNum) || lotNum < 1 || lotNum > holding.lots.length) {
        return {
          ok: false,
          error: `${tRes.value} has ${holding.lots.length} lot(s); lot ${String(args.lot)} does not exist.`,
        };
      }
      const lot = holding.lots[lotNum - 1]!;

      let qty = lot.quantity;
      const rawQty = asOptionalString(args.quantity);
      const partial = rawQty !== undefined && rawQty.trim() !== '';
      if (partial) {
        const qRes = validateQuantity(rawQty);
        if (!qRes.ok) return { ok: false, error: qRes.error };
        if (Decimal.from(qRes.value).cmp(Decimal.from(lot.quantity)) > 0) {
          return {
            ok: false,
            error: `${tRes.value} lot ${lotNum} has ${pluralShares(lot.quantity)}; can't sell ${formatQuantity(Decimal.from(qRes.value))}.`,
          };
        }
        qty = qRes.value;
      }

      const pRes = validateSellPrice(asOptionalString(args.sellPrice) ?? '');
      if (!pRes.ok) return { ok: false, error: pRes.error };

      const rawSd = asOptionalString(args.sellDate);
      const sdRes = validateSellDate(rawSd && rawSd.trim() ? rawSd : todayNy, lot.buyDate, todayNy);
      if (!sdRes.ok) return { ok: false, error: sdRes.error };

      const sellsAll = Decimal.from(qty).eq(Decimal.from(lot.quantity));
      const ofLot = sellsAll ? '' : ` of ${formatQuantity(Decimal.from(lot.quantity))}`;
      const lastBit = sellsAll && holding.lots.length === 1 ? ` (removes ${tRes.value} holding)` : '';
      return {
        ok: true,
        tool,
        description: `Sell ${tRes.value} lot ${lotNum}: ${pluralShares(qty)}${ofLot} @ ${formatMoney(Decimal.from(pRes.value), false)} on ${formatIsoDateFull(sdRes.value)}${lastBit}`,
        normalizedArgs: {
          ticker: tRes.value,
          lot: lotNum,
          quantity: qty,
          sellPrice: pRes.value,
          sellDate: sdRes.value,
        },
      };
    }

    case 'record_sale': {
      const res = validateSaleFields(
        {
          ticker: asOptionalString(args.ticker) ?? '',
          quantity: asOptionalString(args.quantity) ?? '',
          costBasis: asOptionalString(args.costBasis) ?? null,
          buyDate: asOptionalString(args.buyDate) ?? null,
          sellPrice: asOptionalString(args.sellPrice) ?? '',
          sellDate: asOptionalString(args.sellDate) ?? '',
        },
        todayNy,
      );
      if (!res.ok) return { ok: false, error: res.error };
      const s = res.value;
      let desc = `Record sale: ${s.ticker}, ${pluralShares(s.quantity)} @ ${formatMoney(Decimal.from(s.sellPrice), false)} on ${formatIsoDateFull(s.sellDate)}`;
      if (s.costBasis) desc += `, cost ${formatMoney(Decimal.from(s.costBasis), false)}`;
      if (s.buyDate) desc += `, bought ${formatIsoDateFull(s.buyDate)}`;
      return { ok: true, tool, description: desc, normalizedArgs: { ...s } };
    }

    case 'update_sale': {
      const found = findSaleByNumber(sales, args.sale);
      if (!found.ok) return found;
      const { sale: existing, number: saleNum } = found;

      const hasQty = args.quantity !== undefined;
      const hasCb = args.costBasis !== undefined;
      const hasBd = args.buyDate !== undefined;
      const hasSp = args.sellPrice !== undefined;
      const hasSd = args.sellDate !== undefined;
      if (!hasQty && !hasCb && !hasBd && !hasSp && !hasSd) {
        return {
          ok: false,
          error: 'Specify at least one field to update (quantity, costBasis, buyDate, sellPrice, or sellDate).',
        };
      }
      const res = validateSaleFields(
        {
          ticker: existing.ticker,
          quantity: hasQty ? (asOptionalString(args.quantity) ?? '') : existing.quantity,
          costBasis: hasCb ? (asOptionalString(args.costBasis) ?? null) : existing.costBasis,
          buyDate: hasBd ? (asOptionalString(args.buyDate) ?? null) : existing.buyDate,
          sellPrice: hasSp ? (asOptionalString(args.sellPrice) ?? '') : existing.sellPrice,
          sellDate: hasSd ? (asOptionalString(args.sellDate) ?? '') : existing.sellDate,
        },
        todayNy,
      );
      if (!res.ok) return { ok: false, error: res.error };
      const next = res.value;

      const changes: string[] = [];
      if (hasQty) changes.push(pluralShares(next.quantity));
      if (hasCb) changes.push(next.costBasis ? `cost ${formatMoney(Decimal.from(next.costBasis), false)}` : 'clear cost basis');
      if (hasBd) changes.push(next.buyDate ? `bought ${formatIsoDateFull(next.buyDate)}` : 'clear buy date');
      if (hasSp) changes.push(`sold @ ${formatMoney(Decimal.from(next.sellPrice), false)}`);
      if (hasSd) changes.push(`sold ${formatIsoDateFull(next.sellDate)}`);
      return {
        ok: true,
        tool,
        description: `Update sale ${saleNum} (${existing.ticker}): ${changes.join(', ')}`,
        normalizedArgs: { id: existing.id, updatedSale: { id: existing.id, ...next } satisfies Sale },
      };
    }

    case 'remove_sale': {
      const found = findSaleByNumber(sales, args.sale);
      if (!found.ok) return found;
      const { sale: s, number: saleNum } = found;
      return {
        ok: true,
        tool,
        description: `Remove sale ${saleNum}: ${s.ticker}, ${pluralShares(s.quantity)} @ ${formatMoney(Decimal.from(s.sellPrice), false)} on ${formatIsoDateFull(s.sellDate)}`,
        normalizedArgs: { id: s.id },
      };
    }

    case 'remember_instruction': {
      const res = validateInstruction(args.instruction);
      if (!res.ok) return { ok: false, error: res.error };
      if (instructions.length >= MAX_INSTRUCTIONS) {
        return { ok: false, error: MESSAGES.tooManyInstructions };
      }
      if (instructions.some((i) => i.toLowerCase() === res.value.toLowerCase())) {
        return { ok: false, error: 'That instruction is already remembered.' };
      }
      return {
        ok: true,
        tool,
        description: `Remember: “${res.value}”`,
        normalizedArgs: { instruction: res.value },
      };
    }

    case 'forget_instruction': {
      const n = typeof args.instruction === 'number' ? args.instruction : Number(args.instruction);
      if (!Number.isInteger(n) || n < 1 || n > instructions.length) {
        return {
          ok: false,
          error: `There are ${instructions.length} remembered instruction(s); instruction ${String(args.instruction)} does not exist.`,
        };
      }
      const text = instructions[n - 1]!;
      return {
        ok: true,
        tool,
        description: `Forget: “${text}”`,
        normalizedArgs: { instruction: text },
      };
    }

    case 'add_reminder': {
      const res = validateReminderFields(
        { text: args.text, date: args.date, repeat: args.repeat, ticker: args.ticker },
        todayNy,
      );
      if (!res.ok) return { ok: false, error: res.error };
      if (reminders.length >= MAX_REMINDERS) return { ok: false, error: MESSAGES.tooManyReminders };
      const r = res.value;
      return {
        ok: true,
        tool,
        description: `Add reminder: ${describeReminder(r)}`,
        normalizedArgs: { ...r },
      };
    }

    case 'update_reminder': {
      const found = findReminderByNumber(reminders, args.reminder);
      if (!found.ok) return found;
      const { reminder: existing, number: n } = found;
      const hasText = args.text !== undefined;
      const hasDate = args.date !== undefined;
      const hasRepeat = args.repeat !== undefined;
      const hasTicker = args.ticker !== undefined;
      if (!hasText && !hasDate && !hasRepeat && !hasTicker) {
        return { ok: false, error: 'Specify at least one field to update (text, date, repeat, or ticker).' };
      }
      const res = validateReminderFields(
        {
          text: hasText ? args.text : existing.text,
          date: hasDate ? args.date : existing.date,
          repeat: hasRepeat ? args.repeat : existing.repeat,
          ticker: hasTicker ? (asOptionalString(args.ticker) ?? null) : existing.ticker,
        },
        // An unchanged past date on a one-time reminder stays valid (it is pruned on its own)
        hasDate || hasRepeat ? todayNy : '0000-00-00',
      );
      if (!res.ok) return { ok: false, error: res.error };
      return {
        ok: true,
        tool,
        description: `Update reminder ${n}: ${describeReminder(res.value)}`,
        normalizedArgs: { id: existing.id, updatedReminder: { id: existing.id, ...res.value } satisfies Reminder },
      };
    }

    case 'remove_reminder': {
      const found = findReminderByNumber(reminders, args.reminder);
      if (!found.ok) return found;
      return {
        ok: true,
        tool,
        description: `Remove reminder ${found.number}: ${describeReminder(found.reminder)}`,
        normalizedArgs: { id: found.reminder.id },
      };
    }
  }
}

/** Card wording for a reminder (R98): “<text>” [for T] on <date>[, <repeat>]. */
function describeReminder(r: { text: string; date: string; repeat: Reminder['repeat']; ticker: string | null }): string {
  const forBit = r.ticker ? ` for ${r.ticker}` : '';
  const repeatBit = r.repeat === 'none' ? '' : `, ${REPEAT_LABELS[r.repeat]}`;
  return `“${r.text}”${forBit} on ${formatIsoDateFull(r.date)}${repeatBit}`;
}

function findReminderByNumber(
  reminders: readonly Reminder[],
  raw: unknown,
): { ok: true; reminder: Reminder; number: number } | { ok: false; error: string } {
  const n = typeof raw === 'number' ? raw : Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > reminders.length) {
    return {
      ok: false,
      error: `There are ${reminders.length} reminder(s); reminder ${String(raw)} does not exist.`,
    };
  }
  return { ok: true, reminder: reminders[n - 1]!, number: n };
}

/** Resolves a 1-based sale number from get_sales (R92: newest first across all years). */
function findSaleByNumber(
  sales: readonly Sale[],
  raw: unknown,
): { ok: true; sale: Sale; number: number } | { ok: false; error: string } {
  const ordered = sortSalesNewestFirst(sales);
  const n = typeof raw === 'number' ? raw : Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > ordered.length) {
    return {
      ok: false,
      error: `There are ${ordered.length} recorded sale(s); sale ${String(raw)} does not exist.`,
    };
  }
  return { ok: true, sale: ordered[n - 1]!, number: n };
}
