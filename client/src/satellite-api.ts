export interface BuildTarget {
  target: string;
  os: 'linux' | 'windows';
  arch: 'amd64' | 'arm64' | 'armv7';
  size: number;
  sha256: string;
}

export interface SatelliteUpdate {
  /** 需要更新（信标版本低于服务端内置版本） */
  needed: boolean;
  /** 服务端内置的信标版本 */
  server_version: string;
  /** 该平台对应的构建产物名；没有构建产物时为 null */
  target: string | null;
  /** 暂时不能更新的原因；可以更新时为空 */
  reason: string | null;
}

export interface SatelliteInfo {
  id: string;
  name: string;
  os: string;
  arch: string;
  version: string;
  /** 服务端看到的对端地址（经反代时往往是 127.0.0.1 / 代理地址） */
  host: string;
  /** 信标自己枚举网卡得到的局域网 IP；老版本信标为空串 */
  lan_ip: string;
  connected: boolean;
  connected_at: string | null;
  last_seen_at: string | null;
  mappings: number;
  /** 信标程序是否支持命令行标签（1.1.0 起） */
  shell: boolean;
  /** 在线更新状态 */
  update: SatelliteUpdate;
}

export type MappingDirection = 'reverse' | 'forward';

export interface SatelliteMapping {
  id: string;
  satellite_id: string;
  name: string;
  direction: MappingDirection;
  bind_addr: string;
  bind_port: number;
  target_addr: string;
  target_port: number;
  enabled: boolean;
  status: 'stopped' | 'listening' | 'waiting' | 'error';
  error: string | null;
  active_streams: number;
  /** 所属信标的显示名（查不到时给占位文字） */
  satellite_name: string;
  /** 所属信标已经不存在——这条映射永远不会生效 */
  orphan: boolean;
}

/** 未使用的邀请码：4 位数字，过期即从列表移除 */
export interface SatelliteInvite {
  code: string;
  name: string;
  created_at: number;
  expires_at: number;
}

/** 测速状态（服务端 ↔ 信标） */
export interface SatelliteLatency {
  satellite_id: string;
  ms: number;
  min: number;
  max: number;
  jitter: number;
  samples: number;
}

export interface SatelliteSpeed {
  satellite_id: string;
  dir: 'down' | 'up';
  running: boolean;
  bytes: number;
  bps: number;
  elapsed_ms: number;
  error: string | null;
}

export interface SatelliteState {
  token: string;
  targets: BuildTarget[];
  satellites: SatelliteInfo[];
  mappings: SatelliteMapping[];
  invites: SatelliteInvite[];
}

export type SatelliteMappingInput = {
  satellite_id: string;
  name?: string;
  direction: MappingDirection;
  bind_addr?: string;
  bind_port: number;
  target_addr?: string;
  target_port: number;
  enabled?: boolean;
};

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

export const satelliteApi = {
  state: () => request<SatelliteState>('/api/satellite/state'),
  resetToken: () =>
    request<{ token: string }>('/api/satellite/token/reset', { method: 'POST' }),
  downloadUrl: (target: string) => {
    // 由浏览器给出带端口的完整 wss 地址（反向代理会丢掉 Host 里的端口，服务端猜不准）
    const wsBase =
      (location.protocol === 'https:' ? 'wss' : 'ws') +
      '://' +
      location.host +
      location.pathname.replace(/\/[^/]*$/, '/');
    // 文件名放在路径最后一段、wss 地址放在路径前面（base64url，不含查询串）：
    // wget/curl 默认保存出来就是干净的 anchor-linux-amd64.tar.gz / anchor-windows-amd64.zip
    const ext = target.startsWith('windows') ? 'zip' : 'tar.gz';
    const wsB64 =
      btoa(wsBase).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    return `/api/satellite/download/${wsB64}/beacon-${target}.${ext}`;
  },
  createMapping: (body: SatelliteMappingInput) =>
    request<{ mapping: SatelliteMapping }>('/api/satellite/mappings', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  updateMapping: (id: string, body: SatelliteMappingInput) =>
    request<{ mapping: SatelliteMapping }>(`/api/satellite/mappings/${id}`, {
      method: 'PUT',
      body: JSON.stringify(body),
    }),
  deleteMapping: (id: string) =>
    request<{ ok: boolean }>(`/api/satellite/mappings/${id}`, { method: 'DELETE' }),
  toggleMapping: (id: string, enabled: boolean) =>
    request<{ ok: boolean }>(`/api/satellite/mappings/${id}/toggle`, {
      method: 'POST',
      body: JSON.stringify({ enabled }),
    }),
  /** 解除信标与它当前令牌的绑定：设备会断开并退出，原令牌不能再接入 */
  unbindSatellite: (id: string) =>
    request<{ ok: boolean }>(`/api/satellite/satellites/${id}/unbind`, { method: 'POST' }),
  /** 在线更新：把服务端的新信标程序推给该信标，信标会解压覆盖自身并重启 */
  updateSatellite: (id: string) =>
    request<{ ok: boolean; from: string; to: string; target: string }>(
      `/api/satellite/satellites/${id}/update`,
      { method: 'POST' },
    ),
  /** 测速：dir=down 服务端→信标，dir=up 信标→服务端 */
  speed: () => request<{ speed: SatelliteSpeed | null }>('/api/satellite/speed'),
  startSpeed: (id: string, dir: 'down' | 'up') =>
    request<{ ok: boolean; speed: SatelliteSpeed | null }>('/api/satellite/speed/start', {
      method: 'POST',
      body: JSON.stringify({ id, dir }),
    }),
  stopSpeed: () =>
    request<{ ok: boolean; speed: SatelliteSpeed | null }>('/api/satellite/speed/stop', {
      method: 'POST',
    }),
  /** 测响应：服务端 ping 信标 6 次，返回平均/最小/最大/抖动（ms） */
  latency: (id: string) =>
    request<{ latency: SatelliteLatency }>('/api/satellite/latency', {
      method: 'POST',
      body: JSON.stringify({ id }),
    }),
  /** 生成邀请码：name=信标名，hours=有效小时数（默认 24） */
  createInvite: (name: string, hours: number) =>
    request<{ invite: SatelliteInvite; invites: SatelliteInvite[] }>('/api/satellite/invites', {
      method: 'POST',
      body: JSON.stringify({ name, hours }),
    }),
  deleteInvite: (code: string) =>
    request<{ ok: boolean; invites: SatelliteInvite[] }>(
      `/api/satellite/invites/${encodeURIComponent(code)}`,
      { method: 'DELETE' },
    ),
  /** 面板拖动排序：按列表顺序保存展示位置 */
  reorder: (order: string[]) =>
    request<{ satellites: SatelliteInfo[] }>('/api/satellite/order', {
      method: 'PUT',
      body: JSON.stringify({ order }),
    }),
  /** 面板改名：只改显示名，不影响 (id, token) 绑定 */
  renameSatellite: (id: string, name: string) =>
    request<{ ok: boolean; name: string }>(`/api/satellite/satellites/${id}/rename`, {
      method: 'POST',
      body: JSON.stringify({ name }),
    }),
};