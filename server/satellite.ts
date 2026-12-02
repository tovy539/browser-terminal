/**
 * 信标（anchor）：远程设备通过 wss 反向接入本服务，支持双向端口映射。
 *
 * 线上协议（WebSocket，文本帧都是 JSON；二进制帧都是端口映射的数据流）：
 *   - 卫星 -> 服务端: hello {id,name,os,arch,version,token}
 *   - 服务端 -> 卫星: hello_ok | error {message}
 *   - 双向: ping / pong（15 秒一次，60 秒没动静断开）
 *   - 服务端 -> 卫星: listen {id,addr,port} / unlisten {id}
 *   - 卫星 -> 服务端: listen_ack {id,ok,error?}
 *   - 二进制帧: [0x8b][type][streamId u32le][payload]
 *       type 1 = OPEN（payload = JSON {addr,port}，收到方去连这个目标）
 *       type 2 = DATA（payload = 原始字节）
 *       type 3 = CLOSE（可选 1 字节原因）
 *   streamId 由"发起拨号的一方"分配：服务端用奇数、卫星用偶数，避免冲突。
 */
import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocket, WebSocketServer } from 'ws';
import { serverBeaconVersion } from './satellite-package.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = process.env.SM_ROOT
  ? path.resolve(process.env.SM_ROOT)
  : path.resolve(__dirname, '..');
const dataDir = path.join(rootDir, 'data');
const distDir = path.join(rootDir, 'satellite', 'dist');
fs.mkdirSync(dataDir, { recursive: true });

const TOKEN_FILE = path.join(dataDir, 'satellite-token.txt');
const MAPPINGS_FILE = path.join(dataDir, 'satellite-mappings.json');
const SATELLITES_FILE = path.join(dataDir, 'satellites.json');
const INVITES_FILE = path.join(dataDir, 'satellite-invites.json');

// ---------------------------------------------------------------------------
// 基础类型
// ---------------------------------------------------------------------------

export interface SatelliteView {
  id: string;
  name: string;
  os: string;
  arch: string;
  version: string;
  /** 服务端看到的对端地址（经反代时往往是 127.0.0.1 / 代理地址） */
  host: string;
  /** 信标自己枚举网卡得到的局域网 IP；老版本信标没有这个字段，为空串 */
  lan_ip: string;
  connected: boolean;
  connected_at: string | null;
  last_seen_at: string | null;
  mappings: number;
  /** 信标程序是否支持命令行标签（1.1.0 起） */
  shell: boolean;
  /** 在线更新：服务端的信标程序比这台信标新时 needed=true */
  update: SatelliteUpdateInfo;
}

export interface SatelliteUpdateInfo {
  /** 需要更新（信标版本低于服务端） */
  needed: boolean;
  /** 服务端内置的信标版本 */
  server_version: string;
  /** 该平台对应的构建产物名（如 linux-amd64）；没有产物时为 null */
  target: string | null;
  /** 不能更新的原因（旧版信标不支持 / 缺构建产物），可更新时为空 */
  reason: string | null;
}

/** 信标程序 1.1.0 起支持 pty shell（命令行标签） */
function supportsShell(version: string): boolean {
  return versionAtLeast(version, 1, 1);
}

/** 信标程序 1.2.0 起支持命令行里的 bt_upload / bt_download */
function supportsFiles(version: string): boolean {
  return versionAtLeast(version, 1, 2);
}

function versionAtLeast(version: string, wantMajor: number, wantMinor: number): boolean {
  const m = /^(\d+)\.(\d+)/.exec(version ?? '');
  if (!m) return false;
  const major = Number(m[1]);
  const minor = Number(m[2]);
  return major > wantMajor || (major === wantMajor && minor >= wantMinor);
}

/** hello 里自报的 IP：只取 IP 合法字符，长度限制，防止注入到面板 */
function sanitizeIp(raw: unknown): string {
  const s = String(raw ?? '').trim();
  if (!s || s.length > 64) return '';
  return /^[0-9a-fA-F:.]+$/.test(s) ? s : '';
}

/** 解析信标 hello 里的能力数组（只取安全字符，防注入到面板） */
function parseCaps(v: unknown): string[] {
  if (!Array.isArray(v)) return [];
  const out: string[] = [];
  for (const item of v) {
    const name = String(item ?? '').trim().slice(0, 32);
    if (/^[a-z][a-z0-9_]*$/.test(name) && !out.includes(name)) out.push(name);
  }
  return out;
}

/** 按 . 分段比较版本号：a<b 返回 -1，相等 0，a>b 返回 1（缺失段按 0） */
function compareVersion(a: string, b: string): number {
  const pa = String(a ?? '').split('.').map((x) => Number(x) || 0);
  const pb = String(b ?? '').split('.').map((x) => Number(x) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = pa[i] ?? 0;
    const y = pb[i] ?? 0;
    if (x !== y) return x < y ? -1 : 1;
  }
  return 0;
}

/** 在线信标是否支持命令行文件流（旧版信标没有 file_open 处理） */
export function satelliteSupportsFiles(satelliteId: string): boolean {
  const conn = conns.get(satelliteId);
  if (!conn || conn.closed) return false;
  return supportsFiles(conn.version);
}

/** 在线信标是否支持文件传输界面所需的 fs_list（1.3.30 起在 hello caps 里报 fs） */
export function beaconSupportsFs(satelliteId: string): boolean {
  const conn = conns.get(satelliteId);
  if (!conn || conn.closed) return false;
  return conn.caps.includes('fs');
}

export interface BeaconFsEntry {
  name: string;
  type: 'file' | 'dir';
  size: number;
  mtime: number;
}

interface FsListWaiter {
  resolve: (value: { path: string; home: string; sep: string; entries: BeaconFsEntry[] }) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}
const fsListWaiters = new Map<number, FsListWaiter>();
let fsListSeq = 1;

/** 让信标列一个目录；信标离线或版本过低会抛错 */
export function beaconListDir(
  satelliteId: string,
  dirPath: string,
): Promise<{ path: string; home: string; sep: string; entries: BeaconFsEntry[] }> {
  const conn = conns.get(satelliteId);
  if (!conn || conn.closed || conn.ws.readyState !== WebSocket.OPEN) {
    return Promise.reject(new Error('信标不在线'));
  }
  if (!conn.caps.includes('fs')) {
    return Promise.reject(new Error('该信标版本过低，请先更新到 1.3.30 及以上'));
  }
  const id = fsListSeq++;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      fsListWaiters.delete(id);
      reject(new Error('信标没有响应目录请求'));
    }, 15_000);
    fsListWaiters.set(id, { resolve, reject, timer });
    sendJson(conn, { type: 'fs_list', id, path: dirPath });
  });
}

let satelliteOfflineHandler: ((satelliteId: string) => void) | null = null;

/** 注册信标断线回调（文件传输用它把进行中的任务标记为已中断） */
export function setSatelliteOfflineHandler(fn: (satelliteId: string) => void): void {
  satelliteOfflineHandler = fn;
}

/** 信标 ws 发送缓冲（字节）：文件传输灌数据时用来做背压 */
export function satelliteBufferedAmount(satelliteId: string): number {
  const conn = conns.get(satelliteId);
  if (!conn || conn.closed) return 0;
  return conn.ws.bufferedAmount ?? 0;
}

/** 信标暂停/继续某个文件流（避免暂停后数据堆在 ws 缓冲里） */
export function beaconPauseFile(satelliteId: string, streamId: number, paused: boolean): void {
  const conn = conns.get(satelliteId);
  if (!conn || conn.closed) return;
  sendJson(conn, { type: 'file_flow', id: streamId, paused });
}

export type MappingDirection = 'reverse' | 'forward';

/** reverse: 卫星的端口映射到服务端（服务端监听，像 ssh -R）
 *  forward: 服务端的端口映射到卫星设备（卫星监听，像 ssh -L） */
export interface MappingView {
  id: string;
  satellite_id: string;
  name: string;
  direction: MappingDirection;
  bind_addr: string;
  bind_port: number;
  target_addr: string;
  target_port: number;
  enabled: boolean;
  /** 运行时状态：监听是否就绪 / 最近错误 */
  status: 'stopped' | 'listening' | 'waiting' | 'error';
  error: string | null;
  active_streams: number;
  /** 所属信标的显示名（查不到时给占位文字） */
  satellite_name: string;
  /** 所属信标已经不存在（信标被解除绑定/换了 id）——这条映射永远不会生效 */
  orphan: boolean;
}

interface MappingRecord {
  id: string;
  satelliteId: string;
  name: string;
  direction: MappingDirection;
  bindAddr: string;
  bindPort: number;
  targetAddr: string;
  targetPort: number;
  enabled: boolean;
}

interface Stream {
  id: number;
  satelliteId: string;
  socket: net.Socket;
  /** 本地监听的 mapping id（反向映射用） */
  mappingId: string | null;
  paused: boolean;
}

interface SatelliteConn {
  id: string;
  name: string;
  os: string;
  arch: string;
  version: string;
  host: string;
  /** 信标在 hello 里自报的局域网 IP */
  lanIp: string;
  ws: WebSocket;
  connectedAt: number;
  lastSeen: number;
  streams: Map<number, Stream>;
  /** 信标命令行标签的 shell 流（服务端 → 信标 pty） */
  shells: Map<number, ShellStream>;
  /** 信标命令行的文件流（bt_upload / bt_download） */
  files: Map<number, FileStream>;
  /** 在线更新流（服务端把新信标程序推给信标） */
  updates: Map<number, UpdateStream>;
  /** 信标在 hello 里声明的能力（如 update） */
  caps: string[];
  listeners: Map<string, net.Server>;
  nextStreamId: number;
  pingTimer: ReturnType<typeof setInterval> | null;
  /** 正在等 pong 的测响应探针（一次只发一个，避免 pong 对不上号） */
  latencyWait: { sentAt: number; resolve: (ms: number | null) => void } | null;
  closed: boolean;
}

// ---------------------------------------------------------------------------
// 持久化：token / 已知卫星 / 端口映射
// ---------------------------------------------------------------------------

