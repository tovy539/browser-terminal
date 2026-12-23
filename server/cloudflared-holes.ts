/**
 * 端口映射的 cloudflared 打洞引擎。
 *
 * 源端 = access 监听端；目标端 = 服务提供端。
 * 两端都可以是本机或信标，因此支持信标 ↔ 信标。
 *
 * 该模块不负责持久化：port-mappings.ts 持有映射记录，通过 spec 调用这里。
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
const BIN_DIR = path.join(rootDir, 'bin');
const DOWNLOAD_BASE = 'https://github.com/cloudflare/cloudflared/releases/latest/download';
const URL_RE = /https:\/\/([a-z0-9-]+\.trycloudflare\.com)/i;
const PID_RE = /__BT_HOLE_PID__[ \t]+(\d+)/;
const SIDE_TIMEOUT = 300_000;

export type HoleDeviceRef =
  | { kind: 'local' }
  | { kind: 'beacon'; satelliteId: string };

export interface CloudflaredHoleSpec {
  id: string;
  name: string;
  source: HoleDeviceRef;
  bindAddr: string;
  bindPort: number;
  target: HoleDeviceRef;
  targetAddr: string;
  targetPort: number;
}

export type CloudflaredHolePhase =
  | 'stopped'
  | 'downloading'
  | 'tunnel'
  | 'access'
  | 'testing'
  | 'running'
  | 'error';

export type CloudflaredHoleStep = 'target' | 'source' | 'punch' | 'verify' | 'done';
export type HoleSide = 'target' | 'source';

export interface HoleDownloadView {
  url: string;
  dest: string;
  status: 'pending' | 'downloading' | 'done' | 'exists' | 'error';
  downloaded: number;
  total: number;
  percent: number;
  error: string | null;
}

export interface CloudflaredHoleView {
  mapping_id: string;
  phase: CloudflaredHolePhase;
  step: CloudflaredHoleStep;
  active: boolean;
  error: string | null;
  hostname: string | null;
  source_name: string;
  target_name: string;
  source_ready: boolean;
  target_ready: boolean;
  source_command: string;
  target_command: string;
  source_download: HoleDownloadView;
  target_download: HoleDownloadView;
  logs: string[];
}

interface SideRuntime {
  shell: ShellStreamHandle | null;
  pid: number | null;
  child: ChildProcess | null;
  ready: boolean;
  command: string;
  dest: string;
  download: HoleDownloadView;
}

interface Runtime {
  spec: CloudflaredHoleSpec;
  phase: CloudflaredHolePhase;
  step: CloudflaredHoleStep;
  error: string | null;
  hostname: string | null;
  logs: string[];
  stopped: boolean;
  startPromise: Promise<void> | null;
  target: SideRuntime;
  source: SideRuntime;
}

const runtimes = new Map<string, Runtime>();

function emptyDownload(url = '', dest = ''): HoleDownloadView {
  return { url, dest, status: 'pending', downloaded: 0, total: 0, percent: 0, error: null };
}

function sideRuntime(): SideRuntime {
  return {
    shell: null,
    pid: null,
    child: null,
    ready: false,
    command: '',
    dest: '',
    download: emptyDownload(),
  };
}

function runtimeFor(spec: CloudflaredHoleSpec): Runtime {
  let rt = runtimes.get(spec.id);
  if (!rt) {
    rt = {
      spec,
      phase: 'stopped',
      step: 'target',
      error: null,
      hostname: null,
      logs: [],
      stopped: false,
      startPromise: null,
      target: sideRuntime(),
      source: sideRuntime(),
    };
    runtimes.set(spec.id, rt);
  } else {
    rt.spec = spec;
  }
  return rt;
}

function addLog(rt: Runtime, text: string): void {
  const clean = text.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '');
  for (const line of clean.split(/\r?\n/)) {
    if (!line.trim()) continue;
    rt.logs.push(line);
  }
  if (rt.logs.length > 600) rt.logs.splice(0, rt.logs.length - 600);
}

function deviceName(dev: HoleDeviceRef): string {
  if (dev.kind === 'local') return '本机';
  return listSatellites().find((s) => s.id === dev.satelliteId)?.name ?? '信标已删除';
}

function localServerAsset(): { asset: string; exe: string } | null {
  const platform = process.platform === 'win32' ? 'windows' : process.platform === 'linux' ? 'linux' : '';
  const arch = process.arch === 'x64' ? 'amd64' : process.arch === 'arm64' ? 'arm64' : process.arch === 'arm' ? 'arm' : '';
  if (!platform || !arch) return null;
  const exe = platform === 'windows' ? '.exe' : '';
  return { asset: `cloudflared-${platform}-${arch}${exe}`, exe };
}

function satelliteAsset(id: string): { asset: string; exe: string; os: string } | null {
  const sat = listSatellites().find((s) => s.id === id);
  if (!sat) return null;
  const platform = sat.os === 'linux' ? 'linux' : sat.os === 'windows' ? 'windows' : '';
  const arch = sat.arch === 'amd64' ? 'amd64' : sat.arch === 'arm64' ? 'arm64' : sat.arch === 'armv7' ? 'arm' : '';
  if (!platform || !arch) return null;
  const exe = platform === 'windows' ? '.exe' : '';
  return { asset: `cloudflared-${platform}-${arch}${exe}`, exe, os: platform };
}

function localDestination(asset: { exe: string }): string {
  return path.join(BIN_DIR, `cloudflared${asset.exe}`);
}

function serverCommand(url: string, dest: string): string {
  if (process.platform === 'win32') return `curl.exe -L --fail -o "${dest}" "${url}"`;
  return `curl -L --fail -o '${quote(dest)}' '${url}' && chmod +x '${quote(dest)}'`;
}

function quote(s: string): string {
  return s.replace(/'/g, `'\\''`);
}

function beaconCommand(url: string, os: string, dest: string): string {
  if (os === 'windows') return `curl.exe -L --fail -o "${dest}" "${url}"`;
  return `curl -L --fail -o '${quote(dest)}' '${url}' && chmod +x '${quote(dest)}'`;
}

function active(rt: Runtime): boolean {
  return rt.phase === 'downloading' || rt.phase === 'tunnel' || rt.phase === 'access' || rt.phase === 'testing' || rt.phase === 'running';
}

export function cloudflaredHoleView(spec: CloudflaredHoleSpec): CloudflaredHoleView {
  const rt = runtimeFor(spec);
  return {
    mapping_id: spec.id,
    phase: rt.phase,
    step: rt.step,
    active: active(rt),
    error: rt.error,
    hostname: rt.hostname,
    source_name: deviceName(spec.source),
    target_name: deviceName(spec.target),
    source_ready: rt.source.ready,
    target_ready: rt.target.ready,
    source_command: rt.source.command,
    target_command: rt.target.command,
    source_download: { ...rt.source.download },
    target_download: { ...rt.target.download },
    logs: rt.logs.slice(-200),
  };
}

export function isCloudflaredHoleActive(id: string): boolean {
  const rt = runtimes.get(id);
  return rt ? active(rt) : false;
}

function specError(spec: CloudflaredHoleSpec): string | null {
  const src = spec.source;
  const tgt = spec.target;
  if (src.kind === 'local' && tgt.kind === 'local') {
    return '打洞模式至少需要一端是信标；本机到本机请用直接映射';
  }
  if (src.kind === 'beacon' && tgt.kind === 'beacon' && src.satelliteId === tgt.satelliteId) {
    return '打洞模式的源和目标不能是同一台信标';
  }
  if (src.kind === 'beacon' && !listSatellites().some((s) => s.id === src.satelliteId)) {
    return '源信标不存在，可能已解绑';
  }
  if (tgt.kind === 'beacon' && !listSatellites().some((s) => s.id === tgt.satelliteId)) {
    return '目标信标不存在，可能已解绑';
  }
  return null;
}

interface BeaconCheck {
  ready: boolean;
  dest: string;
}

function beaconCheckScript(satelliteId: string, id: string): { shell: ShellStreamHandle; close: () => void; result: Promise<BeaconCheck> } {
  const sat = listSatellites().find((s) => s.id === satelliteId);
  if (!sat) throw new Error('信标不存在');
  const shell = openShellStream(satelliteId, 120, 30, `hole-check-${id}`);
  let text = '';
  let settle: ((v: BeaconCheck) => void) | null = null;
  let settled = false;
  const result = new Promise<BeaconCheck>((resolve, reject) => {
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { shell.close(); } catch { /* ignore */ }
      reject(new Error('检查信标 cloudflared 超时'));
    }, 20_000);
    const done = (v: BeaconCheck): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { shell.close(); } catch { /* ignore */ }
      resolve(v);
    };
    const parse = (): void => {
      const m = text.match(/__BT_HOLE_BEACON_(READY|MISSING)__[ \t]*([^\r\n]*)/);
      if (m) done({ ready: m[1] === 'READY', dest: m[2].trim() });
      else if (text.includes('__BT_HOLE_BEACON_NO_AGENT__')) done({ ready: false, dest: '' });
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
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        parse();
        resolve({ ready: false, dest: '' });
      }
    });
    if (sat.os === 'windows') {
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
  return { shell, close: () => { try { shell.close(); } catch { /* ignore */ } }, result };
}

