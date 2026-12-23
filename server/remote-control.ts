import type { Express, Request, Response } from 'express';
import { spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import httpProxy from 'http-proxy';
import { WebSocket, WebSocketServer } from 'ws';
import { fileURLToPath } from 'node:url';
import { requireTerminalSession } from './auth-guard.js';
import { isAuthRequired, verifyToken } from './auth.js';
import { resolveAuthToken } from './cookies.js';
import {
  listSatellites,
  openFileStream,
  openShellStream,
  type FileStreamHandle,
  type ShellStreamHandle,
} from './satellite.js';
import {
  createInternalMapping,
  deleteInternalMapping,
  listPortMappings,
} from './port-mappings.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const BIN_DIR = path.join(rootDir, 'bin');
const WEB_ROOT = path.join(rootDir, 'remote', 'web');
const AGENT_NAME = 'remote-agent-linux-amd64';
const AGENT_WIN = 'remote-agent-windows-amd64.exe';
const RELAY_NAME = 'remote-relay';

export type RemoteTarget =
  | { kind: 'local' }
  | { kind: 'beacon'; satelliteId: string };

export type RemoteMode = 'direct' | 'cloudflared';

export interface RemoteProfile {
  width: number;
  height: number;
  fps: number;
  bitrate: number;
  colorMode: number;
  brightness: number;
  contrast: number;
  saturation: number;
}

interface Session {
  id: string;
  target: RemoteTarget;
  targetName: string;
  mode: RemoteMode;
  profile: RemoteProfile;
  display: string | null;
  status: 'starting' | 'running' | 'error' | 'stopped';
  stage: 'checking' | 'transport' | 'mapping' | 'verify' | 'agent' | 'relay' | 'running' | 'error';
  error: string | null;
  url: string | null;
  relayPort: number | null;
  relayChild: ChildProcess | null;
  agentChild: ChildProcess | null;
  agentPid: number | null;
  agentPort: number;
  password: string;
  mappingId: string | null;
  externalAccess: boolean;
  clients: number;
  createdAt: number;
}

const sessions = new Map<string, Session>();
const agentLocations = new Map<string, { bin: string; binDir: string; os: string }>();
const graphicsCache = new Map<string, number>();
const agentDisplays = new Map<string, string>();
const proxy = httpProxy.createProxyServer({ ws: true, changeOrigin: true, secure: false });
const RELAY_BASE = '/svc/remote';

function agentPath(os = 'linux'): string {
  const name = os === 'windows' ? AGENT_WIN : AGENT_NAME;
  const p = path.join(BIN_DIR, name);
  if (!fs.existsSync(p)) throw new Error(`缺少 ${name}，请先编译 remote-agent`);
  return p;
}

function relayPath(): string {
  const p = path.join(BIN_DIR, RELAY_NAME);
  if (!fs.existsSync(p)) throw new Error(`缺少 ${RELAY_NAME}，请先编译 remote-relay`);
  return p;
}

function targetName(target: RemoteTarget): string {
  if (target.kind === 'local') return '本机（服务器）';
  return listSatellites().find((s) => s.id === target.satelliteId)?.name ?? '未知信标';
}

function targetBeacon(target: RemoteTarget): string | null {
  return target.kind === 'beacon' ? target.satelliteId : null;
}

function agentPortFor(target: RemoteTarget): number {
  if (target.kind === 'local') return 19000;
  // 同一台 beacon 只保留一个远控 agent；端口固定在该范围内，避免和普通服务冲突。
  const sat = target.satelliteId;
  let h = 0;
  for (const c of sat) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return 19000 + (h % 500);
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const p = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close(() => (p ? resolve(p) : reject(new Error('分配端口失败'))));
    });
  });
}

function waitPort(host: string, port: number, timeoutMs: number): Promise<void> {
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const tryOnce = (): void => {
      const sock = net.connect({ host, port });
      sock.once('connect', () => { sock.destroy(); resolve(); });
      sock.once('error', () => {
        sock.destroy();
        if (Date.now() - started >= timeoutMs) reject(new Error(`等待 ${host}:${port} 超时`));
        else setTimeout(tryOnce, 150);
      });
      sock.setTimeout(800, () => { sock.destroy(); if (Date.now() - started >= timeoutMs) reject(new Error('连接超时')); else setTimeout(tryOnce, 150); });
    };
    tryOnce();
  });
}

/** 本机远控：服务进程本身通常没有 DISPLAY；用户选择 > 显式配置 > 探测结果 > 环境变量 > 扫描 /tmp/.X11-unix。 */
let localDisplay: string | null = null;

function localDisplayEnv(preferred?: string | null): NodeJS.ProcessEnv {
  let display = preferred || process.env.REMOTE_X11_DISPLAY || localDisplay || process.env.DISPLAY || '';
  if (!display) {
    try {
      const names = fs.readdirSync('/tmp/.X11-unix')
        .filter((n) => /^X\d+$/.test(n))
        .sort((a, b) => Number(a.slice(1)) - Number(b.slice(1)));
      if (names.length > 0) display = `:${names[0].slice(1)}`;
    } catch { /* no local X sockets */ }
  }
  return display ? { ...process.env, DISPLAY: display } : process.env;
}

function stripAnsi(text: string): string {
  return text
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '')
    .replace(/\x1b\][^\x07]*(?:\x07|\x1b\\)/g, '');
}

/** 从交互式 shell / agent 输出里只取 JSON 对象（支持 displays 这类嵌套数组），去掉提示符和 ANSI。 */
function extractAgentInfo(out: string): Record<string, unknown> {
  const clean = stripAnsi(out);
  for (let start = clean.lastIndexOf('{'); start >= 0; start = clean.lastIndexOf('{', start - 1)) {
    let depth = 0;
    let inStr = false;
    let esc = false;
    for (let i = start; i < clean.length; i++) {
      const ch = clean[i];
      if (inStr) {
        if (esc) esc = false;
        else if (ch === '\\') esc = true;
        else if (ch === '"') inStr = false;
        continue;
      }
      if (ch === '"') {
        inStr = true;
      } else if (ch === '{') {
        depth++;
      } else if (ch === '}') {
        depth--;
        if (depth === 0) {
          try {
            const value = JSON.parse(clean.slice(start, i + 1)) as Record<string, unknown>;
            if (value && typeof value === 'object' && ('ok' in value || 'platform' in value || 'error' in value)) {
              return value;
            }
          } catch { /* not this object; try an earlier one */ }
          break;
        }
      }
    }
  }
  return {};
}

