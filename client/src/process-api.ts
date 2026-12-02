export interface ProcInfo {
  pid: number;
  /** 父进程 PID */
  ppid: number;
  name: string;
  /** CPU 占用百分比（ps 的 %CPU，单核口径） */
  cpu: number;
  /** 内存占用百分比 */
  mem_percent: number;
  /** 常驻内存（KB） */
  rss_kb: number;
  /** 完整命令行参数 */
  args: string;
}

function parseDetail(body: unknown): string {
  if (body && typeof body === 'object' && 'detail' in body) {
    const d = (body as { detail: unknown }).detail;
    if (typeof d === 'string') return d;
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
  return res.json() as Promise<T>;
}

export const processApi = {
  list: () => request<{ processes: ProcInfo[]; ts: number }>('/api/processes'),
  kill: (pid: number) =>
    request<{ ok: boolean; message: string }>('/api/processes/kill', {
      method: 'POST',
      body: JSON.stringify({ pid }),
    }),
};
