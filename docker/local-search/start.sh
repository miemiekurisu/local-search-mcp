#!/usr/bin/env bash
set -euo pipefail

DISPLAY_NUMBER="${DISPLAY:-:99}"
LOW_POWER_DEVICE="${LOW_POWER_DEVICE:-false}"
# A 1080p Xvfb framebuffer costs ~8 MB per screen plus a larger Chromium compositor
# surface. Low-power deployments do not need that and should not pay for it by default.
if [[ "${LOW_POWER_DEVICE}" == "true" ]]; then
  DEFAULT_SCREEN_GEOMETRY="1280x720x24"
  DEFAULT_RENDERER_LIMIT=2
else
  DEFAULT_SCREEN_GEOMETRY="1920x1080x24"
  DEFAULT_RENDERER_LIMIT=4
fi
SCREEN_GEOMETRY="${LOCAL_SEARCH_SCREEN_GEOMETRY:-${DEFAULT_SCREEN_GEOMETRY}}"
VNC_PORT="${LOCAL_SEARCH_VNC_PORT:-5900}"
NOVNC_PORT="${LOCAL_SEARCH_NOVNC_PORT:-6080}"
VNC_LISTEN="${LOCAL_SEARCH_VNC_LISTEN:-0.0.0.0}"
# 0.0.0.0 / :: are listen-only wildcards: they are not something you can dial, so
# the websocket proxy connects to loopback in that (default) case.
VNC_TARGET="${VNC_LISTEN}"
if [[ "${VNC_TARGET}" == "0.0.0.0" || "${VNC_TARGET}" == "::" ]]; then
  VNC_TARGET="127.0.0.1"
fi
VISIBLE_BROWSER_CDP_PORT="${VISIBLE_BROWSER_CDP_PORT:-9224}"
NOVNC_PASSWORD="${NOVNC_PASSWORD:-}"
VISIBLE_BROWSER_PROFILE_DIR="${VISIBLE_BROWSER_PROFILE_DIR:-/data/browser-profile}"
VISIBLE_BROWSER_START_URL="${VISIBLE_BROWSER_START_URL:-https://chatgpt.com/auth/login}"
VISIBLE_BROWSER_PROXY_SERVER="${VISIBLE_BROWSER_PROXY_SERVER:-}"
# Hosts to bypass the visible-browser proxy (comma-separated, Chromium syntax).
# Per-site bypass lets engines like DeepSeek (domestic, no proxy needed) connect
# directly while others (Google/Bing) still go through VISIBLE_BROWSER_PROXY_SERVER.
VISIBLE_BROWSER_PROXY_BYPASS="${VISIBLE_BROWSER_PROXY_BYPASS:-<-loopback>}"
VISIBLE_BROWSER_RESTART_DELAY="${VISIBLE_BROWSER_RESTART_DELAY:-2}"
SUPERVISOR_CHECK_INTERVAL="${LOCAL_SEARCH_SUPERVISOR_CHECK_INTERVAL:-2}"
# Chromium normally sizes its renderer pool from CPU count and site isolation.
# On a 2 GB host that can leave dozens of renderers alive after the Node-side page
# ledger is already empty. This is a dedicated browser, so cap the process pool
# independently of the page-slot limit.
VISIBLE_BROWSER_RENDERER_LIMIT="${VISIBLE_BROWSER_RENDERER_LIMIT:-${DEFAULT_RENDERER_LIMIT}}"
if ! [[ "${VISIBLE_BROWSER_RENDERER_LIMIT}" =~ ^[1-9][0-9]*$ ]]; then
  VISIBLE_BROWSER_RENDERER_LIMIT="${DEFAULT_RENDERER_LIMIT}"
fi
# CDP is the only control plane used by the Node app. A live Chromium process with
# a wedged DevTools endpoint is therefore a dead browser even though waitpid still
# sees it running. Probe /json/version and recycle Chromium after consecutive
# failures; the first successful probe is the readiness gate, so boot-time
# connection refusals are not counted.
VISIBLE_BROWSER_CDP_PROBE_INTERVAL="${VISIBLE_BROWSER_CDP_PROBE_INTERVAL:-5}"
if ! [[ "${VISIBLE_BROWSER_CDP_PROBE_INTERVAL}" =~ ^[1-9][0-9]*$ ]]; then
  VISIBLE_BROWSER_CDP_PROBE_INTERVAL=5