function runAgentCheck(bin: string): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, ['--check-graphics'], { stdio: ['ignore', 'pipe', 'pipe'], env: localDisplayEnv() });
    let out = '';
    child.stdout?.on('data', (d) => (out += d.toString('utf8')));
    child.stderr?.on('data', (d) => (out += d.toString('utf8')));
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error('检测图形界面超时')); }, 10_000);
    child.once('error', (e) => { clearTimeout(timer); reject(e); });
    child.once('exit', (code) => {
      clearTimeout(timer);
      const info = extractAgentInfo(out);
      if (code === 0 && info.ok) resolve(info);
      else {
        const raw = stripAnsi(out).trim().split('\n').slice(-4).join(' | ');
        reject(new Error(String(info.error ?? (raw ? `目标没有可用图形界面：${raw}` : '目标没有可用图形界面'))));
      }
    });
  });
}

async function runBeaconCommand(satelliteId: string, command: string, timeoutMs = 20_000): Promise<string> {
  let shell: ShellStreamHandle;
  try { shell = openShellStream(satelliteId, 120, 30, 'remote-check'); } catch (e) {
    throw new Error(`无法连接信标：${e instanceof Error ? e.message : String(e)}`);
  }
  let text = '';
  return new Promise<string>((resolve, reject) => {
    let done = false;
    const finish = (ok: boolean, err?: string): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { shell.close(); } catch { /* ignore */ }
      if (ok) resolve(text);
      else reject(new Error(err ?? (text || '信标命令失败')));
    };
    const timer = setTimeout(() => finish(false, '信标命令超时'), timeoutMs);
    shell.onData((chunk) => {
      const t = chunk.toString('utf8');
      text += t;
      if (text.includes('__REMOTE_DONE__')) finish(true);
    });
    shell.onError((m) => finish(false, m));
    shell.onExit(() => { if (!done) finish(true); });
    shell.write(Buffer.from('stty -echo 2>/dev/null\n', 'utf8'));
    setTimeout(() => {
      try { shell.write(Buffer.from(`${command}\nM='__REMOTE_'; echo "\${M}DONE__"\n`, 'utf8')); } catch { /* ignore */ }
    }, 150);
  });
}

function shQuote(s: string): string {
  return `'${s.replace(/'/g, `'\"'\"'`)}'`;
}

function remoteAgentName(os: string): string {
  return os === 'windows' ? 'remote-agent.exe' : 'remote-agent';
}

async function beaconBinDir(satelliteId: string, os: string): Promise<string> {
  if (os === 'windows') {
    const out = await runBeaconPowerShell(satelliteId, `$bt = Get-Command bt_agent.exe -ErrorAction SilentlyContinue; if (-not $bt) { $bt = Get-Command bt_agent -ErrorAction SilentlyContinue }; if (-not $bt) { $cwd = (Get-Location).Path; foreach ($c in @((Join-Path $cwd 'bin'), $cwd)) { if (Test-Path (Join-Path $c 'bt_agent.exe')) { $bt = Get-Item (Join-Path $c 'bt_agent.exe'); break }; if (Test-Path (Join-Path $c 'remote-agent.exe')) { $bt = Get-Item (Join-Path $c 'remote-agent.exe'); break } } }; if ($bt) { Write-Output ("__REMOTE_BIN__ " + (Split-Path -Parent $(if ($bt.Source) { $bt.Source } else { $bt.FullName }))) }`, 10_000);
    const m = [...out.matchAll(/__REMOTE_BIN__[ \t]+([^\r\n]+)/g)].at(-1);
    const line = m?.[1]?.trim();
    if (!line) throw new Error('信标上找不到 bt_agent 或 remote-agent，无法定位目录');
    return line;
  }
  // 有些安装方式（例如 Codespaces 手动解压后从当前目录启动）没有把 bin/ 加入 PATH，
  // 此时 command -v bt_agent 会失败。用父进程（beacon）的可执行文件位置和当前目录兜底。
  const out = await runBeaconCommand(satelliteId, `BT="$(command -v bt_agent 2>/dev/null || true)"; if [ -z "$BT" ]; then EXE="$(readlink /proc/$PPID/exe 2>/dev/null || true)"; D="$(dirname "$EXE" 2>/dev/null)"; for C in "$D/bt_agent" "$D/bin/bt_agent" "./bin/bt_agent" "$PWD/bin/bt_agent" "$D/remote-agent" "$D/bin/remote-agent" "./bin/remote-agent" "$PWD/bin/remote-agent"; do [ -f "$C" ] && BT="$C" && break; done; fi; [ -n "$BT" ] && cd "$(dirname "$BT")" && echo "__REMOTE_BIN__ $(pwd)"`, 10_000);
  const m = [...out.matchAll(/__REMOTE_BIN__[ \t]+([^\r\n]+)/g)].at(-1);
  const line = m?.[1]?.trim().replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '');
  if (!line) throw new Error('信标上找不到 bt_agent 或 remote-agent，无法定位目录');
  return line;
}

function agentFileInDir(binDir: string, os: string): string {
  return os === 'windows' ? `${binDir}\\${remoteAgentName(os)}` : `${binDir}/${remoteAgentName(os)}`;
}

function localSha256(data: Buffer): string {
  return crypto.createHash('sha256').update(data).digest('hex');
}

async function stopAllBeaconAgents(satelliteId: string, os: string, agentFile: string): Promise<void> {
  try {
    if (os === 'windows') {
      await runBeaconPowerShell(satelliteId, `Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -like '*remote-agent*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }`, 8_000);
    } else {
      // Match argv[0] (the executable), not the shell command text. This also catches old
      // copies under /tmp from earlier builds.
      await runBeaconCommand(satelliteId, `for D in /proc/[0-9]*; do C=$(tr '\0' '\n' < "$D/cmdline" 2>/dev/null | head -n1); case "$C" in */remote-agent|*/remote-agent-*|remote-agent|remote-agent-*) kill "\${D#/proc/}" 2>/dev/null;; esac; done; sleep 0.2; for D in /proc/[0-9]*; do C=$(tr '\0' '\n' < "$D/cmdline" 2>/dev/null | head -n1); case "$C" in */remote-agent|*/remote-agent-*|remote-agent|remote-agent-*) kill -9 "\${D#/proc/}" 2>/dev/null;; esac; done`, 8_000);
    }
  } catch { /* best effort */ }
}

