import crypto from 'crypto';
import { getBrowserSession, listBrowserSessions } from '../browser/sessionCatalog.js';
import { CONFIG } from '../config/index.js';
import { EngineRegistry, canonicalEngineId } from '../engines/index.js';
import { PageFetcher } from '../fetch/pageFetcher.js';
import { stableCacheKey } from '../common/requestCache.js';
import { mapLimit } from '../utils/limit.js';
import { hostOf, truncateText } from '../utils/normalize.js';

export class SearchKernel {
  constructor({ proxyRouter, browserPool, artifactStore, requestCache = null, memoryGuard = null }) {
    this.proxyRouter = proxyRouter;
    this.browserPool = browserPool;
    this.artifactStore = artifactStore;
    this.requestCache = requestCache;
    this.memoryGuard = memoryGuard;
    this.engines = new EngineRegistry({ proxyRouter, browserPool });
    this.fetcher = new PageFetcher({ proxyRouter, browserPool, artifactStore });
  }

  assertHeavyAllowed() {
    this.memoryGuard?.assertHeavyAllowed?.();
  }

  // Cache identity deliberately excludes the caller's AbortSignal (it is per-client,
  // not part of the request) but includes everything that changes the evidence:
  // engines, limits, fetch mode and proxy profile. The cached object already carries
  // its artifact_ref and query_id, so identical concurrent callers share one browser
  // run *and* one artifact instead of writing N copies.
  async searchWeb(args = {}) {
    const query = requiredString(args.query, 'query');
    const limit = limit20(args.limit);
    const engines = normalizeEnginesForSearch(args.engines, this.engines);
    // Plain search must not fan out into page fetches by default: on a 1-page
    // browser pool that turned every casual search_web call into five extra
    // Chromium jobs. Callers that want evidence use search_and_fetch or pass
    // fetch_top_k explicitly.
    const fetchTopK = Math.min(limit, Math.max(0, Math.floor(Number(args.fetch_top_k ?? args.fetchTopK ?? 0)) || 0));
    const fetchMode = args.fetch_mode || args.mode || 'auto';
    const maxCharsTotal = Math.max(1000, Math.min(300000, Math.floor(Number(args.max_chars_total || args.maxCharsTotal || 30000)) || 30000));
    const proxyProfile = args.proxy_profile || args.proxyProfile || 'auto';
    const signal = args.signal instanceof AbortSignal ? args.signal : null;
    if (!this.requestCache) {
      // Memory pressure must gate the work even when request coalescing is off;
      // otherwise REQUEST_CACHE_ENABLED=false silently disables the critical
      // pressure rejection that protects the container from OOM.
      this.assertHeavyAllowed();
      return await this._searchWebUnlocked(args);
    }
    const key = stableCacheKey('search', {
      query,
      limit,
      engines: [...engines].sort(),
      fetch_top_k: fetchTopK,
      fetch_mode: fetchMode,
      proxy_profile: proxyProfile,
      max_chars_total: maxCharsTotal,
      timeout_ms: Number(args.timeout_ms || args.timeoutMs || 0) || 0
    });
    return await this.requestCache.getOrLoad(key, (loaderSignal) => {
      this.assertHeavyAllowed();
      return this._searchWebUnlocked({ ...args, signal: loaderSignal });
    }, {
      ttlMs: CONFIG.requestCache.searchTtlMs,
      maxEntryBytes: CONFIG.requestCache.maxEntryBytes,
      signal,
      cacheIf: (value) => Array.isArray(value?.results) && value.results.length > 0
    });
  }

