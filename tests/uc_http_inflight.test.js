process.env.RATE_LIMIT_MAX_REQUESTS = '5000';
process.env.RATE_LIMIT_WINDOW_MS = '600000';
process.env.MAX_STREAMABLE_SESSIONS = '2';
process.env.MAX_SSE_TRANSPORTS = '2';
process.env.SWEEP_INTERVAL_MS = '100';

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lsm-inflight-'));
process.env.ARTIFACT_DIR = path.join(tmp, 'artifacts');
process.env.BROWSER_STATE_DIR = path.join(tmp, 'state');

const { createApp } = await import('../src/http_server.js');
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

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

const jsonHeaders = { 'content-type': 'application/json' };
const INIT = {
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't', version: '0' } }
};

test('new initialize is rejected fast when every session is in flight', async () => {
  const { app, streamableSessions } = createApp(makeKernel());
  const closed = [];
  for (let i = 0; i < 2; i++) {
    streamableSessions.set(`busy-${i}`, {
      transport: { close: async () => { closed.push(`busy-${i}`); } },
      createdAt: Date.now(),
      lastActivityAt: Date.now(),
      inFlight: 1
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
    assert.equal(res.status, 503);
    assert.equal(res.headers.get('retry-after'), '5');
    assert.deepEqual(await res.json(), {
      jsonrpc: '2.0',
      error: { code: -32000, message: 'Too many active MCP sessions; retry later' },
      id: null
    });
    assert.equal(closed.length, 0, 'in-flight sessions were not evicted');
    assert.equal(streamableSessions.size, 2);
  } finally {
    await serverClose(server);
  }
});

test('capacity pressure evicts an idle session before a busy one', async () => {
  const { app, streamableSessions } = createApp(makeKernel());
  const closed = [];
  streamableSessions.set('idle-old', {
    transport: { close: async () => { closed.push('idle-old'); } },
    createdAt: Date.now() - 60000,
    lastActivityAt: Date.now() - 60000,
    inFlight: 0
  });
  streamableSessions.set('busy-new', {
    transport: { close: async () => { closed.push('busy-new'); } },
    createdAt: Date.now(),
    lastActivityAt: Date.now(),
    inFlight: 1
  });
  const server = await listenServer(app);
  try {
    const base = `http://127.0.0.1:${server.address().port}`;
    const res = await fetch(`${base}/mcp-stream`, {
      method: 'POST',
      headers: { ...jsonHeaders, accept: 'application/json, text/event-stream' },
      body: JSON.stringify(INIT)
    });
    assert.equal(res.status, 200, await res.text());
    assert.deepEqual(closed, ['idle-old']);
    assert.ok(streamableSessions.has('busy-new'), 'busy session survived');
  } finally {
    await serverClose(server);
  }
});

test('capacity pressure keeps recently active sessions without GET streams', async () => {
  const { app, streamableSessions, sessionStats } = createApp(makeKernel());
  const closed = [];
  for (let i = 0; i < 2; i++) {
    streamableSessions.set(`fresh-no-stream-${i}`, {
      transport: { close: async () => { closed.push(`fresh-no-stream-${i}`); } },
      createdAt: Date.now(),
      lastActivityAt: Date.now(),
      inFlight: 0,
      openStreams: 0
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
    assert.equal(res.status, 503);
    assert.equal(res.headers.get('retry-after'), '5');
    assert.deepEqual(closed, [], 'recent sessions were not evicted');
    assert.equal(streamableSessions.size, 2);
    assert.equal(sessionStats.capacityRejections, 1);
    assert.equal(sessionStats.evictions, 0);
  } finally {
    await serverClose(server);
  }
});

test('concurrent initializes are rejected fast while every session is busy', async () => {
  const { app, streamableSessions, sessionStats } = createApp(makeKernel());
  const closed = [];
  for (let i = 0; i < 2; i++) {
    streamableSessions.set(`busy-concurrent-${i}`, {
      transport: { close: async () => { closed.push(i); } },
      createdAt: Date.now(),
      lastActivityAt: Date.now(),
      inFlight: 1,
      openStreams: 0
    });
  }
  const server = await listenServer(app);
  try {
    const base = `http://127.0.0.1:${server.address().port}`;
    const responses = await Promise.all(Array.from({ length: 4 }, (_, i) => (
      fetch(`${base}/mcp-stream`, {
        method: 'POST',
        headers: { ...jsonHeaders, accept: 'application/json, text/event-stream' },
        body: JSON.stringify({ ...INIT, id: i + 1 })
      })
    )));
    assert.deepEqual(responses.map((res) => res.status), [503, 503, 503, 503]);
    assert.equal(sessionStats.capacityRejections, 4);
    assert.equal(sessionStats.evictions, 0);
    assert.equal(closed.length, 0, 'busy sessions were never evicted');
    assert.equal(streamableSessions.size, 2);
  } finally {
    await serverClose(server);
  }
});

test('idle sweep skips sessions with an in-flight tool call', async () => {
  const { app, streamableSessions } = createApp(makeKernel());
  streamableSessions.set('long-tool', {
    transport: { close: async () => {} },
    createdAt: Date.now() - 10 * 3600 * 1000,
    lastActivityAt: Date.now() - 10 * 3600 * 1000,
    inFlight: 1
  });
  const server = await listenServer(app);
  try {
    await sleep(350);
    assert.ok(streamableSessions.has('long-tool'), 'in-flight session must survive idle sweep');
  } finally {
    await serverClose(server);
  }
});

test('mcp-stream counts a request as in flight for its whole duration', async () => {
  const { app, streamableSessions } = createApp(makeKernel());
  let release;
  const gate = new Promise(r => { release = r; });
  const entry = {
    inFlight: 0,
    createdAt: Date.now(),
    transport: {
      handleRequest: async (req, res) => {
        await gate;
        res.status(200).end('ok');
      }
    }
  };
  streamableSessions.set('long-sid', entry);
  const server = await listenServer(app);
  try {
    const base = `http://127.0.0.1:${server.address().port}`;
    const pending = fetch(`${base}/mcp-stream`, {
      method: 'POST',
      headers: { ...jsonHeaders, 'mcp-session-id': 'long-sid' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' })
    });
    await sleep(80);
    assert.equal(entry.inFlight, 1);
    release();
    const res = await pending;
    assert.equal(res.status, 200);
    await sleep(20);
    assert.equal(entry.inFlight, 0);
  } finally {
    await serverClose(server);
  }
});

test('sse message handling holds the session in flight and releases it', async () => {
  const { app, sseTransports } = createApp(makeKernel());
  let release;
  const gate = new Promise(r => { release = r; });
  const entry = {
    inFlight: 0,
    createdAt: Date.now(),
    transport: {
      handlePostMessage: async (req, res) => {
        await gate;
        res.status(200).end('ok');
      }
    }
  };
  sseTransports.set('sse-sid', entry);
  const server = await listenServer(app);
  try {
    const base = `http://127.0.0.1:${server.address().port}`;
    const pending = fetch(`${base}/messages?sessionId=sse-sid`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/list' })
    });
    await sleep(80);
    assert.equal(entry.inFlight, 1);
    release();
    const res = await pending;
    assert.equal(res.status, 200);
    await sleep(20);
    assert.equal(entry.inFlight, 0);
  } finally {
    await serverClose(server);
  }
});

test('concurrent initializes never exceed the session cap', async () => {
  const { app, streamableSessions, sessionStats } = createApp(makeKernel());
  const server = await listenServer(app);
  try {
    const base = `http://127.0.0.1:${server.address().port}`;
    const results = await Promise.all(Array.from({ length: 6 }, (_, i) => (
      fetch(`${base}/mcp-stream`, {
        method: 'POST',
        headers: { ...jsonHeaders, accept: 'application/json, text/event-stream' },
        body: JSON.stringify({ ...INIT, id: i + 1 })
      }).then(async (res) => ({ status: res.status, body: await res.text() }))
    )));
    assert.equal(results.filter((result) => result.status >= 500 && result.status !== 503).length, 0,
      JSON.stringify(results));
    assert.ok(sessionStats.streamablePeak <= 2, `peak ${sessionStats.streamablePeak} exceeded cap 2`);
    assert.ok(streamableSessions.size <= 2, `map holds ${streamableSessions.size} sessions`);
    const health = await (await fetch(`${base}/health`)).json();
    assert.equal(health.sessions.streamable_reservations, 0, 'reservations were fully released');
    assert.ok(health.sessions.streamable_peak <= 2);
  } finally {
    for (const entry of streamableSessions.values()) {
      try { await entry.server?.close?.(); } catch { /* ignore */ }
      try { await entry.transport?.close?.(); } catch { /* ignore */ }
    }
    await serverClose(server);
  }
});

test('a GET notification stream is not counted as in-flight', async () => {
  const { app, streamableSessions } = createApp(makeKernel());
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const entry = {
    inFlight: 0,
    openStreams: 0,
    createdAt: Date.now(),
    transport: {
      handleRequest: async (_req, res) => {
        await gate;
        res.status(200).end('ok');
      }
    }
  };
  streamableSessions.set('stream-sid', entry);
  const server = await listenServer(app);
  try {
    const base = `http://127.0.0.1:${server.address().port}`;
    const pending = fetch(`${base}/mcp-stream`, {
      method: 'GET',
      headers: { 'mcp-session-id': 'stream-sid', accept: 'text/event-stream' }
    });
    await sleep(80);
    assert.equal(entry.inFlight, 0, 'long-lived GET is not work');
    assert.equal(entry.openStreams, 1, 'the open stream is tracked separately');
    release();
    const res = await pending;
    assert.equal(res.status, 200);
    await sleep(20);
    assert.equal(entry.openStreams, 0);
  } finally {
    await serverClose(server);
  }
});

test('a GET stream remains tracked until its response closes', async () => {
  const { app, streamableSessions } = createApp(makeKernel());
  let responseRef;
  const entry = {
    inFlight: 0,
    openStreams: 0,
    createdAt: Date.now(),
    transport: {
      // The real SDK adapter waits for the SSE body, but the route must not
      // depend on that implementation detail.
      handleRequest: async (_req, res) => {
        responseRef = res;
      }
    }
  };
  streamableSessions.set('held-stream-sid', entry);
  const server = await listenServer(app);
  try {
    const base = `http://127.0.0.1:${server.address().port}`;
    const pending = fetch(`${base}/mcp-stream`, {
      method: 'GET',
      headers: { 'mcp-session-id': 'held-stream-sid', accept: 'text/event-stream' }
    });
    await sleep(80);
    assert.equal(entry.openStreams, 1, 'the stream is still open after handleRequest returned');
    responseRef.status(200).end('done');
    const res = await pending;
    assert.equal(res.status, 200);
    await sleep(20);
    assert.equal(entry.openStreams, 0, 'closing the response releases the stream');
  } finally {
    await serverClose(server);
  }
});

test('a failed GET stream releases its open stream count', async () => {
  const { app, streamableSessions } = createApp(makeKernel());
  const entry = {
    inFlight: 0,
    openStreams: 0,
    createdAt: Date.now(),
    transport: {
      handleRequest: async () => { throw new Error('stream transport failed'); }
    }
  };
  streamableSessions.set('failed-stream-sid', entry);
  const server = await listenServer(app);
  try {
    const base = `http://127.0.0.1:${server.address().port}`;
    const res = await fetch(`${base}/mcp-stream`, {
      method: 'GET',
      headers: { 'mcp-session-id': 'failed-stream-sid', accept: 'text/event-stream' }
    });
    assert.equal(res.status, 500);
    await res.arrayBuffer();
    await sleep(20);
    assert.equal(entry.openStreams, 0, 'a failed stream is not left counted');
  } finally {
    await serverClose(server);
  }
});

test('idle sweep keeps connected sessions and reclaims disconnected ones', async () => {
  const { app, streamableSessions } = createApp(makeKernel());
  const closed = [];
  const old = Date.now() - 10 * 3600 * 1000;
  streamableSessions.set('connected-idle', {
    transport: { close: async () => { closed.push('connected-idle'); } },
    createdAt: old,
    lastActivityAt: old,
    inFlight: 0,
    openStreams: 1
  });
  streamableSessions.set('disconnected-idle', {
    transport: { close: async () => { closed.push('disconnected-idle'); } },
    createdAt: old,
    lastActivityAt: old,
    inFlight: 0,
    openStreams: 0
  });
  const server = await listenServer(app);
  try {
    await sleep(350);
    assert.ok(streamableSessions.has('connected-idle'), 'a live notification stream must survive');
    assert.ok(!streamableSessions.has('disconnected-idle'), 'a disconnected idle session is reclaimed');
    assert.deepEqual(closed, ['disconnected-idle']);
  } finally {
    await serverClose(server);
  }
});