function readToken(): string {
  try {
    const token = fs.readFileSync(TOKEN_FILE, 'utf8').trim();
    if (token) return token;
  } catch {
    /* 首次运行 */
  }
  const token = crypto.randomBytes(24).toString('base64url');
  fs.writeFileSync(TOKEN_FILE, token + '\n', { mode: 0o600 });
  return token;
}

let token = readToken();

export function satelliteToken(): string {
  return token;
}

/** 生成新的共享令牌并持久化（供面板展示；新接入的信标用它注册） */
function rotateToken(): string {
  token = crypto.randomBytes(24).toString('base64url');
  fs.writeFileSync(TOKEN_FILE, token + '\n', { mode: 0o600 });
  return token;
}

export function resetSatelliteToken(): string {
  return rotateToken();
}

interface KnownSatellite {
  id: string;
  /** 与该 id 绑定的专属令牌（首次接入时把面板当时的共享令牌绑定到 id 上） */
  token: string;
  /** 信标侧自报的显示名（hello 更新）；面板改名后优先用 displayName */
  name: string;
  /** 面板里手动改过的显示名（空 = 未改名，跟随信标自报名） */
  displayName?: string;
  os: string;
  arch: string;
  version: string;
  /** 信标在 hello 里声明的能力（如 update）；旧版信标没有这个字段 */
  caps?: string[];
  host: string;
  /** 信标自报的局域网 IP（重连/离线时沿用上次的） */
  lan_ip?: string;
  last_seen: number;
  /** 面板里拖动排序后的位置（越小越靠前）；没排过序的为 undefined */
  order?: number;
}

function loadKnown(): Map<string, KnownSatellite> {
  const map = new Map<string, KnownSatellite>();
  try {
    const raw = JSON.parse(fs.readFileSync(SATELLITES_FILE, 'utf8')) as KnownSatellite[];
    for (const s of raw) if (s && typeof s.id === 'string') map.set(s.id, s);
  } catch {
    /* 首次运行 */
  }
  return map;
}

const known = loadKnown();

ensureKnownOrder();

/**
 * 老数据没有 order 字段：按最近在线时间倒序一次性定下初始顺序，并写回文件。
 * 之后顺序只由面板拖动改变，信标掉线也不会被挪位置（不再按"在线优先"排）。
 */
function ensureKnownOrder(): void {
  const recs = [...known.values()];
  if (recs.every((r) => typeof r.order === 'number')) return;
  recs.sort((a, b) => b.last_seen - a.last_seen).forEach((r, i) => {
    r.order = i;
  });
  saveKnown();
}

/** 新接入的信标没有 order：排在现有顺序末尾 */
function nextKnownOrder(): number {
  let max = -1;
  for (const r of known.values()) if (typeof r.order === 'number' && r.order > max) max = r.order;
  return max + 1;
}

function saveKnown(): void {
  const list = [...known.values()].sort((a, b) => b.last_seen - a.last_seen);
  fs.writeFileSync(SATELLITES_FILE, JSON.stringify(list, null, 2));
}

function loadMappings(): MappingRecord[] {
  try {
    const raw = JSON.parse(fs.readFileSync(MAPPINGS_FILE, 'utf8')) as MappingRecord[];
    if (Array.isArray(raw)) return raw.filter((m) => m && typeof m.id === 'string');
  } catch {
    /* 首次运行 */
  }
  return [];
}

let mappings = loadMappings();


function saveMappings(): void {
  fs.writeFileSync(MAPPINGS_FILE, JSON.stringify(mappings, null, 2));
}

// ---------------------------------------------------------------------------
// 邀请码：4 位数字、默认 24 小时有效、一码一机；被使用后变成该信标的专属令牌
// ---------------------------------------------------------------------------

export interface InviteView {
  code: string;
  name: string;
  created_at: number;
  expires_at: number;
}

interface InviteRecord {
  code: string;
  /** 生成时填的名称，绑定成功后信标名 = 名称(邀请码) */
  name: string;
  createdAt: number;
  expiresAt: number;
}

function loadInvites(): InviteRecord[] {
  try {
    const raw = JSON.parse(fs.readFileSync(INVITES_FILE, 'utf8')) as InviteRecord[];
    if (Array.isArray(raw)) {
      return raw.filter((i) => i && /^\d{4}$/.test(String(i.code)) && Number(i.expiresAt) > 0);
    }
  } catch {
    /* 首次运行 */
  }
  return [];
}

let invites = loadInvites();

function saveInvites(): void {
  fs.writeFileSync(INVITES_FILE, JSON.stringify(invites, null, 2), { mode: 0o600 });
}

/** 清掉过期的邀请码（过期即从列表移除、不可再使用），返回是否发生了清理 */
function pruneInvites(): boolean {
  const now = Date.now();
  const alive = invites.filter((i) => i.expiresAt > now);
  if (alive.length === invites.length) return false;
  invites = alive;
  saveInvites();
  return true;
}

function inviteView(i: InviteRecord): InviteView {
  return { code: i.code, name: i.name, created_at: i.createdAt, expires_at: i.expiresAt };
}

/** 未使用的邀请码列表（先清过期）；面板里显示"名称、邀请码、失效时间" */
export function listInvites(): InviteView[] {
  pruneInvites();
  return invites
    .slice()
    .sort((a, b) => b.createdAt - a.createdAt)
    .map(inviteView);
}

/** 生成邀请码：4 位数字，避免与未使用的邀请码、已有信标令牌重复 */
export function createInvite(
  rawName: string,
  rawHours: unknown,
): { ok: true; invite: InviteView } | { ok: false; error: string } {
  const name = String(rawName ?? '').trim().slice(0, 64);
  if (!name) return { ok: false, error: '请填写名称' };
  let hours = Number(rawHours ?? 24);
  if (!Number.isFinite(hours)) hours = 24;
  if (hours <= 0) return { ok: false, error: '有效期必须大于 0 小时' };
  if (hours > 24 * 90) return { ok: false, error: '有效期最长 90 天' };
  pruneInvites();
  const usedCodes = new Set(invites.map((i) => i.code));
  const boundTokens = new Set([...known.values()].map((k) => k.token));
  let code = '';
  for (let i = 0; i < 500; i++) {
    const candidate = String(crypto.randomInt(0, 10000)).padStart(4, '0');
    if (usedCodes.has(candidate) || boundTokens.has(candidate)) continue;
    code = candidate;
    break;
  }
  if (!code) return { ok: false, error: '邀请码已用尽，请先删除未使用的邀请码' };
  const now = Date.now();
  const rec: InviteRecord = { code, name, createdAt: now, expiresAt: now + Math.round(hours * 3600_000) };
  invites.push(rec);
  saveInvites();
  broadcastSatellite();
  return { ok: true, invite: inviteView(rec) };
}

export function deleteInvite(code: string): boolean {
  const before = invites.length;
  invites = invites.filter((i) => i.code !== String(code ?? ''));
  if (invites.length === before) return false;
  saveInvites();
  broadcastSatellite();
  return true;
}

/** 找出可用（未过期、存在）的邀请码记录 */
function usableInvite(code: string): InviteRecord | undefined {
  if (!/^\d{4}$/.test(code)) return undefined;
  pruneInvites();
  return invites.find((i) => i.code === code);
}

/** 消费邀请码：从列表移除，返回其记录（此后它作为该信标的专属令牌长期有效） */
function consumeInvite(code: string): InviteRecord | undefined {
  const rec = usableInvite(code);
  if (!rec) return undefined;
  invites = invites.filter((i) => i.code !== code);
  saveInvites();
  return rec;
}

// ---------------------------------------------------------------------------
// 连接表 & 订阅者（网页端）
// ---------------------------------------------------------------------------

const conns = new Map<string, SatelliteConn>();
const viewers = new Set<WebSocket>();
/** 每个 mapping 的运行时状态 */
const mappingStatus = new Map<string, { status: MappingView['status']; error: string | null }>();
/** 每条流的暂停计数（只用于展示） */
const mappingStreams = new Map<string, number>();
/** 信标重启后重发 listen / 重试监听的计数（端口被旧进程占着时用） */
const listenRetries = new Map<string, number>();

export function addViewer(ws: WebSocket): void {
  viewers.add(ws);
  ws.on('close', () => viewers.delete(ws));
  ws.on('error', () => viewers.delete(ws));
  sendSatelliteState(ws);
}

function sendSatelliteState(ws: WebSocket): void {
  if (ws.readyState !== WebSocket.OPEN) return;
  ws.send(
    JSON.stringify({
      type: 'satellite_state',
      satellites: listSatellites(),
      mappings: listMappings(),
      invites: listInvites(),
    }),
  );
}

/** 广播给网页端（卫星上下线、映射变化） */
function broadcastSatellite(): void {
  const payload = JSON.stringify({
    type: 'satellite_state',
    satellites: listSatellites(),
    mappings: listMappings(),
    invites: listInvites(),
  });
  for (const ws of viewers) if (ws.readyState === WebSocket.OPEN) ws.send(payload);
}

// ---------------------------------------------------------------------------
// 测速（服务端 ↔ 信标）
//   down：服务端连续推 type=5 帧，信标计数后每 250ms 回 speed_stat → 用信标的计数算速率
//   up：信标连续发 type=5 帧，服务端直接按收到的字节数算速率
// ---------------------------------------------------------------------------
export interface SpeedTestView {
  satellite_id: string;
  dir: 'down' | 'up';
  running: boolean;
  bytes: number;
  bps: number;
  elapsed_ms: number;
  error: string | null;
}

interface SpeedTest {
  satelliteId: string;
  dir: 'down' | 'up';
  id: number;
  startedAt: number;
  stoppedAt: number | null;
  running: boolean;
  bytes: number;
  /** 已经推给 ws 的字节数（含还在缓冲里的），用来限制在途窗口 */
  pushed: number;
  /** 最近 ~1.2s 的采样，用滑动窗口算速率，避免单次 250ms 抖动（尤其下行要等信标回统计） */
  samples: { t: number; bytes: number }[];
  bps: number;
  /** 本次测速达到过的峰值速率：窗口只按峰值涨，避免「窗口小→速率低→窗口更小」的死循环 */
  peakBps: number;
  error: string | null;
  timer: NodeJS.Timeout | null;
  pump: NodeJS.Timeout | null;
  /** 上行时给信标发回执，让它在途不超过 1MB */
  ackTimer: NodeJS.Timeout | null;
}

