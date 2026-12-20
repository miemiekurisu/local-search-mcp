// Cgroup-aware memory pressure guard.
//
// A container without a memory limit lets Chromium and Node fight the host until
// the kernel OOM-killer picks a victim; the user experiences a silent freeze and
// a container restart. This guard reads the real cgroup counters (v2 and v1) plus
// /proc/meminfo, and does three bounded things:
//   1. normal pressure: only observe and report;
//   2. high pressure: trim caches / idle pages via a caller callback;
//   3. critical pressure: reject new heavy work before it can OOM the container.
//
// It never allocates based on the measured values and never runs an unbounded loop.
import fs from 'fs';
import os from 'os';
import { resolveMemoryWatermarks, MEMORY_WATERMARK_LIMITS } from './memoryThresholds.js';

const CGROUP_V2_CURRENT = '/sys/fs/cgroup/memory.current';
const CGROUP_V2_MAX = '/sys/fs/cgroup/memory.max';
const CGROUP_V2_STAT = '/sys/fs/cgroup/memory.stat';
const CGROUP_V1_CURRENT = '/sys/fs/cgroup/memory/memory.usage_in_bytes';
const CGROUP_V1_MAX = '/sys/fs/cgroup/memory/memory.limit_in_bytes';
const CGROUP_V1_STAT = '/sys/fs/cgroup/memory/memory.stat';

function readNumber(path) {
  try {
    const raw = fs.readFileSync(path, 'utf8').trim();
    if (!raw || raw === 'max') return null;
    const n = Number(raw);
    return Number.isFinite(n) && n >= 0 ? n : null;
  } catch {
    return null;
  }
}

function readMemInfo() {
  try {
    const text = fs.readFileSync('/proc/meminfo', 'utf8');
    const total = Number((text.match(/^MemTotal:\s+(\d+)\s+kB/m) || [])[1]) * 1024;
    const available = Number((text.match(/^MemAvailable:\s+(\d+)\s+kB/m) || [])[1]) * 1024;
    if (Number.isFinite(total) && total > 0 && Number.isFinite(available) && available >= 0) {
      return { total, available };
    }
  } catch {
    // Not Linux, or /proc is hidden: fall back to os.* below.
  }
  return { total: os.totalmem(), available: os.freemem() };
}

function clampRatio(value) {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(1, value));
}

// memory.current includes page cache. On a container that has read/written a lot
// of paper PDFs, that cache can push the raw ratio to ~1.0 while the actually
// unreclaimable working set is small -- the guard would then reject every heavy
// request and look like a hang. inactive_file is the part the kernel can drop
// under pressure, so judge pressure on (current - inactive_file) instead.
export function computeCgroupPressure({ current, max, inactiveFile = 0 } = {}) {
  if (!Number.isFinite(current) || current < 0) {
    return { measured: false, workingSet: null, reclaimable: 0, ratio: 0 };
  }
  const reclaimable = Number.isFinite(inactiveFile) && inactiveFile > 0
    ? Math.min(inactiveFile, current)
    : 0;
  const workingSet = Math.max(0, current - reclaimable);
  const ratio = Number.isFinite(max) && max > 0 ? clampRatio(workingSet / max) : 0;
  return { measured: true, workingSet, reclaimable, ratio };
}

function readStatBytes(path, key) {
  try {
    const text = fs.readFileSync(path, 'utf8');
    const match = text.match(new RegExp(`^${key}\\s+(\\d+)\\s*$`, 'm'));
    if (!match) return null;
    const n = Number(match[1]);
    return Number.isFinite(n) && n >= 0 ? n : null;
  } catch {
    return null;
  }
}

export class MemoryGuard {
  constructor({
    highWatermark = 0.85,
    criticalWatermark = 0.94,
    intervalMs = 15000,
    minReliefIntervalMs = 10000,
    snapshotCacheMs = 1000,
    onRelief = null,
    allowGc = true
  } = {}) {
    this.highWatermark = Math.min(
      MEMORY_WATERMARK_LIMITS.highMax,
      clampRatio(highWatermark)
    );
    this.criticalWatermark = Math.min(
      MEMORY_WATERMARK_LIMITS.criticalMax,
      Math.max(
        this.highWatermark + MEMORY_WATERMARK_LIMITS.minCriticalGap,
        clampRatio(criticalWatermark)
      )
    );
    this.intervalMs = Math.max(1000, Math.floor(intervalMs));
    this.minReliefIntervalMs = Math.max(1000, Math.floor(minReliefIntervalMs));
    this.snapshotCacheMs = Math.max(0, Math.floor(snapshotCacheMs));
    this.onRelief = onRelief;
    this.allowGc = allowGc;
    this._timer = null;
    this._lastSnapshotAt = 0;
    this._lastSnapshot = null;
    this._lastReliefAt = 0;
    this._reliefRunning = false;
    this._lastGcAt = 0;
    this._lastLevel = 'normal';
    this._lastError = null;
  }