async function uploadAgentFile(satelliteId: string, os: string, dir: string, data: Buffer): Promise<void> {
  const name = remoteAgentName(os);
  const handle: FileStreamHandle = openFileStream(satelliteId, { mode: 'write', dir, name });
  await new Promise<void>((resolve, reject) => {
    let acked = false;
    let settled = false;
    const fail = (e: Error): void => { if (!settled) { settled = true; reject(e); } };
    const timer = setTimeout(() => fail(new Error('上传 agent 超时')), 60_000);
    handle.onAck((info) => {
      if (!info.ok) { clearTimeout(timer); fail(new Error(info.error ?? '信标拒绝写入 agent')); return; }
      acked = true;
      const chunk = 256 * 1024;
      for (let off = 0; off < data.length; off += chunk) {
        handle.write(data.subarray(off, Math.min(data.length, off + chunk)));
      }
      handle.finish();
    });
    handle.onWritten(() => {
      clearTimeout(timer);
      if (!settled) { settled = true; resolve(); }
    });
    handle.onError((m) => { clearTimeout(timer); fail(new Error(m)); });
    setTimeout(() => { if (!acked) { clearTimeout(timer); fail(new Error('信标没有响应 agent 上传')); } }, 10_000);
  });
}

async function ensureBeaconAgent(
  satelliteId: string,
  os: string,
  allowUpdate: boolean,
): Promise<{ bin: string; binDir: string; os: string }> {
  const binDir = await beaconBinDir(satelliteId, os);
  const bin = agentFileInDir(binDir, os);
  const data = fs.readFileSync(agentPath(os));
  let exists = false;
  if (os === 'windows') {
    const out = await runBeaconPowerShell(satelliteId, `if (Test-Path -LiteralPath ${shQuote(bin)}) { Write-Output "AGENT_EXISTS" }`, 8_000);
    exists = out.includes('AGENT_EXISTS');
  } else {
    const out = await runBeaconCommand(satelliteId, `[ -f ${shQuote(bin)} ] && echo AGENT_EXISTS`, 8_000);
    exists = out.includes('AGENT_EXISTS');
  }
  // Existing agent is used as-is. Only a missing file (normal) or an explicit debug update
  // (REMOTE_AGENT_UPDATE=1) causes a transfer; never compare hashes on every click/session.
  const force = process.env.REMOTE_AGENT_UPDATE === '1';
  let need = !exists;
  if (exists && force) {
    const data = fs.readFileSync(agentPath(os));
    let remoteHash = '';
    try {
      remoteHash = os === 'windows'
        ? (await runBeaconPowerShell(satelliteId, `(Get-FileHash -LiteralPath ${shQuote(bin)} -Algorithm SHA256).Hash`, 12_000)).trim()
        : (await runBeaconCommand(satelliteId, `sha256sum ${shQuote(bin)} 2>/dev/null | awk '{print $1}'`, 12_000)).trim();
    } catch { /* replace if unreadable */ }
    if (!remoteHash || remoteHash.toLowerCase() !== localSha256(data)) need = true;
  }
  if (need) {
    // Overwriting a running binary gives ETXTBSY. Stop it first.
    await stopAllBeaconAgents(satelliteId, os, bin);
    await uploadAgentFile(satelliteId, os, binDir, fs.readFileSync(agentPath(os)));
    if (os !== 'windows') await runBeaconCommand(satelliteId, `chmod +x ${shQuote(bin)}`, 8_000);
  }
  agentLocations.set(satelliteId, { bin, binDir, os });
  return { bin, binDir, os };
}

async function runBeaconPowerShell(satelliteId: string, script: string, timeoutMs = 20_000): Promise<string> {
  let shell: ShellStreamHandle;
  try { shell = openShellStream(satelliteId, 120, 30, 'remote-ps'); } catch (e) {
    throw new Error(`无法连接信标：${e instanceof Error ? e.message : String(e)}`);
  }
  const ps = `${script}\nWrite-Output "__REMOTE_DONE__"`;
  const enc = Buffer.from(ps, 'utf16le').toString('base64');
  let text = '';
  return new Promise<string>((resolve, reject) => {
    let done = false;
    const finish = (ok: boolean, err?: string): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { shell.close(); } catch { /* ignore */ }
      if (ok) resolve(text);
      else reject(new Error(err ?? (text || '信标命令失败')));
    };
    const timer = setTimeout(() => finish(false, '信标 PowerShell 超时'), timeoutMs);
    shell.onData((chunk) => {
      text += chunk.toString('utf8');
      if (text.includes('__REMOTE_DONE__')) finish(true);
    });
    shell.onError((m) => finish(false, m));
    shell.onExit(() => { if (!done) finish(true); });
    setTimeout(() => {
      try { shell.write(Buffer.from(`powershell -NoProfile -ExecutionPolicy Bypass -EncodedCommand ${enc}\r\n`, 'utf8')); } catch { /* ignore */ }
    }, 150);
  });
}

