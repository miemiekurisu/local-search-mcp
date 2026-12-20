import { getChromeDevtoolsMcpClient, closeChromeDevtoolsMcpClient } from '../browser/chromeDevtoolsMcpClient.js';
import { getBrowserSession } from '../browser/sessionCatalog.js';
import { CONFIG } from '../config/index.js';
import { makeResult, SearchEngineError } from './base.js';
import { ExclusiveQueue } from '../common/exclusiveQueue.js';
import { abortError } from '../utils/abort.js';

const CHATGPT_SESSION = getBrowserSession('chatgpt');

// How many clients may queue for the single ChatGPT tab before we start
// refusing work. Kept small: a queued client already waits minutes behind a
// slow turn, and the device cannot do better by holding more of them.
const CHATGPT_MAX_QUEUED = Math.max(0, Number(process.env.CHATGPT_MAX_QUEUED) || 4);
const chatGptTurnLock = new ExclusiveQueue({
  name: 'ChatGPT browser session',
  maxQueued: CHATGPT_MAX_QUEUED,
  busyCode: 'CHATGPT_BUSY'
});

const CHAT_COMPOSER_PATTERNS = [
  /uid=([^\s]+)\s+textbox\s+"Chat with ChatGPT"/i,
  /uid=([^\s]+)\s+textbox\s+"Ask anything"/i,
  /uid=([^\s]+)\s+textbox\s+".*ChatGPT.*"/i,
  /uid=([^\s]+)\s+textbox\s+".*"\s+.*multiline/i
];

const SEND_BUTTON_PATTERNS = [
  /uid=([^\s]+)\s+button\s+"Send prompt"/i,
  /uid=([^\s]+)\s+button\s+"Send message"/i,
  /uid=([^\s]+)\s+button\s+"Send"/i
];

const TURN_COMPLETION_ACTION_PATTERNS = [
  /\bcopy response\b/i,
  /\bgood response\b/i,
  /\bbad response\b/i,
  /\bread aloud\b/i,
  /复制(响应|回答)/,
  /好的(回复|回答)/,
  /不好的(回复|回答)/
];

