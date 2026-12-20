process.env.RATE_LIMIT_MAX_REQUESTS = '5000';
process.env.RATE_LIMIT_WINDOW_MS = '600000';
process.env.TRUST_PROXY = '1';
process.env.MCP_BEARER_TOKEN = 'secret-token';
// These edge tests deliberately seed a full table; keep the cap explicit so
// they test eviction rather than the (much lower) low-memory default.
process.env.MAX_STREAMABLE_SESSIONS = '500';
process.env.MAX_SSE_TRANSPORTS = '500';
process.env.SWEEP_INTERVAL_MS = '150';

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const edgeTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lsm-server-edge-'));
process.env.ARTIFACT_DIR = path.join(edgeTmp, 'artifacts');
process.env.BROWSER_STATE_DIR = path.join(edgeTmp, 'state');

const { createApp } = await import('../src/http_server.js');
test.after(() => fs.rmSync(edgeTmp, { recursive: true, force: true }));

function makeKernel() {
  return {
    engineStatus: async () => ({ engines: [] }),
    browserSessions: async () => ({ sessions: [] }),
    openBrowserSession: async () => ({}),
    saveBrowserSession: async () => ({}),
    searchWeb: async () => ({}),
    fetchPage: async () => ({}),
    searchAndFetch: async () => ({}),
    researchProblem: async () => ({}),
    getArtifact: () => ({ text: 'x' }),
    browserPool: null
  };
}

function listenServer(app) {
  return new Promise(resolve => {
    const server = app.listen(0, '127.0.0.1', () => resolve(server));
  });
}

function serverClose(server) {
  return new Promise(r => server.close(r));
}

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

const jsonHeaders = { 'content-type': 'application/json', authorization: 'Bearer secret-token' };

const INIT = { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't', version: '0' } } };

test('rate limit size eviction keeps newest half of entries', async () => {
  const { app, rateLimitMap } = createApp(makeKernel());
  for (let i = 0; i < 10005; i++) {
    rateLimitMap.set(`ip-${i}`, { windowStart: Date.now(), count: 1 });
  }
  assert.equal(rateLimitMap.size > 10000, true);
  await sleep(400);
  assert.equal(rateLimitMap.size <= 5003, true, `size after sweep: ${rateLimitMap.size}`);
  await serverClose(await listenServer(app));
});

test('mcp-stream evicts oldest session over cap on new initialize', async () => {
  const { app, streamableSessions } = createApp(makeKernel());
  const closed = [];
  for (let i = 0; i < 500; i++) {
    streamableSessions.set(`oldest-sid-${i}`, {
      transport: { close: async () => { closed.push(`oldest-sid-${i}`); } },
      createdAt: Date.now() - 60000
    });
  }
  const server = await listenServer(app);
  try {
    const base = `http://127.0.0.1:${server.address().port}`;
    const res = await fetch(`${base}/mcp-stream`, {
      method: 'POST',
      headers: { ...jsonHeaders, accept: 'application/json, text/event-stream' },
      body: JSON.stringify(INIT)
    });
    assert.equal(res.status, 200, await res.text());
    assert.ok(res.headers.get('mcp-session-id'), 'session assigned');
    assert.equal(closed.length, 1, `closed: ${closed.join(',')}`);
    assert.equal(closed[0], 'oldest-sid-0');

    const bad = await fetch(`${base}/mcp-stream`, { method: 'POST', headers: { ...jsonHeaders, 'mcp-session-id': 'nope-unknown' }, body: JSON.stringify(INIT) });
    assert.equal(bad.status, 404);
    assert.deepEqual(await bad.json(), { jsonrpc: '2.0', error: { code: -32001, message: 'Session not found' }, id: null });
  } finally {
    await serverClose(server);
  }
});

test('mcp-stream transport.handleRequest failure returns jsonrpc 500', async () => {
  const { app, streamableSessions } = createApp(makeKernel());
  streamableSessions.set('boom-sid', { transport: { handleRequest: async () => { throw new Error('boom transport'); } }, createdAt: Date.now() });
  const server = await listenServer(app);
  try {
    const base = `http://127.0.0.1:${server.address().port}`;
    const r = await fetch(`${base}/mcp-stream`, { method: 'POST', headers: { ...jsonHeaders, 'mcp-session-id': 'boom-sid' }, body: JSON.stringify(INIT) });
    assert.equal(r.status, 500);
    assert.deepEqual(await r.json(), { jsonrpc: '2.0', error: { code: -32603, message: 'Internal server error' }, id: null });
  } finally {
    await serverClose(server);
  }
});

