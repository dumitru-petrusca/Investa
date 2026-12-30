import { Decimal, Rational } from './decimal.js';
import {
  fetchAnalystEarnings,
  fetchAnalystRecommendations,
  fetchCompanyNews,
  fetchFomcMeetings,
  fetchStockPeers,
  fetchStockProfile,
  fetchSymbolSearchName,
  fetchTickerEarnings,
} from './eventsSource.js';
import type { TickerHistoryMap } from './history.js';
import { horizonCutoffNyDate } from './history.js';
import type { RateLimiter } from './historySource.js';
import {
  formatIsoDateMonthDay,
  formatMonthYear,
  formatSignedPercent,
  MAX_PEERS,
} from './logic.js';
import { addCalendarDays, daysBetween, toNewYorkDateString } from './marketCalendar.js';
import {
  computeHeadlinesHash,
  fetchNewsDigest,
  type DigestRequestTicker,
} from './newsDigest.js';
import type { FetchLike } from './priceSource.js';
import { reminderLabel, upcomingReminders } from './reminders.js';
import type {
  ActiveAlerts,
  AnalystData,
  AnalystRatingMonth,
  ConsensusLabel,
  EarningsEvent,
  EarningsHour,
  EpsQuarter,
  EventsCache,
  FomcMeeting,
  Holding,
  NotificationHistory,
  Quote,
  Reminder,
  TickerEvents,
} from './types.js';

export const DAY_MS = 24 * 60 * 60 * 1000;
export const THREE_HOURS_MS = 3 * 60 * 60 * 1000;
export const WEEK_MS = 7 * DAY_MS;
export const FAIL_RETRY_MS = 30 * 60 * 1000; // 30 minutes (R65, D13, E34)

export function formatEarningsHour(hour: EarningsHour): string {
  switch (hour) {
    case 'bmo':
      return 'before open';
    case 'amc':
      return 'after close';
    case 'dmh':
      return 'during market hours';
    default:
      return '';
  }
}

export function getNextUpcomingEarnings(
  earnings: readonly EarningsEvent[] | undefined,
  todayNy: string,
  maxDays = 92,
): EarningsEvent | null {
  if (!earnings || earnings.length === 0) return null;
  const maxDate = addCalendarDays(todayNy, maxDays);
  for (const e of earnings) {
    if (e.date >= todayNy && e.date <= maxDate) {
      return e;
    }
  }
  return null;
}

// --- Alerts (R55, E17, E18) ---

export function computeAlerts(
  quote: Quote | undefined,
  buckets: TickerHistoryMap[string] | undefined,
  now: number = Date.now(),
): ActiveAlerts {
  if (!quote || !buckets) return { ath: false, plateau: false };
  const price = Decimal.from(quote.price);

  // ATH: current price strictly above every cached close in MAX history (R55, E18)
  let ath = false;
  const maxPts = buckets.MAX?.points;
  if (maxPts && maxPts.length > 0) {
    let highest = Decimal.from(maxPts[0]!.close);
    for (let i = 1; i < maxPts.length; i++) {
      const c = Decimal.from(maxPts[i]!.close);
      if (c.cmp(highest) > 0) highest = c;
    }
    ath = price.cmp(highest) > 0;
  }

  // Plateau: 3-month price change from cached 6M daily history within ±3% (R55, E17)
  let plateau = false;
  const dailyPts = buckets['1Y']?.points;
  if (dailyPts && dailyPts.length > 0) {
    const cutoff6M = horizonCutoffNyDate('6M', now)!;
    const pts6M = dailyPts.filter((p) => p.nyDate >= cutoff6M);
    if (pts6M.length > 0) {
      const todayNy = toNewYorkDateString(now);
      const targetDate = addCalendarDays(todayNy, -91); // ~3 months ago
      // Require history spanning back close to 3 months ago
      const earliest = pts6M[0]!.nyDate;
      if (daysBetween(earliest, targetDate) >= -14) {
        let best = pts6M[0]!;
        let bestDist = Math.abs(daysBetween(best.nyDate, targetDate));
        for (let i = 1; i < pts6M.length; i++) {
          const dist = Math.abs(daysBetween(pts6M[i]!.nyDate, targetDate));
          if (dist < bestDist) {
            best = pts6M[i]!;
            bestDist = dist;
          }
        }
        const close3m = Decimal.from(best.close);
        if (close3m.isPositive()) {
          const delta = Rational.fromDecimals(price.sub(close3m), close3m).abs();
          // |delta| <= 3/100 (0.03)
          plateau = delta.num * 100n <= delta.den * 3n;
        }
      }
    }
  }

  return { ath, plateau };
}

// --- Analysts (R72–R74, D17, E31) ---

export interface ConsensusResult {
  label: ConsensusLabel;
  tone: 'pos' | 'neutral' | 'neg';
  mean: Rational;
  meanFormatted: string;
  total: number;
  month: AnalystRatingMonth;
}

