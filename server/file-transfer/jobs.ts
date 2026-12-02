/**
 * 文件传输任务：队列、暂停/继续、断点续传、进度、落盘持久化。
 *
 * 任务在服务端跑，与界面选择解耦：切换设备/目录、关闭弹层、刷新页面都不影响。
 * 已完成的任务一直保留，只有用户点「清除已完成」才删除；服务重启后任务列表从
 * data/file-transfer-jobs.json 恢复（跑一半的标记为「已中断」，可断点续传）。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';
import {
  providerFor,
  type DeviceProvider,
  type DeviceRef,
  type ListResult,
  type ReadSource,
  type WriteSink,
} from './providers.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = process.env.SM_ROOT ? path.resolve(process.env.SM_ROOT) : path.resolve(__dirname, '../..');
const dataDir = path.join(rootDir, 'data');
const JOBS_FILE = path.join(dataDir, 'file-transfer-jobs.json');

export type JobState =
  | 'queued'
  | 'running'
  | 'paused'
  | 'interrupted'
  | 'done'
  | 'failed'
  | 'cancelled';

/** file=单文件；tree-per-file=文件夹逐个文件；tree-compressed=文件夹打 tar */
export type TransferMode = 'file' | 'tree-per-file' | 'tree-compressed';

export interface JobSide {
  device: DeviceRef;
  deviceName: string;
  /** 用户在文件树里选中的路径（文件或文件夹） */
  path: string;
}

export interface TransferJob {
  id: string;
  src: JobSide;
  dst: JobSide;
  mode: TransferMode;
  state: JobState;
  bytesDone: number;
  bytesTotal: number | null;
  filesDone: number;
  filesTotal: number | null;
  currentFile: string | null;
  /** 当前文件的总大小（未知为 null）；只用于"当前文件进度"那一行 */
  currentFileSize: number | null;
  /** 当前文件已传字节 */
  currentFileDone: number;
  /** 暂停/中断时记录续传位置 */
  resumeOffset: number;
  resumeFileIndex: number;
  error: string | null;
  createdAt: number;
  startedAt: number | null;
  endedAt: number | null;
  speed: number;
}

/** 给前端的视图：额外算好是否可续传/是否可暂停 */
export interface JobView extends TransferJob {
  canPause: boolean;
  canResume: boolean;
  canCancel: boolean;
  canRetry: boolean;
  deviceOnline: boolean;
}

interface WaitEntry {
  resolve: () => void;
  reject: (err: Error) => void;
}

interface ActiveRun {
  job: TransferJob;
  provider: { src: DeviceProvider; dst: DeviceProvider };
  source: ReadSource | null;
  sink: WriteSink | null;
  aborted: boolean;
  /** 每个已完成的文件（逐个文件模式） */
  finishedFiles: Set<string>;
}

const jobs = new Map<string, TransferJob>();
const runs = new Map<string, ActiveRun>();
/** 暂停时挂起的继续信号 */
const waiters = new Map<string, WaitEntry>();
let queueRunning = 0;
const MAX_CONCURRENT = 3;

// ---------------------------------------------------------------------------
// 持久化
// ---------------------------------------------------------------------------

function loadJobs(): void {
  try {
    const raw = JSON.parse(fs.readFileSync(JOBS_FILE, 'utf8')) as TransferJob[];
    for (const j of raw) {
      if (!j || typeof j.id !== 'string') continue;
      // 重启前没跑完的一律标记为已中断，可断点续传
      if (typeof j.currentFileDone !== 'number') j.currentFileDone = 0;
      if (j.currentFileSize === undefined) j.currentFileSize = null;
      if (j.state === 'running' || j.state === 'queued' || j.state === 'paused') {
        j.state = 'interrupted';
        j.speed = 0;
      }
      jobs.set(j.id, j);
    }
  } catch {
    /* 首次运行 */
  }
}

function saveJobs(): void {
  try {
    fs.mkdirSync(dataDir, { recursive: true });
    const list = [...jobs.values()].sort((a, b) => b.createdAt - a.createdAt);
    fs.writeFileSync(JOBS_FILE, JSON.stringify(list, null, 2));
  } catch {
    /* 落盘失败不影响传输 */
  }
}

loadJobs();

// ---------------------------------------------------------------------------
// 查询
// ---------------------------------------------------------------------------

type OnlineChecker = (device: DeviceRef) => boolean;
let onlineChecker: OnlineChecker = () => true;

/** 由路由层注入"设备是否在线"的判断（信标在线 / SSH 配置存在 / 本机永远在线） */
export function setDeviceOnlineChecker(fn: OnlineChecker): void {
  onlineChecker = fn;
}

