import Database from 'better-sqlite3';
import fs from 'fs';
import path from 'path';
import {
  exec,
  execFileSync,
  spawn,
  type ChildProcess,
} from 'child_process';
import { createHash, randomBytes } from 'crypto';
import { fileURLToPath } from 'url';
import {
  describeCron,
  expandSpecial,
  isSpecialCron,
  matchesCron,
  nextCronRun,
  parseCron,
} from '../shared/cron-expr.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = process.env.SM_ROOT
  ? path.resolve(process.env.SM_ROOT)
  : path.resolve(__dirname, '..');
const dataDir = path.join(rootDir, 'data');
fs.mkdirSync(dataDir, { recursive: true });

const db = new Database(path.join(dataDir, 'cron.db'));
db.pragma('journal_mode = WAL');

// 旧版实现把任务存在 SQLite 里；现在任务以系统 crontab 为准，这里只留"运行日志"
db.exec('DROP TABLE IF EXISTS cron_tasks');
db.exec(`
  CREATE TABLE IF NOT EXISTS cron_runs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    task_id TEXT NOT NULL,
    started_at INTEGER NOT NULL,
    status TEXT NOT NULL,
    output TEXT NOT NULL DEFAULT '',
    duration_ms INTEGER
  );
  CREATE INDEX IF NOT EXISTS idx_cron_runs_task ON cron_runs(task_id, started_at DESC);
  CREATE TABLE IF NOT EXISTS cron_task_meta (
    task_id TEXT PRIMARY KEY,
    total_runs INTEGER NOT NULL DEFAULT 0
  );
`);

/** 日志保留时长：7 天 */
const RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
/** 单次输出最多留 64KB，避免日志库无限膨胀 */
const MAX_OUTPUT_CHARS = 64 * 1024;
/** 日志弹窗最多展示的条数（按时间倒序，取最近的） */
const MAX_RUNS_SHOWN = 200;

interface RunRow {
  id: number;
  task_id: string;
  started_at: number;
  status: 'ok' | 'fail';
  output: string;
  duration_ms: number | null;
}

function pruneRuns(nowMs = Date.now()): void {
  db.prepare('DELETE FROM cron_runs WHERE started_at < ?').run(nowMs - RETENTION_MS);
}

function countRuns(taskId: string): number {
  const row = db
    .prepare('SELECT COUNT(*) AS c FROM cron_runs WHERE task_id = ?')
    .get(taskId) as { c: number } | undefined;
  return row?.c ?? 0;
}

function getLastRun(taskId: string): RunRow | null {
  return (db
    .prepare(
      'SELECT * FROM cron_runs WHERE task_id = ? ORDER BY started_at DESC LIMIT 1',
    )
    .get(taskId) ?? null) as RunRow | null;
}

function getTotalRuns(taskId: string): number {
  const row = db
    .prepare('SELECT total_runs FROM cron_task_meta WHERE task_id = ?')
    .get(taskId) as { total_runs: number } | undefined;
  return row ? row.total_runs : countRuns(taskId);
}

function recordRun(
  taskId: string,
  startedAt: number,
  status: 'ok' | 'fail',
  output: string,
  durationMs: number | null,
): void {
  pruneRuns();
  db.prepare(
    'INSERT INTO cron_runs (task_id, started_at, status, output, duration_ms) VALUES (?, ?, ?, ?, ?)',
  ).run(
    taskId,
    startedAt,
    status,
    String(output ?? '').slice(0, MAX_OUTPUT_CHARS),
    durationMs,
  );
  db.prepare(
    `INSERT INTO cron_task_meta (task_id, total_runs) VALUES (?, 1)
     ON CONFLICT(task_id) DO UPDATE SET total_runs = total_runs + 1`,
  ).run(taskId);
}

