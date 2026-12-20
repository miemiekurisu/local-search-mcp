// Bounded, cancellable counting semaphore.
//
// The page pool already owns a one-resource (page) budget. Direct HTTP/PDF fetches
// had no equivalent: any number of MCP clients could download and parse at the
// same time, which is how a 3.7 GB host reaches OOM even while the browser queue
// looks idle. This primitive is intentionally small and dependency-free: a fixed
// concurrency limit, a bounded FIFO wait queue, and abort/timeout handling.
import { abortError, signalRemainingMs } from '../utils/abort.js';

export class Semaphore {
  constructor({
    name = 'resource',
    maxConcurrent = 1,
    maxQueued = 8,
    timeoutMs = 15000,
    busyCode = 'RESOURCE_BUSY'
  } = {}) {
    this.name = name;
    this.maxConcurrent = Math.max(1, Math.floor(maxConcurrent));
    this.maxQueued = Math.max(0, Math.floor(maxQueued));
    this.timeoutMs = Math.max(1, Math.floor(timeoutMs));
    this.busyCode = busyCode;
    this.active = 0;
    this.waiters = [];
    this._closed = false;
  }

  status() {
    return {
      name: this.name,
      active: this.active,
      max_concurrent: this.maxConcurrent,
      queued: this.waiters.length,
      max_queued: this.maxQueued,
      timeout_ms: this.timeoutMs,
      closed: this._closed
    };
  }

  acquire(signal = null) {
    if (this._closed) {
      return Promise.reject(Object.assign(new Error(`${this.name} is closed`), { code: 'SHUTTING_DOWN' }));
    }
    if (signal?.aborted) return Promise.reject(abortError(signal, `${this.name} wait aborted`));
    if (this.active < this.maxConcurrent && this.waiters.length === 0) {
      this.active++;
      return Promise.resolve(this._release());
    }
    if (this.waiters.length >= this.maxQueued) {
      return Promise.reject(Object.assign(
        new Error(`${this.name} queue is full (${this.waiters.length} waiting for ${this.maxConcurrent} slots)`),
        { code: this.busyCode, details: this.status() }
      ));
    }

    const remainingMs = signalRemainingMs(signal);
    const waitMs = remainingMs === null ? this.timeoutMs : Math.min(this.timeoutMs, remainingMs);
    if (remainingMs !== null && waitMs <= 0) {
      return Promise.reject(Object.assign(
        new Error(`${this.name} has no time left to wait for a slot`),
        { code: this.busyCode, details: this.status() }
      ));
    }

    return new Promise((resolve, reject) => {
      const waiter = { resolve, reject, settled: false, timer: null, signal: signal || null, onAbort: null };
      const drop = () => {
        waiter.settled = true;
        if (waiter.timer) clearTimeout(waiter.timer);
        if (waiter.signal && waiter.onAbort) waiter.signal.removeEventListener('abort', waiter.onAbort);
        const idx = this.waiters.indexOf(waiter);
        if (idx !== -1) this.waiters.splice(idx, 1);
      };
      waiter.onAbort = () => {
        if (waiter.settled) return;
        drop();
        reject(abortError(signal, `${this.name} wait aborted`));
      };
      waiter.timer = setTimeout(() => {
        if (waiter.settled) return;
        drop();
        reject(Object.assign(
          new Error(`${this.name} queue timed out after ${waitMs}ms`),
          { code: this.busyCode, details: this.status() }
        ));
      }, waitMs);
      if (waiter.timer?.unref) waiter.timer.unref();
      if (waiter.signal) waiter.signal.addEventListener('abort', waiter.onAbort, { once: true });
      this.waiters.push(waiter);
    });
  }

  _release() {
    let done = false;
    return () => {
      if (done) return;
      done = true;
      if (this.active > 0) this.active--;
      while (!this._closed && this.active < this.maxConcurrent && this.waiters.length > 0) {
        const waiter = this.waiters.shift();
        if (waiter.settled) continue;
        waiter.settled = true;
        if (waiter.timer) clearTimeout(waiter.timer);
        if (waiter.signal && waiter.onAbort) waiter.signal.removeEventListener('abort', waiter.onAbort);
        this.active++;
        waiter.resolve(this._release());
        return;
      }
    };
  }

  close() {
    this._closed = true;
    for (const waiter of this.waiters.splice(0, this.waiters.length)) {
      if (waiter.settled) continue;
      waiter.settled = true;
      if (waiter.timer) clearTimeout(waiter.timer);
      if (waiter.signal && waiter.onAbort) waiter.signal.removeEventListener('abort', waiter.onAbort);
      waiter.reject(Object.assign(new Error(`${this.name} is closed`), { code: 'SHUTTING_DOWN' }));
    }
  }
}