test('sse stale session eviction via sweep timer', async () => {
  const { app, sseTransports } = createApp(makeKernel());
  const closedServers = [];
  sseTransports.set('ancient-sid', { transport: { sessionId: 'ancient-sid' }, server: { close: async () => { closedServers.push('ancient-sid'); } }, createdAt: Date.now() - 10 * 3600 * 1000 });
  sseTransports.set('fresh-sid', { transport: { sessionId: 'fresh-sid' }, server: { close: async () => { closedServers.push('fresh-sid'); } }, createdAt: Date.now() });
  await sleep(400);
  assert.deepEqual(closedServers, ['ancient-sid']);
  assert.equal(sseTransports.has('ancient-sid'), false);
  assert.equal(sseTransports.has('fresh-sid'), true);
  await serverClose(await listenServer(app));
});

test('session sweep survives a synchronous close throw and still closes the transport', async () => {
  const { app, streamableSessions } = createApp(makeKernel());
  const closed = [];
  streamableSessions.set('old-thrower', {
    server: { close: () => { closed.push('server'); throw new Error('sync close detonate'); } },
    transport: { close: async () => { closed.push('transport'); } },
    createdAt: Date.now() - 10 * 3600 * 1000
  });
  streamableSessions.set('fresh-sid', {
    server: { close: async () => { closed.push('fresh'); } },
    createdAt: Date.now()
  });
  await sleep(400);
  assert.deepEqual(closed, ['server', 'transport'], 'throwing entry is retired without aborting the sweep');
  assert.equal(streamableSessions.has('old-thrower'), false);
  assert.equal(streamableSessions.has('fresh-sid'), true);
  await serverClose(await listenServer(app));
});

test('sse cap eviction survives throwing close handlers and still opens a stream', async () => {
  const { app, sseTransports } = createApp(makeKernel());
  const closed = [];
  for (let i = 0; i < 500; i++) {
    sseTransports.set(`fake-sid-${i}`, {
      transport: { sessionId: `fake-sid-${i}` },
      server: { close: () => { closed.push(`fake-sid-${i}`); throw new Error('close detonate'); } },
      createdAt: Date.now() - 60000
    });
  }
  const server = await listenServer(app);
  const base = `http://127.0.0.1:${server.address().port}`;
  const controller = new AbortController();
  try {
    const r = await fetch(`${base}/sse`, {
      headers: { authorization: 'Bearer secret-token' },
      signal: controller.signal
    });
    assert.equal(r.status, 200);
    assert.match(r.headers.get('content-type') || '', /text\/event-stream/);
    assert.deepEqual(closed, ['fake-sid-0']);
    await sleep(50);
    assert.equal(sseTransports.has('fake-sid-0'), false, 'oldest fake session evicted');
    assert.equal(sseTransports.size, 500, '499 fakes + the real stream');
  } finally {
    controller.abort();
    await serverClose(server);
  }
});

test('sse messages endpoint 404 for unknown session', async () => {
  const { app } = createApp(makeKernel());
  const server = await listenServer(app);
  try {
    const base = `http://127.0.0.1:${server.address().port}`;
    const r = await fetch(`${base}/messages?sessionId=ghost`, { method: 'POST', headers: jsonHeaders, body: JSON.stringify(INIT) });
    assert.equal(r.status, 404);
    assert.equal(await r.text(), 'Session not found');
  } finally {
    await serverClose(server);
  }
});
test('transient capacity failures return 503 with Retry-After', async () => {
  const kernel = makeKernel();
  kernel.searchWeb = async () => {
    throw Object.assign(new Error('memory pressure critical (95.9%); refusing new heavy work'), {
      code: 'MEMORY_PRESSURE',
      details: { level: 'critical', pressure: 0.959 }
    });
  };
  const { app } = createApp(kernel);
  const server = await listenServer(app);
  try {
    const base = `http://127.0.0.1:${server.address().port}`;
    const r = await fetch(`${base}/search`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({ query: 'pressure probe' })
    });
    assert.equal(r.status, 503);
    assert.equal(r.headers.get('retry-after'), '5');
    const body = await r.json();
    assert.equal(body.ok, false);
    assert.equal(body.error.code, 'MEMORY_PRESSURE');
    assert.equal(body.error.details.level, 'critical');
  } finally {
    await serverClose(server);
  }
});

