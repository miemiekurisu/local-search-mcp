// Browser-first DuckDuckGo behaviour. The static ladder is covered separately;
// this file exercises the normal homepage form and its fallback policy.
process.env.DUCKDUCKGO_MIN_INTERVAL_MS = '0';
process.env.DUCKDUCKGO_BLOCK_COOLDOWN_MS = '0';
process.env.LOW_POWER_DEVICE = 'true';

import { test } from 'node:test';
import assert from 'node:assert';

const { searchDuckDuckGo } = await import('../src/engines/duckduckgo_http.js');
const { markSignalDeadline } = await import('../src/utils/abort.js');

const HOME = 'https://duckduckgo.com/';
const MAIN = 'https://duckduckgo.com/?q=q&ia=web';
const HOME_PAGE = '<html><body><input name="q"><button>Search</button></body></html>';
const MAIN_SERP = '<article><h2><a data-testid="result-title-a" href="https://home.example.com/1">Home One</a></h2>' +
  '<div data-result="snippet">home snippet</div></article>';
const LITE_SERP = '<table><tr><td><a class="result-link" href="https://lite.example.com/1">Lite One</a></td></tr>' +
  '<tr><td class="result-snippet">lite snippet</td></tr></table>';
const HOME_418 = '<html><body>Unexpected error. Please try again. anonymous error code 84f2</body></html>';

function response(status) {
  return { status: () => status };
}

function makePage({ homeStatus = 200, homeHtml = HOME_PAGE, mainHtml = MAIN_SERP, liteHtml = LITE_SERP, submitWorks = true } = {}) {
  const navs = [];
  const page = {
    navs,
    submitted: false,
    current: '',
    mouse: { async wheel() {} },
    async goto(url) {
      navs.push(url);
      this.current = url;
      if (url === HOME) return response(homeStatus);
      return response(200);
    },
    url() {
      return this.submitted ? MAIN : this.current;
    },
    async content() {
      if (this.current === HOME) return this.submitted ? (submitWorks ? mainHtml : HOME_PAGE) : homeHtml;
      if (this.current.includes('lite.duckduckgo.com')) return liteHtml;
      return MAIN_SERP;
    },
    locator(selector) {
      const loc = {
        async waitFor() {
          if (selector.includes('name="q"') && !submitWorks) throw new Error('search input missing');
        },
        async click() {},
        async fill(value) { page.query = value; },
        async press(key) {
          if (key === 'Enter') page.submitted = true;
        }
      };
      return { first: () => loc };
    },
    async waitForSelector() { return null; },
    async waitForLoadState() { return null; },
    async waitForTimeout() { return null; },
    async press(selector, key) {
      if (key === 'Enter') this.submitted = true;
    }
  };
  return page;
}

function poolFor(page, seen = []) {
  return {
    seen,
    async withPage(opts, fn) {
      seen.push(opts);
      return await fn(page);
    }
  };
}

test('duckduckgo auto uses the homepage form and reuses the session', async () => {
  delete process.env.DUCKDUCKGO_MODE;
  const page = makePage();
  const pool = poolFor(page);
  const results = await searchDuckDuckGo('q', { browserPool: pool, limit: 3 });

  assert.deepStrictEqual(page.navs, [HOME], 'the normal homepage is the first and only hop');
  assert.strictEqual(page.query, 'q');
  assert.deepStrictEqual(results.map((r) => r.url), ['https://home.example.com/1']);
  assert.strictEqual(results[0].snippet, 'home snippet');
  assert.strictEqual(pool.seen[0].sessionKey, 'duckduckgo');
  assert.strictEqual(pool.seen[0].reuseSession, true);
});

test('duckduckgo auto falls back to the static ladder after a 418 homepage', async () => {
  delete process.env.DUCKDUCKGO_MODE;
  const page = makePage({ homeStatus: 418, homeHtml: HOME_418 });
  const results = await searchDuckDuckGo('q', { browserPool: poolFor(page), limit: 3 });

  assert.deepStrictEqual(page.navs, [HOME, 'https://lite.duckduckgo.com/lite/?q=q']);
  assert.deepStrictEqual(results.map((r) => r.url), ['https://lite.example.com/1']);
});

test('duckduckgo browser mode never visits lite/html', async () => {
  process.env.DUCKDUCKGO_MODE = 'browser';
  try {
    const page = makePage({ homeStatus: 418, homeHtml: HOME_418 });
    const results = await searchDuckDuckGo('q', { browserPool: poolFor(page), limit: 3 });
    assert.deepStrictEqual(page.navs, [HOME, MAIN]);
    assert.deepStrictEqual(results.map((r) => r.url), ['https://home.example.com/1']);
  } finally {
    delete process.env.DUCKDUCKGO_MODE;
  }
});

test('missing homepage input falls through instead of hanging', async () => {
  delete process.env.DUCKDUCKGO_MODE;
  const page = makePage({ submitWorks: false });
  const results = await searchDuckDuckGo('q', { browserPool: poolFor(page), limit: 3 });
  assert.deepStrictEqual(page.navs, [HOME, 'https://lite.duckduckgo.com/lite/?q=q']);
  assert.strictEqual(results[0].url, 'https://lite.example.com/1');
});

test('homepage is skipped when the caller budget cannot cover it', async () => {
  delete process.env.DUCKDUCKGO_MODE;
  const page = makePage();
  const signal = new AbortController().signal;
  markSignalDeadline(signal, 500);
  await assert.rejects(
    searchDuckDuckGo('q', { browserPool: poolFor(page), signal }),
    { code: 'ENGINE_TIMEOUT' }
  );
  assert.deepStrictEqual(page.navs, [], 'no page slot is taken for a homepage that cannot finish');
});
