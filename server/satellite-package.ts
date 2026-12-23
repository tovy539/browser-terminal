/**
 * 信标下载包：Windows 打 zip（beacon.exe + beacon.json + bin/），
 * Linux 打 tar.gz（beacon + beacon.json + bin/）。
 * 纯 Node 实现，不依赖系统 zip/tar 命令，服务端换环境也能工作。
 */
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

export interface PackageConfig {
  url: string;
  token: string;
  id: string;
  name: string;
  ca: string;
  insecure: boolean;
}

interface Entry {
  name: string;
  data: Buffer;
  mode: number;
}

const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();

function crc32(buf: Buffer): number {
  let c = -1;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

function zip(entries: Entry[]): Buffer {
  const chunks: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  // 固定时间戳，保证同样的输入生成同样的包
  const dosTime = 0;
  const dosDate = (0 << 9) | (1 << 5) | 1; // 1980-01-01
  for (const e of entries) {
    const nameBuf = Buffer.from(e.name, 'utf8');
    const raw = e.data;
    const compressed = zlib.deflateRawSync(raw, { level: 9 });
    const crc = crc32(raw);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6); // UTF-8 文件名
    local.writeUInt16LE(8, 8); // deflate
    local.writeUInt16LE(dosTime, 10);
    local.writeUInt16LE(dosDate, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    chunks.push(local, nameBuf, compressed);

    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(0x031e, 4); // made by unix
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(0x0800, 8);
    cd.writeUInt16LE(8, 10);
    cd.writeUInt16LE(dosTime, 12);
    cd.writeUInt16LE(dosDate, 14);
    cd.writeUInt32LE(crc, 16);
    cd.writeUInt32LE(compressed.length, 20);
    cd.writeUInt32LE(raw.length, 24);
    cd.writeUInt16LE(nameBuf.length, 28);
    cd.writeUInt16LE(0, 30);
    cd.writeUInt16LE(0, 32);
    cd.writeUInt16LE(0, 34);
    cd.writeUInt16LE(0, 36);
    cd.writeUInt32LE(((e.mode & 0xffff) << 16) >>> 0, 38);
    cd.writeUInt32LE(offset, 42);
    central.push(cd, nameBuf);

    offset += local.length + nameBuf.length + compressed.length;
  }
  const centralBuf = Buffer.concat(central);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);
  return Buffer.concat([...chunks, centralBuf, eocd]);
}

function tarHeader(name: string, size: number, mode: number): Buffer {
  const h = Buffer.alloc(512);
  const put = (str: string, off: number, len: number): void => {
    h.write(str, off, Math.min(str.length, len), 'utf8');
  };
  const octal = (value: number, len: number): string => value.toString(8).padStart(len - 1, '0') + '\0';
  put(name, 0, 100);
  put(octal(mode, 8), 100, 8);
  put(octal(0, 8), 108, 8);
  put(octal(0, 8), 116, 8);
  put(octal(size, 12), 124, 12);
  put(octal(0, 12), 136, 12); // mtime 固定为 0
  put('        ', 148, 8); // 校验和占位
  h.write('0', 156); // 普通文件
  put('ustar\0', 257, 6);
  put('00', 263, 2);
  put(octal(0, 8), 329, 8);
  put(octal(0, 8), 337, 8);
  let sum = 0;
  for (let i = 0; i < 512; i++) sum += h[i];
  put(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8);
  return h;
}

function tarGz(entries: Entry[]): Buffer {
  const chunks: Buffer[] = [];
  for (const e of entries) {
    chunks.push(tarHeader(e.name, e.data.length, e.mode));
    chunks.push(e.data);
    const pad = (512 - (e.data.length % 512)) % 512;
    if (pad) chunks.push(Buffer.alloc(pad));
  }
  chunks.push(Buffer.alloc(1024));
  return zlib.gzipSync(Buffer.concat(chunks), { level: 9 });
}

