// Parked-tab reclamation: a keepPageOpen page lives outside the page-slot
// accounting, so nothing but the ledger and the two sweeps can retire it. These
// tests pin the paths that used to fire-and-forget a bare close(): a close that
// never answers leaked the tab, and, in launch mode, the whole context it owned.
// Env must be set before the pool module is imported (read at load time).
process.env.USE_EXISTING_CHROME = 'true';
process.env.CDP_URL = 'http://127.0.0.1:19223';
process.env.EXISTING_CHROME_CONNECT_TIMEOUT_MS = '5000';
process.env.EXISTING_CHROME_CONNECT_RETRY_MS = '200';
process.env.MAX_CONCURRENT_PAGES = '1';
process.env.PAGE_TEARDOWN_TIMEOUT_MS = '400';
process.env.PAGE_CLOSE_MIN_TEARDOWN_MS = '400';
process.env.PAGE_CLOSE_WEDGE_MS = '500';
process.env.PAGE_ORPHAN_GRACE_MS = '2000';
// Small enough that aging a parked entry by a few seconds trips the TTL sweep.
process.env.KEPT_PAGE_TTL_MS = '10000';
// Driven by hand in these tests; the interval must not fire underneath them.
process.env.PAGE_REAPER_INTERVAL_MS = '0';
// Small enough that a handful of parks exercises the cap, large enough that the
// other tests can hold a session and an ephemeral page at the same time.
process.env.MAX_KEPT_PAGES = '2';
// The per-session caches are keyed by caller-supplied session keys, so their cap
// is exercised with a tiny value here.
process.env.BROWSER_SESSION_CACHE_KEYS_MAX = '2';

import { test } from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import path from 'path';
import os from 'os';
import { playwrightState, globalFetchState, makeResp } from './helpers/mocks.mjs';

process.env.BROWSER_STATE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'pool-retire-'));

const tick = (ms = 25) => new Promise((resolve) => setTimeout(resolve, ms));

let targetSeq = 0;

function makeFakePage(context) {
  const page = {
    context,
    targetId: `T${++targetSeq}`,
    targetType: 'page',
    curr: '',
    closed: false,
    protocolClosed: false,
    closeCalls: 0,
    gotoLog: [],
    handlers: {},
    on(event, cb) { (page.handlers[event] || (page.handlers[event] = [])).push(cb); },
    url: () => page.curr,
    setDefaultTimeout() {},
    addInitScript() {},
    route() {},
    async goto(u) { page.gotoLog.push(u); page.curr = u; return {}; },
    async close() { page.closeCalls += 1; page.closed = true; },
    isClosed() { return page.closed; },
    async evaluate() { return undefined; },
    async waitForTimeout(ms) { return new Promise((r) => setTimeout(r, Math.min(ms, 5))); },
    mouse: { wheel: async () => {}, move: async () => {}, click: async () => {} },
    locator() { return { count: async () => 0, nth: () => ({ hover: async () => {} }) }; }
  };
  return page;
}

class FakeContext {
  constructor(browser) {
    this.browser = browser;
    this.pages_ = [];
    this.closed = false;
    this.jar = [];
  }
  async newPage() { const p = makeFakePage(this); this.pages_.push(p); return p; }
  pages() { if (this.closed) throw new Error('context closed'); return this.pages_.filter((p) => !p.closed); }
  async cookies() { return this.jar.map((c) => ({ ...c })); }
  async addCookies(list) { for (const c of list) this.jar.push({ ...c }); }
  async storageState({ path: statePath } = {}) {
    if (statePath) {
      fs.mkdirSync(path.dirname(statePath), { recursive: true });
      fs.writeFileSync(statePath, JSON.stringify({ cookies: [], origins: [] }));
    }
    return { cookies: [], origins: [] };
  }
  async newCDPSession(page) {
    return {
      async send(method) {
        if (method !== 'Target.getTargetInfo') throw new Error(`unsupported ${method}`);
        return { targetInfo: { targetId: page.targetId, type: page.targetType } };
      },
      async detach() {}
    };
  }
  async close() { this.closed = true; }
}

