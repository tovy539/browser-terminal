import { checkStoredAuth, fetchAuthConfig, loginWithPassword } from './auth';

export async function runWithLoginGate(startApp: () => void): Promise<void> {
  const config = await fetchAuthConfig();
  if (!config.required) {
    startApp();
    return;
  }

  if (await checkStoredAuth()) {
    startApp();
    return;
  }

  showLoginScreen(startApp, config.twofa);
}

function showLoginScreen(onSuccess: () => void, twofa: boolean): void {
  const root = document.body;
  root.replaceChildren();

  const wrap = document.createElement('div');
  wrap.className = 'login-gate';
  wrap.innerHTML = `
    <form class="login-card">
      <h1>Browser Terminal</h1>
      <p class="login-hint">${
        twofa ? '请输入访问密码和验证器中的 6 位动态验证码' : '请输入访问密码'
      }</p>
      <input class="login-password" type="password" name="password" autocomplete="current-password" placeholder="访问密码" required />
      ${
        twofa
          ? `<input class="login-code" type="text" name="code" inputmode="numeric" maxlength="6"
                    autocomplete="one-time-code" pattern="[0-9]*" placeholder="6 位动态验证码" required />`
          : ''
      }
      <p class="login-error" hidden></p>
      <button type="submit">进入</button>
    </form>
  `;

  const form = wrap.querySelector('form')!;
  const passwordInput = wrap.querySelector('.login-password') as HTMLInputElement;
  const codeInput = wrap.querySelector<HTMLInputElement>('.login-code');
  const errEl = wrap.querySelector('.login-error') as HTMLElement;

  const showError = (message: string): void => {
    errEl.textContent = message;
    errEl.hidden = false;
  };

  form.addEventListener('submit', (ev) => {
    ev.preventDefault();
    void (async () => {
      errEl.hidden = true;
      const code = twofa ? codeInput?.value.trim() ?? '' : '';
      if (twofa && !/^\d{6}$/.test(code)) {
        showError('请输入 6 位动态验证码');
        codeInput?.focus();
        return;
      }
      try {
        await loginWithPassword(passwordInput.value, code);
        root.replaceChildren();
        const appEl = document.createElement('div');
        appEl.id = 'app';
        root.appendChild(appEl);
        onSuccess();
      } catch (e) {
        showError(e instanceof Error ? e.message : '登录失败');
        if (twofa) codeInput?.select();
        else passwordInput.select();
      }
    })();
  });

  root.appendChild(wrap);
  passwordInput.focus();
}
