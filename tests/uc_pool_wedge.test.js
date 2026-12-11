// Wedged-tab reclamation: a page.close() that never answers is not retryable, so the
// sweep has to reach the DevTools target behind the tab. This is the bug the user sees
// as a wall of about:blank tabs after a batch of queries in the visible browser.
// Env must be set before the pool module is imported (read at load time).
process.env.USE_EXISTING_CHROME = 'true';
process.env.CDP_URL = 'http://127.0.0.1:19223';
process.env.EXISTING_CHROME_CONNECT_TIMEOUT_MS = '5000';
process.env.EXISTING_CHROME_CONNECT_RETRY_MS = '200';
process.env.MAX_CONCURRENT_PAGES = '1';
// closeFloor = min(400, 200) = 200, so a pre-close step is left 200ms -- below
// MIN_AWAITABLE_STEP_MS (250), which is what the "skip it, do not start it" test wants.
process.env.PAGE_TEARDOWN_TIMEOUT_MS = '400';
process.env.PAGE_CLOSE_MIN_TEARDOWN_MS = '400';
process.env.PAGE_CLOSE_WEDGE_MS = '500';
process.env.PAGE_ORPHAN_GRACE_MS = '2000';
// Driven by hand in these tests; the interval must not fire underneath them.
process.env.PAGE_REAPER_INTERVAL_MS = '0';

import { test } from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import path from 'path';
import os from 'os';
import { playwrightState, globalFetchState, makeResp } from './helpers/mocks.mjs';

process.env.BROWSER_STATE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'pool-wedge-'));

const tick = (ms = 25) => new Promise((resolve) => setTimeout(resolve, ms));

// When true, page.close() never settles: the wedged renderer Playwright really does
// get into, and the case the whole sweep exists for.
let hangCloses = false;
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
    // openSessionPage attaches a framenavigated listener, so the fake needs listeners.
    on(event, cb) { (page.handlers[event] || (page.handlers[event] = [])).push(cb); },
    url: () => page.curr,
    setDefaultTimeout() {},
    addInitScript() {},
    route() {},
    async goto(u) { page.gotoLog.push(u); page.curr = u; return {}; },
    async close() {
      page.closeCalls += 1;
      if (hangCloses) return new Promise(() => {});
      page.closed = true;
    },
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
  // Playwright binds a page-scoped session: Target.getTargetInfo answers for that page
  // only, which is what makes the target lookup safe when several pages exist.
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
    // The tab the human already had open when we attached. It is theirs, not ours.
    this.contexts_ = [new FakeContext(this)];
    this.closedTargets = [];
    this.extraTargets = [];
    this.onGetTargets = null;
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
          if (browser.onGetTargets) await browser.onGetTargets();
          const pages = browser.allPages().filter((p) => !p.closed)
            .map((p) => ({ targetId: p.targetId, type: p.targetType }));
          return { targetInfos: [...pages, ...browser.extraTargets] };
        }
        if (method === 'Target.closeTarget') {
          const page = browser.allPages().find((p) => p.targetId === params.targetId);
          if (!page || page.closed) return { success: false };
          browser.closedTargets.push(params.targetId);
          // Chromium kills the tab: the renderer goes whether or not Playwright was
          // still waiting on it, which is exactly the point of the protocol close.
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
  // The human tab: not opened by us, on a real page, and open before the pool ever
  // looks at this context, which is what makes it foreign.
  const theirs = await context.newPage();
  theirs.curr = 'https://news.ycombinator.com/';
  gfs.responses.push(makeResp({ json: { webSocketDebuggerUrl: 'ws://127.0.0.1:19223/devtools/browser/x' } }));
  const pool = new PlaywrightPool({ resolve: () => null });
  await pool.getBrowser();
  return { pool, context, theirs };
}