function deviceUsed(spec: CloudflaredHoleSpec, side: HoleSide): HoleDeviceRef {
  return side === 'target' ? spec.target : spec.source;
}

async function prepareSide(rt: Runtime, side: HoleSide): Promise<boolean> {
  const sr = side === 'target' ? rt.target : rt.source;
  const dev = deviceUsed(rt.spec, side);
  if (dev.kind === 'local') {
    const asset = localServerAsset();
    if (!asset) throw new Error(`不支持服务端平台 ${process.platform}/${process.arch}`);
    const url = `${DOWNLOAD_BASE}/${asset.asset}`;
    const dest = localDestination(asset);
    sr.command = serverCommand(url, dest);
    sr.dest = dest;
    sr.download = emptyDownload(url, dest);
    const ok = fs.existsSync(dest) && fs.statSync(dest).size > 0;
    sr.ready = ok;
    sr.download.status = ok ? 'exists' : 'error';
    sr.download.error = ok ? null : '未安装';
    sr.download.percent = ok ? 100 : 0;
    return ok;
  }
  const asset = satelliteAsset(dev.satelliteId);
  if (!asset) throw new Error('不支持的信标平台');
  const url = `${DOWNLOAD_BASE}/${asset.asset}`;
  const check = await (async () => {
    const h = beaconCheckScript(dev.satelliteId, rt.spec.id + '-' + side);
    try { return await h.result; } finally { h.close(); }
  })();
  if (!check.dest) {
    sr.ready = false;
    sr.download = emptyDownload(url, '');
    sr.download.status = 'error';
    sr.download.error = '找不到 bt_agent';
    sr.command = '';
    return false;
  }
  sr.dest = check.dest;
  sr.command = beaconCommand(url, asset.os, check.dest);
  sr.download = emptyDownload(url, check.dest);
  sr.ready = check.ready;
  sr.download.status = check.ready ? 'exists' : 'error';
  sr.download.error = check.ready ? null : '未安装';
  sr.download.percent = check.ready ? 100 : 0;
  return check.ready;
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

async function killBeaconPid(satelliteId: string, pid: number, holeId: string): Promise<void> {
  const sat = listSatellites().find((s) => s.id === satelliteId);
  if (!sat?.connected || pid <= 0) return;
  let shell: ShellStreamHandle;
  try { shell = openShellStream(satelliteId, 100, 30, `hole-stop-${holeId}`); } catch { return; }
  await new Promise<void>((resolve) => {
    let done = false;
    const finish = (): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { shell.close(); } catch { /* ignore */ }
      resolve();
    };
    const timer = setTimeout(finish, 4000);
    shell.onData((chunk) => {
      if (chunk.toString('utf8').includes('__BT_HOLE_KILLED__')) finish();
    });
    shell.onError(finish);
    shell.onExit(finish);
    if (sat.os === 'windows') {
      const ps = `$p = Get-Process -Id ${pid} -ErrorAction SilentlyContinue
if ($p -and $p.ProcessName -like 'cloudflared*') { Stop-Process -Id ${pid} -Force }
Write-Output "__BT_HOLE_KILLED__"`;
      const enc = Buffer.from(ps, 'utf16le').toString('base64');
      const line = `powershell -NoProfile -ExecutionPolicy Bypass -EncodedCommand ${enc}\r\n`;
      setTimeout(() => { try { shell.write(Buffer.from(line, 'utf8')); } catch { /* ignore */ } }, 150);
    } else {
      const line =
        `P=${pid}; if [ -r "/proc/$P/environ" ] && grep -qa 'BT_HOLE_ID=${holeId}' "/proc/$P/environ" 2>/dev/null; then ` +
        `kill "$P" 2>/dev/null; sleep 1; kill -9 "$P" 2>/dev/null; fi; echo "__BT_HOLE_KILLED__"\n`;
      setTimeout(() => { try { shell.write(Buffer.from(line, 'utf8')); } catch { /* ignore */ } }, 150);
    }
  });
}

