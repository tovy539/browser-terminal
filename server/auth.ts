import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/** 登录令牌有效期（秒）：默认 7 天，可用 AUTH_COOKIE_MAX_AGE_DAYS 调整 */
const ttlDays = Number(process.env.AUTH_COOKIE_MAX_AGE_DAYS || 7);
export const AUTH_TOKEN_TTL_SEC =
  Number.isFinite(ttlDays) && ttlDays > 0 ? Math.floor(ttlDays * 24 * 3600) : 7 * 24 * 3600;

export function loadAccessPassword(): string {
  const fromEnv = process.env.ACCESS_PASSWORD?.trim();
  if (fromEnv) return fromEnv;

  const filePath =
    process.env.ACCESS_PASSWORD_FILE ||
    path.join(__dirname, '../.access_password');
  if (fs.existsSync(filePath)) {
    return fs.readFileSync(filePath, 'utf8').trim();
  }
  return '';
}

export function isAuthRequired(): boolean {
  return loadAccessPassword().length > 0;
}

function signPayload(payloadB64: string, secret: string): string {
  return crypto.createHmac('sha256', secret).update(payloadB64).digest('base64url');
}

export function issueToken(): string | null {
  const secret = loadAccessPassword();
  if (!secret) return null;
  const now = Math.floor(Date.now() / 1000);
  const payloadB64 = Buffer.from(
    JSON.stringify({ iat: now, exp: now + AUTH_TOKEN_TTL_SEC }),
  ).toString('base64url');
  return `${payloadB64}.${signPayload(payloadB64, secret)}`;
}

export function verifyToken(token: string | undefined | null): boolean {
  if (!token) return false;
  const secret = loadAccessPassword();
  if (!secret) return true;

  const dot = token.indexOf('.');
  if (dot <= 0) return false;
  const payloadB64 = token.slice(0, dot);
  const sig = token.slice(dot + 1);
  const expected = signPayload(payloadB64, secret);

  try {
    const a = Buffer.from(sig);
    const b = Buffer.from(expected);
    if (a.length !== b.length) return false;
    if (!crypto.timingSafeEqual(a, b)) return false;
  } catch {
    return false;
  }

  // 签名通过后再检查服务端过期时间；旧令牌只有 iat，按 iat + 默认 TTL 计算
  try {
    const payload = JSON.parse(
      Buffer.from(payloadB64, 'base64url').toString('utf8'),
    ) as { iat?: unknown; exp?: unknown };
    const iat = Number(payload.iat);
    if (!Number.isFinite(iat) || iat <= 0) return false;
    const expRaw = Number(payload.exp);
    const exp = Number.isFinite(expRaw) && expRaw > 0 ? expRaw : iat + AUTH_TOKEN_TTL_SEC;
    const now = Math.floor(Date.now() / 1000);
    // 容忍少量时钟偏差，但拒绝明显来自未来的令牌
    if (iat > now + 300) return false;
    return now < exp;
  } catch {
    return false;
  }
}

/** 解析令牌过期时间（秒）；旧格式只有 iat 时按 iat + 默认 TTL 计算 */
export function tokenExpiresAt(token: string | undefined | null): number | null {
  if (!token) return null;
  const dot = token.indexOf('.');
  if (dot <= 0) return null;
  try {
    const payload = JSON.parse(
      Buffer.from(token.slice(0, dot), 'base64url').toString('utf8'),
    ) as { iat?: unknown; exp?: unknown };
    const iat = Number(payload.iat);
    if (!Number.isFinite(iat) || iat <= 0) return null;
    const expRaw = Number(payload.exp);
    return Number.isFinite(expRaw) && expRaw > 0 ? expRaw : iat + AUTH_TOKEN_TTL_SEC;
  } catch {
    return null;
  }
}

export function verifyPassword(input: string): boolean {
  const secret = loadAccessPassword();
  if (!secret) return true;
  try {
    const a = Buffer.from(input);
    const b = Buffer.from(secret);
    if (a.length !== b.length) return false;
    return crypto.timingSafeEqual(a, b);
  } catch {
    return false;
  }
}

export function extractBearerToken(header: string | undefined): string | null {
  if (!header?.startsWith('Bearer ')) return null;
  return header.slice(7).trim() || null;
}