  snapshot({ fresh = false } = {}) {
    const now = Date.now();
    if (!fresh && this._lastSnapshot && now - this._lastSnapshotAt < this.snapshotCacheMs) {
      return this._lastSnapshot;
    }
    // Keep current/max/stat from the same cgroup version; mixing v2 usage with a
    // v1 limit would compute a meaningless ratio.
    let cgroupCurrent = readNumber(CGROUP_V2_CURRENT);
    let cgroupMaxRaw = readNumber(CGROUP_V2_MAX);
    let inactiveFile = readStatBytes(CGROUP_V2_STAT, 'inactive_file');
    if (cgroupCurrent === null) {
      cgroupCurrent = readNumber(CGROUP_V1_CURRENT);
      cgroupMaxRaw = readNumber(CGROUP_V1_MAX);
      inactiveFile = readStatBytes(CGROUP_V1_STAT, 'total_inactive_file');
    }
    // cgroup v1 reports a huge sentinel when unlimited.
    const cgroupMax = cgroupMaxRaw !== null && cgroupMaxRaw < 1e15 ? cgroupMaxRaw : null;
    const cgroupPressure = computeCgroupPressure({
      current: cgroupCurrent,
      max: cgroupMax,
      inactiveFile: inactiveFile ?? 0
    });
    const cgroupRatio = cgroupPressure.ratio;

    const mem = readMemInfo();
    const systemRatio = mem.total > 0 ? clampRatio(1 - mem.available / mem.total) : 0;
    const usage = process.memoryUsage();
    const pressure = Math.max(cgroupRatio, systemRatio);
    const level = pressure >= this.criticalWatermark
      ? 'critical'
      : pressure >= this.highWatermark ? 'high' : 'normal';

    const snapshot = {
      level,
      pressure: Number(pressure.toFixed(4)),
      cgroup: {
        current: cgroupCurrent,
        max: cgroupMax,
        inactive_file: inactiveFile,
        reclaimable: cgroupPressure.reclaimable,
        working_set: cgroupPressure.workingSet,
        ratio: Number(cgroupRatio.toFixed(4))
      },
      system: {
        total: mem.total,
        available: mem.available,
        ratio: Number(systemRatio.toFixed(4))
      },
      process: {
        rss: usage.rss,
        heap_used: usage.heapUsed,
        heap_total: usage.heapTotal,
        external: usage.external
      },
      thresholds: {
        high: this.highWatermark,
        critical: this.criticalWatermark
      },
      at: new Date(now).toISOString()
    };
    this._lastSnapshot = snapshot;
    this._lastSnapshotAt = now;
    return snapshot;
  }

  assertHeavyAllowed() {
    const snapshot = this.snapshot();
    if (snapshot.level === 'critical') {
      this.relieve(snapshot).catch(() => {});
      throw Object.assign(
        new Error(`memory pressure critical (${(snapshot.pressure * 100).toFixed(1)}%); refusing new heavy work`),
        { code: 'MEMORY_PRESSURE', details: snapshot }
      );
    }
    if (snapshot.level === 'high') {
      this.relieve(snapshot).catch(() => {});
    }
    return snapshot;
  }

  async relieve(snapshot = this.snapshot({ fresh: true })) {
    if (!this.onRelief) return { relieved: false, reason: 'no_callback' };
    const now = Date.now();
    if (this._reliefRunning) return { relieved: false, reason: 'already_running' };
    if (now - this._lastReliefAt < this.minReliefIntervalMs) {
      return { relieved: false, reason: 'rate_limited' };
    }
    this._reliefRunning = true;
    this._lastReliefAt = now;
    try {
      await this.onRelief(snapshot);
      if (snapshot.level === 'critical' && this.allowGc && typeof global.gc === 'function'
          && now - this._lastGcAt >= 30000) {
        this._lastGcAt = now;
        global.gc();
      }
      return { relieved: true };
    } catch (err) {
      this._lastError = err?.message || String(err);
      return { relieved: false, reason: 'callback_error', error: this._lastError };
    } finally {
      this._reliefRunning = false;
    }
  }

  check() {
    const snapshot = this.snapshot({ fresh: true });
    if (snapshot.level !== this._lastLevel) {
      console.log(`[memory] ${this._lastLevel} -> ${snapshot.level} (${(snapshot.pressure * 100).toFixed(1)}%, rss=${Math.round(snapshot.process.rss / 1048576)}MB)`);
      this._lastLevel = snapshot.level;
    }
    if (snapshot.level !== 'normal') {
      this.relieve(snapshot).catch(() => {});
    }
    return snapshot;
  }

  start() {
    if (this._timer) return;
    this._timer = setInterval(() => this.check(), this.intervalMs);
    if (this._timer.unref) this._timer.unref();
  }

  status() {
    const snapshot = this.snapshot();
    return {
      ...snapshot,
      last_relief_at: this._lastReliefAt ? new Date(this._lastReliefAt).toISOString() : null,
      last_error: this._lastError
    };
  }

  close() {
    if (this._timer) clearInterval(this._timer);
    this._timer = null;
  }
}

export function createMemoryGuardFromEnv(onRelief) {
  const lowPower = process.env.LOW_POWER_DEVICE === 'true';
  const envNumber = (name, fallback, min = -Infinity, max = Infinity) => {
    const n = Number(process.env[name]);
    if (!Number.isFinite(n) || n <= 0) return fallback;
    return Math.max(min, Math.min(max, n));
  };
  const thresholds = resolveMemoryWatermarks({
    lowPower,
    highRaw: process.env.MEMORY_HIGH_WATERMARK,
    criticalRaw: process.env.MEMORY_CRITICAL_WATERMARK
  });
  return new MemoryGuard({
    highWatermark: thresholds.highWatermark,
    criticalWatermark: thresholds.criticalWatermark,
    intervalMs: envNumber('MEMORY_GUARD_INTERVAL_MS', 15000),
    minReliefIntervalMs: envNumber('MEMORY_RELIEF_MIN_INTERVAL_MS', 10000),
    onRelief
  });
}
