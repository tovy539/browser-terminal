import type { Express, NextFunction, Request, Response } from 'express';
import {
  createCronTask,
  defaultWorkingDir,
  deleteCronTask,
  getCronTask,
  listCronTasks,
  listTaskRuns,
  reorderCronTasks,
  runCronTaskNow,
  updateCronTask,
  validateDir,
} from './cron.js';
import { isAuthRequired, verifyToken } from './auth.js';
import { resolveAuthToken } from './cookies.js';
import { parseCron } from '../shared/cron-expr.js';

function requireTerminalSession(req: Request, res: Response, next: NextFunction): void {
  if (!isAuthRequired()) {
    next();
    return;
  }
  const token = resolveAuthToken(req.headers.cookie, req.headers.authorization);
  if (verifyToken(token)) {
    next();
    return;
  }
  res.status(401).json({ detail: '请先登录浏览器终端' });
}

/** 创建 / 更新时使用：要求标准 5 段 cron（不支持 @daily 等特殊写法） */
function validateCronValue(cron: unknown): string | null {
  if (typeof cron !== 'string') return 'Cron 表达式无效';
  const t = cron.trim();
  const parsed = parseCron(t);
  if (!parsed.ok) return `Cron 表达式无效：${parsed.error}`;
  if (t.length > 128) return 'Cron 表达式过长';
  return null;
}

function isValidName(v: unknown): v is string {
  if (typeof v !== 'string') return false;
  const t = v.trim();
  return t.length > 0 && t.length <= 64 && !/[/\\]/.test(t) && !/[\r\n]/.test(t);
}

function isValidCommand(v: unknown): v is string {
  if (typeof v !== 'string') return false;
  const t = v.trim();
  return t.length > 0 && t.length <= 20000;
}

function idOf(req: Request): number | null {
  const raw = req.params.id;
  if (!/^\d+$/.test(raw ?? '')) return null;
  const n = Number(raw);
  return Number.isSafeInteger(n) && n >= 0 ? n : null;
}