export function deviceOnline(device: DeviceRef): boolean {
  try {
    return onlineChecker(device);
  } catch {
    return false;
  }
}

export function listJobs(): JobView[] {
  return [...jobs.values()]
    .sort((a, b) => b.createdAt - a.createdAt)
    .map((j) => {
      const online = deviceOnline(j.src.device) && deviceOnline(j.dst.device);
      const canResume =
        (j.state === 'paused' || j.state === 'interrupted') &&
        online &&
        (j.mode === 'file' || j.mode === 'tree-per-file');
      return {
        ...j,
        canPause: j.state === 'running' || j.state === 'queued',
        canResume,
        canCancel: j.state === 'running' || j.state === 'queued' || j.state === 'paused',
        canRetry: j.state === 'failed' || j.state === 'cancelled' || (j.state === 'interrupted' && !canResume),
        deviceOnline: online,
      };
    });
}

export function hasActiveJobs(): boolean {
  for (const j of jobs.values()) {
    if (j.state === 'running' || j.state === 'queued' || j.state === 'paused') return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// 创建 / 控制
// ---------------------------------------------------------------------------

export interface CreateJobInput {
  src: JobSide;
  dst: JobSide;
  mode?: TransferMode;
  /** 覆盖同名文件（前端已经问过用户） */
  overwrite?: boolean;
}

export function createJob(input: CreateJobInput): TransferJob {
  const job: TransferJob = {
    id: randomBytes(6).toString('hex'),
    src: input.src,
    dst: input.dst,
    mode: input.mode ?? 'file',
    state: 'queued',
    bytesDone: 0,
    bytesTotal: null,
    filesDone: 0,
    filesTotal: null,
    currentFile: null,
    currentFileSize: null,
    currentFileDone: 0,
    resumeOffset: 0,
    resumeFileIndex: 0,
    error: null,
    createdAt: Date.now(),
    startedAt: null,
    endedAt: null,
    speed: 0,
  };
  jobs.set(job.id, job);
  saveJobs();
  void pumpQueue();
  return job;
}

export function pauseJob(id: string): boolean {
  const job = jobs.get(id);
  if (!job) return false;
  if (job.state === 'queued') {
    job.state = 'paused';
    saveJobs();
    return true;
  }
  if (job.state !== 'running') return false;
  const run = runs.get(id);
  job.state = 'paused';
  job.speed = 0;
  run?.source?.setPaused(true);
  saveJobs();
  return true;
}

/** 把任务的进度/计数/续传位置清空（重试或压缩模式重传时用） */
function resetJobProgress(job: TransferJob): void {
  job.bytesDone = 0;
  job.bytesTotal = null;
  job.filesDone = 0;
  job.filesTotal = null;
  job.currentFile = null;
  job.currentFileSize = null;
  job.currentFileDone = 0;
  job.resumeOffset = 0;
  job.resumeFileIndex = 0;
  job.error = null;
  job.speed = 0;
  job.startedAt = null;
  job.endedAt = null;
}

export function resumeJob(id: string): boolean {
  const job = jobs.get(id);
  if (!job) return false;
  if (job.state === 'running' || job.state === 'queued') return true;
  if (!deviceOnline(job.src.device) || !deviceOnline(job.dst.device)) {
    job.error = '设备不在线，等它上线后再继续';
    saveJobs();
    return false;
  }
  if (job.state === 'paused' && runs.has(id)) {
    // 流还活着：唤醒等待中的泵线程并继续
    job.state = 'running';
    job.error = null;
    job.startedAt = job.startedAt ?? Date.now();
    const waiter = waiters.get(id);
    if (waiter) {
      waiters.delete(id);
      waiter.resolve();
    }
    runs.get(id)!.source?.setPaused(false);
    saveJobs();
    return true;
  }
  // 取消 / 失败 / 已完成 后再"重试"：从头开始（进度、文件计数、续传位置全部清零）
  if (job.state === 'cancelled' || job.state === 'failed' || job.state === 'done') {
    resetJobProgress(job);
  } else if (job.mode === 'tree-compressed' && job.state === 'interrupted' && job.bytesDone > 0) {
    // 压缩模式没办法从中间续传：从头开始
    resetJobProgress(job);
  }
  job.state = 'queued';
  job.error = null;
  job.speed = 0;
  saveJobs();
  void pumpQueue();
  return true;
}

export function cancelJob(id: string): boolean {
  const job = jobs.get(id);
  if (!job) return false;
  const run = runs.get(id);
  if (run) {
    run.aborted = true;
    run.source?.abort();
    run.sink?.abort();
  }
  const waiter = waiters.get(id);
  if (waiter) {
    waiters.delete(id);
    waiter.reject(new Error('已取消'));
  }
  job.state = 'cancelled';
  job.speed = 0;
  job.endedAt = Date.now();
  saveJobs();
  return true;
}

export function pauseAll(): number {
  let n = 0;
  for (const job of jobs.values()) {
    if (job.state === 'running' || job.state === 'queued') {
      if (pauseJob(job.id)) n++;
    }
  }
  return n;
}

export function resumeAll(): number {
  let n = 0;
  for (const job of jobs.values()) {
    if (job.state === 'paused' || job.state === 'interrupted') {
      if (resumeJob(job.id)) n++;
    }
  }
  return n;
}

export function cancelAll(): number {
  let n = 0;
  for (const job of jobs.values()) {
    if (job.state === 'running' || job.state === 'queued' || job.state === 'paused') {
      if (cancelJob(job.id)) n++;
    }
  }
  return n;
}

/** 清除已完成（完成/失败/取消），进行中的不动 */
export function clearFinished(): number {
  let n = 0;
  for (const [id, job] of [...jobs]) {
    if (job.state === 'done' || job.state === 'failed' || job.state === 'cancelled') {
      jobs.delete(id);
      n++;
    }
  }
  if (n > 0) saveJobs();
  return n;
}

export function deleteJob(id: string): boolean {
  const job = jobs.get(id);
  if (!job) return false;
  if (job.state === 'running' || job.state === 'queued' || job.state === 'paused') return false;
  jobs.delete(id);
  saveJobs();
  return true;
}

// ---------------------------------------------------------------------------
// 执行引擎
// ---------------------------------------------------------------------------

async function pumpQueue(): Promise<void> {
  if (queueRunning >= MAX_CONCURRENT) return;
  for (const job of jobs.values()) {
    if (queueRunning >= MAX_CONCURRENT) break;
    if (job.state !== 'queued') continue;
    queueRunning++;
    void finishQueueSlot(job);
  }
}

/** 信标断线：把用它的进行中任务立刻标为已中断（等上线后断点续传） */
export function abortJobsForBeacon(satelliteId: string): void {
  for (const [id, run] of runs) {
    const job = run.job;
    const uses =
      (job.src.device.kind === 'beacon' && job.src.device.satelliteId === satelliteId) ||
      (job.dst.device.kind === 'beacon' && job.dst.device.satelliteId === satelliteId);
    if (!uses) continue;
    if (job.state !== 'running' && job.state !== 'queued') continue;
    job.state = 'interrupted';
    job.error = '信标已离线，等它上线后可断点续传';
    job.speed = 0;
    run.aborted = true;
    try {
      run.source?.abort();
    } catch {
      /* ignore */
    }
    try {
      run.sink?.abort();
    } catch {
      /* ignore */
    }
    const waiter = waiters.get(id);
    if (waiter) {
      waiters.delete(id);
      waiter.reject(new Error('信标已离线'));
    }
    saveJobs();
  }
}

async function finishQueueSlot(job: TransferJob): Promise<void> {
  try {
    await runJob(job);
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    const online = deviceOnline(job.src.device) && deviceOnline(job.dst.device);
    if (job.state === 'interrupted') {
      /* 已被断线回调标记：保留中断状态与续传信息 */
    } else if (job.state === 'cancelled') {
      /* 用户取消：状态已经设好 */
    } else if (!online) {
      // 设备掉线：不是失败，等它上线后用户可以断点续传
      job.state = 'interrupted';
      job.error = '设备已离线，等上线后可断点续传';
    } else {
      job.state = 'failed';
      job.error = message;
    }
    job.endedAt = Date.now();
    job.speed = 0;
  } finally {
    runs.delete(job.id);
    queueRunning = Math.max(0, queueRunning - 1);
    saveJobs();
    void pumpQueue();
  }
}

function waitWhilePaused(job: TransferJob): Promise<void> {
  if (job.state === 'running') return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    waiters.set(job.id, { resolve, reject });
  });
}

