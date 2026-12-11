// Creation and release must not be able to strand a page slot forever. A starved
// Chromium can stop answering newPage()/close(); the caller then owns a slot with no
// usable page, and every later query queues behind it until the container restarts.
process.env.MAX_CONCURRENT_PAGES = '1';
process.env.PAGE_CREATE_TIMEOUT_MS = '500';
process.env.PAGE_CONTEXT_TIMEOUT_MS = '500';
process.env.PAGE_TEARDOWN_TIMEOUT_MS = '120';
process.env.PAGE_CLOSE_MIN_TEARDOWN_MS = '20';
process.env.PAGE_CLOSE_WEDGE_MS = '500';
process.env.PAGE_REAPER_INTERVAL_MS = '0';
process.env.BROWSER_STEALTH = 'false';
process.env.STATE_DIR_BASE = process.env.TEMP || process.cwd();

import { test } from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { playwrightState } from './helpers/mocks.mjs';

process.env.BROWSER_STATE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'pool-create-'));

const tick = (ms = 25) => new Promise((resolve) => setTimeout(resolve, ms));

function makePage(context) {
  const page = {
    context,
    curr: '',
    closed: false,
    closeCalls: 0,
    handlers: {},
    on(event, callback) {
      (page.handlers[event] || (page.handlers[event] = [])).push(callback);
    },
    url: () => page.curr,
    setDefaultTimeout() {},
    addInitScript() {},
    route() {},
    async goto(url) { page.curr = url; return {}; },
    async close() {
      page.closeCalls += 1;
      page.closed = true;
      for (const callback of page.handlers.close || []) callback();
    },
    isClosed() { return page.closed; },
    async evaluate() { return undefined; },
    async waitForTimeout(ms) { return new Promise((resolve) => setTimeout(resolve, Math.min(ms, 5))); },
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
    this.newPageDelayMs = 0;
    this.closeHangs = false;
    // Models a browser whose newPage() still materialises a tab after its context
    // was closed; shutdown must adopt and retire that late page.
    this.allowPageAfterClose = false;
  }
  async newPage() {
    if (this.newPageDelayMs > 0) await tick(this.newPageDelayMs);
    if (this.closed && !this.allowPageAfterClose) throw new Error('context closed');
    const page = makePage(this);
    this.pages_.push(page);
    return page;
  }
  pages() { return this.pages_.filter((page) => !page.closed); }
  async cookies() { return []; }
  async addCookies() {}
  async storageState() { return { cookies: [], origins: [] }; }
  async close() {
    if (this.closeHangs) return new Promise(() => {});
    this.closed = true;
  }
}

class FakeBrowser {
  constructor() {
    this.contexts_ = [];
    this.closed = false;
    this.closeHangs = false;
    this.newPageDelayMs = 0;
    this.handlers = {};
  }
  on(event, callback) { this.handlers[event] = callback; }
  isConnected() { return !this.closed; }
  contexts() { return [...this.contexts_]; }
  async newContext() {
    const context = new FakeContext(this);
    context.newPageDelayMs = this.newPageDelayMs;
    this.contexts_.push(context);
    return context;
  }
  async close() {
    if (this.closeHangs) return new Promise(() => {});
    this.closed = true;
    if (this.handlers.disconnected) this.handlers.disconnected();
  }
}

let nextBrowser = null;
const state = playwrightState();
state.launchImpl = () => nextBrowser;

const { PlaywrightPool } = await import('../src/browser/playwrightPool.js');

