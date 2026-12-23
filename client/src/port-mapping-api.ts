export type DeviceKind = 'local' | 'beacon';
export type MappingMode = 'direct' | 'cloudflared';

export interface DeviceRef {
  kind: DeviceKind;
  /** kind=beacon 时为 satelliteId */
  satelliteId?: string;
}

export interface DeviceView {
  kind: DeviceKind;
  id: string | null;
  name: string;
  online: boolean;
}

export interface HoleDownloadView {
  url: string;
  dest: string;
  status: 'pending' | 'downloading' | 'done' | 'exists' | 'error';
  downloaded: number;
  total: number;
  percent: number;
  error: string | null;
}

export interface CloudflaredHoleView {
  mapping_id: string;
  phase: 'stopped' | 'downloading' | 'tunnel' | 'access' | 'testing' | 'running' | 'error';
  step: 'target' | 'source' | 'punch' | 'verify' | 'done';
  active: boolean;
  error: string | null;
  hostname: string | null;
  source_name: string;
  target_name: string;
  source_ready: boolean;
  target_ready: boolean;
  source_command: string;
  target_command: string;
  source_download: HoleDownloadView;
  target_download: HoleDownloadView;
  logs: string[];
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
  orphan: boolean;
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

export interface PortMappingState {
  mappings: PortMappingView[];
  devices: DeviceCatalog;
}

export interface PortMappingInput {
  name?: string;
  mode?: MappingMode;
  source: DeviceRef;
  bind_addr: string;
  bind_port: number;
  target: DeviceRef;
  target_addr: string;
  target_port: number;
  enabled?: boolean;
}

function parseDetail(body: unknown): string {
  if (body && typeof body === 'object' && 'error' in body) {
    const e = (body as { error: unknown }).error;
    if (typeof e === 'string') return e;
  }
  if (body && typeof body === 'object' && 'message' in body) {
    const m = (body as { message: unknown }).message;
    if (typeof m === 'string') return m;
  }
  return '请求失败';
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, {
    credentials: 'same-origin',
    ...init,
    headers: {
      'Content-Type': 'application/json',
      ...(init?.headers ?? {}),
    },
  });
  if (!res.ok) {
    let body: unknown = null;
    try {
      body = await res.json();
    } catch {
      /* ignore */
    }
    throw new Error(parseDetail(body) || `HTTP ${res.status}`);
  }
  return (await res.json()) as T;
}

export const portMappingApi = {
  state: () => request<PortMappingState>('/api/port-mappings'),
  create: (body: PortMappingInput) =>
    request<{ mapping: PortMappingView }>('/api/port-mappings', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  update: (id: string, body: PortMappingInput) =>
    request<{ mapping: PortMappingView }>(`/api/port-mappings/${id}`, {
      method: 'PUT',
      body: JSON.stringify(body),
    }),
  remove: (id: string) =>
    request<{ ok: boolean }>(`/api/port-mappings/${id}`, { method: 'DELETE' }),
  reorder: (order: string[]) =>
    request<{ mappings: PortMappingView[] }>('/api/port-mappings/reorder', {
      method: 'POST',
      body: JSON.stringify({ order }),
    }),
  toggle: (id: string, enabled: boolean) =>
    request<{ ok: boolean }>(`/api/port-mappings/${id}/toggle`, {
      method: 'POST',
      body: JSON.stringify({ enabled }),
    }),
  hole: (id: string) =>
    request<{ hole: CloudflaredHoleView }>(`/api/port-mappings/${id}/hole`),
  downloadHole: (id: string, side: 'target' | 'source', command: string) =>
    request<{ hole: CloudflaredHoleView }>(`/api/port-mappings/${id}/hole/download/${side}`, {
      method: 'POST',
      body: JSON.stringify({ command }),
    }),
  stopHole: (id: string) =>
    request<{ ok: boolean }>(`/api/port-mappings/${id}/hole/stop`, { method: 'POST' }),
};