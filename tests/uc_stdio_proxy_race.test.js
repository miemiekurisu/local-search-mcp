import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';

const PROXY = fileURLToPath(new URL('../scripts/stdio_proxy.js', import.meta.url));
const TOOL_CALLS = 5;

function json(res, status, payload, sessionId) {
  const headers = { 'content-type': 'application/json' };
  if (sessionId) headers['mcp-session-id'] = sessionId;
  res.writeHead(status, headers);
  res.end(payload === undefined ? '' : JSON.stringify(payload));
}

async function readBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8');
}

test('parallel 404s re-initialize the upstream session only once and replay on it', { timeout: 20000 }, async () => {
  const state = {
    initializeCount: 0,
    initializedCount: 0,
    calls: { s1: 0, s2: 0 },
    pendingS1: [],
    s1Timer: null
  };

  const flushS1 = () => {
    const pending = state.pendingS1;
    state.pendingS1 = [];
    state.s1Timer = null;
    for (const held of pending) json(held, 404, { error: 'session not found' });
  };

  const server = http.createServer(async (req, res) => {
    if (req.method === 'DELETE') {
      res.writeHead(204).end();
      return;
    }
    const body = await readBody(req);
    let message = null;
    try { message = JSON.parse(body); } catch { /* ignore */ }

    if (message && message.method === 'initialize') {
      state.initializeCount += 1;
      const sid = 's' + state.initializeCount;
      json(res, 200, {
        jsonrpc: '2.0',
        id: message.id,
        result: { protocolVersion: '2025-06-18', capabilities: {}, serverInfo: { name: 'fake', version: '0' } }
      }, sid);
      return;
    }
    if (message && message.method === 'notifications/initialized') {
      state.initializedCount += 1;
      res.writeHead(202).end();
      return;
    }
    if (message && message.method === 'tools/call') {
      const sid = req.headers['mcp-session-id'];
      if (sid === 's1') {
        state.calls.s1 += 1;
        // Hold every 404 in a short window so the proxy really sees concurrent
        // failures instead of sequentially handled ones.
        state.pendingS1.push(res);
        if (state.s1Timer) clearTimeout(state.s1Timer);
        state.s1Timer = setTimeout(flushS1, 50);
        return;
      }
      if (sid === 's2') {
        state.calls.s2 += 1;
        json(res, 200, { jsonrpc: '2.0', id: message.id, result: { content: [{ type: 'text', text: 'ok' }] } });
        return;
      }
      json(res, 404, { error: 'session not found' });
      return;
    }
    res.writeHead(400).end();
  });

  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = server.address().port;

  const child = spawn(process.execPath, [PROXY], {
    env: {
      ...process.env,
      LOCAL_SEARCH_MCP_URL: 'http://127.0.0.1:' + port + '/mcp-stream',
      LOCAL_SEARCH_MCP_TOKEN: '',
      MCP_BEARER_TOKEN: '',
      LOCAL_SEARCH_MCP_INIT_TIMEOUT_MS: '5000',
      LOCAL_SEARCH_MCP_TIMEOUT_MS: '5000'
    },
    stdio: ['pipe', 'pipe', 'pipe']
  });

  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', chunk => { stderr += chunk; });

  const results = [];
  let resolveInitialized;
  const initialResponseSeen = new Promise(resolve => { resolveInitialized = resolve; });
  const gotAll = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('timed out; stdout=' + stdout + ' stderr=' + stderr)), 10000);
    child.stdout.on('data', chunk => {
      stdout += chunk;
      let index;
      while ((index = stdout.indexOf('\n')) !== -1) {
        const line = stdout.slice(0, index).trim();
        stdout = stdout.slice(index + 1);
        if (!line) continue;
        let parsed;
        try { parsed = JSON.parse(line); } catch { continue; }
        if (parsed.id === 1) {
          resolveInitialized();
          continue;
        }
        if (parsed.id >= 2 && parsed.id <= TOOL_CALLS + 1) {
          results.push(parsed);
          if (results.length === TOOL_CALLS) {
            clearTimeout(timer);
            resolve();
          }
        }
      }
    });
    child.once('exit', code => reject(new Error('proxy exited early (' + code + '); stderr=' + stderr)));
  });

  child.stdin.write(JSON.stringify({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'race-test', version: '0' } }
  }) + '\n');
  // Wait for the proxy to actually deliver the initialize response before
  // sending anything else. A fixed sleep races the initialize round-trip on a
  // loaded machine, which used to make the tool calls go out without a session
  // id and never exercise the re-initialize path at all.
  await Promise.race([
    initialResponseSeen,
    new Promise((resolve, reject) => setTimeout(() => reject(new Error('initialize response timeout; stderr=' + stderr)), 8000))
  ]);
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
  for (let id = 2; id <= TOOL_CALLS + 1; id += 1) {
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'search_web', arguments: {} } }) + '\n');
  }

  try {
    await gotAll;
  } finally {
    child.stdin.end();
    await Promise.race([once(child, 'exit'), new Promise(resolve => setTimeout(resolve, 2000))]);
    if (child.exitCode === null) child.kill('SIGKILL');
    await new Promise(resolve => server.close(resolve));
  }

  assert.equal(state.initializeCount, 2, 'only the initial initialize and one shared re-initialize');
  assert.equal(state.initializedCount, 2, 'client initialized plus one replayed after re-initialize');
  assert.equal(state.calls.s1, TOOL_CALLS, 'every parallel call hit the evicted session first');
  assert.equal(state.calls.s2, TOOL_CALLS, 'every call is replayed exactly once on the replacement session');
  for (const result of results) {
    assert.equal(result.error, undefined, 'unexpected proxy error: ' + JSON.stringify(result.error));
    assert.equal(result.result.content[0].text, 'ok');
  }
});
