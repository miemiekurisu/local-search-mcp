import express from 'express';
import { randomUUID } from 'node:crypto';
import { CONFIG } from './config/index.js';
import { createKernel } from './app.js';
import { VncHealth } from './browser/vncHealth.js';
import { gracefulClose } from './lifecycle.js';
import { createMcpServer } from './mcp/server.js';
import { classifyToolError } from './common/httpErrors.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { SSEServerTransport } from '@modelcontextprotocol/sdk/server/sse.js';
import { toJsonSchemaCompat } from '@modelcontextprotocol/sdk/server/zod-json-schema-compat.js';
import { isInitializeRequest } from '@modelcontextprotocol/sdk/types.js';
import { registerOpenApiRoutes } from './openapi/routes.js';
import { safeReleaseSearchResources } from './common/searchCleanup.js';

export function createApp(kernelOverride, browserPoolOverride, paperDeps = {}) {
  const kernel = kernelOverride || createKernel().kernel;
  const browserPool = kernelOverride ? null : (browserPoolOverride || null);
  const actualBrowserPool = browserPoolOverride || kernel.browserPool;
  const mcpServer = createMcpServer(kernel, actualBrowserPool, paperDeps);

  const rateLimitMap = new Map();
  // Session lifecycle counters. These make capacity bugs visible on a live
  // low-memory host: a peak above the configured cap means the reservation
  // accounting regressed, and a rising eviction count explains client 404s.
  const sessionStats = { streamablePeak: 0, ssePeak: 0, capacityRejections: 0, evictions: 0 };
  const sumSessionField = (map, field) => {
    let total = 0;
    for (const entry of map.values()) total += Number(entry?.[field]) || 0;
    return total;
  };
  const RATE_LIMIT_MAX_ENTRIES = 10000;
  const SWEEP_INTERVAL_MS = Math.max(100, Number(process.env.SWEEP_INTERVAL_MS) || 60000);
  setInterval(() => {
    const now = Date.now();
    for (const [key, entry] of rateLimitMap) {
      if (now - entry.windowStart > CONFIG.rateLimitWindowMs * 2) {
        rateLimitMap.delete(key);
      }
    }
    if (rateLimitMap.size > RATE_LIMIT_MAX_ENTRIES) {
      const entries = [...rateLimitMap.entries()].sort((a, b) => a[1].windowStart - b[1].windowStart);
      rateLimitMap.clear();
      for (const e of entries.slice(-Math.floor(RATE_LIMIT_MAX_ENTRIES / 2))) {
        rateLimitMap.set(e[0], e[1]);
      }
    }
  }, SWEEP_INTERVAL_MS).unref();

  // Stateful MCP transports are already bounded by MAX_STREAMABLE_SESSIONS /
  // MAX_SSE_TRANSPORTS, per-session in-flight tracking and the tool queues.
  // Counting them per socket IP merges every local agent (and every client
  // behind one reverse proxy) into a single 300/min bucket, so a multi-agent
  // fan-out starts returning 429 while the server itself is healthy. Keep the
  // generic limiter for the REST/JSON-RPC surface, where it is the only bound.
  const sessionTransportPaths = new Set(['/mcp-stream', '/sse', '/messages']);
  function rateLimiter(req, res, next) {
    if (sessionTransportPaths.has(req.path)) return next();
    const ip = req.ip || req.socket.remoteAddress || 'unknown';
    const now = Date.now();
    let entry = rateLimitMap.get(ip);
    if (!entry || now - entry.windowStart > CONFIG.rateLimitWindowMs) {
      entry = { windowStart: now, count: 0 };
      rateLimitMap.set(ip, entry);
    }
    entry.count++;
    const remaining = Math.max(0, CONFIG.rateLimitMaxRequests - entry.count);
    res.set('X-RateLimit-Limit', String(CONFIG.rateLimitMaxRequests));
    res.set('X-RateLimit-Remaining', String(remaining));
    if (entry.count > CONFIG.rateLimitMaxRequests) {
      const elapsed = now - entry.windowStart;
      const retryAfter = Math.ceil((CONFIG.rateLimitWindowMs - elapsed) / 1000);
      res.set('Retry-After', String(Math.max(1, retryAfter)));
      return res.status(429).json({
        ok: false,
        error: {
          code: 'RATE_LIMITED',
          message: `Too many requests. Retry after ${Math.max(1, retryAfter)}s.`
        }
      });
    }
    next();
  }

  function authMiddleware(req, res, next) {
    if (!CONFIG.mcpBearerToken) {
      return next();
    }
    const auth = req.headers.authorization || '';
    if (!auth.startsWith('Bearer ') || auth.slice(7) !== CONFIG.mcpBearerToken) {
      return res.status(401).json({
        ok: false,
        error: { code: 'UNAUTHORIZED', message: 'Invalid or missing Bearer token' }
      });
    }
    next();
  }

  const app = express();
  // Default 0 = do not trust X-Forwarded-For. Prevents spoofing the rate-limit
  // key via the header. Set TRUST_PROXY=N only behind N trusted reverse proxies.
  app.set('trust proxy', CONFIG.trustProxyHops);
  // /health is the container healthcheck. It used to answer as soon as this process was
  // alive, which is exactly when a dead x11vnc went unnoticed: the noVNC page is served by
  // websockify and opens fine with nothing behind it. A VNC that is configured and not
  // listening now reports ok:false with 503, so the container goes unhealthy instead of
  // lying. VncHealth dials both ports in parallel, cached and time-bounded, because an
  // endpoint this important must never stall behind a connect. It is registered above the
  // rate limiter on purpose: a 429 here would read as a dead container to anything
  // watching, and a check that performs no work gains nothing from being throttled.
  const vncHealth = new VncHealth();
  app.get('/health', async (req, res) => {
    let vnc;
    try {
      vnc = await vncHealth.status();
    } catch {
      // A probe that could not run is not evidence that VNC is down.
      vnc = { configured: true, ok: true, reason: 'probe_failed' };
    }
    let pagePool = null;
    try {
      pagePool = typeof actualBrowserPool?.pageQueueStatus === 'function'
        ? actualBrowserPool.pageQueueStatus()
        : null;
    } catch {
      // Health must stay bounded and answer even while the pool is being closed.
      pagePool = { error: 'pool_status_failed' };
    }
    let memory = null;
    try {
      memory = kernel.memoryGuard?.status?.() || null;
    } catch {
      memory = { error: 'memory_status_failed' };
    }
    let cache = null;
    try {
      cache = kernel.requestCache?.snapshot?.() || null;
    } catch {
      cache = { error: 'cache_status_failed' };
    }
    let fetchQueue = null;
    try {
      fetchQueue = typeof kernel.fetcher?.queueStatus === 'function'
        ? kernel.fetcher.queueStatus()
        : null;
    } catch {
      fetchQueue = { error: 'fetch_queue_status_failed' };
    }
    const ok = Boolean(vnc.ok);
    res.setHeader('x-local-search-ok', ok ? 'true' : 'false');
    res.setHeader('cache-control', 'no-store');
    res.status(ok ? 200 : 503).json({
      ok,
      vnc,
      page_pool: pagePool,
      fetch_queue: fetchQueue,
      memory,
      cache,
      sessions: {
        streamable: streamableSessions.size,
        sse: sseTransports.size,
        streamable_inflight: sumSessionField(streamableSessions, 'inFlight'),
        streamable_open_streams: sumSessionField(streamableSessions, 'openStreams'),
        sse_inflight: sumSessionField(sseTransports, 'inFlight'),
        sse_open_streams: sumSessionField(sseTransports, 'openStreams'),
        streamable_limit: MAX_STREAMABLE_SESSIONS,
        sse_limit: MAX_SSE_TRANSPORTS,
        streamable_peak: sessionStats.streamablePeak,
        sse_peak: sessionStats.ssePeak,
        streamable_reservations: streamableReservations,
        sse_reservations: sseReservations,
        capacity_rejections: sessionStats.capacityRejections,
        evictions: sessionStats.evictions,
        capacity_eviction_min_idle_ms: SESSION_EVICTION_MIN_IDLE_MS
      }
    });
  });

  app.use(express.json({ limit: '2mb' }));
  app.use(rateLimiter);

  app.use(authMiddleware);

  function redactBrowserSession(obj) {
    if (!obj || typeof obj !== 'object') return obj;
    const { cdp_url, state_path, visible_browser_profile_dir, ...rest } = obj;
    return rest;
  }

  function redactErrorDetails(details) {
    if (!details || typeof details !== 'object') return details;
    const redacted = { ...details };
    if (redacted.browser_session) {
      redacted.browser_session = redactBrowserSession(redacted.browser_session);
    }
    return redacted;
  }

  // Cancellation for the expensive routes. An agent that times out or dies used
  // to leave the whole search running: the engines kept queueing for a browser
  // page slot that nobody was waiting for, which is what starves a host with one
  // or two slots. The MCP path already honours the client signal; this gives the
  // plain HTTP endpoints the same behaviour.
  function asyncRoute(fn, { cancellable = false } = {}) {
    return async (req, res) => {
      let args = req.body || req.query || {};
      let onClose = null;
      // Whether the caller hung up *before* we finished answering. Node
      // auto-destroys an IncomingMessage as soon as its body has been read, so
      // req.destroyed is true for every async handler and says nothing about the
      // client; swallowing errors on that would leave callers waiting for a
      // response that never comes. The 'close' event alone is not enough either
      // because it also fires after a normal end().
      let clientGone = false;
      if (cancellable) {
        const controller = new AbortController();
        onClose = () => {
          // 'close' also fires after a normal response — only an early one means
          // the caller stopped caring.
          if (!res.writableEnded) {
            clientGone = true;
            controller.abort('HTTP client disconnected');
          }
        };
        res.on('close', onClose);
        args = { ...args, signal: controller.signal };
      }
      try {
        const result = await fn(args);
        res.json({ ok: true, result });
      } catch (err) {
        // Nothing to report when the caller already hung up.
        if (clientGone || res.writableEnded || res.headersSent) return;
        const errorObject = err && typeof err === 'object' ? err : {};
        const { code, transient, status } = classifyToolError(err);
        if (transient) res.set('Retry-After', '5');
        res.status(status).json({
          ok: false,
          error: {
            code,
            message: errorObject.message || String(err),
            engine: errorObject.engine,
            details: redactErrorDetails(errorObject.details),
            stack: process.env.NODE_ENV === 'production' ? undefined : errorObject.stack
          }
        });
      } finally {
        if (onClose) res.removeListener('close', onClose);
      }
    };
  }

  app.get('/engine_status', asyncRoute(async () => kernel.engineStatus()));
  app.get('/browser_sessions', asyncRoute(async () => kernel.browserSessions()));
  app.post('/browser_sessions/open', asyncRoute(args => kernel.openBrowserSession(args)));
  app.post('/browser_sessions/save', asyncRoute(args => kernel.saveBrowserSession(args)));
  // Search routes release only after the kernel call settles. The MCP wrapper
  // already did this; leaving the REST path without it kept a non-CDP search
  // context (and its browser process) alive until the next request.
  const withSearchCleanup = (fn) => async (args) => {
    try {
      return await fn(args);
    } finally {
      await safeReleaseSearchResources(actualBrowserPool, kernel?.engines, args?.engines);
    }
  };
  app.post('/search', asyncRoute(withSearchCleanup(args => kernel.searchWeb(args)), { cancellable: true }));
  app.post('/fetch_page', asyncRoute(args => kernel.fetchPage(args), { cancellable: true }));
  app.post('/search_and_fetch', asyncRoute(withSearchCleanup(args => kernel.searchAndFetch(args)), { cancellable: true }));
  app.post('/research_problem', asyncRoute(withSearchCleanup(args => kernel.researchProblem(args)), { cancellable: true }));
  app.post('/artifact', asyncRoute(args => kernel.getArtifact(args)));

  registerOpenApiRoutes(app, kernel, actualBrowserPool);

  // MCP over HTTP — custom JSON-RPC endpoint
  app.post('/mcp', async (req, res) => {
    // This endpoint calls the kernel directly instead of going through the MCP
    // server wrapper, so it needs cancellation of its own: a client that drops a
    // JSON-RPC connection used to leave a full search (and, for research_problem,
    // up to six of them plus their page fetches) running against the browser pool.
    const requestCancel = new AbortController();
    let clientGone = false;
    res.once('close', () => {
      if (!res.writableEnded) {
        clientGone = true;
        requestCancel.abort('MCP HTTP client disconnected');
      }
    });
    try {
      const message = req.body;
      if (!message || !message.jsonrpc || !message.method) {
        return res.status(400).json({ jsonrpc: '2.0', error: { code: -32600, message: 'Invalid Request' }, id: null });
      }

      if (message.method === 'initialize') {
        return res.json({
          jsonrpc: '2.0',
          id: message.id,
          result: {
            protocolVersion: '2024-11-05',
            capabilities: {
              tools: { listChanged: true },
              resources: { listChanged: true },
              prompts: {}
            },
            serverInfo: { name: 'local-search-mcp', version: '0.1.0' },
            instructions: [
              'This server provides core tools for web search, weather, time, and evidence gathering, plus optional paper tools when enabled.',
              'Quick start: use search_web to search DuckDuckGo + Wikipedia (no login needed).',
              'Add "google", "bing", "chatgpt", or "deepseek" to engines[] for browser-based search.',
              'DeepSeek returns full answer + DeepThink reasoning chain (reasoning field) and can self-verify when DEEPSEEK_VERIFY is on.',
              'Use get_weather to get weather forecast for any location.',
              'Use get_time to get current time with timezone support.'
            ].join('\n')
          }
        });
      }

      if (message.method === 'tools/list') {
        const tools = [];
        for (const [toolName, tool] of Object.entries(mcpServer.getToolRegistry())) {
          if (!tool.enabled) continue;
          let inputSchema = { type: 'object', properties: {} };
          if (tool.inputSchema) {
            try {
              inputSchema = toJsonSchemaCompat(tool.inputSchema, { strictUnions: true, pipeStrategy: 'input' });
            } catch (err) {
              console.error(`[mcp-http] schema conversion failed for ${toolName}:`, err.message);
            }
          }
          tools.push({
            name: toolName,
            title: tool.title,
            description: tool.description,
            inputSchema,
            ...(tool.annotations ? { annotations: tool.annotations } : {})
          });
        }
        return res.json({ jsonrpc: '2.0', id: message.id, result: { tools } });
      }

      if (message.method === 'tools/call') {
        const { name, arguments: args } = message.params || {};
        const tool = mcpServer.getToolRegistry()[name];
        if (!tool || !tool.enabled) {
          return res.json({
            jsonrpc: '2.0',
            id: message.id,
            error: { code: -32601, message: `Method not found: ${name}` }
          });
        }
        let toolArgs = args ?? {};
        if (tool.inputSchema && typeof tool.inputSchema.safeParseAsync === 'function') {
          const parsed = await tool.inputSchema.safeParseAsync(toolArgs);
          if (!parsed.success) {
            return res.json({
              jsonrpc: '2.0',
              id: message.id,
              error: { code: -32602, message: `Invalid params: ${parsed.error.message}` }
            });
          }
          toolArgs = parsed.data;
        }
        const result = await tool.handler(toolArgs, { signal: requestCancel.signal });
        return res.json({ jsonrpc: '2.0', id: message.id, result });
      }

      if (message.method === 'resources/list') {
        return res.json({ jsonrpc: '2.0', id: message.id, result: { resources: [] } });
      }

      return res.json({
        jsonrpc: '2.0',
        id: message.id,
        error: { code: -32601, message: `Method not found: ${message.method}` }
      });
    } catch (err) {
      if (clientGone || res.writableEnded || res.headersSent) {
        // The caller hung up; the rejection is our own cancellation. A full stack
        // dump here would be the same log noise this endpoint already produced.
        console.log(`[mcp-http] request cancelled (${err.code || err.message})`);
        return;
      }
      console.error('[mcp-http] error:', err);
      res.status(500).json({
        jsonrpc: '2.0',
        id: req.body?.id ?? null,
        error: { code: -32603, message: err.message || 'Internal error' }
      });
    }
  });

  // Streamable HTTP transport (MCP spec 2025-11-25)
  // Each session gets its own transport + McpServer, registered by onsessioninitialized.
  // This follows the SDK's simpleStreamableHttp.js pattern to support multiple clients
  // (e.g. ChatBox uses StreamableHTTPClientTransport with SSE fallback).
  // Low-memory default: every session owns an McpServer + transport. The old
  // 500 default let a reconnecting client base grow to hundreds of live
  // handlers on a 3.7 GB host before anything was evicted.
  const MAX_STREAMABLE_SESSIONS = Math.max(1, Number(process.env.MAX_STREAMABLE_SESSIONS) || 16);
  // Reserve initialize slots before the first await; see capacity check below.
  let streamableReservations = 0;
  // Idle timeout, not a session lifetime. The sweep used to compare against
  // createdAt, so a healthy client was dropped exactly one hour after connect no
  // matter how actively it searched — each drop cost a fresh McpServer + transport
  // handshake on a device that can barely afford one (the paired
  // "evicting stale session" / "session initialized" lines in the logs).
  const SESSION_IDLE_TTL_MS = Math.max(60000, Number(process.env.SESSION_IDLE_TTL_MS) || 300000);
  // A newly initialized Streamable HTTP client may not open the optional GET
  // notification stream immediately. Treating openStreams === 0 as disconnected
  // made a burst of 20 initializes evict four sessions that had just been created,
  // so their next POST received 404 "Session not found". Capacity pressure may
  // only reclaim sessions that have been idle for a meaningful interval.
  const configuredEvictionMinIdleMs = Number(process.env.SESSION_EVICTION_MIN_IDLE_MS);
  const SESSION_EVICTION_MIN_IDLE_MS = Number.isFinite(configuredEvictionMinIdleMs) && configuredEvictionMinIdleMs >= 0
    ? Math.min(SESSION_IDLE_TTL_MS, Math.floor(configuredEvictionMinIdleMs))
    : Math.min(SESSION_IDLE_TTL_MS, 30000);
  // Entries created by older code paths (and by tests) only carry createdAt.
  const idleMs = (entry, now) => now - (entry.lastActivityAt || entry.createdAt || now);
  const touchSession = (entry) => { entry.lastActivityAt = Date.now(); };
  // Closing a session must retire its McpServer as well as its transport. A
  // transport-only close leaves the MCP protocol/dispatcher alive, so every
  // evicted client used to leak server objects and their handlers.
  const closeSessionEntry = (entry) => {
    if (!entry || entry.closed) return;
    entry.closed = true;
    // A close() implementation may throw synchronously (or return undefined).
    // Calling .catch on that result used to abort the whole sweep timer, so one
    // bad session stopped every later eviction and leaked the rest.
    const attemptClose = (target) => {
      if (!target || typeof target.close !== 'function') return;
      try {
        const result = target.close();
        if (result && typeof result.catch === 'function') result.catch(() => {});
      } catch (err) {
        console.error('[mcp-http] session close failed:', err?.message || err);
      }
    };
    // McpServer.close() closes the protocol and normally its transport. Try the
    // transport too when present so a half-connected server cannot leave it open.
    attemptClose(entry.server);
    attemptClose(entry.transport);
  };
  // inFlight > 0 means a tool call is still running on that session. Evicting
  // it would abort work the client is still waiting on, so capacity pressure
  // may only reclaim idle sessions.
  const pickLeastActiveSession = (map, {
    idleOnly = false,
    preferDisconnected = false,
    minIdleMs = 0
  } = {}) => {
    let victim = null;
    const now = Date.now();
    for (const [sid, entry] of map) {
      if (idleOnly && (entry.inFlight || 0) > 0) continue;
      const idle = idleMs(entry, now);
      if (minIdleMs > 0 && idle < minIdleMs) continue;
      // A session with no open GET/SSE stream is either disconnected or already
      // abandoned. Only consider it after the minimum idle interval, otherwise a
      // freshly initialized client that has not opened its GET stream yet is a
      // false positive.
      const disconnected = (entry.openStreams || 0) === 0;
      const at = entry.lastActivityAt || entry.createdAt || 0;
      if (!victim
          || (preferDisconnected && disconnected && !victim.disconnected)
          || (disconnected === victim.disconnected && at < victim.at)) {
        victim = { sid, entry, at, disconnected };
      }
    }
    return victim;
  };
  const STREAMABLE_SWEEP_INTERVAL_MS = Math.max(100, Number(process.env.SWEEP_INTERVAL_MS) || 60000);
  const streamableSessions = new Map();
  setInterval(() => {
    const now = Date.now();
    for (const [sid, entry] of streamableSessions) {
      // An open GET stream means the client is still connected; a silent but
      // live session is not stale. A crashed client's stream closes, which lets
      // this sweep reclaim the session after the idle TTL.
      if ((entry.inFlight || 0) > 0 || (entry.openStreams || 0) > 0) continue;
      if (idleMs(entry, now) > SESSION_IDLE_TTL_MS) {
        console.log(`[mcp-stream] evicting stale session: ${sid}`);
        streamableSessions.delete(sid);
        closeSessionEntry(entry);
      }
    }
  }, STREAMABLE_SWEEP_INTERVAL_MS).unref();
  app.all('/mcp-stream', async (req, res) => {
    let activeEntry = null;
    let createdEntry = null;
    let streamEntry = null;
    let streamFailed = false;
    let releaseStreamableReservation = null;
    let transport;
    try {
      const sessionId = req.headers['mcp-session-id'];
      if (sessionId && streamableSessions.has(sessionId)) {
        const entry = streamableSessions.get(sessionId);
        touchSession(entry);
        // Only JSON-RPC POSTs are work. The SDK opens a long-lived GET stream
        // for server notifications; counting that as in-flight made every
        // healthy session look busy forever, so idle eviction and the stale
        // sweep could never reclaim anything.
        if (req.method === 'POST') {
          entry.inFlight = (entry.inFlight || 0) + 1;
          activeEntry = entry;
        } else if (req.method === 'GET') {
          entry.openStreams = (entry.openStreams || 0) + 1;
          let released = false;
          const releaseStream = () => {
            if (released) return;
            released = true;
            entry.openStreams = Math.max(0, (entry.openStreams || 0) - 1);
          };
          res.once('close', releaseStream);
          streamEntry = { release: releaseStream };
        }
        transport = entry.transport;
      } else if (!sessionId && req.method === 'POST' && isInitializeRequest(req.body)) {
        if (streamableSessions.size + streamableReservations >= MAX_STREAMABLE_SESSIONS) {
          const victim = pickLeastActiveSession(streamableSessions, {
            idleOnly: true,
            preferDisconnected: true,
            minIdleMs: SESSION_EVICTION_MIN_IDLE_MS
          });
          if (victim) {
            console.log(`[mcp-stream] evicting least-active session: ${victim.sid}`);
            sessionStats.evictions += 1;
            streamableSessions.delete(victim.sid);
            closeSessionEntry(victim.entry);
          } else {
            // Every session is mid-call. Rejecting immediately is the only
            // bounded option: killing a running tool call, or queueing an
            // unbounded number of new sessions, both turn overload into a
            // hang on a 3.7 GB host.
            sessionStats.capacityRejections += 1;
            res.set('Retry-After', '5').status(503).json({
              jsonrpc: '2.0',
              error: { code: -32000, message: 'Too many active MCP sessions; retry later' },
              id: null
            });
            return;
          }
        }
        // Reserve the slot before the first await. Without this, concurrent
        // initializes all observe the same pre-insert size and overshoot the cap.
        streamableReservations += 1;
        let reserved = true;
        releaseStreamableReservation = () => {
          if (!reserved) return;
          reserved = false;
          streamableReservations = Math.max(0, streamableReservations - 1);
        };
        let server;
        try {
          transport = new StreamableHTTPServerTransport({
            sessionIdGenerator: () => randomUUID(),
            onsessioninitialized: (sid) => {
              console.log(`[mcp-stream] session initialized: ${sid}`);
              // The session is now visible in the map, so the reservation can
              // be returned without ever exposing a slot below the real usage.
              const entry = {
                transport,
                server,
                createdAt: Date.now(),
                lastActivityAt: Date.now(),
                inFlight: 1,
                openStreams: 0
              };
              streamableSessions.set(sid, entry);
              sessionStats.streamablePeak = Math.max(sessionStats.streamablePeak, streamableSessions.size);
              activeEntry = entry;
              createdEntry = entry;
              releaseStreamableReservation?.();
            }
          });
          transport.onclose = () => {
            const sid = transport.sessionId;
            const entry = sid ? streamableSessions.get(sid) : null;
            if (sid && entry) {
              console.log(`[mcp-stream] session closed: ${sid}`);
              streamableSessions.delete(sid);
              closeSessionEntry(entry);
            }
          };
          server = createMcpServer(kernel, actualBrowserPool, paperDeps);
          await server.connect(transport);
        } catch (err) {
          // connect() can fail before onsessioninitialized. Close whatever was
          // created and return the reserved slot; otherwise one malformed
          // initialize permanently consumes capacity.
          releaseStreamableReservation?.();
          closeSessionEntry({ transport, server });
          throw err;
        }
      } else if (sessionId) {
        // MCP stateful transports must report an unknown/expired session as 404.
        // stdio_proxy relies on this exact status to re-initialize and replay the
        // request; returning 400 left long-idle clients permanently broken.
        res.status(404).json({
          jsonrpc: '2.0',
          error: { code: -32001, message: 'Session not found' },
          id: null
        });
        return;
      } else {
        res.status(400).json({
          jsonrpc: '2.0',
          error: { code: -32000, message: 'Bad Request: Mcp-Session-Id header is required' },
          id: null
        });
        return;
      }
      await transport.handleRequest(req, res, req.body);
    } catch (err) {
      streamFailed = true;
      console.error('[mcp-stream] error:', err);
      // A session whose initialize response never reached the client is
      // unusable. Retire it here instead of waiting for the idle TTL.
      if (createdEntry && !res.headersSent) {
        const sid = transport?.sessionId;
        if (sid && streamableSessions.get(sid) === createdEntry) streamableSessions.delete(sid);
        closeSessionEntry(createdEntry);
        activeEntry = null;
        createdEntry = null;
      }
      if (!res.headersSent) {
        res.status(500).json({
          jsonrpc: '2.0',
          error: { code: -32603, message: 'Internal server error' },
          id: null
        });
      }
    } finally {
      if (activeEntry) {
        activeEntry.inFlight = Math.max(0, (activeEntry.inFlight || 0) - 1);
        // Idle time must be measured from when the request finished, not when it
        // started. A 60s tool call used to leave the session already past
        // SESSION_EVICTION_MIN_IDLE_MS the moment it completed, so a new
        // initialize could evict a client that had just received its result.
        touchSession(activeEntry);
      }
      // The SDK's Node adapter normally awaits the live SSE body, but that is an
      // implementation detail, not a contract. Keep the stream counted until the
      // response is actually finished or destroyed; otherwise a GET stream that
      // outlives handleRequest() would be treated as disconnected and reclaimed.
      if (streamEntry && (streamFailed || res.writableEnded || res.destroyed)) streamEntry.release();
      releaseStreamableReservation?.();
    }
  });

  // SSE transport for remote MCP clients (opencode uses SSE for "type": "remote")
  // Each SSE connection needs its own McpServer (SDK Protocol only supports one transport per instance)
  // plus a serialized send() to prevent SSE write interleaving under concurrency.
  const MAX_SSE_TRANSPORTS = Math.max(1, Number(process.env.MAX_SSE_TRANSPORTS) || 16);
  let sseReservations = 0;
  const sseTransports = new Map();
  setInterval(() => {
    const now = Date.now();
    for (const [sid, entry] of sseTransports) {
      if ((entry.inFlight || 0) > 0 || (entry.openStreams || 0) > 0) continue;
      if (idleMs(entry, now) > SESSION_IDLE_TTL_MS) {
        console.log(`[sse] evicting stale session: ${sid}`);
        sseTransports.delete(sid);
        closeSessionEntry(entry);
      }
    }
  }, SWEEP_INTERVAL_MS).unref();

  app.get('/sse', async (req, res) => {
    let transport;
    let server;
    let entry = null;
    let reserved = false;
    try {
      if (sseTransports.size + sseReservations >= MAX_SSE_TRANSPORTS) {
        const victim = pickLeastActiveSession(sseTransports, {
          idleOnly: true,
          preferDisconnected: true,
          minIdleMs: SESSION_EVICTION_MIN_IDLE_MS
        });
        if (victim) {
          console.log(`[sse] evicting least-active transport: ${victim.sid}`);
            sessionStats.evictions += 1;
          sseTransports.delete(victim.sid);
          closeSessionEntry(victim.entry);
        } else {
            sessionStats.capacityRejections += 1;
          res.set('Retry-After', '5').status(503).end('Too many active SSE transports; retry later');
          return;
        }
      }
      // Reserve before server.connect(), for the same reason as the streamable
      // transport: concurrent GETs must not all pass the pre-insert size check.
      sseReservations += 1;
      reserved = true;
      transport = new SSEServerTransport('/messages', res);

      // Serialize send() to prevent SSE write interleaving from concurrent tool handlers.
      // Add a timeout guard so a stalled connection doesn't freeze the queue forever.
      let sendQueue = Promise.resolve();
      const origSend = transport.send.bind(transport);
      transport.send = (message) => {
        const task = sendQueue.then(() => {
          // The guard timer must be cleared when the write wins the race, otherwise a
          // healthy SSE stream leaves a 10s timer (and its closure) on the event loop
          // per message.
          let timer;
          const timeout = new Promise((_, reject) => {
            timer = setTimeout(() => reject(new Error('send timeout')), 10000);
            if (timer.unref) timer.unref();
          });
          return Promise.race([origSend(message), timeout]).finally(() => clearTimeout(timer));
        });
        sendQueue = task.catch(() => {});
        return task;
      };

      server = createMcpServer(kernel, actualBrowserPool, paperDeps);
      entry = {
        transport,
        server,
        createdAt: Date.now(),
        lastActivityAt: Date.now(),
        inFlight: 0,
        openStreams: 1
      };
      // Install the close hook before connect(). start() installs its own
      // response close handler, and a client can vanish between connect()
      // returning and a listener registered afterwards -- that race used to
      // leave an orphan transport in the map until the process restarted.
      transport.onclose = () => {
        const sid = transport.sessionId;
        if (sseTransports.get(sid) === entry) sseTransports.delete(sid);
        closeSessionEntry(entry);
      };
      await server.connect(transport);
      if (entry.closed || res.destroyed || res.writableEnded) {
        throw new Error('SSE client disconnected during setup');
      }
      sseTransports.set(transport.sessionId, entry);
      sessionStats.ssePeak = Math.max(sessionStats.ssePeak, sseTransports.size);
      sseReservations = Math.max(0, sseReservations - 1);
      reserved = false;
    } catch (err) {
      if (reserved) {
        sseReservations = Math.max(0, sseReservations - 1);
        reserved = false;
      }
      closeSessionEntry(entry || { transport, server });
      console.error('[sse] connection error:', err);
      if (!res.headersSent) {
        res.status(500).end('Internal error');
      }
    }
  });

  app.post('/messages', async (req, res) => {
    const sessionId = req.query.sessionId;
    const entry = sseTransports.get(sessionId);
    if (!entry) {
      return res.status(404).end('Session not found');
    }
    entry.inFlight = (entry.inFlight || 0) + 1;
    touchSession(entry);
    try {
      await entry.transport.handlePostMessage(req, res, req.body);
    } catch (err) {
      console.error('[sse] handlePostMessage error:', err.message);
      if (!res.headersSent) {
        res.status(500).end('Internal error');
      }
    } finally {
      entry.inFlight = Math.max(0, (entry.inFlight || 0) - 1);
    }
  });

  return { app, kernel, browserPool: actualBrowserPool, mcpServer, sseTransports, streamableSessions, sessionStats, rateLimitMap };
}