class FakeCdpBrowser {
  constructor() {
    this.closed = false;
    this.handlers = {};
    this.detached = 0;
    this.contexts_ = [new FakeContext(this)];
    this.closedTargets = [];
  }
  allPages() { return this.contexts_.flatMap((c) => c.pages_); }
  on(e, cb) { this.handlers[e] = cb; }
  isConnected() { return !this.closed; }
  contexts() { return [...this.contexts_]; }
  async newContext() { throw new Error('cdp browser should not create new contexts'); }
  async newBrowserCDPSession() {
    const browser = this;
    return {
      async send(method, params = {}) {
        if (method === 'Target.getTargets') {
          return { targetInfos: browser.allPages().filter((p) => !p.closed).map((p) => ({ targetId: p.targetId, type: p.targetType })) };
        }
        if (method === 'Target.closeTarget') {
          const page = browser.allPages().find((p) => p.targetId === params.targetId);
          if (!page || page.closed) return { success: false };
          browser.closedTargets.push(params.targetId);
          page.closed = true;
          page.protocolClosed = true;
          return { success: true };
        }
        throw new Error(`unsupported ${method}`);
      },
      async detach() { browser.detached += 1; }
    };
  }
  kill() { this.closed = true; if (this.handlers.disconnected) this.handlers.disconnected(); }
}

let cdpBrowser = null;
const st = playwrightState();
st.launchImpl = () => { throw new Error('launch must not be called in CDP mode'); };
st.cdpImpl = async () => cdpBrowser;
const gfs = globalFetchState();

const { PlaywrightPool } = await import('../src/browser/playwrightPool.js');

async function newPool() {
  cdpBrowser = new FakeCdpBrowser();
  const context = cdpBrowser.contexts_[0];
  const theirs = await context.newPage();
  theirs.curr = 'https://news.ycombinator.com/';
  gfs.responses.push(makeResp({ json: { webSocketDebuggerUrl: 'ws://127.0.0.1:19223/devtools/browser/x' } }));
  const pool = new PlaywrightPool({ resolve: () => null });
  await pool.getBrowser();
  await pool.getSharedContext();
  return { pool, context, theirs };
}

// Park a page for the human the way a bot-wall/captcha fetch does.
async function park(pool, sessionKey = null) {
  await pool.withPage({ sessionKey }, async () => ({ keepPageOpen: true }));
  // The newest ephemeral key is the one this park just added; Map order keeps it last.
  const key = sessionKey
    ? `session:${sessionKey}`
    : [...pool._keptPages.keys()].filter((k) => k.startsWith('_ephemeral_')).pop();
  assert.ok(key, 'the park registered a kept entry');
  const entry = pool._keptPages.get(key);
  assert.ok(pool._ownedPages.has(entry.page), 'a parked page is on the ownership ledger');
  if (pool._reapTimer) clearTimeout(pool._reapTimer);
  pool._reapTimer = null;
  return { key, entry };
}

test('a parked tab swept by TTL is retired through the ledger, not fire-and-forget', async () => {
  const { pool } = await newPool();
  const { key, entry } = await park(pool);
  assert.strictEqual(pool.pageQueueStatus().kept_pages, 1);
  assert.strictEqual(entry.page.closeCalls, 0, 'parking does not close anything');

  // Age it past the TTL instead of waiting five minutes.
  entry.createdAt = Date.now() - 20000;
  pool._cleanupKeptPages();

  assert.strictEqual(pool._keptPages.size, 0, 'the parked entry is gone from the cache');
  const tracked = pool._ownedPages.get(entry.page);
  assert.ok(tracked, 'it stays on the ledger until the close is confirmed');
  assert.ok(tracked.closeAttemptedAt > 0, 'the ledger records that we asked it to close');
  assert.strictEqual(entry.page.closeCalls, 1, 'and the close was asked for exactly once');
  assert.ok(pool._reapTimer, 'a sweep is armed to escalate if that close never answers');

  // The fake close answered, so the sweep only has to notice and forget it.
  await pool._reapOrphanPages();
  assert.strictEqual(pool.pageQueueStatus().tracked_pages, 0, 'the ledger drains');
  await pool.close();
});

