/**
 * 文件传输界面用的接口：设备列表、目录浏览、任务创建/控制。
 *
 * 所有路径操作都在服务端完成，前端只拿"设备 + 路径"。
 */
import type { Express } from 'express';
import { requireTerminalSession } from './auth-guard.js';
import { getSshProfile, listSshProfiles } from './ssh-profiles.js';
import { beaconSupportsFs, listSatellites, setSatelliteOfflineHandler } from './satellite.js';
import type { DeviceRef } from './file-transfer/providers.js';
import {
  abortJobsForBeacon,
  cancelAll,
  cancelJob,
  clearFinished,
  createJob,
  deleteJob,
  listDeviceDir,
  listJobs,
  pauseAll,
  pauseJob,
  resumeAll,
  resumeJob,
  setDeviceOnlineChecker,
  statDevicePath,
  type JobSide,
  type TransferMode,
} from './file-transfer/jobs.js';

export interface DeviceOption {
  id: string;
  kind: 'local' | 'ssh' | 'beacon';
  name: string;
  /** 是否可用（离线信标/未配置的 SSH 为 false） */
  online: boolean;
  /** 不能用的原因 */
  reason?: string;
  /** 信标是否支持文件浏览（老版本没有 fs_list） */
  supportsFs?: boolean;
  /** SSH 认证方式：密码 / 私钥 / 系统私钥（决定界面要不要显示密码框） */
  authType?: 'password' | 'publicKey' | 'systemKey';
  /** 只有"密码认证且服务端没存密码"才需要用户临时输入密码 */
  needsPassword?: boolean;
  ref: DeviceRef;
}

/** 从前端传的 {kind,id} 还原成服务端设备引用 */
function parseDevice(raw: unknown): DeviceRef | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  const kind = String(obj.kind ?? '');
  if (kind === 'local') return { kind: 'local' };
  if (kind === 'ssh') {
    // 兼容三种写法：{id}、{profileId}、{kind:'ssh',id}
    const profileId = String(obj.profileId ?? obj.id ?? '');
    if (!profileId || !getSshProfile(profileId)) return null;
    const password = typeof obj.password === 'string' && obj.password ? obj.password : undefined;
    return { kind: 'ssh', profileId, password };
  }
  if (kind === 'beacon') {
    const satelliteId = String(obj.satelliteId ?? obj.id ?? '');
    return satelliteId ? { kind: 'beacon', satelliteId } : null;
  }
  return null;
}

function deviceName(device: DeviceRef): string {
  if (device.kind === 'local') return '本机';
  if (device.kind === 'ssh') return getSshProfile(device.profileId)?.name ?? 'SSH';
  return '信标';
}

function parseSide(raw: unknown): JobSide | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  const device = parseDevice(obj.device);
  const p = String(obj.path ?? '').trim();
  if (!device || !p) return null;
  const known = listSatellites().find(
    (s) => device.kind === 'beacon' && s.id === device.satelliteId,
  );
  return {
    device,
    deviceName: device.kind === 'beacon' ? known?.name ?? '信标' : deviceName(device),
    path: p,
  };
}

