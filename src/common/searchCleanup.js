import { canonicalEngineId } from '../engines/index.js';

// Engines that can leave a search context or a parked page behind. Keeping this
// list in one place makes the MCP and HTTP surfaces release the same resources;
// otherwise a REST caller could keep the visible Chromium alive after the MCP
// path had already learned to close it.
const BROWSER_ENGINE_IDS = new Set(['google', 'bing', 'chatgpt', 'deepseek', 'duckduckgo', 'duckai']);

export function resolveEngineIds(engines, registry) {
  const requested = (Array.isArray(engines) ? engines : engines == null ? [] : [engines])
    .map(canonicalEngineId)
    .filter(Boolean);
  const defaults = () => {
    const configured = registry?.defaultSearchEngines?.();
    return (Array.isArray(configured) && configured.length > 0 ? configured : ['duckduckgo', 'wikipedia'])
      .map(canonicalEngineId);
  };
  if (requested.length === 0 || requested.includes('auto')) return defaults();
  if (requested.includes('default')) {
    return [...new Set([...defaults(), ...requested.filter(e => e !== 'default' && e !== 'auto')])];
  }
  return [...new Set(requested)];
}

export function browserEngineIds(engines, registry) {
  return resolveEngineIds(engines, registry).filter(id => BROWSER_ENGINE_IDS.has(id));
}

// Best-effort by design: a closed Playwright context or a pool in shutdown must
// never turn a successful search into an error. The result is useful for tests
// and for a future diagnostic endpoint, but callers do not need to inspect it.
export async function safeReleaseSearchResources(pool, registry, engines) {
  try {
    if (!pool || typeof pool.releaseSearchResources !== 'function') {
      return { released: false, reason: 'unavailable' };
    }
    const used = browserEngineIds(engines, registry);
    if (used.length === 0) return { released: false, reason: 'no_browser_engine' };
    const interactive = used.find((engine) => pool.sessionStatus?.(engine)?.interactive_page_url);
    if (interactive) return { released: false, reason: 'interactive_page', engine: interactive };
    return await pool.releaseSearchResources();
  } catch (err) {
    return { released: false, reason: 'error', message: err?.message || String(err) };
  }
}