export function computeConsensus(month: AnalystRatingMonth): ConsensusResult | null {
  const total = month.strongBuy + month.buy + month.hold + month.sell + month.strongSell;
  if (total <= 0) return null;
  const scoreSum =
    1 * month.strongBuy + 2 * month.buy + 3 * month.hold + 4 * month.sell + 5 * month.strongSell;
  const mean = new Rational(BigInt(scoreSum), BigInt(total));

  let label: ConsensusLabel;
  let tone: 'pos' | 'neutral' | 'neg';
  if (scoreSum * 2 <= total * 3) {
    label = 'Strong Buy';
    tone = 'pos';
  } else if (scoreSum * 2 <= total * 5) {
    label = 'Buy';
    tone = 'pos';
  } else if (scoreSum * 2 <= total * 7) {
    label = 'Hold';
    tone = 'neutral';
  } else if (scoreSum * 2 <= total * 9) {
    label = 'Sell';
    tone = 'neg';
  } else {
    label = 'Strong Sell';
    tone = 'neg';
  }

  return {
    label,
    tone,
    mean,
    meanFormatted: mean.toFixed(2),
    total,
    month,
  };
}

export interface AnalystMonthDelta {
  prevMonthLabel: string;
  buyDelta: number;
  holdDelta: number;
  sellDelta: number;
  formatted: string;
}

export function computeAnalystMonthDelta(
  current: AnalystRatingMonth,
  previous: AnalystRatingMonth | undefined,
): AnalystMonthDelta | null {
  if (!previous) return null;
  const buyDelta = current.strongBuy + current.buy - (previous.strongBuy + previous.buy);
  const holdDelta = current.hold - previous.hold;
  const sellDelta = current.sell + current.strongSell - (previous.sell + previous.strongSell);
  const parts: string[] = [];
  if (buyDelta !== 0) parts.push(`${buyDelta > 0 ? '+' : ''}${buyDelta} Buy`);
  if (holdDelta !== 0) parts.push(`${holdDelta > 0 ? '+' : ''}${holdDelta} Hold`);
  if (sellDelta !== 0) parts.push(`${sellDelta > 0 ? '+' : ''}${sellDelta} Sell`);
  const prevMonthLabel = formatMonthYear(previous.period);
  return {
    prevMonthLabel,
    buyDelta,
    holdDelta,
    sellDelta,
    formatted: parts.length > 0 ? `vs ${prevMonthLabel}: ${parts.join(', ')}` : `vs ${prevMonthLabel}: no change`,
  };
}

/** R102: show the full Strong Buy to Strong Sell scale, including zero counts. */
export function buildAnalystDistribution(month: AnalystRatingMonth | undefined) {
  if (!month) return null;
  const bars = [
    { label: 'Strong Buy', count: month.strongBuy, tone: 'pos' },
    { label: 'Buy', count: month.buy, tone: 'pos' },
    { label: 'Hold', count: month.hold, tone: 'neutral' },
    { label: 'Sell', count: month.sell, tone: 'neg' },
    { label: 'Strong Sell', count: month.strongSell, tone: 'neg' },
  ] as const;
  const peak = Math.max(...bars.map(bar => bar.count));
  return peak > 0 ? { bars, peak } : null;
}

export function formatAnalystsLine(analysts: AnalystData | undefined): string | null {
  if (!analysts || analysts.recommendations.length === 0) return null;
  const latest = analysts.recommendations[0]!;
  const consensus = computeConsensus(latest);
  if (!consensus) return null;

  const counts: string[] = [];
  if (latest.strongBuy > 0) counts.push(`${latest.strongBuy} Strong Buy`);
  if (latest.buy > 0) counts.push(`${latest.buy} Buy`);
  if (latest.hold > 0) counts.push(`${latest.hold} Hold`);
  if (latest.sell > 0) counts.push(`${latest.sell} Sell`);
  if (latest.strongSell > 0) counts.push(`${latest.strongSell} Strong Sell`);

  const monthStr = formatMonthYear(latest.period);
  const delta = computeAnalystMonthDelta(latest, analysts.recommendations[1]);
  const hasDeltaChanges =
    delta !== null && (delta.buyDelta !== 0 || delta.holdDelta !== 0 || delta.sellDelta !== 0);
  const meta = hasDeltaChanges ? `${monthStr} · ${delta.formatted}` : monthStr;

  return `${consensus.label}: ${counts.join(' · ')} (${meta})`;
}

export interface EpsSurpriseInfo {
  quarterLabel: string;
  surprisePercent: string;
  sign: 'pos' | 'neg' | 'zero';
  line: string;
}

