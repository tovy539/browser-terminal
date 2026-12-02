import { spawn, execFileSync, type ChildProcess } from 'child_process';
import fs from 'fs';
import path from 'path';

/**
 * 无头浏览器音频：
 * Chrome（headless 也一样）会把声音输出到 PulseAudio；容器里没有声卡，
 * 所以给每个浏览器会话开一个 null sink，再用 ffmpeg 录这个 sink 的 monitor，
 * 编码成 fMP4/AAC 通过 WebSocket 二进制帧推给前端用 MediaSource 播放。
 */

const PULSE_DIR = path.join('/tmp', 'bt-pulse');
const PULSE_SOCKET = path.join(PULSE_DIR, 'native');

interface AudioSession {
  moduleIndex: string;
  ffmpeg: ChildProcess | null;
  sinkName: string;
}

const sessions = new Map<string, AudioSession>();
let pulseReady = false;
let pulseStarting: Promise<boolean> | null = null;
let pulseDaemon: ChildProcess | null = null;

/**
 * 服务重启/被 kill 后，之前 detached 起的 pulseaudio 会变成孤儿一直挂着
 * （--exit-idle-time=-1 永不退出）。启动时先把带 bt_default sink 的旧实例清掉，
 * 需要时 ensurePulse 会重新拉起。
 */
function sweepStalePulse(): void {
  if (process.platform !== 'linux') return;
  let entries: string[];
  try {
    entries = fs.readdirSync('/proc');
  } catch {
    return;
  }
  for (const name of entries) {
    if (!/^\d+$/.test(name)) continue;
    const pid = Number(name);
    if (pid === process.pid) continue;
    let cmd: string;
    let comm: string;
    try {
      cmd = fs.readFileSync(`/proc/${pid}/cmdline`, 'latin1');
      comm = fs.readFileSync(`/proc/${pid}/comm`, 'latin1').trim();
    } catch {
      continue;
    }
    // 必须真的是 pulseaudio 进程：只看 cmdline 会误伤参数里恰好带这些字样的 shell
    if (comm !== 'pulseaudio') continue;
    const exe = cmd.slice(0, cmd.indexOf('\0'));
    if (path.basename(exe) !== 'pulseaudio') continue;
    if (!cmd.includes('sink_name=bt_default')) continue;
    try {
      process.kill(pid, 'SIGTERM');
    } catch {
      /* ignore */
    }
  }
}

sweepStalePulse();

/** 服务退出时把音频守护进程一起带走（它是 detached 起的，不会跟着退） */
export function stopPulseDaemon(): void {
  const daemon = pulseDaemon;
  pulseDaemon = null;
  pulseReady = false;
  if (daemon) {
    try {
      daemon.kill('SIGTERM');
    } catch {
      /* ignore */
    }
  }
}

function pulseEnv(): NodeJS.ProcessEnv {
  return {
    ...process.env,
    XDG_RUNTIME_DIR: PULSE_DIR,
    PULSE_SERVER: `unix:${PULSE_SOCKET}`,
  };
}

function pactl(args: string[]): string {
  return execFileSync('pactl', args, { env: pulseEnv(), encoding: 'utf8', timeout: 5000 }).trim();
}

/**
 * 检测可执行文件是否存在。
 * 不再 spawn 去试 `--version`：服务器忙的时候 spawnSync 可能超时/EAGAIN，
 * ffmpeg 的 `--version` 又返回非 0，都会误判成"未安装"。直接按 PATH 找可执行文件最稳。
 */
function resolveBin(cmd: string): string | null {
  const dirs = (process.env.PATH ?? '').split(':').filter(Boolean);
  dirs.push('/usr/local/bin', '/usr/bin', '/bin', '/usr/local/sbin', '/usr/sbin', '/sbin');
  for (const dir of dirs) {
    try {
      const full = path.join(dir, cmd);
      const st = fs.statSync(full);
      if (!st.isFile()) continue;
      fs.accessSync(full, fs.constants.X_OK);
      return full;
    } catch {
      /* 继续找下一个目录 */
    }
  }
  return null;
}

