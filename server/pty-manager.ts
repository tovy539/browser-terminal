import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import * as pty from 'node-pty';
import type { WebSocket } from 'ws';
import {
  getScrollbackByteBudget,
  trimScrollbackString,
} from './scrollback-config.js';
import { type PaneConnection, resolveSpawnSpec } from './ssh-spawn.js';
import { ensureRemoteBin } from './remote-bin.js';
import { openShellStream, type ShellStreamHandle } from './satellite.js';

/**
 * 服务重启不会带走旧的 shell：node-pty 的 pty 主端 fd 会被子进程继承，
 * 主端永远关不掉，shell 收不到 SIGHUP，就变成 init 的孤儿长期挂着（每重连一次多一个）。
 * 启动时扫一遍 /proc：带 BT_PANE_ID 环境变量、且父进程是 1（孤儿）的 shell，整组杀掉。
 */
function sweepStalePaneShells(): void {
  if (process.platform !== 'linux') return;
  let entries: string[];
  try {
    entries = fs.readdirSync('/proc');
  } catch {
    return;
  }
  for (const name of entries) {
    if (!/^\d+$/.test(name)) continue;
    const pid = Number(name);
    if (pid === process.pid || pid === 1) continue;
    let cmd: string;
    let env: string;
    let status: string;
    try {
      cmd = fs.readFileSync(`/proc/${pid}/cmdline`, 'latin1');
      status = fs.readFileSync(`/proc/${pid}/status`, 'latin1');
      env = fs.readFileSync(`/proc/${pid}/environ`, 'latin1');
    } catch {
      continue;
    }
    if (!env.includes('BT_PANE_ID=')) continue;
    // 本进程正在用的 shell 父进程是本进程，绝不能动
    const ppid = Number(/^PPid:\s*(\d+)/m.exec(status)?.[1] ?? 0);
    if (ppid !== 1) continue;
    // 只杀 shell 本身，避免误杀用户留在窗口里的其他程序
    if (!/(^|\/)(bash|sh|zsh|dash|ksh|fish|ash)( |$)/.test(cmd.replace(/\0/g, ' '))) continue;
    try {
      process.kill(pid, 'SIGHUP');
      process.kill(pid, 'SIGKILL');
    } catch {
      /* 已经退了就算了 */
    }
  }
}

sweepStalePaneShells();

/**
 * 终端会话需要的最小 PTY 接口：本机/SSH 用 node-pty 实现，
 * 信标命令行标签用「服务端 ↔ 信标 pty shell」的桥接实现。
 */
export interface PanePty {
  write(data: string): void;
  resize(cols: number, rows: number): void;
  onData(cb: (data: string) => void): void;
  onExit(cb: () => void): void;
  kill(): void;
}

/**
 * 信标命令行标签：把服务端的 shell 流包成 PTY 的样子。
 * 信标不在线 / 启动失败时，往终端里写一条提示并触发退出。
 */
function createAnchorPty(
  satelliteId: string,
  cols: number,
  rows: number,
  paneId: string,
  /** 注入到信标 shell 环境变量里的 KEY=VALUE 行（BT_APP_URL / BT_CODE_TOKEN / BT_PANE_ID） */
  env: Record<string, string> = {},
): PanePty {
  const dataHandlers = new Set<(data: string) => void>();
  const exitHandlers = new Set<() => void>();
  let pending: string[] = [];
  let exited = false;
  let shell: ShellStreamHandle | null = null;

  const emit = (text: string): void => {
    if (dataHandlers.size === 0) {
      pending.push(text);
      return;
    }
    for (const h of dataHandlers) h(text);
  };
  const finish = (): void => {
    if (exited) return;
    exited = true;
    for (const h of exitHandlers) h();
  };

  try {
    shell = openShellStream(satelliteId, cols, rows, paneId, env);
  } catch (e) {
    emit(
      `\r\n\x1b[31m[无法连接信标：${e instanceof Error ? e.message : String(e)}]\x1b[0m\r\n`,
    );
    finish();
  }
  if (shell) {
    const opened = shell;
    opened.onData((chunk) => emit(chunk.toString('utf8')));
    opened.onError((message) =>
      emit(`\r\n\x1b[31m[信标 shell 失败：${message}]\x1b[0m\r\n`),
    );
    opened.onExit(() => finish());
  }

  return {
    write: (data) => shell?.write(Buffer.from(data, 'utf8')),
    resize: (c, r) => shell?.resize(c, r),
    onData: (cb) => {
      dataHandlers.add(cb);
      const queued = pending;
      pending = [];
      for (const text of queued) cb(text);
    },
    onExit: (cb) => {
      exitHandlers.add(cb);
      if (exited) cb();
    },
    kill: () => shell?.close(),
  };
}

