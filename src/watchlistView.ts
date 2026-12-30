import { formatAxisLabel, formatHourLabel } from './chartView.js';
import { formatIsoDateFull } from './logic.js';
import { strategyRun, type WatchlistPoint, type WatchlistSnapshot } from './watchlist.js';

const groups = ['best', 'worst', 'spy', 'strategy'] as const;
const labels = { best: 'Best 10', worst: 'Worst 10', spy: 'S&P 500 (SPY)', strategy: 'Strategy' };

export function strategyHint(date: string): string {
  const run = strategyRun(date);
  if (!run) return 'No frozen selection for this session.';
  const positions = run.tickers.length ? `${run.tickers.join(' · ')} (10% each, −1% stop)` : 'No qualifying picks';
  return `${run.replay ? 'Retrospective replay' : 'Frozen selection'} v${run.version} · ${positions} · ${100 - run.tickers.length * 10}% starting cash` +
    (run.tickers.length ? ' · Return on total starting capital' : '') +
    (run.partialResearch ? ' · Partial research coverage' : '');
}
const clock = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/Los_Angeles', hour: 'numeric', minute: '2-digit', second: '2-digit', timeZoneName: 'short',
});
const number = new Intl.NumberFormat('en-US', {
  signDisplay: 'exceptZero', minimumFractionDigits: 2, maximumFractionDigits: 2,
});

export function watchlistReturn(value: number | null): string {
  return value === null ? '—' : `${number.format(value)}%`;
}

export function stopLabel(point: WatchlistPoint): string {
  return point.stops.length ? `−1% stops: ${point.stops.join(', ')}` : '';
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls = '', text = '') {
  const node = document.createElement(tag);
  node.className = cls;
  node.textContent = text;
  return node;
}

function svg<K extends keyof SVGElementTagNameMap>(tag: K, attrs: Record<string, string | number>) {
  const node = document.createElementNS('http://www.w3.org/2000/svg', tag);
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, String(v));
  return node;
}

// Percent coordinates let the plot grow taller on narrow screens without scaling text or dots.
export function watchlistScale({ points, open, close }: WatchlistSnapshot) {
  let low = 0, high = 0;
  for (const p of points) {
    for (const key of groups) {
      low = Math.min(low, p[key] ?? 0);
      high = Math.max(high, p[key] ?? 0);
    }
  }
  const margin = Math.max(0.01, (high - low) * 0.08);
  const x = (time: number) => 1 + 98 * (time - open) / (close - open);
  const y = (value: number) => 100 * (high + margin - value) / (high - low + 2 * margin);
  function nearest(percent: number) {
    let index = 0;
    for (let i = 1; i < points.length; i++) {
      if (Math.abs(x(points[i]!.time) - percent) < Math.abs(x(points[index]!.time) - percent)) index = i;
    }
    return index;
  }
  return { x, y, nearest };
}

export class WatchlistView {
  private readonly date = el('span', 'chart-subtitle');
  private readonly message = el('div', 'wl-note', 'Loading watchlist…');
  private readonly chart = el('div');
  private readonly legend = el('div', 'wl-legend');
  private readonly plot = el('div', 'wl-plot');
  private readonly lines = svg('svg', { viewBox: '0 0 100 100', preserveAspectRatio: 'none', 'aria-hidden': 'true' });
  private readonly saleDots = el('div', 'wl-sales');
  private readonly cursor = el('div', 'wl-cursor');
  private readonly tip = el('div', 'chart-tooltip wl-tip');
  private readonly zero = el('span', 'wl-zero', '0%');
  private readonly axis = el('div', 'chart-xaxis');
  private readonly details = el('details', 'wl-details');
  private readonly summary = el('summary');
  private readonly members = el('div');
  private snapshot?: WatchlistSnapshot;
  private scale!: ReturnType<typeof watchlistScale>;
  private pending?: WatchlistSnapshot;
  private selected: number | null = null;