  async _searchWebUnlocked(args = {}) {
    const query = requiredString(args.query, 'query');
    const limit = limit20(args.limit);
    const engines = normalizeEnginesForSearch(args.engines, this.engines);
    const search = await this.engines.searchMany(query, {
      limit,
      engines,
      proxyProfile: args.proxy_profile || args.proxyProfile || 'auto',
      timeoutMs: args.timeout_ms || args.timeoutMs,
      signal: args.signal instanceof AbortSignal ? args.signal : null
    });
    const fetchTopK = Math.min(search.results.length, Math.max(0, Math.floor(Number(args.fetch_top_k ?? args.fetchTopK ?? 0)) || 0));
    const maxCharsTotal = Math.max(1000, Math.min(300000, Math.floor(Number(args.max_chars_total || args.maxCharsTotal || 30000)) || 30000));
    const query_id = 'q_' + crypto.randomBytes(6).toString('hex');
    const payload = {
      query_id,
      query,
      limit,
      results: search.results,
      fetched: [],
      fetched_count: 0,
      fetch_failures: [],
      failures: search.failures,
      engines_tried: search.engines_tried,
      fallback: search.fallback || null,
      fallback_attempted_for: search.fallback_attempted_for || [],
      fallback_skipped: search.fallback_skipped || [],
      created_at: new Date().toISOString()
    };
    if (fetchTopK > 0 && search.results.length > 0) {
      // Only fetch the rows the caller actually asked for. Using the full result
      // list here made fetch_top_k a post-hoc truncation: a request for one page
      // could still drive every search hit through Chromium, which is exactly how
      // a small browser pool gets buried under work nobody will read.
      const pool = search.results.slice(0, fetchTopK);
      const deadline = Date.now() + 60000;
      const allFetched = await mapLimit(pool, CONFIG.maxFetchConcurrency, async (result) => {
        const remaining = deadline - Date.now();
        if (remaining <= 0) {
          return { result, page: null, status: 'failed', error: { code: 'FETCH_TIMEOUT', message: 'deadline exceeded before fetch started' } };
        }
        try {
          const proxyProfile = this.proxyRouter.resolveForEngine(result.engine, result.url).profile;
          const page = await this.fetchPage({
            url: result.url,
            mode: args.fetch_mode || args.mode || 'auto',
            proxy_profile: proxyProfile,
            max_chars: Math.max(2000, Math.floor(maxCharsTotal / Math.max(1, fetchTopK))),
            timeout_ms: args.timeout_ms || args.timeoutMs,
            deadline: deadline,
            signal: args.signal instanceof AbortSignal ? args.signal : null
          });
          return { result, page, status: 'success' };
        } catch (err) {
          return { result, page: null, status: 'failed', error: { code: err.code || 'FETCH_ERROR', message: err.message } };
        }
      });
      const items = [];
      const fetchFailures = [];
      for (const row of allFetched) {
        if (row.status !== 'success' || !row.page) {
          const code = row.error?.code || 'FETCH_FAILED';
          const msg = row.error?.message || 'fetch failed';
          fetchFailures.push({ url: row.result.url, engine: row.result.engine, code, message: msg });
        } else if (row.page.status === 'success') {
          const text = String(row.page.text_preview || '');
          items.push({
            title: row.result.title,
            url: row.result.url,
            host: hostOf(row.result.url),
            snippet: row.result.snippet,
            engine: row.result.engine,
            rank: row.result.rank,
            fetch_mode: row.page.fetch_mode,
            text_preview: truncateText(text, 1800),
            artifact_ref: row.page.artifact_ref,
            source_type: classifySource(row.result.url)
          });
        } else {
          fetchFailures.push({ url: row.result.url, engine: row.result.engine, code: row.page.failure_code || 'FETCH_FAILED', message: row.page.attempts?.at(-1)?.message || 'fetch failed' });
        }
      }
      payload.fetched = items.slice(0, fetchTopK);
      payload.fetched_count = payload.fetched.length;
      payload.fetch_failures = fetchFailures;
      if (fetchFailures.length > 0) {
        payload.failures = [...(payload.failures || []), ...fetchFailures];
      }
    }
    const artifact_ref = this.artifactStore.writeText('search', JSON.stringify(payload, null, 2), { query, kind: 'search_results' });
    return { ...payload, artifact_ref };
  }

  async fetchPage(args = {}) {
    const url = requiredString(args.url, 'url');
    const signal = args.signal instanceof AbortSignal ? args.signal : null;
    const mode = args.mode || 'auto';
    const proxyProfile = args.proxy_profile || args.proxyProfile || 'auto';
    const maxChars = Math.max(1, Math.floor(Number(args.max_chars || args.maxChars || 12000)) || 12000);
    if (!this.requestCache) {
      this.assertHeavyAllowed();
      return await this.fetcher.fetchPage(url, args);
    }
    const key = stableCacheKey('fetch', {
      url: this.fetcher.normalizeUrl(url),
      mode,
      proxy_profile: proxyProfile,
      max_chars: maxChars
    });
    return await this.requestCache.getOrLoad(key, (loaderSignal) => {
      this.assertHeavyAllowed();
      return this.fetcher.fetchPage(url, { ...args, signal: loaderSignal });
    }, {
      ttlMs: CONFIG.requestCache.fetchTtlMs,
      maxEntryBytes: CONFIG.requestCache.maxEntryBytes,
      signal,
      // Failed/captcha fetches are transient; caching them would make one bad minute
      // stick to every client for the whole TTL.
      cacheIf: (value) => value?.status === 'success' && Boolean(value.artifact_ref)
    });
  }