/** One shell: locate bin dir, then run the agent's graphics probe if it exists. */
async function probeBeaconGraphics(
  satelliteId: string,
  os: string,
): Promise<{ info: Record<string, unknown>; missing: boolean; bin: string; binDir: string }> {
  const locate = `BT="$(command -v bt_agent 2>/dev/null || true)"; if [ -z "$BT" ]; then EXE="$(readlink /proc/$PPID/exe 2>/dev/null || true)"; D="$(dirname "$EXE" 2>/dev/null)"; for C in "$D/bt_agent" "$D/bin/bt_agent" "./bin/bt_agent" "$PWD/bin/bt_agent" "$D/remote-agent" "$D/bin/remote-agent" "./bin/remote-agent" "$PWD/bin/remote-agent"; do [ -f "$C" ] && BT="$C" && break; done; fi; [ -n "$BT" ] && cd "$(dirname "$BT")" && echo "__REMOTE_BIN__ $(pwd)"`;
  if (os === 'windows') {
    const out = await runBeaconPowerShell(satelliteId, `$bt = Get-Command bt_agent.exe -ErrorAction SilentlyContinue; if (-not $bt) { $bt = Get-Command bt_agent -ErrorAction SilentlyContinue }; if (-not $bt) { $cwd = (Get-Location).Path; foreach ($c in @((Join-Path $cwd 'bin'), $cwd)) { if (Test-Path (Join-Path $c 'bt_agent.exe')) { $bt = Get-Item (Join-Path $c 'bt_agent.exe'); break }; if (Test-Path (Join-Path $c 'remote-agent.exe')) { $bt = Get-Item (Join-Path $c 'remote-agent.exe'); break } } }; if ($bt) { $binDir = Split-Path -Parent $(if ($bt.Source) { $bt.Source } else { $bt.FullName }); Write-Output "__REMOTE_BIN__ $binDir"; $agent = Join-Path $binDir 'remote-agent.exe'; if (Test-Path -LiteralPath $agent) { & $agent --check-graphics } else { Write-Output "__REMOTE_MISSING__" } } else { Write-Output "__REMOTE_MISSING__" }`, 15_000);
    const bm = [...out.matchAll(/__REMOTE_BIN__[ \t]+([^\r\n]+)/g)].at(-1);
    let binDir = bm?.[1]?.trim() ?? '';
    if (/[\r\n]|\$\(pwd\)|__REMOTE_/.test(binDir)) binDir = '';
    const bin = binDir ? agentFileInDir(binDir, os) : '';
    return { info: extractAgentInfo(out), missing: out.includes('__REMOTE_MISSING__'), bin, binDir };
  }
  const out = await runBeaconCommand(satelliteId, `${locate}; if [ -n "$BT" ]; then D="$(cd "$(dirname "$BT")" && pwd)"; if [ -x "$D/remote-agent" ]; then echo "__REMOTE_AGENT_EXISTS__"; "$D/remote-agent" --check-graphics; else echo "__REMOTE_MISSING__"; fi; else echo "__REMOTE_MISSING__"; fi`, 15_000);
  const bm = [...out.matchAll(/__REMOTE_BIN__[ \t]+([^\r\n]+)/g)].at(-1);
  let binDir = bm?.[1]?.trim().replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '') ?? '';
  if (/[\r\n]|\$\(pwd\)|__REMOTE_/.test(binDir)) binDir = '';
  const bin = binDir ? agentFileInDir(binDir, os) : '';
  return { info: extractAgentInfo(out), missing: out.includes('__REMOTE_MISSING__'), bin, binDir };
}

export async function checkRemoteGraphics(target: RemoteTarget, allowUpdate = false): Promise<Record<string, unknown>> {
  void allowUpdate;
  if (target.kind === 'local') {
    const info = await runAgentCheck(agentPath());
    // 探测阶段会回退到 /tmp/.X11-unix 里真正在用的显示（例如进程继承了失效的
    // DISPLAY=:0 而桌面实际在 Xvfb :1）；启动 agent 时沿用这个显示，避免两处不一致。
    const display = String(info.display ?? '');
    if (display) localDisplay = display;
    graphicsCache.set('local', Date.now());
    return info;
  }
  const sat = listSatellites().find((s) => s.id === target.satelliteId);
  if (!sat) throw new Error('信标不存在');
  if (!sat.connected) throw new Error('信标不在线');
  if (sat.os !== 'linux' && sat.os !== 'windows') throw new Error('首批远控仅支持 Linux X11 和 Windows');
  let probe = await probeBeaconGraphics(target.satelliteId, sat.os);
  if (probe.missing || process.env.REMOTE_AGENT_UPDATE === '1') {
    const loc = await ensureBeaconAgent(target.satelliteId, sat.os, true);
    if (!probe.binDir) {
      probe = { ...await probeBeaconGraphics(target.satelliteId, sat.os), ...loc };
    } else {
      probe = await probeBeaconGraphics(target.satelliteId, sat.os);
    }
  }
  if (probe.bin && probe.binDir) {
    agentLocations.set(target.satelliteId, { bin: probe.bin, binDir: probe.binDir, os: sat.os });
  }
  const info = probe.info;
  if (!info.ok) throw new Error(String(info.error ?? '目标没有可用图形界面'));
  const display = String(info.display ?? '');
  if (display) agentDisplays.set(target.satelliteId, display);
  graphicsCache.set(target.satelliteId, Date.now());
  return info;
}

