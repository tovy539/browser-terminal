/**
 * 端口映射：全局「源设备 → 目标设备」模型。
 *
 *   source: 监听端（本机 / 某台信标），端口开在这台设备上
 *   target: 目标端（本机 / 某台信标），流量最终到达这台设备的 targetAddr:targetPort
 *
 * 本机源端用 net.Server；信标源端复用 beacon 的 listen/OPEN 协议；
 * 信标目标端复用服务端 → 信标的 OPEN/DATA/CLOSE 通道；两端在服务端桥接。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  cleanupCloudflaredAccessListener,
  cleanupCloudflaredMappingOnDevice,
  cloudflaredHoleView,
  isCloudflaredHoleActive,
  startCloudflaredHole,
  stopCloudflaredHole,
  stopCloudflaredHolesForSatellite,
  type CloudflaredHoleSpec,
  type CloudflaredHoleView,
} from './cloudflared-holes.js';
import {
  beaconListen,
  beaconUnlisten,
  isSatelliteOnline,
  listSatellites,
  openBeaconTunnel,
  setBeaconListenAckHandler,
  setBeaconOpenHandler,
  setSatelliteLifecycleHooks,
  type BeaconListenAck,
  type BeaconOpenRequest,
  type BeaconTunnel,
  type SatelliteView,
} from './satellite.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = process.env.SM_ROOT
  ? path.resolve(process.env.SM_ROOT)
  : path.resolve(__dirname, '..');
const dataDir = path.join(rootDir, 'data');
const MAPPINGS_FILE = path.join(dataDir, 'port-mappings.json');
const LEGACY_MAPPINGS_FILE = path.join(dataDir, 'satellite-mappings.json');

// ---------------------------------------------------------------------------
// 类型
// ---------------------------------------------------------------------------

export type DeviceKind = 'local' | 'beacon';

/** 设备引用。当前只支持本机和信标；SSH 后续再加。 */
export type DeviceRef =
  | { kind: 'local' }
  | { kind: 'beacon'; satelliteId: string };

export type MappingMode = 'direct' | 'cloudflared';

interface PortMappingRecord {
  id: string;
  name: string;
  mode: MappingMode;
  source: DeviceRef;
  bindAddr: string;
  bindPort: number;
  target: DeviceRef;
  targetAddr: string;
  targetPort: number;
  enabled: boolean;
  /** 内部临时映射（远控传输等），不持久化、不在普通列表展示 */
  internal?: boolean;
}

export interface DeviceView {
  kind: DeviceKind;
  /** local 为 null，beacon 为 satelliteId */
  id: string | null;
  name: string;
  online: boolean;
}

export interface PortMappingView {
  id: string;
  name: string;
  mode: MappingMode;
  source: DeviceView;
  bind_addr: string;
  bind_port: number;
  target: DeviceView;
  target_addr: string;
  target_port: number;
  enabled: boolean;
  status: 'stopped' | 'listening' | 'waiting' | 'error';
  error: string | null;
  active_streams: number;
  /** 源设备或目标设备已经不存在（信标被解绑/换了 id） */
  orphan: boolean;
  /** 打洞模式的实时状态；直接映射为 undefined */
  hole?: CloudflaredHoleView;
}

export interface DeviceCatalog {
  local: { name: string; hostname: string };
  beacons: {
    id: string;
    name: string;
    os: string;
    arch: string;
    version: string;
    connected: boolean;
  }[];
}

// ---------------------------------------------------------------------------
// 持久化与迁移
// ---------------------------------------------------------------------------

function validPort(v: unknown): v is number {
  const n = Number(v);
  return Number.isInteger(n) && n > 0 && n < 65536;
}

function validAddr(v: unknown): string | null {
  const s = String(v ?? '').trim();
  if (!s || s.length > 255 || /\s/.test(s)) return null;
  return s;
}

function normalizeDevice(value: unknown): DeviceRef | null {
  if (!value || typeof value !== 'object') return null;
  const o = value as Record<string, unknown>;
  if (o.kind === 'local') return { kind: 'local' };
  if (o.kind === 'beacon') {
    const id = String(o.satelliteId ?? o.satellite_id ?? '').trim();
    return id ? { kind: 'beacon', satelliteId: id } : null;
  }
  return null;
}

function normalizeRecord(raw: unknown): PortMappingRecord | null {
  if (!raw || typeof raw !== 'object') return null;
  const o = raw as Record<string, unknown>;
  const id = String(o.id ?? '').trim();
  const source = normalizeDevice(o.source);
  const target = normalizeDevice(o.target);
  const bindAddr = validAddr(o.bindAddr ?? o.bind_addr) ?? '127.0.0.1';
  const targetAddr = validAddr(o.targetAddr ?? o.target_addr) ?? '127.0.0.1';
  const bindPort = Number(o.bindPort ?? o.bind_port);
  const targetPort = Number(o.targetPort ?? o.target_port);
  if (!id || !source || !target || !validPort(bindPort) || !validPort(targetPort)) return null;
  const name = String(o.name ?? '').trim().slice(0, 64) || `映射 ${bindPort}`;
  return {
    id,
    name,
    mode: o.mode === 'cloudflared' ? 'cloudflared' : 'direct',
    source,
    bindAddr,
    bindPort,
    target,
    targetAddr,
    targetPort,
    enabled: o.enabled !== false,
    internal: o.internal === true,
  };
}