/** PTY 输出合并后再广播，减轻 TUI 刷屏时的 JSON/WebSocket 开销 */
const OUTPUT_COALESCE_MS = 12;
const OUTPUT_COALESCE_MAX_CHARS = 256 * 1024;

interface PaneSession {
  paneId: string;
  sessionId: string;
  pty: PanePty;
  wsSet: Set<WebSocket>;
  scrollback: string;
  connection: PaneConnection;
  cols: number;
  rows: number;
  scrollbackTrimTimer?: ReturnType<typeof setTimeout>;
  /** 全屏 TUI（备用屏）期间不累积 scrollback，避免 OpenCode 等占满内存 */
  altScreen: boolean;
  outputCoalesce: string;
  outputCoalesceTimer?: ReturnType<typeof setTimeout>;
  /** 本机窗口注入的 cs 命令凭据（ssh / 信标窗口没有） */
  cliToken?: string;
  /** 最近一次向该窗口输入数据的客户端连接（download 请求只回给它，避免多端重复触发） */
  lastInputWs?: import('ws').WebSocket | null;
}

const paneSessions = new Map<string, PaneSession>();

const __dirname = path.dirname(fileURLToPath(import.meta.url));
/** 仓库里的 bin/：bt_imgcat / bt_vidcat / bt_vidopen / bt_cs 的入口，终端会话会把它加到 PATH 最前 */
const REPO_BIN_DIR = path.resolve(__dirname, '..', 'bin');

/** 由 index.ts 启动时设置：本机窗口里 cs 命令要访问的服务端地址 */
let paneCliOrigin: string | null = null;

export function configurePaneCli(origin: string): void {
  paneCliOrigin = origin;
}

/** 查某个窗口的 cs 凭据与目标设备 */
export function paneCliInfo(
  paneId: string,
): { token: string; connection: PaneConnection } | null {
  const session = paneSessions.get(paneId);
  if (!session?.cliToken) return null;
  return { token: session.cliToken, connection: session.connection };
}

/** 给某个窗口的客户端推消息 */
export function broadcastToPane(paneId: string, payload: Record<string, unknown>): void {
  const session = paneSessions.get(paneId);
  if (session) broadcast(session, payload);
}

function scheduleScrollbackTrim(session: PaneSession): void {
  if (session.scrollbackTrimTimer) return;
  session.scrollbackTrimTimer = setTimeout(() => {
    session.scrollbackTrimTimer = undefined;
    session.scrollback = trimScrollbackString(session.scrollback);
  }, 400);
}

function updateAltScreenFromChunk(session: PaneSession, data: string): void {
  if (
    data.includes('\x1b[?1049h') ||
    data.includes('\x1b[?1047h') ||
    data.includes('\x1b[?47h')
  ) {
    session.altScreen = true;
    session.scrollback = '';
    if (session.scrollbackTrimTimer) {
      clearTimeout(session.scrollbackTrimTimer);
      session.scrollbackTrimTimer = undefined;
    }
  }
  if (
    data.includes('\x1b[?1049l') ||
    data.includes('\x1b[?1047l') ||
    data.includes('\x1b[?47l')
  ) {
    session.altScreen = false;
  }
}

/** 整屏刷新类输出写入 scrollback 无意义且极耗内存 */
function looksLikeFullTuiRedraw(data: string): boolean {
  if (data.length < 4096 || !data.includes('\x1b[')) return false;
  return (
    data.includes('\x1b[2J') ||
    data.includes('\x1b[H') ||
    data.includes('\x1b[1;1H') ||
    data.includes('\x1b[?25l')
  );
}

/**
 * 终端内视频叠加层（OSC 9998）是瞬时 UI：重连时回放旧序列会让视频"自己又弹出来"，
 * 也会白占 scrollback 体积，因此不进 scrollback。
 */
/**
 * 终端内的临时控制序列（不进 scrollback，否则重连回放会重复触发）：
 *   9998 = 终端内提示，1339 = download 请求
 * 这里不要求序列以 ESC 开头：Windows 的 ConPTY 会吃掉自己不认识的 OSC 码的
 * ESC（同一行里 cmd 自己发的标题 OSC 却能保留 ESC），远端信标窗口里的工具
 * 输出的 1339 到达服务端时只剩 `]1339;…`。两种形态都要认。
 */
