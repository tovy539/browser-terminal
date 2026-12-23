/**
 * 信标打洞：服务端用 cloudflared access，信标用 cloudflared quick tunnel。
 *
 * 方向：信标本机服务 127.0.0.1:<port>  →  服务端 <bindAddr>:<port>
 *   - 信标：cloudflared tunnel --url tcp://127.0.0.1:<port>，拿到 trycloudflare 域名
 *   - 服务端：cloudflared access tcp --hostname <域名> <bindAddr>:<port>
 *
 * 信标端下载/运行通过已有的 beacon shell 流执行（Linux/Termux；Windows 暂不支持）。
 * 服务端下载使用 Node fetch，两个下载分别推进度，前端轮询展示。
 */
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  listSatellites,
  openShellStream,
  type ShellStreamHandle,
} from './satellite.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = process.env.SM_ROOT
  ? path.resolve(process.env.SM_ROOT)
  : path.resolve(__dirname, '..');
const dataDir = path.join(rootDir, 'data');
const HOLES_FILE = path.join(dataDir, 'beacon-holes.json');
const BIN_DIR = path.join(rootDir, 'bin');

const DOWNLOAD_BASE = 'https://github.com/cloudflare/cloudflared/releases/latest/download';
const URL_RE = /https:\/\/([a-z0-9-]+\.trycloudflare\.com)/i;
const ANSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;

export type HoleDirection = 'local-to-beacon' | 'beacon-to-local';
export type HoleRole = 'local' | 'beacon';

export interface BeaconHoleRecord {
  id: string;
  satelliteId: string;
  name: string;
  /** local-to-beacon：本机 access 监听 → 信标 tunnel 目标；beacon-to-local 反之 */
  direction: HoleDirection;
  bindAddr: '127.0.0.1' | '0.0.0.0';
  bindPort: number;
  targetAddr: string;
  targetPort: number;
  createdAt: number;
}

export type HolePhase =
  | 'stopped'
  | 'downloading'
  | 'tunnel'
  | 'access'
  | 'testing'
  | 'running'
  | 'error';

export type HoleStep = 'server' | 'beacon' | 'punch' | 'verify' | 'done';

export interface DownloadView {
  url: string;
  dest: string;
  status: 'pending' | 'downloading' | 'done' | 'error' | 'exists';
  downloaded: number;
  total: number;
  percent: number;
  error: string | null;
}

export interface HoleSpeed {
  samples: number;
  avg_ms: number;
  min_ms: number;
  max_ms: number;
}

export interface BeaconHoleView extends BeaconHoleRecord {
  satelliteName: string;
  os: string;
  arch: string;
  sourceRole: HoleRole;
  targetRole: HoleRole;
  phase: HolePhase;
  step: HoleStep;
  error: string | null;
  hostname: string | null;
  serverReady: boolean;
  beaconReady: boolean;
  serverCommand: string;
  beaconCommand: string;
  logs: string[];
  serverDownload: DownloadView;
  beaconDownload: DownloadView;
  speed: HoleSpeed | null;
  active: boolean;
}

interface Runtime {
  record: BeaconHoleRecord;
  phase: HolePhase;
  step: HoleStep;
  error: string | null;
  hostname: string | null;
  serverReady: boolean;
  beaconReady: boolean;
  serverCommand: string;
  beaconCommand: string;
  logs: string[];
  serverDownload: DownloadView;
  beaconDownload: DownloadView;
  speed: HoleSpeed | null;
  shell: ShellStreamHandle | null;
  /** 信标端这条打洞专用的 cloudflared PID（启动脚本回传） */
  beaconPid: number | null;
  access: ChildProcess | null;
  serverTunnel: ChildProcess | null;
  abort: AbortController | null;
  stopped: boolean;
  startPromise: Promise<void> | null;
}

const runtimes = new Map<string, Runtime>();

function loadHoles(): BeaconHoleRecord[] {
  try {
    const raw = JSON.parse(fs.readFileSync(HOLES_FILE, 'utf8')) as unknown;
    const list = Array.isArray(raw) ? raw : [];
    return list
      .map((x) => {
        const o = (x ?? {}) as Record<string, unknown>;
        const id = String(o.id ?? '').trim();
        const satelliteId = String(o.satelliteId ?? '').trim();
        const bindAddr = o.bindAddr === '0.0.0.0' ? '0.0.0.0' : '127.0.0.1';
        const bindPort = Number(o.bindPort ?? o.port);
        const targetPort = Number(o.targetPort ?? o.bindPort ?? o.port);
        const direction = o.direction === 'beacon-to-local' ? 'beacon-to-local' : 'local-to-beacon';
        const targetAddr = String(o.targetAddr ?? '127.0.0.1').trim() || '127.0.0.1';
        if (
          !id ||
          !satelliteId ||
          !Number.isInteger(bindPort) ||
          bindPort <= 0 ||
          bindPort > 65535 ||
          !Number.isInteger(targetPort) ||
          targetPort <= 0 ||
          targetPort > 65535
        ) {
          return null;
        }
        return {
          id,
          satelliteId,
          name: String(o.name ?? '').trim().slice(0, 64) || `打洞 ${bindPort}`,
          direction,
          bindAddr: bindAddr as '127.0.0.1' | '0.0.0.0',
          bindPort,
          targetAddr,
          targetPort,
          createdAt: Number(o.createdAt) || Date.now(),
        } satisfies BeaconHoleRecord;
      })
      .filter((x): x is BeaconHoleRecord => Boolean(x));
  } catch {
    return [];
  }
}

let holes: BeaconHoleRecord[] = loadHoles();

function saveHoles(): void {
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(HOLES_FILE, JSON.stringify(holes, null, 2), { mode: 0o600 });
  try {
    fs.chmodSync(HOLES_FILE, 0o600);
  } catch {
    /* ignore */
  }
}

/** 信标被删除/重装后 ID 会变，旧打洞记录无法再启动，也会继续占用本地端口；访问列表/创建时顺手清理。 */
function pruneOrphanHoles(): void {
  const valid = new Set(listSatellites().map((s) => s.id));
  const stale = holes.filter((h) => !valid.has(h.satelliteId));
  if (stale.length === 0) return;
  for (const h of stale) {
    try { stopBeaconHole(h.id); } catch { /* ignore */ }
    runtimes.delete(h.id);
  }
  holes = holes.filter((h) => valid.has(h.satelliteId));
  saveHoles();
}