/** 旧数据：reverse = 本机监听 → 信标目标；forward = 信标监听 → 本机目标 */
function fromLegacy(raw: unknown): PortMappingRecord | null {
  if (!raw || typeof raw !== 'object') return null;
  const o = raw as Record<string, unknown>;
  const id = String(o.id ?? '').trim();
  const satelliteId = String(o.satelliteId ?? '').trim();
  if (!id || !satelliteId) return null;
  const bindAddr = validAddr(o.bindAddr) ?? '127.0.0.1';
  const targetAddr = validAddr(o.targetAddr) ?? '127.0.0.1';
  const bindPort = Number(o.bindPort);
  const targetPort = Number(o.targetPort);
  if (!validPort(bindPort) || !validPort(targetPort)) return null;
  const forward = o.direction === 'forward';
  return {
    id,
    name: String(o.name ?? '').trim().slice(0, 64) || `映射 ${bindPort}`,
    mode: 'direct',
    source: forward ? { kind: 'beacon', satelliteId } : { kind: 'local' },
    bindAddr,
    bindPort,
    target: forward ? { kind: 'local' } : { kind: 'beacon', satelliteId },
    targetAddr,
    targetPort,
    enabled: o.enabled !== false,
  };
}

function writeMappings(list: PortMappingRecord[]): void {
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(MAPPINGS_FILE, JSON.stringify({ version: 2, mappings: list }, null, 2), {
    mode: 0o600,
  });
}

function loadMappings(): PortMappingRecord[] {
  // 新文件优先
  try {
    if (fs.existsSync(MAPPINGS_FILE)) {
      const raw = JSON.parse(fs.readFileSync(MAPPINGS_FILE, 'utf8')) as unknown;
      const list = Array.isArray(raw)
        ? raw
        : raw && typeof raw === 'object' && Array.isArray((raw as { mappings?: unknown }).mappings)
          ? ((raw as { mappings: unknown[] }).mappings)
          : [];
      return list.map(normalizeRecord).filter((m): m is PortMappingRecord => Boolean(m));
    }
  } catch (e) {
    console.error(`[port-mapping] 读取 ${MAPPINGS_FILE} 失败：`, e);
  }
  // 旧文件迁移
  try {
    if (fs.existsSync(LEGACY_MAPPINGS_FILE)) {
      const raw = JSON.parse(fs.readFileSync(LEGACY_MAPPINGS_FILE, 'utf8')) as unknown;
      if (Array.isArray(raw)) {
        const list = raw.map(fromLegacy).filter((m): m is PortMappingRecord => Boolean(m));
        writeMappings(list);
        console.log(`[port-mapping] 已从 satellite-mappings.json 迁移 ${list.length} 条映射`);
        return list;
      }
    }
  } catch (e) {
    console.error('[port-mapping] 迁移旧映射失败：', e);
  }
  return [];
}

let mappings: PortMappingRecord[] = [];

function saveMappings(): void {
  writeMappings(mappings.filter((m) => !m.internal));
}

// ---------------------------------------------------------------------------
// 隧道抽象：本机 socket 和信标 WS 通道都包装成同一套接口
// ---------------------------------------------------------------------------

const LOW_WATER = 128 * 1024;
const MAX_QUEUE_BYTES = 8 * 1024 * 1024;

interface Tunnel {
  write(data: Buffer): boolean;
  bufferedAmount(): number;
  /** 返回 true 表示确实暂停了对端（本机 socket）；信标 WS 流无法单独暂停，返回 false */
  pause(): boolean;
  resume(): void;
  close(): void;
  onData(cb: (chunk: Buffer) => void): void;
  onClose(cb: () => void): void;
  onDrain(cb: () => void): void;
}

class SocketTunnel implements Tunnel {
  private dataCb: ((chunk: Buffer) => void) | null = null;
  private closeCb: (() => void) | null = null;
  private drainCb: (() => void) | null = null;
  private pending: Buffer[] = [];
  private closed = false;

  constructor(private readonly socket: net.Socket) {
    socket.setNoDelay(true);
    socket.on('data', (chunk: Buffer) => {
      if (this.dataCb) this.dataCb(chunk);
      else this.pending.push(chunk);
    });
    socket.on('drain', () => {
      const cb = this.drainCb;
      this.drainCb = null;
      cb?.();
    });
    socket.on('error', () => {
      /* close 事件会跟着来，由 Bridge 统一收尾 */
    });
    socket.on('close', () => {
      this.closed = true;
      this.closeCb?.();
    });
  }

  write(data: Buffer): boolean {
    if (this.closed) return false;
    return this.socket.write(data);
  }
  bufferedAmount(): number {
    return this.socket.writableLength;
  }
  pause(): boolean {
    if (!this.closed) this.socket.pause();
    return true;
  }
  resume(): void {
    if (!this.closed) this.socket.resume();
  }
  close(): void {
    if (this.closed) return;
    this.closed = true;
    try {
      this.socket.destroy();
    } catch {
      /* ignore */
    }
  }
  onData(cb: (chunk: Buffer) => void): void {
    this.dataCb = cb;
    if (this.pending.length > 0) {
      const pending = this.pending;
      this.pending = [];
      for (const chunk of pending) cb(chunk);
    }
  }
  onClose(cb: () => void): void {
    this.closeCb = cb;
    if (this.closed) queueMicrotask(cb);
  }
  onDrain(cb: () => void): void {
    if (this.closed) return;
    this.drainCb = cb;
  }
}