test('a wedged newPage() releases the slot and closes the page if it appears late', async () => {
  nextBrowser = new FakeBrowser();
  nextBrowser.newPageDelayMs = 650;
  const pool = new PlaywrightPool({ resolve: () => null });

  const started = Date.now();
  await assert.rejects(
    pool.withPage({ sessionKey: 'late-page', reuseSession: true }, async () => 'never runs'),
    (err) => {
      assert.strictEqual(err.code, 'PAGE_CREATE_TIMEOUT');
      assert.strictEqual(err.details.timeout_ms, 500);
      return true;
    }
  );
  assert.ok(Date.now() - started < 1500, 'creation timeout, not an unbounded page slot');
  assert.strictEqual(pool.pageQueueStatus().active_pages, 0, 'the slot was handed back');

  // A reusable session context is intentionally kept after the timeout, so this is
  // the case where the abandoned newPage() can still materialize afterwards.
  const context = nextBrowser.contexts_[0];
  await tick(300);
  assert.strictEqual(context.pages_.length, 1, 'the late page appeared');
  assert.strictEqual(context.pages_[0].closed, true, 'and it was adopted then closed');
  assert.strictEqual(pool.pageQueueStatus().tracked_pages, 0, 'the close listener cleared the ledger');

  context.newPageDelayMs = 0;
  assert.strictEqual(await pool.withPage({ sessionKey: 'late-page', reuseSession: true }, async () => 'ok'), 'ok');
  await pool.close();
});

test('releaseSearchResources is bounded when context and browser close never answer', async () => {
  const pool = new PlaywrightPool({ resolve: () => null });
  const context = new FakeContext(null);
  context.closeHangs = true;
  const browser = new FakeBrowser();
  browser.closeHangs = true;
  pool.searchContext = context;
  pool.browser = browser;

  const started = Date.now();
  assert.deepStrictEqual(await pool.releaseSearchResources(), { released: true });
  assert.ok(Date.now() - started < 1200, 'release returned even though both closes hung');
  assert.strictEqual(pool.searchContext, null);
  assert.strictEqual(pool.browser, null);
});

test('_releasePage arms a sweep as soon as the close is requested', async () => {
  const pool = new PlaywrightPool({ resolve: () => null });
  const context = new FakeContext(null);
  const page = makePage(context);
  pool._trackPage(page, context, { kind: 'task' });
  pool._releasePage(page);
  assert.strictEqual(page.closeCalls, 1);
  assert.ok(pool._reapTimer, 'a wedged close has a scheduled backstop');
  clearTimeout(pool._reapTimer);
  pool._reapTimer = null;
  await pool.close();
});

test('withPage rejects with SHUTDOWN once close has started', async () => {
  nextBrowser = new FakeBrowser();
  const pool = new PlaywrightPool({ resolve: () => null });
  await pool.getBrowser();

  const closing = pool.close({ timeoutMs: 300 });
  await assert.rejects(
    pool.withPage({ sessionKey: 'during-shutdown', reuseSession: true }, async () => 'never runs'),
    (err) => err.code === 'SHUTDOWN'
  );
  await closing;
  assert.strictEqual(pool.pageQueueStatus().tracked_pages, 0);
});

test('a page that appears while shutdown is draining is adopted and closed', async () => {
  nextBrowser = new FakeBrowser();
  nextBrowser.newPageDelayMs = 120;
  const pool = new PlaywrightPool({ resolve: () => null });

  const task = pool.withPage({ sessionKey: 'late-during-shutdown', reuseSession: true }, async () => 'never runs');
  await tick(30);
  const context = nextBrowser.contexts_[0];
  assert.ok(context, 'the session context was created before page creation finished');
  context.allowPageAfterClose = true;
  context.closeHangs = true;

  const started = Date.now();
  const closing = pool.close({ timeoutMs: 800 });
  await assert.rejects(task, (err) => err.code === 'SHUTDOWN');
  await closing;
  assert.ok(Date.now() - started < 1600, 'shutdown is bounded by its one deadline');
  assert.strictEqual(context.pages_.length, 1, 'the delayed page appeared');
  assert.strictEqual(context.pages_[0].closed, true, 'and was retired during shutdown');
  assert.strictEqual(pool.pageQueueStatus().tracked_pages, 0, 'the ledger was drained');
});

test('close stays bounded when context and browser closes never answer', async () => {
  const pool = new PlaywrightPool({ resolve: () => null });
  const context = new FakeContext(null);
  context.closeHangs = true;
  const browser = new FakeBrowser();
  browser.closeHangs = true;
  pool.searchContext = context;
  pool.browser = browser;

  const started = Date.now();
  await pool.close({ timeoutMs: 300 });
  assert.ok(Date.now() - started < 1500, 'the whole close uses one budget, not one per step');
  assert.strictEqual(pool.searchContext, null);
  assert.strictEqual(pool.browser, null);
});
