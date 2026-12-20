# local-search-mcp

**Give your local LLM agent access to the web — without requiring a paid search API.**

A self-hosted MCP server for web search, page retrieval, browser-backed search and multi-query research. Built for local LLM agents and coding agents that need fresh information without relying on a commercial Search API.

[简体中文](README.zh-CN.md)

---

## Why?

Local models can be surprisingly capable at coding and reasoning, but they often struggle when the answer depends on information outside their training data:

- recent library or framework changes
- obscure GitHub issues and error reports
- current documentation
- niche technical problems
- newly released models or software
- facts that need external verification

`local-search-mcp` gives an MCP-capable agent tools to search the web, read pages, collect evidence, and keep reasoning with fresh information.

> **No paid search API is required for the core search workflow.**

---

## What it does

```text
Local LLM / Coding Agent
          │
          │ MCP
          ▼
┌──────────────────────────────┐
│       local-search-mcp       │
├──────────────────────────────┤
│ Search                       │
│ Fetch web pages              │
│ Browser-backed search        │
│ Multi-query research         │
│ Optional Web AI sessions     │
└──────────────────────────────┘
          │
          ▼
Search results + page content + evidence
          │
          ▼
Local agent continues reasoning
```

`local-search-mcp` is a server your MCP-capable agent connects to. It is especially useful when your agent is powered by a local model through runtimes such as Ollama, llama.cpp, vLLM or LM Studio.

---

## Who is this for?

`local-search-mcp` is mainly designed for developers who:

- run LLMs locally or self-host their models
- use local models through coding agents or general-purpose agents
- want web search without paying for a commercial Search API
- need current documentation, GitHub issues, release information or niche technical knowledge
- want their agents to retrieve evidence instead of relying entirely on model memory
- prefer a self-hosted search/research component

> If your local model is already capable of reasoning about a problem but lacks the information needed to solve it, this project is designed to help bridge that gap.

---

## Why I built this

I use local LLMs for coding, troubleshooting and technical research.

A recurring problem was that the model often had enough reasoning ability to solve a task, but lacked one critical piece of information: a recent API change, an obscure bug report, a GitHub issue, new documentation, or experience shared by another developer.

After giving the agent web search and page retrieval tools, I found that several problems it could not solve offline became solvable through searching, reading and verification.

This project grew out of that workflow.

---

## Features

### Core capabilities

- **Web search** — search the web through multiple available search backends (`search_web`).
- **Page retrieval** — retrieve readable page content for the agent. HTTP retrieval can optionally fall back to browser rendering for pages that require JavaScript (`fetch_page`).
- **Search + Fetch** — search first, then retrieve selected result pages and return structured evidence to the agent (`search_and_fetch`).
- **Multi-query research** — expand a problem into multiple queries, search across sources, retrieve relevant pages and return evidence candidates. It provides research material; the final synthesis remains with the calling agent (`research_problem`).

### Browser-backed sources

For sources that cannot be reached reliably through simple HTTP requests, `local-search-mcp` can use a persistent Chromium browser. Depending on configuration, browser sessions are used for **DuckDuckGo**, **Bing**, **Google**, **ChatGPT Web**, **DeepSeek Web** and the optional **Duck.ai** assistant.

Some providers require the user to log in manually through the optional noVNC interface. Login state can then be persisted locally.

### Optional Web AI providers

`local-search-mcp` can also interact with supported logged-in AI web sessions through the managed browser. This lets an agent use another web-accessible model as an additional research or problem-solving source.

- **ChatGPT Web** — browser-backed, requires login via noVNC.
- **DeepSeek Web** — browser-backed, requires a `chat.deepseek.com` login. Retrieves the generated answer (subject to `DEEPSEEK_MAX_SNIPPET`) and, when available, the reasoning text exposed by the DeepSeek web UI. An optional multi-step verification workflow (DeepSeek → Google AI → DeepSeek synthesis) can be enabled.
- **Duck.ai** — optional, anonymous browser-backed engine. It is not in the default engine list, runs one shared conversation at a time, and can be rejected by DuckDuckGo depending on the exit IP. Enable it explicitly with `engines: ["duckai"]`; concurrent callers beyond `DUCKAI_MAX_QUEUED` receive `DUCKAI_BUSY`.

### Additional tools

