// bt_agent 的服务端：配置读写、OpenAI 流式代理、联网工具（搜索/抓取）、以及 /ws/agent。
//
// 设计：Agent 主循环在 bt_agent 进程里（工具要跑在用户窗口所在的机器上），
// 服务端只做无状态代理——一次 agent.run 对应一轮模型请求。API Key 只留在服务端。
import crypto from 'node:crypto';
import dns from 'node:dns/promises';
import fs from 'node:fs';
import { spawn } from 'node:child_process';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
import type { Express, Request, Response as ExpressResponse } from 'express';
import type { IncomingMessage, Server } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocket, WebSocketServer } from 'ws';
import { paneCliInfo } from './pty-manager.js';

const CONFIG_PATH = path.join(__dirname, '../.run/agent-config.json');
const DEFAULT_URL = 'https://api.openai.com/v1';
const DEFAULT_MODEL = 'gpt-4o-mini';

export interface AgentConfig {
  url: string;
  apiKey: string;
  model: string;
  searchEnabled: boolean;
  fetchEnabled: boolean;
  /** 单次任务的 token 预算（prompt+completion），0 表示不限 */
  budgetTokens: number;
}

function defaultConfig(): AgentConfig {
  return {
    url: DEFAULT_URL,
    apiKey: '',
    model: DEFAULT_MODEL,
    searchEnabled: true,
    fetchEnabled: true,
    budgetTokens: 0,
  };
}

function readConfig(): AgentConfig {
  const base = defaultConfig();
  try {
    const raw = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8')) as Partial<AgentConfig>;
    return {
      url: typeof raw.url === 'string' && raw.url.trim() ? raw.url.trim() : base.url,
      apiKey: typeof raw.apiKey === 'string' ? raw.apiKey : '',
      model: typeof raw.model === 'string' && raw.model.trim() ? raw.model.trim() : base.model,
      searchEnabled: raw.searchEnabled !== false,
      fetchEnabled: raw.fetchEnabled !== false,
      budgetTokens:
        typeof raw.budgetTokens === 'number' && raw.budgetTokens >= 0
          ? Math.min(Math.floor(raw.budgetTokens), 2_000_000)
          : 0,
    };
  } catch {
    return base;
  }
}

function writeConfig(cfg: AgentConfig): void {
  fs.mkdirSync(path.dirname(CONFIG_PATH), { recursive: true });
  // 写前留一份上一版，避免下次保存时配置被意外覆盖后无法找回
  try {
    if (fs.existsSync(CONFIG_PATH)) {
      fs.copyFileSync(CONFIG_PATH, `${CONFIG_PATH}.bak`);
    }
  } catch {
    /* ignore */
  }
  fs.writeFileSync(CONFIG_PATH, `${JSON.stringify(cfg, null, 2)}\n`, { mode: 0o600 });
  try {
    fs.chmodSync(CONFIG_PATH, 0o600);
  } catch {
    /* ignore */
  }
}

/** 回给浏览器的配置：不带明文 Key，只给掩码 */
function publicConfig(): Record<string, unknown> {
  const cfg = readConfig();
  const key = cfg.apiKey;
  const hint = key ? `${key.slice(0, 3)}…${key.slice(-4)}` : '';
  let savedAt = '';
  try {
    savedAt = fs.statSync(CONFIG_PATH).mtime.toISOString();
  } catch {
    /* 还没保存过 */
  }
  return {
    url: cfg.url,
    model: cfg.model,
    hasKey: Boolean(key),
    keyHint: hint,
    searchEnabled: cfg.searchEnabled,
    fetchEnabled: cfg.fetchEnabled,
    budgetTokens: cfg.budgetTokens,
    savedAt,
  };
}

/** OpenAI 兼容地址：<base>/chat/completions */
function chatUrl(base: string): string {
  const b = base.replace(/\/+$/, '');
  if (/\/chat\/completions$/.test(b)) return b;
  return `${b}/chat/completions`;
}