function newId(): string {
  return `hole-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}

function satInfo(satelliteId: string) {
  return listSatellites().find((s) => s.id === satelliteId) ?? null;
}

function emptyDownload(url: string, dest: string): DownloadView {
  return { url, dest, status: 'pending', downloaded: 0, total: 0, percent: 0, error: null };
}

function runtimeFor(record: BeaconHoleRecord): Runtime {
  let rt = runtimes.get(record.id);
  if (!rt) {
    rt = {
      record,
      phase: 'stopped',
      step: 'server',
      error: null,
      hostname: null,
      serverReady: false,
      beaconReady: false,
      serverCommand: '',
      beaconCommand: '',
      logs: [],
      serverDownload: emptyDownload('', ''),
      beaconDownload: emptyDownload('', ''),
      speed: null,
      shell: null,
      beaconPid: null,
      access: null,
      serverTunnel: null,
      abort: null,
      stopped: false,
      startPromise: null,
    };
    runtimes.set(record.id, rt);
  }
  return rt;
}

function addLog(rt: Runtime, text: string): void {
  for (const line of String(text).replace(ANSI_RE, '').split(/\r?\n/)) {
    const s = line.trimEnd();
    if (!s) continue;
    rt.logs.push(s.length > 2000 ? `${s.slice(0, 2000)}…` : s);
  }
  if (rt.logs.length > 300) rt.logs.splice(0, rt.logs.length - 300);
}

function rolesOf(record: BeaconHoleRecord): { sourceRole: HoleRole; targetRole: HoleRole } {
  return record.direction === 'beacon-to-local'
    ? { sourceRole: 'beacon', targetRole: 'local' }
    : { sourceRole: 'local', targetRole: 'beacon' };
}

function viewOf(record: BeaconHoleRecord): BeaconHoleView {
  const sat = satInfo(record.satelliteId);
  const rt = runtimeFor(record);
  const roles = rolesOf(record);
  return {
    ...record,
    ...roles,
    satelliteName: sat?.name ?? '未知信标',
    os: sat?.os ?? '',
    arch: sat?.arch ?? '',
    phase: rt.phase,
    step: rt.step,
    error: rt.error,
    hostname: rt.hostname,
    serverReady: rt.serverReady,
    beaconReady: rt.beaconReady,
    serverCommand: rt.serverCommand,
    beaconCommand: rt.beaconCommand,
    logs: rt.logs.slice(-160),
    serverDownload: { ...rt.serverDownload },
    beaconDownload: { ...rt.beaconDownload },
    speed: rt.speed,
    active: rt.phase !== 'stopped' && rt.phase !== 'error',
  };
}

export function listBeaconHoles(satelliteId?: string): BeaconHoleView[] {
  pruneOrphanHoles();
  return holes
    .filter((h) => !satelliteId || h.satelliteId === satelliteId)
    .map(viewOf);
}

export function getBeaconHole(id: string): BeaconHoleView | null {
  const record = holes.find((h) => h.id === id);
  return record ? viewOf(record) : null;
}

export function createBeaconHole(input: {
  satelliteId: string;
  direction: string;
  bindAddr: string;
  bindPort: unknown;
  targetAddr?: string;
  targetPort: unknown;
  name?: string;
}): { ok: boolean; error?: string; hole?: BeaconHoleView } {
  pruneOrphanHoles();
  const sat = satInfo(input.satelliteId);
  if (!sat) return { ok: false, error: '信标不存在' };
  const direction: HoleDirection =
    input.direction === 'beacon-to-local' ? 'beacon-to-local' : 'local-to-beacon';
  const bindAddr = input.bindAddr === '0.0.0.0' ? '0.0.0.0' : input.bindAddr === '127.0.0.1' ? '127.0.0.1' : '';
  if (!bindAddr) return { ok: false, error: '监听地址只能是 127.0.0.1 或 0.0.0.0' };
  const bindPort = Number(input.bindPort);
  const targetPort = Number(input.targetPort);
  if (!Number.isInteger(bindPort) || bindPort <= 0 || bindPort > 65535) {
    return { ok: false, error: '监听端口必须是 1–65535' };
  }
  if (!Number.isInteger(targetPort) || targetPort <= 0 || targetPort > 65535) {
    return { ok: false, error: '目标端口必须是 1–65535' };
  }
  const targetAddr = String(input.targetAddr ?? '127.0.0.1').trim();
  if (!targetAddr || targetAddr.length > 255 || !/^[A-Za-z0-9._:\-\[\]]+$/.test(targetAddr)) {
    return { ok: false, error: '目标地址无效（填 IP 或主机名）' };
  }
  if (targetAddr === '0.0.0.0') {
    return { ok: false, error: '目标地址不能是 0.0.0.0，请填 127.0.0.1 或目标机器 IP' };
  }
  const conflict = holes.find((h) => {
    if (h.direction !== direction) return false;
    if (direction === 'beacon-to-local' && h.satelliteId !== input.satelliteId) return false;
    return h.bindAddr === bindAddr && h.bindPort === bindPort;
  });
  if (conflict) {
    return {
      ok: false,
      error: `该访问方向的监听地址/端口已经有打洞记录（${conflict.name}）`,
    };
  }
  const record: BeaconHoleRecord = {
    id: newId(),
    satelliteId: input.satelliteId,
    name: String(input.name ?? '').trim().slice(0, 64) || `打洞 ${bindPort}`,
    direction,
    bindAddr,
    bindPort,
    targetAddr,
    targetPort,
    createdAt: Date.now(),
  };
  holes.push(record);
  saveHoles();
  runtimeFor(record);
  return { ok: true, hole: viewOf(record) };
}

export function updateBeaconHole(
  id: string,
  input: {
    direction: string;
    bindAddr: string;
    bindPort: unknown;
    targetAddr?: string;
    targetPort: unknown;
    name?: string;
  },
): { ok: boolean; error?: string; hole?: BeaconHoleView } {
  const idx = holes.findIndex((h) => h.id === id);
  if (idx < 0) return { ok: false, error: '打洞记录不存在' };
  const old = holes[idx];
  const sat = satInfo(old.satelliteId);
  if (!sat) return { ok: false, error: '信标不存在' };
  const direction: HoleDirection =
    input.direction === 'beacon-to-local' ? 'beacon-to-local' : 'local-to-beacon';
  const bindAddr = input.bindAddr === '0.0.0.0' ? '0.0.0.0' : input.bindAddr === '127.0.0.1' ? '127.0.0.1' : '';
  if (!bindAddr) return { ok: false, error: '监听地址只能是 127.0.0.1 或 0.0.0.0' };
  const bindPort = Number(input.bindPort);
  const targetPort = Number(input.targetPort);
  if (!Number.isInteger(bindPort) || bindPort <= 0 || bindPort > 65535) {
    return { ok: false, error: '监听端口必须是 1–65535' };
  }
  if (!Number.isInteger(targetPort) || targetPort <= 0 || targetPort > 65535) {
    return { ok: false, error: '目标端口必须是 1–65535' };
  }
  const targetAddr = String(input.targetAddr ?? '127.0.0.1').trim();
  if (!targetAddr || targetAddr.length > 255 || !/^[A-Za-z0-9._:\-\[\]]+$/.test(targetAddr)) {
    return { ok: false, error: '目标地址无效（填 IP 或主机名）' };
  }
  if (targetAddr === '0.0.0.0') {
    return { ok: false, error: '目标地址不能是 0.0.0.0，请填 127.0.0.1 或目标机器 IP' };
  }
  const conflict = holes.some((h) => {
    if (h.id === id || h.direction !== direction) return false;
    if (direction === 'beacon-to-local' && h.satelliteId !== old.satelliteId) return false;
    return h.bindAddr === bindAddr && h.bindPort === bindPort;
  });
  if (conflict) return { ok: false, error: '该访问方向的监听地址/端口已经有打洞记录' };

  stopBeaconHole(id);
  runtimes.delete(id);
  const record: BeaconHoleRecord = {
    ...old,
    direction,
    bindAddr,
    bindPort,
    targetAddr,
    targetPort,
    name: String(input.name ?? '').trim().slice(0, 64) || `打洞 ${bindPort}`,
  };
  holes[idx] = record;
  saveHoles();
  runtimeFor(record);
  return { ok: true, hole: viewOf(record) };
}

export function deleteBeaconHole(id: string): boolean {
  const idx = holes.findIndex((h) => h.id === id);
  if (idx < 0) return false;
  stopBeaconHole(id);
  holes.splice(idx, 1);
  runtimes.delete(id);
  saveHoles();
  return true;
}

function terminateChild(child: ChildProcess | null): void {
  if (!child) return;
  try { child.kill('SIGTERM'); } catch { /* ignore */ }
  const timer = setTimeout(() => {
    if (child.exitCode === null) {
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
    }
  }, 1500);
  timer.unref?.();
}

/** 用新的信标 shell 精确杀掉这条打洞的 cloudflared PID；不会碰其它 cloudflared。 */
async function killBeaconHolePid(satelliteId: string, pid: number, holeId: string): Promise<void> {
  const sat = satInfo(satelliteId);
  if (!sat?.connected || !Number.isInteger(pid) || pid <= 0) return;
  let shell: ShellStreamHandle;
  try {
    shell = openShellStream(satelliteId, 100, 30, `hole-stop-${holeId}`);
  } catch {
    return;
  }
  await new Promise<void>((resolve) => {
    let text = '';
    let settled = false;
    const done = (): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { shell.close(); } catch { /* ignore */ }
      resolve();
    };
    const timer = setTimeout(done, 4000);
    shell.onData((chunk) => {
      text += chunk.toString('utf8');
      if (text.includes('__BT_HOLE_KILLED__')) done();
    });
    shell.onError(done);
    shell.onExit(done);
    if (sat.os === 'windows') {
      const ps = `$p = Get-Process -Id ${pid} -ErrorAction SilentlyContinue
if ($p -and $p.ProcessName -like 'cloudflared*') { Stop-Process -Id ${pid} -Force }
Write-Output "__BT_HOLE_KILLED__"`;
      const enc = Buffer.from(ps, 'utf16le').toString('base64');
      shell.write(Buffer.from(`powershell -NoProfile -ExecutionPolicy Bypass -EncodedCommand ${enc}\r\n`, 'utf8'));
    } else {
      const cmd =
        `P=${pid}; if [ -r "/proc/$P/environ" ] && grep -qa 'BT_HOLE_ID=${holeId}' "/proc/$P/environ" 2>/dev/null; then ` +
        `kill "$P" 2>/dev/null; sleep 1; kill -9 "$P" 2>/dev/null; fi; ` +
        `rm -f "$HOME/.cache/beacon-cloudflared/hole-${holeId}.pid" 2>/dev/null; echo "__BT_HOLE_KILLED__"`;
      shell.write(Buffer.from(cmd + '\n', 'utf8'));
    }
  });
}

function beginStopHole(id: string): { pid: number | null; satelliteId: string } | null {
  const record = holes.find((h) => h.id === id);
  const rt = record ? runtimes.get(id) : null;
  if (!record || !rt) return null;
  const pid = rt.beaconPid;
  rt.beaconPid = null;
  rt.stopped = true;
  rt.phase = 'stopped';
  rt.abort?.abort();
  rt.abort = null;
  if (rt.shell) {
    try { rt.shell.write(Buffer.from('\x03')); } catch { /* ignore */ }
    try { rt.shell.close(); } catch { /* ignore */ }
    rt.shell = null;
  }
  terminateChild(rt.access);
  terminateChild(rt.serverTunnel);
  rt.access = null;
  rt.serverTunnel = null;
  rt.phase = 'stopped';
  rt.error = null;
  rt.hostname = null;
  rt.speed = null;
  rt.serverDownload = emptyDownload('', '');
  rt.beaconDownload = emptyDownload('', '');
  rt.startPromise = null;
  return { pid, satelliteId: record.satelliteId };
}

export function stopBeaconHole(id: string): boolean {
  const info = beginStopHole(id);
  if (!info) return false;
  if (info.pid) void killBeaconHolePid(info.satelliteId, info.pid, id);
  return true;
}

/** 停止并等待信标端 PID 清理完成；用于停止按钮和解绑前。 */
export async function stopBeaconHoleAsync(id: string): Promise<boolean> {
  const info = beginStopHole(id);
  if (!info) return false;
  if (info.pid) await killBeaconHolePid(info.satelliteId, info.pid, id);
  return true;
}

/** 解绑信标前调用：先停掉它所有打洞，再允许断开 WS。 */
export async function stopBeaconHolesForSatellite(satelliteId: string): Promise<number> {
  const ids = holes.filter((h) => h.satelliteId === satelliteId).map((h) => h.id);
  await Promise.all(ids.map((id) => stopBeaconHoleAsync(id)));
  if (ids.length > 0) await new Promise((r) => setTimeout(r, 300));
  return ids.length;
}


function serverAsset(): { asset: string; exe: string } | null {
  const platform = process.platform === 'win32' ? 'windows' : process.platform === 'linux' ? 'linux' : '';
  const arch =
    process.arch === 'x64' ? 'amd64' : process.arch === 'arm64' ? 'arm64' : process.arch === 'arm' ? 'arm' : '';
  if (!platform || !arch) return null;
  const exe = platform === 'windows' ? '.exe' : '';
  return { asset: `cloudflared-${platform}-${arch}${exe}`, exe };
}

function beaconAsset(os: string, arch: string): { asset: string; exe: string } | null {
  const platform = os === 'linux' ? 'linux' : os === 'windows' ? 'windows' : '';
  const a = arch === 'amd64' ? 'amd64' : arch === 'arm64' ? 'arm64' : arch === 'armv7' ? 'arm' : '';
  if (!platform || !a) return null;
  const exe = platform === 'windows' ? '.exe' : '';
  return { asset: `cloudflared-${platform}-${a}${exe}`, exe };
}

function serverInstallCommand(url: string, dest: string): string {
  if (process.platform === 'win32') return `curl.exe -L --fail -o "${dest}" "${url}"`;
  return `curl -L --fail -o '${dest}' '${url}' && chmod +x '${dest}'`;
}

function beaconInstallCommand(url: string, os: string, dest: string): string {
  if (os === 'windows') return `curl.exe -L --fail -o "${dest}" "${url}"`;
  const quoted = dest.replace(/'/g, `'\\''`);
  return `curl -L --fail -o '${quoted}' '${url}' && chmod +x '${quoted}'`;
}

