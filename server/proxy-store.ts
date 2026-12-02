import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const STORE_FILE = path.join(REPO_ROOT, '.run', 'proxies.json');

/** 反代条目的一条路径及其认证设置 */
export interface ProxyPath {
  /** 访问路径："/" 或 "/admin"，不带尾部斜杠；"/" 兜底匹配该反代下所有路径 */
  path: string;
  /** 该路径是否需要 browser-terminal 登录认证 */
  requireAuth: boolean;
}

/** 反代条目：把 /svc/<slug>/... 转发到 <scheme>://<host>:<port>/... */
export interface ProxyEntry {
  id: string;
  /** 展示名称，例如「股票关注」 */
  name: string;
  /** 路径名，例如 stock → /svc/stock/ */
  slug: string;
  host: string;
  port: number;
  scheme: 'http' | 'https';
  /** 上游基础路径（默认 /），例如 token-meter 的后台在 /admin */
  basePath: string;
  /** 路径表：每个路径独立控制是否要登录认证 */
  paths: ProxyPath[];
  /** 默认路径（「打开」按钮跳转目标），必须是 paths 中的某一项 */
  defaultPath: string;
  createdAt: string;
}

/** 会被终端应用自身路由占用的路径段，不能作为 slug */
const RESERVED_SLUGS = new Set([
  'api',
  'ws',
  'code',
  'video',
  'svc',
  'assets',
  'healthz',
  'login',
  'logout',
  'settings',
  'favicon.ico',
  'manifest.json',
  'index.html',
]);

let entries: ProxyEntry[] | null = null;

/** 旧格式（openPath + requireAuth）→ 路径表：打开路径单独一行，根 "/" 兜底行 */
function migrateLegacy(entry: ProxyEntry & { openPath?: string; requireAuth?: boolean }): void {
  if (Array.isArray(entry.paths) && entry.paths.length > 0) {
    entry.paths = entry.paths.map((p) => ({
      path: normalizePath(p.path),
      requireAuth: p.requireAuth !== false,
    }));
    if (!entry.defaultPath || !entry.paths.some((x) => x.path === entry.defaultPath)) {
      entry.defaultPath = entry.paths[0].path;
    }
    return;
  }
  const legacyAuth = entry.requireAuth !== false;
  const open = normalizePath(entry.openPath);
  const paths: ProxyPath[] = [];
  if (open !== '/') paths.push({ path: open, requireAuth: legacyAuth });
  paths.push({ path: '/', requireAuth: legacyAuth });
  entry.paths = paths;
  entry.defaultPath = open;
}

function load(): ProxyEntry[] {
  if (entries) return entries;
  try {
    const raw = JSON.parse(fs.readFileSync(STORE_FILE, 'utf8')) as {
      proxies?: (ProxyEntry & { openPath?: string; requireAuth?: boolean })[];
    };
    entries = Array.isArray(raw.proxies) ? raw.proxies : [];
    for (const entry of entries) {
      migrateLegacy(entry);
      // 清理旧字段，后续 persist 时落成新格式
      delete (entry as unknown as Record<string, unknown>).openPath;
      delete (entry as unknown as Record<string, unknown>).requireAuth;
    }
  } catch {
    entries = [];
  }
  return entries;
}