class AgentError extends Error {}

async function callOpenAi(
  cfg: AgentConfig,
  body: Record<string, unknown>,
  signal: AbortSignal,
): Promise<globalThis.Response> {
  if (!cfg.apiKey) throw new AgentError('尚未配置 API Key（设置 → AI 助手）');
  const res = await fetch(chatUrl(cfg.url), {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${cfg.apiKey}`,
    },
    body: JSON.stringify(body),
    signal,
  });
  if (!res.ok) {
    const text = (await res.text().catch(() => '')).slice(0, 500);
    throw new AgentError(`模型接口返回 HTTP ${res.status}${text ? `：${text}` : ''}`);
  }
  return res;
}

const TOOL_SCHEMA = [
  {
    type: 'function',
    function: {
      name: 'run_command',
      description: '在用户窗口所在机器的当前目录执行一条 shell 命令，返回退出码与输出。',
      parameters: {
        type: 'object',
        properties: {
          command: { type: 'string', description: '要执行的命令' },
          cwd: { type: 'string', description: '工作目录（默认当前目录）' },
          timeout: { type: 'number', description: '超时秒数（默认 120）' },
        },
        required: ['command'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'read_file',
      description: '读取文本文件内容（可指定起始行与行数）。',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string' },
          offset: { type: 'number', description: '起始行（1 起，默认 1）' },
          limit: { type: 'number', description: '最多读取行数（默认 800）' },
        },
        required: ['path'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'write_file',
      description: '写入文本文件（覆盖），需要用户在终端确认。',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string' },
          content: { type: 'string' },
        },
        required: ['path', 'content'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'list_dir',
      description: '列出目录内容（名称、类型、大小）。',
      parameters: {
        type: 'object',
        properties: { path: { type: 'string' } },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'web_search',
      description: '联网搜索，返回若干条标题/链接/摘要。',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string' },
          n: { type: 'number', description: '结果条数（默认 6，最多 10）' },
        },
        required: ['query'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'web_fetch',
      description: '抓取一个网页正文（纯文本，截断）。',
      parameters: {
        type: 'object',
        properties: { url: { type: 'string' } },
        required: ['url'],
      },
    },
  },
];

// ---------------------------------------------------------------------------
// 联网工具（服务端执行）：SSRF 防护 + 抓取
// ---------------------------------------------------------------------------

const UA =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124 Safari/537.36';

function isPrivateIp(ip: string): boolean {
  if (net.isIPv4(ip)) {
    const p = ip.split('.').map(Number);
    if (p[0] === 10 || p[0] === 127 || p[0] === 0) return true;
    if (p[0] === 169 && p[1] === 254) return true;
    if (p[0] === 172 && p[1] >= 16 && p[1] <= 31) return true;
    if (p[0] === 192 && p[1] === 168) return true;
    if (p[0] === 100 && p[1] >= 64 && p[1] <= 127) return true;
    if (p[0] >= 224) return true;
    return false;
  }
  const lower = ip.toLowerCase();
  if (lower === '::1' || lower === '::') return true;
  if (lower.startsWith('fc') || lower.startsWith('fd')) return true;
  if (lower.startsWith('fe8') || lower.startsWith('fe9') || lower.startsWith('fea') || lower.startsWith('feb')) {
    return true;
  }
  if (lower.startsWith('::ffff:')) return isPrivateIp(lower.slice(7));
  return false;
}

/** 只允许公网 http/https，防止被用来探测内网 */
async function assertPublicUrl(raw: string): Promise<URL> {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new AgentError(`无效的网址：${raw}`);
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw new AgentError('只支持 http/https 网址');
  }
  if (u.username || u.password) throw new AgentError('网址里不能带账号密码');
  const host = u.hostname.replace(/^\[|\]$/g, '');
  if (net.isIP(host)) {
    if (isPrivateIp(host)) throw new AgentError('不允许访问内网地址');
    return u;
  }
  let addrs: Array<{ address: string }>;
  try {
    addrs = await dns.lookup(host, { all: true });
  } catch {
    throw new AgentError(`域名解析失败：${host}`);
  }
  if (addrs.length === 0) throw new AgentError(`域名解析失败：${host}`);
  for (const a of addrs) {
    if (isPrivateIp(a.address)) throw new AgentError('不允许访问内网地址');
  }
  return u;
}

async function fetchLimited(
  rawUrl: string,
  opts: { maxBytes: number; timeoutMs: number; signal?: AbortSignal },
): Promise<{ url: string; status: number; contentType: string; body: string }> {
  let current = rawUrl;
  for (let hop = 0; hop < 4; hop++) {
    const u = await assertPublicUrl(current);
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), opts.timeoutMs);
    const onAbort = (): void => ctrl.abort();
    opts.signal?.addEventListener('abort', onAbort);
    try {
      const res = await fetch(u, {
        redirect: 'manual',
        headers: { 'User-Agent': UA, Accept: 'text/html,application/json;q=0.9,*/*;q=0.8' },
        signal: ctrl.signal,
      });
      if (res.status >= 300 && res.status < 400) {
        const loc = res.headers.get('location');
        if (!loc) throw new AgentError(`重定向缺少 Location（HTTP ${res.status}）`);
        current = new URL(loc, u).toString();
        continue;
      }
      const reader = res.body?.getReader();
      if (!reader) throw new AgentError('响应没有正文');
      const chunks: Uint8Array[] = [];
      let total = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        total += value.byteLength;
        if (total > opts.maxBytes) {
          void reader.cancel().catch(() => {});
          break;
        }
        chunks.push(value);
      }
      const body = Buffer.concat(chunks.map((c) => Buffer.from(c))).toString('utf8');
      return {
        url: u.toString(),
        status: res.status,
        contentType: res.headers.get('content-type') ?? '',
        body,
      };
    } finally {
      clearTimeout(timer);
      opts.signal?.removeEventListener('abort', onAbort);
    }
  }
  throw new AgentError('重定向次数过多');
}

function decodeEntities(s: string): string {
  return s
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&#(\d+);/g, (_m, d: string) => String.fromCodePoint(Number(d)))
    .replace(/&#x([0-9a-f]+);/gi, (_m, h: string) => String.fromCodePoint(parseInt(h, 16)));
}

function stripTags(html: string): string {
  return decodeEntities(
    html
      .replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<[^>]+>/g, ' ')
      .replace(/\s+/g, ' ')
      .trim(),
  );
}

function unwrapDuckUrl(href: string): string {
  try {
    const u = new URL(href, 'https://duckduckgo.com');
    const uddg = u.searchParams.get('uddg');
    if (uddg) return uddg;
    return u.toString();
  } catch {
    return href;
  }
}

async function searchWeb(query: string, n: number): Promise<Array<Record<string, string>>> {
  const count = Math.min(Math.max(n || 6, 1), 10);
  const errors: string[] = [];
  // 1) DuckDuckGo HTML 版
  try {
    const res = await fetchLimited(`https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`, {
      maxBytes: 700_000,
      timeoutMs: 15_000,
    });
    const results: Array<Record<string, string>> = [];
    const re =
      /<a[^>]+class="[^"]*result__a[^"]*"[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>[\s\S]*?(?:<a[^>]+class="[^"]*result__snippet[^"]*"[^>]*>([\s\S]*?)<\/a>)?/gi;
    let m: RegExpExecArray | null;
    while ((m = re.exec(res.body)) && results.length < count) {
      const url = unwrapDuckUrl(decodeEntities(m[1]));
      const title = stripTags(m[2] ?? '');
      const snippet = stripTags(m[3] ?? '');
      if (!url || !title) continue;
      if (!/^https?:\/\//i.test(url)) continue;
      results.push({ title, url, snippet });
    }
    if (results.length > 0) return results;
    errors.push('DuckDuckGo 没有解析出结果');
  } catch (e) {
    errors.push(`DuckDuckGo：${e instanceof Error ? e.message : String(e)}`);
  }
  // 2) Bing 兜底
  try {
    const res = await fetchLimited(`https://www.bing.com/search?q=${encodeURIComponent(query)}&setlang=zh-hans`, {
      maxBytes: 900_000,
      timeoutMs: 15_000,
    });
    const results: Array<Record<string, string>> = [];
    const blocks = res.body.split(/<li class="b_algo"/i).slice(1);
    for (const block of blocks) {
      if (results.length >= count) break;
      const link = /<h2[^>]*>[\s\S]*?<a[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i.exec(block);
      if (!link) continue;
      const snippet = /<p[^>]*>([\s\S]*?)<\/p>/i.exec(block);
      const url = decodeEntities(link[1]);
      const title = stripTags(link[2] ?? '');
      if (!title || !/^https?:\/\//i.test(url)) continue;
      results.push({ title, url, snippet: stripTags(snippet?.[1] ?? '') });
    }
    if (results.length > 0) return results;
    errors.push('Bing 没有解析出结果');
  } catch (e) {
    errors.push(`Bing：${e instanceof Error ? e.message : String(e)}`);
  }
  throw new AgentError(`搜索失败（${errors.join('；')}）`);
}

async function fetchPageText(rawUrl: string): Promise<Record<string, string>> {
  const res = await fetchLimited(rawUrl, { maxBytes: 900_000, timeoutMs: 20_000 });
  const isJson = res.contentType.includes('json');
  const text = isJson ? res.body.slice(0, 4000) : stripTags(res.body).slice(0, 4000);
  const titleMatch = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(res.body);
  return {
    url: res.url,
    title: titleMatch ? stripTags(titleMatch[1]) : '',
    text,
  };
}

// ---------------------------------------------------------------------------
// WebSocket：/ws/agent
// ---------------------------------------------------------------------------

interface ChatMessage {
  role: string;
  content?: unknown;
  tool_calls?: unknown;
  tool_call_id?: unknown;
  name?: unknown;
}

function asMessages(value: unknown): ChatMessage[] {
  if (!Array.isArray(value)) throw new AgentError('messages 必须是数组');
  return value.filter((m): m is ChatMessage => Boolean(m) && typeof m === 'object') as ChatMessage[];
}

const agentWss = new WebSocketServer({ noServer: true, perMessageDeflate: { threshold: 512 } });

/** upgrade 分发：由 server/index.ts 调用 */
export function handleAgentUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
  const u = new URL(req.url ?? '/', 'http://localhost');
  const pane = u.searchParams.get('pane') ?? '';
  const token = u.searchParams.get('token') ?? '';
  const info = pane ? paneCliInfo(pane) : null;
  const okToken =
    info &&
    token &&
    token.length === info.token.length &&
    crypto.timingSafeEqual(Buffer.from(token), Buffer.from(info.token));
  if (!okToken) {
    socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
    socket.destroy();
    return;
  }
  agentWss.handleUpgrade(req, socket, head, (ws) => {
    agentWss.emit('connection', ws, req);
  });
}

