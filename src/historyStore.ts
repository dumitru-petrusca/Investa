import type { CachedSeries, HistoryBucket } from './types.js';

const DB_NAME = 'portfolioTrackerHistory';
const DB_VERSION = 1;
const STORE_NAME = 'series';

export function seriesKey(ticker: string, bucket: HistoryBucket): string {
  return `${ticker}:${bucket}`;
}

export interface HistoryStore {
  get(ticker: string, bucket: HistoryBucket): Promise<CachedSeries | null>;
  put(series: CachedSeries): Promise<void>;
  deleteTicker(ticker: string): Promise<void>;
  getAllForTicker(ticker: string): Promise<CachedSeries[]>;
  getAll(): Promise<CachedSeries[]>;
  clear(): Promise<void>;
}

/**
 * In-memory fallback (used in tests or if IndexedDB is blocked in the browser).
 */
export class MemoryHistoryStore implements HistoryStore {
  private map = new Map<string, CachedSeries>();

  async get(ticker: string, bucket: HistoryBucket): Promise<CachedSeries | null> {
    return this.map.get(seriesKey(ticker, bucket)) ?? null;
  }

  async put(series: CachedSeries): Promise<void> {
    this.map.set(series.key, series);
  }

  async deleteTicker(ticker: string): Promise<void> {
    for (const [k, v] of this.map.entries()) {
      if (v.ticker === ticker) this.map.delete(k);
    }
  }

  async getAllForTicker(ticker: string): Promise<CachedSeries[]> {
    const out: CachedSeries[] = [];
    for (const v of this.map.values()) {
      if (v.ticker === ticker) out.push(v);
    }
    return out;
  }

  async getAll(): Promise<CachedSeries[]> {
    return [...this.map.values()];
  }

  async clear(): Promise<void> {
    this.map.clear();
  }
}

/**
 * Browser IndexedDB-backed history cache (R39).
 * Falls back gracefully to an in-memory store if IndexedDB cannot be opened.
 */
export class IndexedDbHistoryStore implements HistoryStore {
  private dbPromise: Promise<IDBDatabase | null> | null = null;
  private fallback = new MemoryHistoryStore();

  private open(): Promise<IDBDatabase | null> {
    if (this.dbPromise) return this.dbPromise;
    if (typeof indexedDB === 'undefined') {
      this.dbPromise = Promise.resolve(null);
      return this.dbPromise;
    }
    this.dbPromise = new Promise((resolve) => {
      try {
        const req = indexedDB.open(DB_NAME, DB_VERSION);
        req.onupgradeneeded = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains(STORE_NAME)) {
            const store = db.createObjectStore(STORE_NAME, { keyPath: 'key' });
            store.createIndex('byTicker', 'ticker', { unique: false });
          }
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => resolve(null);
      } catch {
        resolve(null);
      }
    });
    return this.dbPromise;
  }

  async get(ticker: string, bucket: HistoryBucket): Promise<CachedSeries | null> {
    const db = await this.open();
    if (!db) return this.fallback.get(ticker, bucket);
    return new Promise((resolve) => {
      try {
        const tx = db.transaction(STORE_NAME, 'readonly');
        const req = tx.objectStore(STORE_NAME).get(seriesKey(ticker, bucket));
        req.onsuccess = () => resolve((req.result as CachedSeries | undefined) ?? null);
        req.onerror = () => resolve(null);
      } catch {
        resolve(null);
      }
    });
  }

  async put(series: CachedSeries): Promise<void> {
    const db = await this.open();
    if (!db) {
      await this.fallback.put(series);
      return;
    }
    return new Promise((resolve) => {
      try {
        const tx = db.transaction(STORE_NAME, 'readwrite');
        tx.objectStore(STORE_NAME).put(series);
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
      } catch {
        resolve();
      }
    });
  }

  async deleteTicker(ticker: string): Promise<void> {
    const db = await this.open();
    if (!db) {
      await this.fallback.deleteTicker(ticker);
      return;
    }
    return new Promise((resolve) => {
      try {
        const tx = db.transaction(STORE_NAME, 'readwrite');
        const store = tx.objectStore(STORE_NAME);
        const index = store.index('byTicker');
        const req = index.openCursor(IDBKeyRange.only(ticker));
        req.onsuccess = () => {
          const cursor = req.result;
          if (cursor) {
            cursor.delete();
            cursor.continue();
          }
        };
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
      } catch {
        resolve();
      }
    });
  }

  async getAllForTicker(ticker: string): Promise<CachedSeries[]> {
    const db = await this.open();
    if (!db) return this.fallback.getAllForTicker(ticker);
    return new Promise((resolve) => {
      try {
        const tx = db.transaction(STORE_NAME, 'readonly');
        const req = tx.objectStore(STORE_NAME).index('byTicker').getAll(IDBKeyRange.only(ticker));
        req.onsuccess = () => resolve((req.result as CachedSeries[]) ?? []);
        req.onerror = () => resolve([]);
      } catch {
        resolve([]);
      }
    });
  }

  async getAll(): Promise<CachedSeries[]> {
    const db = await this.open();
    if (!db) return this.fallback.getAll();
    return new Promise((resolve) => {
      try {
        const tx = db.transaction(STORE_NAME, 'readonly');
        const req = tx.objectStore(STORE_NAME).getAll();
        req.onsuccess = () => resolve((req.result as CachedSeries[]) ?? []);
        req.onerror = () => resolve([]);
      } catch {
        resolve([]);
      }
    });
  }

  async clear(): Promise<void> {
    const db = await this.open();
    if (!db) {
      await this.fallback.clear();
      return;
    }
    return new Promise((resolve) => {
      try {
        const tx = db.transaction(STORE_NAME, 'readwrite');
        tx.objectStore(STORE_NAME).clear();
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
      } catch {
        resolve();
      }
    });
  }
}