const TRANSIENT_OSC_RE = /(?:\x1b)?\](?:9998|1339);[^\x07\x1b]*(?:\x07|\x1b\\)/g;
const TRANSIENT_OSC_TAIL_RE = /(?:\x1b)?\](?:9998|1339);[^\x07\x1b]*$/g;
function stripTransientOsc(data: string): string {
  if (!data.includes(']9998;') && !data.includes(']1339;')) return data;
  return data.replace(TRANSIENT_OSC_RE, '').replace(TRANSIENT_OSC_TAIL_RE, '');
}

function appendScrollback(session: PaneSession, data: string): void {
  if (session.altScreen || looksLikeFullTuiRedraw(data)) return;
  session.scrollback += stripTransientOsc(data);
  const budget = getScrollbackByteBudget();
  // 留 25% 余量再裁：裁剪本身要扫一遍字符串，避免每个小块输出都触发
  if (session.scrollback.length > budget + (budget >> 2)) {
    session.scrollback = trimScrollbackString(session.scrollback);
    return;
  }
  if (session.scrollback.length > budget * 0.6) {
    scheduleScrollbackTrim(session);
  }
}

/**
 * download 命令的 OSC 1339 控制序列（服务端自己处理，不再下发给浏览器）。
 * ESC 可选：见上面关于 ConPTY 的说明。
 */
const DOWNLOAD_OSC_RE = /(?:\x1b)?\]1339;([^\x07\x1b]*)(?:\x07|\x1b\\)/g;

export type DownloadRequestInfo = {
  paneId: string;
  sessionId: string;
  connection: PaneConnection;
  /** 最近在该窗口敲键盘的客户端；null 表示不知道 */
  ws: import('ws').WebSocket | null;
};

let downloadRequestHandler: ((info: DownloadRequestInfo, payload: string) => void) | null = null;

/** 由 download-routes 注册：收到终端里的 download 请求时处理 */
export function setDownloadRequestHandler(
  handler: ((info: DownloadRequestInfo, payload: string) => void) | null,
): void {
  downloadRequestHandler = handler;
}

function flushCoalescedOutput(session: PaneSession): void {
  if (session.outputCoalesceTimer) {
    clearTimeout(session.outputCoalesceTimer);
    session.outputCoalesceTimer = undefined;
  }
  let data = session.outputCoalesce;
  if (!data) return;
  session.outputCoalesce = '';
  // ESC 可能被 ConPTY 吃掉，所以这里也不能要求带 ESC
  if (downloadRequestHandler && data.includes(']1339;')) {
    const payloads = [...data.matchAll(DOWNLOAD_OSC_RE)].map((m) => m[1]);
    data = data.replace(DOWNLOAD_OSC_RE, '');
    for (const payload of payloads) {
      // 优先回给刚敲键盘的客户端；它若已断开，退回任意一个还连着的客户端
      let target = session.lastInputWs ?? null;
      if (!target || target.readyState !== 1) {
        target = null;
        for (const client of session.wsSet) {
          if (client.readyState === 1) {
            target = client;
            break;
          }
        }
      }
      downloadRequestHandler(
        {
          paneId: session.paneId,
          sessionId: session.sessionId,
          connection: session.connection,
          ws: target,
        },
        payload,
      );
    }
    if (!data) return;
  }
  appendScrollback(session, data);
  broadcast(session, { type: 'output', sessionId: session.sessionId, data });
}

function enqueuePtyOutput(session: PaneSession, data: string): void {
  updateAltScreenFromChunk(session, data);
  session.outputCoalesce += data;
  if (session.outputCoalesce.length >= OUTPUT_COALESCE_MAX_CHARS) {
    flushCoalescedOutput(session);
    return;
  }
  if (!session.outputCoalesceTimer) {
    session.outputCoalesceTimer = setTimeout(() => {
      flushCoalescedOutput(session);
    }, OUTPUT_COALESCE_MS);
  }
}

export function retrimAllPaneScrollbacks(): void {
  for (const session of paneSessions.values()) {
    session.scrollback = trimScrollbackString(session.scrollback);
  }
}

function broadcast(session: PaneSession, payload: Record<string, unknown>): void {
  const raw = JSON.stringify(payload);
  for (const client of session.wsSet) {
    if (client.readyState === 1) client.send(raw);
  }
}

