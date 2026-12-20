// Bounded, cancellable FIFO mutex for one non-reentrant resource.
//
// Some work cannot be parallelised at all: the ChatGPT engine drives a single
// Chrome-DevTools-MCP client with one selected tab, so two concurrent searches
// would type into the same composer and each read the other reply. That engine
// also bypasses the browser page-slot semaphore, so without a lock of its own an
// arbitrary number of clients could pile onto the same tab. The queue is bounded
// on purpose: past the limit a caller gets a busy error with a retry hint rather
// than waiting behind a stuck conversation nobody can cancel.
import { abortError, signalRemainingMs } from '../utils/abort.js';

export class ExclusiveQueue {
  constructor({ name = 'resource', maxQueued = 4, busyCode = 'RESOURCE_BUSY', timeoutMs = 0 } = {}) {
    this.name = name;
    this.maxQueued = maxQueued;
    this.busyCode = busyCode;
    // A queue position is only useful while the caller still has time to consume
    // the resource. 0 keeps the historical open-ended behaviour for users that
    // do not opt in (e.g. an interactive manual-recovery tab).
    this.timeoutMs = Math.max(0, Math.floor(timeoutMs));
    this.busy = false;
    this.waiters = [];
  }

  status() {
    return {
      name: this.name,
      busy: this.busy,
      queued: this.waiters.length,
      max_queued: this.maxQueued,
      timeout_ms: this.timeoutMs
    };
  }

  // Resolves with an idempotent release function. Like the page-slot semaphore the
  // lock travels with the hand-off, so a release can never free a slot twice.
  acquire(signal = null) {
    if (signal?.aborted) return Promise.reject(abortError(signal, `${this.name} wait aborted`));
    if (!this.busy && this.waiters.length === 0) {
      this.busy = true;
      return Promise.resolve(this._release());
    }
    if (this.waiters.length >= this.maxQueued) {
      return Promise.reject(Object.assign(
        new Error(`${this.name} is busy (${this.waiters.length} waiting); try again later`),
        { code: this.busyCode, details: this.status() }
      ));
    }
    const remainingMs = signalRemainingMs(signal);
    const waitMs = remainingMs === null
      ? (this.timeoutMs || null)
      : Math.min(this.timeoutMs || remainingMs, remainingMs);
    if (waitMs !== null && waitMs <= 0) {
      return Promise.reject(Object.assign(
        new Error(`${this.name} has no time left to wait for the resource`),
        { code: this.busyCode, details: { ...this.status(), budget_ms: 0 } }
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
      if (waitMs !== null) {
        waiter.timer = setTimeout(() => {
          if (waiter.settled) return;
          drop();
          reject(Object.assign(
            new Error(`${this.name} queue timed out after ${waitMs}ms`),
            { code: this.busyCode, details: { ...this.status(), waited_ms: waitMs } }
          ));
        }, waitMs);
        if (waiter.timer?.unref) waiter.timer.unref();
      }
      if (waiter.signal) waiter.signal.addEventListener('abort', waiter.onAbort, { once: true });
      this.waiters.push(waiter);
    });
  }

  _release() {
    let done = false;
    return () => {
      if (done) return;
      done = true;
      while (this.waiters.length > 0) {
        const waiter = this.waiters.shift();
        if (waiter.settled) continue;
        waiter.settled = true;
        if (waiter.timer) clearTimeout(waiter.timer);
        if (waiter.signal && waiter.onAbort) waiter.signal.removeEventListener('abort', waiter.onAbort);
        this.busy = true; // handed straight over, never observed as idle
        waiter.resolve(this._release());
        return;
      }
      this.busy = false;
    };
  }
}
