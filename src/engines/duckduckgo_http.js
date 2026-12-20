import * as cheerio from 'cheerio';
import { CONFIG } from '../config/index.js';
import { canonicalUrl, normalizeWhitespace, stripTrackingUrl, uniqueByUrl, isLikelyBlockedText } from '../utils/normalize.js';
import { makeResult, SearchEngineError } from './base.js';
import { abortError, signalRemainingMs } from '../utils/abort.js';

// DuckDuckGo now runs through the real Chromium (Playwright/CDP) instead of a raw
// HTTP fetch, matching the persistent-browser approach used for Google. The normal
// homepage form is tried first because it is the same interaction path a human uses
// in noVNC; the static /lite and /html shapes remain cheap fallbacks for shared
// egress IPs that challenge the main site.
//
// NOTE: this file keeps its historical "duckduckgo_http" filename for a smaller
// diff / easier rollback; the engine id exposed to callers stays 'duckduckgo'.

let lastRequestTime = 0;
let rateLimitTail = Promise.resolve();
// Same knob shape as GOOGLE_MIN_INTERVAL_MS: the spacing exists to stay polite to a
// rate limiter that now actively challenges shared egress IPs, so an operator on a
// quiet residential line (or a test suite) may want it shorter, not longer.
function envInt(name, fallback, min) {
  const raw = Number(process.env[name]);
  return Number.isFinite(raw) ? Math.max(min, Math.trunc(raw)) : fallback;
}
const MIN_INTERVAL_MS = envInt('DUCKDUCKGO_MIN_INTERVAL_MS', 2000, 0);
// Bound for the global DDG wait queue. Each waiting client already holds an MCP
// tool call (and often an HTTP socket); letting hundreds of them pile up behind a
// 2s spacing turns one slow stretch into a wall of engine timeouts. Overflow is
// refused immediately so clients can fall back to another engine instead.
const MAX_RATE_LIMIT_WAITERS = Math.max(
  1,
  envInt('DUCKDUCKGO_MAX_QUEUED', process.env.LOW_POWER_DEVICE === 'true' ? 2 : 8, 1)
);
let rateLimitQueued = 0;

function randomDelay(minMs = 500, maxMs = 2000) {
  return Math.floor(Math.random() * (maxMs - minMs) + minMs);
}

function delayOrAbort(ms, signal) {
  if (!signal) return new Promise(resolve => setTimeout(resolve, ms));
  return new Promise(resolve => {
    let timer = null;
    const finish = () => {
      if (timer) clearTimeout(timer);
      signal.removeEventListener('abort', finish);
      resolve();
    };
    timer = setTimeout(finish, ms);
    if (typeof timer.unref === 'function') timer.unref();
    signal.addEventListener('abort', finish, { once: true });
  });
}

// Global 2s spacing between DuckDuckGo visits. The tail used to be unbounded and
// uncancellable: every client queued behind all previous ones, and a client whose
// caller had already given up still took its turn and still slept the full
// interval. Now the queue has a ceiling and each waiter bails out as soon as its
// caller stops listening, handing the turn to the next client immediately.
async function rateLimitWait(signal = null) {
  if (signal?.aborted) throw abortError(signal, 'DuckDuckGo rate-limit wait aborted');
  if (rateLimitQueued >= MAX_RATE_LIMIT_WAITERS) {
    throw new SearchEngineError(
      'DDG_THROTTLED',
      `DuckDuckGo throttle queue is full (${rateLimitQueued} waiting for a ${MIN_INTERVAL_MS}ms slot)`,
      { engine: 'duckduckgo', retry_hint: 'Retry in a few seconds, drop duckduckgo from engines[], or raise DUCKDUCKGO_MAX_QUEUED on a bigger machine.' }
    );
  }
  rateLimitQueued++;
  try {
    const job = rateLimitTail.then(async () => {
      if (signal?.aborted) return; // caller gone before our turn: skip the sleep
      const wait = Math.max(0, lastRequestTime + MIN_INTERVAL_MS - Date.now());
      if (wait > 0) await delayOrAbort(wait, signal);
      if (signal?.aborted) return;
      lastRequestTime = Date.now();
    });
    rateLimitTail = job.then(() => {}, () => {});
    await job;
  } finally {
    rateLimitQueued--;
  }
}