fi
VISIBLE_BROWSER_CDP_PROBE_TIMEOUT="${VISIBLE_BROWSER_CDP_PROBE_TIMEOUT:-2}"
if ! [[ "${VISIBLE_BROWSER_CDP_PROBE_TIMEOUT}" =~ ^[1-9][0-9]*$ ]]; then
  VISIBLE_BROWSER_CDP_PROBE_TIMEOUT=2
fi
VISIBLE_BROWSER_CDP_PROBE_FAILURES="${VISIBLE_BROWSER_CDP_PROBE_FAILURES:-3}"
if ! [[ "${VISIBLE_BROWSER_CDP_PROBE_FAILURES}" =~ ^[1-9][0-9]*$ ]]; then
  VISIBLE_BROWSER_CDP_PROBE_FAILURES=3
fi
VISIBLE_BROWSER_CDP_KILL_GRACE="${VISIBLE_BROWSER_CDP_KILL_GRACE:-5}"
if ! [[ "${VISIBLE_BROWSER_CDP_KILL_GRACE}" =~ ^[1-9][0-9]*$ ]]; then
  VISIBLE_BROWSER_CDP_KILL_GRACE=5
fi
# A child that ignores SIGTERM must not keep PID 1 waiting forever. This is the
# per-child grace period before SIGKILL, in milliseconds.
CHILD_STOP_GRACE_MS="${LOCAL_SEARCH_CHILD_STOP_GRACE_MS:-3000}"
if ! [[ "${CHILD_STOP_GRACE_MS}" =~ ^[0-9]+$ ]]; then
  CHILD_STOP_GRACE_MS=3000
fi
# The Node app is the one child that has real cleanup to do (close pooled tabs and
# release Chromium). Give it a longer bounded grace than the VNC helpers; otherwise
# a 3 s SIGKILL can interrupt the pool close and leave its tabs behind.
APP_STOP_GRACE_MS="${LOCAL_SEARCH_APP_STOP_GRACE_MS:-18000}"
if ! [[ "${APP_STOP_GRACE_MS}" =~ ^[0-9]+$ ]]; then
  APP_STOP_GRACE_MS=18000
fi

export DISPLAY="${DISPLAY_NUMBER}"

# The health check runs inside the node process and has to dial the same address websockify
# dials, on the ports decided above. Without this it falls back to 5900/6080 and can call a
# VNC healthy that is not the one actually running.
export LOCAL_SEARCH_VNC_HEALTH_HOST="${VNC_TARGET}"
export LOCAL_SEARCH_VNC_PORT="${VNC_PORT}"
export LOCAL_SEARCH_NOVNC_PORT="${NOVNC_PORT}"

APP_PID=""
CHROMIUM_SUPERVISOR_PID=""
SHUTTING_DOWN=0

kill_if_running() {
  local pid="${1:-}"
  if [[ -n "${pid}" ]]; then
    kill "${pid}" 2>/dev/null || true
  fi
}

wait_if_child() {
  local pid="${1:-}"
  local grace_ms="${2:-${CHILD_STOP_GRACE_MS}}"
  local remaining=0
  if [[ -n "${pid}" ]]; then
    remaining=$(( (grace_ms + 99) / 100 ))
    while (( remaining > 0 )) && process_is_alive "${pid}"; do
      sleep 0.1
      remaining=$(( remaining - 1 ))
    done
    if process_is_alive "${pid}"; then
      echo "[start] child pid=${pid} ignored SIGTERM for ${grace_ms}ms; sending SIGKILL" >&2
      kill -KILL "${pid}" 2>/dev/null || true
      remaining=10
      while (( remaining > 0 )) && process_is_alive "${pid}"; do
        sleep 0.1
        remaining=$(( remaining - 1 ))
      done
    fi
    # SIGKILL is not guaranteed to reap a task stuck in uninterruptible I/O.
    # Waiting on it after the kill would put PID 1 back into the same indefinite
    # stop that the grace period was added to avoid. Leave that last-resort task
    # to the container runtime, which tears down the whole cgroup on exit.
    if process_is_alive "${pid}"; then
      echo "[start] child pid=${pid} is still present after SIGKILL; not waiting forever" >&2
    else
      wait "${pid}" 2>/dev/null || true
    fi
  fi
}