interface BeaconCheck {
  ready: boolean;
  dest: string;
}

async function checkBeaconFile(rt: Runtime, _asset: string, os: string): Promise<BeaconCheck> {
  let shell: ShellStreamHandle;
  try {
    shell = openShellStream(rt.record.satelliteId, 120, 30, `hole-check-${rt.record.id}`);
  } catch (e) {
    throw new Error(`无法连接信标检查 cloudflared：${e instanceof Error ? e.message : String(e)}`);
  }
  let text = '';
  const result = await new Promise<BeaconCheck>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new Error('检查信标 cloudflared 超时'));
    }, 20_000);
    const finish = (check: BeaconCheck): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { shell.close(); } catch { /* ignore */ }
      resolve(check);
    };
    const parse = (): void => {
      const noAgent = text.includes('__BT_HOLE_BEACON_NO_AGENT__');
      const m = text.match(/__BT_HOLE_BEACON_(READY|MISSING)__[ \t]*([^\r\n]*)/);
      if (m) {
        const dest = m[2].trim();
        finish({ ready: m[1] === 'READY', dest });
      } else if (noAgent) {
        finish({ ready: false, dest: '' });
      }
    };
    shell.onData((chunk) => {
      text = (text + chunk.toString('utf8')).slice(-32768);
      parse();
    });
    shell.onError((m) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new Error(m));
    });
    shell.onExit(() => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      parse();
      resolve({ ready: false, dest: '' });
    });
    if (os === 'windows') {
      const ps = `$ErrorActionPreference='SilentlyContinue'
$bt = Get-Command bt_agent.exe
if (-not $bt) { $bt = Get-Command bt_agent }
if (-not $bt) { Write-Output "__BT_HOLE_BEACON_NO_AGENT__"; exit 0 }
$bin = Split-Path -Parent $bt.Source
$dest = Join-Path $bin 'cloudflared.exe'
if (Test-Path $dest) { Write-Output "__BT_HOLE_BEACON_READY__ $dest" } else { Write-Output "__BT_HOLE_BEACON_MISSING__ $dest" }`;
      const enc = Buffer.from(ps, 'utf16le').toString('base64');
      shell.write(Buffer.from(`powershell -NoProfile -ExecutionPolicy Bypass -EncodedCommand ${enc}\r\n`, 'utf8'));
    } else {
      const cmd = `M='__BT_HOLE_'; BT="$(command -v bt_agent 2>/dev/null || command -v bt_download 2>/dev/null || true)"; if [ -z "$BT" ]; then echo "\${M}BEACON_NO_AGENT__"; else BIN="$(cd "$(dirname "$BT")" 2>/dev/null && pwd)"; D="$BIN/cloudflared"; if [ -x "$D" ]; then echo "\${M}BEACON_READY__ $D"; else echo "\${M}BEACON_MISSING__ $D"; fi; fi`;
      shell.write(Buffer.from('stty -echo 2>/dev/null\n', 'utf8'));
      setTimeout(() => shell.write(Buffer.from(cmd + '\n', 'utf8')), 150);
    }
  });
  return result;
}