// DuckDuckGo answers the same query in three shapes. Measured from this deployment
// (one query, one proxy profile, real Chromium):
//   duckduckgo.com/?q=          200, ~172 KB, 10 results  article + [data-result="snippet"]
//   html.duckduckgo.com/html/   200, ~30 KB,   8 results  .result__a
//   lite.duckduckgo.com/lite/   200, ~22 KB,  10 results  a.result-link
//
// Live behaviour moved the default away from the main site. Main is the endpoint
// DuckDuckGo's robots.txt sanctions, but on a shared egress it is also the one that
// most often answers with the anomaly/challenge page: requests that used to get a
// rendered SERP now get blocked, while /lite keeps returning results. Reliability
// therefore wins over the robots.txt preference; main stays in the ladder as the last
// resort instead of being the first thing every search walks into.
//
// /lite is the smallest and only static hop, so it is also the cheapest one for a
// one-slot ARM box. /html remains second: it is still usable when the JS-rendered
// main SERP cannot render inside the caller's budget. DUCKDUCKGO_ENDPOINTS overrides
// the idle order; only ids that exist below are honoured, so a typo cannot turn the
// ladder off silently.
const ENDPOINTS = {
  main: (q) => ({
    id: 'main',
    url: `https://duckduckgo.com/?q=${q}&ia=web`,
    parse: parseMainEndpoint,
    // Results render client-side, so domcontentloaded can beat the first <article>.
    waitFor: 'a[data-testid="result-title-a"]'
  }),
  html: (q) => ({ id: 'html', url: `https://html.duckduckgo.com/html/?q=${q}`, parse: parseHtmlEndpoint }),
  lite: (q) => ({ id: 'lite', url: `https://lite.duckduckgo.com/lite/?q=${q}`, parse: parseLiteEndpoint })
};
const DEFAULT_ENDPOINTS = ['lite', 'html', 'main'];

// Unknown ids are dropped rather than trusted: this arrives from an env var (and the
// env is the last place a typo should silently disable a whole endpoint).
function endpointOrder(raw = process.env.DUCKDUCKGO_ENDPOINTS) {
  const ids = String(raw || '').split(',').map((id) => id.trim().toLowerCase()).filter((id) => ENDPOINTS[id]);
  return ids.length ? [...new Set(ids)] : [...DEFAULT_ENDPOINTS];
}

// Under load the ladder runs cheapest-first by measured SERP size (lite ~22 KB, html
// ~30 KB, main ~172 KB). Main is the heaviest hop and the only client-rendered one, so
// it holds a scarce slot longest. Array#sort is stable, so ids an operator adds keep
// their relative order.
const CHEAPNESS = { lite: 0, html: 1, main: 2 };
function idleOrderToContended(ids) {
  return [...ids].sort((a, b) => (CHEAPNESS[a] ?? 9) - (CHEAPNESS[b] ?? 9));
}

// The same cheapest-first order is the only one that works at all on a single-core board,
// independently of queue pressure: LOW_POWER_DEVICE is what selects MAX_CONCURRENT_PAGES=1
// there, and the main SERP is client-rendered, so its navigation alone can outlast the
// engine deadline (measured on one: 51 s for `best laptop 2026` against a 20 s budget,
// while /html answered in 6 s and /lite in 9 s). Read per call like DUCKDUCKGO_ENDPOINTS.
function cheapestFirstRequested() {
  return process.env.LOW_POWER_DEVICE === 'true';
}

// A challenged endpoint is not retried first on the next query. DuckDuckGo's soft
// block is per egress and usually outlives one search; walking into it again only
// refreshes the anti-bot signal and burns a slot. Read per call so operators and
// tests can change the window without reloading the module.
function endpointBlockCooldownMs() {
  return envInt('DUCKDUCKGO_BLOCK_COOLDOWN_MS', 10 * 60 * 1000, 0);
}
const blockedUntil = new Map();

function endpointBlocked(id, now = Date.now()) {
  return (blockedUntil.get(id) || 0) > now;
}

// Stable partition: healthy endpoints keep their order, cooling-down endpoints stay
// available as the last resort. If every endpoint is cooling, the original order is
// preserved so the caller still gets a complete ladder instead of an instant failure.
function blockedLast(ids, now = Date.now()) {
  if (endpointBlockCooldownMs() <= 0) return [...ids];
  return ids
    .map((id, index) => ({ id, index, blocked: endpointBlocked(id, now) }))
    .sort((a, b) => (a.blocked - b.blocked) || (a.index - b.index))
    .map((entry) => entry.id);
}

