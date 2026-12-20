import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { MemoryGuard, createMemoryGuardFromEnv, computeCgroupPressure } from '../src/common/memoryGuard.js';
import { resolveMemoryWatermarks } from '../src/common/memoryThresholds.js';

const tick = () => new Promise(resolve => setTimeout(resolve, 0));

function withEnv(overrides, fn) {
  const previous = new Map();
  for (const [key, value] of Object.entries(overrides)) {
    previous.set(key, process.env[key]);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    return fn();
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

function configMemoryGuard(env) {
  const configUrl = new URL('../src/config/index.js', import.meta.url).href;
  const script = `const { CONFIG } = await import(${JSON.stringify(configUrl)}); console.log(JSON.stringify(CONFIG.memoryGuard));`;
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: process.cwd(),
    env: { ...process.env, ...env },
    encoding: 'utf8'
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  return JSON.parse(result.stdout.trim().split(/\r?\n/).at(-1));
}

test('snapshot reports bounded cgroup/system/process fields', () => {
  const guard = new MemoryGuard({ snapshotCacheMs: 0 });
  const snapshot = guard.snapshot({ fresh: true });
  assert.ok(['normal', 'high', 'critical'].includes(snapshot.level));
  assert.ok(snapshot.pressure >= 0 && snapshot.pressure <= 1);
  assert.ok(snapshot.system.total > 0);
  assert.ok(snapshot.process.rss > 0);
  assert.equal(typeof snapshot.cgroup.ratio, 'number');
  guard.close();
});

test('assertHeavyAllowed passes normal, trims high, and refuses critical', async () => {
  const guard = new MemoryGuard({ highWatermark: 0.5, criticalWatermark: 0.9, snapshotCacheMs: 0, minReliefIntervalMs: 1 });
  let reliefs = 0;
  guard.onRelief = async () => { reliefs++; };

  guard.snapshot = () => ({ level: 'normal', pressure: 0.1 });
  assert.equal(guard.assertHeavyAllowed().level, 'normal');
  assert.equal(reliefs, 0);

  guard.snapshot = () => ({ level: 'high', pressure: 0.8 });
  assert.equal(guard.assertHeavyAllowed().level, 'high');
  await tick();
  assert.equal(reliefs, 1);

  guard.snapshot = () => ({ level: 'critical', pressure: 0.95 });
  assert.throws(() => guard.assertHeavyAllowed(), err => {
    assert.equal(err.code, 'MEMORY_PRESSURE');
    assert.match(err.message, /refusing new heavy work/);
    return true;
  });
});

test('relief is rate-limited, never overlaps, and records callback errors', async () => {
  const guard = new MemoryGuard({ minReliefIntervalMs: 1000, snapshotCacheMs: 0 });
  let calls = 0;
  let release;
  guard.onRelief = () => {
    calls++;
    return new Promise(resolve => { release = resolve; });
  };

  const running = guard.relieve({ level: 'high' });
  await tick();
  const overlapping = await guard.relieve({ level: 'high' });
  assert.equal(overlapping.reason, 'already_running');
  release();
  assert.equal((await running).relieved, true);
  assert.equal(calls, 1);

  const limited = await guard.relieve({ level: 'high' });
  assert.equal(limited.reason, 'rate_limited');
  assert.equal(calls, 1);

  const failing = new MemoryGuard({ minReliefIntervalMs: 1, snapshotCacheMs: 0 });
  failing.onRelief = async () => { throw new Error('relief boom'); };
  const result = await failing.relieve({ level: 'high' });
  assert.equal(result.reason, 'callback_error');
  assert.match(failing.status().last_error, /relief boom/);
});

test('check reports the current level and start/close manage the timer once', () => {
  const guard = new MemoryGuard({ snapshotCacheMs: 0 });
  guard.snapshot = () => ({ level: 'critical', pressure: 0.95, process: { rss: 1 } });
  guard.onRelief = async () => {};
  assert.equal(guard.check().level, 'critical');
  guard.start();
  const timer = guard._timer;
  guard.start();
  assert.equal(guard._timer, timer, 'second start is a no-op');
  guard.close();
  assert.equal(guard._timer, null);
});

test('empty memory env values fall back to safe defaults', () => {
  withEnv({ LOW_POWER_DEVICE: 'false', MEMORY_HIGH_WATERMARK: '', MEMORY_CRITICAL_WATERMARK: '' }, () => {
    const guard = createMemoryGuardFromEnv(null);
    assert.equal(guard.highWatermark, 0.85);
    assert.equal(guard.criticalWatermark, 0.94);
    guard.close();
  });
});

test('memory watermark resolver applies low-power defaults, clamps input, and preserves hysteresis', () => {
  assert.deepEqual(resolveMemoryWatermarks({ lowPower: false, warn: null }), {
    highWatermark: 0.85,
    criticalWatermark: 0.94
  });
  assert.deepEqual(resolveMemoryWatermarks({ lowPower: true, warn: null }), {
    highWatermark: 0.75,
    criticalWatermark: 0.86
  });
  assert.deepEqual(resolveMemoryWatermarks({
    lowPower: true,
    highRaw: '0.18',
    criticalRaw: '0.30',
    warn: null
  }), {
    highWatermark: 0.5,
    criticalWatermark: 0.55
  });

  const raised = resolveMemoryWatermarks({
    lowPower: false,
    highRaw: '0.95',
    criticalRaw: '0.90',
    warn: null
  });
  assert.equal(raised.highWatermark, 0.95);
  assert.equal(raised.criticalWatermark, 0.96);

  const capped = resolveMemoryWatermarks({ lowPower: false, highRaw: '0.99', warn: null });
  assert.equal(capped.highWatermark, 0.99);
  assert.equal(capped.criticalWatermark, 0.995);
  assert.ok(capped.criticalWatermark > capped.highWatermark);
});

test('createMemoryGuardFromEnv and config share low-power defaults and clamping', () => {
  withEnv({
    LOW_POWER_DEVICE: 'true',
    MEMORY_HIGH_WATERMARK: '',
    MEMORY_CRITICAL_WATERMARK: ''
  }, () => {
    const guard = createMemoryGuardFromEnv(null);
    assert.equal(guard.highWatermark, 0.75);
    assert.equal(guard.criticalWatermark, 0.86);
    guard.close();
  });

  withEnv({
    LOW_POWER_DEVICE: 'true',
    MEMORY_HIGH_WATERMARK: '0.18',
    MEMORY_CRITICAL_WATERMARK: '0.30'
  }, () => {
    const guard = createMemoryGuardFromEnv(null);
    assert.equal(guard.highWatermark, 0.5);
    assert.equal(guard.criticalWatermark, 0.55);
    guard.close();
  });

  const lowPower = configMemoryGuard({
    LOW_POWER_DEVICE: 'true',
    MEMORY_HIGH_WATERMARK: '',
    MEMORY_CRITICAL_WATERMARK: ''
  });
  assert.equal(lowPower.highWatermark, 0.75);
  assert.equal(lowPower.criticalWatermark, 0.86);

  const desktop = configMemoryGuard({
    LOW_POWER_DEVICE: 'false',
    MEMORY_HIGH_WATERMARK: '',
    MEMORY_CRITICAL_WATERMARK: ''
  });
  assert.equal(desktop.highWatermark, 0.85);
  assert.equal(desktop.criticalWatermark, 0.94);
});

test('cgroup pressure excludes reclaimable inactive_file page cache', () => {
  const cached = computeCgroupPressure({ current: 900, max: 1000, inactiveFile: 300 });
  assert.equal(cached.measured, true);
  assert.equal(cached.reclaimable, 300);
  assert.equal(cached.workingSet, 600);
  assert.equal(cached.ratio, 0.6);

  const noStat = computeCgroupPressure({ current: 900, max: 1000 });
  assert.equal(noStat.ratio, 0.9);

  const overReported = computeCgroupPressure({ current: 100, max: 1000, inactiveFile: 500 });
  assert.equal(overReported.reclaimable, 100, 'reclaimable never exceeds current');
  assert.equal(overReported.workingSet, 0);

  assert.deepEqual(computeCgroupPressure({ current: null, max: 1000 }), {
    measured: false, workingSet: null, reclaimable: 0, ratio: 0
  });
});

test('snapshot exposes raw current and reclaimable working set separately', () => {
  const guard = new MemoryGuard({ snapshotCacheMs: 0 });
  const snapshot = guard.snapshot({ fresh: true });
  assert.ok('current' in snapshot.cgroup);
  assert.ok('inactive_file' in snapshot.cgroup);
  assert.ok('working_set' in snapshot.cgroup);
  assert.ok('reclaimable' in snapshot.cgroup);
  guard.close();
});