async function startAgent(session: Session): Promise<void> {
  const satId = targetBeacon(session.target);
  // 首版 agent 只监听回环，经映射/打洞进入浏览器远控页面；外层已有 browser-terminal 登录鉴权。
  // 暂不对 agent 再设一次性密码，避免网页端重复输入；后续可加自动注入密码。
  const args = ['--bind', '127.0.0.1', '--port', String(session.agentPort), '--no-audio'];
  if (session.profile.width > 0) args.push('--width', String(session.profile.width));
  if (session.profile.height > 0) args.push('--height', String(session.profile.height));
  args.push('--fps', String(session.profile.fps), '--bitrate', String(session.profile.bitrate));
  const debug = process.env.REMOTE_AGENT_DEBUG === '1';
  if (debug) args.push('--debug');
  if (!satId) {
    const bin = agentPath();
    const child = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'], env: localDisplayEnv(session.display) });
    session.agentChild = child;
    let lastErr = '';
    child.stdout?.on('data', (d) => console.log(`[remote-agent] ${String(d).trim()}`));
    child.stderr?.on('data', (d) => {
      const text = String(d).trim();
      console.error(`[remote-agent] ${text}`);
      const line = text.split('\n').map((x) => x.trim()).filter(Boolean).pop();
      if (line) lastErr = line;
    });
    child.once('exit', (code) => {
      if (session.status !== 'stopped') {
        session.status = 'error';
        session.error = `remote-agent 退出（code=${code ?? '?'}）${lastErr ? `：${lastErr}` : ''}`;
      }
    });
    await waitPort('127.0.0.1', session.agentPort, 5_000);
    return;
  }
  const sat = listSatellites().find((s) => s.id === satId);
  const os = sat?.os ?? 'linux';
  let loc = agentLocations.get(satId);
  if (!loc || loc.os !== os) {
    loc = await ensureBeaconAgent(satId, os, true);
  }
  const { bin, binDir } = loc;
  const profileArgs = [
    session.profile.width > 0 ? `--width ${session.profile.width}` : '',
    session.profile.height > 0 ? `--height ${session.profile.height}` : '',
    `--fps ${session.profile.fps}`,
    `--bitrate ${session.profile.bitrate}`,
  ].filter(Boolean).join(' ');
  let out = '';
  if (os === 'windows') {
    await stopAllBeaconAgents(satId, os, bin);
    const argList = ['--bind','127.0.0.1','--port',String(session.agentPort),'--no-audio',
      ...(session.profile.width > 0 ? ['--width',String(session.profile.width)] : []),
      ...(session.profile.height > 0 ? ['--height',String(session.profile.height)] : []),
      '--fps',String(session.profile.fps),'--bitrate',String(session.profile.bitrate),
      ...(debug ? ['--debug'] : [])];
    const quoted = argList.map((x) => `'${x.replace(/'/g, "''")}'`).join(',');
    out = await runBeaconPowerShell(satId, `$p = Start-Process -FilePath ${shQuote(bin)} -ArgumentList @(${quoted}) -PassThru -WindowStyle Hidden; Write-Output "__REMOTE_AGENT_PID__ $($p.Id)"`, 15_000);
  } else {
    // No log file by default. Set REMOTE_AGENT_DEBUG=1 (and start the agent with --debug)
    // when debugging; only then redirect stdout/stderr to bin/remote-agent-<session>.log.
    const log = debug ? `${binDir}/remote-agent-${session.id}.log` : '/dev/null';
    // One shell for stop-stale + start + liveness check. This avoids opening a new shell for
    // every helper step when the user clicks "start remote control".
    const display = session.display || agentDisplays.get(satId);
    const displayEnv = display ? `DISPLAY=${shQuote(display)} ` : '';
    const cmd = `P=${shQuote(bin)}; command -v fuser >/dev/null 2>&1 && fuser -k ${session.agentPort}/tcp 2>/dev/null; if [ ! -x \"$P\" ]; then echo \"__REMOTE_AGENT_PID__ 0 MISSING\"; exit 0; fi; for D in /proc/[0-9]*; do C=$(tr '\0' '\n' < "$D/cmdline" 2>/dev/null | head -n1); case "$C" in */remote-agent|*/remote-agent-*|remote-agent|remote-agent-*) kill "\${D#/proc/}" 2>/dev/null;; esac; done; sleep 0.2; for D in /proc/[0-9]*; do C=$(tr '\0' '\n' < "$D/cmdline" 2>/dev/null | head -n1); case "$C" in */remote-agent|*/remote-agent-*|remote-agent|remote-agent-*) kill -9 "\${D#/proc/}" 2>/dev/null;; esac; done; REMOTE_SESSION_ID='${session.id}' ${displayEnv}nohup "$P" --bind 127.0.0.1 --port ${session.agentPort} --no-audio ${profileArgs}${debug ? ' --debug' : ''} > ${shQuote(log)} 2>&1 </dev/null & Q=$!; sleep 0.9; STATE=$(awk '{print $3}' /proc/$Q/stat 2>/dev/null || true); if [ "$STATE" != Z ] && kill -0 "$Q" 2>/dev/null && { ! command -v ss >/dev/null 2>&1 || ss -lntp 2>/dev/null | grep "127.0.0.1:${session.agentPort} " | grep -q "pid=$Q,"; }; then echo "__REMOTE_AGENT_PID__ $Q ALIVE"; else echo "__REMOTE_AGENT_PID__ $Q DEAD"; tail -20 ${shQuote(log)} 2>/dev/null; fi`;
    out = await runBeaconCommand(satId, cmd, 15_000);
    const m = out.match(/__REMOTE_AGENT_PID__[ \t]+(\d+)/);
    if (!m) throw new Error('没有取得 remote-agent PID');
    session.agentPid = Number(m[1]);
    if (!out.includes('ALIVE')) throw new Error('remote-agent 启动失败');
    return;
  }
  const m = out.match(/__REMOTE_AGENT_PID__[ \t]+(\d+)/);
  if (!m) throw new Error('没有取得 remote-agent PID');
  session.agentPid = Number(m[1]);
  await new Promise((r) => setTimeout(r, 900));
  let alive = '';
  if (os === 'windows') {
    alive = await runBeaconPowerShell(satId, `$p = Get-Process -Id ${session.agentPid} -ErrorAction SilentlyContinue; if ($p) { Write-Output "AGENT_ALIVE" } else { Write-Output "AGENT_DEAD" }`, 8_000);
  } else {
    alive = await runBeaconCommand(satId, `kill -0 ${session.agentPid} 2>/dev/null && echo AGENT_ALIVE || echo AGENT_DEAD`, 8_000);
  }
  if (!alive.includes('AGENT_ALIVE')) {
    throw new Error('remote-agent 启动失败');
  }
}

async function stopAgent(session: Session): Promise<void> {
  if (session.agentChild) {
    const pid = session.agentChild.pid;
    try { session.agentChild.kill('SIGTERM'); } catch { /* ignore */ }
    if (pid) {
      setTimeout(() => {
        try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ }
      }, 500).unref();
    }
    session.agentChild = null;
  }
  const satId = targetBeacon(session.target);
  if (satId && session.agentPid) {
    const sat = listSatellites().find((s) => s.id === satId);
    try {
      if (sat?.os === 'windows') {
        await runBeaconPowerShell(satId, `$p = Get-Process -Id ${session.agentPid} -ErrorAction SilentlyContinue; if ($p -and $p.Path -like '*remote-agent*') { Stop-Process -Id ${session.agentPid} -Force }`, 8_000);
      } else {
        await runBeaconCommand(
          satId,
          `P=${session.agentPid}; if [ -r "/proc/$P/environ" ] && grep -qa 'REMOTE_SESSION_ID=${session.id}' "/proc/$P/environ" 2>/dev/null; then kill "$P" 2>/dev/null; sleep 0.5; kill -9 "$P" 2>/dev/null; fi`,
          8_000,
        );
      }
    } catch { /* ignore */ }
    session.agentPid = null;
  }
}