function sleep(ms, signal = null) {
  if (signal?.aborted) return Promise.reject(abortError(signal, 'ChatGPT turn aborted'));
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      cleanup();
      reject(abortError(signal, 'ChatGPT turn aborted'));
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

function pageContent(snapshotText) {
  const marker = '## Page content\n';
  const idx = String(snapshotText || '').indexOf(marker);
  return idx >= 0 ? String(snapshotText).slice(idx + marker.length) : String(snapshotText || '');
}

function findUid(snapshotText, patterns) {
  const content = pageContent(snapshotText);
  for (const line of content.split('\n')) {
    for (const pattern of patterns) {
      const match = line.match(pattern);
      if (match) {
        return match[1];
      }
    }
  }
  return null;
}

function isChallengeState(state) {
  const url = String(state?.url || '');
  const text = `${state?.title || ''}\n${state?.bodyText || ''}`.toLowerCase();
  return (
    url.includes('__cf_chl_rt_tk=') ||
    url.includes('/cdn-cgi/challenge-platform/') ||
    text.includes('just a moment') ||
    text.includes('checking your browser') ||
    text.includes('verify you are human') ||
    text.includes('security check') ||
    text.includes('cloudflare')
  );
}

function classifyLoginFailure(state) {
  const url = String(state?.url || CHATGPT_SESSION.loginUrl);
  const text = `${state?.title || ''}\n${state?.bodyText || ''}`.toLowerCase();

  if (
    text.includes('wrong authentication method') ||
    text.includes('use the same social login') ||
    text.includes('already have an account using')
  ) {
    return new SearchEngineError(
      'AUTH_METHOD_MISMATCH',
      'ChatGPT account uses a different sign-in method. Use the original Google/Apple/Microsoft login in the shared browser session.',
      { session: 'chatgpt', login_url: CHATGPT_SESSION.loginUrl, current_url: url }
    );
  }

  if (
    isChallengeState(state) ||
    text.includes('captcha') ||
    text.includes('verification code') ||
    text.includes('two-factor')
  ) {
    return new SearchEngineError(
      'INTERACTIVE_LOGIN_REQUIRED',
      'ChatGPT 触发 CAPTCHA/人机验证或需要登录。请在 noVNC（远程浏览器，端口 6082）里手动完成验证（验证码请人工解开），完成后重试。',
      {
        session: 'chatgpt',
        login_url: CHATGPT_SESSION.loginUrl,
        current_url: url,
        cdp_url: CONFIG.chromeDevtoolsMcpBrowserUrl,
        recovery: 'novnc_human_check',
        retry_hint: 'Open the chatgpt session in noVNC, finish the CAPTCHA/human check manually in the visible Chromium, then retry.'
      }
    );
  }

  return new SearchEngineError(
    'LOGIN_REQUIRED',
    'ChatGPT needs an existing logged-in browser session. Open the shared browser session and sign in manually, then save the session state.',
    {
      session: 'chatgpt',
      login_url: CHATGPT_SESSION.loginUrl,
      current_url: url,
      cdp_url: CONFIG.chromeDevtoolsMcpBrowserUrl,
      retry_hint: 'Open the chatgpt session in noVNC, sign in to ChatGPT in the visible Chromium, save the session, then retry.'
    }
  );
}

function chatGptErrorDetails(extra = {}) {
  return {
    session: 'chatgpt',
    login_url: CHATGPT_SESSION.loginUrl,
    home_url: CHATGPT_SESSION.homeUrl,
    cdp_url: CONFIG.chromeDevtoolsMcpBrowserUrl,
    retry_hint: 'Open the chatgpt session in noVNC and make sure the visible Chromium is logged in and past any human verification.',
    ...extra
  };
}

function classifyMcpFailure(err) {
  const message = String(err?.message || err || '');
  if (/ECONNREFUSED|fetch failed|browser.*closed|Target page, context or browser has been closed|connect/i.test(message)) {
    return 'BROWSER_UNAVAILABLE';
  }
  return 'CHROME_DEVTOOLS_MCP_ERROR';
}

async function getChatState(client, signal = null) {
  return await client.evaluateJson(`() => {
    const completionPattern = /copy response|good response|bad response|read aloud|复制(响应|回答)|好的(回复|回答)|不好的(回复|回答)/i;
    const buttonLabel = button =>
      (button.getAttribute('aria-label') || button.innerText || button.textContent || '').trim();
    const collectButtonLabels = root =>
      Array.from(root?.querySelectorAll?.('button') || [])
        .map(buttonLabel)
        .filter(Boolean)
        .slice(0, 40);
    const assistantNodes = Array.from(document.querySelectorAll(
      '[data-message-author-role="assistant"], li[data-message-role="assistant"]'
    ));
    const latestAssistant = assistantNodes[assistantNodes.length - 1];
    const candidateSet = new Set();
    const candidates = [];
    const pushCandidate = candidate => {
      if (candidate instanceof HTMLElement && !candidateSet.has(candidate)) {
        candidateSet.add(candidate);
        candidates.push(candidate);
      }
    };
    pushCandidate(latestAssistant?.closest?.('[data-testid^="conversation-turn-"]'));
    pushCandidate(latestAssistant?.closest?.('[data-message-id]'));
    for (let node = latestAssistant; node instanceof HTMLElement; node = node.parentElement) {
      pushCandidate(node);
      if (candidates.length >= 8) break;
    }

    let latestTurnActionLabels = [];
    let latestTurnHasCompletionActions = false;
    for (const candidate of candidates) {
      const labels = collectButtonLabels(candidate);
      const hasCompletionActions = labels.some(label => completionPattern.test(label));
      if (hasCompletionActions) {
        latestTurnActionLabels = labels;
        latestTurnHasCompletionActions = true;
        break;
      }
      if (!latestTurnActionLabels.length && labels.length) {
        latestTurnActionLabels = labels;
      }
    }

    const composer =
      document.querySelector('textarea[id*="prompt"], textarea[class*="composer"], div[contenteditable="true"][id*="prompt-textarea"]') ||
      document.querySelector('div[contenteditable="true"][role="textbox"]') ||
      document.querySelector('textarea[aria-label*="Chat"]') ||
      document.querySelector('.ProseMirror[contenteditable="true"]');
    const stopButton =
      document.querySelector('button[data-testid="stop-button"]') ||
      Array.from(document.querySelectorAll('button')).find(button => /stop/i.test(buttonLabel(button)));
    return {
      url: location.href,
      title: document.title,
      bodyText: (document.body?.innerText || '').slice(0, 8000),
      composerVisible: Boolean(composer && (composer.getClientRects().length || composer.offsetWidth || composer.offsetHeight)),
      isGenerating: Boolean(stopButton),
      assistantCount: assistantNodes.length,
      latestAssistantText: latestAssistant instanceof HTMLElement ? latestAssistant.innerText.trim() : '',
      latestTurnActionLabels,
      latestTurnHasCompletionActions,
      notLoggedIn: /sign up for free/i.test(document.body?.innerText || ''),
      loginIntercept: /sign in is required to continue|sign in to continue/i.test(document.body?.innerText || '')
    };
  }`, [], { signal });
}

function hasTurnCompletionActions(state) {
  if (state?.latestTurnHasCompletionActions) {
    return true;
  }
  return (state?.latestTurnActionLabels || []).some(label =>
    TURN_COMPLETION_ACTION_PATTERNS.some(pattern => pattern.test(label))
  );
}

async function ensureSelectedChatPage(client, signal = null) {
  if (signal?.aborted) throw abortError(signal, 'ChatGPT turn aborted');
  const pages = await client.listPages({ signal });
  let target = pages.find(page => page.url.includes('chatgpt.com'));

  if (!target) {
    await client.newPage(CHATGPT_SESSION.homeUrl, { signal });
    const refreshed = await client.listPages({ signal });
    target = refreshed.find(page => page.url.includes('chatgpt.com')) || refreshed[refreshed.length - 1];
  }

  if (!target) {
    throw new SearchEngineError('ENGINE_ERROR', 'chrome-devtools-mcp could not open a ChatGPT page');
  }

  await client.selectPage(target.index, { signal });
  // 每次强制回首页：在旧会话里续问会让基线统计失效（历史上的
  // conversation 里已经存在回复轮），也避免旧问题上下文污染新回答。
  if (!/^https:\/\/chatgpt\.com\/?([?#].*)?$/.test(target.url)) {
    await client.navigatePage(CHATGPT_SESSION.homeUrl, { signal });
  }
}

function stripSaidPrefix(text) {
  return String(text || '').replace(/^chatgpt said:?\s*/i, '').trim();
}

async function waitForComposer(client, timeoutMs = 30000, signal = null) {
  const deadline = Date.now() + timeoutMs;
  let lastState = null;

  while (Date.now() < deadline) {
    if (signal?.aborted) throw abortError(signal, 'ChatGPT turn aborted');
    lastState = await getChatState(client, signal).catch((err) => {
      if (signal?.aborted || err?.code === 'ABORTED') throw err;
      return lastState;
    });
    if (lastState?.composerVisible) {
      return lastState;
    }
    await sleep(isChallengeState(lastState) ? 1500 : 1000, signal);
  }

  throw classifyLoginFailure(lastState);
}

async function sendPrompt(client, query, signal = null) {
  if (signal?.aborted) throw abortError(signal, 'ChatGPT turn aborted');
  const snapshot = await client.takeSnapshot({ signal });
  const composerUid = findUid(snapshot, CHAT_COMPOSER_PATTERNS);
  if (!composerUid) {
    throw new SearchEngineError('NO_INPUT', 'ChatGPT input box was not found in the browser snapshot');
  }

  await client.fill(composerUid, query, { signal });

  const snapshotAfterFill = await client.takeSnapshot({ signal });
  const sendButtonUid = findUid(snapshotAfterFill, SEND_BUTTON_PATTERNS);
  if (sendButtonUid) {
    await client.click(sendButtonUid, false, { signal });
    return;
  }

  const sent = await client.evaluateJson(`() => {
    const button =
      document.querySelector('button[data-testid="send-button"]:not([disabled])') ||
      document.querySelector('button[aria-label*="Send"]:not([disabled])');
    if (button instanceof HTMLElement) {
      button.click();
      return { sent: true, via: 'dom-click' };
    }
    return { sent: false };
  }`, [], { signal });

  if (!sent?.sent) {
    throw new SearchEngineError('NO_SUBMIT', 'ChatGPT submit button was not found after filling the prompt');
  }
}

async function waitForAssistantReply(client, baseline, signal = null) {
  const baselineCount = Number(baseline?.count || 0);
  const baselineText = String(baseline?.text || '');
  const deadline = Date.now() + Math.max(CONFIG.browserTimeoutMs * 3, 90000);
  let lastSeen = '';
  let stablePolls = 0;
  let completionActionPolls = 0;
  let settledPolls = 0;
  let backendFailurePolls = 0;

  while (Date.now() < deadline) {
    if (signal?.aborted) throw abortError(signal, 'ChatGPT turn aborted');
    const state = await getChatState(client, signal);
    if (process.env.CHATGPT_DEBUG === '1') {
      console.error(`[chatgpt][poll] composer=${state?.composerVisible} count=${state?.assistantCount} baseline=${baselineCount} busy=${state?.isGenerating} intercept=${state?.loginIntercept} url=${String(state?.url || '').slice(0, 60)} text=${JSON.stringify(String(state?.latestAssistantText || '').slice(0, 60))}`);
    }
    const noAssistantYet = !(state.assistantCount > baselineCount);
    if (noAssistantYet && /unable to connect/i.test(String(state.bodyText || ''))) {
      backendFailurePolls++;
      if (backendFailurePolls >= 3) {
        throw new SearchEngineError(
          'CHATGPT_BACKEND_ERROR',
          "ChatGPT 连续返回 'Unable to connect'（匿名会话后端连接失败：常见于代理出口被拒、匿名额度不可用或区域限制）。可在 noVNC（端口 6082）里手动点重试验证，或登录 chatgpt 会话后重试。",
          chatGptErrorDetails({
            retry_hint: 'Open the chatgpt session in noVNC (port 6082), press Retry manually to confirm, or log in to the chatgpt session, then retry.'
          })
        );
      }
    }
    if (state.composerVisible) {
      const latest = String(state.latestAssistantText || '').trim();
      // 计数增长或文本变化都算"来了新回复"：页面可能复用/重定向，仅靠
      // assistantCount 与基线比较大小时会漏判（如旧会话里继续提问）。
      if (latest && (state.assistantCount > baselineCount || latest !== baselineText)) {
        const textUnchanged = latest === lastSeen;
        stablePolls = textUnchanged ? stablePolls + 1 : 0;
        completionActionPolls = hasTurnCompletionActions(state) ? completionActionPolls + 1 : 0;
        settledPolls = state.isGenerating ? 0 : settledPolls + 1;

        if (completionActionPolls >= 2 && stablePolls >= 1) {
          return latest;
        }

        if (settledPolls >= 2 && stablePolls >= 2) {
          return latest;
        }

        lastSeen = latest;
      }
    } else if (state.loginIntercept) {
      throw new SearchEngineError(
        'LOGIN_REQUIRED',
        'ChatGPT 未登录（匿名轻量级对话额度已用尽或被要求登录）。请通过 noVNC（远程浏览器，端口 6082）打开 chatgpt 会话，手动完成登录后保存会话，再重试。',
        chatGptErrorDetails({
          retry_hint: 'Open the chatgpt session in noVNC (port 6082), sign in to ChatGPT in the visible Chromium, save the session, then retry.'
        })
      );
    } else if (!state.composerVisible && (state.url.includes('/auth/') || isChallengeState(state))) {
      throw classifyLoginFailure(state);
    }

    await sleep(1500, signal);
  }
    /* c8 ignore start -- real-time 90s+ assistant poll deadline, not testable timely */
  throw new SearchEngineError('NO_RESPONSE', 'Timed out waiting for ChatGPT response');
    /* c8 ignore stop */
}

export async function searchChatGPT(query, opts = {}) {
  // One Chrome-DevTools-MCP client and one selected ChatGPT tab are shared by
  // every caller, so turns must never overlap: two concurrent searches would
  // both fill the same composer and then each parse the other's reply as its
  // own answer. This engine also sits outside MAX_CONCURRENT_PAGES, so the lock
  // below is its only backpressure — bounded and cancellable on purpose.
  const signal = opts.signal instanceof AbortSignal ? opts.signal : null;
  let release;
  try {
    release = await chatGptTurnLock.acquire(signal);
  } catch (err) {
    throw new SearchEngineError(err.code || 'CHATGPT_BUSY', err.message, {
      ...(err.details || {}),
      retry_hint: 'ChatGPT searches run one at a time on the shared tab. Retry later, reduce parallel clients, or raise CHATGPT_MAX_QUEUED.'
    });
  }
  try {
    return await runChatGptTurn(query, signal);
  } finally {
    release();
  }
}

async function runChatGptTurn(query, signal = null) {
  try {
    if (signal?.aborted) throw abortError(signal, 'ChatGPT turn aborted');
    const client = getChromeDevtoolsMcpClient();

    await ensureSelectedChatPage(client, signal);
    const readyState = await waitForComposer(client, 30000, signal);
    if (readyState.notLoggedIn) {
      // 未登录时 ChatGPT 仍允许轻量级匿名对话：继续执行，由结果标注模式，
      // 调用方按 auth_note 提示终端用户（匿名有频率/能力限制，可能触发验证码）。
      console.error('[chatgpt] not logged in — proceeding in anonymous lightweight chat mode');
    }
    const chatgptMode = readyState.notLoggedIn ? 'anonymous' : 'logged_in';
    const baselineCount = Number(readyState.assistantCount || 0);

    await sendPrompt(client, query, signal);
    const response = stripSaidPrefix(await waitForAssistantReply(client, {
      count: baselineCount,
      text: readyState.latestAssistantText || ''
    }, signal));
    const snippet = response.slice(0, 1800);

    return [Object.assign(makeResult({
      title: response.slice(0, 100),
      url: CHATGPT_SESSION.homeUrl,
      snippet,
      engine: 'chatgpt',
      rank: 1
    }), {
      mode: chatgptMode,
      auth_note: chatgptMode === 'anonymous'
        ? 'ChatGPT 未登录：本次为匿名轻量级对话结果（有频率与能力限制，可能中途触发登录墙或 CAPTCHA）。如需完整功能请在 noVNC 登录 chatgpt 会话。'
        : 'ChatGPT 已登录会话。'
    })];
  } catch (err) {
    // An aborted turn may be parked inside a DevTools call that never answers.
    // Closing the shared client is the only bounded way to break that call; the next
    // turn reconnects lazily.
    if (signal?.aborted || err?.code === 'ABORTED') {
      await closeChromeDevtoolsMcpClient().catch(() => {});
      throw err?.code === 'ABORTED' ? err : abortError(signal, 'ChatGPT turn aborted');
    }
    if (err instanceof SearchEngineError) {
      err.details = chatGptErrorDetails(err.details);
      throw err;
    }
    throw new SearchEngineError(
      classifyMcpFailure(err),
      `ChatGPT Chromium session failed: ${err?.message || err}`,
      chatGptErrorDetails()
    );
  }
}