// One query whose close is abandoned, leaving exactly the tab the user complains about.
// Returns the page object: it stays on the ledger because nobody confirmed the close.
async function leaveWedgedTab(pool) {
  hangCloses = true;
  try {
    await pool.withPage({}, async () => 'ok');
  } finally {
    hangCloses = false;
  }
  assert.strictEqual(pool._ownedPages.size, 1, 'the abandoned page is still on the ledger');
  const [page] = [...pool._ownedPages.keys()];
  assert.strictEqual(pool.pageQueueStatus().wedged_pages, 1, 'the ledger knows we asked for it');
  assert.strictEqual(page.isClosed(), false, 'and it did not go away');
  return page;
}

test('a wedged tab is retired through the DevTools protocol', async () => {
  const { pool, theirs } = await newPool();
  const page = await leaveWedgedTab(pool);
  if (pool._reapTimer) clearTimeout(pool._reapTimer);
  assert.strictEqual(pool._browserCdp, null, 'no protocol session until one is needed');

  // Inside the wedge window waiting is still the right call: a close can be merely slow.
  await pool._reapOrphanPages();
  assert.strictEqual(page.closed, false, 'nothing escalated yet');
  assert.strictEqual(cdpBrowser.closedTargets.length, 0);

  await tick(600);
  await pool._reapOrphanPages();

  assert.strictEqual(page.protocolClosed, true, 'the tab behind the wedged page is gone');
  assert.deepStrictEqual(cdpBrowser.closedTargets, [page.targetId]);
  assert.strictEqual(page.closeCalls, 1, 'Playwright is not asked to close a second time');
  const status = pool.pageQueueStatus();
  assert.strictEqual(status.tracked_pages, 0, 'the ledger is clear');
  assert.strictEqual(status.wedged_pages, 0);
  assert.strictEqual(status.reaped_pages, 1);
  assert.strictEqual(status.reaped_targets, 1);
  assert.strictEqual(cdpBrowser.closed, false, 'the browser survives its wedged tab');
  assert.strictEqual(theirs.closed, false, "the human's tab is untouched");

  // Retire-once: a second sweep must not count the same tab again.
  await pool._reapOrphanPages();
  assert.strictEqual(pool.pageQueueStatus().reaped_pages, 1);
  await pool.close();
});

test('the protocol close will not empty the browser or invent a target', async () => {
  const { pool, context } = await newPool();
  const [solo] = context.pages();
  assert.strictEqual(await pool._closeTargetByCdp(solo.targetId), 'last-page',
    'the last page in the browser is the window, and the window is the browser');
  assert.strictEqual(cdpBrowser.closedTargets.length, 0, 'refused means refused');
  assert.strictEqual(await pool._closeTargetByCdp('T-not-a-target'), 'gone');

  // A dead cached session is a failed sweep, not a wedged pool: drop it, reopen next time.
  pool._browserCdp = { async send() { throw new Error('Target closed'); }, async detach() {} };
  assert.strictEqual(await pool._closeTargetByCdp(solo.targetId), 'failed');
  assert.strictEqual(pool._browserCdp, null, 'the dead session is not cached any more');

  // A browser that does not speak the page-level protocol (a mocked or non-Chromium
  // backend) must answer 'unsupported', not guess.
  cdpBrowser.newBrowserCDPSession = undefined;
  assert.strictEqual(await pool._closeTargetByCdp(solo.targetId), 'unsupported');
  delete cdpBrowser.newBrowserCDPSession;

  // Only a page target may ever become a tracked page: a session bound to something else
  // would hand the pool the ability to close the browser itself.
  const odd = await context.newPage();
  odd.targetType = 'service_worker';
  const entry = { context, targetId: null, targetAttemptedAt: 0 };
  assert.strictEqual(await pool._resolvePageTarget(odd, entry), null);
  assert.strictEqual(entry.targetId, null);
  await pool.close();
});
test('a teardown step that cannot be awaited is skipped instead of started', async () => {
  const { pool, context } = await newPool();
  await pool.withPage({}, async (page) => {
    await page.goto('https://example.com/');
    return 'ok';
  });
  const page = context.pages_[context.pages_.length - 1];
  assert.ok(page.gotoLog.includes('https://example.com/'), 'the task navigation still runs');
  assert.ok(!page.gotoLog.includes('about:blank'),
    'with 200ms left the blank navigation is not started, because an unwaited-for '
    + 'navigation is what the close then hangs on');
  assert.strictEqual(page.closeCalls, 1, 'the close is still asked for');
  assert.strictEqual(page.closed, true, 'and it answered here');
  assert.strictEqual(pool.pageQueueStatus().tracked_pages, 0);
  await pool.close();
});