# Wait for several already-signalled helpers against one shared grace period. Stop
# order is still sequenced for Node -> Chromium, but the VNC/X11 helpers are
# independent: waiting on them one by one can turn four 3 s timeouts into 12 s and
# exceed Docker's stop grace even though each child is bounded.
wait_for_children() {
  local grace_ms="${1:-${CHILD_STOP_GRACE_MS}}"
  shift || true
  local remaining=$(( (grace_ms + 99) / 100 ))
  local pid=""
  local alive=0
  while (( remaining > 0 )); do
    alive=0
    for pid in "$@"; do
      if process_is_alive "${pid}"; then
        alive=1
        break
      fi
    done
    if (( alive == 0 )); then
      break
    fi
    sleep 0.1
    remaining=$(( remaining - 1 ))
  done
  for pid in "$@"; do
    [[ -n "${pid}" ]] || continue
    if process_is_alive "${pid}"; then
      echo "[start] child pid=${pid} ignored SIGTERM for ${grace_ms}ms; sending SIGKILL" >&2
      kill -KILL "${pid}" 2>/dev/null || true
    fi
  done
  remaining=10
  while (( remaining > 0 )); do
    alive=0
    for pid in "$@"; do
      if process_is_alive "${pid}"; then
        alive=1
        break
      fi
    done
    if (( alive == 0 )); then
      break
    fi
    sleep 0.1
    remaining=$(( remaining - 1 ))
  done
  for pid in "$@"; do
    [[ -n "${pid}" ]] || continue
    if process_is_alive "${pid}"; then
      echo "[start] child pid=${pid} is still present after SIGKILL; not waiting forever" >&2
    else
      wait "${pid}" 2>/dev/null || true
    fi
  done
}

process_is_alive() {
  local pid="${1:-}"
  local stat=""
  if [[ -z "${pid}" ]]; then
    return 1
  fi
  stat="$(ps -p "${pid}" -o stat= 2>/dev/null || true)"
  [[ -n "${stat}" && "${stat}" != Z* ]]
}

CDP_PROBE_TOOL=""
if command -v curl >/dev/null 2>&1; then
  CDP_PROBE_TOOL="curl"
elif command -v wget >/dev/null 2>&1; then
  CDP_PROBE_TOOL="wget"
else
  echo "[start] neither curl nor wget is available; CDP watchdog disabled" >&2
fi

cdp_is_responsive() {
  local url="http://127.0.0.1:${VISIBLE_BROWSER_CDP_PORT}/json/version"
  case "${CDP_PROBE_TOOL}" in
    curl)
      curl --noproxy '*' -fsS -o /dev/null \
        --connect-timeout "${VISIBLE_BROWSER_CDP_PROBE_TIMEOUT}" \
        --max-time "${VISIBLE_BROWSER_CDP_PROBE_TIMEOUT}" "${url}" 2>/dev/null
      ;;
    wget)
      NO_PROXY='*' no_proxy='*' wget -q -O /dev/null \
        -T "${VISIBLE_BROWSER_CDP_PROBE_TIMEOUT}" -t 1 "${url}" 2>/dev/null
      ;;
    *)
      return 1
      ;;
  esac
}

# Chromium is launched through setsid when available, so the whole browser session
# can be signalled instead of only the parent process. Otherwise a SIGKILLed main
# process can leave renderer children behind in the same container.
signal_visible_chromium() {
  local pid="${1:-}"
  local signal="${2:-TERM}"
  if [[ -z "${pid}" ]]; then
    return
  fi
  if [[ -n "${SETSID_BIN:-}" ]] && kill -s "${signal}" -- "-${pid}" 2>/dev/null; then
    return
  fi
  kill -s "${signal}" "${pid}" 2>/dev/null || true
}

