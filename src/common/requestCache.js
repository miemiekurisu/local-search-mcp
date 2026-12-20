// In-process request coalescing cache: TTL + LRU + single-flight.
//
// Several coding agents routinely ask the same question at the same time. Without
// coalescing every copy opens its own browser page (or PDF download), which turns
// a one-slot browser pool into a queue of identical work. This cache is deliberately
// local and dependency-free -- no Redis, no daemon, no extra container.
//
// Important properties:
//  - Only successful results are cached (the caller decides via cacheIf).
//  - Entries are bounded by both count and estimated bytes.
//  - Concurrent misses share one loader; every waiter keeps its own abort signal.
//  - When the last waiter aborts, the shared loader's signal is aborted too, so the
//    underlying search/fetch stops instead of running for nobody.
import { abortError } from '../utils/abort.js';

function estimateBytes(value) {
  if (typeof value === 'string') return Buffer.byteLength(value);
  try {
    return Buffer.byteLength(JSON.stringify(value));
  } catch {
    return Number.POSITIVE_INFINITY;
  }
}

export function stableCacheKey(namespace, value) {
  return `${namespace}:${stableStringify(value)}`;
}

function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map(key => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(',')}}`;
}

export class RequestCache {
  constructor({
    name = 'requests',
    maxEntries = 200,
    maxBytes = 32 * 1024 * 1024,
    maxEntryBytes = 4 * 1024 * 1024,
    defaultTtlMs = 30000
  } = {}) {
    this.name = name;
    this.maxEntries = Math.max(1, Math.floor(maxEntries));
    this.maxBytes = Math.max(1024, Math.floor(maxBytes));
    this.maxEntryBytes = Math.max(1024, Math.min(Math.floor(maxEntryBytes), this.maxBytes));
    this.defaultTtlMs = Math.max(1, Math.floor(defaultTtlMs));
    this.entries = new Map();
    this.inflight = new Map();
    this.totalBytes = 0;
    this.stats = {
      hits: 0,
      misses: 0,
      coalesced: 0,
      loads: 0,
      errors: 0,
      expired: 0,
      evictions: 0,
      rejected_too_large: 0,
      aborted_waiters: 0
    };
  }

  get(key) {
    const entry = this.entries.get(key);
    if (!entry) {
      this.stats.misses++;
      return undefined;
    }
    if (Date.now() >= entry.expiresAt) {
      this._delete(key);
      this.stats.expired++;
      this.stats.misses++;
      return undefined;
    }
    // Map insertion order is the LRU order: refresh on every hit.
    this.entries.delete(key);
    this.entries.set(key, entry);
    this.stats.hits++;
    return entry.value;
  }

  set(key, value, { ttlMs = this.defaultTtlMs, maxEntryBytes = this.maxEntryBytes } = {}) {
    const bytes = estimateBytes(value);
    if (!Number.isFinite(bytes) || bytes > maxEntryBytes || bytes > this.maxBytes) {
      this.stats.rejected_too_large++;
      return false;
    }
    this._delete(key);
    this.entries.set(key, {
      value,
      bytes,
      createdAt: Date.now(),
      expiresAt: Date.now() + Math.max(1, Math.floor(ttlMs)),
      hits: 0
    });
    this.totalBytes += bytes;
    while (this.entries.size > this.maxEntries || this.totalBytes > this.maxBytes) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey === undefined) break;
      this._delete(oldestKey);
      this.stats.evictions++;
    }
    return true;
  }

  async getOrLoad(key, loader, {
    ttlMs = this.defaultTtlMs,
    maxEntryBytes = this.maxEntryBytes,
    signal = null,
    cacheIf = () => true
  } = {}) {
    if (signal?.aborted) throw abortError(signal, 'request aborted before cache lookup');
    const cached = this.get(key);
    if (cached !== undefined) return cached;

    let flight = this.inflight.get(key);
    // A settled flight is only a coalescing target while it is still in the map
    // for the same tick. Once it has finished, a caller that arrives later must
    // not inherit an uncached result (cacheIf may have rejected storing it).
    if (flight?.settled) {
      this.inflight.delete(key);
      flight = null;
    }
    if (flight?.controller.signal.aborted) {
      // The previous loader was abandoned by all of its waiters. Do not make a new
      // caller join a dead flight; start a fresh one.
      this.inflight.delete(key);
      flight = null;
    }
    if (flight) {
      this.stats.coalesced++;
      return await this._join(flight, signal);
    }

    const controller = new AbortController();
    const waiters = new Set();
    flight = {
      controller,
      waiters,
      settled: false,
      value: undefined,
      error: null,
      finish: (error, value) => {
        if (flight.settled) return;
        flight.settled = true;
        flight.error = error || null;
        flight.value = value;
        for (const waiter of waiters) {
          if (waiter.settled) continue;
          waiter.settled = true;
          if (waiter.signal && waiter.onAbort) waiter.signal.removeEventListener('abort', waiter.onAbort);
          if (error) waiter.reject(error);
          else waiter.resolve(value);
        }
        waiters.clear();
      }
    };
    this.inflight.set(key, flight);
    this.stats.loads++;

    Promise.resolve()
      .then(() => loader(controller.signal, key))
      .then((value) => {
        if (!controller.signal.aborted && cacheIf(value)) {
          this.set(key, value, { ttlMs, maxEntryBytes });
        }
        flight.finish(null, value);
      })
      .catch((err) => {
        this.stats.errors++;
        flight.finish(err);
      })
      .finally(() => {
        if (this.inflight.get(key) === flight) this.inflight.delete(key);
      });

    return await this._join(flight, signal);
  }

  _join(flight, signal) {
    if (flight.settled) {
      return flight.error ? Promise.reject(flight.error) : Promise.resolve(flight.value);
    }
    return new Promise((resolve, reject) => {
      const waiter = { resolve, reject, settled: false, signal: signal || null, onAbort: null };
      waiter.onAbort = () => {
        if (waiter.settled) return;
        waiter.settled = true;
        flight.waiters.delete(waiter);
        this.stats.aborted_waiters++;
        reject(abortError(signal, 'request-cache waiter aborted'));
        if (flight.waiters.size === 0 && !flight.settled) {
          flight.controller.abort('all request-cache waiters aborted');
        }
      };
      if (waiter.signal) {
        if (waiter.signal.aborted) {
          waiter.onAbort();
          return;
        }
        waiter.signal.addEventListener('abort', waiter.onAbort, { once: true });
      }
      flight.waiters.add(waiter);
    });
  }

  _delete(key) {
    const entry = this.entries.get(key);
    if (!entry) return;
    this.entries.delete(key);
    this.totalBytes = Math.max(0, this.totalBytes - entry.bytes);
  }

  clear() {
    this.entries.clear();
    this.totalBytes = 0;
  }

  snapshot() {
    return {
      name: this.name,
      entries: this.entries.size,
      bytes: this.totalBytes,
      max_entries: this.maxEntries,
      max_bytes: this.maxBytes,
      max_entry_bytes: this.maxEntryBytes,
      inflight: this.inflight.size,
      ...this.stats
    };
  }

  close() {
    for (const flight of this.inflight.values()) {
      flight.controller.abort('request cache closed');
      flight.finish(Object.assign(new Error('request cache closed'), { code: 'SHUTTING_DOWN' }));
    }
    this.inflight.clear();
    this.clear();
  }
}