test('a popup delivered after its task is finished is closed immediately', async () => {
  const { pool, context, theirs } = await newPool();
  let parent = null;
  await pool.withPage({}, async (page) => {
    parent = page;
    return 'ok';
  });
  assert.ok(parent, 'the task page was returned to the callback');
  assert.ok((parent.handlers.popup || []).length > 0, 'the task registered a popup listener');

  // Playwright may deliver a popup after the callback (and its page teardown) has
  // already finished. Nothing owns that child any more, so it has to be retired by
  // the still-attached listener instead of sitting on the ledger at releasedAt=0.
  const lateChild = await context.newPage();
  lateChild.curr = 'about:blank';
  for (const handler of parent.handlers.popup) handler(lateChild);

  assert.strictEqual(lateChild.closeCalls, 1, 'the late popup is closed once');
  assert.strictEqual(lateChild.closed, true);
  for (const handler of lateChild.handlers.close || []) handler();
  assert.strictEqual(pool._ownedPages.has(lateChild), false, 'and leaves the ledger');
  assert.strictEqual(pool.pageQueueStatus().tracked_pages, 0);
  assert.strictEqual(theirs.closed, false, "the human's tab is untouched");
  await pool.close();
});

test('an abandoned blank tab that survives the polite close goes by target id', async () => {
  const { pool, context, theirs } = await newPool();
  // The sweep only walks contexts the pool has adopted, and the human tab has to be
  // marked foreign before the strays exist or it would be a candidate too.
  await pool.getSharedContext();
  const stray = await context.newPage();
  stray.curr = 'about:blank';
  const decoy = await context.newPage();
  decoy.curr = 'https://keep.test/reading';

  await pool._reapOrphanPages();
  assert.strictEqual(stray.closeCalls, 0, 'one sighting is never enough');
  assert.ok(pool._strayPages.has(stray), 'it is registered as a candidate');

  hangCloses = true;
  await tick(2100);
  await pool._reapOrphanPages();
  hangCloses = false;
  assert.strictEqual(stray.closeCalls, 1, 'the first try is still the polite close');
  assert.strictEqual(stray.closed, false, 'and it did not work');

  await pool._reapOrphanPages();
  assert.strictEqual(stray.protocolClosed, true, 'the second try reaches the target');
  assert.ok(cdpBrowser.closedTargets.includes(stray.targetId));
  assert.strictEqual(decoy.closed, false, 'a tab with a page in it is never a stray');
  assert.strictEqual(theirs.closed, false, "the human's tab is never a stray");
  assert.ok(pool.pageQueueStatus().reaped_targets >= 1);
  await pool.close();
});

test('the last page of a CDP context is a window and is left alone', async () => {
  const { pool, context, theirs } = await newPool();
  theirs.closed = true; // the human closed their own tab; ours is the only one left
  await pool.getSharedContext();
  const stray = await context.newPage();
  stray.curr = 'about:blank';
  await pool._reapOrphanPages();
  await tick(2100);
  await pool._reapOrphanPages();
  assert.strictEqual(stray.closeCalls, 0, 'closing it would close the visible window');
  assert.strictEqual(stray.protocolClosed, false);
  await pool.close();
});

test('shutdown hands back the borrowed browser protocol session', async () => {
  const { pool } = await newPool();
  await leaveWedgedTab(pool);
  if (pool._reapTimer) clearTimeout(pool._reapTimer);
  await tick(600);
  await pool._reapOrphanPages();
  const session = pool._browserCdp;
  assert.ok(session, 'the sweep borrowed a browser-level protocol session');
  await pool.close();
  assert.strictEqual(pool._browserCdp, null, 'the pool stops holding it');
  assert.strictEqual(cdpBrowser.detached, 1, 'and detaches it from the attached browser');
});