export function computeEpsSurprise(q: EpsQuarter): EpsSurpriseInfo | null {
  const est = Decimal.from(q.estimate);
  if (est.isZero()) return null; // R74: no line when estimate is 0
  const act = Decimal.from(q.actual);
  const ratio = Rational.fromDecimals(act.sub(est), est.abs());
  const fmt = formatSignedPercent(ratio, 2);
  const quarterLabel = `Q${q.quarter} ${q.year}`;
  let line: string;
  if (fmt.sign === 'zero') {
    line = `${quarterLabel}: EPS in line with the estimate`;
  } else if (fmt.sign === 'pos') {
    line = `${quarterLabel}: EPS beat by ${fmt.text}`;
  } else {
    line = `${quarterLabel}: EPS missed by ${fmt.text}`;
  }
  return {
    quarterLabel,
    surprisePercent: fmt.text,
    sign: fmt.sign,
    line,
  };
}

// --- Peers (R60, R61, R63, E20, E21) ---

export interface EffectivePeersResult {
  source: 'manual' | 'auto' | 'etf';
  peers: string[];
}

export function getEffectivePeers(
  ticker: string,
  heldSet: ReadonlySet<string>,
  tickerEvents: TickerEvents | undefined,
  peerOverrides: Readonly<Record<string, string[]>>,
): EffectivePeersResult {
  const manual = peerOverrides[ticker];
  if (manual && manual.length > 0) {
    return {
      source: 'manual',
      peers: manual.filter((p) => !heldSet.has(p)).slice(0, MAX_PEERS),
    };
  }
  if (tickerEvents?.isEtf) {
    return { source: 'etf', peers: [] };
  }
  const auto = tickerEvents?.autoPeers ?? [];
  return {
    source: 'auto',
    peers: auto.filter((p) => !heldSet.has(p)).slice(0, MAX_PEERS),
  };
}

// --- Upcoming Strip (R56, R59, R61, E16, E19, E20) ---

export interface UpcomingStripItem {
  kind: 'held-earnings' | 'fomc' | 'peer-earnings' | 'reminder' | 'alert' | 'fomc-error';
  date?: string; // YYYY-MM-DD for dated items
  text: string;
  ticker?: string;
}

export function buildUpcomingStrip(
  holdings: readonly Holding[],
  eventsCache: EventsCache,
  alertsByTicker: Readonly<Record<string, ActiveAlerts>>,
  peerOverrides: Readonly<Record<string, string[]>>,
  now: number = Date.now(),
  reminders: readonly Reminder[] = [],
): UpcomingStripItem[] {
  const todayNy = toNewYorkDateString(now);
  const max30 = addCalendarDays(todayNy, 30);
  const max3M = addCalendarDays(todayNy, 92);
  const heldSet = new Set(holdings.map((h) => h.ticker));
  const datedItems: UpcomingStripItem[] = [];

  // 1. Held earnings in next 30 days (R56)
  for (const h of holdings) {
    const te = eventsCache.tickers[h.ticker];
    const nextE = getNextUpcomingEarnings(te?.earnings, todayNy, 30);
    if (!nextE || nextE.date > max30) continue;
    const timing = formatEarningsHour(nextE.hour);
    const nameBit = te?.name ? ` ${te.name}` : '';
    const timingBit = timing ? ` (${timing})` : '';
    datedItems.push({
      kind: 'held-earnings',
      date: nextE.date,
      ticker: h.ticker,
      text: `${formatIsoDateMonthDay(nextE.date)} · ${h.ticker}${nameBit} earnings${timingBit}`,
    });
  }

  // 2. FOMC rate decisions in next 30 days (R56, R59)
  const fomc3M = eventsCache.fomc.meetings.filter((m) => m.date >= todayNy && m.date <= max3M);
  for (const m of fomc3M) {
    if (m.date > max30) continue;
    const projBit = m.hasProjections ? ' (with projections)' : '';
    datedItems.push({
      kind: 'fomc',
      date: m.date,
      text: `${formatIsoDateMonthDay(m.date)} · FOMC rate decision${projBit}`,
    });
  }

  // 3. Peer earnings in next 30 days (R56, R61)
  const peerHolders = new Map<string, string[]>();
  for (const h of holdings) {
    const eff = getEffectivePeers(h.ticker, heldSet, eventsCache.tickers[h.ticker], peerOverrides);
    for (const p of eff.peers) {
      const list = peerHolders.get(p) ?? [];
      if (!list.includes(h.ticker)) list.push(h.ticker);
      peerHolders.set(p, list);
    }
  }
  for (const [peer, holders] of peerHolders.entries()) {
    const pm = eventsCache.peers[peer];
    const nextE = getNextUpcomingEarnings(pm?.earnings, todayNy, 30);
    if (!nextE || nextE.date > max30) continue;
    const timing = formatEarningsHour(nextE.hour);
    const nameBit = pm?.name ? ` ${pm.name}` : '';
    const timingBit = timing ? ` (${timing})` : '';
    datedItems.push({
      kind: 'peer-earnings',
      date: nextE.date,
      ticker: peer,
      text: `${formatIsoDateMonthDay(nextE.date)} · ${peer}${nameBit} earnings${timingBit} · peer of ${holders.join(', ')}`,
    });
  }

  // 3b. Reminders whose next occurrence is within 30 days (R99)
  for (const { reminder, date } of upcomingReminders(reminders, todayNy, 30)) {
    datedItems.push({
      kind: 'reminder',
      date,
      ...(reminder.ticker ? { ticker: reminder.ticker } : {}),
      text: `${formatIsoDateMonthDay(date)} · ${reminderLabel(reminder)}`,
    });
  }

  // Sort dated items chronologically; within same date: held earnings, FOMC, peer earnings, reminders
  const kindOrder: Record<UpcomingStripItem['kind'], number> = {
    'held-earnings': 0,
    fomc: 1,
    'peer-earnings': 2,
    reminder: 3,
    alert: 4,
    'fomc-error': 5,
  };
  datedItems.sort((a, b) => {
    const dc = (a.date ?? '').localeCompare(b.date ?? '');
    if (dc !== 0) return dc;
    return kindOrder[a.kind] - kindOrder[b.kind];
  });

  // 4. Active alerts (R55, R56)
  const alertItems: UpcomingStripItem[] = [];
  for (const h of holdings) {
    const alerts = alertsByTicker[h.ticker];
    if (!alerts) continue;
    const name = eventsCache.tickers[h.ticker]?.name;
    const nameBit = name ? ` ${name}` : '';
    if (alerts.ath) {
      alertItems.push({
        kind: 'alert',
        ticker: h.ticker,
        text: `${h.ticker}${nameBit} · All-time high`,
      });
    }
    if (alerts.plateau) {
      alertItems.push({
        kind: 'alert',
        ticker: h.ticker,
        text: `${h.ticker}${nameBit} · Plateau (±3% / 3M)`,
      });
    }
  }

  const result = [...datedItems, ...alertItems];

  // 5. FOMC error note if an update was attempted and no meetings fall in next 3 months (R59)
  const fomcAttempted = eventsCache.fomc.fetchedAt !== null || eventsCache.fomc.failedAt !== null;
  if (fomcAttempted && fomc3M.length === 0) {
    result.push({ kind: 'fomc-error', text: "Couldn't update FOMC dates" });
  }

  return result;
}