let speedTest: SpeedTest | null = null;

/** 按采样窗口算当前速率：取最早一个 ≥0.3s 的采样做基准，避免首帧还没 ack 时显示 0 */
function computeBps(test: SpeedTest): number {
  if (!test.running || test.samples.length === 0) return 0;
  const now = Date.now();
  for (const s of test.samples) {
    const dt = (now - s.t) / 1000;
    if (dt < 0.3 && s !== test.samples[test.samples.length - 1]) continue;
    if (dt <= 0) return 0;
    return Math.max(0, (test.bytes - s.bytes) / dt);
  }
  return 0;
}

export interface LatencyResult {
  satellite_id: string;
  ms: number;
  min: number;
  max: number;
  jitter: number;
  samples: number;
}

/** 单次 ping→pong 往返；超时返回 null（信标没回） */
function probeOnce(conn: SatelliteConn, timeoutMs = 2000): Promise<number | null> {
  return new Promise<number | null>((resolve) => {
    const finish = (ms: number | null): void => {
      clearTimeout(timer);
      if (conn.latencyWait?.resolve === finish) conn.latencyWait = null;
      resolve(ms);
    };
    const timer = setTimeout(() => finish(null), timeoutMs);
    conn.latencyWait = { sentAt: Date.now(), resolve: finish };
    sendJson(conn, { type: 'ping' });
  });
}

/** 连发几个 ping，取平均/最小/最大/抖动（ms）；不用信标改协议，老版本也能量 */
export async function measureLatency(satelliteId: string, count = 6): Promise<LatencyResult> {
  const conn = conns.get(satelliteId);
  if (!conn || conn.closed) throw new Error('信标不在线');
  if (conn.latencyWait) throw new Error('正在测响应，请稍候再试');
  if (speedTest?.running) throw new Error('测速进行中，先停止测速再测响应');
  const rtts: number[] = [];
  for (let i = 0; i < count; i++) {
    const ms = await probeOnce(conn);
    if (ms === null) throw new Error('信标没有响应（超时）');
    rtts.push(ms);
    if (i < count - 1) await new Promise((r) => setTimeout(r, 80));
  }
  const sum = rtts.reduce((a, b) => a + b, 0);
  let jitter = 0;
  for (let i = 1; i < rtts.length; i++) jitter += Math.abs(rtts[i] - rtts[i - 1]);
  return {
    satellite_id: satelliteId,
    ms: Math.round((sum / rtts.length) * 10) / 10,
    min: Math.min(...rtts),
    max: Math.max(...rtts),
    jitter: Math.round((jitter / Math.max(1, rtts.length - 1)) * 10) / 10,
    samples: rtts.length,
  };
}

export function speedSnapshot(): SpeedTestView | null {
  if (!speedTest) return null;
  return {
    satellite_id: speedTest.satelliteId,
    dir: speedTest.dir,
    running: speedTest.running,
    bytes: speedTest.bytes,
    bps: computeBps(speedTest),
    elapsed_ms: Math.max(0, (speedTest.stoppedAt ?? Date.now()) - speedTest.startedAt),
    error: speedTest.error,
  };
}

/**
 * 下行灌数据：按信标回执做「窗口」限流，在途字节不超过 window。
 * 不能一股脑灌：慢速链路上十几 MB 的积压会把 stop/换向命令堵在返程方向几十秒，
 * 表现出来就是「点停止没反应、再点另一个方向一直是 0」。
 * 窗口随实测速率自适应：慢链路 ~1MB（秒级），快链路最多 16MB。
 */
function pumpSpeedDown(conn: SatelliteConn, test: SpeedTest): void {
  const chunk = Buffer.alloc(64 * 1024, 0x5a);
  const tick = (): void => {
    if (speedTest !== test || !test.running) return;
    const window = Math.max(1 << 18, Math.min(16 << 20, Math.round(test.peakBps * 0.4)));
    let budget = Math.min(window - (test.pushed - test.bytes), 1 << 20);
    while (budget >= chunk.length) {
      const room = sendFrame(conn, 5, test.id, chunk, window);
      test.pushed += chunk.length;
      budget -= chunk.length;
      if (!room) break;
    }
    test.pump = setTimeout(tick, 4);
  };
  tick();
}

export function startSpeedTest(satelliteId: string, dir: 'down' | 'up'): { ok: boolean; error?: string } {
  const conn = conns.get(satelliteId);
  if (!conn) return { ok: false, error: '信标不在线' };
  if (!conn.caps.includes('speed')) {
    return { ok: false, error: '信标版本过低（不支持测速），请先在面板更新信标程序' };
  }
  stopSpeedTest();
  const id = (0xf0000000 + Math.floor(Math.random() * 0x0fffffff)) >>> 0;
  const test: SpeedTest = {
    satelliteId,
    dir,
    id,
    startedAt: Date.now(),
    stoppedAt: null,
    running: true,
    bytes: 0,
    pushed: 0,
    // 起点先放一个 0 字节采样，第一次 250ms 统计就能算出速率（否则首个窗口是 0）
    samples: [{ t: Date.now(), bytes: 0 }],
    bps: 0,
    peakBps: 0,
    error: null,
    timer: null,
    pump: null,
    ackTimer: null,
  };
  speedTest = test;
  sendJson(conn, { type: 'speed_start', id, dir: dir === 'down' ? 'rx' : 'tx' });
  if (process.env.BT_SPEED_DEBUG) console.log('[speed] start id=%s dir=%s sat=%s', id, dir, satelliteId);
  test.timer = setInterval(() => {
    if (speedTest !== test) return;
    const now = Date.now();
    test.samples.push({ t: now, bytes: test.bytes });
    while (test.samples.length > 2 && now - test.samples[0].t > 1200) test.samples.shift();
    test.bps = computeBps(test);
    if (test.bps > test.peakBps) test.peakBps = test.bps;
  }, 250);
  if (dir === 'down') {
    pumpSpeedDown(conn, test);
  } else {
    // 上行：每 100ms 把已收字节回给信标，信标按这个窗口发送（避免积压卡住后续命令）
    test.ackTimer = setInterval(() => {
      if (speedTest !== test || !test.running) return;
      sendJson(conn, { type: 'speed_ack', id: test.id, bytes: test.bytes });
    }, 100);
  }
  return { ok: true };
}

export function stopSpeedTest(): { ok: boolean } {
  const test = speedTest;
  if (!test || !test.running) return { ok: true };
  test.running = false;
  test.stoppedAt = Date.now();
  if (test.timer) {
    clearInterval(test.timer);
    test.timer = null;
  }
  if (test.pump) {
    clearTimeout(test.pump);
    test.pump = null;
  }
  if (test.ackTimer) {
    clearInterval(test.ackTimer);
    test.ackTimer = null;
  }
  const conn = conns.get(test.satelliteId);
  if (conn) sendJson(conn, { type: 'speed_stop', id: test.id });
  test.bps = 0;
  return { ok: true };
}

// ---------------------------------------------------------------------------
// 视图
// ---------------------------------------------------------------------------

function iso(ms: number | null): string | null {
  return ms ? new Date(ms).toISOString() : null;
}

function mappingView(m: MappingRecord): MappingView {
  const rt = mappingStatus.get(m.id);
  const rec = known.get(m.satelliteId);
  const orphan = !rec;
  return {
    id: m.id,
    satellite_id: m.satelliteId,
    name: m.name,
    direction: m.direction,
    bind_addr: m.bindAddr,
    bind_port: m.bindPort,
    target_addr: m.targetAddr,
    target_port: m.targetPort,
    enabled: m.enabled,
    status: orphan ? 'stopped' : rt?.status ?? (m.enabled ? 'waiting' : 'stopped'),
    error: orphan ? '所属信标已不存在' : rt?.error ?? null,
    active_streams: mappingStreams.get(m.id) ?? 0,
    satellite_name: rec ? (rec.displayName ?? '').trim() || rec.name : '（已不存在的信标）',
    orphan,
  };
}

/**
 * 端口冲突检查：只有"所属信标还在"的映射才真正会去监听这个端口。
 * 孤儿映射（信标已被解除绑定 / 换了 id）永远连不上，不该继续占着端口号，
 * 否则用户会看到"端口已被占用"但 ss 里根本没有监听。
 */
function findPortConflict(
  bindAddr: string,
  bindPort: number,
  excludeId?: string,
): MappingRecord | undefined {
  return mappings.find(
    (m) =>
      m.id !== excludeId &&
      m.bindAddr === bindAddr &&
      m.bindPort === bindPort &&
      known.has(m.satelliteId),
  );
}

/** 清掉所属信标已不存在的映射（老数据 / 解除绑定后残留），返回清理条数 */
export function dropOrphanMappings(): number {
  const dead = mappings.filter((m) => !known.has(m.satelliteId));
  if (dead.length === 0) return 0;
  for (const m of dead) {
    stopMappingRuntime(m);
    mappingStatus.delete(m.id);
  }
  mappings = mappings.filter((m) => known.has(m.satelliteId));
  saveMappings();
  return dead.length;
}

/** 某台信标（或离线记录）的在线更新状态 */
function updateInfoFor(
  os: string,
  arch: string,
  version: string,
  caps: string[] = [],
): SatelliteUpdateInfo {
  const serverVersion = serverBeaconVersion();
  const target = `${os}-${arch}`;
  const build = listBuildTargets().find((b) => b.target === target) ?? null;
  if (compareVersion(version, serverVersion) >= 0) {
    return { needed: false, server_version: serverVersion, target: build?.target ?? null, reason: null };
  }
  // 旧版信标在 hello 里没有 caps 字段：它不认识 update_begin，只能手动重装
  if (!caps.includes('update')) {
    return {
      needed: false,
      server_version: serverVersion,
      target: build?.target ?? null,
      reason: `信标 ${version} 不支持在线更新，请先在面板重新下载并安装一次信标程序`,
    };
  }
  if (!build) {
    return {
      needed: false,
      server_version: serverVersion,
      target: null,
      reason: `服务端缺少 ${target} 的构建产物（先运行 satellite/build.sh）`,
    };
  }
  return { needed: true, server_version: serverVersion, target: build.target, reason: null };
}