async function downloadServer(
  rt: Runtime,
  url: string,
  dest: string,
): Promise<void> {
  rt.serverDownload = { ...rt.serverDownload, url, dest, status: 'downloading' };
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  if (fs.existsSync(dest) && fs.statSync(dest).size > 0) {
    rt.serverDownload = { ...rt.serverDownload, status: 'exists', percent: 100, downloaded: fs.statSync(dest).size, total: fs.statSync(dest).size };
    try { fs.chmodSync(dest, 0o755); } catch { /* ignore */ }
    addLog(rt, `服务端 cloudflared 已存在：${dest}`);
    return;
  }
  const tmp = `${dest}.part`;
  let downloaded = 0;
  const controller = new AbortController();
  rt.abort = controller;
  const timeout = setTimeout(() => controller.abort(), 60_000);
  try {
    const res = await fetch(url, { redirect: 'follow', signal: controller.signal });
    if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);
    const total = Number(res.headers.get('content-length') ?? 0);
    rt.serverDownload.total = Number.isFinite(total) ? total : 0;
    const fd = fs.openSync(tmp, 'w');
    const reader = res.body.getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (rt.stopped) throw new Error('已停止');
        if (!value || value.length === 0) continue;
        fs.writeSync(fd, value);
        downloaded += value.length;
        rt.serverDownload.downloaded = downloaded;
        rt.serverDownload.percent = rt.serverDownload.total ? Math.min(100, (downloaded / rt.serverDownload.total) * 100) : 0;
      }
    } finally {
      fs.closeSync(fd);
    }
    fs.chmodSync(tmp, 0o755);
    fs.renameSync(tmp, dest);
    rt.serverDownload.status = 'done';
    rt.serverDownload.percent = 100;
    addLog(rt, `服务端 cloudflared 下载完成：${dest}`);
  } catch (e) {
    try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }
    rt.serverDownload.status = 'error';
    rt.serverDownload.error = e instanceof Error ? e.message : '下载失败';
    addLog(rt, `服务端 cloudflared 下载失败：${rt.serverDownload.error}`);
    throw e;
  } finally {
    clearTimeout(timeout);
    if (rt.abort === controller) rt.abort = null;
  }
}

function beaconShellScript(asset: string, id: string, roleCommand: string): string {
  // 注意：PTY 会把脚本内容原样回显。标记必须拆成变量拼接，否则回显里
  // 的 "__BT_HOLE_DL_DONE__" 会被误判成信标真的下载完成了。
  return `mkdir -p "$HOME/.cache/beacon-cloudflared" || exit 1
cat > "$HOME/.cache/beacon-cloudflared/hole-${id}.sh" <<'BT_HOLE_SCRIPT'
set +e
M='__BT_HOLE_'
BT="$(command -v bt_agent 2>/dev/null || command -v bt_download 2>/dev/null || true)"
BIN_DIR=""
if [ -n "$BT" ]; then
  BIN_DIR="$(cd "$(dirname "$BT")" 2>/dev/null && pwd)"
fi
if [ -z "$BIN_DIR" ]; then
  BIN_DIR="$HOME/.cache/beacon-cloudflared"
fi
mkdir -p "$BIN_DIR" || exit 2
DEST="$BIN_DIR/cloudflared"
URL="${DOWNLOAD_BASE}/${asset}"
echo "\${M}URL__ \$URL"
echo "\${M}DEST__ \$DEST"
if [ -x "$DEST" ]; then
  echo "\${M}EXISTS__ \$DEST"
else
  if command -v curl >/dev/null 2>&1; then
    curl -L --fail --connect-timeout 10 --max-time 240 --progress-bar -o "$DEST.part" "$URL"
  elif command -v wget >/dev/null 2>&1; then
    wget --timeout=15 --tries=1 -O "$DEST.part" "$URL"
  else
    echo "\${M}NO_DOWNLOADER__ \$URL \$DEST"
    exit 3
  fi
  if [ $? -ne 0 ]; then
    echo "\${M}DL_ERROR__ \$URL \$DEST"
    rm -f "$DEST.part"
    exit 2
  fi
  chmod +x "$DEST.part" || exit 2
  mv "$DEST.part" "$DEST" || exit 2
fi
echo "\${M}DL_DONE__ \$DEST"
echo "\${M}ROLE_START__"
${roleCommand}
BT_HOLE_SCRIPT
sh "$HOME/.cache/beacon-cloudflared/hole-${id}.sh"`;
}

/** Windows 信标：用 base64 编码的 PowerShell 脚本下载并运行 cloudflared。 */
function beaconPowerShellScript(
  asset: string,
  id: string,
  role: 'tunnel' | 'access' | 'prepare',
  record: BeaconHoleRecord,
  hostname: string,
): string {
  const url = `${DOWNLOAD_BASE}/${asset}`;
  const roleCmd =
    role === 'tunnel'
      ? `$argv = @('tunnel','--protocol','http2','--no-autoupdate','--url','tcp://${record.targetAddr}:${record.targetPort}')
$p = Start-Process -FilePath $dest -ArgumentList $argv -NoNewWindow -PassThru
Set-Content -Path "$env:TEMP\bt-hole-${record.id}.pid" -Value $p.Id
Write-Output "__BT_HOLE_PID__ $($p.Id)"
Wait-Process -Id $p.Id`
      : role === 'access'
        ? `$argv = @('access','tcp','--hostname','${hostname}','${record.bindAddr}:${record.bindPort}')
$p = Start-Process -FilePath $dest -ArgumentList $argv -NoNewWindow -PassThru
Set-Content -Path "$env:TEMP\bt-hole-${record.id}.pid" -Value $p.Id
Write-Output "__BT_HOLE_PID__ $($p.Id)"
Wait-Process -Id $p.Id`
        : `exit 0`;
  return `$ErrorActionPreference = 'Continue'
$bt = Get-Command bt_agent.exe -ErrorAction SilentlyContinue
if (-not $bt) { $bt = Get-Command bt_agent -ErrorAction SilentlyContinue }
$bin = if ($bt) { Split-Path -Parent $bt.Source } else { Join-Path $env:LOCALAPPDATA 'beacon-cloudflared' }
New-Item -ItemType Directory -Force -Path $bin | Out-Null
$dest = Join-Path $bin 'cloudflared.exe'
$url = '${url}'
Write-Output "__BT_HOLE_URL__ $url"
Write-Output "__BT_HOLE_DEST__ $dest"
if (-not (Test-Path $dest)) {
  $part = "$dest.part"
  $curl = Get-Command curl.exe -ErrorAction SilentlyContinue
  if ($curl) {
    & $curl.Source -L --fail --connect-timeout 10 --max-time 240 --progress-bar -o $part $url
    if ($LASTEXITCODE -ne 0) { Remove-Item -Force $part -ErrorAction SilentlyContinue; Write-Output "__BT_HOLE_DL_ERROR__ $url $dest"; exit 2 }
  } else {
    try { Invoke-WebRequest -Uri $url -OutFile $part -ErrorAction Stop } catch { Write-Output "__BT_HOLE_DL_ERROR__ $url $dest"; exit 2 }
  }
  if (-not (Test-Path $part)) { Write-Output "__BT_HOLE_DL_ERROR__ $url $dest"; exit 2 }
  Move-Item -Force $part $dest
}
Write-Output "__BT_HOLE_DL_DONE__ $dest"
Write-Output "__BT_HOLE_ROLE_START__"
${roleCmd} 2>&1
`;
}