// --- Row Pills (R56, R65, R73, R75) ---

export interface RowPill {
  kind: 'ath' | 'plateau' | 'earnings' | 'analysts' | 'news';
  label: string;
  tone: 'pos' | 'neg' | 'amber' | 'neutral' | 'held-earnings' | 'alert';
  title: string;
  srPrefix?: string;
  srSuffix?: string;
}

export function buildRowPills(
  ticker: string,
  te: TickerEvents | undefined,
  alerts: ActiveAlerts | undefined,
  now: number = Date.now(),
): RowPill[] {
  const pills: RowPill[] = [];
  const todayNy = toNewYorkDateString(now);

  if (alerts?.ath) {
    pills.push({
      kind: 'ath',
      label: 'ATH',
      tone: 'alert',
      title: `${ticker}: All-time high (above every cached close)`,
      srSuffix: ' (all-time high)',
    });
  }

  if (alerts?.plateau) {
    pills.push({
      kind: 'plateau',
      label: 'Plateau',
      tone: 'neutral',
      title: `${ticker}: 3-month price change is within ±3%`,
    });
  }

  // Next earnings pill (R56, R75, E16)
  const nextE = getNextUpcomingEarnings(te?.earnings, todayNy, 92);
  if (nextE) {
    const dateLabel = formatIsoDateMonthDay(nextE.date);
    const timing = formatEarningsHour(nextE.hour);
    const timingBit = timing ? ` (${timing})` : '';
    pills.push({
      kind: 'earnings',
      label: dateLabel,
      tone: 'held-earnings',
      title: `Earnings ${dateLabel}${timingBit}`,
      srPrefix: 'Earnings ',
    });
  }

  // Analyst consensus pill (R73, R75, E31)
  if (te && !te.isEtf && te.analysts && te.analysts.recommendations.length > 0) {
    const consensus = computeConsensus(te.analysts.recommendations[0]!);
    if (consensus) {
      const monthStr = formatMonthYear(consensus.month.period);
      const line = formatAnalystsLine(te.analysts) ?? consensus.label;
      pills.push({
        kind: 'analysts',
        label: consensus.label,
        tone: consensus.tone,
        title: `Analyst consensus, ${monthStr}: ${line}`,
        srPrefix: 'Analysts: ',
      });
    }
  }

  // News sentiment pill (R65, R75, E22) — none for Neutral
  const digest = te?.newsDigest;
  if (digest && digest.sentiment !== 'Neutral') {
    const tone =
      digest.sentiment === 'Positive'
        ? 'pos'
        : digest.sentiment === 'Negative'
          ? 'neg'
          : 'amber';
    pills.push({
      kind: 'news',
      label: 'News',
      tone,
      title: `${digest.sentiment} news: ${digest.summary}`,
      srSuffix: ` (${digest.sentiment.toLowerCase()} news)`,
    });
  }

  return pills;
}