test('CDP shutdown closes owned pages without touching human tabs', async () => {
  const { pool, context, theirs } = await newPool();
  const ours = await context.newPage();
  ours.curr = 'https://example.com/ours';
  pool._trackPage(ours, context, { kind: 'task' });

  await pool.close();

  assert.strictEqual(ours.closed, true, 'the tab we opened is reclaimed');
  assert.strictEqual(theirs.closed, false, "the human's tab survives shutdown");
  assert.strictEqual(context.closed, false, 'the external browser context is never closed');
});

test('CDP shutdown escalates a wedged Playwright close to the target', async () => {
  const { pool, context, theirs } = await newPool();
  const ours = await context.newPage();
  ours.curr = 'https://example.com/wedged';
  pool._trackPage(ours, context, { kind: 'task' });
  await tick();

  hangCloses = true;
  try {
    await pool.close();
  } finally {
    hangCloses = false;
  }

  assert.strictEqual(ours.protocolClosed, true, 'the protocol close finishes what page.close() could not');
  assert.strictEqual(theirs.closed, false, "the human's tab still survives");
  assert.strictEqual(context.closed, false, 'the external browser context is never closed');
});

// The bug behind "a wall of about:blank after a while": the CDP connection drops (the log
// says "existing Chrome disconnected"), the page ledger goes with it, and on re-attach
// every tab that is still open -- including the wedged tab we left behind -- looks like it
// belonged to the browser all along. Ownership therefore has to live on the DevTools
// target, which survives the connection, not on the Page object, which does not.
test('a tab we opened is still ours after the browser connection drops', async () => {
  const { pool, theirs } = await newPool();
  await pool.getSharedContext(); // from now on the attach-time baseline is foreign
  const page = await leaveWedgedTab(pool);
  page.curr = 'about:blank'; // exactly the tab the user complains about
  if (pool._reapTimer) clearTimeout(pool._reapTimer);
  await tick(50);
  assert.ok(pool._ourTargetIds.has(page.targetId), 'the target id is recorded when the page opens');

  // The connection drops: every Page object we knew about is gone, the tab is not.
  pool.resetConnectedBrowser('test disconnect');
  assert.strictEqual(pool._ownedPages.size, 0, 'the ledger went with the connection');
  assert.ok(pool._ourTargetIds.has(page.targetId), 'the ownership record did not');
  assert.strictEqual(page.closed, false, 'and the tab itself is still open');

  // Re-attach to the same browser and adopt its context a second time.
  gfs.responses.push(makeResp({ json: { webSocketDebuggerUrl: 'ws://127.0.0.1:19223/devtools/browser/x' } }));
  await pool.getBrowser();
  await pool.getSharedContext();
  await tick(50);
  assert.strictEqual(pool._foreignPages.has(theirs), true, "the human's tab is still somebody else's");
  assert.strictEqual(pool._foreignPages.has(page), false, 'our own leftover is not');

  // The revisit only re-claims ownership; it is the sweep that closes the tab.
  hangCloses = true;
  await pool._reapOrphanPages();
  await tick(2100);
  await pool._reapOrphanPages();
  hangCloses = false;
  await pool._reapOrphanPages();
  assert.strictEqual(page.protocolClosed, true, 'the leftover from before the reconnect is retired');
  assert.ok(cdpBrowser.closedTargets.includes(page.targetId));
  assert.strictEqual(theirs.closed, false, "the human's tab survived it");
  await pool.close();
});