function waitForPort(host: string, port: number, timeoutMs: number): Promise<void> {
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const tryOnce = (): void => {
      const sock = net.connect({ host, port });
      const done = (ok: boolean): void => {
        sock.removeAllListeners();
        sock.destroy();
        if (ok) resolve();
        else if (Date.now() - started >= timeoutMs) reject(new Error(`端口 ${host}:${port} 未监听`));
        else setTimeout(tryOnce, 300);
      };
      sock.setTimeout(800);
      sock.once('connect', () => done(true));
      sock.once('timeout', () => done(false));
      sock.once('error', () => done(false));
    };
    tryOnce();
  });
}

function probeConnect(host: string, port: number): Promise<number> {
  const started = process.hrtime.bigint();
  return new Promise((resolve, reject) => {
    const sock = net.connect({ host, port });
    sock.setTimeout(2500);
    sock.once('connect', () => {
      const ms = Number(process.hrtime.bigint() - started) / 1e6;
      sock.destroy();
      resolve(ms);
    });
    sock.once('timeout', () => { sock.destroy(); reject(new Error('连接超时')); });
    sock.once('error', (e) => { sock.destroy(); reject(e); });
  });
}

function isPortFree(bindAddr: string, port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.once('error', () => resolve(false));
    srv.listen({ host: bindAddr, port }, () => {
      srv.close(() => resolve(true));
    });
  });
}

