import './helpers/mocks.mjs';

import { test } from 'node:test';
import assert from 'node:assert/strict';

const { gracefulClose } = await import('../src/lifecycle.js');

test('gracefulClose stops ingress first, then closes the pool with its own budget', async () => {
  const log = [];
  let serverClosed = false;
  await gracefulClose({
    browserPool: { close: async (options) => { log.push(['pool', options]); } },
    server: { close: (cb) => { serverClosed = true; log.push('server'); cb(); } },
    browserPoolTimeoutMs: 1234,
    exit: () => { log.push('exit'); }
  });
  assert.equal(serverClosed, true);
  assert.deepEqual(log, ['server', ['pool', { timeoutMs: 1234 }], 'exit']);
});

test('gracefulClose tolerates missing pool/server and close callbacks', async () => {
  await gracefulClose();
  let exitCalled = false;
  await gracefulClose({ exit: () => { exitCalled = true; } });
  assert.equal(exitCalled, true);
});

test('gracefulClose propagates pool close errors (only chrome-devtools close is swallowed)', async () => {
  await assert.rejects(
    gracefulClose({ browserPool: { close: async () => { throw new Error('pool boom'); } } }),
    /pool boom/
  );
});

// A wedged page.close() or an MCP SSE client that never disconnects used to hang
// shutdown forever, which keeps the whole browser resident on a small host.
test('gracefulClose leaves a shutdown step that never answers', async () => {
  const log = [];
  const startedAt = Date.now();
  await gracefulClose({
    timeoutMs: 30,
    browserPoolTimeoutMs: 30,
    browserPool: { close: () => new Promise(() => {}) },
    server: { close: () => {} },
    exit: () => { log.push('exit'); }
  });
  assert.deepEqual(log, ['exit']);
  assert.ok(Date.now() - startedAt < 1600, 'shutdown is bounded even with the pool outer margin');
});

test('a shutdown step that fails after its deadline is not an unhandled rejection', async () => {
  const seen = [];
  const onUnhandled = (err) => seen.push(err);
  process.on('unhandledRejection', onUnhandled);
  try {
    await gracefulClose({
      timeoutMs: 5,
      browserPoolTimeoutMs: 5,
      // The pool gets a small outer margin after its own deadline. Reject after that
      // margin as well, which is the "late rejection nobody awaits" case.
      browserPool: { close: () => new Promise((_, reject) => setTimeout(() => reject(new Error('late')), 1200)) },
      exit: () => {}
    });
    await new Promise((resolve) => setTimeout(resolve, 1400));
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
  assert.deepEqual(seen, []);
});