// A reconnect must not promote a live task tab to an untracked stranger just because
// the page was on a real URL rather than about:blank. The ownership kind decides:
// task/popup/restore is reclaimable, while an interactive login/captcha page is not.
test('a non-blank task tab is re-adopted after reconnect and retired', async () => {
  const { pool, theirs } = await newPool();
  await pool.getSharedContext();
  hangCloses = true;
  try {
    await pool.withPage({}, async (page) => {
      page.curr = 'https://example.com/left-over-result';
      return 'ok';
    });
  } finally {
    hangCloses = false;
  }
  const page = [...pool._ownedPages.keys()][0];
  assert.ok(page, 'the wedged task tab stayed on the ledger');
  await tick(50);
  assert.ok(pool._ourTargetIds.has(page.targetId));
  if (pool._reapTimer) clearTimeout(pool._reapTimer);
  pool._reapTimer = null;

  pool.resetConnectedBrowser('test disconnect');
  gfs.responses.push(makeResp({ json: { webSocketDebuggerUrl: 'ws://127.0.0.1:19223/devtools/browser/x' } }));
  await pool.getBrowser();
  const context = await pool.getSharedContext();
  await tick(50);
  if (pool._reapTimer) clearTimeout(pool._reapTimer);
  pool._reapTimer = null;

  if (!page.protocolClosed) {
    assert.strictEqual(pool._ownedPages.has(page), true, 'a non-blank task tab is back on the ledger');
    assert.strictEqual(pool._foreignPages.has(page), false, 'and is no longer treated as a human tab');
    hangCloses = true;
    await pool._reapOrphanPages();
  }
  hangCloses = false;
  assert.strictEqual(page.protocolClosed || page.closed, true, 'the old task tab is retired');
  assert.strictEqual(theirs.closed, false, "the human's tab survives");
  assert.ok(context.pages().includes(theirs));
  await pool.close();
});

test('an interactive session tab is re-adopted after a reconnect and stays pinned', async () => {
  const { pool, theirs } = await newPool();
  await pool.getSharedContext();
  await pool.openSessionPage({ sessionKey: 'google' });
  const page = pool.sessionPages.get('google').page;
  page.curr = 'https://accounts.google.com/';
  await tick(50);
  assert.strictEqual(pool._ourTargetIds.get(page.targetId)?.kind, 'session');

  pool.resetConnectedBrowser('test disconnect');
  gfs.responses.push(makeResp({ json: { webSocketDebuggerUrl: 'ws://127.0.0.1:19223/devtools/browser/x' } }));
  await pool.getBrowser();
  await pool.getSharedContext();
  await tick(100);

  assert.strictEqual(pool.sessionPages.get('google')?.page, page, 'the session key is restored');
  assert.strictEqual(pool._ownedPages.has(page), true, 'the page is back on the ownership ledger');
  assert.strictEqual(pool._foreignPages.has(page), false, 'it is not left as somebody-else\'s forever');
  if (pool._reapTimer) clearTimeout(pool._reapTimer);
  pool._reapTimer = null;
  await pool._reapOrphanPages();
  assert.strictEqual(page.closed, false, 'the login page is left for the human');
  assert.strictEqual(theirs.closed, false, "the human's other tab is untouched");

  // The restored page still has a TTL. Once it expires, a wedged close goes through
  // the same target-id escalation as every other page instead of leaking a tab.
  pool.sessionPages.get('google').lastAccessedAt = 0;
  hangCloses = true;
  pool._cleanupSessionPages();
  hangCloses = false;
  if (pool._reapTimer) clearTimeout(pool._reapTimer);
  pool._reapTimer = null;
  await tick(600);
  await pool._reapOrphanPages();
  assert.strictEqual(page.protocolClosed, true, 'the restored session tab is reaped when its TTL expires');
  assert.strictEqual(theirs.closed, false, "the human's tab survives the TTL sweep");
  await pool.close();
});