  async searchAndFetch(args = {}) {
    const query = requiredString(args.query, 'query');
    const search = await this.searchWeb({
      ...args,
      fetch_top_k: args.fetch_top_k ?? args.fetchTopK ?? 3,
    });
    const items = (search.fetched || []).map(f => ({
      title: f.title, url: f.url, host: f.host,
      snippet: f.snippet, engine: f.engine, rank: f.rank,
      fetch_mode: f.fetch_mode, text_preview: f.text_preview,
      artifact_ref: f.artifact_ref, source_type: f.source_type
    }));
    const failures = [...(search.failures || [])];
    const bundle_id = 'eb_' + crypto.randomBytes(6).toString('hex');
    const bundle = {
      type: 'evidence_bundle', bundle_id, query,
      searched_results: search.results.length,
      pages_requested: items.length + (search.fetch_failures || []).length,
      pages_fetched: items.length,
      pages_skipped: (search.fetch_failures || []).length,
      items, failures,
      search_artifact_ref: search.artifact_ref,
      search_fallback: search.fallback || null,
      search_fallback_attempted_for: search.fallback_attempted_for || [],
      search_fallback_skipped: search.fallback_skipped || [],
      created_at: new Date().toISOString()
    };
    const artifact_ref = this.artifactStore.writeText('bundles', JSON.stringify(bundle, null, 2), { query, kind: 'evidence_bundle' });
    return { ...bundle, artifact_ref };
  }

