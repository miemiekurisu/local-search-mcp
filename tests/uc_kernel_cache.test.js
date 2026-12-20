import test from 'node:test';
import assert from 'node:assert/strict';
import { SearchKernel } from '../src/kernel/searchKernel.js';
import { RequestCache } from '../src/common/requestCache.js';

const tick = () => new Promise(resolve => setTimeout(resolve, 0));

function makeKernel({ searchMany, fetchPage, memoryGuard = null } = {}) {
  const kernel = Object.create(SearchKernel.prototype);
  let searchCalls = 0;
  let fetchCalls = 0;
  kernel.proxyRouter = {
    status: () => ({ profiles: {} }),
    resolveForEngine: () => ({ profile: 'auto' })
  };
  kernel.browserPool = {
    sessionStatus: () => ({}),
    pageQueueStatus: () => ({ active_pages: 0, max_pages: 1, queued_pages: 0 })
  };
  kernel.engines = {
    defaultSearchEngines: () => ['wikipedia'],
    list: () => [],
    searchMany: async (...args) => {
      searchCalls++;
      return searchMany ? searchMany(...args) : {
        results: [{ title: 'T', url: 'https://example.com/a', snippet: 's', engine: 'wikipedia', rank: 1 }],
        failures: [],
        engines_tried: ['wikipedia']
      };
    }
  };
  kernel.fetcher = {
    normalizeUrl: url => url,
    queueStatus: () => ({ active: 0, queued: 0 }),
    fetchPage: async (...args) => {
      fetchCalls++;
      return fetchPage ? fetchPage(...args) : { status: 'success', artifact_ref: 'artifact://pages/1.txt', text_preview: 'body', fetch_mode: 'http' };
    },
    close: () => {}
  };
  let artifactId = 0;
  kernel.artifactStore = {
    writeText: () => `artifact://search/${++artifactId}.txt`,
    read: () => ({})
  };
  kernel.requestCache = new RequestCache({ maxEntries: 32, maxBytes: 1024 * 1024, maxEntryBytes: 256 * 1024, defaultTtlMs: 1000 });
  kernel.memoryGuard = memoryGuard;
  return {
    kernel,
    searchCalls: () => searchCalls,
    fetchCalls: () => fetchCalls
  };
}

test('identical concurrent searches coalesce into one engine run and one artifact', async () => {
  const { kernel, searchCalls } = makeKernel({
    searchMany: async () => {
      await tick();
      return {
        results: [{ title: 'T', url: 'https://example.com/a', snippet: 's', engine: 'wikipedia', rank: 1 }],
        failures: [],
        engines_tried: ['wikipedia']
      };
    }
  });
  const args = { query: 'same query', engines: ['wikipedia'], fetch_top_k: 0, timeout_ms: 5000 };
  const [a, b] = await Promise.all([kernel.searchWeb(args), kernel.searchWeb(args)]);
  assert.equal(searchCalls(), 1);
  assert.equal(a, b, 'coalesced callers receive the same result object');
  assert.equal(a.artifact_ref, 'artifact://search/1.txt');
  const snapshot = kernel.requestCache.snapshot();
  assert.equal(snapshot.coalesced, 1);
  assert.equal(snapshot.loads, 1);
  kernel.requestCache.close();
});

test('different timeout budgets do not share a cached search result', async () => {
  const { kernel, searchCalls } = makeKernel();
  await kernel.searchWeb({ query: 'q', engines: ['wikipedia'], fetch_top_k: 0, timeout_ms: 5000 });
  await kernel.searchWeb({ query: 'q', engines: ['wikipedia'], fetch_top_k: 0, timeout_ms: 30000 });
  assert.equal(searchCalls(), 2);
  kernel.requestCache.close();
});

test('engine aliases and default expansion share one cache identity', async () => {
  const { kernel, searchCalls } = makeKernel();
  await kernel.searchWeb({ query: 'alias q', engines: ['default', 'duck.ai'], fetch_top_k: 0 });
  await kernel.searchWeb({ query: 'alias q', engines: ['wikipedia', 'duckai'], fetch_top_k: 0 });
  assert.equal(searchCalls(), 1);
  kernel.requestCache.close();
});

test('identical concurrent page fetches coalesce into one fetcher call', async () => {
  const { kernel, fetchCalls } = makeKernel({
    fetchPage: async () => {
      await tick();
      return { status: 'success', artifact_ref: 'artifact://pages/1.txt', text_preview: 'body', fetch_mode: 'http' };
    }
  });
  const args = { url: 'https://example.com/a', max_chars: 4000, proxy_profile: 'auto' };
  const [a, b] = await Promise.all([kernel.fetchPage(args), kernel.fetchPage(args)]);
  assert.equal(fetchCalls(), 1);
  assert.equal(a, b);
  assert.equal(kernel.requestCache.snapshot().coalesced, 1);
  kernel.requestCache.close();
});

test('memory pressure rejects heavy work before the loader starts', async () => {
  const { kernel, searchCalls } = makeKernel({
    memoryGuard: {
      assertHeavyAllowed: () => {
        throw Object.assign(new Error('memory pressure critical'), { code: 'MEMORY_PRESSURE' });
      },
      status: () => ({ level: 'critical' })
    }
  });
  await assert.rejects(
    kernel.searchWeb({ query: 'q', engines: ['wikipedia'], fetch_top_k: 0 }),
    err => err.code === 'MEMORY_PRESSURE'
  );
  assert.equal(searchCalls(), 0);
  assert.equal(kernel.requestCache.snapshot().errors, 1);
  kernel.requestCache.close();
});

test('memory pressure still gates search and fetch when the request cache is disabled', async () => {
  const { kernel, searchCalls, fetchCalls } = makeKernel({
    memoryGuard: {
      assertHeavyAllowed: () => {
        throw Object.assign(new Error('memory pressure critical'), { code: 'MEMORY_PRESSURE' });
      }
    }
  });
  kernel.requestCache.close();
  kernel.requestCache = null;

  await assert.rejects(
    kernel.searchWeb({ query: 'q', engines: ['wikipedia'], fetch_top_k: 0 }),
    err => err.code === 'MEMORY_PRESSURE'
  );
  await assert.rejects(
    kernel.fetchPage({ url: 'https://example.com/a' }),
    err => err.code === 'MEMORY_PRESSURE'
  );
  assert.equal(searchCalls(), 0);
  assert.equal(fetchCalls(), 0);
});

test('engineStatus exposes fetch queue, cache and memory state', () => {
  const { kernel } = makeKernel({
    memoryGuard: { status: () => ({ level: 'normal', pressure: 0.2 }) }
  });
  const status = kernel.engineStatus();
  assert.deepEqual(status.fetch_queue, { active: 0, queued: 0 });
  assert.equal(status.request_cache.loads, 0);
  assert.deepEqual(status.memory, { level: 'normal', pressure: 0.2 });
  kernel.requestCache.close();
});