interface ToolCall {
  id: string;
  name: string;
  args: string;
}

agentWss.on('connection', (ws: WebSocket) => {
  // bt_agent 传来的帧不一定是合法 UTF-8（例如工具结果里含二进制字节）。
  // ws 对这种情况会 emit('error')；没有监听器时 Node 会当成未捕获异常直接退出整个服务。
  ws.on('error', () => {
    try {
      ws.terminate();
    } catch {
      /* ignore */
    }
  });

  let abort: AbortController | null = null;
  let activeId = '';

  const send = (msg: Record<string, unknown>): void => {
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
  };

  // 连接建立后先下发一次运行参数（token 预算等），工具侧据此做预算控制
  send({ type: 'agent.hello', budgetTokens: readConfig().budgetTokens });

  const runOne = async (id: string, messages: ChatMessage[], modelOverride: string): Promise<void> => {
    abort?.abort();
    const ctrl = new AbortController();
    abort = ctrl;
    activeId = id;
    const cfg = readConfig();
    const model = modelOverride || cfg.model;
    // 联网工具按开关裁剪
    const tools = TOOL_SCHEMA.filter((t) => {
      const name = t.function.name;
      if (name === 'web_search') return cfg.searchEnabled;
      if (name === 'web_fetch') return cfg.fetchEnabled;
      return true;
    });
    try {
      const res = await callOpenAi(
        cfg,
        { model, messages, tools, stream: true, stream_options: { include_usage: true } },
        ctrl.signal,
      );
      const reader = res.body?.getReader();
      if (!reader) throw new AgentError('模型接口没有返回正文流');
      const decoder = new TextDecoder();
      let buf = '';
      const calls = new Map<number, ToolCall>();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        for (;;) {
          const nl = buf.indexOf('\n');
          if (nl < 0) break;
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (!line.startsWith('data:')) continue;
          const payload = line.slice(5).trim();
          if (!payload || payload === '[DONE]') continue;
          let chunk: {
            choices?: Array<{
              delta?: {
                content?: string | null;
                reasoning_content?: string | null;
                tool_calls?: Array<{
                  index?: number;
                  id?: string;
                  function?: { name?: string; arguments?: string };
                }>;
              };
            }>;
            usage?: { prompt_tokens?: number; completion_tokens?: number } | null;
          };
          try {
            chunk = JSON.parse(payload);
          } catch {
            continue;
          }
          const delta = chunk.choices?.[0]?.delta;
          if (delta?.content) send({ type: 'agent.delta', id, text: delta.content });
          if (delta?.reasoning_content) {
            send({ type: 'agent.thinking', id, text: delta.reasoning_content });
          }
          for (const tc of delta?.tool_calls ?? []) {
            const idx = typeof tc.index === 'number' ? tc.index : 0;
            const cur = calls.get(idx) ?? { id: '', name: '', args: '' };
            if (tc.id) cur.id = tc.id;
            if (tc.function?.name) cur.name = tc.function.name;
            if (tc.function?.arguments) cur.args += tc.function.arguments;
            calls.set(idx, cur);
          }
          if (chunk.usage) {
            send({
              type: 'agent.usage',
              id,
              prompt_tokens: chunk.usage.prompt_tokens ?? 0,
              completion_tokens: chunk.usage.completion_tokens ?? 0,
            });
          }
        }
      }
      const list = [...calls.entries()]
        .sort((a, b) => a[0] - b[0])
        .map(([, c]) => c)
        .filter((c) => c.name);
      if (list.length > 0) send({ type: 'agent.tool_calls', id, calls: list });
      send({ type: 'agent.done', id });
    } catch (e) {
      if (ctrl.signal.aborted) {
        send({ type: 'agent.cancelled', id });
        return;
      }
      send({ type: 'agent.error', id, message: e instanceof Error ? e.message : String(e) });
    } finally {
      if (abort === ctrl) abort = null;
    }
  };

  ws.on('message', (raw) => {
    let msg: {
      type?: string;
      id?: string;
      messages?: unknown;
      model?: string;
      callId?: string;
      name?: string;
      args?: unknown;
    };
    try {
      msg = JSON.parse(raw.toString());
    } catch {
      send({ type: 'agent.error', id: '', message: '无效的消息（不是 JSON）' });
      return;
    }
    const id = typeof msg.id === 'string' ? msg.id : '';
    if (msg.type === 'agent.cancel') {
      abort?.abort();
      return;
    }
    if (msg.type === 'agent.run') {
      void runOne(id, asMessages(msg.messages), typeof msg.model === 'string' ? msg.model : '');
      return;
    }
    if (msg.type === 'agent.tool') {
      const callId = msg.callId ?? '';
      const name = msg.name ?? '';
      const args = (msg.args ?? {}) as Record<string, unknown>;
      void (async () => {
        try {
          let result: unknown;
          if (name === 'web_search') {
            if (!readConfig().searchEnabled) throw new AgentError('联网搜索已在设置里关闭');
            result = {
              query: String(args.query ?? ''),
              results: await searchWeb(String(args.query ?? ''), Number(args.n ?? 6)),
            };
          } else if (name === 'web_fetch') {
            if (!readConfig().fetchEnabled) throw new AgentError('网页抓取已在设置里关闭');
            result = await fetchPageText(String(args.url ?? ''));
          } else {
            throw new AgentError(`未知的服务端工具：${name}`);
          }
          send({ type: 'agent.tool_result', id, callId, name, result });
        } catch (e) {
          send({
            type: 'agent.tool_result',
            id,
            callId,
            name,
            error: e instanceof Error ? e.message : String(e),
          });
        }
      })();
      return;
    }
    send({ type: 'agent.error', id, message: `未知消息类型：${String(msg.type)}` });
  });

  ws.on('close', () => {
    abort?.abort();
    abort = null;
    void activeId;
  });
});

