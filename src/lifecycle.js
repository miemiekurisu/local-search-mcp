import { closeChromeDevtoolsMcpClient } from './browser/chromeDevtoolsMcpClient.js';
import { closeHttpAgents } from './utils/http.js';

const SHUTDOWN_STEP_TIMEOUT_MS = (() => {
  const n = Number(process.env.SHUTDOWN_STEP_TIMEOUT_MS);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : 3000;
})();

// Browser teardown owns the tabs, so it gets a larger budget than the other steps.
// The pool closes pages in parallel and falls back to the DevTools protocol, but a
// just-created page can still need a couple of round trips before its target id is
// known. Giving the pool only the generic 3 s used to let process.exit() win while
// the tab ledger was still being drained.
const BROWSER_POOL_SHUTDOWN_TIMEOUT_MS = (() => {
  const n = Number(process.env.BROWSER_POOL_SHUTDOWN_TIMEOUT_MS);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : 10000;
})();

// Run one shutdown step for at most `timeoutMs`. Every step below is a close() that
// can block forever in practice -- page.close() on a wedged Chromium tab, or
// server.close() waiting for an MCP SSE / keep-alive client that never disconnects
// -- and a process that cannot exit keeps the whole browser resident, which on a
// small host is the difference between a restart and a supervisor SIGKILL.
// Errors still propagate; only "never answers" gets cut short.
async function withDeadline(label, run, timeoutMs) {
  let timer;
  const step = Promise.resolve().then(run);
  const deadline = new Promise((resolve) => {
    timer = setTimeout(() => {
      console.log(`[shutdown] ${label} did not finish within ${timeoutMs}ms; leaving it behind`);
      resolve(undefined);
    }, timeoutMs);
    if (timer.unref) timer.unref();
  });
  try {
    return await Promise.race([step, deadline]);
  } finally {
    clearTimeout(timer);
  }
}

// Shared graceful-shutdown sequence for the long-running entry points
// (http_server.js / mcp_server.js). The HTTP server's close() completion and
// the process exit are injectable so tests can exercise the full sequence
// without terminating the test runner.
export async function gracefulClose({
  browserPool,
  kernel = null,
  paperCacheStore = null,
  paperCacheCleanup = null,
  server,
  exit,
  timeoutMs = SHUTDOWN_STEP_TIMEOUT_MS,
  browserPoolTimeoutMs = BROWSER_POOL_SHUTDOWN_TIMEOUT_MS
} = {}) {
  // Stop accepting new requests before tearing down the browser. Otherwise the HTTP
  // server keeps listening while pool.close() drains, and a request that arrives during
  // that window can create the one tab that appears after the final sweep.
  let serverClosed = null;
  if (server) {
    serverClosed = new Promise((resolve) => {
      try {
        const closing = server.close(() => resolve());
        if (closing && typeof closing.then === 'function') closing.catch(() => resolve());
      } catch {
        resolve();
      }
    });
  }
  if (kernel) {
    await withDeadline('kernel close', () => kernel.close?.(), timeoutMs);
  }
  if (paperCacheStore) {
    await withDeadline('paper cache close', () => paperCacheStore.close?.(), timeoutMs);
  }
  if (paperCacheCleanup) {
    await withDeadline('paper cleanup close', () => paperCacheCleanup.close?.(), timeoutMs);
  }
  await withDeadline('http agent close', () => closeHttpAgents(), timeoutMs);
  await withDeadline('chrome-devtools MCP close', () => closeChromeDevtoolsMcpClient().catch(() => {}), timeoutMs);
  if (browserPool) {
    // The pool enforces its own end-to-end deadline. Give it a small outer margin so
    // its final target sweep and protocol detach are not cut off by the same timer
    // racing it from this side; the process still exits within the Node app grace.
    await withDeadline(
      'browser pool close',
      () => browserPool.close({ timeoutMs: browserPoolTimeoutMs }),
      browserPoolTimeoutMs + 1000
    );
  }
  if (serverClosed) await withDeadline('http server close', () => serverClosed, timeoutMs);
  if (exit) exit();
}
