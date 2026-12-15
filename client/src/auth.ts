export interface AuthConfig {
  required: boolean;
  twofa: boolean;
}

export async function fetchAuthConfig(): Promise<AuthConfig> {
  const res = await fetch('/api/auth/config', { credentials: 'include' });
  if (!res.ok) return { required: false, twofa: false };
  const body = (await res.json().catch(() => ({}))) as {
    required?: boolean;
    twofa?: boolean;
  };
  return { required: Boolean(body.required), twofa: Boolean(body.twofa) };
}

/** 依赖 HttpOnly Cookie（登录后由服务端写入） */
export async function checkStoredAuth(): Promise<boolean> {
  const res = await fetch('/api/auth/check', { credentials: 'include' });
  return res.ok;
}

/** 密码 + 2FA 同时提交；服务端先校验 2FA，再校验密码 */
export async function loginWithPassword(password: string, code: string): Promise<void> {
  const res = await fetch('/api/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    credentials: 'include',
    body: JSON.stringify({ password, code }),
  });
  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as { error?: string };
    throw new Error(body.error || '登录失败');
  }
}

/** 清除服务端 HttpOnly 登录 Cookie，并回到登录页 */
export async function logoutSession(): Promise<void> {
  await fetch('/api/logout', { method: 'POST', credentials: 'include' });
  const u = new URL(location.href);
  u.searchParams.delete('token');
  location.replace(u.pathname + u.search + u.hash);
}