function beginStop(rt: Runtime): { pid: number | null; satelliteId: string | null }[] {
  rt.stopped = true;
  rt.phase = 'stopped';
  const out: { pid: number | null; satelliteId: string | null }[] = [];
  for (const side of ['target', 'source'] as const) {
    const sr = side === 'target' ? rt.target : rt.source;
    const dev = deviceUsed(rt.spec, side);
    out.push({ pid: sr.pid, satelliteId: dev.kind === 'beacon' ? dev.satelliteId : null });
    sr.pid = null;
    if (sr.shell) {
      try { sr.shell.write(Buffer.from('\x03')); } catch { /* ignore */ }
      try { sr.shell.close(); } catch { /* ignore */ }
      sr.shell = null;
    }
    terminateChild(sr.child);
    sr.child = null;
  }
  rt.error = null;
  rt.hostname = null;
  rt.startPromise = null;
  return out;
}

export function stopCloudflaredHole(id: string): Promise<void> {
  const rt = runtimes.get(id);
  if (!rt) return Promise.resolve();
  const spec = rt.spec;
  const pids = beginStop(rt);
  return Promise.all(
    pids.map((p) => (p.pid && p.satelliteId ? killBeaconPid(p.satelliteId, p.pid, id) : Promise.resolve())),
  ).then(async () => {
    // 停止过程中如果 cloudflared 刚被拉起，PID 可能没来得及记录；再按 BT_HOLE_ID 扫一遍。
    const devices = [spec.source, spec.target].filter((d): d is Extract<HoleDeviceRef, { kind: 'beacon' }> => d.kind === 'beacon');
    await Promise.all(devices.map((d) => cleanupCloudflaredMappingOnDevice(d.satelliteId, id)));
  });
}

/**
 * 清理某个信标上占用指定监听端口的 cloudflared access。
 * 只处理命令行同时包含 cloudflared 和 access 的进程；用于服务端重启后残留、
 * 或从打洞切直接映射时旧 access 还没退出的场景。
 */