class BeaconTunnelAdapter implements Tunnel {
  private dataCb: ((chunk: Buffer) => void) | null = null;
  private closeCb: (() => void) | null = null;
  private pending: Buffer[] = [];
  private closed = false;
  private drainTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(private readonly tunnel: BeaconTunnel) {
    tunnel.onData((chunk) => {
      if (this.dataCb) this.dataCb(chunk);
      else this.pending.push(chunk);
    });
    tunnel.onClose(() => {
      this.closed = true;
      if (this.drainTimer) {
        clearTimeout(this.drainTimer);
        this.drainTimer = null;
      }
      this.closeCb?.();
    });
  }

  write(data: Buffer): boolean {
    if (this.closed) return false;
    return this.tunnel.write(data);
  }
  bufferedAmount(): number {
    return this.tunnel.bufferedAmount();
  }
  pause(): boolean {
    // 信标 WS 是整条连接共用的，不能只暂停某个流；返回 false 让 Bridge 用队列兜底
    return false;
  }
  resume(): void {
    /* 队列模式不需要恢复对端 */
  }
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.tunnel.close();
  }
  onData(cb: (chunk: Buffer) => void): void {
    this.dataCb = cb;
    if (this.pending.length > 0) {
      const pending = this.pending;
      this.pending = [];
      for (const chunk of pending) cb(chunk);
    }
  }
  onClose(cb: () => void): void {
    this.closeCb = cb;
    if (this.closed) queueMicrotask(cb);
  }
  onDrain(cb: () => void): void {
    const check = (): void => {
      if (this.closed) return;
      if (this.tunnel.bufferedAmount() < LOW_WATER) {
        cb();
        return;
      }
      this.drainTimer = setTimeout(check, 50);
    };
    this.drainTimer = setTimeout(check, 50);
  }
}

/** 单方向泵：from → to，带背压和有限队列 */
class Pump {
  private queue: Buffer[] = [];
  private queuedBytes = 0;
  private paused = false;
  private waitingDrain = false;
  private closed = false;

  constructor(
    private readonly from: Tunnel,
    private readonly to: Tunnel,
    private readonly onOverflow: () => void,
  ) {
    from.onData((chunk) => this.push(chunk));
  }

  private push(chunk: Buffer): void {
    if (this.closed) return;
    if (this.paused || this.queue.length > 0) {
      this.enqueue(chunk);
      return;
    }
    if (!this.to.write(chunk)) {
      this.paused = true;
      this.from.pause();
      this.waitDrain();
    }
  }

  private enqueue(chunk: Buffer): void {
    this.queue.push(chunk);
    this.queuedBytes += chunk.length;
    if (this.queuedBytes > MAX_QUEUE_BYTES) {
      this.onOverflow();
    }
  }

  private waitDrain(): void {
    if (this.waitingDrain || this.closed) return;
    this.waitingDrain = true;
    this.to.onDrain(() => {
      this.waitingDrain = false;
      this.flush();
    });
  }

  private flush(): void {
    if (this.closed) return;
    while (this.queue.length > 0) {
      const chunk = this.queue.shift()!;
      this.queuedBytes -= chunk.length;
      // write() 返回 false 只表示“先别继续写”，数据已经进入目标缓冲；
      // 不能把同一块留在队列里，否则 drain 后重发会造成字节重复、协议流损坏。
      if (!this.to.write(chunk)) {
        this.waitDrain();
        return;
      }
    }
    if (this.paused) {
      this.paused = false;
      this.from.resume();
    }
  }

  close(): void {
    this.closed = true;
    this.queue = [];
    this.queuedBytes = 0;
  }
}

interface Bridge {
  mappingId: string;
  a: Tunnel;
  b: Tunnel;
  pumps: Pump[];
  closed: boolean;
}

interface MappingRuntime {
  status: PortMappingView['status'];
  error: string | null;
  server: net.Server | null;
  listenTimer: ReturnType<typeof setTimeout> | null;
  retryTimer: ReturnType<typeof setTimeout> | null;
  listenAttempts: number;
  localRetries: number;
  bridges: Set<Bridge>;
}

const runtimes = new Map<string, MappingRuntime>();

function runtimeFor(id: string): MappingRuntime {
  let rt = runtimes.get(id);
  if (!rt) {
    rt = {
      status: 'stopped',
      error: null,
      server: null,
      listenTimer: null,
      retryTimer: null,
      listenAttempts: 0,
      localRetries: 0,
      bridges: new Set(),
    };
    runtimes.set(id, rt);
  }
  return rt;
}

function closeBridge(bridge: Bridge): void {
  if (bridge.closed) return;
  bridge.closed = true;
  for (const pump of bridge.pumps) pump.close();
  bridge.a.close();
  bridge.b.close();
  runtimes.get(bridge.mappingId)?.bridges.delete(bridge);
}

function bridgeTunnels(m: PortMappingRecord, a: Tunnel, b: Tunnel): void {
  const rt = runtimeFor(m.id);
  const bridge: Bridge = { mappingId: m.id, a, b, pumps: [], closed: false };
  const overflow = (): void => {
    if (bridge.closed) return;
    const limitMb = Math.round(MAX_QUEUE_BYTES / 1024 / 1024);
    console.warn(`[port-mapping] ${m.name} 转发缓冲超过 ${limitMb}MB，断开连接`);
    rt.error = `转发缓冲超过 ${limitMb}MB，连接已断开`;
    closeBridge(bridge);
  };
  bridge.pumps = [new Pump(a, b, overflow), new Pump(b, a, overflow)];
  rt.bridges.add(bridge);
  a.onClose(() => closeBridge(bridge));
  b.onClose(() => closeBridge(bridge));
  rt.error = null;
}