// ---------------------------------------------------------------------------
// 本机 bt_agent：bin/bt_agent 缺失（或指向的构建产物不存在）时后台构建一次
// ---------------------------------------------------------------------------

function ensureLocalAgent(): void {
  const repoRoot = path.join(__dirname, '../');
  const binDir = path.join(repoRoot, 'bin');
  const link = path.join(binDir, 'bt_agent');
  const target = path.join(repoRoot, 'satellite/dist/tools/bt_agent');
  if (fs.existsSync(link) && fs.existsSync(target)) return;
  const buildScript = path.join(repoRoot, 'satellite/build.sh');
  if (!fs.existsSync(buildScript)) return;
  try {
    const logFile = path.join(repoRoot, '.run/bt-agent-build.log');
    fs.mkdirSync(path.dirname(logFile), { recursive: true });
    const out = fs.openSync(logFile, 'a');
    // 后台构建：不阻塞服务启动，日志写入 .run/bt-agent-build.log
    spawn('bash', [buildScript, 'local-tools'], {
      cwd: repoRoot,
      stdio: ['ignore', out, out],
      detached: true,
    }).unref();
    console.log('[agent] bin/bt_agent 缺失，已在后台构建（日志 .run/bt-agent-build.log）');
  } catch (e) {
    console.warn('[agent] 自动构建 bt_agent 失败：', e instanceof Error ? e.message : String(e));
  }
  try {
    if (!fs.existsSync(link) && fs.existsSync(target)) {
      fs.mkdirSync(binDir, { recursive: true });
      fs.symlinkSync(path.relative(binDir, target), link);
    }
  } catch {
    /* 链接创建失败就手动跑 bash satellite/build.sh local-tools */
  }
}