/** 每 500ms 更新一次速度，避免前端算得太碎 */
/**
 * 速度：滑动平均 + 短时保持。
 * 慢链路（比如跨洋 SSH ~几十 KB/s）下 64KB 的块要一两秒才到一个，
 * 用 0.5s 窗口算瞬时速度会经常是 0（界面就显示不出速度）。
 * 这里用 EMA 平滑，并在最近 4 秒内没有新数据时保留上次速度，超过才归零。
 */
function startSpeedTimer(run: ActiveRun): ReturnType<typeof setInterval> {
  let lastBytes = run.job.bytesDone;
  let lastAt = Date.now();
  let ema = 0;
  let lastProgressAt = Date.now();
  const timer = setInterval(() => {
    const now = Date.now();
    const dt = (now - lastAt) / 1000;
    const delta = run.job.bytesDone - lastBytes;
    if (dt > 0 && delta > 0) {
      const instant = delta / dt;
      ema = ema > 0 ? ema * 0.6 + instant * 0.4 : instant;
      lastProgressAt = now;
    } else if (now - lastProgressAt > 4000) {
      ema = 0;
    }
    lastBytes = run.job.bytesDone;
    lastAt = now;
    run.job.speed = run.job.state === 'running' ? ema : 0;
  }, 500);
  timer.unref?.();
  return timer;
}