test('a pinned session beyond the page-probe cap is still re-adopted', async () => {
  const { pool, context, theirs } = await newPool();
  await pool.getSharedContext();
  // Put more human tabs ahead of the pinned page than FOREIGN_PROBE_MAX_PAGES. A
  // task target beyond that cap is safe for the bulk target sweep, but a session page
  // is excluded from that sweep: if the probe stops early, it loses its TTL tracking
  // and remains foreign for the rest of the connection.
  for (let i = 0; i < 40; i += 1) {
    const human = await context.newPage();
    human.curr = `https://human.example.com/${i}`;
  }
  await pool.openSessionPage({ sessionKey: 'late-pin' });
  const page = pool.sessionPages.get('late-pin').page;
  await tick(50);
  assert.strictEqual(pool._ourTargetIds.get(page.targetId)?.kind, 'session');

  pool.resetConnectedBrowser('test disconnect');
  gfs.responses.push(makeResp({ json: { webSocketDebuggerUrl: 'ws://127.0.0.1:19223/devtools/browser/x' } }));
  await pool.getBrowser();
  await pool.getSharedContext();
  await tick(100);

  assert.strictEqual(pool.sessionPages.get('late-pin')?.page, page,
    'the pinned tab beyond the first 32 pages is re-adopted');
  assert.strictEqual(pool._foreignPages.has(page), false);
  assert.strictEqual(page.closed, false, 'and remains available for the human');
  assert.strictEqual(theirs.closed, false, "the human's original tab is untouched");
  await pool.close();
});

test('owned targets beyond the page-probe cap are retired in one target sweep', async () => {
  const { pool, context, theirs } = await newPool();
  await pool.getSharedContext();
  const owned = [];
  for (let i = 0; i < 35; i += 1) {
    const page = await context.newPage();
    page.curr = `https://example.com/leak-${i}`;
    pool._trackPage(page, context, { kind: 'task', targetId: page.targetId });
    owned.push(page);
  }
  assert.strictEqual(pool._ourTargetIds.size, 35);
  // A reconnect invalidates every Page object; only the target ids survive. Clear the
  // ledger here so this test models the post-reset state the bulk sweep is meant for.
  pool._ownedPages.clear();

  const retired = await pool._reclaimUnprobedOwnedTargets();
  assert.strictEqual(retired, 35, 'all owned task targets were retired');
  assert.strictEqual(owned.every((page) => page.protocolClosed), true);
  assert.strictEqual(theirs.closed, false, 'the last surviving page is the human tab, not a window kill');
  assert.strictEqual(pool._ourTargetIds.size, 0);
  await pool.close();
});

test('the reconnect bulk sweep never closes a target still on the ledger', async () => {
  const { pool, context, theirs } = await newPool();
  await pool.getSharedContext();
  const active = await context.newPage();
  active.curr = 'https://example.com/active';
  pool._trackPage(active, context, { kind: 'task', targetId: active.targetId });
  const stale = await context.newPage();
  stale.curr = 'https://example.com/stale';
  pool._trackPage(stale, context, { kind: 'task', targetId: stale.targetId });
  // The stale page's Page object belonged to the old connection; the active one did not.
  pool._ownedPages.delete(stale);

  const retired = await pool._reclaimUnprobedOwnedTargets();
  assert.strictEqual(retired, 1);
  assert.strictEqual(stale.protocolClosed, true, 'the unowned target is retired');
  assert.strictEqual(active.closed, false, 'a live task target is not mistaken for an orphan');
  assert.strictEqual(theirs.closed, false, "the human's tab is untouched");
  assert.ok(pool._ourTargetIds.has(active.targetId), 'the active target keeps its ownership record');
  await pool.close();
});

test('the reconnect bulk sweep rechecks ownership after Target.getTargets returns', async () => {
  const { pool, context, theirs } = await newPool();
  await pool.getSharedContext();
  const raced = await context.newPage();
  raced.curr = 'https://example.com/opened-during-sweep';
  pool._trackPage(raced, context, { kind: 'task', targetId: raced.targetId });
  // Model the old connection: the target id is remembered, but its Page object is
  // not on the ledger when pending is built.
  pool._ownedPages.delete(raced);
  assert.ok(pool._ourTargetIds.has(raced.targetId));

  cdpBrowser.onGetTargets = () => {
    cdpBrowser.onGetTargets = null;
    pool._trackPage(raced, context, { kind: 'task', targetId: raced.targetId });
  };
  const retired = await pool._reclaimUnprobedOwnedTargets();

  assert.strictEqual(retired, 0, 'the newly active target is not retired');
  assert.strictEqual(raced.protocolClosed, false);
  assert.strictEqual(raced.closed, false);
  assert.ok(pool._ownedPages.has(raced), 'the live page stays on the ledger');
  assert.ok(pool._ourTargetIds.has(raced.targetId));
  assert.strictEqual(theirs.closed, false, "the human's tab is untouched");
  await pool.close();
});

