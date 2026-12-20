import { CONFIG } from '../config/index.js';
import { makeResult, SearchEngineError } from './base.js';
import { ExclusiveQueue } from '../common/exclusiveQueue.js';
import { abortError, signalRemainingMs } from '../utils/abort.js';

const HOME_URL = 'https://duck.ai/';
const PROMPT_SELECTOR = 'textarea[name="user-prompt"]';
const SEND_SELECTOR = 'button[aria-label="Ask"], button[aria-label="Send"], button[type="submit"]';
const USER_MESSAGE_SELECTOR = '[data-testid="user-message"]';

function envInt(name, fallback, min) {
  const n = Number(process.env[name]);
  return Number.isFinite(n) ? Math.max(min, Math.floor(n)) : fallback;
}

const MAX_QUEUED = envInt('DUCKAI_MAX_QUEUED', 1, 0);
const TIMEOUT_MS = envInt('DUCKAI_TIMEOUT_MS', 120000, 5000);
const QUEUE_WAIT_MS = envInt('DUCKAI_QUEUE_WAIT_MS', 30000, 1000);
const MAX_INPUT_CHARS = envInt('DUCKAI_MAX_INPUT_CHARS', 4000, 100);
const MAX_SNIPPET = envInt('DUCKAI_MAX_SNIPPET', 20000, 500);
const POLL_MS = envInt('DUCKAI_POLL_MS', 1500, 250);

// Duck.ai has one composer per tab and a conversation is stateful. Two callers
// typing at once would mix prompts and answers. This is deliberately an
// in-process bounded mutex, not Redis or another daemon: it adds no container,
// no socket and no background memory on the low-resource deployment.
const duckAiTurnLock = new ExclusiveQueue({
  name: 'Duck.ai browser session',
  maxQueued: MAX_QUEUED,
  busyCode: 'DUCKAI_BUSY',
  timeoutMs: QUEUE_WAIT_MS
});

function sleep(ms, signal = null) {
  if (signal?.aborted) return Promise.reject(abortError(signal, 'Duck.ai turn aborted'));
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      cleanup();
      reject(abortError(signal, 'Duck.ai turn aborted'));
    };
    const cleanup = () => {
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
    };
    const timer = setTimeout(() => {
      cleanup();
      resolve();
    }, ms);
    if (timer.unref) timer.unref();
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
  });
}

function readState(page) {
  /* c8 ignore start -- body only executes inside the real Chromium page context */
  return page.evaluate(({ promptSel, userSel }) => {
    const textOf = (el) => (el?.innerText || el?.textContent || '').trim();
    const buttons = [...document.querySelectorAll('button')];
    const stop = buttons.some((button) => {
      const label = `${button.getAttribute('aria-label') || ''} ${button.textContent || ''}`;
      return /stop generating|stop response|停止生成|停止/i.test(label);
    });

    const activeNodes = [...document.querySelectorAll('[data-activeresponse="true"]')];
    const active = activeNodes[activeNodes.length - 1] || null;
    let answer = '';
    if (active) {
      const clone = active.cloneNode(true);
      clone.querySelectorAll('button, [role="button"], svg, nav, form, textarea, script, style')
        .forEach((node) => node.remove());
      // The active-response container also holds the "Duck.ai said" header, the
      // model picker and the "Searching the web" status. Markdown answers render
      // as paragraphs (or list items), so prefer those blocks and fall back to
      // the whole container only when the answer has no block markup.
      const paragraphs = [...clone.querySelectorAll('p')]
        .map((node) => (node.innerText || node.textContent || '').trim())
        .filter(Boolean);
      const blocks = paragraphs.length
        ? paragraphs
        : [...clone.querySelectorAll('li')]
          .map((node) => (node.innerText || node.textContent || '').trim())
          .filter(Boolean);
      answer = blocks.length ? blocks.join('\n\n') : textOf(clone);
    }

    const alerts = [...document.querySelectorAll('[role="alert"]')]
      .map(textOf)
      .filter(Boolean)
      .join('\n');

    return {
      url: location.href,
      bodyText: textOf(document.body),
      alertText: alerts,
      answer,
      stop,
      composerVisible: !!document.querySelector(promptSel),
      userMessages: document.querySelectorAll(userSel).length,
      activeResponses: activeNodes.length,
      copyableResponses: document.querySelectorAll('button[data-copyairesponse="true"]').length
    };
  }, { promptSel: PROMPT_SELECTOR, userSel: USER_MESSAGE_SELECTOR });
  /* c8 ignore stop */
}

function blockedReason(state) {
  const text = `${state.alertText || ''}\n${state.bodyText || ''}`.toLowerCase();
  if (/not supported in your country|country.*not supported/.test(text)) return 'country_restricted';
  if (/temporarily unavailable|anonymous code/.test(text)) return 'temporarily_unavailable';
  if (/botnet|verify you are human|captcha|just a moment|challenge-platform|unusual traffic/.test(text)) {
    return 'human_verification';
  }
  if (/service unavailable|access denied|rate limit|too many requests/.test(text)) return 'egress_blocked';
  return null;
}

function blockedError(state, reason) {
  const retryHint = reason === 'country_restricted'
    ? 'Duck.ai is not available from this egress country. Open https://duck.ai/ in noVNC to check the region, or pin engine_proxies.duckai to another proxy profile. No CAPTCHA or region bypass is attempted.'
    : 'Duck.ai rejected this egress/session. Open https://duck.ai/ in noVNC, complete any human verification manually, then retry; alternatively pin engine_proxies.duckai to another profile. No CAPTCHA/BOTNET bypass is attempted.';
  return new SearchEngineError(
    'DUCKAI_BLOCKED',
    `Duck.ai is unavailable (${reason})`,
    {
      engine: 'duckai',
      session: 'duckai',
      reason,
      current_url: state.url,
      alert: String(state.alertText || '').slice(0, 500),
      retry_hint: retryHint
    }
  );
}