async function runJob(job: TransferJob): Promise<void> {
  const srcProvider = providerFor(job.src.device);
  const dstProvider = providerFor(job.dst.device);
  const run: ActiveRun = {
    job,
    provider: { src: srcProvider, dst: dstProvider },
    source: null,
    sink: null,
    aborted: false,
    finishedFiles: new Set(),
  };
  runs.set(job.id, run);
  job.state = 'running';
  job.startedAt = job.startedAt ?? Date.now();
  job.error = null;
  if (job.mode === 'file' && job.resumeOffset > 0) job.bytesDone = job.resumeOffset;
  if (job.resumeFileIndex === 0 && job.resumeOffset === 0) {
    // 全新开始（含重试）：文件计数清零，避免沿用上次的进度
    job.filesDone = 0;
    job.currentFileDone = 0;
  }
  saveJobs();
  const speedTimer = startSpeedTimer(run);

  try {
    const srcStat = await srcProvider.stat(job.src.path);
    const dstStat = await dstProvider.stat(job.dst.path).catch(() => null);
    const dstIsDir = dstStat ? dstStat.type === 'dir' : !/\.[^./\\]+$/.test(job.dst.path);

    if (srcStat.type === 'file') {
      // 目标目录则沿用源文件名；目标文件则用它自己的路径
      const dstDir = dstIsDir ? job.dst.path : parentOf(job.dst.path);
      const dstName = dstIsDir ? baseName(job.src.path) : baseName(job.dst.path);
      job.mode = 'file';
      job.bytesTotal = srcStat.size;
      job.filesTotal = 1;
      await copyFile(run, job.src.path, dstDir, dstName, job.bytesDone);
      job.filesDone = 1;
      job.bytesDone = srcStat.size;
    } else if (job.mode === 'tree-compressed') {
      const dstDir = dstIsDir ? job.dst.path : job.dst.path;
      await copyTreeCompressed(run, job.src.path, dstDir);
    } else {
      job.mode = 'tree-per-file';
      const dstDir = dstIsDir ? job.dst.path : job.dst.path;
      await copyTreePerFile(run, job.src.path, dstDir);
    }

    job.state = 'done';
    job.endedAt = Date.now();
    job.speed = 0;
    job.currentFile = null;
    job.currentFileSize = null;
    job.currentFileDone = 0;
    job.bytesDone = job.bytesTotal ?? job.bytesDone;
  } finally {
    clearInterval(speedTimer);
  }
}

function parentOf(p: string): string {
  const idx = Math.max(p.lastIndexOf('/'), p.lastIndexOf('\\'));
  if (idx <= 0) return p;
  return p.slice(0, idx);
}

function baseName(p: string): string {
  const idx = Math.max(p.lastIndexOf('/'), p.lastIndexOf('\\'));
  return idx < 0 ? p : p.slice(idx + 1);
}

/** 逐块把源灌进目标（支持暂停/取消） */
async function pump(run: ActiveRun, source: ReadSource, sink: WriteSink): Promise<void> {
  run.source = source;
  run.sink = sink;
  for await (const chunk of source.stream as AsyncIterable<Buffer>) {
    if (run.aborted) throw new Error('已取消');
    // 暂停：等 resumeJob/cancelJob 唤醒
    while (run.job.state === 'paused') {
      await waitWhilePaused(run.job);
      if (run.aborted) throw new Error('已取消');
    }
    await sink.write(chunk);
    run.job.bytesDone += chunk.length;
    run.job.currentFileDone += chunk.length;
  }
  await sink.end();
}

/**
 * 续传偏移以"目标文件实际大小"为准：中断瞬间我们发出去的字节数可能多于
 * 信标真正落盘的字节数（ws 里还有没写完的帧），用发送量续传会出现空洞/重复。
 */