// ---------------------------------------------------------------------------
// 设备视图
// ---------------------------------------------------------------------------

function localDeviceName(): string {
  return '本机';
}

function localDevice(): DeviceView {
  return { kind: 'local', id: null, name: localDeviceName(), online: true };
}

function deviceView(ref: DeviceRef, sats: SatelliteView[]): { view: DeviceView; orphan: boolean } {
  if (ref.kind === 'local') return { view: localDevice(), orphan: false };
  const sat = sats.find((s) => s.id === ref.satelliteId);
  if (!sat) {
    return {
      view: { kind: 'beacon', id: ref.satelliteId, name: '设备已删除', online: false },
      orphan: true,
    };
  }
  return {
    view: { kind: 'beacon', id: sat.id, name: sat.name, online: sat.connected },
    orphan: false,
  };
}

export function listPortMappings(includeInternal = false): PortMappingView[] {
  const sats = listSatellites();
  return mappings.filter((m) => includeInternal || !m.internal).map((m) => {
    const src = deviceView(m.source, sats);
    const tgt = deviceView(m.target, sats);
    const rt = runtimeFor(m.id);
    const orphan = src.orphan || tgt.orphan;
    let status: PortMappingView['status'];
    let error: string | null;
    if (!m.enabled) {
      status = 'stopped';
      error = null;
    } else if (orphan) {
      status = 'error';
      error = '设备已删除';
    } else if (m.mode === 'cloudflared') {
      const hole = cloudflaredHoleView(holeSpec(m));
      if (hole.phase === 'error') {
        status = 'error';
        error = hole.error;
      } else if (hole.phase === 'running') {
        status = 'listening';
        error = null;
      } else {
        status = 'waiting';
        error = hole.error;
      }
    } else {
      status = rt.status === 'stopped' ? 'waiting' : rt.status;
      error = rt.error;
    }
    return {
      id: m.id,
      name: m.name,
      mode: m.mode,
      source: src.view,
      bind_addr: m.bindAddr,
      bind_port: m.bindPort,
      target: tgt.view,
      target_addr: m.targetAddr,
      target_port: m.targetPort,
      enabled: m.enabled,
      status,
      error,
      active_streams: m.mode === 'cloudflared' ? 0 : rt.bridges.size,
      orphan,
      hole: m.mode === 'cloudflared' ? cloudflaredHoleView(holeSpec(m)) : undefined,
    };
  });
}

/** 保存面板拖动后的映射顺序；未知 id 忽略，缺失的按原顺序补在末尾 */
export function reorderMappings(ids: string[]): PortMappingView[] {
  const byId = new Map(mappings.map((m) => [m.id, m]));
  const next: PortMappingRecord[] = [];
  for (const id of ids) {
    const m = byId.get(id);
    if (!m) continue;
    next.push(m);
    byId.delete(id);
  }
  for (const m of mappings) if (byId.has(m.id)) next.push(m);
  mappings = next;
  saveMappings();
  return listPortMappings();
}

export function deviceCatalog(): DeviceCatalog {
  const sats = listSatellites();
  return {
    local: { name: localDeviceName(), hostname: os.hostname() },
    beacons: sats.map((s) => ({
      id: s.id,
      name: s.name,
      os: s.os,
      arch: s.arch,
      version: s.version,
      connected: s.connected,
    })),
  };
}

// ---------------------------------------------------------------------------
// 输入解析 / 冲突
// ---------------------------------------------------------------------------

function holeSpec(m: PortMappingRecord): CloudflaredHoleSpec {
  return {
    id: m.id,
    name: m.name,
    source: m.source,
    bindAddr: m.bindAddr,
    bindPort: m.bindPort,
    target: m.target,
    targetAddr: m.targetAddr,
    targetPort: m.targetPort,
  };
}

function sameDevice(a: DeviceRef, b: DeviceRef): boolean {
  if (a.kind === 'local' && b.kind === 'local') return true;
  if (a.kind === 'beacon' && b.kind === 'beacon') return a.satelliteId === b.satelliteId;
  return false;
}

function isWildcardAddr(addr: string): boolean {
  return addr === '0.0.0.0' || addr === '::' || addr === '[::]';
}

function addressConflicts(a: string, b: string): boolean {
  return a === b || isWildcardAddr(a) || isWildcardAddr(b);
}

function knownSatellite(id: string): SatelliteView | undefined {
  return listSatellites().find((s) => s.id === id);
}

/** 源设备或目标设备已经不存在（信标被解绑/换了 id） */
function mappingOrphan(m: PortMappingRecord): boolean {
  if (m.source.kind === 'beacon' && !knownSatellite(m.source.satelliteId)) return true;
  if (m.target.kind === 'beacon' && !knownSatellite(m.target.satelliteId)) return true;
  return false;
}

function satelliteLabel(id: string): string {
  return knownSatellite(id)?.name ?? '设备已删除';
}

function newId(): string {
  return crypto.randomBytes(6).toString('hex');
}

interface ParseResult {
  record?: PortMappingRecord;
  error?: string;
}