/** 把旧版"每任务一行"的 cron_history 迁移到新的按次日志表 */
function migrateLegacyHistory(): void {
  const has = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'cron_history'")
    .get();
  if (!has) return;
  try {
    const rows = db.prepare('SELECT * FROM cron_history').all() as Array<{
      key: string;
      last_run_at: number | null;
      last_status: string | null;
      last_output: string | null;
      run_count: number;
    }>;
    const entries = parseCrontab(readCrontabLines());
    for (const row of rows) {
      if (!row.last_run_at) continue;
      // 旧表 key 就是 `表达式\u0000命令`（没有 legacy: 前缀）
      const entry = entries.find((e) => taskKey(e.cron, e.command) === row.key);
      if (!entry) continue;
      const taskId = taskIdentity(entry);
      db.prepare(
        'INSERT INTO cron_runs (task_id, started_at, status, output, duration_ms) VALUES (?, ?, ?, ?, ?)',
      ).run(
        taskId,
        row.last_run_at,
        row.last_status === 'fail' ? 'fail' : 'ok',
        String(row.last_output ?? '').slice(0, MAX_OUTPUT_CHARS),
        null,
      );
      db.prepare(
        `INSERT INTO cron_task_meta (task_id, total_runs) VALUES (?, ?)
         ON CONFLICT(task_id) DO UPDATE SET total_runs = MAX(total_runs, excluded.total_runs)`,
      ).run(taskId, Math.max(1, row.run_count));
    }
  } catch (e) {
    console.warn('[Cron] 旧日志迁移失败：', e instanceof Error ? e.message : e);
  }
  db.exec('DROP TABLE IF EXISTS cron_history');
  console.log('[Cron] 旧执行日志已迁移到新的按次日志表');
}

// ---------------------------------------------------------------------------
// crontab 读写（crontab -l / crontab -）
// ---------------------------------------------------------------------------

export function readCrontabLines(): string[] {
  try {
    const out = execFileSync('crontab', ['-l'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const lines = out.replace(/\r/g, '').split('\n');
    while (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
    return lines;
  } catch (e) {
    // "no crontab for xxx"（退出码 1）视为空
    return [];
  }
}

function writeCrontab(lines: string[]): Promise<void> {
  const content = lines.length > 0 ? `${lines.join('\n')}\n` : '';
  return new Promise((resolve, reject) => {
    const child = spawn('crontab', ['-'], { stdio: ['pipe', 'ignore', 'pipe'] });
    let err = '';
    child.stderr?.on('data', (d) => {
      err += d.toString();
    });
    child.on('error', (e) => reject(e));
    child.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(err.trim() || `crontab 写入失败（exit ${code}）`));
    });
    child.stdin.write(content);
    child.stdin.end();
  });
}

/** 编辑 crontab 的串行队列：读写之间不会交错 */
let writeChain: Promise<unknown> = Promise.resolve();
function mutateCrontab(
  fn: (lines: string[]) => string[],
): Promise<string[]> {
  const task = writeChain.then(async () => {
    const lines = readCrontabLines();
    const next = fn(lines);
    await writeCrontab(next);
    return next;
  });
  writeChain = task.then(
    () => undefined,
    () => undefined,
  );
  return task;
}

// ---------------------------------------------------------------------------
// crontab 解析
// ---------------------------------------------------------------------------

/** 任务标记：`# bt-task [稳定ID]: 名称`（旧格式没有 ID，编辑时会补上） */
const MARK_RE = /^\s*#\s*bt-task\s*(?:\[([A-Za-z0-9_-]{4,40})\])?\s*:\s*(.*?)\s*$/;

function markerText(name: string, id: string | null): string {
  return id ? `# bt-task [${id}]: ${name}` : `# bt-task: ${name}`;
}

function newTaskId(): string {
  return randomBytes(6).toString('hex');
}

interface CronEntry {
  /** 条目在列表中的序号（读写时按此定位，列表每次重新解析） */
  id: number;
  /** 稳定任务 ID（写进标记行；老任务可能没有） */
  taskId: string | null;
  name: string;
  cron: string;
  command: string;
  enabled: boolean;
  /** 是否有 `# bt-task:` 名称标记行 */
  hasMarker: boolean;
  /** 名称标记行所在行号 */
  markLine: number | null;
  /** cron 命令行所在行号 */
  lineIndex: number;
  /** 命令行的原文 */
  raw: string;
}

