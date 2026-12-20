// The DuckDuckGo endpoint ladder: /lite is the hop that still answers from this egress,
// the static endpoints stay cheap while somebody else holds the page slot, and a block
// has to stay distinguishable from a parse failure and from plain congestion.
process.env.DUCKDUCKGO_MIN_INTERVAL_MS = '0';
// These cases exercise the static endpoint ladder itself; the production default
// now tries the homepage form first. Keep this file deterministic by pinning the
// compatibility mode before importing the engine module.
process.env.DUCKDUCKGO_MODE = 'http';
// Most tests assert the raw ladder order; the cooldown is exercised explicitly at the
// end (module state survives within this file).
process.env.DUCKDUCKGO_BLOCK_COOLDOWN_MS = '0';

import { test } from 'node:test';
import assert from 'node:assert';

const { searchDuckDuckGo } = await import('../src/engines/duckduckgo_http.js');
const { markSignalDeadline } = await import('../src/utils/abort.js');
const DDG_HTML = '<div class="result"><a class="result__a" href="https://html.example.com/1">Html One</a><div class="result__snippet">html snippet</div></div>';
// What the no-JS endpoint returns alongside organic results: sponsored blocks carrying
// an ad-redirect href that would otherwise be served as a destination URL.
const DDG_HTML_WITH_AD = '<div class="result result--ad"><a class="result__a" href="//duckduckgo.com/y.js?ad_provider=bing">Sponsored</a>' +
  '<div class="result__snippet">ad snippet</div></div>' +
  '<div class="result result--ad--small web-result"><a class="result__a" href="//duckduckgo.com/y.js?ad_provider=bing">Sponsored small</a></div>' +
  DDG_HTML;
const DDG_LITE = '<table><tr><td><a class="result-link" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Flite.example.com%2F1%3Futm_source%3Dddg">Lite One</a></td></tr>' +
  '<tr><td class="result-snippet">lite snippet</td></tr>' +
  '<tr><td><a class="result-link" href="https://lite.example.com/2">Lite Two</a></td></tr>' +
  '<tr><td class="result-snippet">lite snippet two</td></tr></table>';
const DDG_MAIN = '<article><h2><a data-testid="result-title-a" href="https://main.example.com/1">Main One</a></h2><div data-result="snippet">main snippet</div></article>' +
  '<article><h2><a data-testid="result-title-a" href="https://main.example.com/2">Main Two</a></h2><div data-result="snippet">main snippet two</div></article>';
// The main SERP carries sponsored articles in the same shape as organic ones; only the
// y.js href gives them away.
const DDG_MAIN_WITH_AD = '<article><h2><a data-testid="result-title-a" href="https://duckduckgo.com/y.js?ad_domain=shop.example&ad_provider=bing">Sponsored</a></h2>' +
  '<div data-result="snippet">ad snippet</div></article>' + DDG_MAIN;
// What a shared egress IP gets back when DuckDuckGo soft-blocks it: a challenge page on
// HTTP 200 or 202, which a status check alone never catches.
const DDG_CHALLENGE = '<html><body><div class="anomaly-modal"><p>Unfortunately, bots use DuckDuckGo too.</p>' +
  '<p>Please complete the following challenge to confirm this search was made by a human.</p>' +
  '<p>Select all squares containing a duck</p>' +
  '<p>Please email the following code to: error-lite+4a8a@duckduckgo.com</p></div></body></html>';
