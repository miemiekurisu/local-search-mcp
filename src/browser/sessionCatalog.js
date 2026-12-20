export const BROWSER_SESSION_CATALOG = {
  chatgpt: {
    id: 'chatgpt',
    label: 'ChatGPT',
    engine: 'chatgpt',
    homeUrl: 'https://chatgpt.com',
    loginUrl: 'https://chatgpt.com/auth/login'
  },
  google: {
    id: 'google',
    label: 'Google',
    engine: 'google',
    homeUrl: 'https://www.google.com/?hl=en',
    loginUrl: 'https://accounts.google.com/'
  },
  deepseek: {
    id: 'deepseek',
    label: 'DeepSeek',
    engine: 'deepseek',
    homeUrl: 'https://chat.deepseek.com',
    loginUrl: 'https://chat.deepseek.com'
  },
  bing: {
    id: 'bing',
    label: 'Bing',
    engine: 'bing',
    homeUrl: 'https://www.bing.com/?setlang=en',
    loginUrl: 'https://login.live.com/'
  },
  // DuckDuckGo uses the normal homepage form in the shared Chromium. It has no
  // account, but the session entry still gives noVNC/manual recovery and status
  // endpoints a stable home URL and keeps its cookies scoped to DuckDuckGo hosts.
  duckduckgo: {
    id: 'duckduckgo',
    label: 'DuckDuckGo',
    engine: 'duckduckgo',
    homeUrl: 'https://duckduckgo.com/',
    loginUrl: 'https://duckduckgo.com/'
  },
  duckai: {
    id: 'duckai',
    label: 'Duck.ai',
    engine: 'duckai',
    homeUrl: 'https://duck.ai/',
    loginUrl: 'https://duck.ai/'
  }
};

export function getBrowserSession(sessionId) {
  return BROWSER_SESSION_CATALOG[sessionId] || null;
}

export function getBrowserSessionByEngine(engine) {
  return Object.values(BROWSER_SESSION_CATALOG).find(session => session.engine === engine) || null;
}

export function listBrowserSessions() {
  return Object.values(BROWSER_SESSION_CATALOG);
}