async function realDstSize(
  run: ActiveRun,
  dstDir: string,
  dstName: string,
  hint: number,
): Promise<number> {
  if (hint <= 0) return 0;
  try {
    const st = await run.provider.dst.stat(joinPath(dstDir, dstName));
    if (st.type !== 'file') return 0;
    return Math.max(0, Math.min(st.size, hint));
  } catch {
    return 0;
  }
}

async function copyFile(
  run: ActiveRun,
  srcPath: string,
  dstDir: string,
  dstName: string,
  offsetHint: number,
): Promise<void> {
  const job = run.job;
  job.currentFile = `${dstDir}/${dstName}`;
  const offset = await realDstSize(run, dstDir, dstName, offsetHint);
  job.resumeOffset = offset;
  job.bytesDone = offset;
  job.currentFileSize = job.bytesTotal ?? null;
  job.currentFileDone = offset;
  const source = await run.provider.src.openFileRead(srcPath, offset);
  const sink = await run.provider.dst.openFileWrite(dstDir, dstName, offset);
  try {
    await pump(run, source, sink);
  } catch (e) {
    // 保留已传字节，供断点续传
    job.resumeOffset = job.bytesDone;
    throw e;
  }
}

async function copyTreeCompressed(run: ActiveRun, srcDir: string, dstDir: string): Promise<void> {
  const job = run.job;
  job.bytesTotal = null;
  const source = await run.provider.src.openTarRead(srcDir, ['.']);
  const sink = await run.provider.dst.openTarWrite(dstDir);
  await pump(run, source, sink);
}

async function copyTreePerFile(run: ActiveRun, srcDir: string, dstDir: string): Promise<void> {
  const job = run.job;
  // 先扫一遍拿到总文件数/总大小（用于进度显示）
  const files: Array<{ rel: string; size: number }> = [];
  for await (const f of run.provider.src.walk(srcDir)) files.push(f);
  job.filesTotal = files.length;
  job.bytesTotal = files.reduce((n, f) => n + f.size, 0);
  saveJobs();

  let index = 0;
  if (job.resumeFileIndex > 0) {
    // 续传：把已完成的文件字节数重新算一遍，保证进度/偏移一致
    job.bytesDone = files
      .slice(0, Math.min(job.resumeFileIndex, files.length))
      .reduce((n, f) => n + f.size, 0);
  }
  for (const file of files) {
    if (run.aborted) throw new Error('已取消');
    index++;
    const alreadyDone = index - 1 < job.resumeFileIndex && job.bytesDone > 0;
    if (alreadyDone) {
      job.filesDone = index;
      continue;
    }
    const hint = index - 1 === job.resumeFileIndex ? job.resumeOffset : 0;
    const dstDirForFile = joinPath(dstDir, parentRel(file.rel));
    // 同样以目标文件实际大小为准，避免发送量与落盘量不一致造成错位
    const offset = await realDstSize(run, dstDirForFile, baseName(file.rel), hint);
    job.currentFile = file.rel;
    job.currentFileSize = file.size;
    job.currentFileDone = offset;
    job.resumeFileIndex = index - 1;
    job.resumeOffset = offset;
    job.bytesDone = Math.max(0, job.bytesDone - hint + offset);
    saveJobs();
    const source = await run.provider.src.openFileRead(
      joinPath(job.src.path, file.rel),
      offset,
    );
    const sink = await run.provider.dst.openFileWrite(dstDirForFile, baseName(file.rel), offset);
    try {
      await pump(run, source, sink);
    } catch (e) {
      job.resumeOffset = job.bytesDone;
      throw e;
    }
    job.filesDone = index;
    job.resumeFileIndex = index;
    job.resumeOffset = 0;
    saveJobs();
  }
}

function parentRel(rel: string): string {
  const idx = Math.max(rel.lastIndexOf('/'), rel.lastIndexOf('\\'));
  return idx < 0 ? '' : rel.slice(0, idx);
}

function joinPath(dir: string, rel: string): string {
  if (!rel) return dir;
  const sep = dir.includes('\\') && !dir.includes('/') ? '\\' : '/';
  return `${dir.replace(/[\\/]+$/, '')}${sep}${rel}`;
}

/** 供路由层：列目录（三种设备统一入口） */
export async function listDeviceDir(
  device: DeviceRef,
  dirPath: string,
): Promise<ListResult> {
  return providerFor(device).list(dirPath);
}

export async function statDevicePath(
  device: DeviceRef,
  p: string,
): Promise<{ type: 'file' | 'dir'; size: number }> {
  return providerFor(device).stat(p);
}