// --- Notifications (R57, R62, R66, E19, E22) ---

export interface PendingNotification {
  title: string;
  body: string;
  tag: string;
}

export function evaluateNotifications(
  holdings: readonly Holding[],
  eventsCache: EventsCache,
  alertsByTicker: Readonly<Record<string, ActiveAlerts>>,
  peerOverrides: Readonly<Record<string, string[]>>,
  now: number = Date.now(),
  reminders: readonly Reminder[] = [],
): { notifications: PendingNotification[]; nextHistory: NotificationHistory } {
  const todayNy = toNewYorkDateString(now);
  const tomorrowNy = addCalendarDays(todayNy, 1);
  const heldSet = new Set(holdings.map((h) => h.ticker));

  const nextHistory: NotificationHistory = {
    sent: { ...eventsCache.notifications.sent },
    plateauActive: { ...eventsCache.notifications.plateauActive },
    newsNegActive: { ...eventsCache.notifications.newsNegActive },
  };
  const notifications: PendingNotification[] = [];

  for (const h of holdings) {
    const t = h.ticker;
    const te = eventsCache.tickers[t];
    const alerts = alertsByTicker[t];

    // ATH: at most once per day per ticker (R57)
    if (alerts?.ath) {
      const key = `ath:${t}:${todayNy}`;
      if (!nextHistory.sent[key]) {
        nextHistory.sent[key] = now;
        notifications.push({
          title: `${t}: All-time high`,
          body: `${t} is above every cached closing price.`,
          tag: key,
        });
      }
    }

    // Plateau: once when newly active, again only after it has ended (R57)
    if (alerts) {
      if (alerts.plateau) {
        if (!nextHistory.plateauActive[t]) {
          nextHistory.plateauActive[t] = true;
          notifications.push({
            title: `${t}: Price plateau`,
            body: `${t} is within ±3% of its close 3 months ago.`,
            tag: `plateau:${t}:${todayNy}`,
          });
        }
      } else {
        nextHistory.plateauActive[t] = false;
      }
    }

    // Held earnings on today or tomorrow, once each (R57)
    for (const e of te?.earnings ?? []) {
      if (e.date !== todayNy && e.date !== tomorrowNy) continue;
      const key = `earnings:${t}:${e.date}`;
      if (!nextHistory.sent[key]) {
        nextHistory.sent[key] = now;
        const when = e.date === todayNy ? 'today' : 'tomorrow';
        const timing = formatEarningsHour(e.hour);
        notifications.push({
          title: `${t} earnings ${when}`,
          body: `${t} reports earnings on ${formatIsoDateMonthDay(e.date)}${timing ? ` (${timing})` : ''}.`,
          tag: key,
        });
      }
    }

    // Negative news sentiment: once when becoming Negative, again only after stopping (R66)
    const digest = te?.newsDigest;
    if (digest) {
      if (digest.sentiment === 'Negative') {
        if (!nextHistory.newsNegActive[t]) {
          nextHistory.newsNegActive[t] = true;
          notifications.push({
            title: `${t}: Negative news`,
            body: digest.summary,
            tag: `news-neg:${t}:${todayNy}`,
          });
        }
      } else {
        nextHistory.newsNegActive[t] = false;
      }
    }
  }

  // Peer earnings on today or tomorrow, once each (R62)
  const peerHolders = new Map<string, string[]>();
  for (const h of holdings) {
    const eff = getEffectivePeers(h.ticker, heldSet, eventsCache.tickers[h.ticker], peerOverrides);
    for (const p of eff.peers) {
      const list = peerHolders.get(p) ?? [];
      if (!list.includes(h.ticker)) list.push(h.ticker);
      peerHolders.set(p, list);
    }
  }
  for (const [peer, holders] of peerHolders.entries()) {
    for (const e of eventsCache.peers[peer]?.earnings ?? []) {
      if (e.date !== todayNy && e.date !== tomorrowNy) continue;
      const key = `peer-earnings:${peer}:${e.date}`;
      if (!nextHistory.sent[key]) {
        nextHistory.sent[key] = now;
        const when = e.date === todayNy ? 'today' : 'tomorrow';
        const timing = formatEarningsHour(e.hour);
        notifications.push({
          title: `${peer} earnings ${when} (peer of ${holders.join(', ')})`,
          body: `${peer} reports on ${formatIsoDateMonthDay(e.date)}${timing ? ` (${timing})` : ''}.`,
          tag: key,
        });
      }
    }
  }

  // FOMC rate decisions: day before AND day of (R59, E19)
  for (const m of eventsCache.fomc.meetings) {
    if (m.date !== todayNy && m.date !== tomorrowNy) continue;
    const key = `fomc:${m.date}:${todayNy}`;
    if (!nextHistory.sent[key]) {
      nextHistory.sent[key] = now;
      const when = m.date === todayNy ? 'today' : 'tomorrow';
      const proj = m.hasProjections ? ' (with projections)' : '';
      notifications.push({
        title: `FOMC rate decision ${when}`,
        body: `FOMC rate decision on ${formatIsoDateMonthDay(m.date)}${proj}.`,
        tag: key,
      });
    }
  }

  // Reminders on today or tomorrow, once per occurrence (R100)
  for (const { reminder, date } of upcomingReminders(reminders, todayNy, 1)) {
    const key = `reminder:${reminder.id}:${date}`;
    if (!nextHistory.sent[key]) {
      nextHistory.sent[key] = now;
      const when = date === todayNy ? 'today' : 'tomorrow';
      notifications.push({
        title: `Reminder ${when}: ${reminder.ticker ? `${reminder.ticker} · ` : ''}${reminder.text}`,
        body: `${formatIsoDateMonthDay(date)} · ${reminderLabel(reminder)}`,
        tag: key,
      });
    }
  }

  return { notifications, nextHistory };
}

