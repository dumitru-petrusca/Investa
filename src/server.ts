import http from 'node:http';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WatchlistFeed } from './watchlistFeed.js';
import type { AlpacaKeys } from './alpaca.js';

export const FED_FOMC_URL = 'https://www.federalreserve.gov/monetarypolicy/fomccalendars.htm';
const FOMC_CACHE_TTL_MS = 6 * 60 * 60 * 1000; // 6 hours (D13)
const FOMC_TIMEOUT_MS = 15_000; // 15 seconds (D13)

// D19: effective federal funds rate (FRED series DFF, public CSV download, no key)
export const FRED_DFF_URL = 'https://fred.stlouisfed.org/graph/fredgraph.csv?id=DFF';
export const DFF_FALLBACK_FILE = 'DFF.csv';
const DFF_CACHE_TTL_MS = 12 * 60 * 60 * 1000; // 12 hours
const DFF_RETRY_MS = 30 * 60 * 1000; // after a failed fetch, try FRED again in 30 minutes
const DFF_TIMEOUT_MS = 15_000;

/** A FRED DFF CSV: a header ending in "DFF" and at least one dated row. */
export function looksLikeDffCsv(text: string): boolean {
  const lines = text.split(/\r?\n/).filter((l) => l.trim() !== '');
  return lines.length >= 2 && /(^|,)\s*DFF\s*$/i.test(lines[0]!.trim()) && /^\d{4}-\d{2}-\d{2},/.test(lines[1]!);
}

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.txt': 'text/plain; charset=utf-8',
};

export interface ServerOptions {
  rootDir: string;
  fetchImpl?: typeof fetch;
  nowFn?: () => number;
  alpaca?: AlpacaKeys;
}

/**
 * Creates the local Investa HTTP server (D4, D13):
 * - Serves static project files with `Cache-Control: no-cache`
 * - Proxies GET /api/fomc exclusively to the official Fed FOMC calendar URL
 *   with a 15s timeout and 6-hour in-memory cache.
 */