  async researchProblem(args = {}) {
    const ps = args.problem_signature || args.problemSignature || {};
    const base = [ps.task, ps.symptom, ps.error_message, ps.environment ? JSON.stringify(ps.environment) : '', ...(ps.constraints || [])].filter(Boolean).join(' ');
    const sourcePolicy = args.source_policy || args.sourcePolicy || {};
    const prefer = sourcePolicy.prefer || ['official docs', 'github issues', 'stackoverflow'];
    const budget = args.budget || {};
    // Budget fields arrive from an external MCP client. NaN used to fall through
    // Math.min (NaN comparisons are false) into slice(0, NaN) and empty loops.
    const intBudget = (value, fallback, min, max) => {
      const n = Math.floor(Number(value));
      return Number.isFinite(n) ? Math.max(min, Math.min(max, n)) : fallback;
    };
    const maxQueries = intBudget(budget.max_queries, 4, 1, 6);
    const maxPages = intBudget(budget.max_pages, 8, 1, 20);
    // A non-positive timeout means "no budget left" (the deadline is already in
    // the past), not "clamp up to the 30 s minimum". The MCP schema rejects such
    // values, but direct kernel callers and tests rely on the old fail-fast
    // behaviour; treating -1 as 30 s silently started a full research run.
    const rawTimeoutMs = Number(budget.timeout_ms);
    const budgetMs = Number.isFinite(rawTimeoutMs)
      ? (rawTimeoutMs <= 0 ? 0 : Math.min(rawTimeoutMs, 300000))
      : 300000;
    const perQueryResults = intBudget(budget.max_results_per_query, 8, 1, 50);
    const totalChars = intBudget(budget.max_chars_total, 50000, 1000, 1000000);
    const queries = makeQueryFamilies(base, prefer).slice(0, maxQueries);
    const bundles = [];
    const executedQueries = [];
    const failures = [];
    const researchDeadline = Date.now() + budgetMs;
    for (const q of queries) {
      if (Date.now() > researchDeadline) {
        failures.push({ query: q, code: 'RESEARCH_TIMEOUT', message: 'Research total time limit exceeded' });
        break;
      }
      // Multi-query research is the heaviest browser-pool user there is (up to six
      // searches plus their page fetches, over minutes). A caller that stopped
      // listening must stop the loop, not just the current query.
      if (args.signal instanceof AbortSignal && args.signal.aborted) {
        failures.push({ query: q, code: 'ABORTED', message: 'research cancelled by caller' });
        break;
      }
      // The per-query deadline must abort the work, not merely stop waiting for it.
      // The old Promise.race left the search running after the timer rejected, so a
      // timed-out research query kept a page slot until the browser gave up.
      const queryController = new AbortController();
      const parentSignal = args.signal instanceof AbortSignal ? args.signal : null;
      const relayAbort = () => queryController.abort(parentSignal?.reason ?? 'research cancelled by caller');
      if (parentSignal) {
        if (parentSignal.aborted) relayAbort();
        else parentSignal.addEventListener('abort', relayAbort, { once: true });
      }
      let queryTimerId;
      try {
        // Never extend past the overall research deadline. The old
        // Math.max(15000, ...) granted a fresh 15 s after the budget was already
        // exhausted, so a 30 s research could run for 45 s.
        const remaining = researchDeadline - Date.now();
        if (remaining <= 0) {
          failures.push({ query: q, code: 'RESEARCH_TIMEOUT', message: 'Research total time limit exceeded' });
          break;
        }
        queryTimerId = setTimeout(
          () => queryController.abort('query timeout'),
          Math.min(remaining, 120000)
        );
        if (typeof queryTimerId?.unref === 'function') queryTimerId.unref();
        const b = await this.searchAndFetch({
          query: q,
          limit: Math.min(20, perQueryResults),
          fetch_top_k: Math.max(1, Math.floor(maxPages / maxQueries)),
          max_chars_total: Math.floor(totalChars / maxQueries),
          // The schema exposes source_policy.proxy_profile; network_policy was never
          // read by any client, so the documented field silently did nothing.
          proxy_profile: sourcePolicy.proxy_profile || args.proxy_profile || 'auto',
          signal: queryController.signal
        });
        bundles.push(b);
        executedQueries.push(q);
      } catch (err) {
        executedQueries.push(q);
        const timedOut = String(queryController.signal.reason || '').includes('query timeout');
        failures.push({ query: q, code: timedOut ? 'QUERY_TIMEOUT' : (err.code || 'RESEARCH_QUERY_FAILED'), message: err.message });
        if (parentSignal?.aborted) break;
      } finally {
        clearTimeout(queryTimerId);
        if (parentSignal) parentSignal.removeEventListener('abort', relayAbort);
      }
    }
    const claim_candidates = bundles.flatMap(b => b.items.slice(0, 3).map(item => ({
      claim: `${item.title} — ${item.snippet || item.text_preview.slice(0, 300)}`,
      supporting_sources: [{ title: item.title, url: item.url, artifact_ref: item.artifact_ref }],
      confidence_hint: confidenceHint(item.url)
    })));
    const research_id = 'rs_' + crypto.randomBytes(6).toString('hex');
    return { research_id, queries_executed: executedQueries, evidence_bundles: bundles.map(b => ({ bundle_id: b.bundle_id, artifact_ref: b.artifact_ref, pages_fetched: b.pages_fetched, failures: b.failures?.length || 0 })), claim_candidates, failures, recommended_next_action: claim_candidates.length ? 'use_context_or_run_probe' : 'refine_query' };
  }

  engineStatus() {
    return {
      status: 'ok',
      engines: this.engines.list(),
      browser_sessions: listBrowserSessions().map(session => ({
        ...session,
        ...this.browserPool.sessionStatus(session.id, { redact: true })
      })),
      proxy_profiles: this.proxyRouter.status(),
      // Live browser-pool saturation: the first thing to check when several
      // clients report slow or refused searches on a small machine.
      page_pool: typeof this.browserPool.pageQueueStatus === 'function' ? this.browserPool.pageQueueStatus() : null,
      fetch_queue: typeof this.fetcher?.queueStatus === 'function' ? this.fetcher.queueStatus() : null,
      request_cache: this.requestCache?.snapshot?.() || null,
      memory: this.memoryGuard?.status?.() || null,
      limits: {
        max_search_limit: CONFIG.maxSearchLimit,
        max_fetch_concurrency: CONFIG.maxFetchConcurrency,
        max_fetch_queue_waiters: CONFIG.maxFetchQueueWaiters,
        fetch_queue_timeout_ms: CONFIG.fetchQueueTimeoutMs
      }
    };
  }

