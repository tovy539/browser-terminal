export type CronRunStatus = 'ok' | 'fail';

export interface CronTask {
  id: number;
  /** 稳定标识（有 bt-task ID 用它，老任务用 cron+命令推导），用于排序 */
  key: string;
  /** 是否带 bt-task 标记行（可以拖动排序） */
  movable: boolean;
  name: string;
  /** 标准 5 段 cron（或 @daily 等特殊写法） */
  cron: string;
  /** 人话描述，如「每天 03:00」「周一至周五 09:00」 */
  schedule_text: string;
  /** 显式指定的执行目录；null = 默认目录（用户 home） */
  dir: string | null;
  command: string;
  enabled: boolean;
  special: boolean;
  /** @reboot 等不支持编辑的任务为 false */
  editable: boolean;
  running: boolean;
  next_run_at: string | null;
  last_run_at: string | null;
  last_status: CronRunStatus | null;
  last_output: string | null;
  run_count: number;
}

export interface CronRun {
  id: number;
  started_at: string;
  status: CronRunStatus;
  output: string;
  duration_ms: number | null;
}

export interface CronRunList {
  runs: CronRun[];
  total_runs: number;
  retention_days: number;
}

export type CronTaskInput = Pick<CronTask, 'name' | 'cron' | 'command' | 'enabled'> & {
  /** 执行目录（绝对路径）；null/空 = 默认目录 */
  dir?: string | null;
};

function parseDetail(body: unknown): string {
  if (body && typeof body === 'object' && 'detail' in body) {
    const d = (body as { detail: unknown }).detail;
    if (typeof d === 'string') return d;
  }
  if (body && typeof body === 'object' && 'error' in body) {
    const e = (body as { error: unknown }).error;
    if (typeof e === 'string') return e;
  }
  return '请求失败';
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, {
    ...init,
    credentials: 'include',
    headers: {
      'Content-Type': 'application/json',
      ...init?.headers,
    },
  });
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw new Error(parseDetail(body) || res.statusText);
  }
  if (res.status === 204) return undefined as T;
  return res.json();
}

export const cronApi = {
  meta: () => request<{ default_dir: string }>('/api/cron/meta'),
  list: () => request<CronTask[]>('/api/cron/tasks'),
  /** 按给定 key 顺序重排 crontab 里的任务块 */
  reorder: (order: string[]) =>
    request<CronTask[]>('/api/cron/tasks/order', {
      method: 'PUT',
      body: JSON.stringify({ order }),
    }),
  create: (body: CronTaskInput) =>
    request<{ ok: boolean; message: string }>('/api/cron/tasks', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  update: (id: number, body: Partial<CronTaskInput>) =>
    request<{ ok: boolean; message: string }>(`/api/cron/tasks/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(body),
    }),
  remove: (id: number) =>
    request<{ ok: boolean; message: string }>(`/api/cron/tasks/${id}`, {
      method: 'DELETE',
    }),
  runNow: (id: number) =>
    request<{ ok: boolean; message: string }>(`/api/cron/tasks/${id}/run`, {
      method: 'POST',
    }),
  runs: (id: number) => request<CronRunList>(`/api/cron/tasks/${id}/runs`),
};