// --- Cache Pruning & Key-Change Backoff Resets (R5, R60, R78, E34) ---

export function pruneEventsCache(
  cache: EventsCache,
  holdings: readonly Holding[],
  peerOverrides: Readonly<Record<string, string[]>>,
): EventsCache {
  const heldSet = new Set(holdings.map((h) => h.ticker));
  const nextTickers: EventsCache['tickers'] = {};
  for (const h of holdings) {
    if (cache.tickers[h.ticker]) {
      nextTickers[h.ticker] = cache.tickers[h.ticker]!;
    }
  }

  const neededPeers = new Set<string>();
  for (const h of holdings) {
    const eff = getEffectivePeers(h.ticker, heldSet, nextTickers[h.ticker], peerOverrides);
    for (const p of eff.peers) neededPeers.add(p);
  }
  const nextPeers: EventsCache['peers'] = {};
  for (const p of neededPeers) {
    if (cache.peers[p]) {
      nextPeers[p] = cache.peers[p]!;
    }
  }

  const plateauActive: Record<string, boolean> = {};
  const newsNegActive: Record<string, boolean> = {};
  for (const h of holdings) {
    if (cache.notifications.plateauActive[h.ticker] !== undefined) {
      plateauActive[h.ticker] = cache.notifications.plateauActive[h.ticker]!;
    }
    if (cache.notifications.newsNegActive[h.ticker] !== undefined) {
      newsNegActive[h.ticker] = cache.notifications.newsNegActive[h.ticker]!;
    }
  }

  return {
    tickers: nextTickers,
    peers: nextPeers,
    fomc: cache.fomc,
    notifications: {
      sent: { ...cache.notifications.sent },
      plateauActive,
      newsNegActive,
    },
  };
}

export function clearFinnhubFailureWaits(cache: EventsCache): void {
  for (const te of Object.values(cache.tickers)) {
    delete te.profileFailedAt;
    delete te.earningsFailedAt;
    delete te.newsFailedAt;
    delete te.peersFailedAt;
    delete te.analystsFailedAt;
  }
  for (const pm of Object.values(cache.peers)) {
    delete pm.nameFailedAt;
    delete pm.earningsFailedAt;
  }
}

export function clearGeminiFailureWaits(cache: EventsCache): void {
  for (const te of Object.values(cache.tickers)) {
    delete te.newsDigestFailedAt;
  }
}

// --- Background Events Orchestrator (R54, R59, R60, R61, R65, R72) ---

function isDue(fetchedAt: number | undefined, failedAt: number | undefined, ttlMs: number, now: number): boolean {
  if (failedAt !== undefined && now - failedAt < FAIL_RETRY_MS) return false;
  if (fetchedAt === undefined) return true;
  return now - fetchedAt >= ttlMs;
}

export interface EventsSyncOptions {
  holdings: readonly Holding[];
  peerOverrides: Readonly<Record<string, string[]>>;
  finnhubKey: string;
  geminiKey: string;
  geminiModel: string;
  cache: EventsCache;
  limiter: RateLimiter;
  onUpdate: () => void;
  fetchImpl?: FetchLike;
  nowFn?: () => number;
  signal?: AbortSignal;
}

/**
 * Refreshes due FOMC, earnings, news, profile/names, peers, peer earnings, analysts,
 * and batched AI news digests in background priority order (R54, R59, R60, R61, R65, R72).
 */
