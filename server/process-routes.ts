import type { Express, NextFunction, Request, Response } from 'express';
import { execFileSync } from 'node:child_process';
import { isAuthRequired, verifyToken } from './auth.js';
import { resolveAuthToken } from './cookies.js';

function requireAuth(req: Request, res: Response, next: NextFunction): void {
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

export interface ProcInfo {
  pid: number;
  /** 父进程 PID */
  ppid: number;
  name: string;
  cpu: number;
  mem_percent: number;
  rss_kb: number;
  /** 完整命令行参数（过长会截断） */
  args: string;
}

function runPs(args: string[]): string {
  return execFileSync('ps', args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
    timeout: 5000,
    maxBuffer: 16 * 1024 * 1024,
  });
}

function listProcesses(): ProcInfo[] {
  // 命令行参数单独取一次：comm 和 args 都可能含空格，放同一条 ps 里没法可靠切分
  const argsByPid = new Map<number, string>();
  for (const line of runPs(['-eo', 'pid=,args=']).split('\n')) {
    const m = /^\s*(\d+)\s+(.*)$/.exec(line);
    if (m) argsByPid.set(Number(m[1]), m[2].trim());
  }

  const out = runPs(['-eo', 'pid=,ppid=,pcpu=,pmem=,rss=,comm=']);
  const rows: ProcInfo[] = [];
  for (const line of out.split('\n')) {
    // pid ppid pcpu pmem rss comm（comm 里可能有空格，放最后）
    const m = /^\s*(\d+)\s+(\d+)\s+([\d.]+)\s+([\d.]+)\s+(\d+)\s+(.+?)\s*$/.exec(line);
    if (!m) continue;
    const pid = Number(m[1]);
    rows.push({
      pid,
      ppid: Number(m[2]),
      cpu: Number(m[3]),
      mem_percent: Number(m[4]),
      rss_kb: Number(m[5]),
      name: m[6],
      args: (argsByPid.get(pid) ?? '').slice(0, 1000),
    });
  }
  rows.sort((a, b) => b.cpu - a.cpu || b.rss_kb - a.rss_kb);
  return rows;
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** 进程管理器：列出进程、结束选中的进程（仅本机） */
export function registerProcessRoutes(app: Express): void {
  app.get('/api/processes', requireAuth, (_req, res) => {
    try {
      res.json({ processes: listProcesses(), ts: Date.now() });
    } catch (e) {
      res.status(500).json({ detail: `读取进程列表失败：${e instanceof Error ? e.message : e}` });
    }
  });

  app.post('/api/processes/kill', requireAuth, async (req, res) => {
    const pid = Number((req.body as { pid?: unknown } | undefined)?.pid);
    if (!Number.isInteger(pid) || pid <= 1) {
      res.status(400).json({ detail: '无效的 PID（不能结束 init 进程）' });
      return;
    }
    if (pid === process.pid) {
      res.status(400).json({ detail: '不能结束终端服务自身，否则当前页面会断开' });
      return;
    }
    if (!isAlive(pid)) {
      res.status(404).json({ detail: `进程 ${pid} 已不存在` });
      return;
    }
    try {
      process.kill(pid, 'SIGTERM');
    } catch (e) {
      const err = e as NodeJS.ErrnoException;
      res.status(403).json({
        detail: err.code === 'EPERM' ? `没有权限结束进程 ${pid}` : `结束进程失败：${err.message}`,
      });
      return;
    }
    // 1 秒还没退就补一刀 SIGKILL
    await sleep(1000);
    if (isAlive(pid)) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        /* ignore */
      }
      await sleep(300);
    }
    if (isAlive(pid)) {
      res.status(500).json({ detail: `进程 ${pid} 未能结束（可能处于不可中断状态）` });
      return;
    }
    res.json({ ok: true, message: `已结束进程 ${pid}` });
  });
}