function parseMapping(body: Record<string, unknown>, id?: string): ParseResult {
  const source = normalizeDevice(body.source);
  const target = normalizeDevice(body.target);
  if (!source) return { error: '源设备无效' };
  if (!target) return { error: '目标设备无效' };
  if (source.kind === 'beacon' && !knownSatellite(source.satelliteId)) {
    return { error: '源信标不存在，可能已被解绑' };
  }
  if (target.kind === 'beacon' && !knownSatellite(target.satelliteId)) {
    return { error: '目标信标不存在，可能已被解绑' };
  }
  const bindAddr = body.bind_addr === undefined ? '127.0.0.1' : validAddr(body.bind_addr);
  const targetAddr = body.target_addr === undefined ? '127.0.0.1' : validAddr(body.target_addr);
  const bindPort = Number(body.bind_port);
  const targetPort = Number(body.target_port);
  if (!bindAddr) return { error: '监听地址无效' };
  if (!targetAddr) return { error: '目标地址无效' };
  if (!validPort(bindPort)) return { error: '监听端口无效（1–65535）' };
  if (!validPort(targetPort)) return { error: '目标端口无效（1–65535）' };
  if (sameDevice(source, target) && bindPort === targetPort && addressConflicts(bindAddr, targetAddr)) {
    return { error: '源和目标不能是同一设备的同一端口（会形成回环）' };
  }
  const name = String(body.name ?? '').trim().slice(0, 64) || `映射 ${bindPort}`;
  const mode: MappingMode = body.mode === 'cloudflared' ? 'cloudflared' : 'direct';
  if (mode === 'cloudflared') {
    if (source.kind === 'local' && target.kind === 'local') {
      return { error: '打洞模式至少需要一端是信标；本机到本机请用直接映射' };
    }
    if (sameDevice(source, target)) {
      return { error: '打洞模式的源和目标不能是同一台设备' };
    }
  }
  return {
    record: {
      id: id ?? newId(),
      name,
      mode,
      source,
      bindAddr,
      bindPort,
      target,
      targetAddr,
      targetPort,
      enabled: body.enabled !== false,
    },
  };
}

function findConflict(rec: PortMappingRecord, excludeId?: string): PortMappingRecord | undefined {
  if (!rec.enabled) return undefined;
  return mappings.find(
    (m) =>
      m.id !== excludeId &&
      m.enabled &&
      !mappingOrphan(m) &&
      sameDevice(m.source, rec.source) &&
      m.bindPort === rec.bindPort &&
      addressConflicts(m.bindAddr, rec.bindAddr),
  );
}

function conflictMessage(rec: PortMappingRecord, conflict: PortMappingRecord): string {
  const where =
    rec.source.kind === 'local' ? '本机' : `信标「${satelliteLabel(rec.source.satelliteId)}」`;
  return `${where} 的 ${rec.bindAddr}:${rec.bindPort} 已被映射「${conflict.name}」占用`;
}

// ---------------------------------------------------------------------------
// 运行时：监听 / 桥接
// ---------------------------------------------------------------------------

function clearTimers(rt: MappingRuntime): void {
  if (rt.listenTimer) {
    clearTimeout(rt.listenTimer);
    rt.listenTimer = null;
  }
  if (rt.retryTimer) {
    clearTimeout(rt.retryTimer);
    rt.retryTimer = null;
  }
}

function stopMapping(m: PortMappingRecord): void {
  const rt = runtimeFor(m.id);
  clearTimers(rt);
  if (m.mode === 'cloudflared') {
    void stopCloudflaredHole(m.id);
    rt.status = 'stopped';
    rt.error = null;
    return;
  }
  if (rt.server) {
    try {
      rt.server.close();
    } catch {
      /* ignore */
    }
    rt.server = null;
  }
  if (m.source.kind === 'beacon') beaconUnlisten(m.source.satelliteId, m.id);
  for (const bridge of [...rt.bridges]) closeBridge(bridge);
  rt.status = 'stopped';
  rt.error = null;
}

function cleanupMappingDevices(m: PortMappingRecord): Promise<void> {
  const tasks: Promise<void>[] = [];
  for (const d of [m.source, m.target]) {
    if (d.kind === 'beacon') tasks.push(cleanupCloudflaredMappingOnDevice(d.satelliteId, m.id));
  }
  return Promise.all(tasks).then(() => {});
}

function startBeaconSourceAfterCleanup(m: PortMappingRecord): void {
  if (m.source.kind !== 'beacon') return;
  const satelliteId = m.source.satelliteId;
  void cleanupMappingDevices(m)
    .then(() => cleanupCloudflaredAccessListener(satelliteId, m.bindAddr, m.bindPort))
    .finally(() => {
      if (!m.enabled || m.mode !== 'direct' || !mappings.includes(m)) return;
      startBeaconSource(m);
    });
}

function startMapping(m: PortMappingRecord): void {
  const rt = runtimeFor(m.id);
  clearTimers(rt);
  rt.listenAttempts = 0;
  rt.localRetries = 0;
  if (!m.enabled) {
    stopMapping(m);
    return;
  }
  if (mappingOrphan(m)) {
    rt.status = 'error';
    rt.error = '设备已删除';
    return;
  }
  if (m.mode === 'cloudflared') {
    rt.status = 'waiting';
    rt.error = null;
    startCloudflaredHole(holeSpec(m));
    return;
  }
  if (m.source.kind === 'local') {
    void cleanupMappingDevices(m).finally(() => {
      if (!m.enabled || m.mode !== 'direct' || !mappings.includes(m)) return;
      startLocalSource(m);
    });
  } else {
    // 先清掉可能残留的旧 cloudflared access（例如服务端重启丢了运行时），再让信标直接监听。
    startBeaconSourceAfterCleanup(m);
  }
}