function hasBin(cmd: string): boolean {
  return resolveBin(cmd) !== null;
}

/** pulseaudio 是否已安装 */
function hasPulse(): boolean {
  return hasBin('pulseaudio');
}

/** 音频依赖检测结果：用于前端在缺依赖时弹窗提示安装 */
export interface AudioAvailability {
  /** 音频链路（pulseaudio + ffmpeg）是否完整可用 */
  ok: boolean;
  /** 缺失的依赖名 */
  missing: string[];
  /** 面向用户的说明文案 */
  message: string;
  /** 推荐的一键安装命令 */
  installCommand: string;
  /** 检测过的依赖名（前端展示用） */
  searched: string[];
}

/**
 * 检测音频相关依赖。
 * 注意：pulseaudio/ffmpeg 缺失只影响声音，浏览器画面和操作一切正常。
 */
export function audioAvailability(): AudioAvailability {
  const missing: string[] = [];
  if (!hasBin('pulseaudio')) missing.push('pulseaudio');
  if (!hasBin('ffmpeg')) missing.push('ffmpeg');
  if (missing.length === 0) {
    return {
      ok: true,
      missing,
      message: '',
      installCommand: '',
      searched: ['pulseaudio', 'ffmpeg'],
    };
  }
  return {
    ok: false,
    missing,
    message: `服务器未安装 ${missing.join('、')}，浏览器声音不可用（画面和操作正常）。`,
    installCommand: 'sudo apt-get update && sudo apt-get install -y pulseaudio ffmpeg',
    searched: ['pulseaudio', 'ffmpeg'],
  };
}

/** 启动 pulseaudio（只起一次），并保证默认 sink 存在。返回是否可用 */
export async function ensurePulse(): Promise<boolean> {
  if (pulseReady) return true;
  if (pulseStarting) return pulseStarting;
  pulseStarting = (async () => {
    try {
      // 必须先判断可执行文件是否存在，再 spawn：cmd 不存在时 Node 会异步 emit('error')，
      // 没有监听器会作为未捕获异常直接终止整个 Node 进程（打开浏览器服务就挂掉）。
      if (!hasPulse()) {
        console.warn('[browser-audio] 未检测到 pulseaudio，音频功能降级（浏览器其它功能正常）');
        return false;
      }
      fs.mkdirSync(PULSE_DIR, { recursive: true, mode: 0o700 });
      try {
        pactl(['info']);
        pulseReady = true;
        return true;
      } catch {
        /* 还没起来 */
      }
      const daemon = spawn(
        process.env.BT_PULSE_BIN || resolveBin('pulseaudio') || 'pulseaudio',
        [
          '--daemonize=no',
          // 5 分钟没有客户端就自己退出：即使父进程被 kill -9，也不会永久残留
          '--exit-idle-time=300',
          '-n',
          '--load=module-null-sink sink_name=bt_default sink_properties=device_description=bt_default',
          `--load=module-native-protocol-unix socket=${PULSE_SOCKET}`,
        ],
        { env: pulseEnv(), stdio: 'ignore', detached: true },
      );
      // 兜底：即使随后进程消失/无权限，也不能再抛未捕获异常
      daemon.on('error', (err) => {
        console.warn('[browser-audio] pulseaudio 启动失败：', err.message);
      });
      // 自己退出了（空闲回收/被外部杀掉）要把状态复位，否则下次不会重拉
      daemon.on('exit', () => {
        if (pulseDaemon === daemon) {
          pulseDaemon = null;
          pulseReady = false;
        }
      });
      pulseDaemon = daemon;
      daemon.unref();
      for (let i = 0; i < 40; i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 150));
        try {
          pactl(['info']);
          pulseReady = true;
          return true;
        } catch {
          /* 继续等 */
        }
      }
      return false;
    } catch {
      return false;
    } finally {
      pulseStarting = null;
    }
  })();
  return pulseStarting;
}