watchdog_visible_chromium() {
  local chromium_pid="${1:-}"
  local supervisor_pid="${2:-}"
  local failures=0
  local saw_ready=0
  local remaining=0

  while process_is_alive "${chromium_pid}"; do
    if cdp_is_responsive; then
      if (( saw_ready == 0 )); then
        echo "[start] CDP endpoint is ready on port ${VISIBLE_BROWSER_CDP_PORT}" >&2
      fi
      saw_ready=1
      failures=0
    elif (( saw_ready == 1 )); then
      failures=$(( failures + 1 ))
      echo "[start] CDP probe failed (${failures}/${VISIBLE_BROWSER_CDP_PROBE_FAILURES})" >&2
      if (( failures >= VISIBLE_BROWSER_CDP_PROBE_FAILURES )); then
        echo "[start] CDP stayed unresponsive; killing visible Chromium pid=${chromium_pid}" >&2
        signal_visible_chromium "${chromium_pid}" KILL
        remaining="${VISIBLE_BROWSER_CDP_KILL_GRACE}"
        while (( remaining > 0 )) && process_is_alive "${chromium_pid}"; do
          sleep 1
          remaining=$(( remaining - 1 ))
        done
        if process_is_alive "${chromium_pid}"; then
          # A task in uninterruptible I/O can survive SIGKILL. Do not leave PID 1
          # waiting on it: make the supervisor exit, then let Docker replace the
          # whole container and its cgroup.
          echo "[start] Chromium survived SIGKILL; stopping supervisor pid=${supervisor_pid} for a clean container restart" >&2
          if [[ -n "${supervisor_pid}" ]]; then
            kill -TERM "${supervisor_pid}" 2>/dev/null || true
          fi
        fi
        return 0
      fi
    fi
    sleep "${VISIBLE_BROWSER_CDP_PROBE_INTERVAL}" || true
  done
}

# Xvfb has created its listening socket once the display answers, and this image
# ships no X client tools (no xdpyinfo, no xset), so the socket is the readiness
# signal. Without it x11vnc races Xvfb at boot: it cannot open the display, exits
# instead of waiting, and noVNC then loads in the browser forever against a port
# nothing listens on.
X_DISPLAY_NUMBER="${DISPLAY_NUMBER#*:}"
X_DISPLAY_NUMBER="${X_DISPLAY_NUMBER%%.*}"
X_SOCKET="/tmp/.X11-unix/X${X_DISPLAY_NUMBER}"
X_LOCK="/tmp/.X${X_DISPLAY_NUMBER}-lock"

display_is_ready() {
  # The socket appearing is not the same as the server answering: Xvfb creates it a
  # moment before it accepts, and x11vnc gives up rather than waiting. Actually dial
  # it (node is what this container runs the app on, and resolve_chromium_bin below
  # already shells out to it).
  [[ -S "${X_SOCKET}" ]] || return 1
  node -e 'const n=require("net");const s=n.connect(process.argv[1]);s.on("connect",()=>{s.destroy();process.exit(0)});s.on("error",()=>process.exit(1))' "${X_SOCKET}" 2>/dev/null
}

wait_for_display() {
  local tries="${1:-60}"
  while (( tries > 0 )); do
    if display_is_ready; then
      return 0
    fi
    sleep 0.5
    tries=$((tries - 1))
  done
  return 1
}

# Logs are truncated rather than appended: both are restarted by the supervisor
# loop below, and a crash loop must not fill the container's /tmp. The pid is
# dropped before either starts because websockify binds with SO_REUSEPORT: a
# restart that assumed the old one was gone would otherwise leave both listening.
drop_vnc_child() {
  kill_if_running "${1:-}"
  wait_if_child "${1:-}"
}

start_x11vnc() {
  drop_vnc_child "${X11VNC_PID}"
  x11vnc \
    -display "${DISPLAY_NUMBER}" \
    -forever \
    -shared \
    -passwd "${NOVNC_PASSWORD}" \
    -rfbport "${VNC_PORT}" \
    -listen "${VNC_LISTEN}" >/tmp/x11vnc.log 2>&1 &
  X11VNC_PID=$!
  echo "[start] x11vnc on :${VNC_PORT} (pid=${X11VNC_PID})" >&2
}

start_websockify() {
  drop_vnc_child "${WEBSOCKIFY_PID}"
  websockify --web=/usr/share/novnc/ \
    "0.0.0.0:${NOVNC_PORT}" "${VNC_TARGET}:${VNC_PORT}" >/tmp/websockify.log 2>&1 &
  WEBSOCKIFY_PID=$!
  echo "[start] noVNC proxy on :${NOVNC_PORT} (pid=${WEBSOCKIFY_PID})" >&2
}

Xvfb "${DISPLAY_NUMBER}" -screen 0 "${SCREEN_GEOMETRY}" -ac >/tmp/xvfb.log 2>&1 &
XVFB_PID=$!

sleep 1

openbox >/tmp/openbox.log 2>&1 &
OPENBOX_PID=$!

