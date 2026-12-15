/**
 * 2FA：TOTP（RFC 6238）。密码错误 1 次后需要输入验证器里的 6 位动态码才能解锁。
 *
 * 密钥来源（按优先级）：
 *   1. 环境变量 TOTP_SECRET（base32）
 *   2. .run/totp-secret（首次启动自动生成并打印 otpauth 地址，方便扫码/手动添加）
 *
 * 无第三方依赖，纯 Node crypto 实现 SHA1 + HMAC + 动态截断。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = process.env.SM_ROOT
  ? path.resolve(process.env.SM_ROOT)
  : path.resolve(__dirname, '..');
const SECRET_FILE =
  process.env.TOTP_SECRET_FILE || path.join(rootDir, '.run', 'totp-secret');
const ISSUER = 'Browser Terminal';
const DIGITS = 6;
const PERIOD_SEC = 30;

const B32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

function base32Encode(buf: Buffer): string {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of buf) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += B32_ALPHABET[(value >>> (bits - 5)) & 0x1f];
      bits -= 5;
    }
  }
  if (bits > 0) out += B32_ALPHABET[(value << (5 - bits)) & 0x1f];
  return out;
}

function base32Decode(input: string): Buffer | null {
  const s = input.toUpperCase().replace(/[\s\-]/g, '').replace(/=+$/, '');
  if (s.length === 0 || !/^[A-Z2-7]+$/.test(s)) return null;
  let bits = 0;
  let value = 0;
  const bytes: number[] = [];
  for (const c of s) {
    value = (value << 5) | B32_ALPHABET.indexOf(c);
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(bytes);
}

function validSecret(input: string): boolean {
  const s = input.trim().replace(/[\s\-=]/g, '').toUpperCase();
  return s.length >= 8 && /^[A-Z2-7]+$/.test(s);
}

function normalizeSecret(input: string): string {
  return input.trim().replace(/[\s\-=]/g, '').toUpperCase();
}

/** 默认开启；DISABLE_2FA=1/true/yes/on 时关闭 2FA，登录只校验密码 */
export function isTwoFactorEnabled(): boolean {
  const v = String(process.env.DISABLE_2FA ?? '')
    .trim()
    .toLowerCase();
  return !(v === '1' || v === 'true' || v === 'yes' || v === 'on');
}

let cached: { secret: string; source: string } | null = null;

/** 当前 TOTP 密钥；没有可用密钥时返回 null */
export function totpSecret(): string | null {
  if (cached) return cached.secret;
  const env = process.env.TOTP_SECRET?.trim();
  if (env) {
    if (validSecret(env)) {
      const secret = normalizeSecret(env);
      cached = { secret, source: 'TOTP_SECRET' };
      return secret;
    }
    console.error('[2FA] TOTP_SECRET 不是合法的 base32 密钥，已忽略');
  }
  try {
    const raw = fs.readFileSync(SECRET_FILE, 'utf8');
    if (validSecret(raw)) {
      const secret = normalizeSecret(raw);
      cached = { secret, source: SECRET_FILE };
      return secret;
    }
  } catch {
    /* 文件不存在 */
  }
  return null;
}

/** 启动时确保有 TOTP 密钥；没有则生成并打印 otpauth 地址 */
export function ensureTotpSecret(): string | null {
  const existing = totpSecret();
  if (existing) return existing;

  const secret = base32Encode(crypto.randomBytes(20));
  try {
    fs.mkdirSync(path.dirname(SECRET_FILE), { recursive: true });
    fs.writeFileSync(SECRET_FILE, secret + '\n', { mode: 0o600 });
  } catch (e) {
    console.error(`[2FA] 写入密钥失败（${SECRET_FILE}）：`, e);
    return null;
  }
  cached = { secret, source: SECRET_FILE };
  console.log(`[2FA] 已生成 TOTP 密钥：${SECRET_FILE}`);
  console.log(`[2FA] 请用验证器添加（otpauth）：${provisioningUri(secret)}`);
  return secret;
}

/** otpauth 地址，用于扫码或手动添加 */
export function provisioningUri(secret: string = totpSecret() ?? ''): string | null {
  if (!secret) return null;
  return `otpauth://totp/${encodeURIComponent(ISSUER)}?secret=${secret}&issuer=${encodeURIComponent(
    ISSUER,
  )}&algorithm=SHA1&digits=${DIGITS}&period=${PERIOD_SEC}`;
}

/** 校验 6 位 TOTP 动态码，默认允许 ±1 个时间窗 */
export function verifyTotp(code: string, window = 1): boolean {
  const secret = totpSecret();
  if (!secret) return false;
  const normalized = String(code ?? '').replace(/\D/g, '').slice(0, DIGITS);
  if (normalized.length !== DIGITS) return false;
  const key = base32Decode(secret);
  if (!key) return false;
  const step = Math.floor(Date.now() / 1000 / PERIOD_SEC);
  for (let w = -window; w <= window; w++) {
    if (totpAt(key, step + w) === normalized) return true;
  }
  return false;
}

function totpAt(key: Buffer, counter: number): string {
  const buf = Buffer.alloc(8);
  buf.writeUInt32BE(Math.floor(counter / 0x1_0000_0000), 0);
  buf.writeUInt32BE(counter >>> 0, 4);
  const hmac = crypto.createHmac('sha1', key).update(buf).digest();
  const off = hmac[hmac.length - 1] & 0x0f;
  const bin =
    ((hmac[off] & 0x7f) << 24) |
    ((hmac[off + 1] & 0xff) << 16) |
    ((hmac[off + 2] & 0xff) << 8) |
    (hmac[off + 3] & 0xff);
  return String(bin % 1_000_000).padStart(DIGITS, '0');
}