export async function cleanupCloudflaredAccessListener(
  satelliteId: string,
  bindAddr: string,
  bindPort: number,
): Promise<void> {
  const sat = listSatellites().find((s) => s.id === satelliteId);
  if (!sat?.connected) return;
  let shell: ShellStreamHandle;
  try { shell = openShellStream(satelliteId, 100, 30, `hole-clean-${bindPort}`); } catch { return; }
  await new Promise<void>((resolve) => {
    let done = false;
    const finish = (): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { shell.close(); } catch { /* ignore */ }
      resolve();
    };
    const timer = setTimeout(finish, 5000);
    shell.onData((chunk) => {
      if (chunk.toString('utf8').includes('__BT_HOLE_CLEAN_DONE__')) finish();
    });
    shell.onError(finish);
    shell.onExit(finish);
    if (sat.os === 'windows') {
      const ps = `$c = Get-NetTCPConnection -LocalPort ${bindPort} -State Listen -ErrorAction SilentlyContinue
foreach ($x in $c) {
  $p = Get-Process -Id $x.OwningProcess -ErrorAction SilentlyContinue
  if ($p -and $p.ProcessName -like 'cloudflared*') { Stop-Process -Id $p.Id -Force }
}
Write-Output "__BT_HOLE_CLEAN_DONE__"`;
      const enc = Buffer.from(ps, 'utf16le').toString('base64');
      const line = `powershell -NoProfile -ExecutionPolicy Bypass -EncodedCommand ${enc}\r\n`;
      setTimeout(() => { try { shell.write(Buffer.from(line, 'utf8')); } catch { /* ignore */ } }, 150);
    } else {
      const cmd = `for P in $(ss -lntp 2>/dev/null | grep -E '[:.]${bindPort}[[:space:]]' | grep -o 'pid=[0-9]*' | cut -d= -f2 | sort -u); do if [ -r "/proc/$P/cmdline" ] && grep -qa 'cloudflared' "/proc/$P/cmdline" 2>/dev/null && grep -qa 'access' "/proc/$P/cmdline" 2>/dev/null; then kill "$P" 2>/dev/null; sleep 1; kill -9 "$P" 2>/dev/null; fi; done; echo "__BT_HOLE_CLEAN_DONE__"`;
      setTimeout(() => { try { shell.write(Buffer.from(cmd + '\n', 'utf8')); } catch { /* ignore */ } }, 150);
    }
  });
}

/** 清理某台信标上带指定 BT_HOLE_ID 的残留 cloudflared（服务端重启后运行时丢失时用）。 */
export async function cleanupCloudflaredMappingOnDevice(
  satelliteId: string,
  mappingId: string,
): Promise<void> {
  const sat = listSatellites().find((s) => s.id === satelliteId);
  if (!sat?.connected || sat.os === 'windows') return;
  let shell: ShellStreamHandle;
  try { shell = openShellStream(satelliteId, 100, 30, `hole-clean-id-${mappingId}`); } catch { return; }
  await new Promise<void>((resolve) => {
    let done = false;
    const finish = (): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { shell.close(); } catch { /* ignore */ }
      resolve();
    };
    const timer = setTimeout(finish, 5000);
    shell.onData((chunk) => {
      if (chunk.toString('utf8').includes('__BT_HOLE_CLEAN_DONE__')) finish();
    });
    shell.onError(finish);
    shell.onExit(finish);
    const cmd = `for D in /proc/[0-9]*; do P=\${D#/proc/}; if grep -qa 'BT_HOLE_ID=${mappingId}' "$D/environ" 2>/dev/null; then kill "$P" 2>/dev/null; sleep 0.2; kill -9 "$P" 2>/dev/null; fi; done; echo "__BT_HOLE_CLEAN_DONE__"`;
    setTimeout(() => { try { shell.write(Buffer.from(cmd + '\n', 'utf8')); } catch { /* ignore */ } }, 150);
  });
}

export async function stopCloudflaredHolesForSatellite(satelliteId: string): Promise<number> {
  const ids = [...runtimes.entries()]
    .filter(([, rt]) => {
      const s = rt.spec.source;
      const t = rt.spec.target;
      return (s.kind === 'beacon' && s.satelliteId === satelliteId) || (t.kind === 'beacon' && t.satelliteId === satelliteId);
    })
    .map(([id]) => id);
  await Promise.all(ids.map((id) => stopCloudflaredHole(id)));
  return ids.length;
}

async function waitForPort(host: string, port: number, timeoutMs: number): Promise<void> {
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const tryOnce = (): void => {
      const sock = net.connect({ host, port });
      const done = (err?: Error): void => {
        sock.destroy();
        if (err) {
          if (Date.now() - started > timeoutMs) reject(err);
          else setTimeout(tryOnce, 300);
        } else resolve();
      };
      sock.once('connect', () => done());
      sock.once('error', (e) => done(e));
      sock.setTimeout(1500, () => done(new Error('连接超时')));
    };
    tryOnce();
  });
}

function probeConnect(host: string, port: number): Promise<number> {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const sock = net.connect({ host, port });
    const done = (err?: Error): void => {
      sock.destroy();
      if (err) reject(err);
      else resolve(Date.now() - started);
    };
    sock.once('connect', () => done());
    sock.once('error', (e) => done(e));
    sock.setTimeout(2000, () => done(new Error('连接超时')));
  });
}