export function registerFileTransferRoutes(app: Express): void {
  // 信标一断线就把用它的传输任务标成「已中断」，等上线后可断点续传
  setSatelliteOfflineHandler((satelliteId) => abortJobsForBeacon(satelliteId));

  // 设备在线判断：本机永远在线、SSH 配置存在即视为可用、信标按连接状态
  setDeviceOnlineChecker((device) => {
    if (device.kind === 'local') return true;
    if (device.kind === 'ssh') return Boolean(getSshProfile(device.profileId));
    return deviceOnlineRaw(device.satelliteId);
  });

  app.get('/api/ft/devices', requireTerminalSession, (_req, res) => {
    const devices: DeviceOption[] = [
      { id: 'local', kind: 'local', name: '本机', online: true, ref: { kind: 'local' } },
    ];
    for (const p of listSshProfiles()) {
      // 只有密码认证且没存密码时才需要现场输入；私钥认证/系统私钥都不用
      const needsPassword = p.authType === 'password' && !p.hasStoredCredential;
      const reason = needsPassword
        ? '需要输入密码'
        : p.authType === 'publicKey' && !p.hasStoredCredential
          ? '缺少私钥'
          : undefined;
      devices.push({
        id: p.id,
        kind: 'ssh',
        name: `${p.name}（${p.username}@${p.host}）`,
        online: true,
        reason,
        authType: p.authType,
        needsPassword,
        ref: { kind: 'ssh', profileId: p.id },
      });
    }
    for (const s of listSatellites()) {
      const fsOk = beaconSupportsFs(s.id);
      devices.push({
        id: s.id,
        kind: 'beacon',
        name: s.name,
        online: s.connected && fsOk,
        reason: !s.connected
          ? '信标离线'
          : !fsOk
            ? `信标版本过低（${s.version}），请更新到 1.3.30 及以上`
            : undefined,
        supportsFs: fsOk,
        ref: { kind: 'beacon', satelliteId: s.id },
      });
    }
    res.json({ devices });
  });

  // 列目录
  app.post('/api/ft/list', requireTerminalSession, async (req, res) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const device = parseDevice(body.device);
    if (!device) {
      res.status(400).json({ error: '设备无效' });
      return;
    }
    try {
      const result = await listDeviceDir(device, String(body.path ?? ''));
      res.json(result);
    } catch (e) {
      res.status(409).json({ error: e instanceof Error ? e.message : '列目录失败' });
    }
  });

  // 单个路径信息（判断是文件还是文件夹、传输前检查目标是否已存在）
  app.post('/api/ft/stat', requireTerminalSession, async (req, res) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const device = parseDevice(body.device);
    if (!device) {
      res.status(400).json({ error: '设备无效' });
      return;
    }
    try {
      const st = await statDevicePath(device, String(body.path ?? ''));
      res.json({ ...st, exists: true });
    } catch {
      res.json({ exists: false });
    }
  });

  // 创建传输任务
  app.post('/api/ft/jobs', requireTerminalSession, (req, res) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const src = parseSide(body.src);
    const dst = parseSide(body.dst);
    if (!src || !dst) {
      res.status(400).json({ error: '源或目标无效' });
      return;
    }
    const modeRaw = String(body.mode ?? '');
    const mode: TransferMode =
      modeRaw === 'tree-compressed' || modeRaw === 'tree-per-file' ? modeRaw : 'file';
    const job = createJob({ src, dst, mode });
    res.json({ job, jobs: listJobs() });
  });

  // 任务列表（弹层每次轮询）
  app.get('/api/ft/jobs', requireTerminalSession, (_req, res) => {
    res.json({ jobs: listJobs() });
  });

  app.post('/api/ft/jobs/:id/:action', requireTerminalSession, (req, res) => {
    const id = String(req.params.id ?? '');
    const action = String(req.params.action ?? '');
    let ok = false;
    if (action === 'pause') ok = pauseJob(id);
    else if (action === 'resume') ok = resumeJob(id);
    else if (action === 'cancel') ok = cancelJob(id);
    else if (action === 'delete') ok = deleteJob(id);
    else {
      res.status(400).json({ error: '未知操作' });
      return;
    }
    if (!ok) {
      res.status(409).json({ error: '该任务当前不能执行这个操作', jobs: listJobs() });
      return;
    }
    res.json({ ok: true, jobs: listJobs() });
  });

  // 批量操作：全部暂停 / 全部开始 / 全部取消 / 清除已完成
  app.post('/api/ft/jobs-bulk/:action', requireTerminalSession, (req, res) => {
    const action = String(req.params.action ?? '');
    let count = 0;
    if (action === 'pause-all') count = pauseAll();
    else if (action === 'resume-all') count = resumeAll();
    else if (action === 'cancel-all') count = cancelAll();
    else if (action === 'clear-finished') count = clearFinished();
    else {
      res.status(400).json({ error: '未知操作' });
      return;
    }
    res.json({ ok: true, count, jobs: listJobs() });
  });
}

/** 信标在线判断（避免 provider 层循环依赖） */
function deviceOnlineRaw(satelliteId: string): boolean {
  const s = listSatellites().find((x) => x.id === satelliteId);
  return Boolean(s?.connected);
}
