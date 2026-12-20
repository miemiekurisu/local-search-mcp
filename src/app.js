import { CONFIG, ensureDir } from './config/index.js';
import { ProxyRouter } from './config/proxy.js';
import { PlaywrightPool } from './browser/playwrightPool.js';
import { ArtifactStore } from './artifacts/artifactStore.js';
import { SearchKernel } from './kernel/searchKernel.js';
import { ToolRegistry } from './registry/toolRegistry.js';
import { PaperKernel } from './papers/paperKernel.js';
import { PaperCacheStore } from './papers/cache/paperCacheStore.js';
import { PaperCacheCleanup } from './papers/cache/paperCacheCleanup.js';
import { PaperContentKernel } from './papers/content/paperContentKernel.js';
import { RequestCache } from './common/requestCache.js';
import { MemoryGuard } from './common/memoryGuard.js';

export function createKernel() {
  ensureDir(CONFIG.artifactDir);
  ensureDir(CONFIG.browserStateDir);
  const proxyRouter = new ProxyRouter();
  const artifactStore = new ArtifactStore(CONFIG.artifactDir);
  const browserPool = new PlaywrightPool(proxyRouter);
  const requestCache = CONFIG.requestCache.enabled ? new RequestCache({
    name: 'local-search',
    maxEntries: CONFIG.requestCache.maxEntries,
    maxBytes: CONFIG.requestCache.maxBytes,
    maxEntryBytes: CONFIG.requestCache.maxEntryBytes,
    defaultTtlMs: CONFIG.requestCache.searchTtlMs
  }) : null;

  const toolRegistry = new ToolRegistry();
  // Cache maintenance is only useful when paper tools are registered. Loading
  // the manifest and creating cache directories on a host that disabled the
  // paper surface is pure startup cost (and a synchronous manifest read).
  const paperToolsEnabled = process.env.ENABLE_PAPER_TOOLS === 'true';
  const paperCacheStore = paperToolsEnabled && CONFIG.paperCache.enabled ? new PaperCacheStore() : null;
  const paperCacheCleanup = paperCacheStore ? new PaperCacheCleanup(paperCacheStore) : null;

  // Relief is intentionally cheap and idempotent: only drop in-memory cached payloads
  // and retire parked tabs. Paper cache maintenance is disk-heavy and runs on its own
  // timer; doing a full manifest scan/unlink pass here blocks the event loop exactly
  // when the host is already under memory pressure.
  const memoryGuard = new MemoryGuard({
    ...CONFIG.memoryGuard,
    onRelief: async () => {
      requestCache?.clear();
      await browserPool.relieveMemory?.();
    }
  });
  memoryGuard.start();

  const kernel = new SearchKernel({ proxyRouter, browserPool, artifactStore, requestCache, memoryGuard });
  let paperKernel = null;
  let paperContentKernel = null;

  if (paperToolsEnabled) {
    paperKernel = new PaperKernel({ artifactStore, paperCacheStore });
    paperContentKernel = new PaperContentKernel({
      paperKernel,
      paperCacheStore,
      // Paper PDF/HTML downloads use the same process-wide slot as fetch_page;
      // otherwise MAX_FETCH_CONCURRENCY bounds two independent pools and the
      // actual download concurrency can be twice the configured value.
      fetchSemaphore: kernel.fetcher?.fetchSemaphore || null,
      assertHeavyAllowed: () => kernel.assertHeavyAllowed?.()
    });

    // Real (non-dry-run) periodic cache cleanup is the only eviction path now;
    // the content kernel no longer does a full post-fetch cleanup pass.
    // PaperCacheCleanup owns and closes the timer.
    paperCacheCleanup?.start();

    const missing = [];
    if (!process.env.OPENALEX_API_KEY) missing.push('OpenAlex (get key: https://openalex.org/keys)');
    if (!process.env.CROSSREF_MAILTO) missing.push('Crossref (set CROSSREF_MAILTO=your@email for higher rate limits)');
    if (!process.env.UNPAYWALL_EMAIL) missing.push('Unpaywall (set UNPAYWALL_EMAIL=your@email)');
    if (missing.length) {
      console.warn('[local-search-mcp] Paper sources requiring config:');
      for (const msg of missing) console.warn('  ⚠ ' + msg);
      console.warn('  → Unconfigured sources will be skipped at runtime.');
    }
  }

  return {
    kernel,
    browserPool,
    toolRegistry,
    paperKernel,
    paperContentKernel,
    paperCacheStore,
    paperCacheCleanup,
    requestCache,
    memoryGuard
  };
}