function roleScript(rt: Runtime, side: HoleSide, dest: string, role: 'tunnel' | 'access', hostname = ''): string {
  const s = rt.spec;
  const args = role === 'tunnel'
    ? `tunnel --protocol http2 --no-autoupdate --url "tcp://${s.targetAddr}:${s.targetPort}"`
    : `access tcp --hostname "${hostname}" "${s.bindAddr}:${s.bindPort}"`;
  return `BT_HOLE_ID='${s.id}' '${quote(dest)}' ${args} 2>&1 &\nCPID=$!\necho "__BT_HOLE_PID__ $CPID"\nwait "$CPID"\nRC=$?\necho "__BT_HOLE_ROLE_EXIT__ $RC"`;
}

function psScript(rt: Runtime, side: HoleSide, dest: string, role: 'tunnel' | 'access', hostname = ''): string {
  const s = rt.spec;
  const argv = role === 'tunnel'
    ? `@('tunnel','--protocol','http2','--no-autoupdate','--url','tcp://${s.targetAddr}:${s.targetPort}')`
    : `@('access','tcp','--hostname','${hostname}','${s.bindAddr}:${s.bindPort}')`;
  return `$ErrorActionPreference='Continue'
$dest='${dest.replace(/'/g, "''")}'
$p = Start-Process -FilePath $dest -ArgumentList ${argv} -NoNewWindow -PassThru
Write-Output "__BT_HOLE_PID__ $($p.Id)"
Wait-Process -Id $p.Id
Write-Output "__BT_HOLE_ROLE_EXIT__ $($p.ExitCode)"`;
}

function openBeaconSide(rt: Runtime, side: HoleSide, role: 'tunnel' | 'access', hostname = ''): {
  shell: ShellStreamHandle;
  pid: Promise<number>;
  url: Promise<string>;
} {
  const dev = deviceUsed(rt.spec, side);
  if (dev.kind !== 'beacon') throw new Error('该端不是信标');
  const sat = listSatellites().find((s) => s.id === dev.satelliteId);
  if (!sat?.connected) throw new Error(`${side === 'target' ? '目标' : '源'}信标不在线`);
  const dest = (side === 'target' ? rt.target : rt.source).dest;
  if (!dest) throw new Error('cloudflared 路径未知');
  const shell = openShellStream(dev.satelliteId, 150, 40, `hole-${rt.spec.id}-${side}`);
  if (side === 'target') rt.target.shell = shell; else rt.source.shell = shell;
  let text = '';
  let pidResolve: ((pid: number) => void) | null = null;
  let pidReject: ((e: Error) => void) | null = null;
  let urlResolve: ((url: string) => void) | null = null;
  let urlReject: ((e: Error) => void) | null = null;
  const pid = new Promise<number>((resolve, reject) => { pidResolve = resolve; pidReject = reject; });
  const url = new Promise<string>((resolve, reject) => { urlResolve = resolve; urlReject = reject; });
  // access 模式不会 await url，tunnel 模式不会 await pid；两边都先挂一个空 catch，
  // 避免 shell 退出时未使用的那个 Promise 变成 unhandledRejection。
  void pid.catch(() => undefined);
  void url.catch(() => undefined);
  shell.onData((chunk) => {
    const t = chunk.toString('utf8');
    addLog(rt, t);
    text = (text + t).slice(-65536);
    const pm = text.match(PID_RE);
    if (pm) {
      const n = Number(pm[1]);
      if (side === 'target') rt.target.pid = n; else rt.source.pid = n;
      pidResolve?.(n);
    }
    const um = text.match(URL_RE);
    if (um) urlResolve?.(`https://${um[1]}`);
    const em = text.match(/__BT_HOLE_ROLE_EXIT__[ \t]+(-?\d+)/);
    if (em) {
      const code = Number(em[1]);
      addLog(rt, `${side === 'target' ? '目标' : '源'}端 cloudflared 已退出（code=${code}）`);
      const e = new Error(`${side === 'target' ? '目标' : '源'}端 cloudflared 已退出（code=${code}）`);
      pidReject?.(e);
      // URL 已经拿到时不要再 reject，只把运行状态标错。
      if (rt.hostname || rt.phase === 'running' || rt.phase === 'testing') {
        if (!rt.stopped) { rt.phase = 'error'; rt.error = e.message; }
        urlReject?.(e);
      } else {
        urlReject?.(e);
      }
    }
  });
  shell.onError((m) => {
    addLog(rt, `${side} shell 错误：${m}`);
    const e = new Error(m);
    pidReject?.(e);
    urlReject?.(e);
  });
  shell.onExit(() => {
    const e = new Error(`${side === 'target' ? '目标' : '源'}端 cloudflared shell 已退出`);
    pidReject?.(e);
    urlReject?.(e);
  });
  if (sat.os === 'windows') {
    const ps = psScript(rt, side, dest, role, hostname);
    const enc = Buffer.from(ps, 'utf16le').toString('base64');
    shell.write(Buffer.from(`powershell -NoProfile -ExecutionPolicy Bypass -EncodedCommand ${enc}\r\n`, 'utf8'));
  } else {
    shell.write(Buffer.from('stty -echo 2>/dev/null\n', 'utf8'));
    setTimeout(() => shell.write(Buffer.from(roleScript(rt, side, dest, role, hostname) + '\n', 'utf8')), 150);
  }
  return { shell, pid, url };
}