test('non-transient failures still return 500', async () => {
  const kernel = makeKernel();
  kernel.searchWeb = async () => { throw new Error('boom'); };
  const { app } = createApp(kernel);
  const server = await listenServer(app);
  try {
    const base = `http://127.0.0.1:${server.address().port}`;
    const r = await fetch(`${base}/search`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({ query: 'x' })
    });
    assert.equal(r.status, 500);
    const body = await r.json();
    assert.equal(body.error.code, 'ERROR');
  } finally {
    await serverClose(server);
  }
});
test('openapi tool routes return 503 on transient capacity errors', async () => {
  const kernel = makeKernel();
  kernel.searchWeb = async () => {
    throw Object.assign(new Error('fetch queue is full'), { code: 'FETCH_QUEUE_FULL' });
  };
  const { app } = createApp(kernel);
  const server = await listenServer(app);
  try {
    const base = `http://127.0.0.1:${server.address().port}`;
    const r = await fetch(`${base}/tools/search_web`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({ query: 'x' })
    });
    assert.equal(r.status, 503);
    assert.equal(r.headers.get('retry-after'), '5');
    const body = await r.json();
    assert.equal(body.ok, false);
    assert.equal(body.error.code, 'FETCH_QUEUE_FULL');
  } finally {
    await serverClose(server);
  }
});
test('a completed request refreshes session idle time before capacity eviction', async () => {
  process.env.MAX_STREAMABLE_SESSIONS = '1';
  const { app, streamableSessions, sessionStats } = createApp(makeKernel());
  const fakeEntry = {
    transport: {
      handleRequest: async (req, res) => {
        res.status(200).json({ jsonrpc: '2.0', id: 2, result: { tools: [] } });
      }
    },
    createdAt: Date.now() - 120000,
    lastActivityAt: Date.now() - 60000,
    inFlight: 0,
    openStreams: 0
  };
  streamableSessions.set('used-sid', fakeEntry);
  const server = await listenServer(app);
  try {
    const base = `http://127.0.0.1:${server.address().port}`;
    const before = fakeEntry.lastActivityAt;
    const used = await fetch(`${base}/mcp-stream`, {
      method: 'POST',
      headers: { ...jsonHeaders, 'mcp-session-id': 'used-sid', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' })
    });
    assert.equal(used.status, 200);
    assert.ok(fakeEntry.lastActivityAt > before, 'activity timestamp refreshed on completion');

    // The session just finished work, so it is not idle enough to evict: a new
    // initialize must be rejected fast instead of killing the healthy session.
    const rejected = await fetch(`${base}/mcp-stream`, {
      method: 'POST',
      headers: { ...jsonHeaders, accept: 'application/json, text/event-stream' },
      body: JSON.stringify(INIT)
    });
    assert.equal(rejected.status, 503);
    assert.equal(rejected.headers.get('retry-after'), '5');
    assert.equal(streamableSessions.has('used-sid'), true);
    assert.equal(sessionStats.capacityRejections, 1);

    // Once it really is idle, capacity pressure still evicts it.
    fakeEntry.lastActivityAt = Date.now() - 60000;
    const accepted = await fetch(`${base}/mcp-stream`, {
      method: 'POST',
      headers: { ...jsonHeaders, accept: 'application/json, text/event-stream' },
      body: JSON.stringify(INIT)
    });
    assert.equal(accepted.status, 200);
    assert.equal(streamableSessions.has('used-sid'), false);
    assert.equal(sessionStats.evictions, 1);
    const newSid = accepted.headers.get('mcp-session-id');
    if (newSid) {
      const newEntry = streamableSessions.get(newSid);
      streamableSessions.delete(newSid);
      await newEntry?.transport?.close?.();
    }
  } finally {
    process.env.MAX_STREAMABLE_SESSIONS = '500';
    await serverClose(server);
  }
});