export function listSatellites(): SatelliteView[] {
  const out: SatelliteView[] = [];
  for (const conn of conns.values()) {
    const count = mappings.filter((m) => m.satelliteId === conn.id && m.enabled).length;
    out.push({
      id: conn.id,
      name: conn.name,
      os: conn.os,
      arch: conn.arch,
      version: conn.version,
      host: conn.host,
      lan_ip: conn.lanIp || known.get(conn.id)?.lan_ip || '',
      connected: true,
      connected_at: iso(conn.connectedAt),
      last_seen_at: iso(conn.lastSeen),
      mappings: count,
      shell: supportsShell(conn.version),
      update: updateInfoFor(conn.os, conn.arch, conn.version, conn.caps),
    });
  }
  // 已知但离线的也列出来（方便离线时配置映射）
  for (const s of known.values()) {
    if (conns.has(s.id)) continue;
    const count = mappings.filter((m) => m.satelliteId === s.id && m.enabled).length;
    out.push({
      id: s.id,
      name: (s.displayName ?? '').trim() || s.name,
      os: s.os,
      arch: s.arch,
      version: s.version,
      host: s.host,
      lan_ip: s.lan_ip ?? '',
      connected: false,
      connected_at: null,
      last_seen_at: iso(s.last_seen),
      mappings: count,
      shell: supportsShell(s.version),
      update: updateInfoFor(s.os, s.arch, s.version, s.caps ?? []),
    });
  }
  // 顺序完全按面板里拖出来的 order 排：信标掉线不会跳到列表末尾。
  // 还没排过序的（新接入）排在有 order 的后面，彼此仍保持"在线在前"。
  const rank = (id: string): number => {
    const rec = known.get(id);
    return typeof rec?.order === 'number' ? rec.order : Number.MAX_SAFE_INTEGER;
  };
  // 还没排过序的（老数据 / 新接入）：按最近在线时间倒序。特意不再"在线优先"——
  // 那样信标一掉线就被甩到列表末尾，正是要修的现象
  const lastSeenOf = (id: string): number =>
    conns.get(id)?.lastSeen ?? known.get(id)?.last_seen ?? 0;
  return out.sort((a, b) => {
    const ra = rank(a.id);
    const rb = rank(b.id);
    if (ra !== rb) return ra - rb;
    return lastSeenOf(b.id) - lastSeenOf(a.id);
  });
}

/** 面板拖动排序：按传入 id 顺序写入 order 并持久化 */
export function reorderSatellites(ids: string[]): SatelliteView[] {
  let changed = false;
  ids.forEach((id, index) => {
    const rec = known.get(id);
    if (!rec) return;
    if (rec.order !== index) {
      rec.order = index;
      changed = true;
    }
  });
  // 没出现在列表里的（刚绑定、还没 hello 过的）排在最后，保持相对顺序
  let tail = ids.length;
  for (const rec of known.values()) {
    if (ids.includes(rec.id)) continue;
    if (typeof rec.order !== 'number' || rec.order < tail) {
      rec.order = tail;
      changed = true;
    }
    tail += 1;
  }
  if (changed) {
    saveKnown();
    broadcastSatellite();
  }
  return listSatellites();
}

export function listMappings(): MappingView[] {
  return mappings.map(mappingView);
}

// ---------------------------------------------------------------------------
// 端口映射：增删改
// ---------------------------------------------------------------------------

function newId(): string {
  return crypto.randomBytes(6).toString('hex');
}

function validateMapping(body: Record<string, unknown>): string | null {
  const port = (v: unknown): number | null => {
    const n = Number(v);
    return Number.isInteger(n) && n > 0 && n < 65536 ? n : null;
  };
  if (!port(body.bind_port)) return '监听端口无效（1–65535）';
  if (!port(body.target_port)) return '目标端口无效（1–65535）';
  const addr = String(body.bind_addr ?? '').trim() || '127.0.0.1';
  if (!addr || addr.length > 255 || /[\s]/.test(addr)) return '监听地址无效';
  const target = String(body.target_addr ?? '').trim() || '127.0.0.1';
  if (!target || target.length > 255 || /[\s]/.test(target)) return '目标地址无效';
  return null;
}

function normalizeMapping(body: Record<string, unknown>, satelliteId: string): MappingRecord {
  return {
    id: newId(),
    satelliteId,
    name: String(body.name ?? '').trim().slice(0, 64) || `映射 ${body.bind_port}`,
    direction: body.direction === 'forward' ? 'forward' : 'reverse',
    bindAddr: String(body.bind_addr ?? '').trim() || '127.0.0.1',
    bindPort: Number(body.bind_port),
    targetAddr: String(body.target_addr ?? '').trim() || '127.0.0.1',
    targetPort: Number(body.target_port),
    enabled: body.enabled !== false,
  };
}

export function createMapping(body: Record<string, unknown>): { ok: boolean; error?: string; mapping?: MappingView } {
  const err = validateMapping(body);
  if (err) return { ok: false, error: err };
  const satelliteId = String(body.satellite_id ?? '');
  if (!satelliteId) return { ok: false, error: '缺少卫星 id' };
  const m = normalizeMapping(body, satelliteId);
  const conflict = findPortConflict(m.bindAddr, m.bindPort);
  if (conflict) {
    return {
      ok: false,
      error: `${m.bindAddr}:${m.bindPort} 已被映射「${conflict.name}」占用（信标「${
        (known.get(conflict.satelliteId)?.displayName ?? '').trim() ||
        known.get(conflict.satelliteId)?.name ||
        conflict.satelliteId.slice(0, 8)
      }」）`,
    };
  }
  mappings.push(m);
  saveMappings();
  applyMapping(m);
  broadcastSatellite();
  return { ok: true, mapping: mappingView(m) };
}

export function updateMapping(
  id: string,
  body: Record<string, unknown>,
): { ok: boolean; error?: string; mapping?: MappingView } {
  const idx = mappings.findIndex((m) => m.id === id);
  if (idx < 0) return { ok: false, error: '映射不存在' };
  const err = validateMapping(body);
  if (err) return { ok: false, error: err };
  const old = mappings[idx];
  const next: MappingRecord = {
    ...old,
    name: String(body.name ?? '').trim().slice(0, 64) || old.name,
    direction: body.direction === 'forward' ? 'forward' : 'reverse',
    bindAddr: String(body.bind_addr ?? '').trim() || '127.0.0.1',
    bindPort: Number(body.bind_port),
    targetAddr: String(body.target_addr ?? '').trim() || '127.0.0.1',
    targetPort: Number(body.target_port),
    enabled: body.enabled !== false,
  };
  const conflict = findPortConflict(next.bindAddr, next.bindPort, id);
  if (conflict) {
    return {
      ok: false,
      error: `${next.bindAddr}:${next.bindPort} 已被映射「${conflict.name}」占用`,
    };
  }
  mappings[idx] = next;
  saveMappings();
  stopMappingRuntime(old);
  applyMapping(next);
  broadcastSatellite();
  return { ok: true, mapping: mappingView(next) };
}

export function deleteMapping(id: string): boolean {
  const idx = mappings.findIndex((m) => m.id === id);
  if (idx < 0) return false;
  const old = mappings[idx];
  mappings.splice(idx, 1);
  saveMappings();
  stopMappingRuntime(old);
  mappingStatus.delete(id);
  broadcastSatellite();
  return true;
}

export function toggleMapping(id: string, enabled: boolean): boolean {
  const m = mappings.find((x) => x.id === id);
  if (!m) return false;
  m.enabled = enabled;
  saveMappings();
  if (enabled) applyMapping(m);
  else stopMappingRuntime(m);
  broadcastSatellite();
  return true;
}

// ---------------------------------------------------------------------------
// 监听 / 流：服务端侧
// ---------------------------------------------------------------------------

function setStatus(mappingId: string, status: MappingView['status'], error: string | null = null): void {
  mappingStatus.set(mappingId, { status, error });
}

/** 反向映射：在服务端监听 bindAddr:bindPort，有连接就发给卫星去连 target */
function startServerListener(m: MappingRecord): void {
  const conn = conns.get(m.satelliteId);
  if (!conn) {
    setStatus(m.id, 'waiting', '卫星未连接，等它上线后自动监听');
    return;
  }
  const server = net.createServer((socket) => {
    if (!conns.has(m.satelliteId) || !m.enabled) {
      socket.destroy();
      return;
    }
    const stream = registerStream(conn, m, socket, m.id);
    if (!stream) {
      socket.destroy();
      return;
    }
    sendOpen(conn, stream.id, m.targetAddr, m.targetPort);
  });
  server.on('error', (e) => {
    const eaddrinuse = (e as NodeJS.ErrnoException).code === 'EADDRINUSE';
    const attempts = listenRetries.get(m.id) ?? 0;
    const cur = conns.get(m.satelliteId);
    if (eaddrinuse && attempts < 3 && cur) {
      listenRetries.set(m.id, attempts + 1);
      setStatus(m.id, 'waiting', '端口暂时被占用，稍后自动重试');
      broadcastSatellite();
      setTimeout(() => {
        const next = mappings.find((x) => x.id === m.id);
        if (next?.enabled && conns.get(next.satelliteId) === cur) startServerListener(next);
      }, 1000);
      return;
    }
    setStatus(m.id, 'error', `监听 ${m.bindAddr}:${m.bindPort} 失败：${e.message}`);
    broadcastSatellite();
  });
  server.listen(m.bindPort, m.bindAddr, () => {
    setStatus(m.id, 'listening');
    conn.listeners.set(m.id, server);
    broadcastSatellite();
  });
}

function stopServerListener(m: MappingRecord): void {
  const conn = conns.get(m.satelliteId);
  const server = conn?.listeners.get(m.id);
  if (server) {
    server.close();
    conn?.listeners.delete(m.id);
  }
}

