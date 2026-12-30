export const HORIZONS = [
  '1D',
  '5D',
  '1M',
  '2M',
  '3M',
  '4M',
  '5M',
  '6M',
  'YTD',
  '1Y',
  '2Y',
  '3Y',
  '4Y',
  '5Y',
  'MAX',
] as const;

export type Horizon = (typeof HORIZONS)[number];

export type HistoryBucket = '1D' | '5D' | '1Y' | '5Y' | 'MAX';

export type SortColumn =
  | 'ticker'
  | 'quantity'
  | 'price'
  | 'value'
  | 'gainDelta'
  | 'weight'
  | 'dayDelta';

export type SortDirection = 'asc' | 'desc';

export interface SortState {
  column: SortColumn;
  direction: SortDirection;
}

export interface Lot {
  quantity: string;
  costBasis: string | null;
  buyDate: string | null;
}

export interface Holding {
  ticker: string;
  lots: Lot[];
}

/** A realized sale (R89): the sold shares' lot details plus the sale price and date. */
export interface Sale {
  id: string;
  ticker: string;
  quantity: string;
  costBasis: string | null;
  buyDate: string | null;
  sellPrice: string; // per share, exact decimal USD
  sellDate: string; // YYYY-MM-DD
}

export interface Quote {
  ticker: string;
  price: string;
  prevClose: string | null;
  asOf: number; // epoch ms
}

export interface Settings {
  finnhubKey: string;
  twelveDataKey: string;
  alpacaKeyId: string;
  alpacaSecretKey: string;
  geminiKey: string;
  geminiModel: string;
  notify: boolean;
}

export const DEFAULT_GEMINI_MODEL = 'gemini-4-hydrogen';

export interface PersistedState {
  holdings: Holding[];
  sales: Sale[];
  /** Standing instructions the advisor remembers (R96). */
  instructions: string[];
  reminders: Reminder[];
  quotes: Record<string, Quote>;
  lastRefresh: number | null;
  settings: Settings;
  peerOverrides: Record<string, string[]>;
}

export type ExportedSale = Omit<Sale, 'id'>;

export const REMINDER_REPEATS = ['none', 'weekly', 'monthly', 'quarterly', 'yearly'] as const;
export type ReminderRepeat = (typeof REMINDER_REPEATS)[number];

/** A user reminder shown in the Upcoming strip (R98). */
export interface Reminder {
  id: string;
  text: string;
  /** First (or only) occurrence, YYYY-MM-DD. */
  date: string;
  repeat: ReminderRepeat;
  ticker: string | null;
}

export type ExportedReminder = Omit<Reminder, 'id'>;

export interface ExportFile {
  app: 'Investa';
  format: 1;
  exportedAt: string;
  holdings: Holding[];
  peerOverrides: Record<string, string[]>;
  sales: ExportedSale[];
  instructions: string[];
  reminders: ExportedReminder[];
}

export interface HistoryPoint {
  time: number; // epoch ms
  nyDate: string; // YYYY-MM-DD in America/New_York
  close: string; // exact decimal USD
}

export interface CachedSeries {
  key: string; // `${ticker}:${bucket}`
  ticker: string;
  bucket: HistoryBucket;
  points: HistoryPoint[];
  newestTime: number;
  updatedAt: number;
  sessionDate?: string; // for 1D: YYYY-MM-DD of the session
  noHistory?: boolean;
  /**
   * Intraday (1D/5D) storage format (D9): 2 = bars stamped at their end (never after the fetch
   * time) plus each session's opening price at 09:30. Caches in an older format are refetched.
   */
  intradayFormat?: number;
}

export type EarningsHour = 'bmo' | 'amc' | 'dmh' | '';

export interface EarningsEvent {
  date: string; // YYYY-MM-DD
  hour: EarningsHour;
}

export interface NewsItem {
  headline: string;
  source: string;
  datetime: number; // epoch ms
  url: string;
  summary: string;
}

