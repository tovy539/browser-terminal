/**
 * 界面内二次确认框（替代浏览器自带 confirm，保持风格统一）。
 * 用法： if (!(await confirmAction({ title, message, confirmText, danger }))) return;
 */

export interface ConfirmOptions {
  title: string;
  /** 支持 \n 换行 */
  message: string;
  confirmText?: string;
  cancelText?: string;
  /** 危险操作（解除/删除）用红色确认按钮 */
  danger?: boolean;
}

let host: HTMLElement | null = null;

function ensureHost(): HTMLElement {
  if (!host) {
    host = document.createElement('div');
    host.className = 'modal-overlay confirm-overlay';
    host.hidden = true;
    document.body.appendChild(host);
  }
  return host;
}

/** 带输入框的弹窗。确认返回 trim 后的值（非空），取消/按 Esc 返回 null。 */
export interface PromptOptions {
  title: string;
  /** 输入框上方说明（支持 \n 换行） */
  message?: string;
  value?: string;
  placeholder?: string;
  maxLength?: number;
  confirmText?: string;
  cancelText?: string;
}

let promptHost: HTMLElement | null = null;

export function promptAction(opts: PromptOptions): Promise<string | null> {
  if (!promptHost) {
    promptHost = document.createElement('div');
    promptHost.className = 'modal-overlay confirm-overlay';
    promptHost.hidden = true;
    document.body.appendChild(promptHost);
  }
  const el = promptHost;
  return new Promise<string | null>((resolve) => {
    const close = (value: string | null): void => {
      el.hidden = true;
      document.removeEventListener('keydown', onKey, true);
      el.removeEventListener('click', onBackdrop);
      resolve(value);
    };
    const onKey = (ev: KeyboardEvent): void => {
      if (el.hidden) return;
      if (ev.key === 'Escape') {
        ev.preventDefault();
        close(null);
      } else if (ev.key === 'Enter') {
        ev.preventDefault();
        submit();
      }
    };
    const onBackdrop = (ev: MouseEvent): void => {
      if (ev.target === el) close(null);
    };
    const submit = (): void => {
      const value = input.value.trim();
      if (!value) {
        input.focus();
        return;
      }
      close(value);
    };

    el.innerHTML = `
      <div class="modal prompt-dialog" role="dialog" aria-modal="true" aria-labelledby="prompt-title">
        <header class="modal-header">
          <div class="modal-header-text">
            <h2 id="prompt-title"></h2>
          </div>
        </header>
        <div class="modal-body">
          <p class="confirm-message"></p>
          <input class="prompt-input" type="text" autocomplete="off" spellcheck="false" />
          <div class="modal-footer">
            <button type="button" class="btn-secondary prompt-cancel"></button>
            <button type="button" class="btn-primary prompt-ok"></button>
          </div>
        </div>
      </div>`;

    el.querySelector('#prompt-title')!.textContent = opts.title;
    const messageEl = el.querySelector<HTMLElement>('.confirm-message')!;
    if (opts.message) {
      messageEl.textContent = opts.message;
      messageEl.hidden = false;
    } else {
      messageEl.hidden = true;
    }
    const input = el.querySelector<HTMLInputElement>('.prompt-input')!;
    input.value = opts.value ?? '';
    if (opts.placeholder) input.placeholder = opts.placeholder;
    if (opts.maxLength) input.maxLength = opts.maxLength;
    input.addEventListener('keydown', onKey);
    const okBtn = el.querySelector<HTMLButtonElement>('.prompt-ok')!;
    const cancelBtn = el.querySelector<HTMLButtonElement>('.prompt-cancel')!;
    okBtn.textContent = opts.confirmText ?? '确定';
    cancelBtn.textContent = opts.cancelText ?? '取消';
    okBtn.addEventListener('click', submit);
    cancelBtn.addEventListener('click', () => close(null));
    el.addEventListener('click', onBackdrop);
    document.addEventListener('keydown', onKey, true);

    el.hidden = false;
    input.focus();
    input.select();
  });
}

export function confirmAction(opts: ConfirmOptions): Promise<boolean> {
  const el = ensureHost();
  return new Promise<boolean>((resolve) => {
    const cleanup = (): void => {
      document.removeEventListener('keydown', onKey, true);
      el.removeEventListener('click', onBackdrop);
    };
    const close = (ok: boolean): void => {
      el.hidden = true;
      cleanup();
      resolve(ok);
    };
    const onKey = (ev: KeyboardEvent): void => {
      if (!el.hidden && ev.key === 'Escape') {
        ev.preventDefault();
        close(false);
      }
    };
    const onBackdrop = (ev: MouseEvent): void => {
      if (ev.target === el) close(false);
    };

    el.innerHTML = `
      <div class="modal confirm-dialog" role="alertdialog" aria-modal="true" aria-labelledby="confirm-title">
        <header class="modal-header">
          <div class="modal-header-text">
            <h2 id="confirm-title"></h2>
          </div>
        </header>
        <div class="modal-body">
          <p class="confirm-message"></p>
          <div class="modal-footer">
            <button type="button" class="btn-secondary confirm-cancel"></button>
            <button type="button" class="confirm-ok"></button>
          </div>
        </div>
      </div>`;

    el.querySelector('#confirm-title')!.textContent = opts.title;
    el.querySelector('.confirm-message')!.textContent = opts.message;
    const okBtn = el.querySelector<HTMLButtonElement>('.confirm-ok')!;
    const cancelBtn = el.querySelector<HTMLButtonElement>('.confirm-cancel')!;
    okBtn.textContent = opts.confirmText ?? '确定';
    okBtn.className = `${opts.danger ? 'btn-danger' : 'btn-primary'} confirm-ok`;
    cancelBtn.textContent = opts.cancelText ?? '取消';
    okBtn.addEventListener('click', () => close(true));
    cancelBtn.addEventListener('click', () => close(false));
    el.addEventListener('click', onBackdrop);
    document.addEventListener('keydown', onKey, true);

    el.hidden = false;
    cancelBtn.focus();
  });
}