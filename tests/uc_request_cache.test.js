import test from 'node:test';
import assert from 'node:assert/strict';
import { RequestCache, stableCacheKey } from '../src/common/requestCache.js';

const tick = () => new Promise(resolve => setTimeout(resolve, 0));
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

test('cache keys are stable across object property order', () => {
  assert.equal(stableCacheKey('ns', { b: 1, a: [2, { d: 4, c: 3 }] }), stableCacheKey('ns', { a: [2, { c: 3, d: 4 }], b: 1 }));
  assert.notEqual(stableCacheKey('ns', { a: 1 }), stableCacheKey('other', { a: 1 }));
});

test('TTL expiry and LRU refresh behave as advertised', async () => {
  const cache = new RequestCache({ maxEntries: 2, maxBytes: 4096, maxEntryBytes: 2048, defaultTtlMs: 1000 });
  assert.equal(cache.set('a', 'A'), true);
  assert.equal(cache.get('a'), 'A');
  assert.equal(cache.set('b', 'B'), true);
  cache.get('a');
  cache.set('c', 'C');
  assert.equal(cache.get('b'), undefined, 'least recently used entry is evicted');
  assert.equal(cache.get('a'), 'A');

  cache.set('short', 'x', { ttlMs: 1 });
  await sleep(5);
  assert.equal(cache.get('short'), undefined);
  assert.ok(cache.snapshot().expired >= 1);
});

test('byte budget evicts old entries and oversized values are rejected', () => {
  const cache = new RequestCache({ maxEntries: 10, maxBytes: 1024, maxEntryBytes: 1024, defaultTtlMs: 1000 });
  assert.equal(cache.set('a', 'x'.repeat(600)), true);
  assert.equal(cache.set('b', 'y'.repeat(600)), true);
  assert.equal(cache.get('a'), undefined);
  assert.equal(cache.get('b'), 'y'.repeat(600));
  assert.equal(cache.set('too-big', 'z'.repeat(2000)), false);
  assert.equal(cache.snapshot().rejected_too_large, 1);
});

test('concurrent misses share one loader and return the same value', async () => {
  const cache = new RequestCache({ maxEntries: 10, maxBytes: 65536, maxEntryBytes: 32768, defaultTtlMs: 1000 });
  let calls = 0;
  const value = { ok: true };
  const loader = async () => {
    calls++;
    await tick();
    return value;
  };
  const [a, b] = await Promise.all([
    cache.getOrLoad('same', loader),
    cache.getOrLoad('same', loader)
  ]);
  assert.equal(calls, 1);
  assert.equal(a, value);
  assert.equal(b, value);
  assert.equal(cache.snapshot().coalesced, 1);
  assert.equal(cache.snapshot().loads, 1);
});

test('only successful cacheIf results are stored', async () => {
  const cache = new RequestCache({ maxEntries: 10, maxBytes: 65536, maxEntryBytes: 32768, defaultTtlMs: 1000 });
  let calls = 0;
  const loader = async () => { calls++; return 'value'; };
  await cache.getOrLoad('k', loader, { cacheIf: () => false });
  await cache.getOrLoad('k', loader, { cacheIf: () => false });
  assert.equal(calls, 2);
  assert.equal(cache.get('k'), undefined);

  await cache.getOrLoad('k', loader, { cacheIf: () => true });
  await cache.getOrLoad('k', loader, { cacheIf: () => true });
  assert.equal(calls, 3, 'a cached success is reused');
});

test('when every waiter aborts, the shared loader signal aborts too', async () => {
  const cache = new RequestCache({ maxEntries: 10, maxBytes: 65536, maxEntryBytes: 32768, defaultTtlMs: 1000 });
  let loaderSignal = null;
  const loader = signal => new Promise((_, reject) => {
    loaderSignal = signal;
    signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { code: 'ABORTED' })), { once: true });
  });
  const controllerA = new AbortController();
  const controllerB = new AbortController();
  const a = cache.getOrLoad('k', loader, { signal: controllerA.signal });
  const b = cache.getOrLoad('k', loader, { signal: controllerB.signal });
  await tick();
  controllerA.abort('gone');
  await assert.rejects(a, err => err.code === 'ABORTED');
  assert.equal(loaderSignal.aborted, false, 'one waiter remains');
  controllerB.abort('gone');
  await assert.rejects(b, err => err.code === 'ABORTED');
  assert.equal(loaderSignal.aborted, true);
  assert.equal(cache.snapshot().aborted_waiters, 2);
  await tick();
  await tick();
  assert.equal(cache.snapshot().inflight, 0);
});

test('close aborts and rejects in-flight waiters and clears entries', async () => {
  const cache = new RequestCache({ maxEntries: 10, maxBytes: 65536, maxEntryBytes: 32768, defaultTtlMs: 1000 });
  cache.set('old', 'value');
  const pending = cache.getOrLoad('k', signal => new Promise((_, reject) => {
    signal.addEventListener('abort', () => reject(Object.assign(new Error('closed'), { code: 'SHUTTING_DOWN' })), { once: true });
  }));
  await tick();
  cache.close();
  await assert.rejects(pending, err => err.code === 'SHUTTING_DOWN');
  assert.equal(cache.snapshot().entries, 0);
  assert.equal(cache.snapshot().inflight, 0);
});