test('the kept-page cap retires the oldest parked tab through the ledger', async () => {
  const { pool } = await newPool();
  const first = await park(pool);
  const second = await park(pool);
  assert.strictEqual(pool._keptPages.size, 2, 'two parks fit the cap of two');

  const third = await park(pool);
  assert.strictEqual(pool._keptPages.size, 2, 'the third park evicts one');
  assert.strictEqual(pool._keptPages.has(first.key), false, 'the oldest is the victim');
  assert.strictEqual(first.entry.page.closeCalls, 1, 'and it is closed through the ledger');
  assert.ok(pool._ownedPages.get(first.entry.page).closeAttemptedAt > 0, 'the ledger saw the close');
  assert.ok(pool._keptPages.has(second.key) && pool._keptPages.has(third.key), 'the newest two survive');

  await pool._reapOrphanPages();
  assert.strictEqual(pool.pageQueueStatus().tracked_pages, 2, 'only the two parked pages remain tracked');
  await pool.close();
});

test('parking a second time under the same session key retires the previous tab', async () => {
  const { pool } = await newPool();
  const first = await park(pool, 'google');
  assert.strictEqual(first.key, 'session:google');
  const second = await park(pool, 'google');

  assert.strictEqual(pool._keptPages.size, 1, 'one keep entry per session key');
  assert.strictEqual(pool._keptPages.get('session:google'), second.entry);
  assert.strictEqual(first.entry.page.closeCalls, 1, 'the replaced tab is closed');
  assert.ok(pool._ownedPages.get(first.entry.page)?.closeAttemptedAt > 0, 'and goes through the ledger');
  await pool.close();
});

test('releaseSearchResources retires parked non-session tabs but keeps session ones', async () => {
  const { pool } = await newPool();
  const session = await park(pool, 'bing');
  const ephemeral = await park(pool);

  const result = await pool.releaseSearchResources();
  assert.strictEqual(result.released, true);
  assert.strictEqual(pool._keptPages.size, 1, 'only the session tab is still parked');
  assert.ok(pool._keptPages.has(session.key), 'a captcha page a human may still be finishing survives');
  assert.strictEqual(ephemeral.entry.page.closeCalls, 1, 'the throwaway tab is closed');
  assert.ok(pool._ownedPages.get(ephemeral.entry.page)?.closeAttemptedAt > 0, 'through the ledger');
  await pool.close();
});

test('releaseSearchResources refuses while a page slot is busy', async () => {
  const { pool } = await newPool();
  await park(pool);
  let release;
  const inflight = pool.withPage({}, () => new Promise((resolve) => { release = resolve; }));
  await tick(20);
  const result = await pool.releaseSearchResources();
  assert.deepStrictEqual(result, { released: false, reason: 'busy' });
  assert.strictEqual(pool._keptPages.size, 1, 'and it touched nothing');
  release('ok');
  await inflight;
  await pool.close();
});

