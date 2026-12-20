import test from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/http_server.js';
import {
  browserEngineIds,
  resolveEngineIds,
  safeReleaseSearchResources
} from '../src/common/searchCleanup.js';

function makePool({ interactive = null } = {}) {
  const calls = { releases: 0, statuses: [] };
  return {
    calls,
    sessionStatus(engine) {
      calls.statuses.push(engine);
      return engine === interactive ? { interactive_page_url: 'https://example.test/challenge' } : null;
    },
    async releaseSearchResources() {
      calls.releases++;
      return { released: true };
    }
  };
}

test('engine cleanup resolution handles aliases, default and auto', () => {
  const registry = { defaultSearchEngines: () => ['duckduckgo', 'wikipedia'] };
  assert.deepEqual(resolveEngineIds(undefined, registry), ['duckduckgo', 'wikipedia']);
  assert.deepEqual(resolveEngineIds(['auto'], registry), ['duckduckgo', 'wikipedia']);
  assert.deepEqual(resolveEngineIds(['default', 'duck.ai'], registry), ['duckduckgo', 'wikipedia', 'duckai']);
  assert.deepEqual(browserEngineIds(['wikipedia', 'duck.ai'], registry), ['duckai']);
});

test('cleanup skips non-browser engines and preserves interactive sessions', async () => {
  const idle = makePool();
  assert.deepEqual(await safeReleaseSearchResources(idle, null, ['wikipedia']), {
    released: false,
    reason: 'no_browser_engine'
  });
  assert.equal(idle.calls.releases, 0);

  const interactive = makePool({ interactive: 'chatgpt' });
  assert.deepEqual(await safeReleaseSearchResources(interactive, null, ['chatgpt', 'google']), {
    released: false,
    reason: 'interactive_page',
    engine: 'chatgpt'
  });
  assert.equal(interactive.calls.releases, 0);
});

test('cleanup is best-effort and does not throw when the pool is gone', async () => {
  assert.deepEqual(await safeReleaseSearchResources(null, null, ['google']), {
    released: false,
    reason: 'unavailable'
  });
  const broken = makePool();
  broken.releaseSearchResources = async () => { throw new Error('pool closed'); };
  const result = await safeReleaseSearchResources(broken, null, ['google']);
  assert.equal(result.released, false);
  assert.equal(result.reason, 'error');
});

test('REST and OpenAPI search routes release search resources on success and failure', async () => {
  const pool = makePool();
  let fail = false;
  const kernel = {
    searchWeb: async () => {
      if (fail) throw Object.assign(new Error('search failed'), { code: 'TEST_FAILURE' });
      return { results: [] };
    },
    searchAndFetch: async () => ({ items: [] }),
    researchProblem: async () => ({ candidates: [] }),
    fetchPage: async () => ({ status: 'success' }),
    engineStatus: async () => ({ engines: [] }),
    browserSessions: async () => ({}),
    openBrowserSession: async () => ({}),
    saveBrowserSession: async () => ({})
  };
  const { app } = createApp(kernel, pool);
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = async (path, body) => {
    const res = await fetch(`${base}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body)
    });
    return res;
  };

  try {
    assert.equal((await post('/search', { query: 'ok', engines: ['google'] })).status, 200);
    assert.equal(pool.calls.releases, 1);
    assert.deepEqual(pool.calls.statuses, ['google']);

    assert.equal((await post('/tools/search_web', { query: 'ok', engines: ['bing'] })).status, 200);
    assert.equal(pool.calls.releases, 2);

    fail = true;
    assert.equal((await post('/search', { query: 'bad', engines: ['duckduckgo'] })).status, 500);
    assert.equal(pool.calls.releases, 3);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
