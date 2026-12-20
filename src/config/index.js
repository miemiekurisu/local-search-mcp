import fs from 'fs';
import path from 'path';
import { resolveMemoryWatermarks } from '../common/memoryThresholds.js';

const LOW_POWER_DEVICE = process.env.LOW_POWER_DEVICE === 'true';
// Low-power defaults leave more headroom for Chromium's renderer burst. The
// generic 0.85/0.94 pair is appropriate for a desktop-sized cgroup, but on a
// 3 GB container it asks the guard to intervene only after the working set is
// already close to the kernel limit. The explicit environment values still win.
const { highWatermark: MEMORY_HIGH_WATERMARK, criticalWatermark: MEMORY_CRITICAL_WATERMARK } =
  resolveMemoryWatermarks({
    lowPower: LOW_POWER_DEVICE,
    highRaw: process.env.MEMORY_HIGH_WATERMARK,
    criticalRaw: process.env.MEMORY_CRITICAL_WATERMARK
  });

export const CONFIG = {
  timezone: process.env.TIMEZONE || Intl.DateTimeFormat().resolvedOptions().timeZone,
  port: Number(process.env.PORT || 8765),
  // Node's HTTP accept limit. Keep this above the expected MCP client count but
  // below the point where a connection flood can pin file descriptors and memory.
  serverMaxConnections: clampInt(process.env.SERVER_MAX_CONNECTIONS, LOW_POWER_DEVICE ? 128 : 256, 1, 4096),
  mcpBearerToken: process.env.MCP_BEARER_TOKEN || '',
  rateLimitMaxRequests: clampInt(process.env.RATE_LIMIT_MAX_REQUESTS, 300, 1, 10000),
  rateLimitWindowMs: clampInt(process.env.RATE_LIMIT_WINDOW_MS, 60000, 1000, 3600000),
  // Trust proxy hop count for req.ip. Default 0 = do NOT trust X-Forwarded-For,
  // so the rate limiter keys on the real socket address and cannot be bypassed
  // by spoofing the header. Set to N only when behind N trusted reverse proxies.
  trustProxyHops: clampInt(process.env.TRUST_PROXY, 0, 0, 8),
  artifactDir: process.env.ARTIFACT_DIR || '/data/artifacts',
  artifactTtlDays: clampInt(process.env.ARTIFACT_TTL_DAYS, 7, 1, 365),
  browserStateDir: process.env.BROWSER_STATE_DIR || '/data/browser-state',
  defaultSearchLimit: clampInt(process.env.DEFAULT_SEARCH_LIMIT, 20, 1, 20),
  maxSearchLimit: clampInt(process.env.MAX_SEARCH_LIMIT, 20, 1, 20),
  maxFetchConcurrency: clampInt(process.env.MAX_FETCH_CONCURRENCY, LOW_POWER_DEVICE ? 1 : 3, 1, 8),
  // Direct HTTP/PDF fetches now share one process-wide semaphore. `maxFetchConcurrency`
  // bounds both the in-search fan-out and every standalone fetch_page call, so two MCP
  // clients can no longer download two 50 MB PDFs at the same time on a 3.7 GB host.
  maxFetchQueueWaiters: clampInt(process.env.MAX_FETCH_QUEUE_WAITERS, LOW_POWER_DEVICE ? 4 : 16, 0, 500),
  fetchQueueTimeoutMs: clampInt(process.env.FETCH_QUEUE_TIMEOUT_MS, LOW_POWER_DEVICE ? 20000 : 60000, 1000, 600000),
  // PDF bodies bypass FETCH_BODY_MAX_BYTES because they are buffered for text
  // extraction. A 50 MB ceiling on a 3.7 GB host lets two concurrent clients
  // hold 100 MB of Buffers plus PDF.js structures; low-power deployments use
  // 16 MB instead.
  pdfMaxBytes: clampInt(process.env.PDF_MAX_BYTES, LOW_POWER_DEVICE ? 16 * 1024 * 1024 : 50 * 1024 * 1024, 1024 * 1024, 200 * 1024 * 1024),
  defaultTimeoutMs: clampInt(process.env.DEFAULT_TIMEOUT_MS, 15000, 2000, 120000),
  browserTimeoutMs: clampInt(process.env.BROWSER_TIMEOUT_MS, 45000, 5000, 180000),
  headless: (process.env.SEARCH_HEADLESS || 'true') !== 'false',
  chromeDevtoolsMcpCommand: process.env.CHROME_DEVTOOLS_MCP_COMMAND || 'node_modules/.bin/chrome-devtools-mcp',
  chromeDevtoolsMcpBrowserUrl: process.env.CHROME_DEVTOOLS_MCP_BROWSER_URL || process.env.CDP_URL || 'http://127.0.0.1:9224',
  customEnginesFile: process.env.CUSTOM_ENGINES_FILE || '/app/config/search_engines.json',
  proxyProfilesFile: process.env.PROXY_PROFILES_FILE || '/app/config/proxy_profiles.json',

  // In-process request coalescing cache. Identical searches from several agents are
  // served by one browser run instead of N queued copies. Deliberately local: no
  // Redis, no extra daemon, no second container.
  requestCache: {
    enabled: (process.env.REQUEST_CACHE_ENABLED || 'true') !== 'false',
    maxEntries: clampInt(process.env.REQUEST_CACHE_MAX_ENTRIES, 200, 1, 10000),
    maxBytes: clampInt(process.env.REQUEST_CACHE_MAX_BYTES, LOW_POWER_DEVICE ? 16 * 1024 * 1024 : 48 * 1024 * 1024, 1024 * 1024, 512 * 1024 * 1024),
    maxEntryBytes: clampInt(process.env.REQUEST_CACHE_MAX_ENTRY_BYTES, 4 * 1024 * 1024, 64 * 1024, 64 * 1024 * 1024),
    searchTtlMs: clampInt(process.env.REQUEST_CACHE_SEARCH_TTL_MS, 120000, 1000, 3600000),
    fetchTtlMs: clampInt(process.env.REQUEST_CACHE_FETCH_TTL_MS, 300000, 1000, 86400000)
  },

  // Cgroup-aware pressure guard. Critical pressure rejects new heavy work instead of
  // letting the kernel OOM-killer freeze the whole container.
  memoryGuard: {
    highWatermark: MEMORY_HIGH_WATERMARK,
    criticalWatermark: MEMORY_CRITICAL_WATERMARK,
    intervalMs: clampInt(process.env.MEMORY_GUARD_INTERVAL_MS, 15000, 1000, 300000),
    minReliefIntervalMs: clampInt(process.env.MEMORY_RELIEF_MIN_INTERVAL_MS, 10000, 1000, 300000)
  },

  paperCache: {
    enabled: (process.env.PAPER_CACHE_ENABLED || 'true') !== 'false',
    dir: process.env.PAPER_CACHE_DIR || '/data/cache/papers',
    manifest: process.env.PAPER_CACHE_MANIFEST || '/data/cache/papers/manifest.sqlite',
    rawDir: process.env.PAPER_CACHE_RAW_DIR || '/data/cache/papers/raw',
    textDir: process.env.PAPER_CACHE_TEXT_DIR || '/data/cache/papers/text',
    sectionDir: process.env.PAPER_CACHE_SECTION_DIR || '/data/cache/papers/sections',
    chunkDir: process.env.PAPER_CACHE_CHUNK_DIR || '/data/cache/papers/chunks',
    tmpDir: process.env.PAPER_CACHE_TMP_DIR || '/data/cache/papers/tmp',
    maxBytes: clampInt(process.env.PAPER_CACHE_MAX_BYTES, LOW_POWER_DEVICE ? 512 * 1024 * 1024 : 10 * 1024 * 1024 * 1024, 100 * 1024 * 1024, 1024 * 1024 * 1024 * 1024),
    rawMaxBytes: clampInt(process.env.PAPER_CACHE_RAW_MAX_BYTES, LOW_POWER_DEVICE ? 128 * 1024 * 1024 : 4 * 1024 * 1024 * 1024, 50 * 1024 * 1024, 1024 * 1024 * 1024 * 1024),
    rawTtlDays: clampInt(process.env.PAPER_CACHE_RAW_TTL_DAYS, 7, 1, 365),
    textTtlDays: clampInt(process.env.PAPER_CACHE_TEXT_TTL_DAYS, 90, 1, 3650),
    bundleTtlDays: clampInt(process.env.PAPER_CACHE_BUNDLE_TTL_DAYS, 30, 1, 3650),
    fetchMaxBytes: clampInt(process.env.PAPER_FETCH_MAX_BYTES, LOW_POWER_DEVICE ? 16 * 1024 * 1024 : 50 * 1024 * 1024, 1024 * 1024, 500 * 1024 * 1024),
    maxFulltextPapers: clampInt(process.env.PAPER_FETCH_MAX_FULLTEXT_PAPERS, LOW_POWER_DEVICE ? 1 : 5, 1, 50),
    preserveRaw: (process.env.PAPER_FETCH_PRESERVE_RAW || 'false') === 'true'
  }
};

export function clampInt(v, fallback, min, max) {
  if (v === undefined || v === null || v === '') return fallback;
  const n = Number(v);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(n)));
}

export function clampFloat(v, fallback, min, max) {
  if (v === undefined || v === null || v === '') return fallback;
  const n = Number(v);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

export function readJsonIfExists(filePath, fallback) {
  try {
    if (!filePath || !fs.existsSync(filePath)) return fallback;
    const raw = fs.readFileSync(filePath, 'utf8');
    return JSON.parse(raw);
  } catch (err) {
    console.error(`[config] failed to read ${filePath}:`, err.message);
    return fallback;
  }
}

export function ensureDir(p) {
  fs.mkdirSync(p, { recursive: true });
}

export function safeJoin(base, ...parts) {
  const target = path.resolve(base, ...parts);
  const resolvedBase = path.resolve(base);
  const relative = path.relative(resolvedBase, target);
  if (relative === '' || relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new Error('unsafe path traversal');
  }
  return target;
}