function startLocalSource(m: PortMappingRecord): void {
  const rt = runtimeFor(m.id);
  if (rt.server) {
    try {
      rt.server.close();
    } catch {
      /* ignore */
    }
    rt.server = null;
  }
  rt.status = 'waiting';
  rt.error = null;
  const server = net.createServer((socket) => {
    socket.setNoDelay(true);
    onLocalConnection(m, socket);
  });
  rt.server = server;
  server.once('error', (e: NodeJS.ErrnoException) => {
    rt.server = null;
    try {
      server.close();
    } catch {
      /* ignore */
    }
    if (e.code === 'EADDRINUSE' && rt.localRetries < 3) {
      rt.localRetries += 1;
      rt.status = 'waiting';
      rt.error = '端口暂时被占用，稍后自动重试';
      if (rt.retryTimer) clearTimeout(rt.retryTimer);
      rt.retryTimer = setTimeout(() => {
        const cur = mappings.find((x) => x.id === m.id);
        if (cur && cur.enabled) startLocalSource(cur);
      }, 1000);
      return;
    }
    rt.status = 'error';
    rt.error = `监听 ${m.bindAddr}:${m.bindPort} 失败：${e.message}`;
  });
  server.listen(m.bindPort, m.bindAddr, () => {
    rt.status = 'listening';
    rt.error = null;
    rt.localRetries = 0;
  });
}

function startBeaconSource(m: PortMappingRecord): void {
  const rt = runtimeFor(m.id);
  clearTimers(rt);
  rt.status = 'waiting';
  rt.error = null;
  if (m.source.kind !== 'beacon') return;
  const sat = knownSatellite(m.source.satelliteId);
  if (!sat) {
    rt.status = 'error';
    rt.error = '设备已删除';
    return;
  }
  if (!versionAtLeast(sat.version, 1, 3, 22)) {
    rt.status = 'error';
    rt.error = `信标版本过低（${sat.version}），源端映射需要 1.3.22+，请先更新信标`;
    return;
  }
  if (!isSatelliteOnline(m.source.satelliteId)) {
    rt.status = 'waiting';
    rt.error = '信标离线，等它上线';
    return;
  }
  const sent = beaconListen(
    m.source.satelliteId,
    m.id,
    m.bindAddr,
    m.bindPort,
    m.targetAddr,
    m.targetPort,
  );
  if (!sent) {
    rt.status = 'waiting';
    rt.error = '信标离线，等它上线';
    return;
  }
  rt.listenTimer = setTimeout(() => {
    if (rt.status !== 'waiting') return;
    if (rt.listenAttempts < 3) {
      rt.listenAttempts += 1;
      startBeaconSource(m);
      return;
    }
    rt.status = 'error';
    rt.error = '信标没有确认监听（可能版本过旧）';
  }, 1500);
}

function onListenAck(ack: BeaconListenAck): void {
  const m = mappings.find((x) => x.id === ack.mappingId);
  if (!m || m.source.kind !== 'beacon' || m.source.satelliteId !== ack.satelliteId) return;
  const rt = runtimeFor(m.id);
  if (rt.listenTimer) {
    clearTimeout(rt.listenTimer);
    rt.listenTimer = null;
  }
  if (ack.ok) {
    rt.status = 'listening';
    rt.error = null;
    rt.listenAttempts = 0;
    return;
  }
  if (m.enabled && rt.listenAttempts < 3) {
    rt.listenAttempts += 1;
    rt.status = 'waiting';
    rt.error = '信标正在重启，稍后自动重试';
    if (rt.retryTimer) clearTimeout(rt.retryTimer);
    rt.retryTimer = setTimeout(() => {
      const cur = mappings.find((x) => x.id === m.id);
      if (cur && cur.enabled) startBeaconSource(cur);
    }, 1000);
    return;
  }
  rt.status = 'error';
  rt.error = ack.error ?? '信标监听失败';
}

function onLocalConnection(m: PortMappingRecord, socket: net.Socket): void {
  if (!m.enabled) {
    socket.destroy();
    return;
  }
  routeToTarget(m, new SocketTunnel(socket));
}

function routeToTarget(m: PortMappingRecord, source: Tunnel): void {
  const rt = runtimeFor(m.id);
  if (!m.enabled) {
    source.close();
    return;
  }
  if (m.target.kind === 'local') {
    const socket = net.connect({ host: m.targetAddr, port: m.targetPort });
    socket.setNoDelay(true);
    socket.once('error', (e) => {
      rt.error = `连接目标 ${m.targetAddr}:${m.targetPort} 失败：${e.message}`;
    });
    bridgeTunnels(m, source, new SocketTunnel(socket));
    return;
  }
  const tunnel = openBeaconTunnel(m.target.satelliteId, m.targetAddr, m.targetPort);
  if (!tunnel) {
    rt.error = '目标信标离线';
    source.close();
    return;
  }
  bridgeTunnels(m, source, new BeaconTunnelAdapter(tunnel));
}

function handleBeaconOpen(req: BeaconOpenRequest): void {
  const m = mappings.find((x) => x.id === req.mappingId);
  if (!m || !m.enabled || m.source.kind !== 'beacon' || m.source.satelliteId !== req.satelliteId) {
    req.tunnel.close();
    return;
  }
  routeToTarget(m, new BeaconTunnelAdapter(req.tunnel));
}