function persist(): void {
  fs.mkdirSync(path.dirname(STORE_FILE), { recursive: true });
  const tmp = `${STORE_FILE}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ proxies: load() }, null, 2), 'utf8');
  fs.renameSync(tmp, STORE_FILE);
}

export function slugError(slug: string): string | null {
  if (!slug) return '路径名不能为空';
  // 只允许单段路径；需要更深路径时在「路径表」里添加
  if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(slug)) {
    return '路径名只能用小写字母/数字/短横线，且以字母或数字开头（最长 63 字符，不能含 /）';
  }
  if (RESERVED_SLUGS.has(slug)) {
    return `路径名「${slug}」是系统保留字，请换一个`;
  }
  return null;
}

/** 找出与请求路径最匹配的反代（支持多级路径，最长前缀优先） */
export function findProxyForPath(relPath: string): ProxyEntry | undefined {
  const rel = relPath.replace(/^\/+/, '');
  let best: ProxyEntry | undefined;
  for (const entry of load()) {
    if (rel === entry.slug || rel.startsWith(`${entry.slug}/`)) {
      if (!best || entry.slug.length > best.slug.length) best = entry;
    }
  }
  return best;
}

/** 归一化上游基础路径：'' / '/' → '/'；其它去掉尾部斜杠并要求以 / 开头 */
export function normalizeBasePath(raw: unknown): string {
  let value = typeof raw === 'string' ? raw.trim() : '';
  if (!value || value === '/') return '/';
  if (!value.startsWith('/')) value = `/${value}`;
  value = value.replace(/\/+$/, '');
  return value || '/';
}

export function basePathError(basePath: string): string | null {
  if (basePath === '/') return null;
  if (!basePath.startsWith('/')) return '上游路径必须以 / 开头';
  if (basePath.includes('..') || basePath.includes('?') || basePath.includes('#')) {
    return '上游路径不能包含 .. ? #';
  }
  return null;
}

/** 归一化单条路径：'' / '/' → '/'；其它去掉尾部斜杠并要求以 / 开头 */
export function normalizePath(raw: unknown): string {
  let value = typeof raw === 'string' ? raw.trim() : '';
  if (!value || value === '/') return '/';
  if (!value.startsWith('/')) value = `/${value}`;
  value = value.replace(/\/+$/, '');
  return value || '/';
}

export function pathError(path: string): string | null {
  if (!path.startsWith('/')) return '路径必须以 / 开头';
  if (path.includes('..') || path.includes('?') || path.includes('#')) {
    return '路径不能包含 .. ? #';
  }
  return null;
}

/**
 * 归一化并校验路径表（至少一条、无重复、默认路径必须在表中）。
 * 合法时把结果写入 result；否则返回错误信息。
 */
export function normalizePaths(
  raw: unknown,
  rawDefault: unknown,
  result: { paths: ProxyPath[]; defaultPath: string },
): string | null {
  if (!Array.isArray(raw) || raw.length === 0) return '至少需要一个路径';
  const paths: ProxyPath[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    const o = (item ?? {}) as Record<string, unknown>;
    const p = normalizePath(o.path);
    const pErr = pathError(p);
    if (pErr) return pErr;
    if (seen.has(p)) return `路径「${p}」重复`;
    seen.add(p);
    paths.push({ path: p, requireAuth: o.require_auth !== false });
  }
  let defaultPath = normalizePath(rawDefault);
  if (!paths.some((x) => x.path === defaultPath)) {
    defaultPath = paths[0].path;
  }
  result.paths = paths;
  result.defaultPath = defaultPath;
  return null;
}

export function targetError(host: string, port: number): string | null {
  if (!host) return '目标 IP / 主机名不能为空';
  if (/[\s/@?#]/.test(host)) return '目标 IP / 主机名不能包含空格、/、@、?、#';
  if (!Number.isInteger(port) || port < 1 || port > 65535) return '端口必须是 1–65535';
  return null;
}

/**
 * 判断 /svc/<slug>/<rest> 是否需要认证：
 * 按路径表做最长前缀匹配（段边界），"/" 兜底匹配所有路径；未匹配（无 "/" 行）时默认要求认证。
 */
export function authRequiredFor(entry: ProxyEntry, rest: string): boolean {
  const req = `/${rest}`;
  let best: ProxyPath | undefined;
  for (const p of entry.paths) {
    const pp = p.path;
    const matches = pp === '/' ? true : req === pp || req.startsWith(`${pp}/`);
    if (matches && (!best || pp.length > best.path.length)) best = p;
  }
  return best ? best.requireAuth : true;
}

export function listProxies(): ProxyEntry[] {
  // 保持文件里的顺序（新增追加到末尾，拖动排序直接改这个顺序）
  return [...load()];
}

/** 按 id 顺序重排；只提交当前列表里存在的 id 即可 */
export function reorderProxies(ids: string[]): ProxyEntry[] {
  const all = load();
  const byId = new Map(all.map((p) => [p.id, p]));
  const ordered: ProxyEntry[] = [];
  for (const id of ids) {
    const entry = byId.get(id);
    if (entry) {
      ordered.push(entry);
      byId.delete(id);
    }
  }
  // 没提交的（新增/并发）保持原顺序放到末尾
  for (const entry of all) {
    if (byId.has(entry.id)) ordered.push(entry);
  }
  entries = ordered;
  persist();
  return ordered;
}

export function getProxyBySlug(slug: string): ProxyEntry | undefined {
  return load().find((p) => p.slug === slug);
}

export function getProxy(id: string): ProxyEntry | undefined {
  return load().find((p) => p.id === id);
}

export function createProxy(input: {
  name: string;
  slug: string;
  host: string;
  port: number;
  scheme?: 'http' | 'https';
  basePath?: unknown;
  paths: ProxyPath[];
  defaultPath: string;
}): ProxyEntry {
  const entry: ProxyEntry = {
    id: `p-${crypto.randomBytes(6).toString('hex')}`,
    name: input.name.trim() || input.slug,
    slug: input.slug,
    host: input.host.trim(),
    port: input.port,
    scheme: input.scheme === 'https' ? 'https' : 'http',
    basePath: normalizeBasePath(input.basePath),
    paths: input.paths,
    defaultPath: input.defaultPath,
    createdAt: new Date().toISOString(),
  };
  load().push(entry);
  persist();
  return entry;
}

export function updateProxy(
  id: string,
  patch: Partial<Pick<ProxyEntry, 'name' | 'slug' | 'host' | 'port' | 'scheme' | 'paths' | 'defaultPath'>> & {
    basePath?: unknown;
  },
): ProxyEntry | null {
  const all = load();
  const entry = all.find((p) => p.id === id);
  if (!entry) return null;
  if (patch.name != null) entry.name = patch.name.trim() || entry.slug;
  if (patch.slug != null) entry.slug = patch.slug;
  if (patch.host != null) entry.host = patch.host.trim();
  if (patch.port != null) entry.port = patch.port;
  if (patch.scheme != null) entry.scheme = patch.scheme === 'https' ? 'https' : 'http';
  if (patch.basePath !== undefined) entry.basePath = normalizeBasePath(patch.basePath);
  if (patch.paths !== undefined) entry.paths = patch.paths;
  if (patch.defaultPath !== undefined) entry.defaultPath = patch.defaultPath;
  persist();
  return entry;
}

export function deleteProxy(id: string): boolean {
  const all = load();
  const idx = all.findIndex((p) => p.id === id);
  if (idx < 0) return false;
  all.splice(idx, 1);
  persist();
  return true;
}