// ---------------------------------------------------------------------------
// HTTP：配置读写与测试
// ---------------------------------------------------------------------------

export function registerAgentRoutes(app: Express): void {
  ensureLocalAgent();
  app.get('/api/agent/config', (_req: Request, res: ExpressResponse) => {
    res.json(publicConfig());
  });

  app.post('/api/agent/config', (req: Request, res: ExpressResponse) => {
    const body = (req.body ?? {}) as {
      url?: unknown;
      apiKey?: unknown;
      model?: unknown;
      searchEnabled?: unknown;
      fetchEnabled?: unknown;
      clearKey?: unknown;
      budgetTokens?: unknown;
    };
    const cur = readConfig();
    const next: AgentConfig = {
      url: typeof body.url === 'string' && body.url.trim() ? body.url.trim() : cur.url,
      apiKey: cur.apiKey,
      model: typeof body.model === 'string' && body.model.trim() ? body.model.trim() : cur.model,
      searchEnabled: typeof body.searchEnabled === 'boolean' ? body.searchEnabled : cur.searchEnabled,
      fetchEnabled: typeof body.fetchEnabled === 'boolean' ? body.fetchEnabled : cur.fetchEnabled,
      budgetTokens:
        typeof body.budgetTokens === 'number' && body.budgetTokens >= 0
          ? Math.min(Math.floor(body.budgetTokens), 2_000_000)
          : cur.budgetTokens,
    };
    if (body.clearKey === true) next.apiKey = '';
    else if (typeof body.apiKey === 'string' && body.apiKey.trim()) next.apiKey = body.apiKey.trim();
    writeConfig(next);
    res.json({ ok: true, config: publicConfig() });
  });

  app.post('/api/agent/test', async (_req: Request, res: ExpressResponse) => {
    const cfg = readConfig();
    try {
      if (!cfg.apiKey) throw new AgentError('尚未配置 API Key');
      const started = Date.now();
      const r = await callOpenAi(
        cfg,
        { model: cfg.model, messages: [{ role: 'user', content: '回复 ok' }], max_tokens: 8 },
        AbortSignal.timeout(30_000),
      );
      const body = (await r.json().catch(() => ({}))) as {
        choices?: Array<{ message?: { content?: string } }>;
        model?: string;
      };
      const reply = body.choices?.[0]?.message?.content ?? '';
      res.json({
        ok: true,
        ms: Date.now() - started,
        model: body.model ?? cfg.model,
        reply: reply.slice(0, 60),
      });
    } catch (e) {
      res.status(400).json({ ok: false, error: e instanceof Error ? e.message : String(e) });
    }
  });

  /** 查询模型列表：用页面上的地址/Key（Key 留空则用已保存的），走 <base>/models */
  app.post('/api/agent/models', async (req: Request, res: ExpressResponse) => {
    const body = (req.body ?? {}) as { url?: unknown; apiKey?: unknown };
    const cfg = readConfig();
    const url = typeof body.url === 'string' && body.url.trim() ? body.url.trim() : cfg.url;
    const apiKey =
      typeof body.apiKey === 'string' && body.apiKey.trim() ? body.apiKey.trim() : cfg.apiKey;
    if (!apiKey) {
      res.status(400).json({ ok: false, error: '请先填写 API Key' });
      return;
    }
    // openai 兼容：<base>/models；兼容用户填了 .../chat/completions 的情况
    const base = url.replace(/\/+$/, '').replace(/\/chat\/completions$/, '');
    try {
      const r = await fetch(`${base}/models`, {
        headers: { Authorization: `Bearer ${apiKey}` },
        signal: AbortSignal.timeout(20_000),
      });
      if (!r.ok) {
        const text = (await r.text().catch(() => '')).slice(0, 300);
        throw new AgentError(`模型列表接口返回 HTTP ${r.status}${text ? `：${text}` : ''}`);
      }
      const data = (await r.json().catch(() => ({}))) as {
        data?: Array<{ id?: string; name?: string }>;
        models?: Array<{ id?: string; name?: string }>;
      };
      const list = Array.isArray(data.data) ? data.data : Array.isArray(data.models) ? data.models : [];
      const models = list
        .map((m) => (typeof m.id === 'string' ? m.id : typeof m.name === 'string' ? m.name : ''))
        .filter((id): id is string => Boolean(id))
        .sort((a, b) => a.localeCompare(b));
      res.json({ ok: true, models });
    } catch (e) {
      res
        .status(400)
        .json({ ok: false, error: e instanceof Error ? e.message : String(e) });
    }
  });

  // 仅用于诊断：直接测试搜索（不经过模型）
  app.post('/api/agent/search-test', async (req: Request, res: ExpressResponse) => {
    const q = typeof (req.body as { q?: unknown })?.q === 'string' ? String((req.body as { q?: string }).q) : '';
    if (!q.trim()) {
      res.status(400).json({ ok: false, error: '缺少 q' });
      return;
    }
    try {
      res.json({ ok: true, results: await searchWeb(q, 5) });
    } catch (e) {
      res.status(400).json({ ok: false, error: e instanceof Error ? e.message : String(e) });
    }
  });
}