export function attachPane(
  paneId: string,
  ws: WebSocket,
  cols: number,
  rows: number,
  connection: PaneConnection = { kind: 'local' },
  baseUrl?: string,
): string {
  let session = paneSessions.get(paneId);
  if (!session) {
    const sessionId = `pane:${paneId}`;
    // 终端会话的 PATH 最前面加上仓库的 bin/（bt_imgcat / bt_vidcat / bt_vidopen / bt_cs）
    const withRepoBin = (env: NodeJS.ProcessEnv): NodeJS.ProcessEnv => ({
      ...env,
      PATH: `${REPO_BIN_DIR}:${env.PATH ?? ''}`,
    });
    let cliToken: string | undefined;
    let ptyProcess: PanePty;
    if (connection.kind === 'anchor') {
      // 信标命令行标签：不用在本机起进程，直接桥接到信标侧的 pty shell。
      // 信标 shell 由信标进程启动，环境变量要通过 shell 请求带下去，
      // 这里同样生成逐窗口凭据，供 /ws/agent 鉴权与 bt_agent 使用。
      cliToken = crypto.randomBytes(16).toString('hex');
      const appUrl = (baseUrl || paneCliOrigin || '').replace(/\/+$/, '');
      const anchorEnv: Record<string, string> = { BT_CODE_TOKEN: cliToken, BT_PANE_ID: paneId };
      if (appUrl) anchorEnv.BT_APP_URL = appUrl;
      ptyProcess = createAnchorPty(
        connection.satelliteId,
        Math.max(cols, 2),
        Math.max(rows, 2),
        paneId,
        anchorEnv,
      );
    } else {
      cliToken = crypto.randomBytes(16).toString('hex');
      let spec;
      let spawnEnv: NodeJS.ProcessEnv;
      if (connection.kind === 'local') {
        spec = resolveSpawnSpec(connection);
        spawnEnv = paneCliOrigin
          ? withRepoBin({
              ...spec.env,
              BT_APP_URL: paneCliOrigin,
              BT_CODE_TOKEN: cliToken,
              BT_PANE_ID: paneId,
            })
          : withRepoBin(spec.env);
      } else {
        // SSH：后台把 bin/ 同步到远端，并把 PATH + 凭据通过会话启动命令注入
        ensureRemoteBin(connection);
        const appUrl = (baseUrl || paneCliOrigin || '').replace(/\/+$/, '');
        spec = resolveSpawnSpec(connection, {
          remoteEnv: {
            ...(appUrl ? { BT_APP_URL: appUrl } : {}),
            BT_CODE_TOKEN: cliToken,
            BT_PANE_ID: paneId,
          },
        });
        spawnEnv = spec.env;
      }
      ptyProcess = pty.spawn(spec.file, spec.args, {
        name: 'xterm-256color',
        cols: Math.max(cols, 2),
        rows: Math.max(rows, 2),
        cwd: process.env.HOME || process.cwd(),
        env: spawnEnv,
      });
      spec.cleanup?.();
    }

    session = {
      paneId,
      sessionId,
      pty: ptyProcess,
      wsSet: new Set(),
      scrollback: '',
      connection,
      cols: Math.max(cols, 2),
      rows: Math.max(rows, 2),
      altScreen: false,
      outputCoalesce: '',
      cliToken,
    };
    paneSessions.set(paneId, session);

    ptyProcess.onData((data) => {
      enqueuePtyOutput(session!, data);
    });

    ptyProcess.onExit(() => {
      broadcast(session!, { type: 'exit', sessionId });
      paneSessions.delete(paneId);
    });
  } else {
    const nextCols = Math.max(cols, 2);
    const nextRows = Math.max(rows, 2);
    if (nextCols !== session.cols || nextRows !== session.rows) {
      session.cols = nextCols;
      session.rows = nextRows;
      session.pty.resize(nextCols, nextRows);
    }
  }

  const wsAlreadyAttached = session.wsSet.has(ws);
  session.wsSet.add(ws);
  clearIdleTimer(paneId);

  if (!wsAlreadyAttached && session.scrollback && !session.altScreen) {
    session.scrollback = trimScrollbackString(session.scrollback);
    ws.send(
      JSON.stringify({
        type: 'scrollback',
        sessionId: session.sessionId,
        clientPaneId: paneId,
        data: session.scrollback,
      }),
    );
  }

  return session.sessionId;
}

export function detachPane(sessionId: string, ws: WebSocket): void {
  for (const session of paneSessions.values()) {
    if (session.sessionId !== sessionId) continue;
    session.wsSet.delete(ws);
    if (session.wsSet.size === 0) scheduleIdleDisposal(session.paneId);
    return;
  }
}

