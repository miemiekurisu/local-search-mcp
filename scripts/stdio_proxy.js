#!/usr/bin/env node
// Minimal stdio <-> Streamable HTTP MCP bridge.
//
// Running `node src/mcp_server.js` per client creates one SearchKernel, one
// PlaywrightPool and one browser page semaphore per client. Those limits are
// then only per-process, so N clients can still drive N times the Chromium
// work. This bridge keeps the stdio contract for clients such as Claude
// Desktop while all of them talk to the single HTTP server, where the queues,
// cache and memory guard are actually global.
//
// No dependencies: Node 22+ has fetch and WebStreams.

import readline from 'node:readline';

const SERVER_URL = process.env.LOCAL_SEARCH_MCP_URL || 'http://127.0.0.1:8765/mcp-stream';
const TOKEN = process.env.LOCAL_SEARCH_MCP_TOKEN || process.env.MCP_BEARER_TOKEN || '';
const REQUEST_TIMEOUT_MS = positiveInt(process.env.LOCAL_SEARCH_MCP_TIMEOUT_MS, 0);
const INIT_TIMEOUT_MS = positiveInt(process.env.LOCAL_SEARCH_MCP_INIT_TIMEOUT_MS, 30000);

let sessionId = '';
let initializeParams = null;
let closing = false;
let reinitPromise = null;
const controllers = new Set();

function positiveInt(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

function headers(extra = {}) {
  const result = {
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
    ...extra
  };
  if (TOKEN) result.authorization = `Bearer ${TOKEN}`;
  if (sessionId) result['mcp-session-id'] = sessionId;
  return result;
}

function send(message) {
  if (closing) return;
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function sendError(id, code, message) {
  if (id === undefined) return;
  send({ jsonrpc: '2.0', id, error: { code, message } });
}

function dispatchEvent(rawEvent) {
  const data = rawEvent
    .split('\n')
    .filter(line => line.startsWith('data:'))
    .map(line => line.slice(5).replace(/^ /, ''))
    .join('\n');
  if (!data) return;
  let parsed;
  try {
    parsed = JSON.parse(data);
  } catch {
    console.error('[stdio-proxy] ignoring malformed SSE data');
    return;
  }
  if (Array.isArray(parsed)) parsed.forEach(send);
  else send(parsed);
}

async function consumeEventStream(body) {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer = (buffer + decoder.decode(value, { stream: true })).replace(/\r\n/g, '\n');
      let index = buffer.indexOf('\n\n');
      while (index !== -1) {
        dispatchEvent(buffer.slice(0, index));
        buffer = buffer.slice(index + 2);
        index = buffer.indexOf('\n\n');
      }
    }
    buffer = (buffer + decoder.decode()).replace(/\r\n/g, '\n');
    if (buffer.trim()) dispatchEvent(buffer);
  } finally {
    reader.releaseLock?.();
  }
}

async function consumeJson(response) {
  const text = (await response.text()).trim();
  if (!text) return;
  try {
    const parsed = JSON.parse(text);
    if (Array.isArray(parsed)) parsed.forEach(send);
    else send(parsed);
  } catch {
    for (const line of text.split(/\r?\n/)) {
      if (!line.trim()) continue;
      try { send(JSON.parse(line)); } catch { /* not JSON; drop */ }
    }
  }
}

async function consumeResponse(response, { forward = true } = {}) {
  if (response.status === 202 || response.status === 204) return;
  if (!forward) {
    // Drain the body so the connection is reusable, but never forward the
    // proxy's own synthetic initialize exchange to the stdio client.
    try { await response.arrayBuffer(); } catch { /* ignore */ }
    return;
  }
  const contentType = response.headers.get('content-type') || '';
  if (contentType.includes('text/event-stream')) await consumeEventStream(response.body);
  else await consumeJson(response);
}

function requestController(timeoutMs) {
  const controller = new AbortController();
  controllers.add(controller);
  let timer = null;
  if (timeoutMs > 0) {
    timer = setTimeout(() => controller.abort(), timeoutMs);
    if (timer.unref) timer.unref();
  }
  return {
    signal: controller.signal,
    timedOut: () => controller.signal.aborted && timer !== null,
    done: () => {
      if (timer) clearTimeout(timer);
      controllers.delete(controller);
    }
  };
}

async function post(body, { timeoutMs = REQUEST_TIMEOUT_MS, forward = true } = {}) {
  const control = requestController(timeoutMs);
  try {
    const response = await fetch(SERVER_URL, {
      method: 'POST',
      headers: headers(),
      body,
      signal: control.signal
    });
    const sid = response.headers.get('mcp-session-id');
    if (sid) sessionId = sid;
    if (!response.ok) {
      // Never leak the server's 404/500 body to the client before a retry: the
      // caller gets exactly one response for this request id.
      try { await response.arrayBuffer(); } catch { /* ignore */ }
      return response.status;
    }
    await consumeResponse(response, { forward });
    return response.status;
  } finally {
    control.done();
  }
}