function stopMappingRuntime(m: MappingRecord): void {
  stopServerListener(m);
  const conn = conns.get(m.satelliteId);
  if (conn) sendJson(conn, { type: 'unlisten', id: m.id });
  // 只关监听器是不够的：已经建立的连接（服务端 accept 到的 socket、信标 accept 到的
  // 客户端 socket）会继续转发数据，表现为"映射停用了但老连接还能用"。这里把它们一起断掉。
  closeMappingStreams(m);
  setStatus(m.id, 'stopped');
}

/**
 * 断开某条映射上的所有活动连接（停用 / 删除 / 改目标时调用）。
 * sendClose=true 会通知信标一起关，避免只有半条连接被断。
 */
function closeMappingStreams(m: MappingRecord): number {
  const conn = conns.get(m.satelliteId);
  if (!conn) return 0;
  const ids: number[] = [];
  for (const [id, stream] of conn.streams) {
    if (stream.mappingId === m.id) ids.push(id);
  }
  for (const id of ids) closeStream(conn, id, true);
  return ids.length;
}

/** 正向映射：让卫星监听，服务端这边什么也不做，只等卫星发 OPEN */
function startSatelliteListener(m: MappingRecord): void {
  const conn = conns.get(m.satelliteId);
  if (!conn) {
    setStatus(m.id, 'waiting', '卫星未连接，等它上线后自动监听');
    return;
  }
  sendJson(conn, {
    type: 'listen',
    id: m.id,
    addr: m.bindAddr,
    port: m.bindPort,
    target_addr: m.targetAddr,
    target_port: m.targetPort,
  });
  setStatus(m.id, 'waiting');
}

export function applyMapping(m: MappingRecord): void {
  listenRetries.delete(m.id);
  mappingStatus.set(m.id, { status: m.enabled ? 'waiting' : 'stopped', error: null });
  if (!m.enabled) {
    stopMappingRuntime(m);
    return;
  }
  if (m.direction === 'reverse') startServerListener(m);
  else startSatelliteListener(m);
}

/** 分配通道号：奇数留给服务端发起（隧道流 / shell 流），偶数由信标发起 */
function allocStreamId(conn: SatelliteConn): number {
  const id = conn.nextStreamId;
  conn.nextStreamId += 2;
  if (conn.nextStreamId > 0xfffffff0) conn.nextStreamId = 1;
  return id;
}

function registerStream(
  conn: SatelliteConn,
  m: MappingRecord | null,
  socket: net.Socket,
  mappingId: string | null,
): Stream | null {
  const id = allocStreamId(conn);
  const stream: Stream = { id, satelliteId: conn.id, socket, mappingId, paused: false };
  conn.streams.set(id, stream);
  if (mappingId) {
    mappingStreams.set(mappingId, (mappingStreams.get(mappingId) ?? 0) + 1);
    broadcastSatellite();
  }
  socket.on('data', (chunk) => {
    if (!sendData(conn, id, chunk)) socket.pause();
    stream.paused = socket.isPaused();
  });
  socket.on('error', () => closeStream(conn, id, true));
  socket.on('close', () => closeStream(conn, id, false));
  return stream;
}

function unregisterStream(conn: SatelliteConn, id: number): void {
  const stream = conn.streams.get(id);
  if (!stream) return;
  conn.streams.delete(id);
  if (stream.mappingId) {
    const left = Math.max(0, (mappingStreams.get(stream.mappingId) ?? 1) - 1);
    mappingStreams.set(stream.mappingId, left);
    broadcastSatellite();
  }
}

function closeStream(conn: SatelliteConn, id: number, sendClose: boolean): void {
  const stream = conn.streams.get(id);
  if (!stream) return;
  unregisterStream(conn, id);
  if (sendClose) sendFrame(conn, 3, id, Buffer.alloc(0));
  try {
    stream.socket.destroy();
  } catch {
    /* ignore */
  }
}

// ---------------------------------------------------------------------------
// 信标命令行：pty shell 流（服务端发起，信标侧 fork/ConPTY 一个 shell）
// ---------------------------------------------------------------------------

export interface ShellStreamHandle {
  id: number;
  write(data: Buffer): void;
  resize(cols: number, rows: number): void;
  close(): void;
  onData(cb: (chunk: Buffer) => void): void;
  onError(cb: (message: string) => void): void;
  onExit(cb: () => void): void;
}

interface ShellStream {
  id: number;
  conn: SatelliteConn;
  closed: boolean;
  dataCb: ((chunk: Buffer) => void) | null;
  errorCb: ((message: string) => void) | null;
  exitCb: (() => void) | null;
  /** 回调还没注册时的输出先缓存，attach 之后再补发 */
  pending: Buffer[];
  errorMessage: string | null;
  exitDelivered: boolean;
  timer: ReturnType<typeof setTimeout> | null;
}

const SHELL_ACK_TIMEOUT_MS = 10_000;

function deliverShellData(shell: ShellStream, chunk: Buffer): void {
  if (shell.dataCb) shell.dataCb(chunk);
  else shell.pending.push(chunk);
}

function deliverShellError(shell: ShellStream, message: string): void {
  if (shell.errorCb) shell.errorCb(message);
  else shell.errorMessage = message;
}

function finishShell(shell: ShellStream): void {
  if (shell.timer) {
    clearTimeout(shell.timer);
    shell.timer = null;
  }
  if (shell.exitDelivered) return;
  shell.exitDelivered = true;
  shell.conn.shells.delete(shell.id);
  shell.exitCb?.();
}

/**
 * 在信标上打开一个 pty shell，返回给终端会话用的句柄。
 * 信标不在线时同步抛错，由调用方转成终端里的提示。
 */
export function openShellStream(
  satelliteId: string,
  cols: number,
  rows: number,
  paneId = '',
  /** 注入到信标 shell 的环境变量（换行分隔的 KEY=VALUE） */
  env: Record<string, string> = {},
): ShellStreamHandle {
  const conn = conns.get(satelliteId);
  if (!conn || conn.closed || conn.ws.readyState !== WebSocket.OPEN) {
    throw new Error('信标不在线');
  }
  const id = allocStreamId(conn);
  const shell: ShellStream = {
    id,
    conn,
    closed: false,
    dataCb: null,
    errorCb: null,
    exitCb: null,
    pending: [],
    errorMessage: null,
    exitDelivered: false,
    timer: null,
  };
  conn.shells.set(id, shell);
  shell.timer = setTimeout(() => {
    deliverShellError(shell, '信标没有响应 shell 请求');
    shell.closed = true;
    finishShell(shell);
  }, SHELL_ACK_TIMEOUT_MS);

  const envLines = Object.entries(env)
    .filter(([k, v]) => k && v != null && !String(v).includes('\n'))
    .map(([k, v]) => `${k}=${v}`)
    .join('\n');
  sendJson(conn, { type: 'shell', id, cols, rows, pane: paneId, env: envLines });

  return {
    id,
    write: (data: Buffer) => {
      if (shell.closed) return;
      sendFrame(conn, 2, id, data);
    },
    resize: (c: number, r: number) => {
      if (shell.closed) return;
      sendJson(conn, { type: 'shell_resize', id, cols: c, rows: r });
    },
    close: () => {
      if (shell.closed) return;
      shell.closed = true;
      sendFrame(conn, 3, id, Buffer.alloc(0));
      finishShell(shell);
    },
    onData: (cb) => {
      shell.dataCb = cb;
      const queued = shell.pending;
      shell.pending = [];
      for (const chunk of queued) cb(chunk);
    },
    onError: (cb) => {
      shell.errorCb = cb;
      if (shell.errorMessage) {
        const message = shell.errorMessage;
        shell.errorMessage = null;
        cb(message);
      }
    },
    onExit: (cb) => {
      shell.exitCb = cb;
      if (shell.exitDelivered) cb();
    },
  };
}

// ---------------------------------------------------------------------------
// 信标命令行：文件流（bt_upload / bt_download）
// ---------------------------------------------------------------------------

export interface FileStreamHandle {
  id: number;
  /** 写入数据（仅 write 模式；read 模式不写） */
  write(data: Buffer): void;
  /** 正常结束：信标会落盘并回报 file_write_ack */
  finish(): void;
  /** 中止：信标会删掉半成品（read 模式则停止发送） */
  abort(): void;
  /** read 模式：信标送来的分片 */
  onData(cb: (chunk: Buffer) => void): void;
  /** read 模式：信标发来 CLOSE（传输结束） */
  onEnd(cb: () => void): void;
  /** 打开结果（文件是否可读 / 可写） */
  onAck(cb: (info: { ok: boolean; error?: string; size?: number }) => void): void;
  /** write 模式：落盘完成，bytes 为写入字节数 */
  onWritten(cb: (bytes: number) => void): void;
  onError(cb: (message: string) => void): void;
}

export type FileOpenMode = 'read' | 'read_tar' | 'write' | 'write_tar';

export interface FileOpenOptions {
  mode: FileOpenMode;
  /** 单个文件（read / write 模式） */
  path?: string;
  /** 要打包的绝对路径列表（read_tar 模式） */
  paths?: string[];
  /** 上传目标目录（write 模式；信标按本机平台拼上 name） */
  dir?: string;
  /** 上传文件名（write 模式） */
  name?: string;
  /** 断点续传起始偏移：read 时从该字节读，write 时追加到该偏移之后 */
  offset?: number;
}

interface FileStream {
  id: number;
  conn: SatelliteConn;
  mode: FileOpenMode;
  closed: boolean;
  ackCb: ((info: { ok: boolean; error?: string; size?: number }) => void) | null;
  dataCb: ((chunk: Buffer) => void) | null;
  endCb: (() => void) | null;
  writtenCb: ((bytes: number) => void) | null;
  errorCb: ((message: string) => void) | null;
  pending: Buffer[];
  ackReceived: boolean;
  ackError: string | null;
  errorMessage: string | null;
  size: number | null;
  ended: boolean;
  timer: ReturnType<typeof setTimeout> | null;
}

const FILE_ACK_TIMEOUT_MS = 10_000;

function deliverFileData(file: FileStream, chunk: Buffer): void {
  if (file.dataCb) file.dataCb(chunk);
  else file.pending.push(chunk);
}

