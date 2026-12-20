import { fetch } from 'undici';
import crypto from 'crypto';
import { CONFIG } from '../../config/index.js';
import { detectContentType } from './contentTypeDetector.js';
import { abortError } from '../../utils/abort.js';

export class DocumentFetcher {
  constructor(config = CONFIG.paperCache, { fetchSemaphore = null, assertHeavyAllowed = null } = {}) {
    this.config = config;
    this.fetchSemaphore = fetchSemaphore;
    this.assertHeavyAllowed = typeof assertHeavyAllowed === 'function' ? assertHeavyAllowed : null;
    this.userAgent = 'local-search-mcp/1.0 (paper content fetcher)';
  }

  async fetch(url, options = {}) {
    const { skipSemaphore = false, ...fetchOptions } = options;
    const externalSignal = fetchOptions.signal instanceof AbortSignal ? fetchOptions.signal : null;
    if (externalSignal?.aborted) throw abortError(externalSignal, 'paper download aborted by caller');

    // Paper downloads share the same process-wide fetch budget as fetch_page.
    // Without this gate, N MCP clients could each buffer a separate PDF while
    // the web-fetch queue looked idle, which defeats MAX_FETCH_CONCURRENCY on a
    // small host. The slot is held only for the actual download and extraction
    // handoff, never while the locator is doing API lookups. PaperContentKernel
    // acquires this same slot around download + extraction and passes
    // skipSemaphore so a maxConcurrent=1 semaphore cannot deadlock on itself.
    let release = null;
    try {
      this.assertHeavyAllowed?.();
      if (!skipSemaphore && this.fetchSemaphore) release = await this.fetchSemaphore.acquire(externalSignal);
      this.assertHeavyAllowed?.();
      return await this._fetchUnlocked(url, fetchOptions);
    } finally {
      release?.();
    }
  }

  async _fetchUnlocked(url, options = {}) {
    const {
      timeoutMs = 30000,
      maxBytes = this.config.fetchMaxBytes || 50 * 1024 * 1024,
      expectedType = null,
      signal: externalSignal = null
    } = options;
    const limitBytes = Number.isFinite(Number(maxBytes)) && Number(maxBytes) > 0
      ? Number(maxBytes)
      : 50 * 1024 * 1024;

    if (externalSignal?.aborted) throw abortError(externalSignal, 'paper download aborted by caller');

    const controller = new AbortController();
    const relayAbort = () => controller.abort(externalSignal?.reason ?? 'caller aborted request');
    if (externalSignal) {
      if (externalSignal.aborted) relayAbort();
      else externalSignal.addEventListener('abort', relayAbort, { once: true });
    }
    const timer = setTimeout(() => controller.abort(`paper download timeout after ${timeoutMs}ms`), timeoutMs);

    try {
      const res = await fetch(url, {
        method: 'GET',
        headers: {
          'user-agent': this.userAgent,
          'accept': 'application/pdf,text/html,application/xml,text/xml,application/tei+xml,*/*;q=0.8'
        },
        signal: controller.signal,
        redirect: 'follow'
      });

      if (!res.ok) {
        throw Object.assign(new Error(`HTTP ${res.status} fetching ${url}`), {
          code: 'FETCH_FAILED',
          status: res.status,
          url
        });
      }

      const contentType = res.headers.get('content-type') || '';
      const contentLength = parseInt(res.headers.get('content-length') || '0', 10);

      if (contentLength > limitBytes) {
        throw Object.assign(new Error(`Content too large: ${contentLength} bytes (max ${limitBytes})`), {
          code: 'FILE_TOO_LARGE',
          size: contentLength,
          maxSize: limitBytes,
          url
        });
      }

      const chunks = [];
      let totalBytes = 0;

      for await (const chunk of res.body) {
        if (externalSignal?.aborted) {
          if (typeof res.body.cancel === 'function') res.body.cancel().catch(() => {});
          throw abortError(externalSignal, 'paper download aborted by caller');
        }
        totalBytes += chunk.length;
        if (totalBytes > limitBytes) {
          if (typeof res.body.cancel === 'function') res.body.cancel().catch(() => {});
          throw Object.assign(new Error(`Download exceeded ${limitBytes} bytes`), {
            code: 'FILE_TOO_LARGE',
            size: totalBytes,
            maxSize: limitBytes,
            url
          });
        }
        chunks.push(chunk);
      }

      const buffer = Buffer.concat(chunks);
      const hash = crypto.createHash('sha256').update(buffer).digest('hex');
      const variant = detectContentType(url, contentType, buffer);

      if (expectedType && variant !== expectedType && variant !== 'raw/pdf') {
        console.warn(`[document-fetcher] expected ${expectedType}, got ${variant} for ${url}`);
      }

      return {
        buffer,
        hash,
        variant,
        mimeType: contentType.split(';')[0].trim().toLowerCase(),
        size: buffer.length,
        url: res.url || url,
        headers: Object.fromEntries(res.headers.entries())
      };
    } catch (err) {
      if (externalSignal?.aborted) throw abortError(externalSignal, 'paper download aborted by caller');
      if (controller.signal.aborted && err?.name === 'AbortError') {
        throw Object.assign(new Error(`paper download timed out after ${timeoutMs}ms`), {
          code: 'FETCH_TIMEOUT',
          url
        });
      }
      throw err;
    } finally {
      clearTimeout(timer);
      if (externalSignal) externalSignal.removeEventListener('abort', relayAbort);
    }
  }
}