/** Chrome 需要的环境（用它自己的 sink 输出声音） */
export function audioEnvFor(sessionId: string, sink: string | null): NodeJS.ProcessEnv {
  void sessionId;
  if (!sink) return { ...process.env };
  return { ...pulseEnv(), PULSE_SINK: sink };
}

/** 会话建立时创建专属 null sink；失败返回 null（音频不可用，其它功能不受影响） */
export async function createSessionSink(sessionId: string): Promise<string | null> {
  if (!(await ensurePulse())) return null;
  const sinkName = `bt_${sessionId.replace(/[^A-Za-z0-9_]/g, '_')}`;
  try {
    const moduleIndex = pactl([
      'load-module',
      'module-null-sink',
      `sink_name=${sinkName}`,
      `sink_properties=device_description=${sinkName}`,
    ]);
    // 模块加载成功后 sink 要过一小会儿才出现，等它出来再返回（否则 ffmpeg 抓不到）
    for (let i = 0; i < 20; i += 1) {
      if (pactl(['list', 'short', 'sinks']).includes(sinkName)) break;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    sessions.set(sessionId, { moduleIndex, ffmpeg: null, sinkName });
    return sinkName;
  } catch (err) {
    console.error('[browser-audio] createSessionSink failed:', err instanceof Error ? err.message : err);
    return null;
  }
}

export function sessionSinkName(sessionId: string): string | null {
  return sessions.get(sessionId)?.sinkName ?? null;
}

/** 开始把该会话的音频编码成 fMP4/AAC 分片通过回调送出 */
export async function startSessionAudio(
  sessionId: string,
  onChunk: (chunk: Buffer) => void,
): Promise<boolean> {
  const entry = sessions.get(sessionId);
  if (!entry) return false;
  if (entry.ffmpeg) return true;
  const ffmpeg = spawn(
    resolveBin('ffmpeg') || 'ffmpeg',
    [
      '-nostdin',
      '-loglevel',
      'error',
      '-f',
      'pulse',
      '-i',
      `${entry.sinkName}.monitor`,
      '-vn',
      '-ac',
      '1',
      '-ar',
      '48000',
      '-c:a',
      'libopus',
      '-b:a',
      '48k',
      '-frame_duration',
      '20',
      '-f',
      'webm',
      '-cluster_time_limit',
      '100',
      '-cluster_size_limit',
      '32768',
      'pipe:1',
    ],
    { env: pulseEnv(), stdio: ['ignore', 'pipe', 'pipe'] },
  );
  let stderr = '';
  ffmpeg.stdout?.on('data', (chunk: Buffer) => onChunk(chunk));
  ffmpeg.stderr?.on('data', (chunk: Buffer) => {
    stderr = (stderr + chunk.toString()).slice(-600);
  });
  ffmpeg.on('error', (err) => {
    console.error('[browser-audio] ffmpeg error', err.message);
    entry.ffmpeg = null;
  });
  ffmpeg.on('exit', (code, signal) => {
    console.error('[browser-audio] ffmpeg exit', code, signal, stderr.slice(-300));
    if (entry.ffmpeg === ffmpeg) entry.ffmpeg = null;
  });
  entry.ffmpeg = ffmpeg;
  return true;
}

export function stopSessionAudio(sessionId: string): void {
  const entry = sessions.get(sessionId);
  if (!entry?.ffmpeg) return;
  try {
    entry.ffmpeg.kill('SIGKILL');
  } catch {
    /* ignore */
  }
  entry.ffmpeg = null;
}

export function destroySessionSink(sessionId: string): void {
  const entry = sessions.get(sessionId);
  if (!entry) return;
  stopSessionAudio(sessionId);
  try {
    pactl(['unload-module', entry.moduleIndex]);
  } catch {
    /* ignore */
  }
  sessions.delete(sessionId);
}

export function shutdownAudio(): void {
  for (const id of [...sessions.keys()]) destroySessionSink(id);
}