# VNC password — required to enable noVNC access
# If NOVNC_PASSWORD is not set, noVNC (websockify) will NOT be started
# This is a security measure: noVNC exposes the full browser session
X11VNC_PID=""
WEBSOCKIFY_PID=""
if [[ -n "${NOVNC_PASSWORD}" ]]; then
  if wait_for_display 60; then
    start_x11vnc
    start_websockify
    echo "[start] noVNC enabled with password protection on :${NOVNC_PORT}"
  else
    # Not fatal: the supervisor loop below starts both as soon as the display answers.
    echo "[start] display ${DISPLAY_NUMBER} is not up yet; noVNC will start later" >&2
  fi
else
  echo "[start] noVNC DISABLED (set NOVNC_PASSWORD env var to enable)"
fi


find_playwright_chromium() {
  local root="${1:-}"
  if [[ -z "${root}" || ! -d "${root}" ]]; then
    return 1
  fi
  find "${root}" \( -type f -o -type l \) \( \
    -path '*/chrome-linux64/chrome' -o \
    -path '*/chrome-linux/chrome' \
  \) | sort | tail -n 1
}

resolve_chromium_bin() {
  local candidate=""
  local root=""

  if [[ -n "${CHROME_BIN:-}" ]]; then
    if [[ -x "${CHROME_BIN}" ]]; then
      printf '%s\n' "${CHROME_BIN}"
      return 0
    fi
    echo "CHROME_BIN is set but not executable: ${CHROME_BIN}" >&2
  fi

  candidate="$(node -e "try { const { chromium } = require('playwright'); const p = chromium.executablePath(); if (p) process.stdout.write(p); } catch (_) {}" 2>/dev/null || true)"
  if [[ -n "${candidate}" && -x "${candidate}" ]]; then
    printf '%s\n' "${candidate}"
    return 0
  fi

  for root in "${PLAYWRIGHT_BROWSERS_PATH:-}" /ms-playwright "${HOME:-/root}/.cache/ms-playwright" /root/.cache/ms-playwright; do
    candidate="$(find_playwright_chromium "${root}" || true)"
    if [[ -n "${candidate}" && -x "${candidate}" ]]; then
      printf '%s\n' "${candidate}"
      return 0
    fi
  done

  for candidate in chromium chromium-browser google-chrome google-chrome-stable chrome; do
    candidate="$(command -v "${candidate}" 2>/dev/null || true)"
    if [[ -n "${candidate}" && -x "${candidate}" ]]; then
      printf '%s\n' "${candidate}"
      return 0
    fi
  done

  return 1
}

print_browser_candidates() {
  local root=""
  echo "Tried CHROME_BIN=${CHROME_BIN:-<unset>}, Playwright chromium.executablePath(), PLAYWRIGHT_BROWSERS_PATH=${PLAYWRIGHT_BROWSERS_PATH:-<unset>}, and common browser commands." >&2
  for root in "${PLAYWRIGHT_BROWSERS_PATH:-}" /ms-playwright "${HOME:-/root}/.cache/ms-playwright" /root/.cache/ms-playwright; do
    if [[ -d "${root}" ]]; then
      echo "Existing browser files under ${root}:" >&2
      find "${root}" -maxdepth 6 \( -type f -o -type l \) \( -name chrome -o -name chromium -o -name headless_shell \) -print >&2 || true
    fi
  done
}

CHROMIUM_BIN="$(resolve_chromium_bin || true)"
SETSID_BIN="$(command -v setsid 2>/dev/null || true)"

if [[ -z "${CHROMIUM_BIN}" || ! -x "${CHROMIUM_BIN}" ]]; then
  echo "visible chromium binary not found" >&2
  print_browser_candidates
  exit 1
fi

echo "Using visible Chromium: ${CHROMIUM_BIN}"

