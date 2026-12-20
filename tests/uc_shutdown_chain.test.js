import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const startScript = readFileSync(new URL('../docker/local-search/start.sh', import.meta.url), 'utf8');
const composeFile = readFileSync(new URL('../docker-compose.yml', import.meta.url), 'utf8');

test('start.sh runs the Node server directly and gives it the longer stop grace', () => {
  assert.match(startScript, /node src\/http_server\.js &/);
  assert.doesNotMatch(startScript, /npm start &/);
  assert.match(startScript, /APP_STOP_GRACE_MS="\$\{LOCAL_SEARCH_APP_STOP_GRACE_MS:-18000\}"/);
});

test('shutdown waits for Node to retire tabs before stopping Chromium', () => {
  const begin = startScript.search(/^shutdown\(\) \{/m);
  const end = startScript.search(/^trap 'shutdown; exit 143'/m);
  assert.ok(begin >= 0 && end > begin, 'shutdown() is present');
  const body = startScript.slice(begin, end);
  const appKill = body.indexOf('kill_if_running "${APP_PID}"');
  const appWait = body.indexOf('wait_if_child "${APP_PID}" "${APP_STOP_GRACE_MS}"');
  const chromiumKill = body.indexOf('kill_if_running "${CHROMIUM_SUPERVISOR_PID}"');
  const chromiumWait = body.indexOf('wait_if_child "${CHROMIUM_SUPERVISOR_PID}"');
  assert.ok(appKill >= 0, 'Node is signalled');
  assert.ok(appWait > appKill, 'Node is awaited before the browser is touched');
  assert.ok(chromiumKill > appWait, 'Chromium is stopped only after Node cleanup');
  assert.ok(chromiumWait > chromiumKill, 'the Chromium supervisor is also awaited');
  assert.match(body, /wait_for_children "\$\{CHILD_STOP_GRACE_MS\}"/, 'VNC/X11 waits share one grace');
});

test('start.sh caps renderer processes and recycles a wedged CDP endpoint', () => {
  assert.match(startScript, /DEFAULT_RENDERER_LIMIT=2/);
  assert.match(startScript, /DEFAULT_RENDERER_LIMIT=4/);
  assert.match(startScript, /VISIBLE_BROWSER_RENDERER_LIMIT="\$\{VISIBLE_BROWSER_RENDERER_LIMIT:-\$\{DEFAULT_RENDERER_LIMIT\}\}"/);
  assert.match(startScript, /--renderer-process-limit=\$\{VISIBLE_BROWSER_RENDERER_LIMIT\}/);
  assert.match(startScript, /http:\/\/127\.0\.0\.1:\$\{VISIBLE_BROWSER_CDP_PORT\}\/json\/version/);
  assert.match(startScript, /watchdog_visible_chromium "\$\{CHROMIUM_PID\}" "\$\{supervisor_pid\}"/);
  assert.match(startScript, /signal_visible_chromium "\$\{chromium_pid\}" KILL/);
  assert.match(startScript, /stop_chromium_watchdog/);
  assert.match(startScript, /container restart/);
  assert.match(startScript, /kill -TERM "\$\{supervisor_pid\}"/);
  assert.match(startScript, /not waiting forever/, 'a SIGKILLed D-state child must not block PID 1');
});

test('compose passes the tab-cleanup and DuckDuckGo settings into the container', () => {
  assert.match(composeFile, /stop_grace_period:\s*30s/);
  for (const line of [
    'DUCKDUCKGO_ENDPOINTS=${DUCKDUCKGO_ENDPOINTS:-lite,html}',
    'DUCKDUCKGO_BLOCK_COOLDOWN_MS=${DUCKDUCKGO_BLOCK_COOLDOWN_MS:-600000}',
    'DUCKDUCKGO_MIN_INTERVAL_MS=${DUCKDUCKGO_MIN_INTERVAL_MS:-2000}',
    'PAGE_CREATE_TIMEOUT_MS=${PAGE_CREATE_TIMEOUT_MS:-15000}',
    'PAGE_CONTEXT_TIMEOUT_MS=${PAGE_CONTEXT_TIMEOUT_MS:-30000}',
    'SHUTDOWN_STEP_TIMEOUT_MS=${SHUTDOWN_STEP_TIMEOUT_MS:-3000}',
    'BROWSER_POOL_SHUTDOWN_TIMEOUT_MS=${BROWSER_POOL_SHUTDOWN_TIMEOUT_MS:-10000}',
    'LOCAL_SEARCH_APP_STOP_GRACE_MS=${LOCAL_SEARCH_APP_STOP_GRACE_MS:-18000}',
    'LOCAL_SEARCH_CHILD_STOP_GRACE_MS=${LOCAL_SEARCH_CHILD_STOP_GRACE_MS:-3000}',
    'VISIBLE_BROWSER_RENDERER_LIMIT=${VISIBLE_BROWSER_RENDERER_LIMIT:-}',
    'VISIBLE_BROWSER_CDP_PROBE_INTERVAL=${VISIBLE_BROWSER_CDP_PROBE_INTERVAL:-5}',
    'VISIBLE_BROWSER_CDP_PROBE_TIMEOUT=${VISIBLE_BROWSER_CDP_PROBE_TIMEOUT:-2}',
    'VISIBLE_BROWSER_CDP_PROBE_FAILURES=${VISIBLE_BROWSER_CDP_PROBE_FAILURES:-3}',
    'VISIBLE_BROWSER_CDP_KILL_GRACE=${VISIBLE_BROWSER_CDP_KILL_GRACE:-5}'
  ]) {
    assert.ok(composeFile.includes(line), `compose omits ${line}`);
  }
});