export async function syncEventsBackground(opts: EventsSyncOptions): Promise<void> {
  const { holdings, peerOverrides, finnhubKey, geminiKey, geminiModel, cache, limiter, onUpdate } = opts;
  const fetchImpl = opts.fetchImpl ?? fetch;
  const nowFn = opts.nowFn ?? Date.now;
  const signal = opts.signal;
  const heldSet = new Set(holdings.map((h) => h.ticker));

  const ensureTicker = (ticker: string): TickerEvents => {
    let te = cache.tickers[ticker];
    if (!te) {
      te = {};
      cache.tickers[ticker] = te;
    }
    return te;
  };

  // 1. FOMC schedule (via local server, does not use Finnhub quota) (R59, D13)
  {
    const now = nowFn();
    const fomcDue = isDue(
      cache.fomc.fetchedAt ?? undefined,
      cache.fomc.failedAt ?? undefined,
      DAY_MS,
      now,
    );
    if (fomcDue) {
      const res = await fetchFomcMeetings(fetchImpl, signal);
      const tNow = nowFn();
      if (res.ok) {
        cache.fomc.meetings = res.meetings;
        cache.fomc.fetchedAt = tNow;
        cache.fomc.failedAt = null;
      } else {
        cache.fomc.failedAt = tNow;
      }
      onUpdate();
    }
  }

  if (!finnhubKey) {
    // Still run Gemini digest if cached news exists without a digest
    await syncPendingNewsDigests(holdings, cache, geminiKey, geminiModel, onUpdate, fetchImpl, nowFn, signal);
    return;
  }

  // 2. Priority 1: Held earnings (daily) and news (every 3h) (R54, R72)
  for (const h of holdings) {
    if (signal?.aborted) return;
    const te = ensureTicker(h.ticker);

    if (isDue(te.earningsFetchedAt, te.earningsFailedAt, DAY_MS, nowFn())) {
      const res = await limiter.schedule(
        () => fetchTickerEarnings(h.ticker, finnhubKey, nowFn(), fetchImpl, signal),
        signal,
      );
      const tNow = nowFn();
      if (res.ok) {
        te.earnings = res.earnings;
        te.earningsFetchedAt = tNow;
        delete te.earningsFailedAt;
      } else {
        te.earningsFailedAt = tNow;
      }
      onUpdate();
    }

    if (signal?.aborted) return;

    if (isDue(te.newsFetchedAt, te.newsFailedAt, THREE_HOURS_MS, nowFn())) {
      const res = await limiter.schedule(
        () => fetchCompanyNews(h.ticker, finnhubKey, nowFn(), fetchImpl, signal),
        signal,
      );
      const tNow = nowFn();
      if (res.ok) {
        te.news = res.news;
        te.newsFetchedAt = tNow;
        delete te.newsFailedAt;
      } else {
        te.newsFailedAt = tNow;
      }
      onUpdate();
    }
  }

  // Run batched AI news digest as soon as headlines are up to date (R65)
  if (!signal?.aborted) {
    await syncPendingNewsDigests(holdings, cache, geminiKey, geminiModel, onUpdate, fetchImpl, nowFn, signal);
  }

  // 3. Priority 2: Company profile / ETF name & automatic peers (weekly, R56, R60, D14)
  for (const h of holdings) {
    if (signal?.aborted) return;
    const te = ensureTicker(h.ticker);

    if (isDue(te.profileFetchedAt, te.profileFailedAt, WEEK_MS, nowFn())) {
      const prof = await limiter.schedule(
        () => fetchStockProfile(h.ticker, finnhubKey, fetchImpl, signal),
        signal,
      );
      const tNow = nowFn();
      if (prof.ok) {
        te.isEtf = prof.isEtf;
        if (prof.name) {
          te.name = prof.name;
          te.profileFetchedAt = tNow;
          delete te.profileFailedAt;
        } else {
          // ETF/fund fallback via /search (D14)
          const srch = await limiter.schedule(
            () => fetchSymbolSearchName(h.ticker, finnhubKey, fetchImpl, signal),
            signal,
          );
          if (srch.ok) {
            te.name = srch.name;
            te.profileFetchedAt = nowFn();
            delete te.profileFailedAt;
          } else {
            te.profileFailedAt = nowFn();
          }
        }
      } else {
        te.profileFailedAt = tNow;
      }
      onUpdate();
    }

    if (signal?.aborted) return;

    if (!te.isEtf && isDue(te.peersFetchedAt, te.peersFailedAt, WEEK_MS, nowFn())) {
      const peersRes = await limiter.schedule(
        () => fetchStockPeers(h.ticker, finnhubKey, fetchImpl, signal),
        signal,
      );
      const tNow = nowFn();
      if (peersRes.ok) {
        te.autoPeers = peersRes.peers;
        te.peersFetchedAt = tNow;
        delete te.peersFailedAt;
      } else {
        te.peersFailedAt = tNow;
      }
      onUpdate();
    }
  }

  // 4. Priority 3: Analysts (weekly, skip ETFs, R72, D17 — never delays earnings/news)
  for (const h of holdings) {
    if (signal?.aborted) return;
    const te = ensureTicker(h.ticker);
    if (te.isEtf) continue;

    if (isDue(te.analysts?.fetchedAt, te.analystsFailedAt, WEEK_MS, nowFn())) {
      const [recRes, epsRes] = await Promise.all([
        limiter.schedule(
          () => fetchAnalystRecommendations(h.ticker, finnhubKey, fetchImpl, signal),
          signal,
        ),
        limiter.schedule(
          () => fetchAnalystEarnings(h.ticker, finnhubKey, fetchImpl, signal),
          signal,
        ),
      ]);
      const tNow = nowFn();
      if (recRes.ok && epsRes.ok) {
        te.analysts = {
          recommendations: recRes.recommendations,
          earnings: epsRes.earnings,
          fetchedAt: tNow,
        };
        delete te.analystsFailedAt;
      } else {
        // Keep last loaded data and retry later (R72)
        te.analystsFailedAt = tNow;
      }
      onUpdate();
    }
  }

  // 5. Priority 4: Active peers' earnings (daily) and names (weekly) (R61, D14)
  const activePeers = new Set<string>();
  for (const h of holdings) {
    const eff = getEffectivePeers(h.ticker, heldSet, cache.tickers[h.ticker], peerOverrides);
    for (const p of eff.peers) activePeers.add(p);
  }

  for (const peer of activePeers) {
    if (signal?.aborted) return;
    let pm = cache.peers[peer];
    if (!pm) {
      pm = {};
      cache.peers[peer] = pm;
    }

    if (isDue(pm.earningsFetchedAt, pm.earningsFailedAt, DAY_MS, nowFn())) {
      const res = await limiter.schedule(
        () => fetchTickerEarnings(peer, finnhubKey, nowFn(), fetchImpl, signal),
        signal,
      );
      const tNow = nowFn();
      if (res.ok) {
        pm.earnings = res.earnings;
        pm.earningsFetchedAt = tNow;
        delete pm.earningsFailedAt;
      } else {
        pm.earningsFailedAt = tNow;
      }
      onUpdate();
    }

    if (signal?.aborted) return;

    if (isDue(pm.nameFetchedAt, pm.nameFailedAt, WEEK_MS, nowFn())) {
      const prof = await limiter.schedule(
        () => fetchStockProfile(peer, finnhubKey, fetchImpl, signal),
        signal,
      );
      const tNow = nowFn();
      if (prof.ok) {
        if (prof.name) {
          pm.name = prof.name;
          pm.nameFetchedAt = tNow;
          delete pm.nameFailedAt;
        } else {
          const srch = await limiter.schedule(
            () => fetchSymbolSearchName(peer, finnhubKey, fetchImpl, signal),
            signal,
          );
          if (srch.ok) {
            pm.name = srch.name;
            pm.nameFetchedAt = nowFn();
            delete pm.nameFailedAt;
          } else {
            pm.nameFailedAt = nowFn();
          }
        }
      } else {
        pm.nameFailedAt = tNow;
      }
      onUpdate();
    }
  }
}