async function waitMapping(mappingId: string, mode: RemoteMode): Promise<number> {
  const started = Date.now();
  while (Date.now() - started < 90_000) {
    const m = listPortMappings(true).find((x) => x.id === mappingId);
    if (!m) throw new Error('临时映射已消失');
    if (m.status === 'error') throw new Error(m.error ?? '临时映射启动失败');
    if (mode === 'direct' && m.status === 'listening') return m.bind_port;
    if (mode === 'cloudflared' && m.hole?.phase === 'running') return m.bind_port;
    if (mode === 'cloudflared' && m.hole?.phase === 'error') throw new Error(m.hole.error ?? '打洞失败');
    await new Promise((r) => setTimeout(r, 300));
  }
  throw new Error(mode === 'cloudflared' ? '打洞超时' : '临时映射启动超时');
}

function publicSession(s: Session): Record<string, unknown> {
  return {
    id: s.id,
    target: s.target,
    targetName: s.targetName,
    mode: s.mode,
    profile: s.profile,
    display: s.display,
    status: s.status,
    stage: s.stage,
    error: s.error,
    url: s.status === 'running' ? s.url : null,
    externalAccess: s.externalAccess,
    clients: s.clients,
    hole: (() => {
      if (!s.mappingId) return null;
      const m = listPortMappings(true).find((x) => x.id === s.mappingId);
      if (!m?.hole) return null;
      return m.hole;
    })(),
    createdAt: s.createdAt,
  };
}

async function startSession(body: Record<string, unknown>): Promise<Session> {
  const rawTarget = body.target as RemoteTarget | undefined;
  if (!rawTarget || (rawTarget.kind !== 'local' && rawTarget.kind !== 'beacon')) {
    throw new Error('目标设备无效');
  }
  const target: RemoteTarget = rawTarget.kind === 'local'
    ? { kind: 'local' }
    : { kind: 'beacon', satelliteId: String(rawTarget.satelliteId ?? '') };
  if (target.kind === 'beacon') {
    const sat = listSatellites().find((s) => s.id === target.satelliteId);
    if (!sat) throw new Error('信标不存在');
    if (!sat.connected) throw new Error('信标不在线');
    if (sat.os !== 'linux' && sat.os !== 'windows') throw new Error('首批远控仅支持 Linux X11 和 Windows');
    if ([...sessions.values()].some((s) => (s.status === 'starting' || s.status === 'running') && s.target.kind === 'beacon' && s.target.satelliteId === target.satelliteId)) {
      throw new Error('该信标已有远控会话');
    }
  } else if ([...sessions.values()].some((s) => (s.status === 'starting' || s.status === 'running') && s.target.kind === 'local')) {
    throw new Error('本机已有远控会话');
  }
  const mode: RemoteMode = body.mode === 'cloudflared' ? 'cloudflared' : 'direct';
  const rawDisplay = typeof body.display === 'string' ? body.display.trim() : '';
  if (rawDisplay && !/^:\d+(\.\d+)?$/.test(rawDisplay)) {
    throw new Error(`X11 显示名称无效：${rawDisplay}（示例 :1）`);
  }
  const display = rawDisplay || null;
  const p = (body.profile ?? {}) as Record<string, unknown>;
  const profile: RemoteProfile = {
    width: 0,
    height: 0,
    fps: Math.min(30, Math.max(1, Number(p.fps) || 5)),
    bitrate: Math.min(20000, Math.max(96, Number(p.bitrate) || 96)),
    colorMode: p.colorMode === undefined ? 2 : Math.max(0, Math.min(2, Number(p.colorMode))),
    brightness: Math.max(0, Math.min(100, Number(p.brightness) || 50)),
    contrast: Math.max(0, Math.min(100, Number(p.contrast) || 50)),
    saturation: Math.max(0, Math.min(100, Number(p.saturation) || 50)),
  };
  const id = `rc-${crypto.randomBytes(5).toString('hex')}`;
  const session: Session = {
    id,
    target,
    targetName: targetName(target),
    mode,
    profile,
    display,
    status: 'starting',
    stage: 'checking',
    error: null,
    url: null,
    relayPort: null,
    relayChild: null,
    agentChild: null,
    agentPid: null,
    agentPort: agentPortFor(target),
    password: crypto.randomBytes(12).toString('hex'),
    mappingId: null,
    externalAccess: false,
    clients: 0,
    createdAt: Date.now(),
  };
  sessions.set(id, session);
  void prepareSession(session);
  return session;
}

async function prepareSession(session: Session): Promise<void> {
  const target = session.target;
  const mode = session.mode;
  const profile = session.profile;
  const id = session.id;
  try {
    const gkey = target.kind === 'local' ? 'local' : target.satelliteId;
    const checkedAt = graphicsCache.get(gkey);
    session.stage = 'checking';
    if (process.env.REMOTE_AGENT_UPDATE === '1' || !checkedAt || Date.now() - checkedAt > 120_000) {
      await checkRemoteGraphics(target, true);
    }
    // Set up the transport (and hole) first. The agent is started only after the hole reports
    // running, so the progress UI can show "启动 remote-agent 并验证" as the final step.
    let relayTarget = session.agentPort;
    if (target.kind === 'beacon') {
      session.stage = mode === 'direct' ? 'mapping' : 'transport';
      const bindPort = await freePort();
      const mapping = createInternalMapping({
        name: `远控传输 ${session.targetName}`,
        mode,
        source: { kind: 'local' },
        bind_addr: '127.0.0.1',
        bind_port: bindPort,
        target: { kind: 'beacon', satelliteId: target.satelliteId },
        target_addr: '127.0.0.1',
        target_port: session.agentPort,
        enabled: true,
      });
      if (!mapping.ok || !mapping.mapping) throw new Error(mapping.error ?? '创建临时映射失败');
      session.mappingId = mapping.mapping.id;
      if (mode === 'direct') session.stage = 'verify';
      relayTarget = await waitMapping(mapping.mapping.id, mode);
    }
    session.stage = 'agent';
    await startAgent(session);
    session.stage = 'relay';
    const relayPort = await freePort();
    const lrpxPort = await freePort();
    const relayBin = relayPath();
    const base = `${RELAY_BASE}/${id}`;
    const child = spawn(relayBin, [
      '--target', `127.0.0.1:${relayTarget}`,
      '--port', String(lrpxPort),
      '--http-bind', '127.0.0.1',
      '--http-port', String(relayPort),
      '--no-https',
      '--base-path', base,
      '--web-root', WEB_ROOT,
    ], { stdio: ['ignore', 'pipe', 'pipe'] });
    session.relayChild = child;
    session.relayPort = relayPort;
    child.stdout?.on('data', (d) => console.log(`[remote-relay ${id}] ${String(d).trim()}`));
    child.stderr?.on('data', (d) => console.error(`[remote-relay ${id}] ${String(d).trim()}`));
    child.once('exit', (code) => {
      if (session.status !== 'stopped' && session.status !== 'error') {
        session.status = 'error';
        session.error = `remote-relay 退出（code=${code ?? '?'}）`;
      }
    });
    await waitPort('127.0.0.1', relayPort, 8_000);
    session.status = 'running';
    const params = new URLSearchParams({
      rc_fps: String(profile.fps),
      rc_bitrate: String(profile.bitrate),
      rc_color: String(profile.colorMode),
    });
    session.url = `${base.replace(/^\/+/, '')}/?${params.toString()}`;
    session.status = 'running';
    session.stage = 'running';
  } catch (e) {
    session.status = 'error';
    session.stage = 'error';
    session.error = e instanceof Error ? e.message : String(e);
    await stopSessionInternal(session);
    session.status = 'error';
  }
}