async function runStart(rt: Runtime): Promise<void> {
  const record = rt.record;
  const sat = satInfo(record.satelliteId);
  if (!sat) throw new Error('信标不存在');
  if (!sat.connected) throw new Error('信标不在线');
  const roles = rolesOf(record);
  const srvAsset = serverAsset();
  const beacon = beaconAsset(sat.os, sat.arch);
  if (!srvAsset) throw new Error(`不支持服务端平台 ${process.platform}/${process.arch}`);
  if (!beacon) throw new Error(`不支持信标平台 ${sat.os}/${sat.arch}`);
  if (record.targetAddr === '0.0.0.0') throw new Error('目标地址不能是 0.0.0.0');
  if (roles.sourceRole === 'local') {
    if (!(await isPortFree(record.bindAddr, record.bindPort))) {
      throw new Error(`服务端 ${record.bindAddr}:${record.bindPort} 已被占用`);
    }
  }

  const serverUrl = `${DOWNLOAD_BASE}/${srvAsset.asset}`;
  const serverDest = path.join(BIN_DIR, `cloudflared${srvAsset.exe}`);
  const beaconUrl = `${DOWNLOAD_BASE}/${beacon.asset}`;
  const beaconExe = beacon.exe;
  const beaconDest = `信标 bin/cloudflared${beaconExe}（与 bt_agent 同目录）`;
  rt.serverDownload = emptyDownload(serverUrl, serverDest);
  rt.beaconDownload = emptyDownload(beaconUrl, beaconDest);
  rt.serverCommand = serverInstallCommand(serverUrl, serverDest);
  rt.beaconCommand = '';
  rt.phase = 'downloading';
  rt.error = null;
  rt.step = 'server';
  rt.serverReady = false;
  rt.beaconReady = false;
  addLog(
    rt,
    `开始打洞：${roles.sourceRole === 'local' ? '本机' : '信标'} ${record.bindAddr}:${record.bindPort} → ` +
      `${roles.targetRole === 'local' ? '本机' : '信标'} ${record.targetAddr}:${record.targetPort}`,
  );

  // 1. 服务端准备：只检查，不自动下载。
  const serverReady = fs.existsSync(serverDest) && fs.statSync(serverDest).size > 0;
  if (!serverReady) {
    rt.phase = 'error';
    rt.error = '服务端缺少 cloudflared，请按提示安装后重试';
    rt.serverDownload.status = 'error';
    rt.serverDownload.error = '未安装';
    addLog(rt, rt.error);
    return;
  }
  rt.serverReady = true;
  rt.serverDownload.status = 'exists';
  rt.serverDownload.percent = 100;
  rt.serverDownload.downloaded = fs.statSync(serverDest).size;
  rt.serverDownload.total = rt.serverDownload.downloaded;

  // 2. 信标端准备：通过已有 shell 检查目标 bin 下是否存在。
  rt.step = 'beacon';
  rt.phase = 'downloading';
  const beaconCheck = await checkBeaconFile(rt, beacon.asset, sat.os);
  if (rt.stopped) return;
  if (!beaconCheck.dest) {
    rt.phase = 'error';
    rt.error = '信标上找不到 bt_agent，无法确定 cloudflared 的绝对路径';
    rt.beaconDownload.status = 'error';
    rt.beaconDownload.error = '找不到 bt_agent';
    addLog(rt, rt.error);
    return;
  }
  rt.beaconCommand = beaconInstallCommand(beaconUrl, sat.os, beaconCheck.dest);
  rt.beaconDownload.dest = beaconCheck.dest;
  if (!beaconCheck.ready) {
    rt.phase = 'error';
    rt.error = '信标端缺少 cloudflared，请按提示安装后重试';
    rt.beaconDownload.status = 'error';
    rt.beaconDownload.error = '未安装';
    addLog(rt, rt.error);
    return;
  }
  rt.beaconReady = true;
  rt.beaconDownload.status = 'exists';
  rt.beaconDownload.percent = 100;
  rt.step = 'punch';
  rt.phase = 'tunnel';

  // 打开一个信标 shell，先下载 cloudflared，再执行 tunnel 或 access。
  const openBeaconRole = (
    role: 'tunnel' | 'access',
    waitForUrl: boolean,
  ): {
    shell: ShellStreamHandle;
    download: Promise<void>;
    url: Promise<string>;
    roleStarted: Promise<void>;
  } => {
    let shell: ShellStreamHandle;
    try {
      shell = openShellStream(record.satelliteId, 150, 40, `hole-${record.id}`);
    } catch (e) {
      throw new Error(`无法打开信标 shell：${e instanceof Error ? e.message : String(e)}`);
    }
    rt.shell = shell;
    let downloadResolve: (() => void) | null = null;
    let downloadReject: ((e: Error) => void) | null = null;
    const download = new Promise<void>((resolve, reject) => {
      downloadResolve = resolve;
      downloadReject = reject;
    });
    let urlResolve: ((v: string) => void) | null = null;
    let urlReject: ((e: Error) => void) | null = null;
    const url = new Promise<string>((resolve, reject) => {
      urlResolve = resolve;
      urlReject = reject;
    });
    let roleResolve: (() => void) | null = null;
    const roleStarted = new Promise<void>((resolve) => {
      roleResolve = resolve;
    });
    const timer = setTimeout(() => {
      const err = new Error('等待信标 cloudflared 就绪超时');
      downloadReject?.(err);
      if (waitForUrl) urlReject?.(err);
    }, 300_000);
    let beaconText = '';
    let sawDone = false;
    shell.onData((chunk) => {
      const text = chunk.toString('utf8');
      addLog(rt, text);
      beaconText = (beaconText + text).slice(-65536);
      const m = beaconText.match(URL_RE);
      if (m && waitForUrl && !rt.hostname) {
        rt.hostname = m[1];
        addLog(rt, `收到 quick tunnel 域名：${rt.hostname}`);
        urlResolve?.(rt.hostname);
      }
      const pct = [...text.matchAll(/(\d{1,3}(?:\.\d+)?)\s*%/g)].map((x) => Number(x[1])).pop();
      if (pct !== undefined && rt.beaconDownload.status === 'downloading') {
        rt.beaconDownload.percent = Math.min(100, pct);
      }
      if (beaconText.includes('__BT_HOLE_NO_DOWNLOADER__')) {
        rt.beaconDownload.status = 'error';
        rt.beaconDownload.error = '信标没有 curl/wget，请手动下载';
        const err = new Error(rt.beaconDownload.error);
        downloadReject?.(err);
        if (waitForUrl) urlReject?.(err);
      }
      if (beaconText.includes('__BT_HOLE_DL_ERROR__')) {
        rt.beaconDownload.status = 'error';
        rt.beaconDownload.error = '信标下载失败';
        const err = new Error(rt.beaconDownload.error);
        downloadReject?.(err);
        if (waitForUrl) urlReject?.(err);
      }
      if (beaconText.includes('__BT_HOLE_DL_DONE__')) {
        sawDone = true;
        rt.beaconDownload.status = 'done';
        rt.beaconDownload.percent = 100;
        downloadResolve?.();
      }
      if (beaconText.includes('__BT_HOLE_ROLE_START__')) {
        roleResolve?.();
      }
      const pidMatch = beaconText.match(/__BT_HOLE_PID__[ \t]+(\d+)/);
      if (pidMatch && rt.beaconPid === null) {
        rt.beaconPid = Number(pidMatch[1]);
        addLog(rt, `信标 cloudflared PID：${rt.beaconPid}`);
      }
    });
    shell.onError((message) => {
      addLog(rt, `信标 shell 错误：${message}`);
      if (rt.stopped) {
        downloadResolve?.();
        urlResolve?.('');
        roleResolve?.();
        return;
      }
      const err = new Error(`信标 shell 错误：${message}`);
      downloadReject?.(err);
      if (waitForUrl) urlReject?.(err);
    });
    shell.onExit(() => {
      clearTimeout(timer);
      addLog(rt, '信标 shell 已退出');
      if (rt.stopped) {
        // 主动停止时让等待中的 Promise 正常结束，runStart 随后检查 stopped 返回；
        // 不能 reject 未 await 的 url（源端 access 模式不需要 URL），否则会变成
        // unhandledRejection 直接打挂进程。
        downloadResolve?.();
        urlResolve?.('');
        roleResolve?.();
        return;
      }
      if (rt.phase !== 'running' && rt.phase !== 'stopped') {
        const err = new Error('信标 cloudflared 已退出');
        downloadReject?.(err);
        if (waitForUrl) urlReject?.(err);
      }
    });

    rt.beaconDownload.status = 'downloading';
    rt.beaconDownload.url = beaconUrl;
    rt.beaconDownload.dest = beaconDest;
    const hostname = rt.hostname ?? '';
    if (sat.os === 'windows') {
      const ps = beaconPowerShellScript(beacon.asset, record.id, role, record, hostname);
      const encoded = Buffer.from(ps, 'utf16le').toString('base64');
      shell.write(
        Buffer.from(`powershell -NoProfile -ExecutionPolicy Bypass -EncodedCommand ${encoded}\r\n`, 'utf8'),
      );
    } else {
      const roleArgs =
        role === 'tunnel'
          ? `tunnel --protocol http2 --no-autoupdate --url "tcp://${record.targetAddr}:${record.targetPort}"`
          : `access tcp --hostname "${hostname}" "${record.bindAddr}:${record.bindPort}"`;
      const roleCommand =
        `BT_HOLE_ID='${record.id}' "$DEST" ${roleArgs} 2>&1 &\n` +
        `CPID=$!\n` +
        `echo "$CPID" > "$HOME/.cache/beacon-cloudflared/hole-${record.id}.pid"\n` +
        `M='__BT_HOLE_'; echo "\${M}PID__ $CPID"\n` +
        `wait "$CPID"`;
      // 关掉 PTY 回显，避免脚本源码混进日志；标记本身也做了变量拆分兜底。
      shell.write(Buffer.from('stty -echo 2>/dev/null\n', 'utf8'));
      setTimeout(() => {
        shell.write(Buffer.from(beaconShellScript(beacon.asset, record.id, roleCommand) + '\n', 'utf8'));
      }, 200);
    }
    addLog(rt, `信标下载地址：${beaconUrl}`);
    addLog(rt, `信标下载位置：${beaconDest}`);
    void download.then(() => {
      if (sawDone) downloadResolve?.();
    });
    return { shell, download, url, roleStarted };
  };

  const startServerTunnel = (): Promise<string> =>
    new Promise<string>((resolve, reject) => {
      const child = spawn(
        serverDest,
        [
          'tunnel',
          '--protocol',
          'http2',
          '--no-autoupdate',
          '--url',
          `tcp://${record.targetAddr}:${record.targetPort}`,
        ],
        { stdio: ['ignore', 'pipe', 'pipe'] },
      );
      rt.serverTunnel = child;
      let text = '';
      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          reject(new Error('等待服务端 quick tunnel 域名超时'));
        }
      }, 180_000);
      const onData = (d: Buffer): void => {
        const t = d.toString('utf8');
        addLog(rt, t);
        text = (text + t).slice(-65536);
        const m = text.match(URL_RE);
        if (m && !settled) {
          settled = true;
          clearTimeout(timer);
          rt.hostname = m[1];
          addLog(rt, `收到 quick tunnel 域名：${rt.hostname}`);
          resolve(m[1]);
        }
      };
      child.stdout?.on('data', onData);
      child.stderr?.on('data', onData);
      child.once('exit', (code) => {
        clearTimeout(timer);
        addLog(rt, `服务端 cloudflared tunnel 退出（code=${code ?? '?'}）`);
        if (!settled) {
          settled = true;
          reject(new Error(`服务端 cloudflared tunnel 退出（code=${code ?? '?'}）`));
        } else if (rt.phase === 'running' || rt.phase === 'access' || rt.phase === 'testing') {
          rt.phase = 'error';
          rt.error = `cloudflared tunnel 退出（code=${code ?? '?'}）`;
        }
      });
    });

  const startServerAccess = async (hostname: string): Promise<void> => {
    const host = record.bindAddr === '0.0.0.0' ? '0.0.0.0' : '127.0.0.1';
    addLog(rt, `启动服务端 cloudflared access：${hostname} → ${host}:${record.bindPort}`);
    const child = spawn(
      serverDest,
      ['access', 'tcp', '--hostname', hostname, `${host}:${record.bindPort}`],
      { stdio: ['ignore', 'pipe', 'pipe'] },
    );
    rt.access = child;
    child.stdout?.on('data', (d) => addLog(rt, d.toString('utf8')));
    child.stderr?.on('data', (d) => addLog(rt, d.toString('utf8')));
    child.once('exit', (code) => {
      addLog(rt, `服务端 cloudflared access 退出（code=${code ?? '?'}）`);
      if (rt.phase === 'running' || rt.phase === 'access' || rt.phase === 'testing') {
        rt.phase = 'error';
        rt.error = `cloudflared access 退出（code=${code ?? '?'}）`;
      }
    });
    await waitForPort(host === '0.0.0.0' ? '127.0.0.1' : host, record.bindPort, 30_000);
  };

  if (roles.targetRole === 'beacon') {
    // 本机 → 信标：信标 tunnel 到目标地址；本机 access 监听。
    const role = openBeaconRole('tunnel', true);
    const results = await Promise.allSettled([role.download, role.url]);
    if (rt.stopped) return;
    const failed = results.find((r) => r.status === 'rejected') as PromiseRejectedResult | undefined;
    if (failed) {
      const reason = failed.reason instanceof Error ? failed.reason.message : String(failed.reason);
      throw new Error(reason);
    }
    if (!rt.hostname) throw new Error('没有解析到 quick tunnel 域名');
    await startServerAccess(rt.hostname);
    rt.phase = 'testing';
    rt.step = 'verify';
    await probeConnect(record.bindAddr === '0.0.0.0' ? '127.0.0.1' : record.bindAddr, record.bindPort);
    addLog(rt, '本机 access 已监听，打洞链路测试通过');
  } else {
    // 信标 → 本机：本机 tunnel 到目标地址；信标 access 监听。
    if (rt.stopped) return;
    rt.phase = 'tunnel';
    const hostname = await startServerTunnel();
    if (rt.stopped) return;
    rt.hostname = hostname;
    rt.phase = 'access';
    const role = openBeaconRole('access', false);
    const results = await Promise.allSettled([role.download, role.roleStarted]);
    if (rt.stopped) return;
    const failed = results.find((r) => r.status === 'rejected') as PromiseRejectedResult | undefined;
    if (failed) {
      const reason = failed.reason instanceof Error ? failed.reason.message : String(failed.reason);
      throw new Error(reason);
    }
    await new Promise((r) => setTimeout(r, 1200));
    if (rt.stopped) return;
    rt.phase = 'testing';
    rt.step = 'verify';
    if (record.bindAddr === '0.0.0.0' && sat.lan_ip) {
      try {
        await probeConnect(sat.lan_ip, record.bindPort);
        addLog(rt, `信标 access 已在 ${sat.lan_ip}:${record.bindPort} 监听，链路测试通过`);
      } catch {
        addLog(rt, '信标 access 已启动；服务端无法直接访问信标局域网地址，请在信标端验证');
      }
    } else {
      addLog(rt, `信标 access 已启动，请在信标本机测试 127.0.0.1:${record.bindPort}`);
    }
  }

  rt.phase = 'running';
  rt.step = 'done';
  rt.error = null;
  addLog(rt, '打洞已就绪');
}