function onBeaconOnline(id: string): void {
  for (const m of mappings) {
    if (!m.enabled) continue;
    if (m.source.kind === 'beacon' && m.source.satelliteId === id) {
      const rt = runtimeFor(m.id);
      rt.listenAttempts = 0;
      if (m.mode === 'direct') startBeaconSourceAfterCleanup(m);
      else startBeaconSource(m);
    }
    if (m.target.kind === 'beacon' && m.target.satelliteId === id) {
      const rt = runtimeFor(m.id);
      if (rt.error === '目标信标离线') rt.error = null;
    }
  }
}

function onBeaconOffline(id: string): void {
  let changed = false;
  for (const m of mappings) {
    if (!m.enabled) continue;
    const involved = (m.source.kind === 'beacon' && m.source.satelliteId === id) ||
      (m.target.kind === 'beacon' && m.target.satelliteId === id);
    if (!involved) continue;
    if (m.mode === 'cloudflared') {
      void stopCloudflaredHolesForSatellite(id);
      m.enabled = false;
      changed = true;
      const rt = runtimeFor(m.id);
      rt.status = 'waiting';
      rt.error = '信标离线，请重新启动打洞';
      continue;
    }
    if (m.source.kind === 'beacon' && m.source.satelliteId === id) {
      const rt = runtimeFor(m.id);
      clearTimers(rt);
      rt.status = 'waiting';
      rt.error = '信标离线，等它上线';
    }
    if (m.target.kind === 'beacon' && m.target.satelliteId === id) {
      const rt = runtimeFor(m.id);
      if (rt.status === 'listening') rt.error = '目标信标离线';
    }
  }
  if (changed) saveMappings();
}

function onBeaconRemoved(id: string): void {
  for (const m of mappings) {
    const isSource = m.source.kind === 'beacon' && m.source.satelliteId === id;
    const isTarget = m.target.kind === 'beacon' && m.target.satelliteId === id;
    if (!isSource && !isTarget) continue;
    stopMapping(m);
    const rt = runtimeFor(m.id);
    rt.status = 'error';
    rt.error = '设备已删除';
  }
}

// ---------------------------------------------------------------------------
// 初始化
// ---------------------------------------------------------------------------

/** 把旧的信标打洞记录迁移成 mode=cloudflared 的端口映射。 */
function migrateLegacyHoles(): number {
  const file = path.join(dataDir, 'beacon-holes.json');
  if (!fs.existsSync(file)) return 0;
  let migrated = 0;
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as unknown;
    const list = Array.isArray(raw) ? raw : [];
    const satIds = new Set(listSatellites().map((s) => s.id));
    for (const item of list) {
      const o = (item ?? {}) as Record<string, unknown>;
      const satelliteId = String(o.satelliteId ?? '').trim();
      if (!satelliteId || !satIds.has(satelliteId)) continue;
      const bindAddr = validAddr(o.bindAddr) ?? '127.0.0.1';
      const targetAddr = validAddr(o.targetAddr) ?? '127.0.0.1';
      const bindPort = Number(o.bindPort ?? o.port);
      const targetPort = Number(o.targetPort ?? o.port);
      if (!validPort(bindPort) || !validPort(targetPort)) continue;
      const localToBeacon = o.direction !== 'beacon-to-local';
      const source: DeviceRef = localToBeacon ? { kind: 'local' } : { kind: 'beacon', satelliteId };
      const target: DeviceRef = localToBeacon ? { kind: 'beacon', satelliteId } : { kind: 'local' };
      if (mappings.some((m) => sameDevice(m.source, source) && sameDevice(m.target, target) && m.bindAddr === bindAddr && m.bindPort === bindPort && m.targetAddr === targetAddr && m.targetPort === targetPort)) continue;
      mappings.push({
        id: String(o.id ?? '').trim() || newId(),
        name: String(o.name ?? '').trim().slice(0, 64) || `打洞 ${bindPort}`,
        mode: 'cloudflared',
        source,
        bindAddr,
        bindPort,
        target,
        targetAddr,
        targetPort,
        enabled: false,
      });
      migrated++;
    }
    if (migrated > 0) writeMappings(mappings);
    fs.renameSync(file, `${file}.migrated-${Date.now()}`);
    if (migrated > 0) console.log(`[port-mapping] 已迁移 ${migrated} 条旧打洞记录`);
  } catch (e) {
    console.error('[port-mapping] 迁移旧打洞记录失败：', e);
  }
  return migrated;
}

let initialized = false;

export function initPortMappings(): void {
  if (initialized) return;
  initialized = true;
  mappings = loadMappings();
  migrateLegacyHoles();
  setBeaconOpenHandler(handleBeaconOpen);
  setBeaconListenAckHandler(onListenAck);
  setSatelliteLifecycleHooks({
    online: onBeaconOnline,
    offline: onBeaconOffline,
    removed: onBeaconRemoved,
  });
  let changed = false;
  for (const m of mappings) {
    if (m.mode === 'cloudflared' && m.enabled) {
      // 打洞不随服务端重启静默拉起，要求用户手动启动并走进度。
      m.enabled = false;
      changed = true;
    }
    // 清掉上一个服务端进程留下的 cloudflared（无论当前模式是否已改成 direct）。
    void cleanupMappingDevices(m);
    if (m.enabled) startMapping(m);
  }
  if (changed) saveMappings();
  console.log(`[port-mapping] 已加载 ${mappings.length} 条端口映射`);
}

// ---------------------------------------------------------------------------
// CRUD
// ---------------------------------------------------------------------------