test('a parked tab whose close wedges during reconnect is reclaimed later', async () => {
  const { pool, theirs } = await newPool();
  await pool.getSharedContext();
  await pool.withPage({ sessionKey: 'captcha' }, async () => ({ keepPageOpen: true }));
  const page = pool._keptPages.get('session:captcha').page;
  await tick(50);
  const ownership = pool._ourTargetIds.get(page.targetId);
  assert.strictEqual(ownership?.kind, 'kept');
  assert.strictEqual(ownership?.key, 'session:captcha');
  if (pool._reapTimer) clearTimeout(pool._reapTimer);
  pool._reapTimer = null;

  hangCloses = true;
  try {
    pool.resetConnectedBrowser('test disconnect');
  } finally {
    hangCloses = false;
  }
  assert.strictEqual(pool._ourTargetIds.get(page.targetId)?.kind, 'task',
    'the retired parked tab becomes reclaimable even though its close hung');
  if (pool._reapTimer) clearTimeout(pool._reapTimer);
  pool._reapTimer = null;

  gfs.responses.push(makeResp({ json: { webSocketDebuggerUrl: 'ws://127.0.0.1:19223/devtools/browser/x' } }));
  await pool.getBrowser();
  await pool.getSharedContext();
  await tick(100);
  if (pool._reapTimer) clearTimeout(pool._reapTimer);
  pool._reapTimer = null;
  await pool._reapOrphanPages();
  assert.strictEqual(page.protocolClosed || page.closed, true,
    'the parked tab is retired through the protocol after reconnect');
  assert.strictEqual(theirs.closed, false, "the human's tab survives");
  await pool.close();
});

// An interactive (session) page is opened by us and closed by a TTL sweep that used to
// fire-and-forget the close, and the page was never registered at all: a wedge there
// leaked a tab that no reaper was allowed to touch.
test('a wedged interactive session page is retired too', async () => {
  const { pool, theirs } = await newPool();
  await pool.getSharedContext();
  hangCloses = true;
  try {
    await pool.openSessionPage({ sessionKey: 'google' });
  } finally {
    hangCloses = false;
  }
  const page = pool.sessionPages.get('google').page;
  assert.strictEqual(pool.pageQueueStatus().session_pages, 1, 'the pinned page is reported');
  assert.ok(pool._ownedPages.has(page), 'and it is on the ledger');

  // While it is pinned the sweep keeps its hands off: a human may be logging in there.
  if (pool._reapTimer) clearTimeout(pool._reapTimer);
  await pool._reapOrphanPages();
  assert.strictEqual(page.closed, false, 'a pinned page is not a leaked page');

  // The TTL sweep unpins it and asks it to close; that close never answers.
  pool.sessionPages.get('google').lastAccessedAt = 0;
  hangCloses = true;
  pool._cleanupSessionPages();
  hangCloses = false;
  if (pool._reapTimer) clearTimeout(pool._reapTimer);
  assert.strictEqual(pool.sessionPages.size, 0, 'it is no longer pinned');
  assert.strictEqual(pool.pageQueueStatus().wedged_pages, 1, 'and the ledger saw the close');

  await tick(600);
  await pool._reapOrphanPages();
  assert.strictEqual(page.protocolClosed, true, 'the wedged session tab goes by target id');
  assert.strictEqual(theirs.closed, false, "the human's tab is untouched");
  assert.strictEqual(pool.pageQueueStatus().tracked_pages, 0);
  await pool.close();
});
