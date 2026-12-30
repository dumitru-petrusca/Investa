import { Decimal } from './decimal.js';
import { formatRate, type FedOverlay } from './fedFunds.js';
import {
  computeRangeChange,
  formatPointPurchases,
  oneDayTimeDomain,
  type ChartChange,
  type ChartPoint,
  type ChartSeriesResult,
} from './history.js';
import {
  formatIsoDateFull,
  formatIsoDateMonthDay,
  formatMoney,
  formatSignedMoney,
  formatSignedPercent,
  MESSAGES,
} from './logic.js';
import { HORIZONS, type Horizon } from './types.js';

const SVG_NS = 'http://www.w3.org/2000/svg';
const VIEW_W = 800;
const VIEW_H = 228;
const PAD_LEFT = 8;
const PAD_RIGHT = 8;
const PAD_TOP = 18;
const PAD_BOTTOM = 4;
/** Purchase marker radius in viewBox units (R68, D10): small enough not to hide the line. */
export const PURCHASE_DOT_R = 2.5;

const pacificClock = {
  timeZone: 'America/Los_Angeles', hour: 'numeric', minute: '2-digit', hour12: true,
} as const;
const axisClock = new Intl.DateTimeFormat('en-US', pacificClock);
const hourClock = new Intl.DateTimeFormat('en-US', {
  timeZone: pacificClock.timeZone, hour: 'numeric', hour12: true,
});

const pointClock = new Intl.DateTimeFormat('en-US', {
  ...pacificClock, month: 'short', day: 'numeric', timeZoneName: 'short',
});

function timeX(time: number, domain: { start: number; end: number }): number {
  const fraction = (time - domain.start) / (domain.end - domain.start);
  return PAD_LEFT + fraction * (VIEW_W - PAD_LEFT - PAD_RIGHT);
}

export function formatHourLabel(time: number, close: number): string {
  return time === close ? '' : hourClock.format(time); // The axis already labels the close.
}

export function formatPointTime(point: Pick<ChartPoint, 'time' | 'nyDate'>, horizon: Horizon): string {
  if (horizon === '1D' || horizon === '5D') return pointClock.format(point.time);
  return formatIsoDateFull(point.nyDate);
}

export function formatAxisLabel(point: Pick<ChartPoint, 'time' | 'nyDate'>, horizon: Horizon): string {
  if (horizon === '1D') return axisClock.format(point.time);
  if (horizon === '5D') return formatIsoDateMonthDay(point.nyDate);
  return formatIsoDateFull(point.nyDate);
}

function formatChangeSummary(
  change: ChartChange,
  wholeDollars: boolean,
): { text: string; sign: 'pos' | 'neg' | 'zero' } {
  const money = formatSignedMoney(change.dollarChange, wholeDollars);
  if (change.pctChange) {
    const pct = formatSignedPercent(change.pctChange, 2);
    return { text: `${pct.text} (${money.text})`, sign: pct.sign };
  }
  return { text: money.text, sign: money.sign };
}

function svgEl<K extends keyof SVGElementTagNameMap>(
  tag: K,
  attrs: Record<string, string | number> = {},
): SVGElementTagNameMap[K] {
  const el = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) {
    el.setAttribute(k, String(v));
  }
  return el;
}

export interface ChartViewState {
  horizon: Horizon;
  selectedTicker: string | null; // null = Portfolio (R64)
  orderedTickers: string[]; // held tickers in current table order
  tickerName: string | null;
  series: ChartSeriesResult | null;
  hasTwelveDataKey: boolean;
  loadingProgress: { done: number; total: number } | null;
  isUpdating: boolean;
  errorFailed: Array<{ ticker: string; reason: string }>;
  /** Fed funds rate line and cash line for this series (R83, R84); null when not shown. */
  fedOverlay: FedOverlay | null;
  /** The rate data could not be loaded (R85). */
  fedFundsFailed: boolean;
}

export interface ChartViewCallbacks {
  onSelectHorizon: (horizon: Horizon) => void;
  onSelectTicker: (ticker: string | null) => void;
  onRetry: () => void;
  onOpenSettings: () => void;
}

export class ChartView {
  private readonly root: HTMLElement;
  private readonly callbacks: ChartViewCallbacks;
  private state: ChartViewState | null = null;

  // Interactive transient state (cleared when horizon/ticker changes or outside click/Escape)
  private hoverIdx: number | null = null;
  private selStartIdx: number | null = null;
  private selEndIdx: number | null = null;
  private isDragging = false;
  private pointerDownIdx: number | null = null;