async function initializeSession(params) {
  const body = JSON.stringify({
    jsonrpc: '2.0',
    id: `proxy-init-${Date.now()}`,
    method: 'initialize',
    params
  });
  const control = requestController(INIT_TIMEOUT_MS);
  try {
    const response = await fetch(SERVER_URL, {
      method: 'POST',
      headers: headers(),
      body,
      signal: control.signal
    });
    const sid = response.headers.get('mcp-session-id');
    if (sid) sessionId = sid;
    await consumeResponse(response, { forward: false });
    if (!response.ok || !sessionId) {
      throw new Error(`initialize failed with HTTP ${response.status}`);
    }
    const initialized = JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' });
    await post(initialized, { timeoutMs: INIT_TIMEOUT_MS, forward: false });
    return true;
  } finally {
    control.done();
  }
}

async function reinitialize() {
  if (!initializeParams) return false;
  if (!reinitPromise) {
    reinitPromise = initializeSession(initializeParams).finally(() => { reinitPromise = null; });
  }
  return reinitPromise;
}

async function handleMessage(line) {
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    sendError(null, -32700, 'Parse error');
    return;
  }
  if (!message || typeof message !== 'object' || Array.isArray(message)) {
    sendError(null, -32600, 'Invalid Request');
    return;
  }
  if (message.method === 'initialize' && message.params) initializeParams = message.params;

  const hasId = Object.prototype.hasOwnProperty.call(message, 'id');
  // Remember which session this request was sent on. Parallel tool calls can
  // lose that session at the same time; only the request that still owns the
  // current session may replace it.
  const sessionAtSend = sessionId;
  let status;
  try {
    status = await post(line);
  } catch (err) {
    if (!closing) {
      const code = err.name === 'AbortError' ? -32001 : -32603;
      sendError(message.id, code, err.name === 'AbortError'
        ? 'Upstream MCP request timed out'
        : `Upstream MCP request failed: ${err.message}`);
    }
    return;
  }

  // An idle streamable session is evicted by the server. Re-create it from the
  // original initialize params and replay this request once instead of leaving
  // a long-idle client permanently broken.
  //
  // Parallel tool calls make this path racy: several requests can lose the same
  // session at once. Only the request that still owns the current session may
  // clear it and initialize; everyone else waits for that one initialize and
  // then replays against the replacement session. Without this, N parallel
  // calls produced N fresh sessions and could exhaust MAX_STREAMABLE_SESSIONS.
  if (status === 404 && message.method !== 'initialize' && sessionAtSend) {
    if (!sessionId || sessionId === sessionAtSend) {
      if (reinitPromise) {
        try {
          await reinitPromise;
        } catch (err) {
          if (hasId) sendError(message.id, -32002, `MCP session expired and re-initialize failed: ${err.message}`);
          return;
        }
      } else {
        sessionId = '';
        try {
          await reinitialize();
        } catch (err) {
          if (hasId) sendError(message.id, -32002, `MCP session expired and re-initialize failed: ${err.message}`);
          return;
        }
      }
    }
    if (!sessionId) {
      if (hasId) sendError(message.id, -32002, 'MCP session expired and could not be re-initialized');
      return;
    }
    try {
      const retryStatus = await post(line, { forward: true });
      if (retryStatus >= 400 && hasId) {
        sendError(message.id, -32000, `Upstream MCP server returned HTTP ${retryStatus} after session re-initialize`);
      }
    } catch (err) {
      if (hasId) sendError(message.id, -32603, `Upstream retry failed: ${err.message}`);
    }
    return;
  }

  if (status >= 400 && hasId) {
    sendError(message.id, -32000, `Upstream MCP server returned HTTP ${status}`);
  }
}

async function shutdown() {
  if (closing) return;
  closing = true;
  for (const controller of controllers) controller.abort();
  if (sessionId) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 500);
    try {
      await fetch(SERVER_URL, {
        method: 'DELETE',
        headers: headers(),
        signal: controller.signal
      });
    } catch { /* best effort */ }
    clearTimeout(timer);
  }
  process.exit(0);
}

process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
process.on('unhandledRejection', reason => {
  console.error('[stdio-proxy] unhandled rejection:', reason instanceof Error ? reason.stack : reason);
});

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', line => {
  const trimmed = line.trim();
  if (!trimmed) return;
  void handleMessage(trimmed);
});
rl.on('close', () => { void shutdown(); });
