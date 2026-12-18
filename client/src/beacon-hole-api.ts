export type HolePhase =
  | 'stopped'
  | 'downloading'
  | 'tunnel'
  | 'access'
  | 'testing'
  | 'running'
  | 'error';

export interface HoleDownload {
  url: string;
  dest: string;
  status: 'pending' | 'downloading' | 'done' | 'error' | 'exists';
  downloaded: number;
  total: number;
  percent: number;
  error: string | null;
}

export interface HoleSpeed {
  samples: number;
  avg_ms: number;
  min_ms: number;
  max_ms: number;
}

export type HoleDirection = 'local-to-beacon' | 'beacon-to-local';
export type HoleRole = 'local' | 'beacon';

export interface BeaconHole {
  id: string;
  satelliteId: string;
  satelliteName: string;
  name: string;
  direction: HoleDirection;
  sourceRole: HoleRole;
  targetRole: HoleRole;
  bindAddr: '127.0.0.1' | '0.0.0.0';
  bindPort: number;
  targetAddr: string;
  targetPort: number;
  createdAt: number;
  step: 'server' | 'beacon' | 'punch' | 'verify' | 'done';
  serverReady: boolean;
  beaconReady: boolean;
  serverCommand: string;
  beaconCommand: string;
  os: string;
  arch: string;
  phase: HolePhase;
  error: string | null;
  hostname: string | null;
  logs: string[];
  serverDownload: HoleDownload;
  beaconDownload: HoleDownload;
  speed: HoleSpeed | null;
  active: boolean;
}

function parseDetail(body: unknown): string {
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
    headers: { 'Content-Type': 'application/json', ...init?.headers },
  });
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw new Error(parseDetail(body) || res.statusText);
  }
  return res.json() as Promise<T>;
}

export const beaconHoleApi = {
  list: (satelliteId?: string) =>
    request<{ holes: BeaconHole[] }>(
      `/api/beacon-holes${satelliteId ? `?satelliteId=${encodeURIComponent(satelliteId)}` : ''}`,
    ),
  get: (id: string) => request<{ hole: BeaconHole }>(`/api/beacon-holes/${encodeURIComponent(id)}`),
  create: (input: {
    satelliteId: string;
    direction: HoleDirection;
    bindAddr: '127.0.0.1' | '0.0.0.0';
    bindPort: number;
    targetAddr: string;
    targetPort: number;
    name: string;
  }) =>
    request<{ hole: BeaconHole }>('/api/beacon-holes', {
      method: 'POST',
      body: JSON.stringify(input),
    }),
  update: (
    id: string,
    input: {
      direction: HoleDirection;
      bindAddr: '127.0.0.1' | '0.0.0.0';
      bindPort: number;
      targetAddr: string;
      targetPort: number;
      name: string;
    },
  ) =>
    request<{ hole: BeaconHole }>(`/api/beacon-holes/${encodeURIComponent(id)}`, {
      method: 'PUT',
      body: JSON.stringify(input),
    }),
  remove: (id: string) =>
    request<{ ok: boolean }>(`/api/beacon-holes/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  downloadServer: (id: string, command?: string) =>
    request<{ hole: BeaconHole }>(
      `/api/beacon-holes/${encodeURIComponent(id)}/download/server`,
      { method: 'POST', body: JSON.stringify({ command: command ?? '' }) },
    ),
  downloadBeacon: (id: string, command?: string) =>
    request<{ hole: BeaconHole }>(
      `/api/beacon-holes/${encodeURIComponent(id)}/download/beacon`,
      { method: 'POST', body: JSON.stringify({ command: command ?? '' }) },
    ),
  start: (id: string) =>
    request<{ hole: BeaconHole }>(`/api/beacon-holes/${encodeURIComponent(id)}/start`, {
      method: 'POST',
    }),
  stop: (id: string) =>
    request<{ ok: boolean }>(`/api/beacon-holes/${encodeURIComponent(id)}/stop`, {
      method: 'POST',
    }),
  speed: (id: string) =>
    request<{ speed: HoleSpeed }>(`/api/beacon-holes/${encodeURIComponent(id)}/speed`, {
      method: 'POST',
    }),
};