function markEndpointBlocked(id) {
  const cooldownMs = endpointBlockCooldownMs();
  if (cooldownMs <= 0) return;
  const now = Date.now();
  // An all-blocked ladder re-touches every cooling endpoint. Refreshing the
  // expiry on each such query would keep the whole set cooling forever; only
  // start (or renew after expiry) the window on the transition into a block.
  if (endpointBlocked(id, now)) return;
  console.log(`[ddg] ${id} answered a challenge; cooling down for ${cooldownMs}ms`);
  blockedUntil.set(id, now + cooldownMs);
}

function markEndpointHealthy(id) {
  blockedUntil.delete(id);
}

// A navigation that cannot finish inside the engine's remaining budget only occupies
// the page slot on someone else's behalf, so an attempt under this is not started.
const MIN_ATTEMPT_BUDGET_MS = 4000;
// A homepage form needs to load, accept input and render its client-side SERP. Below
// this budget it is not worth taking the page slot away from the static endpoints.
const MIN_HOMEPAGE_BUDGET_MS = 8000;

const HOME_URL = 'https://duckduckgo.com/';
const HOME_INPUT_SELECTOR = 'input[name="q"], textarea[name="q"]';
const HOME_RESULT_SELECTOR = 'a[data-testid="result-title-a"]';

// "auto" is the normal production path: human-style homepage first, static
// endpoints only when that page cannot answer. "browser" disables the static
// fallback entirely; "http" preserves the old ladder for diagnostics and tests.
function duckDuckGoMode() {
  const mode = String(process.env.DUCKDUCKGO_MODE || 'auto').trim().toLowerCase();
  return mode === 'browser' || mode === 'http' ? mode : 'auto';
}

