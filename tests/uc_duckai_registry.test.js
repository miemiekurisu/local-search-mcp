import { test } from 'node:test';
import assert from 'node:assert';

const { EngineRegistry } = await import('../src/engines/index.js');
const { getBrowserSession, listBrowserSessions } = await import('../src/browser/sessionCatalog.js');
const { classifyToolError } = await import('../src/common/httpErrors.js');

function makeRegistry(browserPool = null) {
  return new EngineRegistry({
    proxyRouter: {
      resolveForEngine: () => ({ profile: 'direct' }),
      status: () => ({ profiles: {}, engine_proxies: {} })
    },
    browserPool
  });
}

test('duckai is listed but is not a default engine', () => {
  const registry = makeRegistry();
  const duckai = registry.list().find((engine) => engine.id === 'duckai');
  assert.ok(duckai);
  assert.strictEqual(duckai.chromium_only, true);
  assert.strictEqual(duckai.session, 'duckai');
  assert.ok(!registry.defaultSearchEngines().includes('duckai'));
});

test('duck.ai aliases normalize before dispatch', async () => {
  const registry = makeRegistry();
  const result = await registry.searchMany('q', { engines: ['duck.ai'], limit: 1 });
  assert.deepStrictEqual(result.engines_tried, ['duckai']);
  assert.strictEqual(result.failures[0].engine, 'duckai');
  assert.strictEqual(result.failures[0].code, 'BROWSER_UNAVAILABLE');
});

test('Duck.ai and DuckDuckGo have browser session entries', () => {
  assert.strictEqual(getBrowserSession('duckai').homeUrl, 'https://duck.ai/');
  assert.strictEqual(getBrowserSession('duckduckgo').homeUrl, 'https://duckduckgo.com/');
  assert.ok(listBrowserSessions().some((session) => session.id === 'duckai'));
});

test('busy and throttled queue outcomes are 503 with retry semantics', () => {
  for (const code of ['DUCKAI_BUSY', 'DDG_THROTTLED', 'PAGE_BUSY', 'MEMORY_PRESSURE']) {
    const result = classifyToolError(Object.assign(new Error(code), { code }));
    assert.strictEqual(result.transient, true, code);
    assert.strictEqual(result.status, 503, code);
  }
});