function spawnServer(rt: Runtime, side: HoleSide, args: string[]): ChildProcess {
  const asset = localServerAsset();
  if (!asset) throw new Error('不支持服务端平台');
  const bin = localDestination(asset);
  const child = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'] });
  if (side === 'target') rt.target.child = child; else rt.source.child = child;
  const onData = (d: Buffer): void => addLog(rt, d.toString('utf8'));
  child.stdout?.on('data', onData);
  child.stderr?.on('data', onData);
  child.once('exit', (code) => {
    addLog(rt, `${side === 'target' ? '目标' : '源'}端 cloudflared 退出（code=${code ?? '?'}）`);
    if (!rt.stopped && (rt.phase === 'running' || rt.phase === 'testing' || rt.phase === 'tunnel' || rt.phase === 'access')) {
      rt.phase = 'error';
      rt.error = `${side === 'target' ? '目标' : '源'}端 cloudflared 已退出`;
    }
  });
  return child;
}

async function startTargetTunnel(rt: Runtime): Promise<string> {
  const s = rt.spec;
  rt.step = 'punch';
  rt.phase = 'tunnel';
  if (s.target.kind === 'local') {
    const child = spawnServer(rt, 'target', ['tunnel', '--protocol', 'http2', '--no-autoupdate', '--url', `tcp://${s.targetAddr}:${s.targetPort}`]);
    return new Promise<string>((resolve, reject) => {
      let text = '';
      let settled = false;
      const timer = setTimeout(() => { if (!settled) { settled = true; reject(new Error('等待 quick tunnel 域名超时')); } }, 180_000);
      const onData = (d: Buffer): void => {
        text = (text + d.toString('utf8')).slice(-65536);
        const m = text.match(URL_RE);
        if (m && !settled) {
          settled = true;
          clearTimeout(timer);
          resolve(`https://${m[1]}`);
        }
      };
      child.stdout?.on('data', onData);
      child.stderr?.on('data', onData);
      child.once('exit', (code) => {
        if (!settled) { settled = true; clearTimeout(timer); reject(new Error(`cloudflared tunnel 退出（code=${code ?? '?'}）`)); }
      });
    });
  }
  const role = openBeaconSide(rt, 'target', 'tunnel');
  return new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('等待信标 quick tunnel 域名超时')), 180_000);
    role.url.then((u) => { clearTimeout(timer); resolve(u); }).catch(reject);
  });
}

async function startSourceAccess(rt: Runtime, hostname: string): Promise<void> {
  const s = rt.spec;
  rt.phase = 'access';
  if (s.source.kind === 'local') {
    spawnServer(rt, 'source', ['access', 'tcp', '--hostname', hostname, `${s.bindAddr}:${s.bindPort}`]);
    await waitForPort(s.bindAddr === '0.0.0.0' ? '127.0.0.1' : s.bindAddr, s.bindPort, 30_000);
    return;
  }
  const role = openBeaconSide(rt, 'source', 'access', hostname);
  await Promise.race([
    role.pid.then(() => undefined),
    new Promise<void>((_, reject) => setTimeout(() => reject(new Error('源端 cloudflared 启动超时')), 30_000)),
  ]);
  await new Promise((r) => setTimeout(r, 800));
}

async function verifySource(rt: Runtime): Promise<void> {
  const s = rt.spec;
  rt.step = 'verify';
  rt.phase = 'testing';
  if (s.source.kind === 'local') {
    const host = s.bindAddr === '0.0.0.0' ? '127.0.0.1' : s.bindAddr;
    await waitForPort(host, s.bindPort, 10_000);
    await probeConnect(host, s.bindPort);
    addLog(rt, 'TCP 握手验证通过');
    return;
  }
  // 源信标无法从服务器直接连 127.0.0.1；尽力在信标本机做 TCP 探测。
  const dev = s.source;
  if (dev.kind !== 'beacon') return;
  const sat = listSatellites().find((x) => x.id === dev.satelliteId);
  if (!sat?.connected) return;
  let shell: ShellStreamHandle;
  try { shell = openShellStream(dev.satelliteId, 100, 30, `hole-verify-${s.id}`); } catch { return; }
  await new Promise<void>((resolve) => {
    let text = '';
    let done = false;
    const finish = (): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { shell.close(); } catch { /* ignore */ }
      resolve();
    };
    const timer = setTimeout(finish, 6000);
    shell.onData((chunk) => {
      text += chunk.toString('utf8');
      if (text.includes('__BT_HOLE_VERIFY_OK__')) {
        addLog(rt, '源信标 TCP 握手验证通过');
        finish();
      } else if (text.includes('__BT_HOLE_VERIFY_FAIL__')) {
        addLog(rt, '源信标 TCP 握手未通过（目标服务可能未监听）');
        finish();
      }
    });
    shell.onError(finish);
    shell.onExit(finish);
    if (sat.os === 'windows') {
      const ps = `try { $c = New-Object Net.Sockets.TcpClient; $c.Connect('127.0.0.1', ${s.bindPort}); if ($c.Connected) { Write-Output '__BT_HOLE_VERIFY_OK__' } else { Write-Output '__BT_HOLE_VERIFY_FAIL__' }; $c.Close() } catch { Write-Output '__BT_HOLE_VERIFY_FAIL__' }`;
      const enc = Buffer.from(ps, 'utf16le').toString('base64');
      shell.write(Buffer.from(`powershell -NoProfile -ExecutionPolicy Bypass -EncodedCommand ${enc}\r\n`, 'utf8'));
    } else {
      shell.write(Buffer.from(
        `if command -v python3 >/dev/null 2>&1; then python3 -c "import socket; socket.create_connection(('127.0.0.1',${s.bindPort}),2).close()" && echo __BT_HOLE_VERIFY_OK__ || echo __BT_HOLE_VERIFY_FAIL__; else (echo > /dev/tcp/127.0.0.1/${s.bindPort}) >/dev/null 2>&1 && echo __BT_HOLE_VERIFY_OK__ || echo __BT_HOLE_VERIFY_FAIL__; fi\n`,
        'utf8',
      ));
    }
  });
}

