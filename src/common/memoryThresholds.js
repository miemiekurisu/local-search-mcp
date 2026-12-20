const HIGH_MIN = 0.5;
const HIGH_MAX = 0.99;
const CRITICAL_MIN = 0.55;
const CRITICAL_MAX = 0.995;
const MIN_CRITICAL_GAP = 0.01;

function clampNumber(raw, fallback, min, max) {
  if (raw === undefined || raw === null || raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, value));
}

function warnClamped(name, raw, value, min, max, warn) {
  if (raw === undefined || raw === '' || !Number.isFinite(Number(raw)) || Number(raw) === value) return;
  warn?.(`[config] ${name}=${raw} clamped to ${value} (allowed ${min}-${max})`);
}

export function resolveMemoryWatermarks({
  lowPower = false,
  highRaw = undefined,
  criticalRaw = undefined,
  warn = console.warn
} = {}) {
  const defaultHigh = lowPower ? 0.75 : 0.85;
  const defaultCritical = lowPower ? 0.86 : 0.94;
  const highWatermark = clampNumber(highRaw, defaultHigh, HIGH_MIN, HIGH_MAX);
  warnClamped('MEMORY_HIGH_WATERMARK', highRaw, highWatermark, HIGH_MIN, HIGH_MAX, warn);

  const requestedCritical = clampNumber(criticalRaw, defaultCritical, CRITICAL_MIN, CRITICAL_MAX);
  warnClamped('MEMORY_CRITICAL_WATERMARK', criticalRaw, requestedCritical, CRITICAL_MIN, CRITICAL_MAX, warn);

  // Keep a useful hysteresis band even when the operator raises the high
  // watermark above the default critical value. Without this, a high value can
  // make both levels identical and critical rejection starts immediately.
  const minCritical = Math.min(CRITICAL_MAX, highWatermark + MIN_CRITICAL_GAP);
  const criticalWatermark = Math.max(requestedCritical, minCritical);
  if (criticalWatermark !== requestedCritical) {
    const configured = criticalRaw === undefined || criticalRaw === ''
      ? 'default'
      : criticalRaw;
    warn?.(`[config] MEMORY_CRITICAL_WATERMARK=${configured} raised to ${criticalWatermark} to stay above MEMORY_HIGH_WATERMARK=${highWatermark}`);
  }

  return { highWatermark, criticalWatermark };
}

export const MEMORY_WATERMARK_LIMITS = Object.freeze({
  highMin: HIGH_MIN,
  highMax: HIGH_MAX,
  criticalMin: CRITICAL_MIN,
  criticalMax: CRITICAL_MAX,
  minCriticalGap: MIN_CRITICAL_GAP
});