function settleFile(file: FileStream): void {
  if (file.timer) {
    clearTimeout(file.timer);
    file.timer = null;
  }
  if (file.ended) return;
  file.ended = true;
  file.conn.files.delete(file.id);
}

function finishFile(file: FileStream): void {
  settleFile(file);
  file.endCb?.();
}

function failFile(file: FileStream, message: string): void {
  settleFile(file);
  if (file.errorCb) file.errorCb(message);
  else file.errorMessage = message;
}

/**
 * 在信标上打开一个文件流（下载取文件 / 上传落文件）。
 * 信标不在线时同步抛错，由调用方转成终端里的提示。
 */
export function openFileStream(
  satelliteId: string,
  opts: FileOpenOptions,
): FileStreamHandle {
  const conn = conns.get(satelliteId);
  if (!conn || conn.closed || conn.ws.readyState !== WebSocket.OPEN) {
    throw new Error('信标不在线');
  }
  const id = allocStreamId(conn);
  const file: FileStream = {
    id,
    conn,
    mode: opts.mode,
    closed: false,
    ackCb: null,
    dataCb: null,
    endCb: null,
    writtenCb: null,
    errorCb: null,
    pending: [],
    ackReceived: false,
    ackError: null,
    errorMessage: null,
    size: null,
    ended: false,
    timer: null,
  };
  conn.files.set(id, file);
  file.timer = setTimeout(() => {
    failFile(file, '信标没有响应文件请求');
  }, FILE_ACK_TIMEOUT_MS);

  sendJson(conn, {
    type: 'file_open',
    id,
    mode: opts.mode,
    path: opts.path ?? '',
    paths: opts.paths ?? [],
    dir: opts.dir ?? '',
    name: opts.name ?? '',
    offset: opts.offset ?? 0,
  });

  return {
    id,
    write: (data: Buffer) => {
      if (file.ended) return;
      sendFrame(conn, 2, id, data);
    },
    finish: () => {
      if (file.ended || file.closed) return;
      file.closed = true;
      sendFrame(conn, 3, id, Buffer.alloc(0));
    },
    abort: () => {
      if (file.ended || file.closed) return;
      file.closed = true;
      sendJson(conn, { type: 'file_cancel', id });
      settleFile(file);
    },
    onData: (cb) => {
      file.dataCb = cb;
      const queued = file.pending;
      file.pending = [];
      for (const chunk of queued) cb(chunk);
    },
    onEnd: (cb) => {
      file.endCb = cb;
      if (file.ended && !file.ackError && !file.errorMessage) cb();
    },
    onAck: (cb) => {
      file.ackCb = cb;
      if (file.ackError) {
        const message = file.ackError;
        file.ackError = null;
        cb({ ok: false, error: message });
      } else if (file.ackReceived) {
        cb({ ok: true, size: file.size ?? 0 });
      }
    },
    onWritten: (cb) => {
      file.writtenCb = cb;
    },
    onError: (cb) => {
      file.errorCb = cb;
      if (file.ackError) {
        const message = file.ackError;
        file.ackError = null;
        cb(message);
      } else if (file.errorMessage) {
        const message = file.errorMessage;
        file.errorMessage = null;
        cb(message);
      }
    },
  };
}

// ---------------------------------------------------------------------------
// 信标在线更新：服务端把新的信标程序推给在线信标，信标落盘、替换自身并重启
//   服务端 → 信标  {"type":"update_begin","id":N,"size":M,"ext":"tar.gz|zip","bin":"beacon"}
//   服务端 → 信标  二进制帧 type=4（新程序的压缩包字节）
//   服务端 → 信标  二进制帧 type=3（空帧，表示传完了）
//   信标 → 服务端  {"type":"update_result","id":N,"ok":true|false,"error":"..."}
// ---------------------------------------------------------------------------

const UPDATE_DATA_FRAME = 4;
const UPDATE_CHUNK = 64 * 1024;
const UPDATE_TIMEOUT_MS = 120_000;

export interface UpdateResult {
  ok: boolean;
  error?: string;
}

interface UpdateStream {
  id: number;
  conn: SatelliteConn;
  size: number;
  sent: number;
  ending: boolean;
  finished: boolean;
  resolve: (r: UpdateResult) => void;
  timer: ReturnType<typeof setTimeout> | null;
}

function settleUpdate(update: UpdateStream, result: UpdateResult): void {
  if (update.finished) return;
  update.finished = true;
  if (update.timer) {
    clearTimeout(update.timer);
    update.timer = null;
  }
  update.conn.updates.delete(update.id);
  update.resolve(result);
}

/** 等 WS 发送缓冲降到阈值以下（大文件推送时避免把内存撑爆） */
function waitWsDrain(conn: SatelliteConn, limit = 2 * 1024 * 1024): Promise<void> {
  return new Promise((resolve) => {
    const tick = (): void => {
      if (conn.closed || conn.ws.readyState !== WebSocket.OPEN) {
        resolve();
        return;
      }
      if (conn.ws.bufferedAmount <= limit) {
        resolve();
        return;
      }
      setTimeout(tick, 15);
    };
    tick();
  });
}

/**
 * 把新的信标程序（压缩包）推给在线信标。
 * 信标收到后解压、校验、覆盖自身并重启；resolve 的是信标回报的结果。
 * 信标不在线、连接断开或超时会 reject。
 */
export async function startBeaconUpdate(
  satelliteId: string,
  pkg: { data: Buffer; ext: string; binName: string },
): Promise<UpdateResult> {
  const conn = conns.get(satelliteId);
  if (!conn || conn.closed || conn.ws.readyState !== WebSocket.OPEN) {
    throw new Error('信标不在线，无法更新');
  }
  const id = allocStreamId(conn);
  const done = new Promise<UpdateResult>((resolve) => {
    const update: UpdateStream = {
      id,
      conn,
      size: pkg.data.length,
      sent: 0,
      ending: false,
      finished: false,
      resolve,
      timer: null,
    };
    conn.updates.set(id, update);
    update.timer = setTimeout(() => {
      sendJson(conn, { type: 'update_cancel', id });
      settleUpdate(update, { ok: false, error: '信标没有回报更新结果（超时）' });
    }, UPDATE_TIMEOUT_MS);
  });

  sendJson(conn, {
    type: 'update_begin',
    id,
    size: pkg.data.length,
    ext: pkg.ext,
    bin: pkg.binName,
  });

  void (async () => {
    for (let off = 0; off < pkg.data.length; off += UPDATE_CHUNK) {
      const update = conn.updates.get(id);
      if (!update || update.finished || conn.closed) return;
      await waitWsDrain(conn);
      sendFrame(conn, UPDATE_DATA_FRAME, id, pkg.data.subarray(off, off + UPDATE_CHUNK));
      update.sent = Math.min(off + UPDATE_CHUNK, pkg.data.length);
    }
    const update = conn.updates.get(id);
    if (!update || update.finished || conn.closed) return;
    update.ending = true;
    sendFrame(conn, 3, id, Buffer.alloc(0));
  })();

  return done;
}

// ---------------------------------------------------------------------------
// WS 帧封装
// ---------------------------------------------------------------------------

function sendFrame(
  conn: SatelliteConn,
  type: number,
  streamId: number,
  payload: Buffer,
  bufferLimit = 4 * 1024 * 1024,
): boolean {
  if (conn.ws.readyState !== WebSocket.OPEN) return false;
  const frame = Buffer.allocUnsafe(6 + payload.length);
  frame[0] = 0x8b;
  frame[1] = type;
  frame.writeUInt32LE(streamId >>> 0, 2);
  payload.copy(frame, 6);
  conn.ws.send(frame, { binary: true });
  return conn.ws.bufferedAmount < bufferLimit;
}

function sendData(conn: SatelliteConn, streamId: number, data: Buffer): boolean {
  return sendFrame(conn, 2, streamId, data);
}

function sendOpen(conn: SatelliteConn, streamId: number, addr: string, port: number): void {
  sendFrame(conn, 1, streamId, Buffer.from(JSON.stringify({ addr, port }), 'utf8'));
}

function sendJson(conn: SatelliteConn, payload: Record<string, unknown>): void {
  if (conn.ws.readyState === WebSocket.OPEN) conn.ws.send(JSON.stringify(payload));
}

/** 设备发来 OPEN：服务端去连目标，转发数据 */
function handleOpen(conn: SatelliteConn, streamId: number, payload: Buffer): void {
  let target: { addr?: string; port?: number; mapping?: string } = {};
  try {
    target = JSON.parse(payload.toString('utf8')) as {
      addr?: string;
      port?: number;
      mapping?: string;
    };
  } catch {
    /* ignore */
  }
  const addr = String(target.addr ?? '').trim();
  const port = Number(target.port);
  if (!addr || !Number.isInteger(port) || port <= 0 || port > 65535) {
    sendFrame(conn, 3, streamId, Buffer.alloc(0));
    return;
  }
  const socket = net.connect({ host: addr, port });
  socket.setNoDelay(true);
  // 信标在 OPEN 里带上映射 id（旧版信标没有），这样面板的「活动连接」才数得准
  const mapping = target.mapping ? mappings.find((x) => x.id === target.mapping) : undefined;
  const owning = mapping && mapping.satelliteId === conn.id ? mapping : null;
  // 映射已停用 / 已删除 / 不属于这台信标：别再放行，否则刚停用的映射还能新建连接
  if (target.mapping && (!owning || !owning.enabled)) {
    sendFrame(conn, 3, streamId, Buffer.alloc(0));
    return;
  }
  const stream: Stream = {
    id: streamId,
    satelliteId: conn.id,
    socket,
    mappingId: owning?.id ?? null,
    paused: false,
  };
  conn.streams.set(streamId, stream);
  if (owning) {
    mappingStreams.set(owning.id, (mappingStreams.get(owning.id) ?? 0) + 1);
    broadcastSatellite();
  }
  socket.on('connect', () => {
    /* 等数据 */
  });
  socket.on('data', (chunk) => {
    if (!sendData(conn, streamId, chunk)) socket.pause();
  });
  socket.on('error', () => closeStream(conn, streamId, true));
  socket.on('close', () => closeStream(conn, streamId, false));
}