/** 仓库根目录 */
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
/** 版本号唯一来源：satellite/version.txt（satellite/build.sh 也读它） */
const VERSION_FILES = [
  // SM_ROOT 部署目录优先（和信标构建产物 satellite/dist 保持同一套根目录）
  ...(process.env.SM_ROOT
    ? [path.join(path.resolve(process.env.SM_ROOT), 'satellite', 'version.txt')]
    : []),
  path.join(REPO_ROOT, 'satellite', 'version.txt'),
];
/** version.txt 读不到时的兜底版本 */
const FALLBACK_VERSION = '1.3.0';

let cachedVersion: { file: string; at: number; mtimeMs: number; version: string } | null = null;

/**
 * 服务端内置的信标程序版本（= 最近一次构建信标用的版本）。
 * 从 satellite/version.txt 读，文件缺失时用兜底常量；按 mtime 缓存。
 */
export function serverBeaconVersion(): string {
  for (const file of VERSION_FILES) {
    try {
      const stat = fs.statSync(file);
      if (cachedVersion && cachedVersion.file === file && cachedVersion.mtimeMs === stat.mtimeMs) {
        return cachedVersion.version;
      }
      const text = fs.readFileSync(file, 'utf8').trim();
      const version = /^\d+\.\d+(\.\d+)?$/.test(text) ? text : FALLBACK_VERSION;
      cachedVersion = { file, at: Date.now(), mtimeMs: stat.mtimeMs, version };
      return version;
    } catch {
      /* 试下一个位置 */
    }
  }
  return FALLBACK_VERSION;
}

/** 读一个可能不存在的打包文件；读不到就跳过（不阻塞整个包） */
function readIfExists(file: string): Buffer | null {
  try {
    return fs.readFileSync(file);
  } catch {
    return null;
  }
}

function remoteAgentPackageEntry(target: string): Entry | null {
  const windows = target.startsWith('windows');
  const file = path.join(
    'bin',
    windows ? `remote-agent-${target}.exe` : `remote-agent-${target}`,
  );
  const roots = process.env.SM_ROOT
    ? [path.resolve(process.env.SM_ROOT), REPO_ROOT]
    : [REPO_ROOT];
  for (const root of roots) {
    const data = readIfExists(path.join(root, file));
    if (data) {
      return {
        name: windows ? 'bin/remote-agent.exe' : 'bin/remote-agent',
        data,
        mode: windows ? 0o644 : 0o755,
      };
    }
  }
  return null;
}

export function buildAnchorPackage(
  target: string,
  binary: Buffer,
  cfg: PackageConfig,
): { data: Buffer; filename: string; contentType: string } {
  const windows = target.startsWith('windows');
  const binName = windows ? 'beacon.exe' : 'beacon';
  const json = Buffer.from(JSON.stringify(cfg, null, 2) + '\n', 'utf8');
  const entries: Entry[] = [
    { name: binName, data: binary, mode: windows ? 0o644 : 0o755 },
    { name: 'beacon.json', data: json, mode: 0o644 },
  ];
  const remote = remoteAgentPackageEntry(target);
  if (remote) entries.push(remote);
  if (windows) {
    return { data: zip(entries), filename: `beacon-${target}.zip`, contentType: 'application/zip' };
  }
  return {
    data: tarGz(entries),
    filename: `beacon-${target}.tar.gz`,
    contentType: 'application/gzip',
  };
}

export interface UpdatePackage {
  data: Buffer;
  /** 包内可执行文件名（beacon / beacon.exe） */
  binName: string;
  /** 解压方式：信标按这个后缀决定用 tar -xzf 还是 tar -xf */
  ext: 'tar.gz' | 'zip';
}

/**
 * 在线更新包：只放可执行文件 + bin/，**不含 beacon.json**。
 * 配置里有该信标自己的 id / 绑定令牌，覆盖它会让信标变成一台新设备。
 */
export function buildBeaconUpdatePackage(target: string, binary: Buffer): UpdatePackage {
  const windows = target.startsWith('windows');
  const binName = windows ? 'beacon.exe' : 'beacon';
  const entries: Entry[] = [
    { name: binName, data: binary, mode: windows ? 0o644 : 0o755 },
  ];
  const remote = remoteAgentPackageEntry(target);
  if (remote) entries.push(remote);
  if (windows) return { data: zip(entries), binName, ext: 'zip' };
  return { data: tarGz(entries), binName, ext: 'tar.gz' };
}