function throwIfBlocked(state) {
  const reason = blockedReason(state);
  if (reason) throw blockedError(state, reason);
}

async function askDuckAi(query, opts, signal) {
  const proxyProfile = opts.proxyProfile || 'auto';
  return await opts.browserPool.withPage({
    proxyProfile,
    url: HOME_URL,
    sessionKey: 'duckai',
    reuseSession: true,
    closeDelayMs: [1000, 2500],
    signal
  }, async (page) => {
    const gotoTimeout = CONFIG.browserTimeoutMs || 45000;
    await page.goto(HOME_URL, { waitUntil: 'domcontentloaded', timeout: gotoTimeout });

    // Detect a country/service rejection before waiting for a composer that may
    // never become usable. This is the fast-fail path measured from the shared
    // proxy: the page still renders, but the answer area says unavailable.
    throwIfBlocked(await readState(page));

    try {
      await page.waitForSelector(PROMPT_SELECTOR, { timeout: 30000 });
    } catch (err) {
      const state = await readState(page);
      throwIfBlocked(state);
      throw new SearchEngineError(
        'DUCKAI_UNAVAILABLE',
        'Duck.ai composer did not become available',
        { engine: 'duckai', session: 'duckai', current_url: state.url, retry_hint: 'Open https://duck.ai/ in noVNC and complete any region/privacy prompt.' }
      );
    }

    const before = await readState(page);
    throwIfBlocked(before);
    await page.fill(PROMPT_SELECTOR, query, { timeout: 15000 });

    const send = page.locator(SEND_SELECTOR).first();
    if (await send.count()) await send.click({ timeout: 10000 });
    else await page.press(PROMPT_SELECTOR, 'Enter');

    const budget = signalRemainingMs(signal);
    const deadline = Date.now() + Math.min(TIMEOUT_MS, budget === null ? TIMEOUT_MS : Math.max(1000, budget));
    let sawUserMessage = false;
    let lastAnswer = '';
    let stablePolls = 0;

    while (Date.now() < deadline) {
      if (signal?.aborted) throw abortError(signal, 'Duck.ai turn aborted');
      const state = await readState(page);
      throwIfBlocked(state);

      if (state.userMessages > before.userMessages) sawUserMessage = true;
      // A reused Duck.ai conversation keeps the previous answer in the DOM. Do
      // not treat that stale node as the result for a prompt the site has not
      // accepted yet; wait until this turn has produced its own user message.
      const isNewAnswer = state.answer !== before.answer
        || state.copyableResponses > before.copyableResponses;
      if (sawUserMessage && state.answer && isNewAnswer) {
        if (state.answer === lastAnswer) stablePolls++;
        else {
          lastAnswer = state.answer;
          stablePolls = 1;
        }
        // The site's own copy button marks a completed last response. The stable
        // text check covers DOM changes where copying is temporarily disabled.
        if (!state.stop && (state.copyableResponses > before.copyableResponses || stablePolls >= 2)) {
          return state.answer;
        }
      }
      await sleep(POLL_MS, signal);
    }

    if (!sawUserMessage) {
      throw new SearchEngineError(
        'DUCKAI_EMPTY',
        'Duck.ai did not accept the prompt',
        { engine: 'duckai', session: 'duckai', retry_hint: 'Open https://duck.ai/ in noVNC and make sure the composer is usable, then retry.' }
      );
    }
    if (lastAnswer) return lastAnswer;
    throw new SearchEngineError(
      'DUCKAI_TIMEOUT',
      `Duck.ai did not finish within ${TIMEOUT_MS}ms`,
      { engine: 'duckai', session: 'duckai', retry_hint: 'Duck.ai can be slow on a shared egress. Retry later, use a shorter prompt, or use the search engine instead.' }
    );
  });
}

export async function searchDuckAI(query, opts = {}) {
  if (query.length > MAX_INPUT_CHARS) {
    throw new SearchEngineError(
      'INPUT_TOO_LONG',
      `Duck.ai query too long (${query.length} chars, max ${MAX_INPUT_CHARS})`,
      { engine: 'duckai', session: 'duckai', max_input_chars: MAX_INPUT_CHARS }
    );
  }
  if (!opts.browserPool) {
    throw new SearchEngineError('BROWSER_UNAVAILABLE', 'Duck.ai requires the Chromium browser pool', { engine: 'duckai' });
  }

  const signal = opts.signal instanceof AbortSignal ? opts.signal : null;
  let release;
  try {
    release = await duckAiTurnLock.acquire(signal);
  } catch (err) {
    throw new SearchEngineError(err.code || 'DUCKAI_BUSY', err.message, {
      ...(err.details || {}),
      engine: 'duckai',
      session: 'duckai',
      retry_hint: 'Duck.ai runs one conversation at a time. Retry later, reduce parallel clients, or raise DUCKAI_MAX_QUEUED.'
    });
  }

  try {
    const answer = (await askDuckAi(query, opts, signal)).trim();
    if (!answer) {
      throw new SearchEngineError('DUCKAI_EMPTY', 'Duck.ai returned an empty answer', { engine: 'duckai', session: 'duckai' });
    }
    return [Object.assign(makeResult({
      title: answer.replace(/\s+/g, ' ').slice(0, 100),
      url: HOME_URL,
      snippet: answer.slice(0, MAX_SNIPPET),
      engine: 'duckai',
      rank: 1
    }), {
      mode: 'anonymous',
      answer_chars: answer.length,
      auth_note: 'Duck.ai anonymous chat. Availability depends on the exit IP and may require a manual region/privacy check in noVNC.'
    })];
  } finally {
    release();
  }
}
