/**
 * 文件传输：三种设备（本机 / SSH 远程 / 信标）统一的文件系统接口。
 *
 * 所有操作都是流式的：读一侧产出字节流，写一侧消费字节流，
 * 服务端只在中间做分块转发，不落临时盘、不整包读进内存。
 *
 * 目录一律用 tar 打包/解包（压缩模式）；逐个文件模式走 walk() + 单文件流。
 */
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { Readable, type Writable } from 'node:stream';
import { resolveSpawnSpec } from '../ssh-spawn.js';
import {
  beaconListDir,
  beaconPauseFile,
  openFileStream,
  satelliteBufferedAmount,
  type BeaconFsEntry,
} from '../satellite.js';

export type DeviceRef =
  | { kind: 'local' }
  | { kind: 'ssh'; profileId: string; password?: string }
  | { kind: 'beacon'; satelliteId: string };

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

/** 读源：字节流 + 暂停/继续/中止 */
export interface ReadSource {
  stream: Readable;
  /** 已知总字节数（目录 tar 为 null） */
  size: number | null;
  setPaused(paused: boolean): void;
  abort(): void;
}

/** 写目标：逐块写入，内部处理背压 */
export interface WriteSink {
  write(chunk: Buffer): Promise<void>;
  end(): Promise<void>;
  abort(): void;
}

export interface DeviceProvider {
  list(dirPath: string): Promise<ListResult>;
  stat(p: string): Promise<{ type: 'file' | 'dir'; size: number }>;
  /** 递归列出目录下所有文件（相对路径 + 大小） */
  walk(dir: string): AsyncGenerator<{ rel: string; size: number }>;
  openFileRead(p: string, offset: number): Promise<ReadSource>;
  openTarRead(root: string, names: string[]): Promise<ReadSource>;
  openFileWrite(dir: string, name: string, offset: number): Promise<WriteSink>;
  openTarWrite(dir: string): Promise<WriteSink>;
}

// ---------------------------------------------------------------------------
// 通用工具
// ---------------------------------------------------------------------------