test('close() drops every record and stops the reaper', async () => {
  const { pool, theirs } = await newPool();
  const { entry } = await park(pool, 'google');
  pool.recordSessionHost('google', 'https://www.google.com/');
  pool._noteHydratedSession('google', 1);
  assert.ok(pool._foreignPages.has(theirs), 'the human tab is foreign before shutdown');

  await pool.close();

  assert.strictEqual(pool._shuttingDown, true);
  assert.strictEqual(pool._keptPages.size, 0);
  assert.strictEqual(pool._ownedPages.size, 0);
  assert.strictEqual(pool._strayPages.size, 0);
  assert.strictEqual(pool._sessionDomains.size, 0);
  assert.strictEqual(pool.hydratedSharedSessions.size, 0);
  assert.strictEqual(pool._contextHeld.size, 0);
  assert.strictEqual(pool._foreignPages.has(theirs), false, 'the foreign set is a fresh WeakSet');
  assert.strictEqual(pool._activePageCount, 0);
  assert.strictEqual(pool._reapedPages, 0);
  assert.strictEqual(pool._reapedTargets, 0);
  assert.strictEqual(pool._reapTimer, null);
  assert.strictEqual(pool._keptPagesCleanupTimer, null);
  assert.strictEqual(pool._sessionPagesCleanupTimer, null);
  assert.strictEqual(pool._pageReaperTimer, null);
  assert.strictEqual(entry.page.closed, true, 'the parked tab was still retired');

  const sweep = await pool._reapOrphanPages();
  assert.deepStrictEqual(sweep, { closed: 0, reason: 'shutting down' });
  pool._scheduleReap();
  assert.strictEqual(pool._reapTimer, null, 'a sweep scheduled after shutdown is not armed');
});

test('resetConnectedBrowser drops the session caches and the parked ledger', async () => {
  const { pool, theirs } = await newPool();
  const { entry } = await park(pool, 'google');
  pool.recordSessionHost('google', 'https://www.google.com/');
  pool._noteHydratedSession('google', 1);
  pool._contextHeld.set('google', 1);

  pool.resetConnectedBrowser('test disconnect');

  assert.strictEqual(pool._keptPages.size, 0);
  assert.strictEqual(pool._ownedPages.size, 0);
  assert.strictEqual(pool._sessionDomains.size, 0);
  assert.strictEqual(pool.hydratedSharedSessions.size, 0);
  assert.strictEqual(pool._contextHeld.size, 0);
  assert.strictEqual(pool._foreignPages.has(theirs), false, 'the foreign set is rebuilt for the new connection');
  assert.strictEqual(entry.page.closed, true, 'the parked tab is retired before the record is dropped');
  await pool.close();
});

test('the per-session caches are LRU-bounded by the key cap', async () => {
  const pool = new PlaywrightPool({ resolve: () => null });
  pool.recordSessionHost('a', 'https://a.example/');
  pool.recordSessionHost('b', 'https://b.example/');
  assert.strictEqual(pool._sessionDomains.size, 2, 'two keys fit the cap of two');

  pool.recordSessionHost('c', 'https://c.example/');
  assert.strictEqual(pool._sessionDomains.size, 2, 'the third key evicts the oldest');
  assert.strictEqual(pool._sessionDomains.has('a'), false, 'a is the least recently used');
  assert.deepStrictEqual([...pool._sessionDomains.keys()], ['b', 'c']);

  // Touching b makes it the newest, so the next insert must evict c instead.
  pool.recordSessionHost('b', 'https://b.example/');
  pool.recordSessionHost('d', 'https://d.example/');
  assert.deepStrictEqual([...pool._sessionDomains.keys()], ['b', 'd']);

  pool._noteHydratedSession('a', 1);
  pool._noteHydratedSession('b', 1);
  pool._noteHydratedSession('c', 1);
  assert.deepStrictEqual([...pool.hydratedSharedSessions.keys()], ['b', 'c'], 'the hydrated cache is bounded too');
  await pool.close();
});

test('the sweep is not armed once the pool is shutting down', async () => {
  const { pool } = await newPool();
  pool._shuttingDown = true;
  pool._scheduleReap(1000);
  assert.strictEqual(pool._reapTimer, null);
  pool._shuttingDown = false;
  pool._scheduleReap(1000);
  assert.ok(pool._reapTimer, 'the guard is what stops it, not the absence of a target');
  await tick(5);
  await pool.close();
});
