import express from 'express';
import { randomUUID } from 'node:crypto';
import { CONFIG } from './config/index.js';
import { createKernel } from './app.js';
import { VncHealth } from './browser/vncHealth.js';
import { gracefulClose } from './lifecycle.js';
import { createMcpServer } from './mcp/server.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { SSEServerTransport } from '@modelcontextprotocol/sdk/server/sse.js';
import { isInitializeRequest } from '@modelcontextprotocol/sdk/types.js';
import { registerOpenApiRoutes } from './openapi/routes.js';

export function createApp(kernelOverride, browserPoolOverride) {
  const kernel = kernelOverride || createKernel().kernel;
  const browserPool = kernelOverride ? null : (browserPoolOverride || null);
  const actualBrowserPool = browserPoolOverride || kernel.browserPool;
  const mcpServer = createMcpServer(kernel, actualBrowserPool);

  const rateLimitMap = new Map();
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

  function rateLimiter(req, res, next) {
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
    const ok = Boolean(vnc.ok);
    res.setHeader('x-local-search-ok', ok ? 'true' : 'false');
    res.setHeader('cache-control', 'no-store');
    res.status(ok ? 200 : 503).json({ ok, vnc, page_pool: pagePool });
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
        res.status(500).json({
          ok: false,
          error: {
            code: errorObject.code || 'ERROR',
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
  app.post('/search', asyncRoute(args => kernel.searchWeb(args), { cancellable: true }));
  app.post('/fetch_page', asyncRoute(args => kernel.fetchPage(args), { cancellable: true }));
  app.post('/search_and_fetch', asyncRoute(args => kernel.searchAndFetch(args), { cancellable: true }));
  app.post('/research_problem', asyncRoute(args => kernel.researchProblem(args), { cancellable: true }));
  app.post('/artifact', asyncRoute(args => kernel.getArtifact(args)));

  registerOpenApiRoutes(app, kernel);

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
              'This server provides 8 tools for web search, weather, time, and evidence gathering.',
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
        const tools = [
          {
            name: 'search_web',
            description: 'Search DuckDuckGo, Wikipedia, or browser engines. Returns up to 20 search results. To use Google/Bing/ChatGPT/DeepSeek, specify them in engines[] explicitly — Google/Bing/ChatGPT need prior login via noVNC (http://localhost:6082); DeepSeek needs a logged-in chat.deepseek.com session. DeepSeek results include the full answer (snippet), the DeepThink reasoning chain (reasoning), and optional self-verification.',
            inputSchema: {
              type: 'object',
              properties: {
                query: { type: 'string', description: 'Search query' },
                limit: { type: 'integer', minimum: 1, maximum: 20, description: 'Max results (default: 10)' },
                engines: { type: 'array', items: { type: 'string' }, description: 'Engines: default uses DuckDuckGo + Wikipedia. Add "google", "bing", "chatgpt", or "deepseek".' },
                proxy_profile: { type: 'string', description: 'Proxy profile name' }
              },
              required: ['query']
            }
          },
          {
            name: 'fetch_page',
            description: 'Fetch a URL and return extracted plain text. Falls back to Playwright browser if HTTP fetch fails.',
            inputSchema: {
              type: 'object',
              properties: {
                url: { type: 'string', description: 'URL to fetch' },
                mode: { type: 'string', enum: ['auto', 'http', 'browser'], description: 'Fetch mode' },
                proxy_profile: { type: 'string', description: 'Proxy profile name' },
                max_chars: { type: 'integer', minimum: 1000, maximum: 100000, description: 'Max characters' }
              },
              required: ['url']
            }
          },
          {
            name: 'search_and_fetch',
            description: 'Search the web and fetch the top result pages sequentially.',
            inputSchema: {
              type: 'object',
              properties: {
                query: { type: 'string', description: 'Search query' },
                limit: { type: 'integer', minimum: 1, maximum: 20 },
                fetch_top_k: { type: 'integer', minimum: 1, maximum: 20 },
                max_chars_total: { type: 'integer', minimum: 2000, maximum: 200000 },
                proxy_profile: { type: 'string' }
              },
              required: ['query']
            }
          },
          {
            name: 'research_problem',
            description: 'Generate query families from a problem signature, search multiple engines, fetch evidence pages, and return structured evidence candidates.',
            inputSchema: {
              type: 'object',
              properties: {
                problem_signature: {
                  type: 'object',
                  properties: {
                    task: { type: 'string' },
                    symptom: { type: 'string' },
                    error_message: { type: 'string' },
                    environment: {},
                    constraints: { type: 'array', items: { type: 'string' } }
                  }
                },
                budget: {
                  type: 'object',
                  properties: {
                    max_queries: { type: 'integer', minimum: 1, maximum: 6 },
                    max_results_per_query: { type: 'integer', minimum: 1, maximum: 20 },
                    max_pages: { type: 'integer', minimum: 1, maximum: 20 },
                    max_chars_total: { type: 'integer', minimum: 2000, maximum: 200000 }
                  }
                },
                source_policy: {
                  type: 'object',
                  properties: {
                    prefer: { type: 'array', items: { type: 'string' } },
                    proxy_profile: { type: 'string' }
                  }
                }
              },
              required: ['problem_signature']
            }
          },
          {
            name: 'get_artifact',
            description: 'Read a stored artifact in bounded chunks.',
            inputSchema: {
              type: 'object',
              properties: {
                artifact_ref: { type: 'string', description: 'Artifact reference (e.g. artifact://search/search_xxx.txt)' },
                offset: { type: 'integer', minimum: 0 },
                limit: { type: 'integer', minimum: 1, maximum: 100000 }
              },
              required: ['artifact_ref']
            }
          },
          {
            name: 'engine_status',
            description: 'Return available search engines, proxy profiles, browser session status, and rate limits.',
            inputSchema: { type: 'object', properties: {} }
          },
          {
            name: 'get_time',
            description: 'Get current time and date. Supports timezone queries like "Beijing", "Tokyo", "UTC", "New York", "London". Default timezone from TIMEZONE env var.',
            inputSchema: {
              type: 'object',
              properties: {
                query: { type: 'string', description: 'Timezone hint: "UTC", "Beijing", "Tokyo", "New York", "London", etc.' }
              }
            }
          },
          {
            name: 'get_weather',
            description: 'Get current conditions and 7-day forecast for a location (Open-Meteo, free, no key). Input: pass the full place name directly as one string, e.g. Chinese "北京", "上海三林", "成都武侯区", "三林镇"; English "Beijing", "London, UK"; or coordinates "51.51, -0.13". IMPORTANT for Chinese: a "city+sub-area" like "上海三林" is passed as one string — the tool auto-resolves to the sub-area (三林镇); do NOT split it into province/city/district hierarchy. Chinese names are romanized/OSM-resolved internally. When a name matches multiple same-named places, the tool returns a numbered list with coordinates — then you MUST re-call get_weather with the chosen entry\'s coordinates (e.g. "31.23, 121.47") or a more specific name; do not stop at the list. Examples: "北京" → direct; "上海三林" → 三林镇; "51.51, -0.13" → coordinates.',
            inputSchema: {
              type: 'object',
              properties: {
                location: { type: 'string', description: 'Location: full place name or coordinates ("lat, lon"). Chinese "city+sub-area" like "上海三林" is fine as one string (auto-resolved). If a previous call returned a numbered location list, re-call with the chosen coordinates or a more specific name.' }
              },
              required: ['location']
            }
          }
        ];
        return res.json({ jsonrpc: '2.0', id: message.id, result: { tools } });
      }

      if (message.method === 'tools/call') {
        const { name, arguments: args } = message.params || {};
        let result;

        switch (name) {
          case 'search_web': {
            const r = await kernel.searchWeb({ ...(args || {}), signal: requestCancel.signal });
            result = { content: [{ type: 'text', text: JSON.stringify(r, null, 2) }] };
            break;
          }
          case 'fetch_page': {
            const r = await kernel.fetchPage({ ...(args || {}), signal: requestCancel.signal });
            result = { content: [{ type: 'text', text: JSON.stringify(r, null, 2) }] };
            break;
          }
          case 'search_and_fetch': {
            const r = await kernel.searchAndFetch({ ...(args || {}), signal: requestCancel.signal });
            result = { content: [{ type: 'text', text: JSON.stringify(r, null, 2) }] };
            break;
          }
          case 'research_problem': {
            const r = await kernel.researchProblem({ ...(args || {}), signal: requestCancel.signal });
            result = { content: [{ type: 'text', text: JSON.stringify(r, null, 2) }] };
            break;
          }
          case 'get_artifact': {
            const r = kernel.getArtifact(args || {});
            result = { content: [{ type: 'text', text: JSON.stringify(r, null, 2) }] };
            break;
          }
          case 'engine_status': {
            const r = await kernel.engineStatus();
            result = { content: [{ type: 'text', text: JSON.stringify(r, null, 2) }] };
            break;
          }
          case 'get_time': {
            const { getCurrentTime } = await import('./tools/time.js');
            const r = getCurrentTime(args?.query);
            result = { content: [{ type: 'text', text: r.content }] };
            break;
          }
          case 'get_weather': {
            const { searchWeather } = await import('./tools/weather.js');
            const r = await searchWeather(args?.location);
            if (r.error) {
              result = { content: [{ type: 'text', text: r.error }], isError: true };
            } else {
              result = { content: [{ type: 'text', text: r.content }], locationOptions: r.type === 'location_options' ? r.locations : undefined };
            }
            break;
          }
          default:
            return res.json({
              jsonrpc: '2.0',
              id: message.id,
              error: { code: -32601, message: `Method not found: ${name}` }
            });
        }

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
  const MAX_STREAMABLE_SESSIONS = Math.max(1, Number(process.env.MAX_STREAMABLE_SESSIONS) || 500);
  // Idle timeout, not a session lifetime. The sweep used to compare against
  // createdAt, so a healthy client was dropped exactly one hour after connect no
  // matter how actively it searched — each drop cost a fresh McpServer + transport
  // handshake on a device that can barely afford one (the paired
  // "evicting stale session" / "session initialized" lines in the logs).
  const SESSION_IDLE_TTL_MS = Math.max(60000, Number(process.env.SESSION_IDLE_TTL_MS) || 3600000);
  // Entries created by older code paths (and by tests) only carry createdAt.
  const idleMs = (entry, now) => now - (entry.lastActivityAt || entry.createdAt || now);
  const touchSession = (entry) => { entry.lastActivityAt = Date.now(); };
  const STREAMABLE_SWEEP_INTERVAL_MS = Math.max(100, Number(process.env.SWEEP_INTERVAL_MS) || 60000);
  const streamableSessions = new Map();
  setInterval(() => {
    const now = Date.now();
    for (const [sid, entry] of streamableSessions) {
      if (idleMs(entry, now) > SESSION_IDLE_TTL_MS) {
        console.log(`[mcp-stream] evicting stale session: ${sid}`);
        streamableSessions.delete(sid);
        entry.transport.close().catch(() => {});
      }
    }
  }, STREAMABLE_SWEEP_INTERVAL_MS).unref();
  app.all('/mcp-stream', async (req, res) => {
    try {
      const sessionId = req.headers['mcp-session-id'];
      let transport;
      if (sessionId && streamableSessions.has(sessionId)) {
        const entry = streamableSessions.get(sessionId);
        touchSession(entry);
        transport = entry.transport;
      } else if (!sessionId && req.method === 'POST' && isInitializeRequest(req.body)) {
        if (streamableSessions.size >= MAX_STREAMABLE_SESSIONS) {
          const oldest = streamableSessions.entries().next().value;
          if (oldest) {
            console.log(`[mcp-stream] evicting oldest session: ${oldest[0]}`);
            streamableSessions.delete(oldest[0]);
            oldest[1].transport.close().catch(() => {});
          }
        }
        transport = new StreamableHTTPServerTransport({
          sessionIdGenerator: () => randomUUID(),
          onsessioninitialized: (sid) => {
            console.log(`[mcp-stream] session initialized: ${sid}`);
            streamableSessions.set(sid, { transport, createdAt: Date.now(), lastActivityAt: Date.now() });
          }
        });
        transport.onclose = () => {
          const sid = transport.sessionId;
          if (sid && streamableSessions.has(sid)) {
            console.log(`[mcp-stream] session closed: ${sid}`);
            streamableSessions.delete(sid);
          }
        };
        const server = createMcpServer(kernel, actualBrowserPool);
        await server.connect(transport);
      } else {
        res.status(400).json({
          jsonrpc: '2.0',
          error: { code: -32000, message: 'Bad Request: No valid session ID provided' },
          id: null
        });
        return;
      }
      await transport.handleRequest(req, res, req.body);
    } catch (err) {
      console.error('[mcp-stream] error:', err);
      if (!res.headersSent) {
        res.status(500).json({
          jsonrpc: '2.0',
          error: { code: -32603, message: 'Internal server error' },
          id: null
        });
      }
    }
  });

  // SSE transport for remote MCP clients (opencode uses SSE for "type": "remote")
  // Each SSE connection needs its own McpServer (SDK Protocol only supports one transport per instance)
  // plus a serialized send() to prevent SSE write interleaving under concurrency.
  const MAX_SSE_TRANSPORTS = Math.max(1, Number(process.env.MAX_SSE_TRANSPORTS) || 500);
  const sseTransports = new Map();
  setInterval(() => {
    const now = Date.now();
    for (const [sid, entry] of sseTransports) {
      if (idleMs(entry, now) > SESSION_IDLE_TTL_MS) {
        console.log(`[sse] evicting stale session: ${sid}`);
        sseTransports.delete(sid);
        entry.server.close().catch(() => {});
      }
    }
  }, SWEEP_INTERVAL_MS).unref();

  app.get('/sse', async (req, res) => {
    try {
      const transport = new SSEServerTransport('/messages', res);
      if (sseTransports.size >= MAX_SSE_TRANSPORTS) {
        const oldest = sseTransports.entries().next().value;
        if (oldest) {
          console.log(`[sse] evicting oldest transport: ${oldest[0]}`);
          sseTransports.delete(oldest[0]);
          oldest[1].server.close().catch(() => {});
        }
      }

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

      const server = createMcpServer(kernel, actualBrowserPool);
      await server.connect(transport);

      sseTransports.set(transport.sessionId, { transport, server, createdAt: Date.now(), lastActivityAt: Date.now() });

      res.on('close', () => {
        sseTransports.delete(transport.sessionId);
        server.close().catch(() => {});
      });
    } catch (err) {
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
    touchSession(entry);
    try {
      await entry.transport.handlePostMessage(req, res, req.body);
    } catch (err) {
      console.error('[sse] handlePostMessage error:', err.message);
      if (!res.headersSent) {
        res.status(500).end('Internal error');
      }
    }
  });

  return { app, kernel, browserPool: actualBrowserPool, mcpServer, sseTransports, streamableSessions, rateLimitMap };
}

// ── Top-level entry point (when run directly, not imported) ──
if (process.argv[1] && (
  process.argv[1] === import.meta.filename ||
  process.argv[1].replace(/\\/g, '/').endsWith('/src/http_server.js')
)) {
  const { kernel, browserPool } = createKernel();
  const { app } = createApp(kernel);
  const server = app.listen(CONFIG.port, '0.0.0.0', () => {
    /* c8 ignore start -- entrypoint listener body runs only in the spawned child process;
       Windows test hosts cannot deliver graceful signals to a child. */
    server.maxConnections = 50;
    console.log(`[local-search-mcp] HTTP server listening on :${CONFIG.port}`);
    console.log(`[local-search-mcp] MCP JSON-RPC endpoint: http://localhost:${CONFIG.port}/mcp`);
    console.log(`[local-search-mcp] MCP Streamable HTTP endpoint: http://localhost:${CONFIG.port}/mcp-stream`);
    console.log(`[local-search-mcp] MCP SSE transport endpoint: http://localhost:${CONFIG.port}/sse`);
    /* c8 ignore stop */
  });

  async function shutdown() {
    /* c8 ignore start -- reached only via SIGTERM/SIGINT, undeliverable to children on Windows */
    console.log('[local-search-mcp] shutting down');
    await gracefulClose({ browserPool, server, exit: () => process.exit(0) });
  }
  /* c8 ignore stop */
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}