  constructor(root: HTMLElement) {
    root.classList.add('chart-panel', 'tabular');
    const header = el('div', 'wl-row');
    const title = el('div', 'wl-title');
    title.append(el('h2', '', 'Watchlist'), el('span', 'chart-subtitle', 'Equal-weight groups vs. SPY since the IEX open'));
    header.append(title, this.date);
    this.message.setAttribute('role', 'status');
    this.plot.tabIndex = 0;
    this.plot.setAttribute('role', 'slider');
    this.plot.setAttribute('aria-label', 'Watchlist returns. Use arrow keys to inspect, Escape to resume.');
    this.plot.setAttribute('aria-valuemin', '0');
    this.saleDots.setAttribute('aria-hidden', 'true');
    this.plot.append(this.lines, this.zero, this.saleDots, this.cursor, this.tip);
    this.chart.append(this.legend, this.plot, this.axis);
    this.chart.hidden = this.details.hidden = true;
    this.details.append(this.summary, this.members);
    const footer = el('div', 'wl-row chart-subtitle');
    footer.append(this.details, el('span', '', 'Alpaca · IEX'));
    root.replaceChildren(header, this.message, this.chart, footer);

    const inspect = (e: PointerEvent) => {
      const marker = e.target instanceof HTMLElement ? e.target.dataset.saleIndex : undefined;
      const { left, width } = this.plot.getBoundingClientRect();
      this.select(marker !== undefined ? Number(marker) : this.scale.nearest((e.clientX - left) / width * 100));
    };
    this.plot.onpointerdown = e => {
      this.plot.focus({ preventScroll: true });
      inspect(e);
    };
    this.plot.onpointermove = inspect;
    this.plot.onpointerleave = e => { if (e.pointerType !== 'touch') this.select(null); };
    this.plot.onpointerup = e => { if (e.pointerType === 'touch') this.select(null); };
    this.plot.onpointercancel = this.plot.onblur = () => this.select(null);
    this.plot.onkeydown = e => {
      const last = this.snapshot!.points.length - 1;
      switch (e.key) {
        case 'Home': this.select(0); break;
        case 'End': this.select(last); break;
        case 'ArrowDown': case 'ArrowLeft': this.select(Math.max(0, (this.selected ?? last) - 1)); break;
        case 'ArrowUp': case 'ArrowRight': this.select(Math.min(last, (this.selected ?? -1) + 1)); break;
        case 'Escape': this.select(null); break;
        default: return;
      }
      e.preventDefault();
    };
  }

  render(s: WatchlistSnapshot): void {
    if (!s.asOf || this.snapshot?.date !== s.date) {
      this.selected = null;
      this.pending = undefined;
    }
    if (this.selected !== null) {
      this.pending = s;
      return;
    }
    this.snapshot = s;
    const empty = s.points.length === 0;
    this.chart.hidden = empty;
    this.date.textContent = formatIsoDateFull(s.date);
    const note = s.error ?? (empty ? 'Waiting for opening prices…' : s.covered < 20 ? 'Rankings need 20 stocks.'
      : s.points.at(-1)?.spy === null ? 'SPY unavailable. Showing the watchlist only.' : '');
    this.message.hidden = !note;
    if (this.message.textContent !== note) this.message.textContent = note;
    this.details.hidden = empty;
    if (empty) return;
    const partial = s.covered < s.total;
    const coverage = [`${s.covered}/${s.total} covered`];
    if (partial) coverage.push(`Partial · ${s.missing.length} missing`);
    if (s.stale.length) coverage.push(`${s.stale.length} stale`);
    this.summary.replaceChildren('Current tickers · ', el('span', partial || s.stale.length ? 'wl-warning' : '', coverage.join(' · ')));
    const picks = el('div');
    picks.append(el('strong', '', 'Strategy: '), strategyHint(s.date));
    this.members.replaceChildren(picks);
    if (strategyRun(s.date)?.tickers.length) this.members.append(el('div', '', 'Stopped positions stay in cash. No fees or slippage.'));
    const sales = s.points.filter(p => p.stops.length);
    if (sales.length) {
      this.members.append(el('div', '', 'Dots mark intervals with stop sales, not exact fill times.'));
      for (const p of sales) this.members.append(el('div', '', `Through ${clock.format(p.time)} · ${stopLabel(p)}`));
    }
    if (s.best.length) this.members.append(el('div', '', 'Current leaders and laggards are traced back to the open. SPY tracks the S&P 500 and is not an index quote.'));
    for (const key of ['best', 'worst', 'missing', 'stale'] as const) {
      if (!s[key].length) continue;
      const row = el('div', `wl-${key}`);
      row.append(el('strong', '', `${key[0]!.toUpperCase()}${key.slice(1)}: `), s[key].join(' · '));
      this.members.append(row);
    }
    this.scale = watchlistScale(s);
    this.plot.setAttribute('aria-valuemax', String(s.points.length - 1));
    this.draw(s);
    this.readout();
  }