  async close() {
    this.fetcher?.close();
    this.requestCache?.close();
    this.memoryGuard?.close?.();
    await this.artifactStore?.close?.();
  }

  browserSessions() {
    return {
      sessions: listBrowserSessions().map(session => ({
        ...session,
        ...this.browserPool.sessionStatus(session.id, { redact: false })
      }))
    };
  }

  async openBrowserSession(args = {}) {
    const sessionId = requiredString(args.session || args.session_id || args.id, 'session');
    const session = getBrowserSession(sessionId);
    if (!session) throw new Error(`unknown session: ${sessionId}`);
    const targetUrl = String(args.url || args.target_url || session.loginUrl || session.homeUrl);
    const proxyProfile = args.proxy_profile || args.proxyProfile || this.proxyRouter.resolveForEngine(session.engine, targetUrl).profile;
    let info;
    try {
      info = await this.browserPool.openSessionPage({
        sessionKey: session.id,
        url: targetUrl,
        proxyProfile
      });
    } catch (err) {
      err.details = {
        ...(err.details || {}),
        session: session.id,
        engine: session.engine,
        target_url: targetUrl,
        proxy_profile: proxyProfile,
        browser_session: redactBrowserSession(this.browserPool.sessionStatus(session.id))
      };
      throw err;
    }
    return {
      ...session,
      ...info,
      message: 'Open the remote browser UI and complete the login there.'
    };
  }

  async saveBrowserSession(args = {}) {
    const sessionId = requiredString(args.session || args.session_id || args.id, 'session');
    const session = getBrowserSession(sessionId);
    if (!session) throw new Error(`unknown session: ${sessionId}`);
    try {
      return {
        ...session,
        ...(await this.browserPool.saveSessionState(session.id))
      };
    } catch (err) {
      err.details = {
        ...(err.details || {}),
        session: session.id,
        engine: session.engine,
        browser_session: redactBrowserSession(this.browserPool.sessionStatus(session.id))
      };
      throw err;
    }
  }

  getArtifact(args = {}) {
    return this.artifactStore.read(requiredString(args.artifact_ref || args.artifactRef, 'artifact_ref'), args.offset || 0, args.limit || 8000);
  }
}

function requiredString(v, name) {
  if (!v || typeof v !== 'string') throw new Error(`${name} is required`);
  return v;
}
function limit20(v) {
  return Math.max(1, Math.min(CONFIG.maxSearchLimit, Number(v || CONFIG.defaultSearchLimit)));
}
function normalizeEnginesForSearch(engines, registry) {
  const requested = (Array.isArray(engines) ? engines : engines == null ? [] : [engines])
    .map(canonicalEngineId)
    .filter(Boolean);
  const defaults = () => registry.defaultSearchEngines().map(canonicalEngineId);
  if (requested.length === 0 || requested.includes('auto')) {
    return defaults();
  }
  if (requested.includes('default')) {
    const others = requested.filter(e => e !== 'default' && e !== 'auto');
    return [...new Set([...defaults(), ...others])];
  }
  return [...new Set(requested)];
}
function classifySource(url) {
  const h = hostOf(url);
  if (h.includes('github.com')) return 'github';
  if (h.includes('stackoverflow.com') || h.includes('stackexchange.com')) return 'forum';
  if (h.includes('docs.') || h.includes('developer.') || h.includes('learn.microsoft.com')) return 'official_doc';
  if (h.includes('wikipedia.org')) return 'encyclopedia';
  return 'web';
}
function confidenceHint(url) {
  const type = classifySource(url);
  return ({ official_doc: 0.82, github: 0.76, forum: 0.62, encyclopedia: 0.65, web: 0.48 })[type] || 0.5;
}
function makeQueryFamilies(base, prefer) {
  const clean = String(base || '').replace(/\s+/g, ' ').trim();
  return [clean, ...prefer.map(p => `${clean} ${p}`), `${clean} solution`, `${clean} error fix`].filter(Boolean);
}
function redactBrowserSession(session) {
  if (!session) return session;
  const { cdp_url, state_path, visible_browser_profile_dir, ...rest } = session;
  return rest;
}
