// Duck.ai is a single browser conversation behind a bounded in-process lock.
// These tests keep the page deterministic and prove the failure paths do not
// leave a queued caller behind.
process.env.DUCKAI_MAX_QUEUED = '1';
process.env.DUCKAI_QUEUE_WAIT_MS = '500';
process.env.DUCKAI_TIMEOUT_MS = '5000';
process.env.DUCKAI_POLL_MS = '10';
process.env.DUCKAI_MAX_INPUT_CHARS = '40';

import { test } from 'node:test';
import assert from 'node:assert';

const { searchDuckAI } = await import('../src/engines/duckai.js');
const { markSignalDeadline } = await import('../src/utils/abort.js');

const HOME = 'https://duck.ai/';
const BASE_STATE = {
  url: HOME,
  bodyText: 'Duck.ai',
  alertText: '',
  answer: '',
  stop: false,
  composerVisible: true,
  userMessages: 0,
  activeResponses: 0,
  copyableResponses: 0
};

function state(extra = {}) {
  return { ...BASE_STATE, ...extra };
}

function makePage(stateFactory) {
  let reads = 0;
  const page = {
    query: '',
    sent: false,
    async goto() {},
    async waitForSelector() {},
    async fill(selector, value) { page.query = value; },
    locator() {
      return {
        first: () => ({
          async count() { return 1; },
          async click() { page.sent = true; }
        })
      };
    },
    async press() { page.sent = true; },
    async evaluate() { return stateFactory(reads++, page); }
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

async function failure(promise) {
  return promise.then(() => null, (err) => err);
}

const successStates = [
  state(),
  state(),
  state({ userMessages: 1, stop: true }),
  state({ userMessages: 1, answer: 'A concise answer', copyableResponses: 1 })
];

test('duckai sends one prompt and returns the active answer', async () => {
  const page = makePage((i) => successStates[Math.min(i, successStates.length - 1)]);
  const pool = poolFor(page);
  const results = await searchDuckAI('What is MCP?', { browserPool: pool });

  assert.strictEqual(results.length, 1);
  assert.strictEqual(results[0].engine, 'duckai');
  assert.strictEqual(results[0].snippet, 'A concise answer');
  assert.strictEqual(results[0].mode, 'anonymous');
  assert.ok(page.query.includes('What is MCP?'));
  assert.strictEqual(pool.seen[0].sessionKey, 'duckai');
  assert.strictEqual(pool.seen[0].reuseSession, true);
});

test('duckai reports a service rejection without consuming the full deadline', async () => {
  const page = makePage(() => state({
    alertText: 'Oops... Duck.ai is temporarily unavailable. anonymous code 84f2'
  }));
  const err = await failure(searchDuckAI('q', { browserPool: poolFor(page) }));
  assert.strictEqual(err.code, 'DUCKAI_BLOCKED');
  assert.strictEqual(err.details.reason, 'temporarily_unavailable');
});

test('duckai classifies a country restriction separately', async () => {
  const page = makePage(() => state({ alertText: 'Duck.ai is not supported in your country' }));
  const err = await failure(searchDuckAI('q', { browserPool: poolFor(page) }));
  assert.strictEqual(err.code, 'DUCKAI_BLOCKED');
  assert.strictEqual(err.details.reason, 'country_restricted');
});

test('duckai rejects an oversized prompt before opening a page', async () => {
  const err = await failure(searchDuckAI('x'.repeat(101), { browserPool: poolFor(makePage(() => state())) }));
  assert.strictEqual(err.code, 'INPUT_TOO_LONG');
});

test('duckai propagates caller cancellation', async () => {
  const ac = new AbortController();
  ac.abort('client gone');
  const err = await failure(searchDuckAI('q', { browserPool: poolFor(makePage(() => state())), signal: ac.signal }));
  assert.strictEqual(err.code, 'ABORTED');
});

test('duckai bounds the wait queue and refuses the third caller', async () => {
  let started = 0;
  let releaseFirst;
  const firstGate = new Promise((resolve) => { releaseFirst = resolve; });
  const firstPage = makePage(() => state({ stop: true }));
  const firstPool = {
    async withPage(opts, fn) {
      started++;
      const work = Promise.resolve().then(() => fn(firstPage));
      return await Promise.race([
        work,
        new Promise((_, reject) => {
          opts.signal?.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { code: 'ABORTED' })), { once: true });
        })
      ]);
    }
  };
  // Keep the first turn inside its loop until the test explicitly aborts it.
  firstPage.evaluate = async () => {
    await firstGate;
    return state({ userMessages: 1, stop: true });
  };

  const firstAc = new AbortController();
  const first = failure(searchDuckAI('first', { browserPool: firstPool, signal: firstAc.signal }));
  await new Promise((resolve) => setTimeout(resolve, 25));
  const secondAc = new AbortController();
  const second = failure(searchDuckAI('second', { browserPool: poolFor(makePage(() => state())), signal: secondAc.signal }));
  await new Promise((resolve) => setTimeout(resolve, 10));
  const third = failure(searchDuckAI('third', { browserPool: poolFor(makePage(() => state())) }));

  const thirdErr = await third;
  assert.strictEqual(thirdErr.code, 'DUCKAI_BUSY');
  firstAc.abort('first turn cancelled');
  const firstErr = await first;
  assert.strictEqual(firstErr.code, 'ABORTED');
  releaseFirst();
  await new Promise((resolve) => setTimeout(resolve, 30));
  secondAc.abort('finish queued turn');
  const secondErr = await second;
  assert.strictEqual(secondErr.code, 'ABORTED');
  assert.strictEqual(started, 1, 'only the active turn entered the browser pool');
});

test('duckai times out a prompt the site accepted but never answers', async () => {
  const page = makePage((i) => state({ userMessages: i >= 2 ? 1 : 0, stop: true }));
  const signal = new AbortController().signal;
  markSignalDeadline(signal, 50);
  const err = await failure(searchDuckAI('q', { browserPool: poolFor(page), signal }));
  assert.strictEqual(err.code, 'DUCKAI_TIMEOUT');
});

test('duckai never returns a stale answer from a reused conversation', async () => {
  // The new prompt appears as a user message, but the answer node is still the
  // previous turn's unchanged response. Returning that old text silently would
  // make two different queries share the same answer.
  const page = makePage((i) => state({
    userMessages: i <= 1 ? 2 : 3,
    answer: 'answer from the previous turn',
    copyableResponses: 1,
    stop: false
  }));
  const signal = new AbortController().signal;
  markSignalDeadline(signal, 60);
  const err = await failure(searchDuckAI('new question', { browserPool: poolFor(page), signal }));
  assert.strictEqual(err.code, 'DUCKAI_TIMEOUT');
});