export function createMapping(
  body: Record<string, unknown>,
): { ok: boolean; error?: string; mapping?: PortMappingView } {
  const parsed = parseMapping(body);
  if (!parsed.record) return { ok: false, error: parsed.error };
  const conflict = findConflict(parsed.record);
  if (conflict) return { ok: false, error: conflictMessage(parsed.record, conflict) };
  if (parsed.record.mode === 'cloudflared') parsed.record.enabled = false;
  mappings.push(parsed.record);
  saveMappings();
  if (parsed.record.mode !== 'cloudflared') startMapping(parsed.record);
  return { ok: true, mapping: listPortMappings().find((x) => x.id === parsed.record!.id) };
}

export async function updateMapping(
  id: string,
  body: Record<string, unknown>,
): Promise<{ ok: boolean; error?: string; mapping?: PortMappingView }> {
  const idx = mappings.findIndex((m) => m.id === id);
  if (idx < 0) return { ok: false, error: '映射不存在' };
  const old = mappings[idx];
  const parsed = parseMapping(body, id);
  if (!parsed.record) return { ok: false, error: parsed.error };
  const next = parsed.record;
  // 表单不再带「启用」勾选：更新时没传 enabled 就保持原状态，避免编辑名称把停用映射意外启用
  if (body.enabled === undefined) next.enabled = old.enabled;
  // 打洞映射保存修改后回到待启动，由用户手动启动并查看进度。
  if (next.mode === 'cloudflared') next.enabled = false;
  const conflict = findConflict(next, id);
  if (conflict) return { ok: false, error: conflictMessage(next, conflict) };
  const runtimeChanged =
    old.enabled !== next.enabled ||
    old.mode !== next.mode ||
    old.bindAddr !== next.bindAddr ||
    old.bindPort !== next.bindPort ||
    old.targetAddr !== next.targetAddr ||
    old.targetPort !== next.targetPort ||
    !sameDevice(old.source, next.source) ||
    !sameDevice(old.target, next.target);
  if (!runtimeChanged) {
    mappings[idx] = next;
    saveMappings();
  } else {
    // 打洞切到直接映射时，必须先等 cloudflared 真正退出，否则旧 access 还占着源端口，
    // 直接映射的监听会立刻报 Address in use。
    if (old.mode === 'cloudflared') {
      await stopCloudflaredHole(old.id);
    }
    stopMapping(old);
    mappings[idx] = next;
    saveMappings();
    startMapping(next);
  }
  return { ok: true, mapping: listPortMappings().find((x) => x.id === id) };
}

export function deleteMapping(id: string): boolean {
  const idx = mappings.findIndex((m) => m.id === id);
  if (idx < 0) return false;
  const old = mappings[idx];
  stopMapping(old);
  mappings.splice(idx, 1);
  runtimes.delete(id);
  saveMappings();
  return true;
}

export async function toggleMapping(
  id: string,
  enabled: boolean,
): Promise<{ ok: boolean; error?: string }> {
  const m = mappings.find((x) => x.id === id);
  if (!m) return { ok: false, error: '映射不存在' };
  if (m.enabled === enabled) {
    if (m.mode === 'cloudflared' && enabled && !isCloudflaredHoleActive(m.id)) {
      startMapping(m);
    }
    return { ok: true };
  }
  if (enabled && !m.enabled) {
    const next = { ...m, enabled: true };
    const conflict = findConflict(next, id);
    if (conflict) return { ok: false, error: conflictMessage(next, conflict) };
  }
  m.enabled = enabled;
  saveMappings();
  if (enabled) {
    startMapping(m);
  } else {
    if (m.mode === 'cloudflared') await stopCloudflaredHole(m.id);
    stopMapping(m);
  }
  return { ok: true };
}

export function createInternalMapping(body: Record<string, unknown>): { ok: boolean; error?: string; mapping?: PortMappingView } {
  const parsed = parseMapping(body);
  if (!parsed.record) return { ok: false, error: parsed.error };
  parsed.record.internal = true;
  const conflict = findConflict(parsed.record);
  if (conflict) return { ok: false, error: conflictMessage(parsed.record, conflict) };
  mappings.push(parsed.record);
  startMapping(parsed.record);
  return { ok: true, mapping: listPortMappings(true).find((x) => x.id === parsed.record!.id) };
}

export function deleteInternalMapping(id: string): boolean {
  const idx = mappings.findIndex((m) => m.id === id && m.internal);
  if (idx < 0) return false;
  stopMapping(mappings[idx]);
  runtimes.delete(id);
  mappings.splice(idx, 1);
  return true;
}

export function cloudflaredHoleSpecFor(id: string): CloudflaredHoleSpec | null {
  const m = mappings.find((x) => x.id === id);
  return m && m.mode === 'cloudflared' ? holeSpec(m) : null;
}

export async function stopPortMappingHole(id: string): Promise<boolean> {
  const m = mappings.find((x) => x.id === id);
  if (!m) return false;
  await stopCloudflaredHole(id);
  const rt = runtimeFor(id);
  rt.status = 'stopped';
  rt.error = null;
  return true;
}

function versionAtLeast(version: string, major: number, minor: number, patch = 0): boolean {
  const m = /^(\d+)\.(\d+)(?:\.(\d+))?/.exec(version);
  if (!m) return false;
  const v = [Number(m[1]), Number(m[2]), Number(m[3] ?? 0)];
  const want = [major, minor, patch];
  for (let i = 0; i < 3; i++) {
    if (v[i] !== want[i]) return v[i] > want[i];
  }
  return true;
}