// ---------------------------------------------------------------------------
// ---------------------------------------------------------------------------
// 解除绑定
// ---------------------------------------------------------------------------

/** 解除某信标的 (id, token) 绑定：断开连接并通知其退出；之后再连会被拒绝 */
/** 面板改名：更新在线连接和持久化记录；空名/超长返回 null */
export function renameSatellite(id: string, name: string): boolean | null {
  const trimmed = name.trim();
  if (!trimmed || trimmed.length > 64) return null;
  const rec = known.get(id);
  const conn = conns.get(id);
  if (!rec && !conn) return false;
  const displayName = trimmed;
  if (rec) {
    known.set(id, { ...rec, displayName });
    saveKnown();
  }
  if (conn) conn.name = displayName;
  broadcastSatellite();
  return true;
}

export function unbindSatellite(id: string): boolean {
  const conn = conns.get(id);
  let found = false;
  if (conn) {
    found = true;
    try {
      conn.ws.send(JSON.stringify({ type: 'error', message: '该信标已被服务端解除绑定，程序将退出', fatal: true, id }));
    } catch {
      /* ignore */
    }
    try {
      conn.ws.close(4003, 'unbound');
    } catch {
      /* ignore */
    }
  }
  if (known.delete(id)) {
    found = true;
    saveKnown();
  }
  // 解除绑定后这些映射再也连不上了：直接删掉，别让它们继续占着端口号
  const dead = mappings.filter((m) => m.satelliteId === id);
  for (const m of dead) {
    stopMappingRuntime(m);
    mappingStatus.delete(m.id);
  }
  if (dead.length > 0) {
    mappings = mappings.filter((m) => m.satelliteId !== id);
    saveMappings();
  }
  broadcastSatellite();
  return found;
}

// WS 握手 / 升级
// ---------------------------------------------------------------------------

export function handleSatelliteUpgrade(
  req: IncomingMessage,
  socket: Duplex,
  head: Buffer,
): void {
  const url = new URL(req.url ?? '/', 'http://localhost');
  const provided = String(url.searchParams.get('token') ?? req.headers['x-satellite-token'] ?? '');
  // 令牌会随绑定轮换：已绑定的信标用的是各自的历史令牌，这里只做格式门禁，
  // 真正的身份校验在 hello 里按 (id, token) 绑定进行
  // 4 位数字 = 邀请码；8 位以上 = 共享/专属令牌
  if (!provided || provided.length < 4 || provided.length > 128) {
    socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
    socket.destroy();
    return;
  }
  satelliteWss.handleUpgrade(req, socket, head, (ws) => {
    satelliteWss.emit('connection', ws, req);
  });
}

const satelliteWss = new WebSocketServer({ noServer: true });