- **Weather lookup** — Open-Meteo, free, no key. Supports Chinese place names (e.g. `上海三林`) with automatic disambiguation (`get_weather`).
- **Time / timezone lookup** — UTC, Beijing, Tokyo, New York, London and more (`get_time`).
- **Custom HTML search engines** — define your own engines via a JSON config file.

---

## Quick Start

Requirements: Docker and Docker Compose.

```bash
git clone https://github.com/miemiekurisu/local-search-mcp.git
cd local-search-mcp
cp .env.example .env
docker compose up -d --build
```

Verify:

```bash
curl http://localhost:8765/health
```

Expected:

```json
{"ok":true,"vnc":{"configured":false,"ok":true,"reason":"not_configured"},"page_pool":{"active_pages":0,"max_pages":2,"queued_pages":0}}
```

With noVNC disabled there is nothing to probe, so `vnc` says so. With `NOVNC_PASSWORD` set
the same field reports whether `x11vnc` and websockify are really listening. `page_pool`
carries the same saturation snapshot as `engine_status`, so a monitor can see queued or
active browser work without authenticating to the search API.

---

## Connect your agent

The server exposes three MCP transports:

| Interface     | Recommended for                                  |
| ------------- | ------------------------------------------------ |
| `/mcp-stream` | Standard MCP clients (Streamable HTTP)           |
| `/sse`        | Clients requiring legacy/remote SSE (e.g. opencode `remote`) |
| `/mcp`        | Direct HTTP/JSON-RPC usage (curl, scripts)       |

> **For most MCP clients, start with `http://localhost:8765/mcp-stream`.**

### One HTTP server, many clients

Run a single HTTP service and point every agent at it. Starting `src/mcp_server.js`
(or the stdio entry point) once per client creates one SearchKernel, one Chromium page
pool, one request cache and one memory guard per process; those limits are then only
per-process, and N clients multiply Chromium and RAM usage. Clients that only speak
stdio (for example Claude Desktop) can keep the stdio contract through the
dependency-free bridge:

```json
{
  "mcpServers": {
    "local-search": {
      "command": "node",
      "args": ["<repo>/scripts/stdio_proxy.js"],
      "env": { "LOCAL_SEARCH_MCP_URL": "http://<server-ip>:8765/mcp-stream" }
    }
  }
}
```

The bridge re-initializes and retries once if an idle session was reclaimed by the
server, so a long-idle client is not left permanently broken.

### Generic MCP client

Add a server with URL `http://<server-ip>:8765/mcp-stream`.

### opencode

opencode's `"type": "remote"` mode uses SSE. Use `http://<server-ip>:8765/sse` and raise the timeout (search can be slow):

```json
{
  "mcpServers": {
    "local-search": {
      "type": "remote",
      "url": "http://<server-ip>:8765/sse",
      "timeout": 240
    }
  }
}
```

The server applies its own 240 s gate to `search_web` and `search_and_fetch`
(`SEARCH_TOOL_TIMEOUT_MS` / `BUNDLE_TOOL_TIMEOUT_MS`): a DeepSeek → Google AI → DeepSeek
verification chain measured ~135 s on an ARM board, and a 120 s gate cut that
already-successful chain down to `TIMEOUT`. Keep the client timeout at or above that cap —
a client that gives up early also cancels the run server-side and releases the page slot,
so the work in flight is thrown away. On low-power devices (e.g. ARM boards) set `timeout`
to 240–300 and consider `MAX_CONCURRENT_PAGES=1`.

---

## Available tools

| Tool                | Purpose                                          |
| ------------------- | ------------------------------------------------ |
| `search_web`        | Search available web sources                     |
| `fetch_page`        | Retrieve readable page content                   |
| `search_and_fetch`  | Search and retrieve selected results             |
| `research_problem`  | Multi-query evidence collection                  |
| `get_artifact`      | Retrieve stored research artifacts               |
| `engine_status`     | Check source/browser availability                |
| `get_weather`       | Weather lookup (Open-Meteo)                      |
| `get_time`          | Timezone-aware time lookup                       |

---

## Search sources

| Engine        | Type     | Login        | Notes                              |
| ------------- | -------- | ------------ | ---------------------------------- |
| `duckduckgo`  | Browser  | no           | Default; homepage form first, static ladder fallback |
| `wikipedia`   | HTTP     | no           | Default, no key, no browser        |
| `bing`        | Browser  | no           | Browser-rendered, public search    |
| `google`      | Browser  | no           | Browser-rendered, public search    |
| `chatgpt`     | Browser  | yes          | Requires login via noVNC           |
| `deepseek`    | Browser  | yes          | Requires `chat.deepseek.com` login |
| `duckai`      | Browser  | no           | Optional; one shared Duck.ai turn at a time; exit-IP sensitive |

