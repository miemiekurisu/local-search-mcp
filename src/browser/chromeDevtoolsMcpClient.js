import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { CONFIG } from '../config/index.js';
import { abortError } from '../utils/abort.js';

// A single callTool has no deadline in the SDK. A wedged browser makes the promise
// never settle, which used to hold the ChatGPT turn lock until the process restarted.
const CALL_TIMEOUT_MS = Math.max(1000, Number(process.env.CHROME_DEVTOOLS_MCP_CALL_TIMEOUT_MS) || 30000);

function sanitizeEnv() {
  const env = { ...process.env };
  for (const key of ['http_proxy', 'https_proxy', 'HTTP_PROXY', 'HTTPS_PROXY']) {
    if (env[key] && !String(env[key]).includes('://')) {
      delete env[key];
    }
  }
  return env;
}

function joinTextContent(result) {
  return (result?.content || [])
    .filter(item => item?.type === 'text' && typeof item.text === 'string')
    .map(item => item.text)
    .join('\n');
}

function parsePages(text) {
  const pages = [];
  for (const line of String(text || '').split('\n')) {
    const match = line.match(/^(\d+):\s+(.+?)(\s+\[selected\])?$/);
    if (!match) continue;
    pages.push({
      index: Number(match[1]),
      url: match[2],
      selected: Boolean(match[3])
    });
  }
  return pages;
}

function parseJsonCodeBlock(text) {
  const match = String(text || '').match(/```json\s*([\s\S]*?)\s*```/i);
  if (!match) {
    throw new Error('chrome-devtools-mcp did not return a JSON code block');
  }
  return JSON.parse(match[1]);
}

export class ChromeDevtoolsMcpClient {
  constructor() {
    this.client = null;
    this.transport = null;
    this.connecting = null;
  }

  async connect() {
    if (this.client) return this.client;
    if (this.connecting) return this.connecting;

    this.connecting = (async () => {
      const transport = new StdioClientTransport({
        command: CONFIG.chromeDevtoolsMcpCommand,
        args: ['--browserUrl', CONFIG.chromeDevtoolsMcpBrowserUrl],
        cwd: process.cwd(),
        env: sanitizeEnv(),
        stderr: 'ignore'
      });
      const client = new Client({
        name: 'local-search-mcp-browser-client',
        version: '0.1.0'
      });
      transport.onclose = () => {
        this.client = null;
        this.transport = null;
      };
      transport.onerror = () => {
        this.client = null;
        this.transport = null;
      };
      await client.connect(transport);
      this.client = client;
      this.transport = transport;
      return client;
    })().finally(() => {
      this.connecting = null;
    });

    return this.connecting;
  }

  async callTool(name, args = {}, { timeoutMs = CALL_TIMEOUT_MS, signal = null } = {}) {
    if (signal?.aborted) throw abortError(signal, `chrome-devtools-mcp ${name} aborted`);
    let timerId;
    let onAbort = null;
    try {
      const client = await this.connect();
      if (signal?.aborted) throw abortError(signal, `chrome-devtools-mcp ${name} aborted`);
      const timeoutP = new Promise((_, reject) => {
        timerId = setTimeout(() => reject(Object.assign(
          new Error(`chrome-devtools-mcp ${name} timed out after ${timeoutMs}ms`),
          { code: 'CHROME_DEVTOOLS_MCP_TIMEOUT', details: { tool: name } }
        )), timeoutMs);
        if (typeof timerId?.unref === 'function') timerId.unref();
      });
      const contenders = [client.callTool({ name, arguments: args }), timeoutP];
      if (signal) {
        contenders.push(new Promise((_, reject) => {
          onAbort = () => reject(abortError(signal, `chrome-devtools-mcp ${name} aborted`));
          signal.addEventListener('abort', onAbort, { once: true });
        }));
      }
      const result = await Promise.race(contenders);
      if (result?.isError) {
        const message = joinTextContent(result) || `chrome-devtools-mcp tool failed: ${name}`;
        throw Object.assign(new Error(message), {
          code: 'CHROME_DEVTOOLS_MCP_TOOL_ERROR',
          details: { tool: name }
        });
      }
      return result;
    } catch (err) {
      await this.close().catch(() => {});
      if (err && typeof err === 'object' && !err.details) {
        err.details = { tool: name };
      }
      throw err;
    } finally {
      if (timerId) clearTimeout(timerId);
      if (signal && onAbort) signal.removeEventListener('abort', onAbort);
    }
  }

  async callToolText(name, args = {}, opts = {}) {
    return joinTextContent(await this.callTool(name, args, opts));
  }

  async callToolJson(name, args = {}, opts = {}) {
    return parseJsonCodeBlock(await this.callToolText(name, args, opts));
  }

  async listPages(opts = {}) {
    return parsePages(await this.callToolText('list_pages', {}, opts));
  }

  async selectPage(pageIdx, opts = {}) {
    await this.callTool('select_page', { pageIdx }, opts);
  }

  async newPage(url, opts = {}) {
    await this.callTool('new_page', { url }, opts);
  }

  async navigatePage(url, opts = {}) {
    await this.callTool('navigate_page', { url }, opts);
  }

  async takeSnapshot(opts = {}) {
    return await this.callToolText('take_snapshot', {}, opts);
  }

  async waitForText(text, opts = {}) {
    return await this.callToolText('wait_for', { text }, opts);
  }

  async fill(uid, value, opts = {}) {
    return await this.callToolText('fill', { uid, value }, opts);
  }

  async click(uid, dblClick = false, opts = {}) {
    return await this.callToolText('click', { uid, dblClick }, opts);
  }

  async evaluateJson(functionSource, args = [], opts = {}) {
    return await this.callToolJson('evaluate_script', { function: functionSource, args }, opts);
  }

  async close() {
    try {
      await this.client?.close();
    } finally {
      await this.transport?.close?.().catch(() => {});
      this.client = null;
      this.transport = null;
      this.connecting = null;
    }
  }
}

const sharedClient = new ChromeDevtoolsMcpClient();

export function getChromeDevtoolsMcpClient() {
  return sharedClient;
}

export async function closeChromeDevtoolsMcpClient() {
  await sharedClient.close();
}