async function run(rt: Runtime): Promise<void> {
  const s = rt.spec;
  const bad = specError(s);
  if (bad) throw new Error(bad);
  rt.target.ready = rt.source.ready = false;
  rt.target.download = emptyDownload(); rt.source.download = emptyDownload();
  rt.target.command = ''; rt.source.command = '';
  rt.target.pid = null; rt.source.pid = null;
  rt.error = null; rt.hostname = null; rt.logs = [];

  rt.step = 'target'; rt.phase = 'downloading';
  addLog(rt, `开始打洞：${deviceName(s.source)} ${s.bindAddr}:${s.bindPort} → ${deviceName(s.target)} ${s.targetAddr}:${s.targetPort}`);
  if (!(await prepareSide(rt, 'target'))) {
    rt.phase = 'error'; rt.error = '目标端缺少 cloudflared，请先准备'; return;
  }
  if (rt.stopped) return;
  rt.step = 'source';
  if (!(await prepareSide(rt, 'source'))) {
    rt.phase = 'error'; rt.error = '源端缺少 cloudflared，请先准备'; return;
  }
  if (rt.stopped) return;
  rt.phase = 'tunnel';
  const hostname = await startTargetTunnel(rt);
  if (rt.stopped) return;
  rt.hostname = hostname;
  addLog(rt, `收到 quick tunnel 域名：${hostname}`);
  await startSourceAccess(rt, hostname);
  if (rt.stopped) return;
  await verifySource(rt);
  if (rt.stopped) return;
  rt.phase = 'running'; rt.step = 'done';
  addLog(rt, '打洞已就绪');
}

export function startCloudflaredHole(spec: CloudflaredHoleSpec): CloudflaredHoleView {
  const rt = runtimeFor(spec);
  if (active(rt)) return cloudflaredHoleView(spec);
  rt.stopped = false;
  rt.phase = 'downloading';
  rt.step = 'target';
  rt.error = null;
  rt.startPromise = run(rt).catch((e) => {
    if (rt.stopped) return;
    rt.phase = 'error';
    rt.error = e instanceof Error ? e.message : String(e);
    addLog(rt, rt.error);
  });
  return cloudflaredHoleView(spec);
}

async function runServerCommand(rt: Runtime, side: HoleSide, command: string, dest: string): Promise<void> {
  const sr = side === 'target' ? rt.target : rt.source;
  sr.download.status = 'downloading';
  addLog(rt, `${side === 'target' ? '目标端' : '源端'}执行安装命令：${command}`);
  await new Promise<void>((resolve, reject) => {
    const shell = process.platform === 'win32' ? 'cmd.exe' : 'bash';
    const args = process.platform === 'win32' ? ['/d', '/s', '/c', command] : ['-lc', command];
    const child = spawn(shell, args, { cwd: BIN_DIR, stdio: ['ignore', 'pipe', 'pipe'] });
    let settled = false;
    const finish = (ok: boolean, why?: string): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (!ok) { try { child.kill('SIGTERM'); } catch { /* ignore */ } reject(new Error(why ?? '安装失败')); }
      else resolve();
    };
    const timer = setTimeout(() => finish(false, '安装命令超时'), SIDE_TIMEOUT);
    const onData = (d: Buffer): void => {
      const t = d.toString('utf8');
      addLog(rt, t);
      const pct = [...t.matchAll(/(\d{1,3}(?:\.\d+)?)\s*%/g)].map((x) => Number(x[1])).pop();
      if (pct !== undefined) sr.download.percent = Math.min(100, pct);
    };
    child.stdout?.on('data', onData);
    child.stderr?.on('data', onData);
    child.once('error', (e) => finish(false, e.message));
    child.once('exit', (code) => {
      if (code !== 0) { finish(false, `安装命令退出码 ${code ?? '?'}`); return; }
      try {
        const st = fs.statSync(dest);
        if (!st.isFile() || st.size <= 0) { finish(false, '安装后文件不存在'); return; }
        fs.chmodSync(dest, 0o755);
      } catch { finish(false, '安装后文件不存在'); return; }
      finish(true);
    });
  });
}