The core workflow (`duckduckgo`, `wikipedia`) needs no API key and no login. `duckduckgo`
does drive the shared Chromium: plain HTTP against DuckDuckGo gets soft-blocked. Optional
API-key fallbacks (Brave, Tavily, Exa, Google Custom Search) can be configured; they are
used only when a page-based engine fails.

### DuckDuckGo modes

`DUCKDUCKGO_MODE` selects how the browser reaches DuckDuckGo:

| Mode | Behaviour |
| ---- | --------- |
| `auto` (default) | Open `https://duckduckgo.com/`, enter the query in the real homepage form, and parse the rendered SERP. If that page is challenged, empty, or cannot be driven, fall back to the static endpoints in `DUCKDUCKGO_ENDPOINTS`. |
| `browser` | Homepage form first; after a failure only try the direct `main` SERP. |
| `http` | Skip the homepage and use the static endpoint ladder only. This preserves the old behaviour for diagnostics and tests. |

The homepage flow intentionally matches the Google engine: navigate to the home page,
locate and click the input, type the query, submit it, then parse the result page. It does
not call an undocumented search API. `DUCKDUCKGO_ENDPOINTS` accepts only `lite`, `html`,
and `main`; the application default is `lite,html,main`, while Compose uses the cheaper
`lite,html` fallback because the homepage already exercised the main site.

Challenge responses are detected from status, URL, and body together. In particular, the
current homepage can redirect to `/static-pages/home-error/418.html`. A shared or datacenter
egress may still be challenged even when the same page works from a human noVNC session with
its own cookies/profile. That is an upstream IP/fingerprint decision, not a selector bug;
switch the engine proxy profile, wait for the cooldown, or use another engine. The service
does not attempt CAPTCHA or bot-detection bypass.

Each static attempt is bounded by the remaining engine budget, and challenged endpoints are
demoted for `DUCKDUCKGO_BLOCK_COOLDOWN_MS`. If the final engine deadline wins,
`failures[].details.retry_hint` and the `[ddg]` phase log distinguish a slow navigation from
a page held open after parsing. A missing egress is reported as a navigation error, not as
`ENGINE_BLOCKED`; check `LAN_PROXY_SERVER` and `VISIBLE_BROWSER_PROXY_SERVER` first.

---

## Browser login & sessions (noVNC)

noVNC exposes the container's Chromium through a remote browser UI. It is used to log in manually to providers that need a browser session (e.g. ChatGPT).

> noVNC is **disabled by default** (`NOVNC_PASSWORD` empty).

To enable:

```bash
# in .env
NOVNC_PASSWORD=your_strong_password_here
```

```bash
docker compose up -d
```

Open `http://localhost:6082/vnc.html`, complete the login / CAPTCHA / MFA manually, then save the session:

```bash
curl -s -X POST http://localhost:8765/browser_sessions/save \
  -H 'Content-Type: application/json' \
  -d '{"session":"chatgpt"}'
```

For remote access, prefer an SSH tunnel rather than exposing the port:

```bash
ssh -L 6082:127.0.0.1:6082 user@server
```

Disable noVNC again by removing `NOVNC_PASSWORD` and restarting the container.

