import type { CloudflaredHoleView } from './port-mapping-api';

export type RemoteTargetRef =
  | { kind: 'local' }
  | { kind: 'beacon'; satelliteId: string };

export interface RemoteTarget {
  kind: 'local' | 'beacon';
  id: string | null;
  name: string;
  online: boolean;
  os: string;
  arch: string;
}

export interface RemoteProfile {
  width: number;
  height: number;
  fps: number;
  bitrate: number;
  colorMode: number;
  brightness: number;
  contrast: number;
  saturation: number;
}

export interface RemoteDisplay {
  name: string;
  width: number;
  height: number;
}

export interface RemoteCheckInfo {
  ok?: boolean;
  platform?: string;
  display?: string;
  displays?: RemoteDisplay[];
  width?: number;
  height?: number;
  error?: string;
  [key: string]: unknown;
}

export interface RemoteSession {
  id: string;
  target: RemoteTargetRef;
  targetName: string;
  mode: 'direct' | 'cloudflared';
  profile: RemoteProfile;
  display: string | null;
  status: 'starting' | 'running' | 'error' | 'stopped';
  stage: 'checking' | 'transport' | 'mapping' | 'verify' | 'agent' | 'relay' | 'running' | 'error';
  error: string | null;
  url: string | null;
  clients: number;
  externalAccess: boolean;
  hole: CloudflaredHoleView | null;
  createdAt: number;
}

export interface RemoteTargetsResponse {
  targets: RemoteTarget[];
  sessions: RemoteSession[];
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, {
    credentials: 'same-origin',
    ...init,
    headers: { 'Content-Type': 'application/json', ...(init?.headers ?? {}) },
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error((body as { error?: string }).error ?? `HTTP ${res.status}`);
  return body as T;
}

export const remoteControlApi = {
  targets: () => request<RemoteTargetsResponse>('/api/remote/targets'),
  checkGraphics: (target: RemoteTargetRef) =>
    request<{ ok: boolean; info: RemoteCheckInfo }>('/api/remote/check-graphics', {
      method: 'POST',
      body: JSON.stringify({ target }),
    }),
  start: (body: { target: RemoteTargetRef; mode: 'direct' | 'cloudflared'; profile: RemoteProfile; display?: string }) =>
    request<{ session: RemoteSession }>('/api/remote/sessions', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  session: (id: string) =>
    request<{ session: RemoteSession }>(`/api/remote/sessions/${encodeURIComponent(id)}`),
  setExternalAccess: (id: string, externalAccess: boolean) =>
    request<{ session: RemoteSession }>(`/api/remote/sessions/${encodeURIComponent(id)}/access`, {
      method: 'POST',
      body: JSON.stringify({ externalAccess }),
    }),
  stop: (id: string) =>
    request<{ ok: boolean }>(`/api/remote/sessions/${encodeURIComponent(id)}/stop`, {
      method: 'POST',
    }),
};