export function registerCronRoutes(app: Express): void {
  app.get('/api/cron/meta', requireTerminalSession, (_req, res) => {
    res.json({ default_dir: defaultWorkingDir() });
  });

  app.get('/api/cron/tasks', requireTerminalSession, (_req, res) => {
    try {
      res.json(listCronTasks());
    } catch (e) {
      res.status(500).json({ detail: e instanceof Error ? e.message : '读取 crontab 失败' });
    }
  });

  app.put('/api/cron/tasks/order', requireTerminalSession, async (req, res) => {
    const order = (req.body as { order?: unknown })?.order;
    if (!Array.isArray(order) || order.some((k) => typeof k !== 'string' || !k)) {
      res.status(400).json({ detail: '顺序参数无效' });
      return;
    }
    try {
      res.json(await reorderCronTasks(order as string[]));
    } catch (e) {
      res.status(500).json({ detail: `保存排序失败：${e instanceof Error ? e.message : e}` });
    }
  });

  app.post('/api/cron/tasks', requireTerminalSession, async (req, res) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    if (!isValidName(body.name)) {
      res.status(422).json({ detail: '名称无效（1–64 字符，不可含 / 或 \\）' });
      return;
    }
    const cronErr = validateCronValue(body.cron);
    if (cronErr) {
      res.status(422).json({ detail: cronErr });
      return;
    }
    if (!isValidCommand(body.command)) {
      res.status(422).json({ detail: '执行命令不能为空（最多 20000 字符）' });
      return;
    }
    const dirErr = validateDir(body.dir);
    if (dirErr) {
      res.status(422).json({ detail: dirErr });
      return;
    }
    try {
      await createCronTask({
        name: String(body.name).trim(),
        cron: String(body.cron).trim(),
        command: String(body.command).trim(),
        enabled: body.enabled !== false,
        dir: typeof body.dir === 'string' && body.dir.trim() ? body.dir.trim() : null,
      });
      res.status(201).json({ ok: true, message: '任务已创建' });
    } catch (e) {
      res.status(500).json({ detail: e instanceof Error ? e.message : '写入 crontab 失败' });
    }
  });

  app.get('/api/cron/tasks/:id', requireTerminalSession, (req, res) => {
    const id = idOf(req);
    const task = id == null ? null : getCronTask(id);
    if (!task) {
      res.status(404).json({ detail: '任务不存在' });
      return;
    }
    res.json(task);
  });

  app.get('/api/cron/tasks/:id/runs', requireTerminalSession, (req, res) => {
    const id = idOf(req);
    if (id == null) {
      res.status(404).json({ detail: '任务不存在' });
      return;
    }
    const data = listTaskRuns(id);
    if (!data) {
      res.status(404).json({ detail: '任务不存在' });
      return;
    }
    res.json(data);
  });

  app.patch('/api/cron/tasks/:id', requireTerminalSession, async (req, res) => {
    const id = idOf(req);
    if (id == null) {
      res.status(404).json({ detail: '任务不存在' });
      return;
    }
    const body = (req.body ?? {}) as Record<string, unknown>;
    const patch: {
      name?: string;
      cron?: string;
      command?: string;
      enabled?: boolean;
      dir?: string | null;
    } = {};
    if (body.name !== undefined) {
      if (!isValidName(body.name)) {
        res.status(422).json({ detail: '名称无效（1–64 字符，不可含 / 或 \\）' });
        return;
      }
      patch.name = String(body.name).trim();
    }
    if (body.cron !== undefined) {
      const cronErr = validateCronValue(body.cron);
      if (cronErr) {
        res.status(422).json({ detail: cronErr });
        return;
      }
      patch.cron = String(body.cron).trim();
    }
    if (body.command !== undefined) {
      if (!isValidCommand(body.command)) {
        res.status(422).json({ detail: '执行命令不能为空（最多 20000 字符）' });
        return;
      }
      patch.command = String(body.command).trim();
    }
    if (body.enabled !== undefined) {
      patch.enabled = body.enabled !== false;
    }
    if (body.dir !== undefined) {
      const dirErr = validateDir(body.dir);
      if (dirErr) {
        res.status(422).json({ detail: dirErr });
        return;
      }
      patch.dir = typeof body.dir === 'string' ? body.dir.trim() : null;
    }
    try {
      const result = await updateCronTask(id, patch);
      if (result === 'not_found') {
        res.status(404).json({ detail: '任务不存在（crontab 可能已被外部修改，请刷新列表）' });
        return;
      }
      res.json({ ok: true, message: '任务已更新' });
    } catch (e) {
      res.status(500).json({ detail: e instanceof Error ? e.message : '写入 crontab 失败' });
    }
  });

  app.delete('/api/cron/tasks/:id', requireTerminalSession, async (req, res) => {
    const id = idOf(req);
    if (id == null) {
      res.status(404).json({ detail: '任务不存在' });
      return;
    }
    try {
      const ok = await deleteCronTask(id);
      if (!ok) {
        res.status(404).json({ detail: '任务不存在（crontab 可能已被外部修改，请刷新列表）' });
        return;
      }
      res.json({ ok: true, message: '已删除任务' });
    } catch (e) {
      res.status(500).json({ detail: e instanceof Error ? e.message : '写入 crontab 失败' });
    }
  });

  app.post('/api/cron/tasks/:id/run', requireTerminalSession, (req, res) => {
    const id = idOf(req);
    if (id == null) {
      res.status(404).json({ detail: '任务不存在' });
      return;
    }
    const result = runCronTaskNow(id);
    if (result === 'not_found') {
      res.status(404).json({ detail: '任务不存在' });
      return;
    }
    if (result === 'running') {
      res.status(409).json({ detail: '任务正在执行中' });
      return;
    }
    res.json({ ok: true, message: '已开始执行' });
  });
}