If `vnc.html` loads but the desktop never appears (`Disconnected`, or "Failed to
connect to server"), the web UI is fine and the VNC server is not: websockify serves
the page and then dials port 5900 inside the container. Both halves are supervised now
-- the container waits for the X display before starting `x11vnc`, and restarts
`x11vnc` or websockify if either exits -- where before they were started once at boot,
so one early failure (an Xvfb that had not finished starting, a restart of Xvfb itself)
left noVNC unreachable until the container was recreated. To look at it from the host:

```bash
docker logs <container> 2>&1 | grep -E 'x11vnc|noVNC proxy'
docker exec <container> netstat -ltn | grep 5900
```

Neither command is needed to notice it any more. With `NOVNC_PASSWORD` set, `/health` dials
both ports itself and answers `503` as soon as either one stops listening, so `docker ps`
shows `unhealthy` instead of lying:

```bash
curl -i http://localhost:8765/health
# HTTP/1.1 503 Service Unavailable
{"ok":false,"vnc":{"configured":true,"host":"127.0.0.1","rfb":{"port":5900,"open":false,"reason":"ECONNREFUSED"},"novnc":{"port":6080,"open":true}}}
```

The probe lives on the health endpoint only and never runs during a search. Both ports are
dialled in parallel under `VNC_HEALTH_TIMEOUT_MS` (500 ms), and the answer is cached for
`VNC_HEALTH_CACHE_MS` (1 s) and shared between concurrent callers, so a monitor polling
`/health` cannot turn into a probe storm. `/health` is registered ahead of the rate limiter
too, because a `429` there would read as a dead container. Set `VNC_HEALTH_CHECK=false` to
report process liveness only.

---

## Configuration

Copy `.env.example` to `.env` and adjust as needed. The most common options:

| Variable               | Default | Notes                                  |
| ---------------------- | ------- | -------------------------------------- |
| `HTTP_LISTEN_PORT`     | `8765`  | Host port for the MCP server           |
| `MCP_BEARER_TOKEN`     | `""`    | Bearer token auth (required if public) |
| `NOVNC_PASSWORD`       | `""`    | noVNC password (empty = noVNC disabled)|
| `VNC_HEALTH_CHECK`     | `true`  | `/health` also probes the VNC ports once noVNC is configured |
| `LOW_POWER_DEVICE`     | `false` | Reduce concurrency for low-power hosts |
| `MEM_LIMIT`            | —       | Container memory cap (e.g. `2g`)       |
| `SEARCH_TOOL_TIMEOUT_MS` | `240000` | Server-side cap for `search_web`; keep the client timeout above it |
| `BUNDLE_TOOL_TIMEOUT_MS` | `240000` | Server-side cap for `search_and_fetch` |

See [.env.example](.env.example) for the full configuration reference.

---

## Multi-client congestion control

Every browser-backed engine shares one Chromium, so the real ceiling is
`MAX_CONCURRENT_PAGES` page slots. When several clients search at the same time, the
extra requests queue for a slot. The knobs below decide what queueing means, so one
stuck engine can no longer hold the only slot of a small machine hostage — the old
failure mode was a `page queue full after 60000ms` wall that only a restart cleared.

No Redis or other queue daemon is required. The request cache is a bounded in-process
LRU + TTL with single-flight coalescing; page/engine waiters are bounded in-process
fifos. Redis would add a second resident process, serialization, and another failure
point, but still could not coordinate the actual bottleneck: Chromium page slots and the
single logged-in session tab. Multiple MCP clients should connect to one service process
(`/mcp-stream` or `scripts/stdio_proxy.js`) so these limits are shared.

| Client sees                                   | Code             | Meaning / next step                                                                                   |
| --------------------------------------------- | ---------------- | ----------------------------------------------------------------------------------------------------- |
| `page queue full after 60000ms`               | `PAGE_BUSY`      | Waited `PAGE_QUEUE_TIMEOUT_MS` for a slot. Retry later, or raise `MAX_CONCURRENT_PAGES` / the timeout. |
| `no page slot free within the remaining Nms budget` | `PAGE_BUSY` | The caller's own budget (engine deadline / tool timeout) is shorter than any useful queue wait, so it failed before joining the queue. |
| `page queue is full (N waiting for M slots)`  | `PAGE_QUEUE_FULL`| The wait queue (`MAX_PAGE_QUEUE_WAITERS`) is saturated; fails fast instead of parking more requests.    |
| `DuckDuckGo throttle queue is full`           | `DDG_THROTTLED`  | More than `DUCKDUCKGO_MAX_QUEUED` clients waiting behind the 2 s DuckDuckGo spacing.                   |
| `DuckDuckGo blocked in Chromium (… HTTP 202 …)` | `ENGINE_BLOCKED` | The homepage and every static fallback in [DuckDuckGo modes](#duckduckgo-modes) hit a challenge page. Pin the engine to another `engine_proxies` profile, wait, or drop it from `engines[]`. |
| `DuckDuckGo was not attempted: under 4000ms of budget left` | `ENGINE_TIMEOUT` | The remaining budget could not fit a navigation, so no slot was occupied for a doomed attempt. Raise `ENGINE_TIMEOUT_MS` / the tool timeout, or let another engine answer. |
| `ChatGPT browser session is busy (N waiting)` | `CHATGPT_BUSY`   | One shared logged-in tab; more than `CHATGPT_MAX_QUEUED` clients queued.                                |
| `Duck.ai queue is full or wait expired`       | `DUCKAI_BUSY`    | One shared Duck.ai conversation and a bounded wait queue. Retry after the current turn; tune `DUCKAI_MAX_QUEUED` / `DUCKAI_QUEUE_WAIT_MS` only if memory allows. |
| `search cancelled before <engine>`            | `ABORTED`        | The client disconnected or the tool deadline fired; the page was released immediately.                  |

What changed under load:

- Cancellation is wired end to end: an MCP client disconnect / tool deadline and a
  plain HTTP client hanging up both abort the engines, the queued page-slot wait and
  the browser fetch (`/search`, `/fetch_page`, `/search_and_fetch`, `/research_problem`)
  and the OpenAPI `/tools/*` twins of those four routes, instead of leaving a task
  nobody reads holding a slot.
- An engine timeout aborts that engine, so a slow source releases its slot right away.
  The same deadline is published on the signal, and the page queue honours it: a wait is
  capped by the smaller of `PAGE_QUEUE_TIMEOUT_MS` and the remaining budget. Without that,
  on a `MAX_CONCURRENT_PAGES=1` host every engine with a short deadline was killed by its
  own timer while it was still *queued*, which clients read as a bogus `ENGINE_TIMEOUT`
  (engine outage) instead of congestion -- and the doomed waiter held queue capacity that
  the next client needed, turning into `PAGE_QUEUE_FULL` for everyone else.
- Page teardown is bounded by `PAGE_TEARDOWN_TIMEOUT_MS`, which caps how long
  `storageState()` / `goto('about:blank')` / `page.close()` may hold a slot. A wedged
  page — exactly what a cancelled or timed-out request tends to leave behind — used
  to own the only slot of a 1-slot machine until restart; now the close finishes in
  the background while the next client starts. Page and context creation are bounded too
  (`PAGE_CREATE_TIMEOUT_MS` / `PAGE_CONTEXT_TIMEOUT_MS`): a late `newPage()` or
  `newContext()` is adopted and closed instead of becoming an invisible resident tab.
 - A close that this budget abandons is not retried later: Playwright remembers the
   first call, so every following `page.close()` returns at once without touching the
   tab, and the page — already navigated to `about:blank` — stays in the visible
   browser forever. Opened pages are therefore ledgered, and one still open
   `PAGE_CLOSE_WEDGE_MS` after we asked it to close is retired through the DevTools
   protocol (`Target.closeTarget`) by a sweep that runs every
   `PAGE_REAPER_INTERVAL_MS`. The same sweep reclaims tabs opened by clicking a result
   and unattributable `about:blank` leftovers (`BROWSER_REAP_STRAY_BLANK_PAGES=false`
   turns that part off); it never touches tabs the pool did not open and never reduces
   a CDP-attached context to its last page. Teardown also skips a step that cannot
   finish inside the remaining budget (`MIN_AWAITABLE_STEP_MS`) instead of starting a
   navigation it would then abandon mid-flight. What the sweep knows survives a dropped
   CDP connection as well, because `Page` objects do not: target ids are remembered
   instead (`PAGE_OWNERSHIP_MAX`), so a re-attach puts task/popup/restore tabs back on
   the ledger with an expired grace and the sweep retires them promptly. A parked
   captcha page is retired during the reconnect; if that close wedges, its target is
   demoted to a task so a later sweep can finish it. Interactive session pages are
   re-adopted under their session key, so they stay open for the human but remain
   subject to `SESSION_PAGE_TTL_MS` and normal wedged-close reclamation. Tabs that were already
   open when we attached still belong to somebody else unless
   `BROWSER_REAP_FOREIGN_BLANK_PAGES=true`, which is what a browser only this service
   ever drives should set.
- Pages parked open after a captcha/bot check (`keepPageOpen`) are capped by
  `MAX_KEPT_PAGES`. They sit outside the slot accounting and, in launch mode, each one
  owns a browser context, so several clients scraping bot-walled sites accumulated
  several resident Chromium instances inside the `KEPT_PAGE_TTL_MS` (5 min) window;
  over the cap, throwaway parks go first, then oldest first.
- `fetch_top_k` now limits the fetch round itself, not only the returned array. A
  request for one page used to send every search hit through Chromium and discard all
  but one afterwards, multiplying browser work on exactly the constrained hosts where
  it hurts most.
- Each shutdown step (chrome-devtools MCP / browser pool / HTTP server) is bounded by
  `SHUTDOWN_STEP_TIMEOUT_MS`; the browser pool has its own
  `BROWSER_POOL_SHUTDOWN_TIMEOUT_MS` (default 10 s). In CDP mode `pool.close()` closes
  only the tab targets in its ledger through the DevTools protocol before it releases
  the borrowed session, so a wedged `page.close()` cannot strand a tab when the process
  exits. Inside the container, `start.sh` stops Node first and gives it
  `LOCAL_SEARCH_APP_STOP_GRACE_MS` (default 18 s) to retire those tabs; only then does
  it stop the Chromium supervisor, and finally the VNC/X11 helpers get
  `LOCAL_SEARCH_CHILD_STOP_GRACE_MS`. Anything still alive is SIGKILLed;
  `docker-compose.yml` sets `stop_grace_period: 30s` for the whole sequence.
- Chromium has a hard renderer cap (`VISIBLE_BROWSER_RENDERER_LIMIT`, default 4), so an
  empty Node page ledger can no longer hide an ever-growing renderer pool. `start.sh`
  also probes `/json/version`; after `VISIBLE_BROWSER_CDP_PROBE_FAILURES` consecutive
  failures it kills the browser session, and if SIGKILL cannot remove a task stuck in
  uninterruptible I/O it exits the supervisor so Docker replaces the whole container.
  A child that survives SIGKILL is no longer waited on forever during shutdown.
- The anti-bot "linger" before closing a page is skipped while others are queued
  (`BROWSER_KEEP_LINGER_UNDER_LOAD=true` restores it), as are optional human-like waits.
  It is also bounded by the page teardown budget, and each of its actions by what is left
  of it: `hover()` used to inherit the 45s page default timeout while waiting for
  actionability, so a sticky header over the results turned a 1.5-4s cosmetic linger into
  a ~50s teardown. The engine deadline then fired on a query whose results had been parsed
  seconds earlier (`ENGINE_TIMEOUT` on a working search) while the page slot stayed busy
  long enough for the next client to be told `PAGE_BUSY`.
- DuckDuckGo drives the real homepage form first and falls back to a bounded static ladder
  inside one slot, and it will not start a navigation that cannot finish inside the caller's remaining budget:
  it reports `ENGINE_TIMEOUT` rather than holding the slot and then reporting a parse
  failure it did not cause. A slow or failed search logs one `[ddg]` line with per-phase
  timings (`DUCKDUCKGO_TRACE_SLOW_MS`, default 5000), and the same phases ride along in
  `failures[].details.phases` so a timeout can be told apart from a slow SERP.
- Session contexts are evicted LRU and never from under a running task, so
  `MAX_SESSION_CONTEXTS=1` is safe with concurrent clients.
- Idle `/mcp-stream` and `/sse` sessions are reclaimed after `SESSION_IDLE_TTL_MS`.
  At capacity only sessions idle for at least `SESSION_EVICTION_MIN_IDLE_MS`
  (default 30 s) are evicted; a freshly initialized client that has not opened its
  GET stream yet is not treated as disconnected. When every session is mid-call a
  new initialize gets an immediate 503 instead of killing running work, and
  `/health` reports `capacity_eviction_min_idle_ms` with the other session counters.

Inspect live saturation with `engine_status` → `page_pool`
(`active_pages` / `max_pages` / `queued_pages` / `max_queued_pages` / `session_contexts`
/ `kept_pages` / `session_pages` / `tracked_pages` / `wedged_pages` / `reaped_pages` /
/ `reaped_targets`). `session_pages` are the interactive pages a session pins in the
 visible browser, which the sweep skips on purpose; `tracked_pages` counts pages the pool
 opened and has not confirmed closed, `wedged_pages` are the ones already asked to close
 that are still open, and the last two are cumulative reclaim counters (the targets that
 needed the DevTools protocol to go away, and pages reclaimed in total).

Recommended floor for an ARM or 2 GB board:

```ini
LOW_POWER_DEVICE=true
MAX_CONCURRENT_PAGES=1
MAX_SESSION_CONTEXTS=1
MAX_FETCH_CONCURRENCY=1
PAGE_QUEUE_TIMEOUT_MS=30000
MAX_PAGE_QUEUE_WAITERS=4
MAX_KEPT_PAGES=2
VISIBLE_BROWSER_RENDERER_LIMIT=4
VISIBLE_BROWSER_CDP_PROBE_FAILURES=3
```

For latency-critical calls use `engines: ["wikipedia"]` (plus Brave/Tavily if a key is
configured): `wikipedia` is the only default engine that never touches the browser pool, so
it stays fast while browser engines queue. `duckduckgo` shares the pool with bing/google
now, so on a 1-slot board it is a queue participant rather than a bypass.

---

## Architecture

### User perspective

```text
Agent
  │
 MCP
  ▼
local-search-mcp
  ├── HTTP sources (wikipedia)
  ├── Chromium sources (duckduckgo, bing, google, chatgpt, deepseek, optional duckai)
  ├── page fetch (HTTP + browser fallback)
  └── multi-query research
```

### Implementation perspective

A single Docker container bundles:

```text
Docker
├── Node.js (HTTP + MCP server :8765)
├── Chromium (:9224, visible browser)
├── Xvfb :99 ── Openbox
├── x11vnc :5900 ── noVNC :6080
└── /data (persisted: profile, sessions, artifacts)
```

---

## Security

> [!WARNING]
> This project is designed primarily for local/private-network deployment.
> Browser sessions may contain authenticated cookies and sensitive data.
> Do not expose noVNC directly to the public Internet.
> See [Security](#security) below.

Built-in protections:

- **SSRF guard** — blocks private/loopback/reserved addresses, numeric/hex/IPv4-mapped IP literals, DNS rebinding, non-http(s) schemes and redirects back to private networks.
- **Path traversal guard** — artifact reads are confined to `/data/artifacts/`.
- **Rate limiting** — default 100 requests per minute per IP (configurable), on every route except `/health`.
- **Bearer token auth** — enable with `MCP_BEARER_TOKEN`; all endpoints except `/health` require `Authorization: Bearer <token>`.
- **Minimal health endpoint** — `/health` reports process liveness, the two VNC ports, and a small `page_pool` saturation snapshot (`{"ok":true,"vnc":{...},"page_pool":{...}}`). It sits outside Bearer auth and rate limiting on purpose, so a monitor cannot be fooled by a `401`/`429`; that also means anyone who can reach the endpoint can see whether VNC is up and whether browser work is queued.

If you must expose the service publicly, at minimum: set a strong `MCP_BEARER_TOKEN`, set `NOVNC_PASSWORD` and keep `NOVNC_LISTEN_HOST=127.0.0.1`, use HTTPS via a reverse proxy, and firewall the access IPs. This project is open-source software; the author accepts no liability for any consequences of its use.

---

## Data & privacy

All state is persisted under `./data` (Docker volume):

| Directory             | Contents                              |
| --------------------- | ------------------------------------- |
| `data/browser-profile`| Chromium user directory (login, extensions) |
| `data/browser-state`  | Search-engine session snapshots       |
| `data/artifacts`      | Search results and fetched text       |
| `data/cache/papers`   | Paper cache (SQLite + files)          |
| `data/traces`         | DeepSeek conversation traces (when `DEEPSEEK_TRACE_ENABLED=true`) |

Migrate by archiving `data/` and restoring it on the new host before `docker compose up -d`.

---

## What does "free search" mean?

The core workflow does not require a commercial Search API subscription. Some optional browser-backed providers may require a user account, may impose their own usage limits, and remain subject to their respective terms and availability.

---

## Limitations

- Browser-backed search is slower than direct Search APIs.
- Websites may change their DOM and temporarily break browser integrations.
- CAPTCHA or MFA may require manual interaction via noVNC.
- Search quality depends on the selected source.
- External websites may rate-limit or block automated access.
- Web evidence can still be incorrect; the calling model should evaluate sources critically.
- This project does not guarantee that a local model will produce correct answers.
- Deployment is Docker-based and primarily tested on Linux x86_64. Other Docker-compatible platforms (Windows/macOS via Docker Desktop, Linux ARM64) may work but are not regularly tested.

---

## License

Licensed under the **GNU General Public License v3.0 (GPL-3.0)**. See [LICENSE](LICENSE) or https://www.gnu.org/licenses/gpl-3.0.html.

*Local Search MCP — self-hosted web search and evidence retrieval for local LLM agents.*