satelliteWss.on('connection', (ws: WebSocket, req: IncomingMessage) => {
  // 信标一般经反向代理（nginx/code-server）进来，remoteAddress 会是 127.0.0.1；
  // 取 X-Forwarded-For 的第一个地址作为真实来源 IP
  const fwd = String(req.headers['x-forwarded-for'] ?? '').split(',')[0].trim();
  const remote = String(fwd || req.socket.remoteAddress || '').replace(/^::ffff:/, '');
  let conn: SatelliteConn | null = null;

  const fail = (message: string): void => {
    try {
      ws.send(JSON.stringify({ type: 'error', message }));
    } catch {
      /* ignore */
    }
    ws.close(4001, message.slice(0, 120));
  };

  /** 致命错误：客户端收到后应打印并退出，不再重连 */
  const failFatal = (id: string, message: string): void => {
    try {
      ws.send(JSON.stringify({ type: 'error', message, fatal: true, id }));
    } catch {
      /* ignore */
    }
    ws.close(4003, message.slice(0, 120));
  };

  ws.on('error', () => ws.terminate());
  ws.on('message', (raw, isBinary) => {
    if (!conn) {
      // 第一条消息必须是 hello
      if (isBinary) {
        fail('先发 hello');
        return;
      }
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(raw.toString()) as Record<string, unknown>;
      } catch {
        fail('hello 不是合法 JSON');
        return;
      }
      if (msg.type !== 'hello') {
        fail('先发 hello');
        return;
      }
      const id = String(msg.id ?? '').trim();
      if (!/^[A-Za-z0-9_-]{6,64}$/.test(id)) {
        fail('卫星 id 无效');
        return;
      }
      const providedToken = String(msg.token ?? '');
      const rec = known.get(id);
      const enroll = providedToken === satelliteToken();  // 当前共享令牌 = 新接入/重新绑定
      // 邀请码：只查不消费，等所有校验通过后再真正消费（避免失败时白用掉一个码）
      const inviteRec = rec && rec.token === providedToken ? undefined : usableInvite(providedToken);
      if (rec && rec.token && providedToken === rec.token) {
        // 已绑定且令牌一致：重连（邀请码绑定后的重连也走这里）
      } else if (inviteRec) {
        if (rec && rec.token) {
          // 邀请码只给未绑定的新设备：已有绑定的 id 不能拿邀请码顶掉，否则等于绕过解绑
          failFatal(id, '该 id 已绑定其他令牌，不能再用邀请码；请先在面板解除该信标，或用另一台设备');
          return;
        }
      } else if (rec && rec.token && providedToken !== rec.token && !enroll) {
        failFatal(id, '该 id 已绑定其他令牌，且提供的令牌不是当前接入令牌；如需重绑请先在面板上解除该信标');
        return;
      } else if (!providedToken || (!rec && !enroll)) {
        failFatal(id, '接入令牌无效或该信标已被解除绑定');
        return;
      } else {
        // 新接入：把当前共享令牌绑定到该 id，然后服务端自动换一个新共享令牌给其他信标用
        if (enroll) rotateToken();
      }
      const finalToken = providedToken;
      // 邀请码绑定：一码一机，消费后它本身成为该信标的专属令牌（不再过期，直到面板解绑），
      // 信标名固定为「名称(邀请码)」，之后重连不会被信标自报名覆盖
      const invited = inviteRec ? consumeInvite(providedToken) : undefined;
      const invitedName = invited ? `${invited.name}(${invited.code})` : '';
      // 面板改过名的信标：显示名以面板为准，信标侧再自报也不覆盖
      const displayName = (rec?.displayName ?? '').trim() || invitedName;
      const name = displayName || String(msg.name ?? '').trim().slice(0, 64) || id.slice(0, 8);
      conn = {
        id,
        name,
        os: String(msg.os ?? 'unknown').slice(0, 32),
        arch: String(msg.arch ?? 'unknown').slice(0, 32),
        version: String(msg.version ?? '').slice(0, 32) || '1.0.0',
        host: remote,
        lanIp: sanitizeIp(msg.lan_ip),
        ws,
        connectedAt: Date.now(),
        lastSeen: Date.now(),
        streams: new Map(),
        shells: new Map(),
        files: new Map(),
        updates: new Map(),
        caps: parseCaps(msg.caps),
        listeners: new Map(),
        nextStreamId: 1,
        pingTimer: null,
        latencyWait: null,
        closed: false,
      };
      // 同一 id 再连（比如更新重启、换目录又跑了一个副本）：关掉旧连接，避免列表里出现重复
      const prev = conns.get(id);
      if (prev && prev.ws !== ws) {
        // 旧连接的监听要同步关掉：close 事件是异步的，不等它的话新连接重绑端口会撞
        // EADDRINUSE，映射就一直卡在异常/等待中
        for (const [, server] of prev.listeners) {
          try {
            server.close();
          } catch {
            /* ignore */
          }
        }
        prev.listeners.clear();
        try {
          prev.ws.close(4004, '重复连接');
        } catch {
          /* ignore */
        }
      }
      conns.set(id, conn);
      known.set(id, {
        // 保留历史字段（特别是拖动排序的 order）：重连不能把顺序丢掉；
        // 新接入的信标没有历史，排在现有顺序末尾
        ...rec,
        order: typeof rec?.order === 'number' ? rec.order : nextKnownOrder(),
        id,
        token: finalToken,
        name,
        os: conn.os,
        arch: conn.arch,
        version: conn.version,
        caps: conn.caps,
        host: remote,
        lan_ip: conn.lanIp || rec?.lan_ip,
        last_seen: Date.now(),
        displayName: displayName || undefined,
      });
      saveKnown();
      if (invited) {
        console.log(`[satellite] 邀请码 ${invited.code} 已被使用，绑定为信标「${invitedName}」（id ${id}）`);
      }
      ws.send(JSON.stringify({ type: 'hello_ok', server: 'browser-terminal', id, token: finalToken }));
      // 给新连上的卫星下发所有启用的映射
      for (const m of mappings) {
        if (m.satelliteId !== id || !m.enabled) continue;
        mappingStatus.set(m.id, { status: 'waiting', error: null });
        if (m.direction === 'reverse') startServerListener(m);
        else startSatelliteListener(m);
      }
      conn.pingTimer = setInterval(() => {
        if (!conn) return;
        if (Date.now() - conn.lastSeen > 60_000) {
          try {
            ws.close(4002, '心跳超时');
          } catch {
            /* ignore */
          }
          return;
        }
        // 正在测响应时先不发心跳，免得 pong 对不上号
        if (conn.latencyWait) return;
        sendJson(conn, { type: 'ping' });
      }, 15_000);
      broadcastSatellite();
      return;
    }
    conn.lastSeen = Date.now();
    if (!isBinary) {
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(raw.toString()) as Record<string, unknown>;
      } catch {
        return;
      }
      if (msg.type === 'pong') {
        const wait = conn.latencyWait;
        if (wait) {
          conn.latencyWait = null;
          wait.resolve(Math.max(0, Date.now() - wait.sentAt));
        }
        return;
      }
      if (msg.type === 'ping') {
        sendJson(conn, { type: 'pong' });
        return;
      }
      if (msg.type === 'speed_stat') {
        if (process.env.BT_SPEED_DEBUG) {
          console.log('[speed] stat id=%s bytes=%s want=%s', msg.id, msg.bytes, speedTest?.id);
        }
        const sid = Number(msg.id ?? 0);
        const bytes = Number(msg.bytes ?? 0);
        if (
          speedTest &&
          speedTest.running &&
          speedTest.satelliteId === conn.id &&
          speedTest.id === sid &&
          Number.isFinite(bytes)
        ) {
          // 只增不减：乱序到达的旧统计不能把计数拉回去
          speedTest.bytes = Math.max(speedTest.bytes, bytes);
        }
        return;
      }
      if (msg.type === 'shell_ack') {
        const id = Number(msg.id ?? 0);
        const shell = conn.shells.get(id);
        if (!shell) return;
        if (shell.timer) {
          clearTimeout(shell.timer);
          shell.timer = null;
        }
        if (!msg.ok) {
          deliverShellError(shell, String(msg.error ?? '信标启动 shell 失败'));
          shell.closed = true;
          finishShell(shell);
        }
        return;
      }
      if (msg.type === 'file_open_ack') {
        const id = Number(msg.id ?? 0);
        const file = conn.files.get(id);
        if (!file) return;
        if (file.timer) {
          clearTimeout(file.timer);
          file.timer = null;
        }
        if (!msg.ok) {
          const message = String(msg.error ?? '信标打开文件失败');
          settleFile(file);
          if (file.ackCb) file.ackCb({ ok: false, error: message });
          else if (file.errorCb) file.errorCb(message);
          else file.ackError = message;
        } else {
          file.size = Number(msg.size ?? 0);
          file.ackReceived = true;
          if (file.ackCb) {
            const cb = file.ackCb;
            file.ackCb = null;
            cb({ ok: true, size: file.size });
          }
        }
        return;
      }
      if (msg.type === 'file_write_ack') {
        const id = Number(msg.id ?? 0);
        const file = conn.files.get(id);
        if (!file) return;
        const bytes = Number(msg.bytes ?? 0);
        const ok = msg.ok !== false;
        if (file.writtenCb) file.writtenCb(bytes);
        if (ok) finishFile(file);
        else failFile(file, String(msg.error ?? '信标写入文件失败'));
        return;
      }
      if (msg.type === 'update_result') {
        const id = Number(msg.id ?? 0);
        const update = conn.updates.get(id);
        if (!update) return;
        settleUpdate(update, {
          ok: msg.ok !== false,
          error: typeof msg.error === 'string' && msg.error ? msg.error : undefined,
        });
        return;
      }
      if (msg.type === 'fs_list_ack') {
        const listId = Number(msg.id ?? 0);
        const waiter = fsListWaiters.get(listId);
        if (!waiter) return;
        fsListWaiters.delete(listId);
        clearTimeout(waiter.timer);
        if (msg.ok === false) {
          waiter.reject(new Error(String(msg.error ?? '列目录失败')));
          return;
        }
        const rawEntries = Array.isArray(msg.entries) ? (msg.entries as Record<string, unknown>[]) : [];
        const entries: BeaconFsEntry[] = rawEntries
          .map((e) => ({
            name: String(e.name ?? ''),
            type: e.type === 'dir' ? ('dir' as const) : ('file' as const),
            size: Number(e.size ?? 0),
            mtime: Number(e.mtime ?? 0),
          }))
          .filter((e) => e.name && e.name !== '.' && e.name !== '..');
        waiter.resolve({
          path: String(msg.path ?? ''),
          home: String(msg.home ?? ''),
          sep: String(msg.sep ?? '/'),
          entries,
        });
        return;
      }
      if (msg.type === 'listen_ack') {
        const id = String(msg.id ?? '');
        const m = mappings.find((x) => x.id === id);
        if (!m) return;
        if (msg.ok) {
          listenRetries.delete(id);
          setStatus(m.id, 'listening');
          broadcastSatellite();
          return;
        }
        // 信标刚重启时，新进程可能撞上还没退出的旧进程占的端口：稍后重发 listen
        const attempts = listenRetries.get(id) ?? 0;
        if (m.enabled && attempts < 3 && conns.get(m.satelliteId) === conn) {
          listenRetries.set(id, attempts + 1);
          setStatus(m.id, 'waiting', '信标正在重启，稍后自动重试');
          broadcastSatellite();
          setTimeout(() => {
            const next = mappings.find((x) => x.id === m.id);
            if (next?.enabled && conns.get(next.satelliteId) === conn) startSatelliteListener(next);
          }, 1000);
          return;
        }
        setStatus(m.id, 'error', String(msg.error ?? '卫星监听失败'));
        broadcastSatellite();
        return;
      }
      return;
    }
    // 二进制帧
    const buf = raw as Buffer;
    if (buf.length < 6 || buf[0] !== 0x8b) return;
    const type = buf[1];
    const streamId = buf.readUInt32LE(2);
    const payload = buf.subarray(6);
    if (type === 5) {
      if (
        speedTest &&
        speedTest.running &&
        speedTest.satelliteId === conn.id &&
        speedTest.id === streamId
      ) {
        speedTest.bytes += payload.length;
      }
      return;
    }
    if (type === 1) {
      handleOpen(conn, streamId, payload);
      return;
    }
    // 信标命令行标签的 shell 流：和端口映射流共用帧格式，但不在 conn.streams 里
    const shell = conn.shells.get(streamId);
    if (shell) {
      if (type === 2) deliverShellData(shell, payload);
      else if (type === 3) {
        shell.closed = true;
        finishShell(shell);
      }
      return;
    }
    // 文件流（bt_upload / bt_download）：read 模式信标只发数据帧 + CLOSE，
    // write 模式由服务端发数据帧，信标用 file_write_ack 收尾
    const file = conn.files.get(streamId);
    if (file) {
      if (type === 2 && file.mode !== 'write') deliverFileData(file, payload);
      else if (type === 3 && file.mode !== 'write') finishFile(file);
      return;
    }
    const stream = conn.streams.get(streamId);
    if (!stream) return;
    if (type === 2) {
      const ok = stream.socket.write(payload);
      if (!ok) stream.socket.once('drain', () => {});
      return;
    }
    if (type === 3) closeStream(conn, streamId, false);
  });

  ws.on('close', () => {
    if (!conn) return;
    conn.closed = true;
    if (speedTest && speedTest.satelliteId === conn.id) stopSpeedTest();
    if (conn.pingTimer) clearInterval(conn.pingTimer);
    if (conns.get(conn.id) === conn) conns.delete(conn.id);
    for (const [id] of conn.streams) {
      const s = conn.streams.get(id);
      try {
        s?.socket.destroy();
      } catch {
        /* ignore */
      }
      conn.streams.delete(id);
    }
    for (const shell of conn.shells.values()) finishShell(shell);
    conn.shells.clear();
    for (const file of conn.files.values()) { settleFile(file); file.errorCb?.('信标连接已断开'); }
    conn.files.clear();
    for (const update of [...conn.updates.values()]) {
      settleUpdate(update, { ok: false, error: '信标在更新过程中断开（可能正在重启）' });
    }
    conn.updates.clear();
    for (const [, server] of conn.listeners) server.close();
    conn.listeners.clear();
    // 旧连接晚到的 close（更新重启时新旧连接会交替）不能把新连接刚恢复好的映射状态
    // 改回「等待中」——那时没有重发监听的流程，映射会永远卡在等待中
    const stillActive = conns.get(conn.id) === conn;
    if (stillActive) {
      for (const m of mappings) {
        if (m.satelliteId === conn.id) setStatus(m.id, 'waiting', '卫星离线，等它上线');
      }
    }
    known.get(conn.id) && (known.get(conn.id)!.last_seen = Date.now());
    saveKnown();
    try {
      satelliteOfflineHandler?.(conn.id);
    } catch {
      /* ignore */
    }
    broadcastSatellite();
  });
});

// ---------------------------------------------------------------------------
// 下载目标清单
// ---------------------------------------------------------------------------

export interface BuildTarget {
  target: string;
  os: 'linux' | 'windows';
  arch: 'amd64' | 'arm64' | 'armv7';
  file: string;
  size: number;
  sha256: string;
}

let cachedTargets: { at: number; list: BuildTarget[] } = { at: 0, list: [] };

export function listBuildTargets(): BuildTarget[] {
  if (Date.now() - cachedTargets.at < 3000) return cachedTargets.list;
  const list: BuildTarget[] = [];
  try {
    for (const dir of fs.readdirSync(distDir)) {
      const full = path.join(distDir, dir);
      if (!fs.statSync(full).isDirectory()) continue;
      const bin = path.join(full, process.platform === 'win32' ? 'beacon.exe' : 'beacon');
      const exe = fs.existsSync(bin) ? bin : path.join(full, 'beacon.exe');
      if (!fs.existsSync(exe)) continue;
      const stat = fs.statSync(exe);
      const parts = dir.split('-');
      const osName = parts[0] === 'windows' ? 'windows' : 'linux';
      const arch = parts[1] === 'arm64' ? 'arm64' : parts[1] === 'armv7' ? 'armv7' : 'amd64';
      const sha256 = crypto
        .createHash('sha256')
        .update(fs.readFileSync(exe))
        .digest('hex');
      list.push({
        target: dir,
        os: osName as BuildTarget['os'],
        arch: arch as BuildTarget['arch'],
        file: exe,
        size: stat.size,
        sha256,
      });
    }
  } catch {
    /* 还没构建过 */
  }
  const order = ['linux-amd64', 'linux-arm64', 'linux-armv7', 'windows-amd64', 'windows-arm64'];
  list.sort((a, b) => order.indexOf(a.target) - order.indexOf(b.target));
  cachedTargets = { at: Date.now(), list };
  return list;
}

/** 卫星上线后自动恢复映射（进程重启时也调用） */
export function restoreMappings(): void {
  for (const m of mappings) applyMapping(m);
}

/**
 * 启动时清理"所属信标已不存在"的失效映射（信标重装会换 id，旧映射会永远挂着）。
 * 要放在模块全部初始化之后调用（比如 index.ts 里 restoreMappings 之前），
 * 因为清空映射时会顺带停掉它残留的监听器。
 */
export function cleanupOrphanMappings(): void {
  const dropped = dropOrphanMappings();
  if (dropped > 0) {
    console.log(`[satellite] 已清理 ${dropped} 条所属信标不存在的失效端口映射`);
  }
}
