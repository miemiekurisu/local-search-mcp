import { CONFIG } from '../config/index.js';
import { fetchWithTimeout, readBodyBounded } from '../utils/http.js';
import { abortError } from '../utils/abort.js';
import { makeResult } from './base.js';

const BRAVE_API_KEY = process.env.BRAVE_API_KEY;
const TAVILY_API_KEY = process.env.TAVILY_API_KEY;
const EXA_API_KEY = process.env.EXA_API_KEY;
const GOOGLE_API_KEY = process.env.GOOGLE_API_KEY;
const GOOGLE_SEARCH_ENGINE_ID = process.env.GOOGLE_SEARCH_ENGINE_ID;
const ENABLE_GOOGLE_API_FALLBACK = process.env.ENABLE_GOOGLE_API_FALLBACK === 'true';

const FALLBACK_APIS = ['brave', 'tavily', 'exa', ...(ENABLE_GOOGLE_API_FALLBACK ? ['google'] : [])];

export async function searchViaApi(apiName, query, limit = 10, opts = {}) {
  const signal = opts.signal instanceof AbortSignal ? opts.signal : null;
  if (signal?.aborted) throw abortError(signal, `Fallback API ${apiName} aborted by caller`);
  switch (apiName) {
    case 'brave':
      return await searchBrave(query, limit, signal);
    case 'tavily':
      return await searchTavily(query, limit, signal);
    case 'exa':
      return await searchExa(query, limit, signal);
    case 'google':
      return await searchGoogleApi(query, limit, signal);
    default:
      return [];
  }
}

// Fallback APIs are paid endpoints, but their JSON is still an external body:
// keep the read bounded and cancellable instead of letting resp.json() buffer
// an unbounded stream after the client has already disconnected.
async function readJsonBounded(resp, signal) {
  const text = await readBodyBounded(resp, { maxBytes: 4 * 1024 * 1024, timeoutMs: 15000, signal });
  try {
    return JSON.parse(text || '{}');
  } catch {
    return {};
  }
}

async function searchBrave(query, limit, signal = null) {
  if (!BRAVE_API_KEY) return [];
  const url = `https://api.search.brave.com/res/v1/web/search?q=${encodeURIComponent(query)}&count=${limit}`;
  const resp = await fetchWithTimeout(url, {
    timeoutMs: CONFIG.defaultTimeoutMs,
    headers: { 'Accept': 'application/json', 'X-Brave-Key': BRAVE_API_KEY },
    signal
  });
  if (!resp.ok) return [];
  const data = await readJsonBounded(resp, signal);
  if (!data.web || !data.web.results) return [];
  return data.web.results.map((item, i) => makeResult({
    title: item.title || '',
    url: item.url || '',
    snippet: item.description || '',
    engine: 'brave',
    rank: i + 1
  }));
}

async function searchTavily(query, limit, signal = null) {
  if (!TAVILY_API_KEY) return [];
  const url = 'https://api.tavily.com/search';
  const body = JSON.stringify({
    api_key: TAVILY_API_KEY,
    query,
    max_results: limit,
    include_answer: false,
    include_raw_content: false,
    include_images: false
  });
  const resp = await fetchWithTimeout(url, {
    timeoutMs: CONFIG.defaultTimeoutMs,
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body,
    signal
  });
  if (!resp.ok) return [];
  const data = await readJsonBounded(resp, signal);
  if (!data.results || !Array.isArray(data.results)) return [];
  return data.results.map((item, i) => makeResult({
    title: item.title || '',
    url: item.url || '',
    snippet: item.content || '',
    engine: 'tavily',
    rank: i + 1
  }));
}

async function searchExa(query, limit, signal = null) {
  if (!EXA_API_KEY) return [];
  const url = 'https://api.exa.ai/search';
  const body = JSON.stringify({
    query,
    num_results: limit,
    include_domains: [],
    exclude_domains: []
  });
  const resp = await fetchWithTimeout(url, {
    timeoutMs: CONFIG.defaultTimeoutMs,
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-api-key': EXA_API_KEY },
    body,
    signal
  });
  if (!resp.ok) return [];
  const data = await readJsonBounded(resp, signal);
  if (!data.results || !Array.isArray(data.results)) return [];
  return data.results.map((item, i) => makeResult({
    title: item.title || '',
    url: item.url || '',
    snippet: item.text || '',
    engine: 'exa',
    rank: i + 1
  }));
}

async function searchGoogleApi(query, limit, signal = null) {
  if (!GOOGLE_API_KEY || !GOOGLE_SEARCH_ENGINE_ID) return [];
  const url = `https://www.googleapis.com/customsearch/v1?key=${GOOGLE_API_KEY}&cx=${GOOGLE_SEARCH_ENGINE_ID}&q=${encodeURIComponent(query)}&num=${limit}`;
  const resp = await fetchWithTimeout(url, { timeoutMs: CONFIG.defaultTimeoutMs, signal });
  if (!resp.ok) return [];
  const data = await readJsonBounded(resp, signal);
  if (!data.items || !Array.isArray(data.items)) return [];
  return data.items.map((item, i) => makeResult({
    title: item.title || '',
    url: item.link || '',
    snippet: item.snippet || '',
    engine: 'google',
    rank: i + 1
  }));
}

export async function searchWithFallbacks(query, limit, failedEngines = [], signal = null) {
  const callerSignal = signal instanceof AbortSignal ? signal : null;
  if (callerSignal?.aborted) return null;
  const apiKeyExists = BRAVE_API_KEY || TAVILY_API_KEY || EXA_API_KEY || (ENABLE_GOOGLE_API_FALLBACK && GOOGLE_API_KEY);
  if (!apiKeyExists) return null;
  
  const available = FALLBACK_APIS.filter(api => !failedEngines.includes(api));
  
  for (const api of available) {
    // A client that disconnected while we were trying the previous provider
    // must not trigger another paid request just to discard the answer.
    if (callerSignal?.aborted) return null;
    const results = await searchViaApi(api, query, limit, { signal: callerSignal });
    if (results.length > 0) return { results, via: api };
  }
  
  return null;
}