async function runServerCommand(rt: Runtime, command: string, dest: string): Promise<void> {
  rt.serverDownload.status = 'downloading';
  rt.serverDownload.error = null;
  addLog(rt, `服务端执行安装命令：${command}`);
  await new Promise<void>((resolve, reject) => {
    const shell = process.platform === 'win32' ? 'cmd.exe' : 'bash';
    const args = process.platform === 'win32' ? ['/d', '/s', '/c', command] : ['-lc', command];
    const child = spawn(shell, args, { cwd: BIN_DIR, stdio: ['ignore', 'pipe', 'pipe'] });
    let settled = false;
    const finish = (ok: boolean, why?: string): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (!ok) {
        try { child.kill('SIGTERM'); } catch { /* ignore */ }
        reject(new Error(why ?? '安装命令失败'));
      } else {
        resolve();
      }
    };
    const timer = setTimeout(() => finish(false, '安装命令超时'), 300_000);
    const onData = (d: Buffer): void => {
      const t = d.toString('utf8');
      addLog(rt, t);
      const pct = [...t.matchAll(/(\d{1,3}(?:\.\d+)?)\s*%/g)].map((x) => Number(x[1])).pop();
      if (pct !== undefined) rt.serverDownload.percent = Math.min(100, pct);
    };
    child.stdout?.on('data', onData);
    child.stderr?.on('data', onData);
    child.once('error', (e) => finish(false, e.message));
    child.once('exit', (code) => {
      if (code !== 0) {
        finish(false, `安装命令退出码 ${code ?? '?'}`);
        return;
      }
      try {
        const st = fs.statSync(dest);
        if (!st.isFile() || st.size <= 0) {
          finish(false, `命令执行完成，但 ${dest} 不存在或为空`);
          return;
        }
        fs.chmodSync(dest, 0o755);
      } catch {
        finish(false, `命令执行完成，但 ${dest} 不存在`);
        return;
      }
      finish(true);
    });
  });
}

async function runBeaconCommand(rt: Runtime, os: string, command: string): Promise<void> {
  const record = rt.record;
  let shell: ShellStreamHandle;
  try {
    shell = openShellStream(record.satelliteId, 150, 40, `hole-cmd-${record.id}`);
  } catch (e) {
    throw new Error(`无法打开信标 shell：${e instanceof Error ? e.message : String(e)}`);
  }
  rt.shell = shell;
  rt.beaconDownload.status = 'downloading';
  addLog(rt, `信标执行安装命令：${command}`);
  await new Promise<void>((resolve, reject) => {
    let text = '';
    let settled = false;
    const finish = (ok: boolean, why?: string): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { shell.close(); } catch { /* ignore */ }
      if (ok) resolve();
      else reject(new Error(why ?? '安装命令失败'));
    };
    const timer = setTimeout(() => finish(false, '安装命令超时'), 300_000);
    shell.onData((chunk) => {
      const t = chunk.toString('utf8');
      addLog(rt, t);
      text = (text + t).slice(-65536);
      const pct = [...t.matchAll(/(\d{1,3}(?:\.\d+)?)\s*%/g)].map((x) => Number(x[1])).pop();
      if (pct !== undefined) rt.beaconDownload.percent = Math.min(100, pct);
      if (text.includes('__BT_HOLE_CMD_DONE__')) finish(true);
    });
    shell.onError((m) => finish(false, m));
    shell.onExit(() => finish(false, '安装命令执行后 shell 已退出'));
    if (os === 'windows') {
      shell.write(Buffer.from(`${command}\r\nset M=__BT_HOLE_\r\necho %M%CMD_DONE__\r\n`, 'utf8'));
    } else {
      shell.write(Buffer.from('stty -echo 2>/dev/null\n', 'utf8'));
      setTimeout(() => {
        shell.write(
          Buffer.from(`${command}\nM='__BT_HOLE_'; echo "\${M}CMD_DONE__"\n`, 'utf8'),
        );
      }, 150);
    }
  });
  rt.shell = null;
}

export async function downloadHoleServer(id: string, command?: string): Promise<BeaconHoleView> {
  const record = holes.find((h) => h.id === id);
  if (!record) throw new Error('打洞记录不存在');
  const rt = runtimeFor(record);
  const asset = serverAsset();
  if (!asset) throw new Error(`不支持服务端平台 ${process.platform}/${process.arch}`);
  const url = `${DOWNLOAD_BASE}/${asset.asset}`;
  const dest = path.join(BIN_DIR, `cloudflared${asset.exe}`);
  rt.serverCommand = serverInstallCommand(url, dest);
  rt.serverDownload = emptyDownload(url, dest);
  rt.serverReady = false;
  rt.phase = 'downloading';
  rt.step = 'server';
  try {
    const edited = String(command ?? '').trim();
    if (edited && edited !== rt.serverCommand.trim()) {
      await runServerCommand(rt, edited, dest);
    } else {
      await downloadServer(rt, url, dest);
    }
  } catch (e) {
    if (!rt.stopped) {
      rt.phase = 'error';
      rt.step = 'server';
      rt.serverReady = false;
      rt.serverDownload.status = 'error';
      rt.serverDownload.error = e instanceof Error ? e.message : '下载失败';
      rt.error = `服务端 cloudflared 下载失败：${rt.serverDownload.error}`;
      addLog(rt, rt.error);
    }
    throw e;
  }
  rt.serverReady = true;
  rt.serverDownload.status = 'exists';
  rt.phase = 'error';
  rt.error = '服务端 cloudflared 已安装，请继续';
  return viewOf(record);
}