export async function syncPendingNewsDigests(
  holdings: readonly Holding[],
  cache: EventsCache,
  geminiKey: string,
  geminiModel: string,
  onUpdate: () => void,
  fetchImpl: FetchLike = fetch,
  nowFn: () => number = Date.now,
  signal?: AbortSignal,
): Promise<void> {
  if (!geminiKey) return;
  const now = nowFn();
  const batch: DigestRequestTicker[] = [];

  for (const h of holdings) {
    const te = cache.tickers[h.ticker];
    if (!te || !te.news || te.news.length === 0) continue;
    const hash = computeHeadlinesHash(te.news);
    if (te.newsDigest && te.newsDigest.headlinesHash === hash) continue;
    if (te.newsDigestFailedAt !== undefined && now - te.newsDigestFailedAt < FAIL_RETRY_MS) {
      continue;
    }
    batch.push({
      ticker: h.ticker,
      name: te.name ?? null,
      news: te.news,
      headlinesHash: hash,
    });
  }

  if (batch.length === 0) return;

  const res = await fetchNewsDigest(batch, geminiKey, geminiModel, fetchImpl, nowFn, signal);
  const tNow = nowFn();
  if (!res.ok) {
    for (const item of batch) {
      const te = cache.tickers[item.ticker];
      if (te) te.newsDigestFailedAt = tNow;
    }
    onUpdate();
    return;
  }

  for (const item of batch) {
    const te = cache.tickers[item.ticker];
    if (!te) continue;
    const digest = res.digests[item.ticker];
    if (digest) {
      te.newsDigest = digest;
      delete te.newsDigestFailedAt;
    } else {
      // Missing/invalid entry ignored & retried after 30 minutes (D15)
      te.newsDigestFailedAt = tNow;
    }
  }
  onUpdate();
}
