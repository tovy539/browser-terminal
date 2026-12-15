/**
 * 登录失败审计日志：2FA 错误、密码错误都追加一行，带本地时间、原因、来源 IP、UA。
 * 不记录用户提交的密码或动态码。
 *
 * 默认文件：.run/login-failures.log（600）；可用 LOGIN_FAILURE_LOG 覆盖。
 */
import fs from 'node:fs';
import path from 'node:path';
import type { IncomingMessage } from 'node:http';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = process.env.SM_ROOT
  ? path.resolve(process.env.SM_ROOT)
  : path.resolve(__dirname, '..');
const LOG_FILE =
  process.env.LOGIN_FAILURE_LOG || path.join(rootDir, '.run', 'login-failures.log');
const MAX_LOG_BYTES = 5 * 1024 * 1024;

function pad(n: number): string {
  return String(n).padStart(2, '0');
}

/** 本地时间 ISO，带时区偏移，例如 2026-12-04T19:12:34+08:00 */
function localIso(d = new Date()): string {
  const offset = -d.getTimezoneOffset();
  const sign = offset >= 0 ? '+' : '-';
  const oh = pad(Math.floor(Math.abs(offset) / 60));
  const om = pad(Math.abs(offset) % 60);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(
    d.getHours(),
  )}:${pad(d.getMinutes())}:${pad(d.getSeconds())}${sign}${oh}:${om}`;
}

function clientIp(req: IncomingMessage): string {
  const xff = String(req.headers['x-forwarded-for'] ?? '')
    .split(',')[0]
    .trim();
  const raw = xff || req.socket.remoteAddress || '';
  return raw.replace(/^::ffff:/, '') || '-';
}

function clean(value: unknown, max: number): string {
  return String(value ?? '')
    .replace(/[\r\n"]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

function rotateIfNeeded(): void {
  try {
    const st = fs.statSync(LOG_FILE);
    if (st.size <= MAX_LOG_BYTES) return;
    const rotated = `${LOG_FILE}.1`;
    fs.rmSync(rotated, { force: true });
    fs.renameSync(LOG_FILE, rotated);
  } catch {
    /* 文件不存在或无法轮转，继续追加 */
  }
}

/** 追加一条登录失败记录；任何异常都不能影响登录响应 */
export function logLoginFailure(reason: string, req: IncomingMessage): void {
  try {
    fs.mkdirSync(path.dirname(LOG_FILE), { recursive: true });
    rotateIfNeeded();
    const ua = clean(req.headers['user-agent'], 240);
    const line = `${localIso()} | ${clean(reason, 80)} | ip=${clean(
      clientIp(req),
      80,
    )} | ua="${ua}"\n`;
    fs.appendFileSync(LOG_FILE, line, { mode: 0o600 });
    try {
      fs.chmodSync(LOG_FILE, 0o600);
    } catch {
      /* ignore */
    }
  } catch (e) {
    console.error('[auth-log] 写入登录失败日志失败：', e);
  }
}