export async function downloadHoleBeacon(id: string, command?: string): Promise<BeaconHoleView> {
  const record = holes.find((h) => h.id === id);
  if (!record) throw new Error('打洞记录不存在');
  const sat = satInfo(record.satelliteId);
  if (!sat) throw new Error('信标不存在');
  if (!sat.connected) throw new Error('信标不在线');
  const asset = beaconAsset(sat.os, sat.arch);
  if (!asset) throw new Error(`不支持信标平台 ${sat.os}/${sat.arch}`);
  const rt = runtimeFor(record);
  const url = `${DOWNLOAD_BASE}/${asset.asset}`;
  const initial = await checkBeaconFile(rt, asset.asset, sat.os);
  if (!initial.dest) throw new Error('信标上找不到 bt_agent，无法确定 cloudflared 的绝对路径');
  rt.beaconCommand = beaconInstallCommand(url, sat.os, initial.dest);
  rt.beaconDownload = emptyDownload(url, initial.dest);
  rt.beaconReady = false;
  rt.phase = 'downloading';
  rt.step = 'beacon';
  if (initial.ready) {
    rt.beaconReady = true;
    rt.beaconDownload.status = 'exists';
    rt.beaconDownload.percent = 100;
    rt.phase = 'error';
    rt.error = '信标 cloudflared 已安装，请继续';
    return viewOf(record);
  }

  const edited = String(command ?? '').trim();
  if (edited && edited !== rt.beaconCommand.trim()) {
    try {
      await runBeaconCommand(rt, sat.os, edited);
      const check = await checkBeaconFile(rt, asset.asset, sat.os);
      if (!check.ready) throw new Error('命令执行完成，但信标 bin 下没有找到 cloudflared');
    } catch (e) {
      if (!rt.stopped) {
        rt.phase = 'error';
        rt.step = 'beacon';
        rt.beaconDownload.status = 'error';
        rt.beaconDownload.error = e instanceof Error ? e.message : '安装命令失败';
        rt.error = `信标 cloudflared 安装失败：${rt.beaconDownload.error}`;
        addLog(rt, rt.error);
      }
      throw e;
    }
    rt.beaconReady = true;
    rt.beaconDownload.status = 'exists';
    rt.beaconDownload.percent = 100;
    rt.phase = 'error';
    rt.error = '信标 cloudflared 已安装，请继续';
    return viewOf(record);
  }

  let shell: ShellStreamHandle;
  try {
    shell = openShellStream(record.satelliteId, 150, 40, `hole-dl-${record.id}`);
  } catch (e) {
    rt.phase = 'error';
    rt.step = 'beacon';
    rt.error = `无法打开信标 shell：${e instanceof Error ? e.message : String(e)}`;
    throw new Error(rt.error);
  }
  rt.shell = shell;
  rt.beaconDownload.status = 'downloading';
  let result = false;
  try {
    result = await new Promise<boolean>((resolve, reject) => {
    let text = '';
    let settled = false;
    const finish = (ok: boolean, why?: string): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { shell.close(); } catch { /* ignore */ }
      if (ok) resolve(true);
      else reject(new Error(why ?? '信标 cloudflared 下载失败'));
    };
    const timer = setTimeout(() => finish(false, '信标 cloudflared 下载超时'), 300_000);
    shell.onData((chunk) => {
      const t = chunk.toString('utf8');
      addLog(rt, t);
      text = (text + t).slice(-65536);
      const pct = [...t.matchAll(/(\d{1,3}(?:\.\d+)?)\s*%/g)].map((x) => Number(x[1])).pop();
      if (pct !== undefined) rt.beaconDownload.percent = Math.min(100, pct);
      if (text.includes('__BT_HOLE_NO_DOWNLOADER__')) finish(false, '信标没有 curl/wget');
      else if (text.includes('__BT_HOLE_DL_ERROR__')) finish(false, '信标下载失败');
      else if (text.includes('__BT_HOLE_DL_DONE__')) finish(true);
    });
    shell.onError((m) => finish(false, m));
    shell.onExit(() => finish(false, '信标 shell 已退出'));
    const roleCommand = 'echo "__BT_HOLE_PREPARE_DONE__"; exit 0';
    if (sat.os === 'windows') {
      const ps = beaconPowerShellScript(asset.asset, record.id, 'prepare', record, '');
      const enc = Buffer.from(ps, 'utf16le').toString('base64');
      shell.write(Buffer.from(`powershell -NoProfile -ExecutionPolicy Bypass -EncodedCommand ${enc}\r\n`, 'utf8'));
    } else {
      shell.write(Buffer.from('stty -echo 2>/dev/null\n', 'utf8'));
      setTimeout(() => shell.write(Buffer.from(beaconShellScript(asset.asset, record.id, roleCommand) + '\n', 'utf8')), 150);
    }
    });
  } catch (e) {
    rt.shell = null;
    if (!rt.stopped) {
      rt.phase = 'error';
      rt.step = 'beacon';
      rt.beaconReady = false;
      rt.beaconDownload.status = 'error';
      rt.beaconDownload.error = e instanceof Error ? e.message : '下载失败';
      rt.error = `信标 cloudflared 下载失败：${rt.beaconDownload.error}`;
      addLog(rt, rt.error);
    }
    throw e;
  }
  rt.shell = null;
  if (!result) throw new Error('信标 cloudflared 下载失败');
  rt.beaconReady = true;
  rt.beaconDownload.status = 'exists';
  rt.beaconDownload.percent = 100;
  rt.phase = 'error';
  rt.error = '信标 cloudflared 已安装，请继续';
  return viewOf(record);
}

export function startBeaconHole(id: string): { ok: boolean; error?: string; hole?: BeaconHoleView } {
  const record = holes.find((h) => h.id === id);
  if (!record) return { ok: false, error: '打洞记录不存在' };
  const rt = runtimeFor(record);
  if (rt.phase === 'downloading' || rt.phase === 'tunnel' || rt.phase === 'access' || rt.phase === 'testing' || rt.phase === 'running') {
    return { ok: false, error: '打洞正在运行' };
  }
  rt.stopped = false;
  rt.error = null;
  rt.hostname = null;
  rt.speed = null;
  rt.logs = [];
  rt.phase = 'downloading';
  rt.step = 'server';
  rt.serverReady = false;
  rt.beaconReady = false;
  rt.startPromise = runStart(rt).catch((e) => {
    if (rt.stopped) return;
    rt.phase = 'error';
    rt.error = e instanceof Error ? e.message : String(e);
    addLog(rt, `打洞失败：${rt.error}`);
    if (rt.access) {
      try { rt.access.kill('SIGTERM'); } catch { /* ignore */ }
      rt.access = null;
    }
    if (rt.serverTunnel) {
      try { rt.serverTunnel.kill('SIGTERM'); } catch { /* ignore */ }
      rt.serverTunnel = null;
    }
    if (rt.shell) {
      try { rt.shell.close(); } catch { /* ignore */ }
      rt.shell = null;
    }
  });
  return { ok: true, hole: viewOf(record) };
}

export async function speedBeaconHole(id: string): Promise<HoleSpeed> {
  const record = holes.find((h) => h.id === id);
  if (!record) throw new Error('打洞记录不存在');
  const rt = runtimeFor(record);
  if (rt.phase !== 'running') throw new Error('打洞尚未运行');
  const roles = rolesOf(record);
  let host: string = record.bindAddr === '0.0.0.0' ? '127.0.0.1' : record.bindAddr;
  if (roles.sourceRole === 'beacon') {
    if (record.bindAddr !== '0.0.0.0') throw new Error('信标只监听 127.0.0.1，请在信标上测试');
    const sat = satInfo(record.satelliteId);
    if (!sat?.lan_ip) throw new Error('信标没有上报局域网 IP，无法从服务端测速');
    host = sat.lan_ip;
  }
  const samples: number[] = [];
  for (let i = 0; i < 6; i++) samples.push(await probeConnect(host, record.bindPort));
  const sorted = [...samples].sort((a, b) => a - b);
  const speed = {
    samples: samples.length,
    avg_ms: samples.reduce((a, b) => a + b, 0) / samples.length,
    min_ms: sorted[0],
    max_ms: sorted[sorted.length - 1],
  };
  rt.speed = speed;
  addLog(rt, `测速：平均 ${speed.avg_ms.toFixed(0)} ms，最小 ${speed.min_ms.toFixed(0)} ms，最大 ${speed.max_ms.toFixed(0)} ms`);
  return speed;
}

// 进程退出时尽量收尾，避免留下 cloudflared access。
process.once('exit', () => {
  for (const rt of runtimes.values()) {
    try { rt.shell?.close(); } catch { /* ignore */ }
    try { rt.access?.kill('SIGTERM'); } catch { /* ignore */ }
  }
});