/** shell 单引号转义（远端命令拼接用） */
function q(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** 把 Node 可读流包成带暂停/中止的源 */
function streamSource(stream: Readable, size: number | null, onAbort?: () => void): ReadSource {
  return {
    stream,
    size,
    setPaused: (paused) => {
      if (paused) stream.pause();
      else stream.resume();
    },
    abort: () => {
      onAbort?.();
      stream.destroy();
    },
  };
}

/** 把可写流包成有背压的 sink */
function streamSink(stream: Writable, onAbort?: () => void): WriteSink {
  let ended = false;
  return {
    write: (chunk) =>
      new Promise<void>((resolve, reject) => {
        if (stream.destroyed) {
          reject(new Error('目标连接已断开'));
          return;
        }
        const ok = stream.write(chunk, (err) => {
          if (err) reject(err);
        });
        if (ok) resolve();
        else stream.once('drain', () => resolve());
      }),
    end: () =>
      new Promise<void>((resolve, reject) => {
        if (ended) return resolve();
        ended = true;
        stream.end((err?: Error | null) => (err ? reject(err) : resolve()));
      }),
    abort: () => {
      onAbort?.();
      if (!stream.destroyed) stream.destroy();
    },
  };
}

/** 解析 `find -printf` 的 NUL 分隔输出：每 3 段一组（type,size,rel） */
function parseFindNul(out: string): Array<{ type: string; size: number; rel: string }> {
  const parts = out.split('\0');
  const rows: Array<{ type: string; size: number; rel: string }> = [];
  for (let i = 0; i + 2 < parts.length; i += 3) {
    const type = parts[i];
    const size = Number(parts[i + 1]) || 0;
    const rel = parts[i + 2];
    if (rel) rows.push({ type, size, rel });
  }
  return rows;
}

// ---------------------------------------------------------------------------
// 本机
// ---------------------------------------------------------------------------

export class LocalProvider implements DeviceProvider {
  async list(dirPath: string): Promise<ListResult> {
    const home = process.env.HOME || process.env.USERPROFILE || process.cwd();
    const target = dirPath && dirPath !== '~' ? dirPath : home;
    const dirents = await fsp.readdir(target, { withFileTypes: true });
    const entries: FsEntry[] = [];
    for (const d of dirents.slice(0, 5000)) {
      const full = path.join(target, d.name);
      let size = 0;
      let mtime = 0;
      try {
        const st = await fsp.stat(full);
        size = st.isDirectory() ? 0 : st.size;
        mtime = Math.floor(st.mtimeMs / 1000);
      } catch {
        continue;
      }
      entries.push({ name: d.name, type: d.isDirectory() ? 'dir' : 'file', size, mtime });
    }
    entries.sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name) : a.type === 'dir' ? -1 : 1));
    return { path: target, home, sep: path.sep, entries };
  }

  async stat(p: string): Promise<{ type: 'file' | 'dir'; size: number }> {
    const st = await fsp.stat(p);
    return { type: st.isDirectory() ? 'dir' : 'file', size: st.isDirectory() ? 0 : st.size };
  }

  async *walk(dir: string): AsyncGenerator<{ rel: string; size: number }> {
    const stack: string[] = [''];
    while (stack.length > 0) {
      const rel = stack.pop()!;
      const abs = rel ? path.join(dir, rel) : dir;
      let dirents: fs.Dirent[];
      try {
        dirents = await fsp.readdir(abs, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const d of dirents) {
        const childRel = rel ? path.join(rel, d.name) : d.name;
        const childAbs = path.join(dir, childRel);
        if (d.isDirectory()) {
          stack.push(childRel);
          continue;
        }
        let size = 0;
        try {
          size = (await fsp.stat(childAbs)).size;
        } catch {
          continue;
        }
        yield { rel: childRel, size };
      }
    }
  }

  async openFileRead(p: string, offset: number): Promise<ReadSource> {
    const st = await fsp.stat(p);
    if (st.isDirectory()) throw new Error('这是一个文件夹，请用文件夹传输');
    const stream = fs.createReadStream(p, { start: offset > 0 ? offset : 0, highWaterMark: 1 << 16 });
    return streamSource(stream, Math.max(0, st.size - offset));
  }

  async openTarRead(root: string, names: string[]): Promise<ReadSource> {
    const child = spawn('tar', ['-czf', '-', '-C', root, '--', ...names], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return streamSource(child.stdout, null, () => child.kill('SIGKILL'));
  }

  async openFileWrite(dir: string, name: string, offset: number): Promise<WriteSink> {
    await fsp.mkdir(dir, { recursive: true });
    const target = path.join(dir, name);
    const stream = fs.createWriteStream(target, { flags: offset > 0 ? 'a' : 'w' });
    return streamSink(stream);
  }

  async openTarWrite(dir: string): Promise<WriteSink> {
    await fsp.mkdir(dir, { recursive: true });
    const child = spawn('tar', ['-xzf', '-', '-C', dir], {
      stdio: ['pipe', 'ignore', 'pipe'],
    });
    return streamSink(child.stdin, () => child.kill('SIGKILL'));
  }
}

// ---------------------------------------------------------------------------
// SSH 远程：用系统 ssh 跑命令，数据走管道（与下载/上传已有实现一致）
// ---------------------------------------------------------------------------

type SshConn = { kind: 'ssh'; profileId: string; password?: string };

export class SshProvider implements DeviceProvider {
  constructor(private conn: SshConn) {}

  /** 起一个 ssh 远端命令，返回子进程（stdout 可读） */
  private run(command: string): ChildProcess {
    const spec = resolveSpawnSpec(
      { kind: 'ssh', profileId: this.conn.profileId, sessionPassword: this.conn.password },
      { skipSetup: true, command },
    );
    return spawn(spec.file, spec.args, { env: spec.env, stdio: ['pipe', 'pipe', 'pipe'] });
  }

  /** 跑一条命令并收集全部输出 */
  private exec(command: string, timeoutMs = 20_000): Promise<string> {
    return new Promise((resolve, reject) => {
      const child = this.run(command);
      let out = '';
      let err = '';
      const timer = setTimeout(() => {
        child.kill('SIGKILL');
        reject(new Error('远端命令超时'));
      }, timeoutMs);
      child.stdout?.on('data', (d: Buffer) => (out += d.toString('utf8')));
      child.stderr?.on('data', (d: Buffer) => (err += d.toString('utf8')));
      child.on('error', (e) => {
        clearTimeout(timer);
        reject(e);
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        if (code === 0) resolve(out);
        else reject(new Error(err.trim() || `远端命令退出码 ${code}`));
      });
    });
  }

  async list(dirPath: string): Promise<ListResult> {
    const home = (await this.exec('printf %s "$HOME"').catch(() => '')).trim() || '/';
    const target = dirPath && dirPath !== '~' ? dirPath : home;
    const out = await this.exec(
      `find ${q(target)} -mindepth 1 -maxdepth 1 -printf '%f\\0%y\\0%s\\0%T@\\0' 2>/dev/null`,
    );
    const parts = out.split('\0');
    const entries: FsEntry[] = [];
    for (let i = 0; i + 3 < parts.length; i += 4) {
      const name = parts[i];
      if (!name) continue;
      entries.push({
        name,
        type: parts[i + 1] === 'd' ? 'dir' : 'file',
        size: Number(parts[i + 2]) || 0,
        mtime: Math.floor(Number(parts[i + 3]) || 0),
      });
    }
    entries.sort((a, b) =>
      a.type === b.type ? a.name.localeCompare(b.name) : a.type === 'dir' ? -1 : 1,
    );
    return { path: target, home, sep: '/', entries };
  }

  async stat(p: string): Promise<{ type: 'file' | 'dir'; size: number }> {
    const out = await this.exec(
      `if [ -d ${q(p)} ]; then echo dir; elif [ -f ${q(p)} ]; then echo file $(wc -c < ${q(p)}); else echo none; fi`,
    );
    const s = out.trim();
    if (s.startsWith('dir')) return { type: 'dir', size: 0 };
    if (s.startsWith('file')) return { type: 'file', size: Number(s.split(/\s+/)[1]) || 0 };
    throw new Error('路径不存在或无权访问');
  }

  async *walk(dir: string): AsyncGenerator<{ rel: string; size: number }> {
    const out = await this.exec(`find ${q(dir)} -mindepth 1 -printf '%y\\0%s\\0%P\\0' 2>/dev/null`, 60_000);
    for (const row of parseFindNul(out)) {
      if (row.type === 'd') continue;
      yield { rel: row.rel, size: row.size };
    }
  }

  async openFileRead(p: string, offset: number): Promise<ReadSource> {
    const cmd = offset > 0 ? `tail -c +${offset + 1} ${q(p)}` : `cat ${q(p)}`;
    const child = this.run(cmd);
    return streamSource(child.stdout!, null, () => child.kill('SIGKILL'));
  }

  async openTarRead(root: string, names: string[]): Promise<ReadSource> {
    const list = names.map((n) => q(n)).join(' ');
    const child = this.run(`tar -czf - -C ${q(root)} -- ${list}`);
    return streamSource(child.stdout!, null, () => child.kill('SIGKILL'));
  }

  async openFileWrite(dir: string, name: string, offset: number): Promise<WriteSink> {
    const target = `${dir.replace(/\/+$/, '')}/${name}`;
    const cmd =
      offset > 0
        ? `mkdir -p ${q(dir)} && cat >> ${q(target)}`
        : `mkdir -p ${q(dir)} && cat > ${q(target)}`;
    const child = this.run(cmd);
    return streamSink(child.stdin!, () => child.kill('SIGKILL'));
  }

  async openTarWrite(dir: string): Promise<WriteSink> {
    const child = this.run(`mkdir -p ${q(dir)} && tar -xzf - -C ${q(dir)}`);
    return streamSink(child.stdin!, () => child.kill('SIGKILL'));
  }
}

// ---------------------------------------------------------------------------
// 信标：走已有的 WS 文件流协议（file_open）与 fs_list
// ---------------------------------------------------------------------------

export class BeaconProvider implements DeviceProvider {
  constructor(private satelliteId: string) {}

  async list(dirPath: string): Promise<ListResult> {
    const res = await beaconListDir(this.satelliteId, dirPath || '');
    const entries: FsEntry[] = res.entries.map((e: BeaconFsEntry) => ({
      name: e.name,
      type: e.type,
      size: e.size,
      mtime: e.mtime,
    }));
    return { path: res.path, home: res.home, sep: res.sep || '/', entries };
  }

  async stat(p: string): Promise<{ type: 'file' | 'dir'; size: number }> {
    const sep = p.includes('\\') && !p.includes('/') ? '\\' : '/';
    const idx = p.lastIndexOf(sep);
    const parent = idx <= 0 ? p : p.slice(0, idx);
    const name = p.slice(idx + 1);
    const res = await beaconListDir(this.satelliteId, parent);
    const hit = res.entries.find((e) => e.name === name);
    if (!hit) throw new Error('路径不存在或无权访问');
    return { type: hit.type, size: hit.size };
  }

  async *walk(dir: string): AsyncGenerator<{ rel: string; size: number }> {
    const stack: string[] = [''];
    while (stack.length > 0) {
      const rel = stack.pop()!;
      const abs = rel ? `${dir.replace(/[\\/]+$/, '')}/${rel}` : dir;
      const res = await beaconListDir(this.satelliteId, abs);
      for (const e of res.entries) {
        const childRel = rel ? `${rel}/${e.name}` : e.name;
        if (e.type === 'dir') stack.push(childRel);
        else yield { rel: childRel, size: e.size };
      }
    }
  }

  /** 把信标文件流包成可读流（信标推帧驱动） */
  private sourceFor(handle: ReturnType<typeof openFileStream>, size: number | null): ReadSource {
    const pending: Buffer[] = [];
    let ended = false;
    let failure: Error | null = null;
    let wake: (() => void) | null = null;
    const notify = (): void => {
      if (wake) {
        const w = wake;
        wake = null;
        w();
      }
    };
    handle.onData((chunk) => {
      pending.push(chunk);
      notify();
    });
    handle.onEnd(() => {
      ended = true;
      notify();
    });
    handle.onError((msg) => {
      failure = new Error(msg);
      notify();
    });
    const stream = new Readable({
      read() {
        /* 由信标帧驱动 */
      },
    });
    void (async () => {
      try {
        for (;;) {
          if (failure) throw failure;
          if (pending.length > 0) {
            stream.push(pending.shift()!);
            continue;
          }
          if (ended) {
            stream.push(null);
            return;
          }
          await new Promise<void>((resolve) => {
            wake = resolve;
            setTimeout(() => {
              if (wake === resolve) {
                wake = null;
                resolve();
              }
            }, 200);
          });
        }
      } catch (e) {
        stream.destroy(e instanceof Error ? e : new Error(String(e)));
      }
    })();
    return {
      stream,
      size,
      setPaused: (paused) => beaconPauseFile(this.satelliteId, handle.id, paused),
      abort: () => handle.abort(),
    };
  }

  async openFileRead(p: string, offset: number): Promise<ReadSource> {
    const handle = openFileStream(this.satelliteId, { mode: 'read', path: p, offset });
    const size = await new Promise<number | null>((resolve, reject) => {
      handle.onAck((info) => (info.ok ? resolve(info.size ?? null) : reject(new Error(info.error))));
      handle.onError((msg) => reject(new Error(msg)));
    });
    return this.sourceFor(handle, size);
  }

  async openTarRead(root: string, names: string[]): Promise<ReadSource> {
    const paths = names.map((n) => `${root.replace(/[\\/]+$/, '')}/${n}`);
    const handle = openFileStream(this.satelliteId, { mode: 'read_tar', paths });
    await new Promise<void>((resolve, reject) => {
      handle.onAck((info) => (info.ok ? resolve() : reject(new Error(info.error))));
      handle.onError((msg) => reject(new Error(msg)));
    });
    return this.sourceFor(handle, null);
  }

  /** ws 发送缓冲堆积时等一下，避免服务端把整块文件读进内存 */
  private async writeWithBackpressure(
    handle: ReturnType<typeof openFileStream>,
    chunk: Buffer,
  ): Promise<void> {
    handle.write(chunk);
    for (let i = 0; i < 500; i++) {
      if (satelliteBufferedAmount(this.satelliteId) < 4 * 1024 * 1024) return;
      await new Promise((r) => setTimeout(r, 20));
    }
  }

  /** 把信标文件流包成 sink：写带背压，结束等 file_write_ack；断线/超时要报错而不是干等 */
  private makeSink(handle: ReturnType<typeof openFileStream>): WriteSink {
    let failure: Error | null = null;
    handle.onError((msg) => {
      failure = new Error(msg);
    });
    return {
      write: async (chunk) => {
        if (failure) throw failure;
        await this.writeWithBackpressure(handle, chunk);
      },
      end: () =>
        new Promise<void>((resolve, reject) => {
          if (failure) {
            reject(failure);
            return;
          }
          const timer = setTimeout(() => {
            handle.abort();
            reject(new Error('信标没有确认写入（可能已离线）'));
          }, 30_000);
          handle.onWritten(() => {
            clearTimeout(timer);
            resolve();
          });
          handle.onError((msg) => {
            clearTimeout(timer);
            reject(new Error(msg));
          });
          handle.finish();
        }),
      abort: () => handle.abort(),
    };
  }

  async openFileWrite(dir: string, name: string, offset: number): Promise<WriteSink> {
    const handle = openFileStream(this.satelliteId, { mode: 'write', dir, name, offset });
    await new Promise<void>((resolve, reject) => {
      handle.onAck((info) => (info.ok ? resolve() : reject(new Error(info.error))));
      handle.onError((msg) => reject(new Error(msg)));
    });
    return this.makeSink(handle);
  }

  async openTarWrite(dir: string): Promise<WriteSink> {
    const handle = openFileStream(this.satelliteId, { mode: 'write_tar', dir });
    await new Promise<void>((resolve, reject) => {
      handle.onAck((info) => (info.ok ? resolve() : reject(new Error(info.error))));
      handle.onError((msg) => reject(new Error(msg)));
    });
    return this.makeSink(handle);
  }
}

export function providerFor(device: DeviceRef): DeviceProvider {
  if (device.kind === 'local') return new LocalProvider();
  if (device.kind === 'ssh') return new SshProvider(device);
  return new BeaconProvider(device.satelliteId);
}