export function writeInput(
  sessionId: string,
  data: string,
  ws?: import('ws').WebSocket,
): void {
  for (const session of paneSessions.values()) {
    if (session.sessionId === sessionId) {
      if (ws) session.lastInputWs = ws;
      session.pty.write(data);
      return;
    }
  }
}

export function resizePane(sessionId: string, cols: number, rows: number): void {
  const nextCols = Math.max(cols, 2);
  const nextRows = Math.max(rows, 2);
  for (const session of paneSessions.values()) {
    if (session.sessionId === sessionId) {
      if (nextCols === session.cols && nextRows === session.rows) return;
      session.cols = nextCols;
      session.rows = nextRows;
      session.pty.resize(nextCols, nextRows);
      return;
    }
  }
}

/**
 * 窗口没有任何客户端连着时，隔一段时间把 shell 收掉。
 * 否则关标签页 / 断线 / 刷新页面都会留下一个永久挂着的 shell（服务重启后还变成孤儿）。
 * 默认 2 分钟：足够覆盖刷新、断线重连。
 */
const PANE_IDLE_DISPOSE_MS = Number(process.env.BT_PANE_IDLE_MS ?? 120_000);
const idlePaneTimers = new Map<string, ReturnType<typeof setTimeout>>();

function clearIdleTimer(paneId: string): void {
  const timer = idlePaneTimers.get(paneId);
  if (timer) {
    clearTimeout(timer);
    idlePaneTimers.delete(paneId);
  }
}

function scheduleIdleDisposal(paneId: string): void {
  if (idlePaneTimers.has(paneId)) return;
  const timer = setTimeout(() => {
    idlePaneTimers.delete(paneId);
    const live = paneSessions.get(paneId);
    if (!live || live.wsSet.size > 0) return;
    if (live.scrollbackTrimTimer) clearTimeout(live.scrollbackTrimTimer);
    if (live.outputCoalesceTimer) clearTimeout(live.outputCoalesceTimer);
    try {
      live.pty.kill();
    } catch {
      /* ignore */
    }
    paneSessions.delete(paneId);
  }, PANE_IDLE_DISPOSE_MS);
  idlePaneTimers.set(paneId, timer);
}

/** 多客户端布局可能来回覆盖，删掉的窗口先延迟销毁，避免"新窗口一闪就被杀掉重开" */
const PANE_DISPOSE_GRACE_MS = 10_000;
const pendingPaneDisposal = new Map<string, ReturnType<typeof setTimeout>>();

export function cleanupPanes(validPaneIds: Set<string>): void {
  for (const id of validPaneIds) {
    const timer = pendingPaneDisposal.get(id);
    if (timer) {
      clearTimeout(timer);
      pendingPaneDisposal.delete(id);
    }
  }
  for (const [paneId, session] of paneSessions) {
    if (validPaneIds.has(paneId) || pendingPaneDisposal.has(paneId)) continue;
    const timer = setTimeout(() => {
      pendingPaneDisposal.delete(paneId);
      const target = paneSessions.get(paneId);
      if (!target) return;
      if (target.scrollbackTrimTimer) clearTimeout(target.scrollbackTrimTimer);
      if (target.outputCoalesceTimer) clearTimeout(target.outputCoalesceTimer);
      flushCoalescedOutput(target);
      target.pty.kill();
      paneSessions.delete(paneId);
    }, PANE_DISPOSE_GRACE_MS);
    pendingPaneDisposal.set(paneId, timer);
    void session;
  }
}

/** 服务退出前杀掉所有窗口的 shell，否则它们会变成孤儿一直留着 */
export function closeAllPanes(): void {
  for (const timer of idlePaneTimers.values()) clearTimeout(timer);
  idlePaneTimers.clear();
  for (const timer of pendingPaneDisposal.values()) clearTimeout(timer);
  pendingPaneDisposal.clear();
  for (const [paneId, session] of paneSessions) {
    try {
      session.pty.kill();
    } catch {
      /* ignore */
    }
    if (session.scrollbackTrimTimer) clearTimeout(session.scrollbackTrimTimer);
    if (session.outputCoalesceTimer) clearTimeout(session.outputCoalesceTimer);
    paneSessions.delete(paneId);
  }
}

export function detachWsFromAllPanes(ws: WebSocket): void {
  for (const session of paneSessions.values()) {
    session.wsSet.delete(ws);
    if (session.wsSet.size === 0) scheduleIdleDisposal(session.paneId);
  }
}