export function createAppServer(options: ServerOptions): http.Server {
  const rootDir = path.resolve(options.rootDir);
  const fetchImpl = options.fetchImpl ?? fetch;
  const nowFn = options.nowFn ?? Date.now;
  const watchlist = new WatchlistFeed(options);
  // Keep only a cache identifier, never the browser's keys, between requests.
  let browserFeed: { tag: string; feed: WatchlistFeed } | undefined;

  let cachedFomc: { html: string; fetchedAt: number } | null = null;
  let cachedDff: { csv: string; fetchedAt: number } | null = null;
  let dffFailedAt: number | null = null;

  const sendText = (
    res: http.ServerResponse,
    method: string,
    status: number,
    contentType: string,
    body: string,
    extraHeaders: Record<string, string> = {},
  ): void => {
    res.writeHead(status, { 'Content-Type': contentType, ...extraHeaders });
    if (method === 'GET') res.end(body);
    else res.end();
  };

  return http.createServer(async (req, res) => {
    const method = req.method ?? 'GET';
    const rawUrl = req.url ?? '/';
    const urlPath = rawUrl.split('?')[0] ?? '/';

    // Always send Cache-Control: no-cache (D4)
    res.setHeader('Cache-Control', 'no-cache');

    if (method !== 'GET' && method !== 'HEAD') {
      res.writeHead(405, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Method Not Allowed');
      return;
    }

    // D23: fixed watchlist, market data only. Neither client parameters nor credentials
    // can select an upstream URL, feed, account, or trading action.
    if (urlPath === '/api/watchlist') {
      res.setHeader('Cache-Control', 'no-store');
      try {
        const keyId = req.headers['apca-api-key-id'];
        const secretKey = req.headers['apca-api-secret-key'];
        let feed = watchlist;
        let keys: AlpacaKeys | undefined;
        if (keyId !== undefined || secretKey !== undefined) {
          if (typeof keyId !== 'string' || !keyId || typeof secretKey !== 'string' || !secretKey) {
            sendText(res, method, 400, 'text/plain; charset=utf-8', 'Both Alpaca fields are required.');
            return;
          }
          keys = { keyId, secretKey };
          const tag = createHash('sha256').update(keyId).update('\0').update(secretKey).digest('hex');
          if (browserFeed?.tag !== tag) browserFeed = { tag, feed: new WatchlistFeed(options) };
          feed = browserFeed.feed;
        }
        const snapshot = await feed.read(keys);
        sendText(res, method, 200, 'application/json; charset=utf-8', JSON.stringify(snapshot));
      } catch {
        sendText(res, method, 502, 'text/plain; charset=utf-8', 'Watchlist unavailable.');
      }
      return;
    }

    // D13: FOMC calendar proxy — fixed official Federal Reserve URL only
    if (urlPath === '/api/fomc') {
      const now = nowFn();
      if (cachedFomc && now - cachedFomc.fetchedAt < FOMC_CACHE_TTL_MS) {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        if (method === 'GET') res.end(cachedFomc.html);
        else res.end();
        return;
      }

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), FOMC_TIMEOUT_MS);
      try {
        const upstream = await fetchImpl(FED_FOMC_URL, {
          signal: controller.signal,
          headers: { 'User-Agent': 'Investa/1.0' },
        });
        if (!upstream.ok) {
          res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' });
          res.end(`Upstream error: HTTP ${upstream.status}`);
          return;
        }
        const html = await upstream.text();
        cachedFomc = { html, fetchedAt: nowFn() };
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        if (method === 'GET') res.end(html);
        else res.end();
      } catch {
        res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end("Couldn't fetch FOMC schedule.");
      } finally {
        clearTimeout(timer);
      }
      return;
    }

    // D19: fed funds rate — FRED's DFF CSV (fixed URL only), cached 12 h; falls back to the last
    // good copy, then to the bundled DFF.csv, and retries FRED 30 minutes after a failure
    if (urlPath === '/api/fed-funds') {
      const now = nowFn();
      const csvType = 'text/csv; charset=utf-8';
      if (cachedDff && now - cachedDff.fetchedAt < DFF_CACHE_TTL_MS) {
        sendText(res, method, 200, csvType, cachedDff.csv, { 'X-Fed-Funds-Source': 'cache' });
        return;
      }
      if (dffFailedAt === null || now - dffFailedAt >= DFF_RETRY_MS) {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), DFF_TIMEOUT_MS);
        try {
          const upstream = await fetchImpl(FRED_DFF_URL, {
            signal: controller.signal,
            headers: { 'User-Agent': 'Investa/1.0' },
          });
          const text = upstream.ok ? await upstream.text() : '';
          if (upstream.ok && looksLikeDffCsv(text)) {
            cachedDff = { csv: text, fetchedAt: nowFn() };
            dffFailedAt = null;
            sendText(res, method, 200, csvType, text, { 'X-Fed-Funds-Source': 'fred' });
            return;
          }
          dffFailedAt = nowFn();
        } catch {
          dffFailedAt = nowFn();
        } finally {
          clearTimeout(timer);
        }
      }
      if (cachedDff) {
        sendText(res, method, 200, csvType, cachedDff.csv, { 'X-Fed-Funds-Source': 'cache' });
        return;
      }
      try {
        const fileCsv = await fs.readFile(path.join(rootDir, DFF_FALLBACK_FILE), 'utf8');
        if (looksLikeDffCsv(fileCsv)) {
          sendText(res, method, 200, csvType, fileCsv, { 'X-Fed-Funds-Source': 'file' });
          return;
        }
      } catch {
        // no bundled copy
      }
      sendText(res, method, 502, 'text/plain; charset=utf-8', "Couldn't load the fed funds rate.");
      return;
    }

    // Static file serving with strict path-traversal prevention
    let decodedPath: string;
    try {
      decodedPath = decodeURIComponent(urlPath);
    } catch {
      res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Bad Request');
      return;
    }

    const relPath = decodedPath === '/' ? 'index.html' : decodedPath.replace(/^\/+/, '');
    const fullPath = path.resolve(rootDir, relPath);
    if (!fullPath.startsWith(rootDir + path.sep) && fullPath !== rootDir) {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Forbidden');
      return;
    }

    try {
      const stat = await fs.stat(fullPath);
      if (!stat.isFile()) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Not Found');
        return;
      }
      const ext = path.extname(fullPath).toLowerCase();
      const contentType = MIME_TYPES[ext] ?? 'application/octet-stream';
      const content = await fs.readFile(fullPath);
      res.writeHead(200, { 'Content-Type': contentType });
      if (method === 'GET') res.end(content);
      else res.end();
    } catch {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not Found');
    }
  });
}

// Run directly when executed as main entry point
const isMain =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isMain) {
  const here = path.dirname(fileURLToPath(import.meta.url));
  // When compiled to dist/src/server.js, project root is two levels up
  const rootDir = path.resolve(here, '..', '..');
  const port = Number(process.env.PORT) || 8000;
  const host = process.env.HOST || '127.0.0.1';
  const server = createAppServer({ rootDir, alpaca: {
    keyId: process.env.APCA_API_KEY_ID?.trim() ?? '',
    secretKey: process.env.APCA_API_SECRET_KEY?.trim() ?? '',
  } });
  server.listen(port, host, () => {
    console.log(`Investa running at http://${host}:${port}`);
  });
}
