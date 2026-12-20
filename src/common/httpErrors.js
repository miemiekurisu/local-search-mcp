// Capacity failures are not server bugs: the caller should retry later rather
// than treat the response as a hard error. Both the plain REST routes and the
// OpenAPI tool routes use this classifier so a memory-pressure or queue-full
// spike is reported consistently as 503 + Retry-After.
export const TRANSIENT_CAPACITY_CODES = new Set([
  'MEMORY_PRESSURE',
  'PAGE_BUSY',
  'FETCH_QUEUE_FULL',
  'CHATGPT_BUSY',
  'DUCKAI_BUSY',
  'DDG_THROTTLED',
  'RESOURCE_BUSY'
]);

export function classifyToolError(err) {
  const code = (err && typeof err === 'object' && err.code) || 'ERROR';
  const transient = TRANSIENT_CAPACITY_CODES.has(code);
  return { code, transient, status: transient ? 503 : 500 };
}