async function runBeaconCommand(rt: Runtime, side: HoleSide, command: string): Promise<void> {
  const dev = deviceUsed(rt.spec, side);
  if (dev.kind !== 'beacon') return;
  const sat = listSatellites().find((s) => s.id === dev.satelliteId);
  if (!sat?.connected) throw new Error('信标不在线');
  const sr = side === 'target' ? rt.target : rt.source;
  const shell = openShellStream(dev.satelliteId, 150, 40, `hole-install-${rt.spec.id}-${side}`);
  sr.shell = shell;
  sr.download.status = 'downloading';
  await new Promise<void>((resolve, reject) => {
    let text = '';
    let settled = false;
    const finish = (ok: boolean, why?: string): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { shell.close(); } catch { /* ignore */ }
      if (ok) resolve(); else reject(new Error(why ?? '安装失败'));
    };
    const timer = setTimeout(() => finish(false, '安装超时'), SIDE_TIMEOUT);
    shell.onData((chunk) => {
      const t = chunk.toString('utf8');
      addLog(rt, t);
      text = (text + t).slice(-65536);
      const pct = [...t.matchAll(/(\d{1,3}(?:\.\d+)?)\s*%/g)].map((x) => Number(x[1])).pop();
      if (pct !== undefined) sr.download.percent = Math.min(100, pct);
      if (text.includes('__BT_HOLE_CMD_DONE__')) finish(true);
    });
    shell.onError((m) => finish(false, m));
    shell.onExit(() => finish(false, '安装命令执行后 shell 退出'));
    if (sat.os === 'windows') {
      shell.write(Buffer.from(`${command}\r\nWrite-Output "__BT_HOLE_CMD_DONE__"\r\n`, 'utf8'));
    } else {
      shell.write(Buffer.from('stty -echo 2>/dev/null\n', 'utf8'));
      setTimeout(() => shell.write(Buffer.from(`${command}\nM='__BT_HOLE_'; echo "\${M}CMD_DONE__"\n`, 'utf8')), 150);
    }
  });
  sr.shell = null;
}

async function downloadSide(rt: Runtime, side: HoleSide, editedCommand?: string): Promise<void> {
  const sr = side === 'target' ? rt.target : rt.source;
  const dev = deviceUsed(rt.spec, side);
  const wasReady = sr.ready;
  const command = (editedCommand ?? sr.command).trim();
  const edited = !!command && command !== sr.command.trim();
  // 已安装时仍允许执行用户改过的命令，方便用代理重装/替换文件。
  if (wasReady && !edited) return;
  if (!command) {
    await prepareSide(rt, side);
    return;
  }
  try {
    if (dev.kind === 'local') {
      if (edited) await runServerCommand(rt, side, command, sr.dest);
      else {
        const asset = localServerAsset();
        if (!asset) throw new Error('不支持服务端平台');
        await downloadLocal(rt, sr, `${DOWNLOAD_BASE}/${asset.asset}`, localDestination(asset));
      }
    } else if (edited) {
      await runBeaconCommand(rt, side, command);
    } else {
      await runBeaconCommand(rt, side, command);
    }
    const ok = await prepareSide(rt, side);
    if (!ok) throw new Error('安装完成但没有找到 cloudflared');
    sr.ready = true;
    sr.download.status = 'exists';
    sr.download.percent = 100;
    rt.phase = 'error';
    rt.error = `${side === 'target' ? '目标端' : '源端'} cloudflared 已安装，请继续`;
  } catch (e) {
    if (!rt.stopped) {
      rt.phase = 'error';
      rt.error = `${side === 'target' ? '目标端' : '源端'} cloudflared 安装失败：${e instanceof Error ? e.message : String(e)}`;
      sr.download.status = 'error';
      sr.download.error = e instanceof Error ? e.message : String(e);
      addLog(rt, rt.error);
    }
    throw e;
  }
}

async function downloadLocal(rt: Runtime, sr: SideRuntime, url: string, dest: string): Promise<void> {
  sr.download = { ...sr.download, url, dest, status: 'downloading' };
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  const res = await fetch(url, { redirect: 'follow' });
  if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);
  const total = Number(res.headers.get('content-length') ?? 0);
  sr.download.total = Number.isFinite(total) ? total : 0;
  const tmp = `${dest}.part`;
  const fd = fs.openSync(tmp, 'w');
  let downloaded = 0;
  try {
    const reader = res.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      fs.writeSync(fd, value);
      downloaded += value.length;
      sr.download.downloaded = downloaded;
      sr.download.percent = sr.download.total ? Math.min(100, (downloaded / sr.download.total) * 100) : 0;
    }
  } finally { fs.closeSync(fd); }
  fs.chmodSync(tmp, 0o755);
  fs.renameSync(tmp, dest);
  sr.download.status = 'done';
  sr.download.percent = 100;
}

export async function downloadCloudflaredSide(
  spec: CloudflaredHoleSpec,
  side: HoleSide,
  command?: string,
): Promise<CloudflaredHoleView> {
  const rt = runtimeFor(spec);
  rt.spec = spec;
  if (active(rt) && rt.phase !== 'error') {
    throw new Error('打洞正在运行');
  }
  rt.stopped = false;
  rt.phase = 'downloading';
  rt.step = side;
  rt.error = null;
  await downloadSide(rt, side, command);
  return cloudflaredHoleView(spec);
}

export function clearCloudflaredHoleRuntime(id: string): void {
  void stopCloudflaredHole(id);
  runtimes.delete(id);
}