async function stopSessionInternal(session: Session): Promise<void> {
  closeRemoteFanout(session.id);
  if (session.relayChild) {
    try { session.relayChild.kill('SIGTERM'); } catch { /* ignore */ }
    session.relayChild = null;
  }
  await stopAgent(session);
  if (session.mappingId) {
    try { deleteInternalMapping(session.mappingId); } catch { /* ignore */ }
    session.mappingId = null;
  }
}

interface RemoteFanout {
  sessionId: string;
  relayPort: number;
  upstream: WebSocket | null;
  viewers: Set<WebSocket>;
  viewerAuth: Map<WebSocket, boolean>;
  paired: Buffer | null;
  screen: Buffer | null;
  config: Buffer | null;
  parse: Buffer;
  closing: boolean;
}

const remoteFanouts = new Map<string, RemoteFanout>();
const remoteWss = new WebSocketServer({ noServer: true });

function isLoggedIn(req: import('node:http').IncomingMessage): boolean {
  if (!isAuthRequired()) return true;
  const token = resolveAuthToken(req.headers.cookie, req.headers.authorization);
  return verifyToken(token);
}

function authorizedRemote(req: import('node:http').IncomingMessage, session: Session): boolean {
  return session.externalAccess || isLoggedIn(req);
}

function revokeExternalViewers(session: Session): void {
  const f = remoteFanouts.get(session.id);
  if (!f) return;
  for (const [viewer, authenticated] of [...f.viewerAuth]) {
    if (authenticated) continue;
    try { viewer.close(1001, 'external access revoked'); } catch { /* ignore */ }
  }
}

function sendRemote(ws: WebSocket, data: Buffer): void {
  if (ws.readyState === WebSocket.OPEN) ws.send(data, { binary: true });
}

function cacheLrdp(f: RemoteFanout, data: Buffer): void {
  f.parse = f.parse.length ? Buffer.concat([f.parse, data]) : Buffer.from(data);
  while (f.parse.length >= 12) {
    if (f.parse.readUInt32LE(0) !== 0x5044524c) {
      f.parse = Buffer.alloc(0);
      return;
    }
    const len = f.parse.readUInt32LE(8);
    if (len > 16 * 1024 * 1024) {
      f.parse = Buffer.alloc(0);
      return;
    }
    if (f.parse.length < 12 + len) return;
    const frame = f.parse.subarray(0, 12 + len);
    const type = f.parse.readUInt16LE(4);
    if (type === 9) f.screen = Buffer.from(frame);
    else if (type === 10) f.config = Buffer.from(frame);
    f.parse = f.parse.subarray(12 + len);
  }
}

function ensureRemoteFanout(s: Session): RemoteFanout {
  const existing = remoteFanouts.get(s.id);
  if (existing) return existing;
  const f: RemoteFanout = {
    sessionId: s.id,
    relayPort: s.relayPort ?? 0,
    upstream: null,
    viewers: new Set(),
    viewerAuth: new Map(),
    paired: null,
    screen: null,
    config: null,
    parse: Buffer.alloc(0),
    closing: false,
  };
  remoteFanouts.set(s.id, f);
  return f;
}

function closeRemoteFanout(id: string): void {
  const f = remoteFanouts.get(id);
  if (!f) return;
  f.closing = true;
  try { f.upstream?.close(); } catch { /* ignore */ }
  f.upstream = null;
  for (const viewer of f.viewers) {
    try { viewer.close(1001, 'session closed'); } catch { /* ignore */ }
  }
  f.viewers.clear();
  f.viewerAuth.clear();
  remoteFanouts.delete(id);
}

function ensureRemoteUpstream(s: Session, f: RemoteFanout): void {
  if (!s.relayPort || f.closing) return;
  if (f.upstream && (f.upstream.readyState === WebSocket.OPEN || f.upstream.readyState === WebSocket.CONNECTING)) return;
  const url = `ws://127.0.0.1:${s.relayPort}${RELAY_BASE}/${s.id}/ws`;
  const upstream = new WebSocket(url);
  f.upstream = upstream;
  upstream.on('message', (raw, isBinary) => {
    if (!isBinary) {
      // The relay only sends JSON errors on the text channel in legacy mode. Forward if present.
      const text = raw.toString();
      for (const viewer of f.viewers) {
        if (viewer.readyState === WebSocket.OPEN) viewer.send(text);
      }
      return;
    }
    const data = Buffer.isBuffer(raw) ? raw : Buffer.from(raw as ArrayBuffer);
    if (data.length >= 12 && data.readUInt32LE(0) === 0x5850524c) {
      if (data.readUInt16LE(4) === 5) f.paired = Buffer.from(data);
      for (const viewer of f.viewers) sendRemote(viewer, data);
      return;
    }
    for (const viewer of f.viewers) sendRemote(viewer, data);
    cacheLrdp(f, data);
  });
  upstream.on('close', () => {
    if (f.upstream !== upstream) return;
    f.upstream = null;
    if (f.closing) return;
    // One upstream feeds every viewer; losing it means this browser session must reconnect.
    for (const viewer of f.viewers) {
      try { viewer.close(1011, 'upstream closed'); } catch { /* ignore */ }
    }
    f.viewers.clear();
    f.viewerAuth.clear();
    remoteFanouts.delete(s.id);
  });
  upstream.on('error', () => { /* close follows */ });
}