CHROMIUM_ARGS=(
  "--no-first-run"
  "--no-default-browser-check"
  "--disable-dev-shm-usage"
  # This browser exists for text extraction, not GPU rendering. Software compositing
  # avoids a GPU process and its buffers on a small host.
  "--disable-gpu"
  "--disable-breakpad"
  # Per-renderer V8 heap ceiling. Chromium otherwise sizes the heap from physical RAM
  # and can let one heavy page grow into the host's entire memory budget.
  "--js-flags=--max-old-space-size=256"
  "--disk-cache-size=${VISIBLE_BROWSER_DISK_CACHE_BYTES:-67108864}"
  "--media-cache-size=${VISIBLE_BROWSER_MEDIA_CACHE_BYTES:-16777216}"
  "--renderer-process-limit=${VISIBLE_BROWSER_RENDERER_LIMIT}"
  "--disable-blink-features=AutomationControlled"
  "--disable-infobars"
  "--password-store=basic"
  "--start-maximized"
  "--ozone-platform=x11"
 
  "--remote-debugging-port=${VISIBLE_BROWSER_CDP_PORT}"
  "--remote-debugging-address=127.0.0.1"
  "--user-data-dir=${VISIBLE_BROWSER_PROFILE_DIR}"
  "--no-sandbox"
)

UBLOCK_DIR="/app/extensions/ublock-origin"
if [ "${VISIBLE_BROWSER_UBLOCK:-true}" != "false" ] && [ -d "${UBLOCK_DIR}" ]; then
  CHROMIUM_ARGS+=("--disable-extensions-except=${UBLOCK_DIR}")
  CHROMIUM_ARGS+=("--load-extension=${UBLOCK_DIR}")
fi

CHROMIUM_ARGS+=("${VISIBLE_BROWSER_START_URL}")

if [[ -n "${VISIBLE_BROWSER_PROXY_SERVER}" ]]; then
  CHROMIUM_ARGS+=("--proxy-server=${VISIBLE_BROWSER_PROXY_SERVER}")
  CHROMIUM_ARGS+=("--proxy-bypass-list=${VISIBLE_BROWSER_PROXY_BYPASS}")
fi

cleanup_browser_profile_locks() {
  mkdir -p "${VISIBLE_BROWSER_PROFILE_DIR}"
  rm -f \
    "${VISIBLE_BROWSER_PROFILE_DIR}/SingletonCookie" \
    "${VISIBLE_BROWSER_PROFILE_DIR}/SingletonLock" \
    "${VISIBLE_BROWSER_PROFILE_DIR}/SingletonSocket" \
    "${VISIBLE_BROWSER_PROFILE_DIR}/DevToolsActivePort"
}

launch_visible_chromium() {
  cleanup_browser_profile_locks
  if [[ -n "${SETSID_BIN}" ]]; then
    "${SETSID_BIN}" "${CHROMIUM_BIN}" "${CHROMIUM_ARGS[@]}" >/tmp/chromium.log 2>&1 &
  else
    "${CHROMIUM_BIN}" "${CHROMIUM_ARGS[@]}" >/tmp/chromium.log 2>&1 &
  fi
  CHROMIUM_PID=$!
  echo "Started visible Chromium pid=${CHROMIUM_PID}"
}

supervise_visible_chromium() {
  local CHROMIUM_PID=""
  local CHROMIUM_WATCHDOG_PID=""
  local status=0
  local supervisor_pid="${BASHPID}"

  stop_chromium_watchdog() {
    if [[ -n "${CHROMIUM_WATCHDOG_PID}" ]]; then
      kill "${CHROMIUM_WATCHDOG_PID}" 2>/dev/null || true
      wait "${CHROMIUM_WATCHDOG_PID}" 2>/dev/null || true
      CHROMIUM_WATCHDOG_PID=""
    fi
  }

  stop_visible_chromium() {
    stop_chromium_watchdog
    signal_visible_chromium "${CHROMIUM_PID}" TERM
    wait_if_child "${CHROMIUM_PID}"
    exit 0
  }
  trap stop_visible_chromium TERM INT

  while true; do
    launch_visible_chromium
    if [[ -n "${CDP_PROBE_TOOL}" ]]; then
      watchdog_visible_chromium "${CHROMIUM_PID}" "${supervisor_pid}" &
      CHROMIUM_WATCHDOG_PID=$!
    fi
    if wait "${CHROMIUM_PID}"; then
      status=0
    else
      status=$?
    fi
    stop_chromium_watchdog
    CHROMIUM_PID=""
    echo "Visible Chromium exited with status ${status}; restarting in ${VISIBLE_BROWSER_RESTART_DELAY}s" >&2
    sleep "${VISIBLE_BROWSER_RESTART_DELAY}" || true
  done
}