// ── Top-level entry point (when run directly, not imported) ──
if (process.argv[1] && (
  process.argv[1] === import.meta.filename ||
  process.argv[1].replace(/\\/g, '/').endsWith('/src/http_server.js')
)) {
  const created = createKernel();
  const { kernel, browserPool } = created;
  const { app } = createApp(kernel, undefined, {
    paperKernel: created.paperKernel,
    paperContentKernel: created.paperContentKernel,
    paperCacheStore: created.paperCacheStore,
    paperCacheCleanup: created.paperCacheCleanup
  });
  const server = app.listen(CONFIG.port, '0.0.0.0', () => {
    /* c8 ignore start -- entrypoint listener body runs only in the spawned child process;
       Windows test hosts cannot deliver graceful signals to a child. */
    server.maxConnections = CONFIG.serverMaxConnections;
    console.log(`[local-search-mcp] HTTP server listening on :${CONFIG.port}`);
    console.log(`[local-search-mcp] MCP JSON-RPC endpoint: http://localhost:${CONFIG.port}/mcp`);
    console.log(`[local-search-mcp] MCP Streamable HTTP endpoint: http://localhost:${CONFIG.port}/mcp-stream`);
    console.log(`[local-search-mcp] MCP SSE transport endpoint: http://localhost:${CONFIG.port}/sse`);
    /* c8 ignore stop */
  });

  async function shutdown() {
    /* c8 ignore start -- reached only via SIGTERM/SIGINT, undeliverable to children on Windows */
    console.log('[local-search-mcp] shutting down');
    await gracefulClose({ kernel, browserPool, server, paperCacheStore: created.paperCacheStore, exit: () => process.exit(0) });
  }
  /* c8 ignore stop */
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}