export type DigestSentiment = 'Positive' | 'Neutral' | 'Negative' | 'Mixed';
export type HeadlineSentiment = 'Positive' | 'Neutral' | 'Negative';

export interface NewsDigestItem {
  index: number; // 1-based headline index
  sentiment: HeadlineSentiment;
  relevant: boolean;
}

export interface NewsDigest {
  headlinesHash: string;
  sentiment: DigestSentiment;
  summary: string;
  items: NewsDigestItem[];
  fetchedAt: number;
}

export interface AnalystRatingMonth {
  period: string; // YYYY-MM-DD
  strongBuy: number;
  buy: number;
  hold: number;
  sell: number;
  strongSell: number;
}

export interface EpsQuarter {
  period: string; // YYYY-MM-DD
  quarter: number;
  year: number;
  actual: string; // exact decimal string
  estimate: string; // exact decimal string
}

export interface AnalystData {
  recommendations: AnalystRatingMonth[]; // up to 4 newest months with ratings
  earnings: EpsQuarter[]; // recent quarters with both actual & estimate
  fetchedAt: number;
}

export interface TickerEvents {
  name?: string | null;
  isEtf?: boolean;
  profileFetchedAt?: number;
  profileFailedAt?: number;
  earnings?: EarningsEvent[];
  earningsFetchedAt?: number;
  earningsFailedAt?: number;
  news?: NewsItem[];
  newsFetchedAt?: number;
  newsFailedAt?: number;
  newsDigest?: NewsDigest;
  newsDigestFailedAt?: number;
  autoPeers?: string[]; // full automatic candidate list from Finnhub
  peersFetchedAt?: number;
  peersFailedAt?: number;
  analysts?: AnalystData;
  analystsFailedAt?: number;
}

export interface PeerMeta {
  name?: string | null;
  nameFetchedAt?: number;
  nameFailedAt?: number;
  earnings?: EarningsEvent[];
  earningsFetchedAt?: number;
  earningsFailedAt?: number;
}

export interface FomcMeeting {
  date: string; // YYYY-MM-DD (decision day = last day of meeting)
  hasProjections: boolean;
}

export interface FomcCache {
  meetings: FomcMeeting[];
  fetchedAt: number | null;
  failedAt: number | null;
}

export interface NotificationHistory {
  sent: Record<string, number>; // dedupe key -> epoch ms sent
  plateauActive: Record<string, boolean>;
  newsNegActive: Record<string, boolean>;
}

export interface EventsCache {
  tickers: Record<string, TickerEvents>;
  peers: Record<string, PeerMeta>;
  fomc: FomcCache;
  notifications: NotificationHistory;
}

export type ConsensusLabel = 'Strong Buy' | 'Buy' | 'Hold' | 'Sell' | 'Strong Sell';

export interface ActiveAlerts {
  ath: boolean;
  plateau: boolean;
}

export interface ChatAttachment {
  id: string;
  mimeType: 'image/png' | 'image/jpeg' | 'image/webp';
  dataBase64: string;
  dataUrl: string;
  name: string;
}

export interface ToolCallBadge {
  tool: string;
  label: string;
}

export type WriteToolName =
  | 'add_lot'
  | 'update_lot'
  | 'remove_lot'
  | 'remove_holding'
  | 'set_peers'
  | 'sell_lot'
  | 'record_sale'
  | 'update_sale'
  | 'remove_sale'
  | 'remember_instruction'
  | 'forget_instruction'
  | 'add_reminder'
  | 'update_reminder'
  | 'remove_reminder';

export interface PendingWriteCard {
  id: string;
  tool: WriteToolName;
  args: Record<string, unknown>;
  description: string;
  status: 'pending' | 'applied' | 'cancelled' | 'error';
  errorMessage?: string;
}

export interface ChatTurn {
  id: string;
  question: string;
  attachments: ChatAttachment[];
  toolsUsed: ToolCallBadge[];
  writeCards: PendingWriteCard[];
  answer?: string;
  searchEntryPointHtml?: string;
  error?: string;
  pending: boolean;
}