const DDG_CLEAN = '<html><body>nothing here</body></html>';
const onMain = (url) => url.startsWith('https://duckduckgo.com/');
const onHtml = (url) => url.includes('html.duckduckgo.com');
const onLite = (url) => url.includes('lite.duckduckgo.com');
const hop = (url) => (onMain(url) ? 'main' : onHtml(url) ? 'html' : 'lite');
const failure = async (promise) => promise.then(() => null, (err) => err);
function scriptedPool({ contentFor = () => DDG_CLEAN, statusFor = () => 200, onGoto = null, contended = false } = {}) {
  const navs = [];
  const page = {
    mouse: { async wheel() {} },
    async waitForTimeout() {},
    async waitForSelector() {},
    async goto(url, opts) {
      navs.push(url);
      if (onGoto) return onGoto(url, opts);
      return { status: () => statusFor(url) };
    },
    async content() { return contentFor(navs[navs.length - 1]); }
  };
  return { navs, isContended: () => contended, async withPage(opts, fn) { return fn(page); } };
}
test('duckduckgo starts at the lite SERP that still answers', async () => {
  const pool = scriptedPool({ contentFor: (url) => (onLite(url) ? DDG_LITE : DDG_CLEAN) });
  const results = await searchDuckDuckGo('q', { browserPool: pool, limit: 5 });
  assert.deepStrictEqual(pool.navs, ['https://lite.duckduckgo.com/lite/?q=q'], 'one navigation when lite answers');
  assert.deepStrictEqual(results.map((r) => r.url), ['https://lite.example.com/1', 'https://lite.example.com/2']);
  assert.strictEqual(results[0].snippet, 'lite snippet');
});
test('a blocked lite SERP falls through to the html endpoint', async () => {
  const pool = scriptedPool({ contentFor: (url) => (onLite(url) ? DDG_CHALLENGE : DDG_HTML) });
  const results = await searchDuckDuckGo('q', { browserPool: pool, limit: 5 });
  assert.deepStrictEqual(pool.navs.map(hop), ['lite', 'html']);
  assert.strictEqual(results[0].url, 'https://html.example.com/1');
});
test('sponsored blocks are not organic results', async () => {
  const pool = scriptedPool({ contentFor: (url) => (onHtml(url) ? DDG_HTML_WITH_AD : DDG_CLEAN) });
  const results = await searchDuckDuckGo('q', { browserPool: pool, limit: 5 });
  assert.deepStrictEqual(results.map((r) => r.url), ['https://html.example.com/1'], 'the two result--ad blocks are skipped');
});
test('main SERP sponsored articles are not organic results', async () => {
  const pool = scriptedPool({ contentFor: (url) => (onMain(url) ? DDG_MAIN_WITH_AD : DDG_CLEAN) });
  const results = await searchDuckDuckGo('q', { browserPool: pool, limit: 5 });
  assert.deepStrictEqual(results.map((r) => r.url), ['https://main.example.com/1', 'https://main.example.com/2'], 'the y.js ad link is skipped');
});
test('lite results keep their snippets and lose the redirect', async () => {
  const pool = scriptedPool({ contentFor: (url) => (onLite(url) ? DDG_LITE : DDG_CLEAN) });
  const results = await searchDuckDuckGo('q', { browserPool: pool, limit: 5 });
  assert.deepStrictEqual(pool.navs.map(hop), ['lite']);
  assert.deepStrictEqual(results.map((r) => r.url), ['https://lite.example.com/1', 'https://lite.example.com/2']);
  assert.strictEqual(results[0].snippet, 'lite snippet', 'sibling rows are matched by position');
});
test('a queued page holds the main SERP until the cheap ones answer', async () => {
  const pool = scriptedPool({ contentFor: (url) => (onHtml(url) ? DDG_HTML : DDG_CLEAN), contended: true });
  const results = await searchDuckDuckGo('q', { browserPool: pool, limit: 5 });
  assert.deepStrictEqual(pool.navs.map(hop), ['lite', 'html'], 'the cheapest hops answer first while a slot is queued');
  assert.strictEqual(results[0].url, 'https://html.example.com/1');
});
test('every endpoint blocked is a block, not a parse failure', async () => {
  const pool = scriptedPool({ contentFor: () => DDG_CHALLENGE });
  const err = await failure(searchDuckDuckGo('q', { browserPool: pool, limit: 5 }));
  assert.strictEqual(err.code, 'ENGINE_BLOCKED');
  assert.deepStrictEqual(err.details.endpoints_tried, ['lite', 'html', 'main'], 'the operator sees the whole ladder was tried');
});
test('an HTTP 202 with an innocent body is still a block', async () => {
  const pool = scriptedPool({ contentFor: () => DDG_MAIN, statusFor: () => 202 });
  const err = await failure(searchDuckDuckGo('q', { browserPool: pool }));
  assert.strictEqual(err.code, 'ENGINE_BLOCKED', 'a 2xx challenge must not read as selector rot');
  assert.match(err.message, /HTTP 202/);
});
test('a 200 challenge is recognised by its form when the modal class changes', async () => {
  const pool = scriptedPool({
    contentFor: () => '<html><body><form id="challenge-form" action="//duckduckgo.com/anomaly.js"></form></body></html>'
  });
  const err = await failure(searchDuckDuckGo('q', { browserPool: pool }));
  assert.strictEqual(err.code, 'ENGINE_BLOCKED', 'a challenge body with no result list must not read as selector rot');
  assert.match(err.message, /challenge-form/);
});
test('a navigation failure on one endpoint tries the next', async () => {
  const pool = scriptedPool({
    contentFor: (url) => (onHtml(url) ? DDG_HTML : DDG_CLEAN),
    onGoto: (url) => { if (onLite(url)) throw new Error('page.goto: net::ERR_TIMEDOUT'); return { status: () => 200 }; }
  });
  const results = await searchDuckDuckGo('q', { browserPool: pool, limit: 5 });
  assert.deepStrictEqual(results.map((r) => r.url), ['https://html.example.com/1'], 'a slow lite hop does not kill the engine');
  assert.deepStrictEqual(pool.navs.map(hop), ['lite', 'html']);
});
test('a budget too small to navigate is not reported as a parse failure', async () => {
  const pool = scriptedPool();
  const signal = new AbortController().signal;
  signal.deadlineAt = Date.now() + 500;
  const err = await failure(searchDuckDuckGo('q', { browserPool: pool, signal }));
  assert.strictEqual(err.code, 'ENGINE_TIMEOUT');
  assert.deepStrictEqual(pool.navs, [], 'no page slot is occupied for a navigation that cannot finish');
});
// Measured on a single-core board: the main SERP needed 51 s of a 20 s budget while /html
// answered in 6 s. Giving the whole deadline to the first hop meant the static endpoints
// were never navigated and the caller only ever saw "Engine timed out after 20000ms".
test('one slow hop cannot spend the whole ladder', async () => {
  const timeouts = {};
  const pool = scriptedPool({
    onGoto: (url, opts) => {
      timeouts[hop(url)] = opts?.timeout;
      throw new Error(`page.goto: navigation timeout (${opts?.timeout}ms) exceeded`);
    }
  });
  const signal = new AbortController().signal;
  markSignalDeadline(signal, 20000);
  const err = await failure(searchDuckDuckGo('q', { browserPool: pool, limit: 5, signal }));
  assert.deepStrictEqual(Object.keys(timeouts), ['lite', 'html', 'main'], 'every hop is reached, not just the first');
  assert.ok(timeouts.lite < 20000 / 2, `lite spent ${timeouts.lite}ms of a 20s budget`);
  assert.ok(timeouts.lite >= 4000, `lite's share (${timeouts.lite}ms) is too small to navigate with`);
  assert.ok(timeouts.html >= 4000 && timeouts.html < 20000, `html got ${timeouts.html}ms`);
  assert.ok(timeouts.main > timeouts.html, `the last hop keeps what is left (${timeouts.html}ms -> ${timeouts.main}ms)`);
  assert.strictEqual(err.code, 'SERP_PARSE_FAILED');
});
test('a low-power device starts at the cheapest endpoint even with nothing queued', async () => {
  process.env.LOW_POWER_DEVICE = 'true';
  try {
    const pool = scriptedPool({ contentFor: (url) => (onHtml(url) ? DDG_HTML : DDG_CLEAN) });
    const results = await searchDuckDuckGo('q', { browserPool: pool, limit: 5 });
    assert.deepStrictEqual(pool.navs.map(hop), ['lite', 'html'], 'the 51s render is not the first thing a 1-slot board tries');
    assert.strictEqual(results[0].url, 'https://html.example.com/1');
  } finally {
    delete process.env.LOW_POWER_DEVICE;
  }
});
test('DUCKDUCKGO_ENDPOINTS controls the ladder', async () => {
  process.env.DUCKDUCKGO_ENDPOINTS = 'bogus,html';
  try {
    const pool = scriptedPool({ contentFor: (url) => (onHtml(url) ? DDG_HTML : DDG_CLEAN) });
    await searchDuckDuckGo('q', { browserPool: pool, limit: 5 });
    assert.deepStrictEqual(pool.navs.map(hop), ['html'], 'unknown ids drop, the rest is honoured');
  } finally {
    delete process.env.DUCKDUCKGO_ENDPOINTS;
  }
});

test('a challenged endpoint is demoted for the cooldown window', async () => {
  process.env.DUCKDUCKGO_BLOCK_COOLDOWN_MS = '60000';
  try {
    const first = scriptedPool({ contentFor: (url) => (onLite(url) ? DDG_CHALLENGE : DDG_HTML) });
    const firstResults = await searchDuckDuckGo('q', { browserPool: first, limit: 5 });
    assert.deepStrictEqual(first.navs.map(hop), ['lite', 'html'], 'lite is challenged first');
    assert.strictEqual(firstResults[0].url, 'https://html.example.com/1');

    const second = scriptedPool({ contentFor: (url) => (onHtml(url) ? DDG_HTML : DDG_LITE) });
    const secondResults = await searchDuckDuckGo('q', { browserPool: second, limit: 5 });
    assert.deepStrictEqual(second.navs.map(hop), ['html'], 'the healthy endpoint answers before the cooling one');
    assert.strictEqual(secondResults[0].url, 'https://html.example.com/1');
  } finally {
    process.env.DUCKDUCKGO_BLOCK_COOLDOWN_MS = '0';
  }
});