// DuckDuckGo's homepage currently redirects a challenged browser session to a
// static-pages/home-error/418.html page. It is not the usual anomaly modal, so
// classify it explicitly; otherwise a normal 200 shell would look like a parse
// failure and the engine would wait for the full deadline.
function homepageBlockSignal(status, url, html) {
  if (status === 418) return 'HTTP 418 (home-error / anti-bot)';
  if (/\/home-error\/418(?:\.html)?(?:[?#]|$)/i.test(String(url || ''))) {
    return 'DuckDuckGo 418 home-error page';
  }
  const body = String(html || '');
  if (/Unexpected error\.\s*Please try again/i.test(body) && /anonymized error code/i.test(body)) {
    return 'DuckDuckGo home error page';
  }
  return null;
}

// Phase timings are kept for every search (they cost two Date.now calls per step) but
// only printed for one slow enough to be interesting. They also travel with a failure
// in details.phases: once the engine-level deadline fires, upstream only sees
// "Engine timed out after 20000ms", and without the phases there is no way to tell a
// slow SERP from a page the pool held open long after the results were parsed.
const SLOW_TRACE_MS = Math.max(1000, Number(process.env.DUCKDUCKGO_TRACE_SLOW_MS) || 5000);

function unwrapDuckDuckGoLink(href) {
  if (href?.startsWith('//duckduckgo.com/l/?')) {
    try { href = new URL('https:' + href).searchParams.get('uddg') || href; } catch {}
  }
  return canonicalUrl(stripTrackingUrl(href));
}

function pushResult(results, title, href, snippet) {
  const url = unwrapDuckDuckGoLink(href);
  // y.js is DuckDuckGo's ad-click redirect: it forwards to the advertiser's Bing click
  // URL, so it is not a destination the caller can read. Sponsored blocks are mixed into
  // the main SERP as well as the no-JS one (measured: 3 of the first 6 results for a
  // commercial query were y.js), and only the main endpoint needs this check to drop
  // them -- the no-JS endpoint already skips its result--ad wrappers.
  if (/^https?:\/\/duckduckgo\.com\/y\.js(?:[?#]|$)/.test(url || '')) return;
  if (title && /^https?:\/\//.test(url || '')) {
    results.push(makeResult({ title, url, snippet, engine: 'duckduckgo', rank: results.length + 1 }));
  }
}

// The HTML endpoint stays the default: it is cheap even inside a real browser and
// keeps stable selectors (.result__a / .result__snippet), independent of the
// rotating class names on the JS-rendered main SERP.
function parseHtmlEndpoint(html, limit) {
  const $ = cheerio.load(html);
  const results = [];
  $('.result, .web-result').each((i, el) => {
    const block = $(el);
    // The no-JS SERP mixes sponsored blocks into the same list as organic ones. Their
    // href is a duckduckgo.com/y.js redirect, not a destination, so serving one would
    // hand the caller an ad URL that looks like a search result. SearXNG drops the same
    // two classes from the same endpoint.
    if (block.hasClass('result--ad') || block.hasClass('result--ad--small')) return;
    const a = block.find('.result__a').first();
    const snippet = block.find('.result__snippet').text() || block.find('.result__body').text();
    pushResult(results, normalizeWhitespace(a.text()), a.attr('href'), normalizeWhitespace(snippet));
  });
  return uniqueByUrl(results, limit).slice(0, limit);
}

// lite.duckduckgo.com renders the SERP as a table where .result-link and
// .result-snippet are sibling rows, so snippets are matched positionally (both held
// exactly one entry per result). A missing snippet can only shift snippet text,
// never a url.
function parseLiteEndpoint(html, limit) {
  const $ = cheerio.load(html);
  const results = [];
  const snippets = $('.result-snippet');
  $('a.result-link').each((i, el) => {
    const a = $(el);
    pushResult(results, normalizeWhitespace(a.text()), a.attr('href'), normalizeWhitespace(snippets.eq(i).text()));
  });
  return uniqueByUrl(results, limit).slice(0, limit);
}

// The main SERP carries data-testid hooks instead of hashed class names, and links
// are already direct, so nothing has to be unwrapped.
function parseMainEndpoint(html, limit) {
  const $ = cheerio.load(html);
  const results = [];
  $('article').each((i, el) => {
    const a = $(el).find('a[data-testid="result-title-a"]').first();
    if (!a.length) return;
    const snippet = $(el).find('[data-result="snippet"]').first().text();
    pushResult(results, normalizeWhitespace(a.text()), a.attr('href'), normalizeWhitespace(snippet));
  });
  return uniqueByUrl(results, limit).slice(0, limit);
}

// A DuckDuckGo soft block answers HTTP 202 with a ~14 KB challenge page. 202 is a
// 2xx status, so a status check alone never fires and the body parses to zero
// results - upstream then reads "no parseable results" and blames the parser. The
// same challenge also arrives as 403/429, and on the main site it arrives as a plain
// 200, so the status, the emptiness and the body markers are all checked together.
function serpBlockSignal(status, html) {
  if (status === 429) return 'HTTP 429 (rate limited)';
  if (status === 403) return 'HTTP 403';
  if (status === 418) return 'HTTP 418 (anti-bot home error)';
  if (status === 202) return 'HTTP 202 (soft rate limit / challenge)';
  if (!(html || '').trim()) return 'empty body';
  if (isLikelyBlockedText(html)) return 'challenge page';
  // anomaly-modal is the class the DuckDuckGo challenge markup carries. It stays here
  // instead of joining the shared isLikelyBlockedText markers, which also gate generic
  // page fetches: a blog post about captchas must not read as a blocked page.
  if (html.includes('anomaly-modal')) return 'anomaly-modal challenge';
  // The same challenge also submits a #challenge-form (measured live in the 202 body,
  // and what SearXNG keys its DDG captcha check on). Keeping both means a change to
  // the modal wrapper alone still reads as a block instead of selector rot.
  if (html.includes('challenge-form')) return 'challenge-form';
  return null;
}

// Submit the query through the same form a human uses in noVNC. Keeping this on
// the normal homepage is the point of the browser-first path: it exercises the
// site's own JS, cookies and navigation rather than opening a static endpoint.
async function submitHomepageQuery(page, query, timeout, { contended = false } = {}) {
  const input = page.locator(HOME_INPUT_SELECTOR).first();
  const visibleTimeout = Math.max(3000, Math.min(15000, timeout));
  await input.waitFor({ state: 'visible', timeout: visibleTimeout });
  await input.click({ timeout: Math.min(10000, visibleTimeout) });

  // On a one-slot device, character-by-character typing is queue latency, not
  // anti-bot value. Keep it for idle desktops and use fill() under pressure.
  if (contended || process.env.LOW_POWER_DEVICE === 'true' || query.length > 300) {
    await input.fill(query);
  } else {
    for (const char of query) {
      await page.keyboard.type(char, { delay: randomDelay(20, 55) });
      if (Math.random() < 0.04) await page.waitForTimeout(randomDelay(40, 120));
    }
  }
  await input.press('Enter');
}

// Returns exactly one of { results }, { block }, { empty, url } or { error }.
// It never throws for an ordinary page failure; the caller decides whether to
// fall through to the static endpoints.
async function tryHomepageSearch(page, query, limit, { timeout, contended, signal, mark }) {
  let status = null;
  try {
    const response = await page.goto(HOME_URL, { waitUntil: 'domcontentloaded', timeout });
    status = typeof response?.status === 'function' ? response.status() : null;
    mark?.('homepage:goto');

    const initialHtml = await page.content();
    const initialBlock = homepageBlockSignal(status, page.url?.(), initialHtml) || serpBlockSignal(null, initialHtml);
    if (initialBlock) return { block: initialBlock };

    if (!contended) await page.waitForTimeout(randomDelay(250, 800));
    await submitHomepageQuery(page, query, timeout, { contended });
    mark?.('homepage:submit');

    // The form may navigate or render in place. Both waits are bounded and are
    // allowed to miss: the content check below is the final authority.
    try {
      await page.waitForLoadState?.('domcontentloaded', {
        timeout: Math.max(2000, Math.min(12000, timeout))
      });
    } catch {}
    try {
      await page.waitForSelector?.(HOME_RESULT_SELECTOR, {
        timeout: Math.max(1500, Math.min(8000, Math.floor(timeout / 3)))
      });
    } catch {}
    if (!contended) await page.waitForTimeout(randomDelay(500, 1200));

    const finalUrl = page.url?.() || '';
    const html = await page.content();
    const block = homepageBlockSignal(status, finalUrl, html) || serpBlockSignal(null, html);
    if (block) return { block, url: finalUrl };

    const results = parseMainEndpoint(html, limit);
    mark?.(`homepage:parse(${results.length})`);
    return results.length ? { results } : { empty: true, url: finalUrl };
  } catch (err) {
    if (signal?.aborted || err?.code === 'ABORTED' || err?.code === 'PAGE_TASK_TIMEOUT') throw err;
    return { error: String(err?.message || err).split('\n')[0] };
  }
}

export async function searchDuckDuckGo(query, opts = {}) {
  const limit = Math.max(1, Math.min(20, Number(opts.limit || CONFIG.defaultSearchLimit)));
  const proxyProfile = opts.proxyProfile || 'direct';

  if (!opts.browserPool) {
    throw new SearchEngineError('BROWSER_UNAVAILABLE', 'DuckDuckGo now requires the Chromium browser pool', { engine: 'duckduckgo' });
  }

  // opts may come straight off an HTTP/MCP body, so only trust real signals.
  const signal = opts.signal instanceof AbortSignal ? opts.signal : null;
  const traceAt = Date.now();
  const marks = [];
  const mark = (label) => marks.push(`${label}+${Date.now() - traceAt}`);
  await rateLimitWait(signal);
  mark('rate-limit');
  const encoded = encodeURIComponent(query);
  const baseTimeout = opts.timeoutMs || CONFIG.browserTimeoutMs || 45000;

  // The ladder spans three DuckDuckGo hosts, so proxy and no-proxy resolution gets
  // the zone origin rather than one specific host that may not be visited first.
  try {
    const out = await opts.browserPool.withPage({
      proxyProfile,
      url: HOME_URL,
      sessionKey: 'duckduckgo',
      reuseSession: true,
      closeDelayMs: [800, 2400],
      signal
    }, async (page) => {
      mark('page');
      // Small random settle so the page "loads" like a human visit before closing —
      // but only while nobody else is queued for a page. On a busy low-power device
      // this 0.8-2.5s plus the post-parse "glance" is pure queue delay: the SERP is
      // already parsed and the next client is idling. BROWSER_SIMULATE_BROWSING=false
      // removes them entirely. It belongs to the first visit only: once an endpoint
      // has failed, paying it again per attempt would multiply the exact queue delay
      // this guard exists to avoid.
      const contended = typeof opts.browserPool.isContended === 'function' && opts.browserPool.isContended();
      const tried = [];
      const blocks = [];
      const errors = [];
      const empties = [];

      // Normal path: use the homepage form first, exactly like Google. The static
      // ladder below exists for shared egress IPs where the main site challenges
      // the browser but lite/html still answer.
      const mode = duckDuckGoMode();
      const remainingAtStart = signalRemainingMs(signal);
      if (mode !== 'http' && (remainingAtStart === null || remainingAtStart >= MIN_HOMEPAGE_BUDGET_MS)) {
        const homepageBudget = remainingAtStart === null
          ? baseTimeout
          : Math.min(baseTimeout, Math.max(MIN_HOMEPAGE_BUDGET_MS, Math.floor(remainingAtStart * 0.6)));
        tried.push('homepage');
        const home = await tryHomepageSearch(page, query, limit, {
          timeout: homepageBudget,
          contended,
          signal,
          mark
        });
        if (home.results) {
          mark('homepage:ok');
          return home.results;
        }
        if (home.block) blocks.push(`homepage ${home.block}`);
        else if (home.empty) empties.push('homepage');
        else if (home.error) errors.push(`homepage ${home.error}`);
        mark(`homepage:${home.block ? 'block' : home.empty ? 'empty' : 'error'}`);
      } else if (mode !== 'http') {
        mark('homepage:budget-skip');
      }

      const order = endpointOrder();
      const cheapFirst = contended || cheapestFirstRequested();
      // In browser mode the static hops are intentionally disabled, but the
      // direct main SERP stays as the same fallback Google uses after its form.
      const endpointIds = mode === 'browser'
        ? ['main']
        : (cheapFirst ? idleOrderToContended(order) : order);
      const attempts = blockedLast(endpointIds)
        .map((id) => ENDPOINTS[id](encoded));

      for (let i = 0; i < attempts.length; i++) {
        const attempt = attempts[i];
        const remaining = signalRemainingMs(signal);
        if (remaining !== null && remaining < MIN_ATTEMPT_BUDGET_MS) break;
        // One hop must not spend the whole ladder. Handing the entire deadline to the
        // first attempt means a first hop slower than that deadline never yields the page
        // to the hops behind it: on the single-core board the main SERP needed 51 s of a
        // 20 s budget, so /html (6 s) and /lite (9 s) were never navigated and the caller
        // got a bare "Engine timed out after 20000ms". Split what is left over the hops
        // still untried - never above what is left, never below a usable navigation - and
        // let the last hop take everything that remains.
        const left = attempts.length - i;
        const share = remaining !== null && left > 1
          ? Math.min(remaining, Math.max(MIN_ATTEMPT_BUDGET_MS, Math.floor(remaining / left)))
          : remaining;
        const timeout = share === null ? baseTimeout : Math.max(MIN_ATTEMPT_BUDGET_MS, Math.min(baseTimeout, share));

        tried.push(attempt.id);
        let html = '';
        // The status/emptiness/challenge classification below runs after a navigation
        // that threw as well, so the status cannot be scoped inside the try.
        let status = null;
        try {
          const response = await page.goto(attempt.url, { waitUntil: 'domcontentloaded', timeout });
          mark(`${attempt.id}:goto`);
          if (i === 0 && !contended) await page.waitForTimeout(randomDelay(800, 2500));
          mark(`${attempt.id}:settle`);
          if (attempt.waitFor) {
            // The main SERP paints its results after load. Give it a bounded head start
            // and then parse whatever is there anyway: a slow render should fall through
            // to the next endpoint, not spend the remaining budget on a selector.
            try {
              await page.waitForSelector?.(attempt.waitFor, { timeout: Math.max(1000, Math.min(8000, timeout - 1000)) });
            } catch {}
            mark(`${attempt.id}:selector`);
          }
          status = typeof response?.status === 'function' ? response.status() : null;
          html = await page.content();
          mark(`${attempt.id}:content(${html.length})`);
        } catch (err) {
          // A cancelled or pool-killed task must not be swallowed by the ladder.
          if (signal?.aborted || err?.code === 'ABORTED' || err?.code === 'PAGE_TASK_TIMEOUT') throw err;
          // A slow or unreachable endpoint is a reason to try the next shape, not to
          // fail the engine: the main site is the heaviest of the three and the first
          // to time out on a weak device, while /html is a static page behind the same
          // browser. The block/empty classifications below still need a body, so record
          // the failure and move on.
          // Playwright call-log tails are multi-line; the engine message carries all three
          // hops, so only the first line of each failure belongs there.
          errors.push(`${attempt.id} ${String(err?.message || err).split('\n')[0]}`);
          continue;
        }

        const block = serpBlockSignal(status, html);
        if (block) {
          markEndpointBlocked(attempt.id);
          blocks.push(`${attempt.id} ${block}`);
          continue;
        }
        const results = attempt.parse(html, limit);
        mark(`${attempt.id}:parse(${results.length})`);
        if (results.length === 0) {
          empties.push(attempt.id);
          continue;
        }
        markEndpointHealthy(attempt.id);

        // Brief human-like glance before the pool closes the page.
        if (!contended) {
          try {
            await page.mouse.wheel(0, randomDelay(120, 400));
            await page.waitForTimeout(randomDelay(400, 1400));
          } catch {}
        }
        mark(`${attempt.id}:glance`);
        return results;
      }

      // Nothing was navigated: the caller deadline was already too close to start a
      // page. Calling that a parse failure would invent an outage the engine never had;
      // it is congestion/timeout, which is what the caller has to act on.
      if (!tried.length) {
        if (signal?.aborted) throw abortError(signal, 'DuckDuckGo aborted before any endpoint was tried');
        throw new SearchEngineError(
          'ENGINE_TIMEOUT',
          `DuckDuckGo was not attempted: under ${MIN_ATTEMPT_BUDGET_MS}ms of budget left`,
          { engine: 'duckduckgo', retry_hint: 'Raise ENGINE_TIMEOUT_MS/the tool timeout, or let another engine answer while the page pool is busy.' }
        );
      }
      // A block is reported as a block even when a later endpoint merely came back
      // empty: the rate limit is the cause, and "no parseable results" reads like
      // selector rot, which sends the next reader hunting for a broken parser.
      const emptiesText = empties.map((id) => `${id} returned a page with no parseable results`);
      const detail = `${tried.join(' -> ')}: ${[...blocks, ...errors, ...emptiesText].join('; ')}`;
      const cooling = [...blockedUntil.entries()]
        .filter(([, until]) => until > Date.now())
        .map(([id]) => id);
      if (blocks.length) {
        throw new SearchEngineError(
          'ENGINE_BLOCKED',
          `DuckDuckGo blocked in Chromium (${detail})`,
          {
            engine: 'duckduckgo',
            endpoints_tried: tried,
            cooling_endpoints: cooling,
            retry_hint: 'DuckDuckGo soft-blocks by IP/fingerprint and it clears on its own: wait a minute, or let another engine answer by dropping duckduckgo from engines[]. A shared or datacenter proxy exit triggers it far sooner than a direct one - engine_proxies can pin duckduckgo to a different profile. Challenged endpoints are demoted for DUCKDUCKGO_BLOCK_COOLDOWN_MS so the next query starts with the hop that still answers.'
          }
        );
      }
      throw new SearchEngineError(
        'SERP_PARSE_FAILED',
        empties.length
          ? `DuckDuckGo returned no parseable results in Chromium (${detail})`
          : `DuckDuckGo SERP navigations failed in Chromium (${detail})`,
        { engine: 'duckduckgo', endpoints_tried: tried, retry_hint: 'Each endpoint parses independently, so a simultaneous markup change is unlikely - check the browser session and the exit IP first.' }
      );
    });
    mark('teardown');
    // A normal search is over in 3-8s, so only a slow one is worth a log line. The
    // phases are what separates "the SERP was slow" from "the browser held the page
    // for a minute after the results were already parsed".
    const totalMs = Date.now() - traceAt;
    if (totalMs >= SLOW_TRACE_MS) console.log(`[ddg] "${query}" slow ${totalMs}ms ${marks.join(' ')}`);
    return out;
  } catch (err) {
    // When the engine deadline fires, this trace is the only record of how far the
    // ladder got; it rides along in failures[].details.phases for the client.
    if (err && typeof err === 'object') {
      err.details = { ...(err.details || {}), phases: marks };
    }
    console.log(`[ddg] "${query}" failed after ${Date.now() - traceAt}ms: ${err?.code || 'ERR'} ${marks.join(' ')}`);
    throw err;
  }
}