function attachRemoteViewer(s: Session, req: import('node:http').IncomingMessage, socket: import('node:stream').Duplex, head: Buffer): void {
  remoteWss.handleUpgrade(req, socket, head, (viewer) => {
    const f = ensureRemoteFanout(s);
    f.viewers.add(viewer);
    f.viewerAuth.set(viewer, isLoggedIn(req));
    s.clients++;
    let counted = true;
    const release = (): void => {
      if (!counted) return;
      counted = false;
      s.clients = Math.max(0, s.clients - 1);
      f.viewers.delete(viewer);
      f.viewerAuth.delete(viewer);
      if (f.viewers.size === 0) {
        f.closing = true;
        try { f.upstream?.close(); } catch { /* ignore */ }
        remoteFanouts.delete(s.id);
      }
    };
    viewer.on('close', release);
    viewer.on('error', release);
    if (f.paired) {
      sendRemote(viewer, f.paired);
      if (f.screen) sendRemote(viewer, f.screen);
      if (f.config) sendRemote(viewer, f.config);
    }
    ensureRemoteUpstream(s, f);
    viewer.on('message', (raw, isBinary) => {
      if (!isBinary || !f.upstream || f.upstream.readyState !== WebSocket.OPEN) return;
      const data = Buffer.isBuffer(raw) ? raw : Buffer.from(raw as ArrayBuffer);
      try { f.upstream.send(data); } catch { /* ignore */ }
    });
  });
}

export function registerRemoteControlRoutes(app: Express, server: import('node:http').Server): void {
  app.get('/api/remote/targets', requireTerminalSession, (_req, res) => {
    res.json({
      targets: [
        { kind: 'local', id: null, name: '本机（服务器）', online: true, os: process.platform, arch: process.arch },
        ...listSatellites().map((s) => ({
          kind: 'beacon' as const,
          id: s.id,
          name: s.name,
          online: s.connected,
          os: s.os,
          arch: s.arch,
        })),
      ],
      sessions: [...sessions.values()].filter((s) => s.status !== 'stopped').map(publicSession),
    });
  });

  app.post('/api/remote/check-graphics', requireTerminalSession, async (req: Request, res: Response) => {
    try {
      const target = (req.body ?? {}).target as RemoteTarget | undefined;
      if (!target) throw new Error('缺少目标设备');
      const busy = target.kind === 'beacon' && [...sessions.values()].some(
        (x) => x.status !== 'stopped' && x.target.kind === 'beacon' && x.target.satelliteId === target.satelliteId,
      );
      const info = await checkRemoteGraphics(target, !busy);
      res.json({ ok: true, info });
    } catch (e) {
      res.status(422).json({ error: e instanceof Error ? e.message : '图形检测失败' });
    }
  });

  app.post('/api/remote/sessions', requireTerminalSession, async (req: Request, res: Response) => {
    try {
      const session = await startSession((req.body ?? {}) as Record<string, unknown>);
      res.json({ session: publicSession(session) });
    } catch (e) {
      res.status(422).json({ error: e instanceof Error ? e.message : '远控启动失败' });
    }
  });

  app.get('/api/remote/sessions/:id', requireTerminalSession, (req, res) => {
    const s = sessions.get(String(req.params.id));
    if (!s) { res.status(404).json({ error: '会话不存在' }); return; }
    res.json({ session: publicSession(s) });
  });

  app.post('/api/remote/sessions/:id/stop', requireTerminalSession, async (req, res) => {
    const s = sessions.get(String(req.params.id));
    if (!s) { res.status(404).json({ error: '会话不存在' }); return; }
    s.status = 'stopped';
    await stopSessionInternal(s);
    res.json({ ok: true });
  });

  app.post('/api/remote/sessions/:id/access', requireTerminalSession, (req, res) => {
    const s = sessions.get(String(req.params.id));
    if (!s) { res.status(404).json({ error: '会话不存在' }); return; }
    const wasExternal = s.externalAccess;
    s.externalAccess = Boolean((req.body ?? {}).externalAccess);
    if (wasExternal && !s.externalAccess) revokeExternalViewers(s);
    res.json({ session: publicSession(s) });
  });

  app.use(RELAY_BASE, (req: Request, res: Response, next) => {
    const rest = (req.originalUrl ?? req.url ?? '').slice(RELAY_BASE.length).replace(/^\/+/, '');
    const id = rest.split(/[/?]/)[0] ?? '';
    const s = sessions.get(id);
    if (!s || !s.relayPort || s.status !== 'running') { next(); return; }
    if (!authorizedRemote(req, s)) {
      res.status(401).type('text').send('需要先登录 browser-terminal');
      return;
    }
    // Express 挂载中间件时会剥掉 /svc/remote 前缀；relay 的 base-path 需要完整路径。
    req.url = req.originalUrl ?? req.url ?? '/';
    proxy.web(req, res, { target: `http://127.0.0.1:${s.relayPort}` }, (err) => {
      if (!res.headersSent) res.status(502).type('text').send(`远控中继不可达：${err.message}`);
    });
  });

  server.on('upgrade', (req, socket, head) => {
    const url = req.url ?? '';
    if (!url.startsWith(`${RELAY_BASE}/`)) return;
    const rest = url.slice(RELAY_BASE.length + 1);
    const id = rest.split(/[/?]/)[0] ?? '';
    const s = sessions.get(id);
    if (!s || !s.relayPort || s.status !== 'running') { socket.destroy(); return; }
    (req as typeof req & { __btProxyHandled?: boolean }).__btProxyHandled = true;
    if (!authorizedRemote(req, s)) { socket.destroy(); return; }
    attachRemoteViewer(s, req, socket, head);
  });

  process.once('exit', () => {
    for (const s of sessions.values()) {
      try { s.relayChild?.kill('SIGTERM'); } catch { /* ignore */ }
      try { s.agentChild?.kill('SIGTERM'); } catch { /* ignore */ }
    }
  });
}