  private draw(s: WatchlistSnapshot): void {
    const { x, y } = this.scale;
    const hours = el('div', 'chart-hour-labels');
    const endpoint = (time: number) => el('span', '', formatAxisLabel({ time, nyDate: s.date }, '1D'));
    this.axis.replaceChildren(hours, endpoint(s.open), el('span', 'chart-axis-notes'), endpoint(s.close));
    this.lines.replaceChildren();
    const hour = 3_600_000;
    for (let t = (Math.floor(s.open / hour) + 1) * hour; t <= s.close; t += hour) {
      this.lines.append(svg('line', { class: 'chart-gridline is-hour', x1: x(t), x2: x(t), y1: 0, y2: 100 }));
      if (t === s.close) continue;
      const label = el('span', '', formatHourLabel(t, s.close));
      label.style.setProperty('--tick-x', `${x(t)}%`);
      hours.append(label);
    }
    this.zero.style.top = `${y(0)}%`;
    this.lines.append(svg('line', { class: 'chart-prev-close-line', x1: 1, x2: 99, y1: y(0), y2: y(0) }));
    for (const key of groups) {
      let d = '', move = true;
      for (const point of s.points) {
        const v = point[key];
        if (v !== null) d += `${move ? 'M' : 'L'}${x(point.time).toFixed(3)},${y(v).toFixed(3)}`;
        move = v === null;
      }
      if (d) this.lines.append(svg('path', { d, class: `chart-line wl-${key}` }));
    }
    // Keep markers round as the SVG stretches. Simultaneous exits share a counted dot.
    this.saleDots.replaceChildren();
    s.points.forEach((point, index) => {
      const count = point.stops.length;
      if (!count || point.strategy === null) return;
      const dot = el('span', 'wl-sale wl-strategy', count > 1 ? String(count) : '');
      dot.dataset.saleIndex = String(index);
      dot.style.left = `${x(point.time)}%`;
      dot.style.top = `${y(point.strategy)}%`;
      this.saleDots.append(dot);
    });
  }

  private select(index: number | null): void {
    if (this.selected === index) return;
    this.selected = index;
    if (index === null && this.pending) {
      this.render(this.pending);
      this.pending = undefined;
    } else this.readout();
  }

  private readout(): void {
    const s = this.snapshot!;
    const { x, y } = this.scale;
    const index = this.selected ?? s.points.length - 1;
    const point = s.points[index]!;
    const inspecting = this.selected !== null;
    const time = clock.format(inspecting ? point.time : s.asOf);
    const live = !inspecting && s.live && !s.error && !s.stale.length && s.covered === s.total && point.spy !== null;
    this.date.textContent = `${formatIsoDateFull(s.date)} · ${live ? 'Live' : 'As of'} ${clock.format(s.asOf)}`;
    this.tip.hidden = !inspecting;
    this.tip.classList.toggle('is-left', x(point.time) > 50);
    this.tip.replaceChildren(el('strong', '', time));
    this.cursor.classList.toggle('is-active', inspecting);
    this.cursor.style.left = `${x(point.time)}%`;
    this.cursor.replaceChildren();
    this.legend.replaceChildren();
    const text = [time];
    const run = strategyRun(s.date);
    const count = run?.tickers.length;
    let strategyLabel = 'Strategy';
    if (count === 0) strategyLabel += ' · 100% cash';
    else if (count && point.selectedCount < count) strategyLabel += ` ${point.selectedCount}/${count}`;
    if (run?.replay) strategyLabel += ` (v${run.version} replay)`;
    for (const key of groups) {
      const label = key === 'strategy' ? strategyLabel : labels[key];
      const value = point[key];
      const formatted = watchlistReturn(value);
      const item = el('div', `wl-${key}`);
      item.append(el('span', '', label), el('strong', '', formatted));
      if (key === 'spy') item.title = 'SPY ETF return, not the index value';
      if (key === 'strategy') item.title = strategyHint(s.date);
      this.legend.append(item);
      if (inspecting) this.tip.append(item.cloneNode(true));
      text.push(`${label}: ${formatted}`);
      if (value === null) continue;
      const dot = el('span', `wl-${key}`);
      dot.style.top = `${y(value)}%`;
      this.cursor.append(dot);
    }
    const sales = stopLabel(point);
    if (sales) {
      text.push(sales);
      if (inspecting) this.tip.append(el('p', 'wl-stop-note', sales));
    }
    this.plot.setAttribute('aria-valuenow', String(index));
    this.plot.setAttribute('aria-valuetext', text.join(', '));
  }
}
