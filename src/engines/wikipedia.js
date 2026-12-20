import { CONFIG } from '../config/index.js';
import { fetchWithTimeout, readBodyBounded } from '../utils/http.js';
import { normalizeWhitespace, uniqueByUrl } from '../utils/normalize.js';
import { abortError } from '../utils/abort.js';
import { makeResult, SearchEngineError } from './base.js';

const WIKIPEDIA_API = 'https://en.wikipedia.org/w/api.php';

export async function searchWikipedia(query, opts = {}) {
  const limit = opts.limit || CONFIG.defaultSearchLimit;
  const proxy = opts.proxyRouter?.resolve(opts.proxyProfile || 'auto', WIKIPEDIA_API)?.proxyUrl;
  const signal = opts.signal instanceof AbortSignal ? opts.signal : null;
  try {
    if (signal?.aborted) throw abortError(signal, 'Wikipedia search aborted by caller');
    const url = `${WIKIPEDIA_API}?action=query&list=search&srsearch=${encodeURIComponent(query)}&srlimit=${limit}&format=json&origin=*`;
    const resp = await fetchWithTimeout(url, { timeoutMs: opts.timeoutMs || CONFIG.defaultTimeoutMs, proxyUrl: proxy, signal });
    if (!resp.ok) throw new SearchEngineError('ENGINE_HTTP_ERROR', `Wikipedia HTTP ${resp.status}`, { status: resp.status });
    // Bound the JSON body as well: resp.json() buffers whatever the peer sends,
    // so one oversized or stalled response would hold fetch slots and memory.
    const raw = await readBodyBounded(resp, {
      maxBytes: 4 * 1024 * 1024,
      timeoutMs: opts.timeoutMs || CONFIG.defaultTimeoutMs,
      signal
    });
    let data;
    try {
      data = JSON.parse(raw || '{}');
    } catch (err) {
      throw new SearchEngineError('SEARCH_FAILED', `Wikipedia returned invalid JSON: ${err.message}`);
    }
    const results = (data.query?.search || []).map((r, i) => makeResult({
      title: r.title,
      url: `https://en.wikipedia.org/wiki/${encodeURIComponent(r.title.replace(/ /g, '_'))}`,
      snippet: normalizeWhitespace(r.snippet?.replace(/<[^>]+>/g, '') || ''),
      engine: 'wikipedia',
      rank: i + 1
    }));
    return uniqueByUrl(results, limit);
  } catch (err) {
    // A cancelled caller must stay cancelled all the way up the stack; wrapping
    // it as SEARCH_FAILED made an abandoned request look like an engine outage.
    if (err?.code === 'ABORTED' || signal?.aborted) throw abortError(signal, 'Wikipedia search aborted by caller');
    if (err instanceof SearchEngineError) throw err;
    throw new SearchEngineError('SEARCH_FAILED', err.message);
  }
}
