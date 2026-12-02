export type DeviceKind = 'local' | 'ssh' | 'beacon';

export interface DeviceRef {
  kind: DeviceKind;
  id?: string;
  satelliteId?: string;
  profileId?: string;
}

export interface DeviceOption {
  id: string;
  kind: DeviceKind;
  name: string;
  online: boolean;
  reason?: string;
  supportsFs?: boolean;
  /** SSH 认证方式 */
  authType?: 'password' | 'publicKey' | 'systemKey';
  /** 只有密码认证且服务端没存密码时才需要临时输入密码 */
  needsPassword?: boolean;
  ref: DeviceRef;
}

export interface FsEntry {
  name: string;
  type: 'file' | 'dir';
  size: number;
  mtime: number;
}

export interface ListResult {
  path: string;
  home: string;
  sep: string;
  entries: FsEntry[];
}

export type JobState =
  | 'queued'
  | 'running'
  | 'paused'
  | 'interrupted'
  | 'done'
  | 'failed'
  | 'cancelled';

export type TransferMode = 'file' | 'tree-per-file' | 'tree-compressed';

export interface JobSide {
  device: DeviceRef;
  deviceName: string;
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
  /** 当前文件大小（未知为 null） */
  currentFileSize: number | null;
  /** 当前文件已传字节 */
  currentFileDone: number;
  error: string | null;
  createdAt: number;
  startedAt: number | null;
  endedAt: number | null;
  speed: number;
  canPause: boolean;
  canResume: boolean;
  canCancel: boolean;
  canRetry: boolean;
  deviceOnline: boolean;
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, {
    ...init,
    credentials: 'include',
    headers: { 'Content-Type': 'application/json', ...init?.headers },
  });
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    const msg = (body as { error?: string }).error;
    throw new Error(msg || res.statusText);
  }
  return res.json() as Promise<T>;
}

export const fileTransferApi = {
  devices: () => request<{ devices: DeviceOption[] }>('/api/ft/devices'),
  list: (device: DeviceRef, path: string, password?: string) =>
    request<ListResult>('/api/ft/list', {
      method: 'POST',
      body: JSON.stringify({ device: { ...device, password }, path }),
    }),
  stat: (device: DeviceRef, path: string, password?: string) =>
    request<{ exists: boolean; type?: 'file' | 'dir'; size?: number }>('/api/ft/stat', {
      method: 'POST',
      body: JSON.stringify({ device: { ...device, password }, path }),
    }),
  createJob: (input: {
    src: JobSide;
    dst: JobSide;
    mode: TransferMode;
  }) =>
    request<{ job: TransferJob; jobs: TransferJob[] }>('/api/ft/jobs', {
      method: 'POST',
      body: JSON.stringify(input),
    }),
  jobs: () => request<{ jobs: TransferJob[] }>('/api/ft/jobs'),
  jobAction: (id: string, action: 'pause' | 'resume' | 'cancel' | 'delete') =>
    request<{ ok: boolean; jobs: TransferJob[] }>(`/api/ft/jobs/${id}/${action}`, {
      method: 'POST',
      body: '{}',
    }),
  bulk: (action: 'pause-all' | 'resume-all' | 'cancel-all' | 'clear-finished') =>
    request<{ ok: boolean; count: number; jobs: TransferJob[] }>(`/api/ft/jobs-bulk/${action}`, {
      method: 'POST',
      body: '{}',
    }),
};