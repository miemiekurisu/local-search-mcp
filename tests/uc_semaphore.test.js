import test from 'node:test';
import assert from 'node:assert/strict';
import { Semaphore } from '../src/common/semaphore.js';
import { markSignalDeadline } from '../src/utils/abort.js';

const tick = () => new Promise(resolve => setTimeout(resolve, 0));

test('semaphore caps concurrency and wakes waiters in FIFO order', async () => {
  const sem = new Semaphore({ name: 'slot', maxConcurrent: 1, maxQueued: 4, timeoutMs: 1000 });
  const first = await sem.acquire();
  assert.equal(sem.status().active, 1);

  const order = [];
  const second = sem.acquire().then(release => { order.push(2); return release; });
  const third = sem.acquire().then(release => { order.push(3); return release; });
  await tick();
  assert.equal(sem.status().queued, 2);

  first();
  const secondRelease = await second;
  assert.deepEqual(order, [2]);
  assert.equal(sem.status().active, 1);

  secondRelease();
  const thirdRelease = await third;
  assert.deepEqual(order, [2, 3]);
  thirdRelease();
  assert.equal(sem.status().active, 0);
});

test('semaphore rejects overflow instead of parking an unbounded queue', async () => {
  const sem = new Semaphore({ name: 'slot', maxConcurrent: 1, maxQueued: 0, timeoutMs: 1000 });
  const release = await sem.acquire();
  await assert.rejects(sem.acquire(), err => {
    assert.equal(err.code, 'RESOURCE_BUSY');
    assert.match(err.message, /queue is full/);
    return true;
  });
  release();
});

test('an aborted waiter leaves the queue and never consumes the hand-off', async () => {
  const sem = new Semaphore({ name: 'slot', maxConcurrent: 1, maxQueued: 2, timeoutMs: 1000 });
  const release = await sem.acquire();
  const controller = new AbortController();
  const waiting = sem.acquire(controller.signal);
  await tick();
  assert.equal(sem.status().queued, 1);
  controller.abort('caller gone');
  await assert.rejects(waiting, err => err.code === 'ABORTED');
  assert.equal(sem.status().queued, 0);

  // Releasing must not hand the slot to the aborted waiter.
  release();
  assert.equal(sem.status().active, 0);
});

test('a queued waiter times out with the busy code', async () => {
  const sem = new Semaphore({ name: 'slot', maxConcurrent: 1, maxQueued: 1, timeoutMs: 10 });
  const release = await sem.acquire();
  await assert.rejects(sem.acquire(), err => {
    assert.equal(err.code, 'RESOURCE_BUSY');
    assert.match(err.message, /timed out/);
    return true;
  });
  assert.equal(sem.status().queued, 0);
  release();
});

test('an exhausted caller budget fails before joining the queue', async () => {
  const sem = new Semaphore({ name: 'slot', maxConcurrent: 1, maxQueued: 1, timeoutMs: 1000 });
  const release = await sem.acquire();
  const controller = new AbortController();
  markSignalDeadline(controller.signal, 1);
  await new Promise(resolve => setTimeout(resolve, 5));
  await assert.rejects(sem.acquire(controller.signal), err => {
    assert.equal(err.code, 'RESOURCE_BUSY');
    assert.match(err.message, /no time left/);
    return true;
  });
  release();
});

test('release is idempotent and close rejects waiters and new callers', async () => {
  const sem = new Semaphore({ name: 'slot', maxConcurrent: 1, maxQueued: 2, timeoutMs: 1000 });
  const release = await sem.acquire();
  const waiting = sem.acquire();
  sem.close();
  await assert.rejects(waiting, err => err.code === 'SHUTTING_DOWN');
  await assert.rejects(sem.acquire(), err => err.code === 'SHUTTING_DOWN');
  release();
  release();
  assert.equal(sem.status().active, 0);
});