shutdown() {
  if [[ "${SHUTTING_DOWN}" == "1" ]]; then
    return
  fi
  SHUTTING_DOWN=1
  # The Node app owns the tab ledger and closes our CDP targets. Stop it first and
  # wait for it before touching Chromium: signalling both at once let the browser
  # disappear while the pool was still resolving page -> target ids, which is how
  # tabs survived a restart and kept the container from stopping cleanly.
  kill_if_running "${APP_PID}"
  wait_if_child "${APP_PID}" "${APP_STOP_GRACE_MS}"
  # Only now stop the supervisor. Its TERM trap closes the visible Chromium and
  # exits; this ordering also keeps the CDP endpoint alive during Node cleanup.
  kill_if_running "${CHROMIUM_SUPERVISOR_PID}"
  wait_if_child "${CHROMIUM_SUPERVISOR_PID}"
  # VNC/X11 are independent of tab cleanup and go last. Each wait is bounded and
  # escalates to SIGKILL, so one wedged helper cannot hold PID 1 forever.
  kill_if_running "${WEBSOCKIFY_PID}"
  kill_if_running "${X11VNC_PID}"
  kill_if_running "${OPENBOX_PID}"
  kill_if_running "${XVFB_PID}"
  wait_for_children "${CHILD_STOP_GRACE_MS}" \
    "${WEBSOCKIFY_PID}" "${X11VNC_PID}" "${OPENBOX_PID}" "${XVFB_PID}"
}

trap 'shutdown; exit 143' TERM INT

supervise_visible_chromium &
CHROMIUM_SUPERVISOR_PID=$!

# Run node directly, not through npm. npm is only a wrapper: APP_PID used to be the
# wrapper's pid, so shutdown signalled npm and the actual `node src/http_server.js`
# could survive it as an orphan. That orphan kept the browser pool and its tabs alive
# while Docker waited for the container to stop.
node src/http_server.js &
APP_PID=$!

while true; do
  if ! process_is_alive "${APP_PID}"; then
    set +e
    wait "${APP_PID}"
    APP_STATUS=$?
    set -e
    shutdown
    exit "${APP_STATUS}"
  fi

  if ! process_is_alive "${XVFB_PID}"; then
    echo "Xvfb exited; restarting Xvfb..." >&2
    wait_if_child "${XVFB_PID}"
    # This Xvfb is gone, so a lock/socket still sitting under /tmp is stale, and the
    # next Xvfb refuses to start because of it ("Server is already active for
    # display 99") -- which would take Chromium and noVNC down with it for good.
    rm -f "${X_SOCKET}" "${X_LOCK}"
    Xvfb "${DISPLAY_NUMBER}" -screen 0 "${SCREEN_GEOMETRY}" -ac >/tmp/xvfb.log 2>&1 &
    XVFB_PID=$!
    sleep 1
    echo "Xvfb restarted with pid=${XVFB_PID}" >&2
    # The x11vnc that served the old X server has nothing to do with the new one.
    # Drop it; the check below restarts it once the display answers again.
    kill_if_running "${X11VNC_PID}"
    X11VNC_PID=""
  fi

  if ! process_is_alive "${OPENBOX_PID}"; then
    echo "openbox exited; restarting openbox..." >&2
    openbox >/tmp/openbox.log 2>&1 &
    OPENBOX_PID=$!
    echo "openbox restarted with pid=${OPENBOX_PID}" >&2
  fi

  # Both halves of noVNC used to be fire-and-forget: started once at boot and never
  # watched, so one early failure -- or one Xvfb restart -- left the web page loading
  # forever against a port nothing listens on.
  if [[ -n "${NOVNC_PASSWORD}" ]]; then
    if ! process_is_alive "${X11VNC_PID}"; then
      # Only worth trying with a display to attach to; otherwise the Xvfb branch
      # above has to bring it back first.
      if display_is_ready; then
        echo "x11vnc not running; starting it..." >&2
        start_x11vnc
      fi
    fi
    if ! process_is_alive "${WEBSOCKIFY_PID}"; then
      echo "websockify not running; starting it..." >&2
      start_websockify
    fi
  fi

  if ! process_is_alive "${CHROMIUM_SUPERVISOR_PID}"; then
    echo "Chromium supervisor exited; stopping local-search-mcp so Docker can restart it" >&2
    kill_if_running "${APP_PID}"
    shutdown
    exit 1
  fi

  sleep "${SUPERVISOR_CHECK_INTERVAL}" || true
done