function deriveName(command: string): string {
  const first = String(command ?? '').trim().split(/\s+/)[0] ?? '';
  let base = first.replace(/^["']|["']$/g, '');
  base = base.slice(base.lastIndexOf('/') + 1);
  return base || '定时任务';
}

function tryParseCronLine(line: string): {
  cron: string;
  command: string;
} | null {
  if (!line || line.startsWith('#')) return null;
  // 环境变量行（SHELL= / PATH= / MAILTO= 等）不是任务
  if (/^[A-Za-z_][A-Za-z0-9_]*\s*=/.test(line)) return null;
  const special = line.match(/^(@[A-Za-z]+)\s+(.+)$/);
  if (special) {
    const command = special[2].trim();
    if (!command) return null;
    return { cron: special[1].toLowerCase(), command };
  }
  const parts = line.split(/\s+/);
  if (parts.length < 6) return null;
  const cron = parts.slice(0, 5).join(' ');
  if (!parseCron(cron).ok) return null;
  const command = parts.slice(5).join(' ').trim();
  if (!command) return null;
  return { cron, command };
}

export function parseCrontab(lines: string[]): CronEntry[] {
  const entries: CronEntry[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const mark = MARK_RE.exec(line);
    if (mark) {
      const name = mark[2].trim();
      const markId = mark[1] ?? null;
      const next = lines[i + 1] ?? '';
      // 启用的任务：标记行后紧跟 cron 行
      const enabledPart = tryParseCronLine(next);
      if (enabledPart) {
        entries.push({
          id: entries.length,
          taskId: markId,
          name,
          cron: enabledPart.cron,
          command: enabledPart.command,
          enabled: true,
          hasMarker: true,
          markLine: i,
          lineIndex: i + 1,
          raw: next,
        });
        i += 1;
        continue;
      }
      // 停用的任务：标记行后紧跟 "# 0 3 * * * cmd"（注释掉的 cron 行）
      const disabledText = next.startsWith('#')
        ? next.replace(/^#\s?/, '')
        : null;
      const disabledPart = disabledText ? tryParseCronLine(disabledText) : null;
      if (disabledPart) {
        entries.push({
          id: entries.length,
          taskId: markId,
          name,
          cron: disabledPart.cron,
          command: disabledPart.command,
          enabled: false,
          hasMarker: true,
          markLine: i,
          lineIndex: i + 1,
          raw: next,
        });
        i += 1;
        continue;
      }
      continue; // 孤立标记，正常当注释
    }
    const part = tryParseCronLine(line);
    if (part) {
      entries.push({
        id: entries.length,
        taskId: null,
        name: deriveName(part.command),
        cron: part.cron,
        command: part.command,
        enabled: true,
        hasMarker: false,
        markLine: null,
        lineIndex: i,
        raw: line,
      });
    }
  }
  return entries;
}

function findEntry(lines: string[], id: number): CronEntry | null {
  const entries = parseCrontab(lines);
  return entries[id] ?? null;
}

function taskKey(cron: string, command: string): string {
  return `${cron}\u0000${command}`;
}

/** 老任务（还没有稳定 ID）用的临时身份：由表达式+命令算出来 */
function legacyKey(cron: string, command: string): string {
  return `legacy:${createHash('sha1').update(`${cron}\u0000${command}`).digest('hex').slice(0, 16)}`;
}

/** 任务在日志库里用的身份：有稳定 ID 用 ID，否则用 legacy 兼容键 */
function taskIdentity(entry: CronEntry): string {
  return entry.taskId ?? legacyKey(entry.cron, entry.command);
}

/** 老任务第一次被编辑时：把日志从临时身份迁到新 ID 上 */
function adoptTaskId(entry: CronEntry): string {
  if (entry.taskId) return entry.taskId;
  const id = newTaskId();
  const legacy = legacyKey(entry.cron, entry.command);
  const legacyCount = getTotalRuns(legacy);
  db.prepare('UPDATE cron_runs SET task_id = ? WHERE task_id = ?').run(id, legacy);
  if (legacyCount > 0) {
    db.prepare(
      `INSERT INTO cron_task_meta (task_id, total_runs) VALUES (?, ?)
       ON CONFLICT(task_id) DO UPDATE SET total_runs = MAX(total_runs, excluded.total_runs)`,
    ).run(id, legacyCount);
  }
  db.prepare('DELETE FROM cron_task_meta WHERE task_id = ?').run(legacy);
  return id;
}

/** 删除任务时连带清掉它的日志 */
function purgeTaskLogs(taskId: string): void {
  db.prepare('DELETE FROM cron_runs WHERE task_id = ?').run(taskId);
  db.prepare('DELETE FROM cron_task_meta WHERE task_id = ?').run(taskId);
}

function sanitizeName(name: string): string {
  return String(name ?? '')
    .replace(/[\r\n]+/g, ' ')
    .trim()
    .slice(0, 64);
}

/** 任务行文本；停用时整行加 `# ` 前缀注释掉 */
function cronLineText(cron: string, command: string, enabled: boolean): string {
  const raw = `${cron} ${command}`;
  return enabled ? raw : `# ${raw}`;
}

function replaceEntryLines(
  lines: string[],
  entry: CronEntry,
  name: string,
  cron: string,
  command: string,
  enabled: boolean,
  taskId: string,
): string[] {
  const out = [...lines];
  const text = cronLineText(cron, command, enabled);
  const mark = markerText(name, taskId);
  if (entry.hasMarker && entry.markLine != null) {
    out[entry.markLine] = mark;
    out[entry.lineIndex] = text;
  } else {
    out.splice(entry.lineIndex, 0, mark);
    out[entry.lineIndex + 1] = text;
  }
  return out;
}

function removeEntryLines(lines: string[], entry: CronEntry): string[] {
  const out = [...lines];
  const idxs = [entry.lineIndex];
  if (entry.markLine != null) idxs.push(entry.markLine);
  idxs.sort((a, b) => b - a);
  for (const idx of idxs) out.splice(idx, 1);
  return out;
}

// ---------------------------------------------------------------------------
// 任务 CRUD（对系统 crontab 读写）
// ---------------------------------------------------------------------------

export interface CronTaskInput {
  name: string;
  cron: string;
  command: string;
  enabled: boolean;
  /** 执行目录，写入 crontab 时变成 `cd '目录' && 命令`；空 = 默认目录（用户 home） */
  dir?: string | null;
}

/** shell 单引号转义 */
function shQuote(text: string): string {
  return `'${text.replace(/'/g, `'\\''`)}'`;
}

/** 任务默认执行目录：与系统 cron 一致，为用户 home */
export function defaultWorkingDir(): string {
  return process.env.HOME || '/';
}

/**
 * 从 `cd '目录' && 命令` 形式的任务里拆出目录。
 * 只认绝对路径；拆不出来就当作普通命令（dir = null）。
 */
export function splitDir(fullCommand: string): { dir: string | null; command: string } {
  const text = String(fullCommand ?? '').trim();
  if (!text.startsWith('cd ')) return { dir: null, command: text };
  const rest = text.slice(3);
  let dir = '';
  let after = '';

  if (rest.startsWith("'")) {
    let i = 1;
    while (i < rest.length) {
      if (rest[i] === "'") {
        if (rest.slice(i, i + 4) === "'\\''") {
          dir += "'";
          i += 4;
          continue;
        }
        break;
      }
      dir += rest[i];
      i += 1;
    }
    if (i >= rest.length) return { dir: null, command: text };
    after = rest.slice(i + 1);
  } else if (rest.startsWith('"')) {
    const end = rest.indexOf('"', 1);
    if (end < 0) return { dir: null, command: text };
    dir = rest.slice(1, end);
    after = rest.slice(end + 1);
  } else {
    const m = /^([^\s&;|<>]+)([\s\S]*)$/.exec(rest);
    if (!m) return { dir: null, command: text };
    dir = m[1];
    after = m[2];
  }

  const tail = /^\s*&&\s*([\s\S]+)$/.exec(after);
  if (!tail) return { dir: null, command: text };
  if (!dir.startsWith('/')) return { dir: null, command: text };
  const command = tail[1].trim();
  if (!command) return { dir: null, command: text };
  return { dir, command };
}

function composeCommand(dir: string | null | undefined, command: string): string {
  const cmd = String(command ?? '').trim();
  const d = typeof dir === 'string' ? dir.trim() : '';
  if (!d) return cmd;
  return `cd ${shQuote(d)} && ${cmd}`;
}

/** 校验执行目录：可空；给了就必须是绝对路径 */
export function validateDir(dir: unknown): string | null {
  if (dir === null || dir === undefined || dir === '') return null;
  if (typeof dir !== 'string') return '执行目录无效';
  const t = dir.trim();
  if (!t) return null;
  if (t.length > 512) return '执行目录过长';
  if (!t.startsWith('/')) return '执行目录必须是绝对路径（以 / 开头）';
  if (/[\r\n]/.test(t)) return '执行目录不能包含换行';
  return null;
}

export async function createCronTask(input: CronTaskInput): Promise<void> {
  const name = sanitizeName(input.name);
  const cron = input.cron.trim();
  const command = composeCommand(input.dir, input.command);
  const text = cronLineText(cron, command, input.enabled);
  const taskId = newTaskId();
  await mutateCrontab((lines) => {
    const out = [...lines];
    out.push(markerText(name, taskId));
    out.push(text);
    return out;
  });
  markCurrentMinuteHandled(cron, command);
}

export async function updateCronTask(
  id: number,
  patch: Partial<CronTaskInput>,
): Promise<'updated' | 'not_found'> {
  let found = false;
  let resultCron = '';
  let resultCommand = '';
  await mutateCrontab((lines) => {
    const entry = findEntry(lines, id);
    if (!entry) return lines;
    found = true;
    const name = patch.name !== undefined ? sanitizeName(patch.name) : entry.name;
    const cron = patch.cron !== undefined ? patch.cron.trim() : entry.cron;
    const existing = splitDir(entry.command);
    const dir =
      patch.dir !== undefined ? (patch.dir ? String(patch.dir).trim() : null) : existing.dir;
    const command =
      patch.command !== undefined ? patch.command.trim() : existing.command;
    const enabled = patch.enabled !== undefined ? !!patch.enabled : entry.enabled;
    const full = composeCommand(dir, command);
    resultCron = cron;
    resultCommand = full;
    // 老任务（标记里还没有稳定 ID）第一次编辑时补 ID，并把旧日志迁到新 ID 下
    const taskId = adoptTaskId(entry);
    return replaceEntryLines(lines, entry, name, cron, full, enabled, taskId);
  });
  if (found) {
    markCurrentMinuteHandled(resultCron, resultCommand);
  }
  return found ? 'updated' : 'not_found';
}

export async function deleteCronTask(id: number): Promise<boolean> {
  let found = false;
  await mutateCrontab((lines) => {
    const entry = findEntry(lines, id);
    if (!entry) return lines;
    found = true;
    // 正在跑的任务先停掉
    const proc = runningProcs.get(taskKey(entry.cron, entry.command));
    if (proc) {
      try {
        proc.kill('SIGTERM');
      } catch {
        /* ignore */
      }
    }
    purgeTaskLogs(taskIdentity(entry));
    return removeEntryLines(lines, entry);
  });
  return found;
}

// ---------------------------------------------------------------------------
// 执行（调度器 + 立即执行）
// ---------------------------------------------------------------------------

const runningKeys = new Set<string>();
const runningProcs = new Map<string, ChildProcess | null>();

function nextRunOf(cron: string, fromMs: number): number | null {
  const expanded = expandSpecial(cron);
  if (expanded === '@reboot') return null;
  const parsed = parseCron(expanded);
  if (!parsed.ok) return null;
  return nextCronRun(parsed.fields, fromMs);
}

function startRun(entry: CronEntry, startedAtMs: number): boolean {
  const cron = entry.cron;
  const command = entry.command;
  const k = taskKey(cron, command);
  if (runningKeys.has(k)) return false;
  runningKeys.add(k);
  runningProcs.set(k, null);
  const taskId = taskIdentity(entry);
  const done = (status: 'ok' | 'fail', output: string): void => {
    if (!runningKeys.has(k)) return;
    runningKeys.delete(k);
    runningProcs.delete(k);
    recordRun(taskId, startedAtMs, status, output, Date.now() - startedAtMs);
    console.log(
      `[Cron] ${status === 'ok' ? '执行成功' : '执行失败'}: ${command.slice(0, 80)}`,
    );
  };
  try {
    const child = exec(
      command,
      {
        shell: '/bin/bash',
        // 与系统 cron 一致：默认在用户 home 下执行（任务里写了 cd 目录则自己切）
        cwd: defaultWorkingDir(),
        maxBuffer: 4 * 1024 * 1024,
      },
      (err, stdout, stderr) => {
        const combined = `${stdout ?? ''}${stderr ? `\n${stderr}` : ''}`;
        if (err && !combined) {
          done('fail', err.message);
        } else {
          done(err ? 'fail' : 'ok', combined);
        }
      },
    );
    child.on('error', (e) => done('fail', e.message));
    runningProcs.set(k, child);
    return true;
  } catch (e) {
    done('fail', e instanceof Error ? e.message : String(e));
    return true;
  }
}

export function runCronTaskNow(id: number): 'started' | 'not_found' | 'running' {
  const lines = readCrontabLines();
  const entry = findEntry(lines, id);
  if (!entry) return 'not_found';
  const k = taskKey(entry.cron, entry.command);
  if (runningKeys.has(k)) return 'running';
  startRun(entry, Date.now());
  // 手动执行过的这一分钟不再由调度器补跑
  markCurrentMinuteHandled(entry.cron, entry.command);
  return 'started';
}

/** 新建 / 编辑完成后，当前这一分钟视为已处理，首次执行从下一个匹配分钟开始 */
function markCurrentMinuteHandled(cron: string, command: string): void {
  const parsed = parseCron(expandSpecial(cron));
  if (!parsed.ok) return;
  if (!matchesCron(parsed.fields, new Date())) return;
  lastTriggeredMinute.set(
    taskKey(cron, command),
    Math.floor(Date.now() / 60_000) * 60_000,
  );
}

// ---------------------------------------------------------------------------
// 调度器
// ---------------------------------------------------------------------------

const lastTriggeredMinute = new Map<string, number>();
let cronDaemonCheckAt = 0;
let cronDaemonRunningFlag = false;

function detectCronDaemon(): boolean {
  try {
    const out = execFileSync('ps', ['-eo', 'comm='], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    return out
      .split('\n')
      .some((l) => {
        const t = l.trim();
        return t === 'cron' || t === 'crond';
      });
  } catch {
    return false;
  }
}

function tick(): void {
  const now = Date.now();
  if (now >= cronDaemonCheckAt) {
    cronDaemonRunningFlag = detectCronDaemon();
    cronDaemonCheckAt = now + 60_000;
  }
  // 系统里已有 crond 在跑时交还给系统，避免同一任务两边各跑一次
  if (cronDaemonRunningFlag) return;

  let lines: string[];
  try {
    lines = readCrontabLines();
  } catch {
    return;
  }
  const entries = parseCrontab(lines);
  const dueMinute = Math.floor(now / 60_000) * 60_000;
  const nowDate = new Date(now);
  for (const entry of entries) {
    if (!entry.enabled) continue;
    const k = taskKey(entry.cron, entry.command);
    if (runningKeys.has(k)) continue;
    const parsed = parseCron(expandSpecial(entry.cron));
    if (!parsed.ok) continue;
    if (!matchesCron(parsed.fields, nowDate)) continue;
    if (lastTriggeredMinute.get(k) === dueMinute) continue;
    lastTriggeredMinute.set(k, dueMinute);
    startRun(entry, now);
  }
}

let tickTimer: ReturnType<typeof setInterval> | null = null;

/**
 * 启动调度器。执行来源是系统 crontab：
 * 本容器里 cron 守护进程未运行，由本进程代为按时执行；
 * 若检测到 crond 已在运行，则自动让位，避免重复执行。
 */
export function startCronScheduler(): void {
  if (tickTimer) return;
  migrateLegacyHistory();
  pruneRuns();
  cronDaemonRunningFlag = detectCronDaemon();
  cronDaemonCheckAt = Date.now() + 60_000;
  tickTimer = setInterval(tick, 5000);
  tickTimer.unref?.();
  const count = parseCrontab(readCrontabLines()).length;
  console.log(
    `[Cron] 定时任务调度器已启动（crontab 共 ${count} 个任务，cron 守护进程${cronDaemonRunningFlag ? '运行中，由系统执行' : '未运行，由本进程执行'}）`,
  );
}

// ---------------------------------------------------------------------------
// 列表
// ---------------------------------------------------------------------------

export interface CronTaskView {
  id: number;
  /** 稳定标识（有 bt-task ID 用它，老任务用 cron+命令推导），用于排序/日志 */
  key: string;
  /** 是否带 bt-task 标记行（可以拖动排序） */
  movable: boolean;
  name: string;
  cron: string;
  schedule_text: string;
  /** 展示用命令（不含自动加的 cd 前缀） */
  command: string;
  /** 执行目录；空表示默认目录（用户 home） */
  dir: string | null;
  enabled: boolean;
  special: boolean;
  editable: boolean;
  running: boolean;
  next_run_at: string | null;
  last_run_at: string | null;
  last_status: 'ok' | 'fail' | null;
  last_output: string | null;
  run_count: number;
}

function toView(entry: CronEntry, now: number): CronTaskView {
  const k = taskKey(entry.cron, entry.command);
  const taskId = taskIdentity(entry);
  const last = getLastRun(taskId);
  const total = getTotalRuns(taskId);
  const special = isSpecialCron(entry.cron);
  const { dir, command } = splitDir(entry.command);
  return {
    id: entry.id,
    key: taskIdentity(entry),
    movable: entry.hasMarker,
    name: entry.name,
    cron: entry.cron,
    schedule_text: describeCron(entry.cron),
    command,
    dir,
    enabled: entry.enabled,
    special,
    editable: !(special && expandSpecial(entry.cron) === entry.cron),
    running: runningKeys.has(k),
    next_run_at: toIso(nextRunOf(entry.cron, now)),
    last_run_at: toIso(last?.started_at ?? null),
    last_status: last?.status ?? null,
    last_output: last?.output ?? null,
    run_count: total,
  };
}

function toIso(ms: number | null): string | null {
  return ms == null ? null : new Date(ms).toISOString();
}

export function listCronTasks(): CronTaskView[] {
  const lines = readCrontabLines();
  const now = Date.now();
  return parseCrontab(lines).map((entry) => toView(entry, now));
}

interface CronBlock {
  key: string;
  /** 块起始行（标记行；没有标记时就是 cron 行） */
  start: number;
  /** 块结束行（cron 行） */
  end: number;
}

/**
 * 按给定 key 顺序重排 crontab 里的 bt-task 块。
 * 只移动带标记的块，块外的行（用户自己的 cron/注释/空行）保持原位。
 */
export async function reorderCronTasks(keys: string[]): Promise<CronTaskView[]> {
  await mutateCrontab((lines) => {
    const entries = parseCrontab(lines);
    const blocks: CronBlock[] = entries
      .filter((e) => e.hasMarker && e.markLine != null)
      .map((e) => ({
        key: taskIdentity(e),
        start: e.markLine as number,
        end: e.lineIndex,
      }));
    if (blocks.length < 2) return lines;

    const byKey = new Map<string, CronBlock>();
    for (const b of blocks) {
      // 同一 cron+命令的老任务会撞 key，没法区分，放弃排序
      if (byKey.has(b.key)) return lines;
      byKey.set(b.key, b);
    }

    const ordered: CronBlock[] = [];
    const seen = new Set<string>();
    for (const key of keys) {
      const b = byKey.get(key);
      if (b && !seen.has(key)) {
        ordered.push(b);
        seen.add(key);
      }
    }
    // 没提交的（刚新增/外部修改）保持原相对顺序放到末尾
    for (const b of blocks) {
      if (!seen.has(b.key)) {
        ordered.push(b);
        seen.add(b.key);
      }
    }
    if (ordered.length !== blocks.length) return lines;

    const out: string[] = [];
    let slot = 0;
    for (let i = 0; i < lines.length; ) {
      const b = blocks[slot];
      if (b && i === b.start) {
        const src = ordered[slot];
        out.push(...lines.slice(src.start, src.end + 1));
        i = b.end + 1;
        slot += 1;
        continue;
      }
      out.push(lines[i]);
      i += 1;
    }
    return out;
  });
  return listCronTasks();
}

export function getCronTask(id: number): CronTaskView | null {
  const lines = readCrontabLines();
  const entry = findEntry(lines, id);
  if (!entry) return null;
  return toView(entry, Date.now());
}

/** 某个任务近 7 天的执行日志（按时间倒序） */
export function listTaskRuns(id: number): {
  runs: Array<{
    id: number;
    started_at: string;
    status: 'ok' | 'fail';
    output: string;
    duration_ms: number | null;
  }>;
  total_runs: number;
  retention_days: number;
} | null {
  const entry = findEntry(readCrontabLines(), id);
  if (!entry) return null;
  pruneRuns();
  const taskId = taskIdentity(entry);
  const rows = db
    .prepare(
      'SELECT * FROM cron_runs WHERE task_id = ? ORDER BY started_at DESC LIMIT ?',
    )
    .all(taskId, MAX_RUNS_SHOWN) as RunRow[];
  return {
    runs: rows.map((r) => ({
      id: r.id,
      started_at: new Date(r.started_at).toISOString(),
      status: r.status,
      output: r.output,
      duration_ms: r.duration_ms,
    })),
    total_runs: getTotalRuns(taskId),
    retention_days: RETENTION_MS / (24 * 60 * 60 * 1000),
  };
}