  private headerChangeEl: HTMLElement | null = null;
  private headerRangeEl: HTMLElement | null = null;
  private overlayGroup: SVGGElement | null = null;
  private tooltipEl: HTMLElement | null = null;
  private selectionCalloutEl: HTMLElement | null = null;
  private liveRegionEl: HTMLElement | null = null;
  private svgNode: SVGSVGElement | null = null;
  private coords: Array<{ x: number; y: number }> = [];
  private timeDomain: { start: number; end: number } | null = null;

  private readonly onDocPointerDown: (e: PointerEvent) => void;
  private readonly onDocKeyDown: (e: KeyboardEvent) => void;

  constructor(root: HTMLElement, callbacks: ChartViewCallbacks) {
    this.root = root;
    this.callbacks = callbacks;

    this.onDocPointerDown = (e: PointerEvent) => {
      if (this.selStartIdx === null || this.selEndIdx === null) return;
      if (this.svgNode && e.target instanceof Node && this.svgNode.contains(e.target)) return;
      this.clearSelection();
    };
    this.onDocKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && (this.selStartIdx !== null || this.hoverIdx !== null)) {
        this.clearSelection();
        this.hoverIdx = null;
        this.updateInteractiveOverlays();
      }
    };
    document.addEventListener('pointerdown', this.onDocPointerDown);
    document.addEventListener('keydown', this.onDocKeyDown);
  }

  destroy(): void {
    document.removeEventListener('pointerdown', this.onDocPointerDown);
    document.removeEventListener('keydown', this.onDocKeyDown);
  }

  /** True while the user hovers, drags, selects, or keyboard-inspects the chart (R82). */
  isInteracting(): boolean {
    const focused = this.svgNode !== null && document.activeElement === this.svgNode;
    return this.isDragging || this.hoverIdx !== null || this.selStartIdx !== null || focused;
  }

    clearSelection(): void {
    if (this.selStartIdx === null && this.selEndIdx === null) return;
    this.selStartIdx = null;
    this.selEndIdx = null;
    this.isDragging = false;
    this.pointerDownIdx = null;
    this.updateInteractiveOverlays();
  }

  render(nextState: ChartViewState): void {
    const modeChanged =
      !this.state ||
      this.state.horizon !== nextState.horizon ||
      this.state.selectedTicker !== nextState.selectedTicker;
    if (modeChanged) {
      this.hoverIdx = null;
      this.selStartIdx = null;
      this.selEndIdx = null;
      this.isDragging = false;
      this.pointerDownIdx = null;
    }
    this.state = nextState;
    this.root.innerHTML = '';

    // 1. Top selector bar: Horizon selector (left) + Ticker/Portfolio selector (right, R64)
    const controlsRow = document.createElement('div');
    controlsRow.className = 'chart-controls-row';

    const horizonNav = document.createElement('div');
    horizonNav.className = 'segmented-group';
    horizonNav.setAttribute('role', 'group');
    horizonNav.setAttribute('aria-label', 'Chart time range');
    for (const h of HORIZONS) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `seg-btn${nextState.horizon === h ? ' is-active' : ''}`;
      btn.textContent = h;
      btn.setAttribute('aria-pressed', String(nextState.horizon === h));
      btn.addEventListener('click', () => this.callbacks.onSelectHorizon(h));
      horizonNav.appendChild(btn);
    }

    const tickerNav = document.createElement('div');
    tickerNav.className = 'segmented-group chart-ticker-group';
    tickerNav.setAttribute('role', 'group');
    tickerNav.setAttribute('aria-label', 'Chart series');
    const portBtn = document.createElement('button');
    portBtn.type = 'button';
    const portActive = nextState.selectedTicker === null;
    portBtn.className = `seg-btn${portActive ? ' is-active' : ''}`;
    portBtn.textContent = 'Portfolio';
    portBtn.setAttribute('aria-pressed', String(portActive));
    portBtn.addEventListener('click', () => this.callbacks.onSelectTicker(null));
    tickerNav.appendChild(portBtn);
    for (const t of nextState.orderedTickers) {
      const btn = document.createElement('button');
      btn.type = 'button';
      const active = nextState.selectedTicker === t;
      btn.className = `seg-btn${active ? ' is-active' : ''}`;
      btn.textContent = t;
      btn.setAttribute('aria-pressed', String(active));
      btn.addEventListener('click', () => this.callbacks.onSelectTicker(t));
      tickerNav.appendChild(btn);
    }

    // D10, R64: tickers on top, time range directly under it, both at the right
    const selectors = document.createElement('div');
    selectors.className = 'chart-selectors';
    selectors.append(tickerNav, horizonNav);
    controlsRow.append(selectors);
    this.root.appendChild(controlsRow);

    // 2. Missing Twelve Data API key prompt (D9, D10)
    if (!nextState.hasTwelveDataKey && (!nextState.series || nextState.series.points.length === 0)) {
      const prompt = document.createElement('div');
      prompt.className = 'chart-message';
      const text = document.createElement('span');
      text.textContent = MESSAGES.missingTwelveDataKey + ' ';
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'link-btn';
      btn.textContent = 'Open Settings';
      btn.addEventListener('click', () => this.callbacks.onOpenSettings());
      prompt.append(text, btn);
      this.root.appendChild(prompt);
      return;
    }

    // 3. Error state: no line drawn if history failed for any holding (R39, D10)
    if (nextState.errorFailed.length > 0 && (!nextState.series || nextState.series.points.length === 0)) {
      const errBox = document.createElement('div');
      errBox.className = 'chart-message chart-error';
      errBox.setAttribute('role', 'alert');
      const msg = document.createElement('span');
      msg.textContent = MESSAGES.historyError(nextState.errorFailed) + ' ';
      const retry = document.createElement('button');
      retry.type = 'button';
      retry.className = 'btn btn-secondary btn-sm';
      retry.textContent = 'Retry';
      retry.addEventListener('click', () => this.callbacks.onRetry());
      errBox.append(msg, retry);
      this.root.appendChild(errBox);
      return;
    }

    // 4. Initial loading state (no cached data yet)
    if (!nextState.series || nextState.series.points.length === 0) {
      const msg = document.createElement('div');
      msg.className = 'chart-message';
      if (nextState.loadingProgress) {
        msg.textContent = `Loading history… ${nextState.loadingProgress.done} of ${nextState.loadingProgress.total}`;
      } else if (nextState.series && nextState.series.excludedTickers.length > 0) {
        msg.textContent = MESSAGES.chartExcludes(nextState.series.excludedTickers);
      } else {
        msg.textContent = 'No chart data for this range yet.';
      }
      this.root.appendChild(msg);
      return;
    }

    const series = nextState.series;
    const wholeDollars = series.mode === 'portfolio';

    // 5. Chart Header (R32, R35, R64, R67): at the left of the selector row, a ticker chart's
    // name sits above the change; the Portfolio chart shows only the change (no subtitle, R32).
    const heading = document.createElement('div');
    heading.className = 'chart-heading';
    if (series.mode === 'ticker' && series.ticker) {
      const tickerTitle = document.createElement('span');
      tickerTitle.className = 'chart-ticker-title';
      tickerTitle.textContent = nextState.tickerName
        ? `${series.ticker} · ${nextState.tickerName}`
        : series.ticker;
      if (nextState.tickerName) tickerTitle.title = tickerTitle.textContent;
      heading.appendChild(tickerTitle);
    }

    const changeWrap = document.createElement('div');
    changeWrap.className = 'chart-change-wrap';
    this.headerChangeEl = document.createElement('span');
    this.headerChangeEl.className = 'chart-change';
    this.headerRangeEl = document.createElement('span');
    this.headerRangeEl.className = 'chart-range-label';
    changeWrap.append(this.headerChangeEl, this.headerRangeEl);
    heading.appendChild(changeWrap);
    controlsRow.prepend(heading);

    // 6. SVG stage
    const stage = document.createElement('div');
    stage.className = 'chart-stage';

    this.tooltipEl = document.createElement('div');
    this.tooltipEl.className = 'chart-tooltip';
    this.tooltipEl.hidden = true;

    this.selectionCalloutEl = document.createElement('div');
    this.selectionCalloutEl.className = 'chart-selection-callout';
    this.selectionCalloutEl.hidden = true;

    this.liveRegionEl = document.createElement('div');
    this.liveRegionEl.className = 'sr-only';
    this.liveRegionEl.setAttribute('aria-live', 'polite');

    const gridLabels = document.createElement('div');
    gridLabels.className = series.horizon === '5D' ? 'chart-day-labels' : 'chart-hour-labels';
    const svg = this.buildSvg(series, gridLabels);
    this.svgNode = svg;

    stage.append(svg, this.tooltipEl, this.selectionCalloutEl, this.liveRegionEl);
    this.root.appendChild(stage);

    // 7. Axis notes (R37, R39, D9, D10).
    const xAxis = document.createElement('div');
    xAxis.className = 'chart-xaxis';
    const notes: string[] = [];
    if (series.excludedTickers.length > 0) {
      notes.push(MESSAGES.chartExcludes(series.excludedTickers));
    }
    if (nextState.isUpdating) {
      notes.push(
        nextState.loadingProgress
          ? `Updating… (${nextState.loadingProgress.done} of ${nextState.loadingProgress.total})`
          : 'Updating…',
      );
    }
    if (nextState.errorFailed.length > 0) {
      notes.push(MESSAGES.historyError(nextState.errorFailed));
    }
    if (nextState.fedFundsFailed && series.horizon !== '1D' && series.horizon !== '5D') {
      notes.push(MESSAGES.fedFundsError); // R85
    }

    const notesEl = document.createElement('span');
    notesEl.className = 'chart-axis-notes';
    if (notes.length > 0) {
      for (const n of notes) {
        const p = document.createElement('span');
        p.className = 'chart-note-item';
        p.textContent = n;
        notesEl.appendChild(p);
      }
      if (nextState.errorFailed.length > 0) {
        const retry = document.createElement('button');
        retry.type = 'button';
        retry.className = 'link-btn';
        retry.textContent = 'Retry';
        retry.addEventListener('click', () => this.callbacks.onRetry());
        notesEl.appendChild(retry);
      }
    }
    // 8. The 5D grid already labels both endpoint dates, including a partial final day.
    if (gridLabels.childElementCount) xAxis.appendChild(gridLabels);
    if (series.horizon === '5D') {
      if (notes.length) xAxis.appendChild(notesEl);
    } else {
      const startLbl = document.createElement('span');
      const endLbl = document.createElement('span');
      const first = series.points[0]!;
      const last = series.points[series.points.length - 1]!;
      startLbl.textContent = formatAxisLabel({ ...first, time: this.timeDomain?.start ?? first.time }, series.horizon);
      endLbl.textContent = formatAxisLabel({ ...last, time: this.timeDomain?.end ?? last.time }, series.horizon);
      xAxis.append(startLbl, notesEl, endLbl);
    }
    this.root.appendChild(xAxis);

    this.updateHeaderDefault(series, wholeDollars);
    this.updateInteractiveOverlays();
  }

  /**
   * Draws the fed funds rate as a dashed step line on its own unlabeled 0-based scale (R83) and the
   * cash line compounded at that rate (R84), under the price line. The rate shows on hover.
   */
  private appendFedOverlay(
    svg: SVGSVGElement,
    overlay: FedOverlay,
    xFor: (idx: number) => number,
    yFor: (val: number) => number,
    plotH: number,
  ): void {
    const n = overlay.rates.length;
    const top = Math.max(Number(overlay.peakRate), 1) * 1.12; // 0-based, at least 1%: small moves stay small
    const rateY = (r: string): number => PAD_TOP + ((top - Number(r)) / top) * plotH;
    const g = svgEl('g', { class: 'chart-fed', 'aria-hidden': 'true' });

    // Rate step line: each point's rate applies from that point on
    let d = `M${xFor(0).toFixed(2)},${rateY(overlay.rates[0]!).toFixed(2)}`;
    for (let i = 1; i < n; i++) d += ` H${xFor(i).toFixed(2)} V${rateY(overlay.rates[i]!).toFixed(2)}`;
    g.appendChild(svgEl('path', { d, class: 'chart-rate-line' }));

    // Cash line in the chart's own units, labeled at its end with its change (like R35)
    let cd = '';
    for (let i = 0; i < n; i++) {
      cd += `${i === 0 ? 'M' : ' L'}${xFor(i).toFixed(2)},${yFor(overlay.cash[i]!.toNumber()).toFixed(2)}`;
    }
    g.appendChild(svgEl('path', { d: cd, class: 'chart-cash-line' }));
    if (overlay.cashChange) {
      const bottomY = PAD_TOP + plotH;
      const endY = yFor(overlay.cash[n - 1]!.toNumber());
      const priceEndY = this.coords[this.coords.length - 1]?.y ?? endY;
      const y = endY <= priceEndY ? endY - 6 : endY + 14;
      const t = svgEl('text', {
        x: (VIEW_W - PAD_RIGHT - 4).toFixed(2),
        y: Math.min(Math.max(y, PAD_TOP + 10), bottomY - 2).toFixed(2),
        class: 'chart-cash-label',
        'text-anchor': 'end',
      });
      t.textContent = `Cash ${formatSignedPercent(overlay.cashChange).text}`;
      g.appendChild(t);
    }
    svg.appendChild(g);
  }

  private buildSvg(series: ChartSeriesResult, gridLabels: HTMLElement): SVGSVGElement {
    const pts = series.points;
    const n = pts.length;

    const svg = svgEl('svg', {
      viewBox: `0 0 ${VIEW_W} ${VIEW_H}`,
      class: 'chart-svg',
      tabindex: 0,
      role: 'application',
      'aria-label':
        series.mode === 'ticker'
          ? `${series.ticker} ${series.horizon} price chart. Use Left and Right arrow keys to inspect points, Shift plus arrow keys to select a range.`
          : `Portfolio ${series.horizon} value chart. Use Left and Right arrow keys to inspect points, Shift plus arrow keys to select a range.`,
    });

    const overlay = this.state?.fedOverlay ?? null;
    const nums = pts.map((p) => p.value.toNumber());
    if (series.previousClose) {
      nums.push(series.previousClose.toNumber());
    }
    // R84: the vertical scale includes the cash line
    if (overlay) {
      for (const c of overlay.cash) nums.push(c.toNumber());
    }
    let minY = Math.min(...nums);
    let maxY = Math.max(...nums);
    if (maxY - minY < 1e-9) {
      const pad = Math.max(1, Math.abs(minY) * 0.02);
      minY -= pad;
      maxY += pad;
    } else {
      const margin = (maxY - minY) * 0.06;
      minY -= margin;
      maxY += margin;
    }

    const plotW = VIEW_W - PAD_LEFT - PAD_RIGHT;
    const plotH = VIEW_H - PAD_TOP - PAD_BOTTOM;

    // D10: 1D spans the whole session by time (the line grows toward the close); other
    // horizons space points evenly.
    const domain = oneDayTimeDomain(pts, series.horizon);
    this.timeDomain = domain;
    const xFor = (idx: number): number => {
      if (domain) return timeX(pts[idx]!.time, domain);
      return n <= 1 ? PAD_LEFT + plotW / 2 : PAD_LEFT + (idx / (n - 1)) * plotW;
    };
    const yFor = (val: number): number => PAD_TOP + ((maxY - val) / (maxY - minY)) * plotH;

    this.coords = pts.map((p, i) => ({ x: xFor(i), y: yFor(p.value.toNumber()) }));

    // 0. Area gradients (D5): fade from the line color to transparent
    const defs = svgEl('defs', {});
    for (const tone of ['pos', 'neg', 'zero']) {
      const grad = svgEl('linearGradient', { id: `pt-area-${tone}`, x1: 0, y1: 0, x2: 0, y2: 1 });
      grad.append(
        svgEl('stop', { offset: '0%', class: `chart-grad-stop is-${tone} is-top` }),
        svgEl('stop', { offset: '100%', class: `chart-grad-stop is-${tone} is-bottom` }),
      );
      defs.appendChild(grad);
    }
    svg.appendChild(defs);

    // 1. R70: place intraday axis labels at the same x coordinates as their dividers.
    const gridG = svgEl('g', { class: 'chart-gridlines', 'aria-hidden': 'true' });
    for (const gl of series.gridlines) {
      let x: number;
      let lineClass = 'chart-gridline';
      let text = '';
      if ('time' in gl) {
        if (!domain) continue;
        x = timeX(gl.time, domain);
        lineClass += ' is-hour';
        text = formatHourLabel(gl.time, domain.end);
      } else {
        x = xFor(gl.index);
        if (series.horizon === '5D') {
          lineClass += ' is-day';
          text = formatAxisLabel(pts[gl.index]!, series.horizon);
        }
        if (gl.strong) lineClass += ' is-strong';
      }
      if (text) {
        const label = document.createElement('span');
        label.style.setProperty('--tick-x', `${100 * x / VIEW_W}%`);
        label.textContent = text;
        gridLabels.appendChild(label);
      }
      gridG.appendChild(
        svgEl('line', {
          x1: x.toFixed(2),
          x2: x.toFixed(2),
          y1: PAD_TOP,
          y2: VIEW_H - PAD_BOTTOM,
          class: lineClass,
        }),
      );
    }
    svg.appendChild(gridG);

    // 2. Dashed Previous Close line on 1D (R35, E23)
    if (series.previousClose) {
      const py = yFor(series.previousClose.toNumber());
      const prevG = svgEl('g', { class: 'chart-prev-close', 'aria-hidden': 'true' });
      prevG.appendChild(
        svgEl('line', {
          x1: PAD_LEFT,
          x2: VIEW_W - PAD_RIGHT,
          y1: py.toFixed(2),
          y2: py.toFixed(2),
          class: 'chart-prev-close-line',
        }),
      );
      const lbl = svgEl('text', {
        x: VIEW_W - PAD_RIGHT - 4,
        y: Math.max(PAD_TOP + 10, py - 4).toFixed(2),
        'text-anchor': 'end',
        class: 'chart-prev-close-label',
      });
      lbl.textContent = `Previous close ${formatMoney(series.previousClose, series.mode === 'portfolio')}`;
      prevG.appendChild(lbl);
      svg.appendChild(prevG);
    }

    // 3. Area fill + main polyline colored by overall change sign (R15)
    const sign = series.change
      ? formatChangeSummary(series.change, series.mode === 'portfolio').sign
      : 'zero';
    const lineClass =
      sign === 'pos' ? 'chart-line is-pos' : sign === 'neg' ? 'chart-line is-neg' : 'chart-line is-zero';
    const areaClass =
      sign === 'pos' ? 'chart-area is-pos' : sign === 'neg' ? 'chart-area is-neg' : 'chart-area is-zero';

    if (this.coords.length >= 2) {
      const lineD = this.coords
        .map((c, i) => `${i === 0 ? 'M' : 'L'}${c.x.toFixed(2)},${c.y.toFixed(2)}`)
        .join(' ');
      const last = this.coords[this.coords.length - 1]!;
      const first = this.coords[0]!;
      const areaD = `${lineD} L${last.x.toFixed(2)},${VIEW_H - PAD_BOTTOM} L${first.x.toFixed(2)},${VIEW_H - PAD_BOTTOM} Z`;
      svg.appendChild(svgEl('path', { d: areaD, class: areaClass }));
      if (overlay) this.appendFedOverlay(svg, overlay, xFor, yFor, plotH);
      svg.appendChild(svgEl('path', { d: lineD, class: lineClass }));
    } else if (this.coords.length === 1) {
      const c = this.coords[0]!;
      svg.appendChild(svgEl('circle', { cx: c.x.toFixed(2), cy: c.y.toFixed(2), r: 4, class: lineClass }));
    }

    // 4. Purchase markers (R68, E26)
    const markersG = svgEl('g', { class: 'chart-purchase-markers', 'aria-hidden': 'true' });
    pts.forEach((p, i) => {
      if (p.purchases.length === 0) return;
      const c = this.coords[i]!;
      markersG.appendChild(
        svgEl('circle', {
          cx: c.x.toFixed(2),
          cy: c.y.toFixed(2),
          r: PURCHASE_DOT_R,
          class: 'chart-purchase-dot',
        }),
      );
    });
    svg.appendChild(markersG);

    // 5. Dynamic hover/selection overlay group
    this.overlayGroup = svgEl('g', { class: 'chart-overlay', 'aria-hidden': 'true' });
    svg.appendChild(this.overlayGroup);

    // Pointer interactions (R36 hover/tap, R67 drag-select)
    const indexFromClientX = (clientX: number): number => {
      const rect = svg.getBoundingClientRect();
      if (rect.width <= 0 || n <= 1) return 0;
      const svgX = ((clientX - rect.left) / rect.width) * VIEW_W;
      if (this.timeDomain) {
        // Time-based x (1D): pick the nearest drawn point; past the line's end, the last one
        let best = 0;
        for (let i = 1; i < n; i++) {
          if (Math.abs(this.coords[i]!.x - svgX) < Math.abs(this.coords[best]!.x - svgX)) best = i;
        }
        return best;
      }
      const ratio = (svgX - PAD_LEFT) / plotW;
      return Math.max(0, Math.min(n - 1, Math.round(ratio * (n - 1))));
    };

    svg.addEventListener('pointerdown', (e) => {
      if (e.button !== 0 && e.pointerType === 'mouse') return;
      svg.focus({ preventScroll: true });
      const idx = indexFromClientX(e.clientX);
      // Pressing the chart again clears any previous selection and starts a new drag candidate (R67)
      this.selStartIdx = null;
      this.selEndIdx = null;
      this.pointerDownIdx = idx;
      this.isDragging = true;
      this.hoverIdx = idx;
      try {
        svg.setPointerCapture(e.pointerId);
      } catch {
        // ignore if unsupported
      }
      this.updateInteractiveOverlays();
    });

    svg.addEventListener('pointermove', (e) => {
      const idx = indexFromClientX(e.clientX);
      if (this.isDragging && this.pointerDownIdx !== null) {
        if (idx !== this.pointerDownIdx) {
          this.selStartIdx = this.pointerDownIdx;
          this.selEndIdx = idx;
          this.hoverIdx = null;
        } else {
          this.selStartIdx = null;
          this.selEndIdx = null;
          this.hoverIdx = idx;
        }
        this.updateInteractiveOverlays();
        return;
      }
      if (e.pointerType === 'mouse' && this.selStartIdx === null) {
        if (this.hoverIdx !== idx) {
          this.hoverIdx = idx;
          this.updateInteractiveOverlays();
        }
      }
    });

    const endDrag = (e: PointerEvent) => {
      if (!this.isDragging) return;
      this.isDragging = false;
      this.pointerDownIdx = null;
      try {
        svg.releasePointerCapture(e.pointerId);
      } catch {
        // ignore
      }
      this.updateInteractiveOverlays();
    };
    svg.addEventListener('pointerup', endDrag);
    svg.addEventListener('pointercancel', endDrag);

    svg.addEventListener('pointerleave', (e) => {
      if (e.pointerType === 'mouse' && !this.isDragging && this.selStartIdx === null) {
        this.hoverIdx = null;
        this.updateInteractiveOverlays();
      }
    });

    // Keyboard navigation (R36 arrows, R67 Shift+arrows, Escape)
    svg.addEventListener('keydown', (e) => {
      if (n === 0) return;
      if (e.key === 'Escape') {
        this.clearSelection();
        this.hoverIdx = null;
        this.updateInteractiveOverlays();
        return;
      }
      if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight' && e.key !== 'Home' && e.key !== 'End') {
        return;
      }
      e.preventDefault();
      const step = e.key === 'ArrowLeft' ? -1 : e.key === 'ArrowRight' ? 1 : 0;

      if (e.shiftKey && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) {
        const anchor = this.selStartIdx ?? this.hoverIdx ?? n - 1;
        const currentEnd = this.selEndIdx ?? anchor;
        const nextEnd = Math.max(0, Math.min(n - 1, currentEnd + step));
        this.selStartIdx = anchor;
        this.selEndIdx = nextEnd;
        this.hoverIdx = null;
        this.updateInteractiveOverlays();
        return;
      }

      // Plain arrow clears selection and moves hover point
      this.selStartIdx = null;
      this.selEndIdx = null;
      if (e.key === 'Home') {
        this.hoverIdx = 0;
      } else if (e.key === 'End') {
        this.hoverIdx = n - 1;
      } else {
        const cur = this.hoverIdx === null ? (step < 0 ? n - 1 : 0) : this.hoverIdx + step;
        this.hoverIdx = Math.max(0, Math.min(n - 1, cur));
      }
      this.updateInteractiveOverlays();
    });

    return svg;
  }

  private updateHeaderDefault(series: ChartSeriesResult, wholeDollars: boolean): void {
    if (!this.headerChangeEl || !this.headerRangeEl) return;
    if (!series.change) {
      this.headerChangeEl.textContent = '—';
      this.headerChangeEl.className = 'chart-change num-zero';
      this.headerRangeEl.textContent = '';
      return;
    }
    const fmt = formatChangeSummary(series.change, wholeDollars);
    this.headerChangeEl.textContent = fmt.text;
    this.headerChangeEl.className = `chart-change num-${fmt.sign}`;
    this.headerRangeEl.textContent = series.horizon;
  }

  private updateInteractiveOverlays(): void {
    if (!this.state || !this.state.series || !this.overlayGroup) return;
    const series = this.state.series;
    const pts = series.points;
    const wholeDollars = series.mode === 'portfolio';

    this.overlayGroup.innerHTML = '';
    if (this.tooltipEl) this.tooltipEl.hidden = true;
    if (this.selectionCalloutEl) this.selectionCalloutEl.hidden = true;

    // Case A: Active range selection (R67, E24)
    if (
      this.selStartIdx !== null &&
      this.selEndIdx !== null &&
      this.selStartIdx !== this.selEndIdx &&
      pts.length > 1
    ) {
      const lo = Math.min(this.selStartIdx, this.selEndIdx);
      const hi = Math.max(this.selStartIdx, this.selEndIdx);
      const cLo = this.coords[lo]!;
      const cHi = this.coords[hi]!;
      const rangeChange = computeRangeChange(pts, lo, hi);

      // Shaded area
      this.overlayGroup.appendChild(
        svgEl('rect', {
          x: cLo.x.toFixed(2),
          y: PAD_TOP,
          width: Math.max(1, cHi.x - cLo.x).toFixed(2),
          height: VIEW_H - PAD_TOP - PAD_BOTTOM,
          class: 'chart-selection-shade',
        }),
      );
      // Endpoint guide lines & dots
      for (const c of [cLo, cHi]) {
        this.overlayGroup.appendChild(
          svgEl('line', {
            x1: c.x.toFixed(2),
            x2: c.x.toFixed(2),
            y1: PAD_TOP,
            y2: VIEW_H - PAD_BOTTOM,
            class: 'chart-cursor-line',
          }),
        );
        this.overlayGroup.appendChild(
          svgEl('circle', {
            cx: c.x.toFixed(2),
            cy: c.y.toFixed(2),
            r: 5,
            class: 'chart-cursor-dot',
          }),
        );
      }

      if (rangeChange) {
        const fmt = formatChangeSummary(rangeChange, wholeDollars);
        const rangeText = `${formatPointTime(pts[lo]!, series.horizon)} – ${formatPointTime(pts[hi]!, series.horizon)}`;

        // Update header temporarily (R67)
        if (this.headerChangeEl && this.headerRangeEl) {
          this.headerChangeEl.textContent = fmt.text;
          this.headerChangeEl.className = `chart-change num-${fmt.sign}`;
          this.headerRangeEl.textContent = rangeText;
        }

        // Show callout next to selection
        if (this.selectionCalloutEl) {
          this.selectionCalloutEl.innerHTML = '';
          const changeSpan = document.createElement('span');
          changeSpan.className = `num-${fmt.sign}`;
          changeSpan.textContent = fmt.text;
          const rangeSpan = document.createElement('span');
          rangeSpan.className = 'chart-callout-range';
          rangeSpan.textContent = rangeText;
          this.selectionCalloutEl.append(changeSpan, rangeSpan);

          const midPct = (((cLo.x + cHi.x) / 2) / VIEW_W) * 100;
          this.selectionCalloutEl.style.left = `${Math.max(12, Math.min(88, midPct))}%`;
          this.selectionCalloutEl.hidden = false;
        }

        if (this.liveRegionEl) {
          this.liveRegionEl.textContent = `Selected range ${rangeText}: ${fmt.text}`;
        }
      }
      return;
    }

    // Restore default header when no range selection
    this.updateHeaderDefault(series, wholeDollars);

    // Case B: Hover / keyboard point inspection (R36, R68)
    if (this.hoverIdx !== null && pts[this.hoverIdx]) {
      const pt = pts[this.hoverIdx]!;
      const c = this.coords[this.hoverIdx]!;

      this.overlayGroup.appendChild(
        svgEl('line', {
          x1: c.x.toFixed(2),
          x2: c.x.toFixed(2),
          y1: PAD_TOP,
          y2: VIEW_H - PAD_BOTTOM,
          class: 'chart-cursor-line',
        }),
      );
      this.overlayGroup.appendChild(
        svgEl('circle', {
          cx: c.x.toFixed(2),
          cy: c.y.toFixed(2),
          r: 5,
          class: 'chart-cursor-dot',
        }),
      );

      const timeStr = formatPointTime(pt, series.horizon);
      const valStr = formatMoney(pt.value, wholeDollars);
      const purchaseStr = formatPointPurchases(pt.purchases, series.mode);
      let text = purchaseStr ? `${timeStr} · ${valStr} · ${purchaseStr}` : `${timeStr} · ${valStr}`;
      // R84: the rate and the cash line's value at this point
      const fed = this.state?.fedOverlay;
      if (fed && fed.rates[this.hoverIdx] !== undefined && fed.cash[this.hoverIdx]) {
        text += ` · Fed funds ${formatRate(fed.rates[this.hoverIdx]!)} · Cash ${formatMoney(fed.cash[this.hoverIdx]!, wholeDollars)}`;
      }

      if (this.tooltipEl) {
        this.tooltipEl.textContent = text;
        const pct = (c.x / VIEW_W) * 100;
        this.tooltipEl.style.left = `${Math.max(12, Math.min(88, pct))}%`;
        this.tooltipEl.hidden = false;
      }
      if (this.liveRegionEl) {
        this.liveRegionEl.textContent = text;
      }
    }
  }
}
