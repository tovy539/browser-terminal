import { ICONS } from './icons';
import { bindBackdropDismiss } from './modal-backdrop';
import { portMappingApi } from './port-mapping-api';
import {
  remoteControlApi,
  type RemoteCheckInfo,
  type RemoteProfile,
  type RemoteSession,
  type RemoteTarget,
  type RemoteTargetRef,
} from './remote-control-api';

function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function formatBytes(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  let v = n;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
  return `${v.toFixed(i === 0 ? 0 : 1)} ${units[i]}`;
}

function targetRef(t: RemoteTarget): RemoteTargetRef {
  return t.kind === 'local' ? { kind: 'local' } : { kind: 'beacon', satelliteId: t.id ?? '' };
}

export class RemoteControlUi {
  private overlay: HTMLElement;
  private configOverlay: HTMLElement;
  private progressOverlay: HTMLElement;
  private progressTimer: ReturnType<typeof setTimeout> | null = null;
  private progressSessionId = '';
  private progressUrl: string | null = null;
  private progressSession: RemoteSession | null = null;
  private refreshTimer: ReturnType<typeof setInterval> | null = null;
  private listEl: HTMLElement;
  private toastEl: HTMLElement;
  private targets: RemoteTarget[] = [];
  private sessions: RemoteSession[] = [];
  private selected: RemoteTarget | null = null;
  private toastTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(root: HTMLElement) {
    root.insertAdjacentHTML(
      'beforeend',
      `
      <div class="remote-overlay modal-overlay" hidden>
        <div class="modal remote-dialog" role="dialog" aria-labelledby="remote-title">
          <header class="modal-header sm-modal-header">
            <div class="modal-header-text">
              <h2 id="remote-title">远程控制</h2>
              <p class="sat-hint">选择本机或信标；SSH 暂不支持。</p>
            </div>
            <div class="sm-header-actions">
              <button type="button" class="btn-secondary remote-refresh">刷新</button>
              <button type="button" class="modal-close remote-close" aria-label="关闭">${ICONS.close}</button>
            </div>
          </header>
          <div class="modal-body">
            <div class="remote-targets"></div>
            <div class="remote-sessions"></div>
          </div>
        </div>
      </div>
      <div class="remote-config-overlay modal-overlay" hidden>
        <div class="modal remote-config-dialog" role="dialog" aria-labelledby="remote-config-title">
          <header class="modal-header sm-modal-header">
            <div class="modal-header-text">
              <h2 id="remote-config-title">开始远程控制</h2>
              <p class="sat-hint remote-config-target"></p>
            </div>
            <button type="button" class="modal-close remote-config-close" aria-label="关闭">${ICONS.close}</button>
          </header>
          <form class="sat-map-form modal-body remote-config-form">
            <label class="settings-field remote-mode-field">
              <span>连接方式</span>
              <select class="form-input remote-mode">
                <option value="direct">映射端口</option>
                <option value="cloudflared">cloudflared 打洞</option>
              </select>
            </label>
            <label class="settings-field remote-display-field" hidden>
              <span>X11 显示</span>
              <select class="form-input remote-display"></select>
            </label>
            <div class="remote-presets" role="group" aria-label="快捷配置">
              <button type="button" class="btn-secondary remote-preset" data-preset="low" title="灰度 / 5fps / 96kbps">低</button>
              <button type="button" class="btn-secondary remote-preset" data-preset="medium" title="低色深 / 10fps / 512kbps">中</button>
              <button type="button" class="btn-secondary remote-preset" data-preset="high" title="全彩 / 15fps / 3000kbps">高</button>
            </div>
            <div class="pm-pair">
              <label class="settings-field">
                <span>颜色方案</span>
                <select class="form-input remote-color">
                  <option value="0">彩色</option>
                  <option value="1">灰度</option>
                  <option value="2" selected>低色深</option>
                </select>
              </label>
            </div>
            <div class="pm-pair">
              <label class="settings-field">
                <span>FPS</span>
                <select class="form-input remote-fps">
                  <option value="5" selected>5</option><option value="10">10</option>
                  <option value="15">15</option><option value="20">20</option><option value="30">30</option>
                </select>
              </label>
              <label class="settings-field">
                <span>码率（kbps）</span>
                <input class="form-input remote-bitrate" type="number" min="96" max="20000" value="96" />
              </label>
            </div>
            <p class="pm-warn remote-warn" hidden></p>
            <div class="modal-footer">
              <button type="button" class="btn-secondary remote-config-cancel">取消</button>
              <button type="submit" class="btn-primary remote-config-start">开始远控</button>
            </div>
          </form>
        </div>
      </div>
      <div class="sat-hole-progress-overlay modal-overlay remote-hole-overlay remote-progress-overlay" hidden>
        <div class="modal satellite-dialog sat-hole-progress-dialog remote-hole-dialog" role="dialog" aria-labelledby="remote-progress-title">
          <header class="modal-header sm-modal-header">
            <div class="modal-header-text">
              <h2 id="remote-progress-title">打洞进度</h2>
              <p class="sat-hole-phase remote-hole-phase">准备中…</p>
            </div>
            <div class="sm-header-actions">
              <button type="button" class="modal-close remote-progress-close" aria-label="关闭">${ICONS.close}</button>
            </div>
          </header>
          <div class="modal-body satellite-body">
            <p class="sat-hint remote-progress-target"></p>
            <div class="sat-hole-steps remote-hole-steps">
              <div class="sat-hole-step remote-hole-transport-step" data-step="target">1 · 目标端准备</div>
              <div class="sat-hole-step remote-hole-transport-step" data-step="source">2 · 源端准备</div>
              <div class="sat-hole-step remote-hole-transport-step" data-step="punch">3 · 打洞</div>
              <div class="sat-hole-step remote-hole-transport-step" data-step="verify">4 · 验证</div>
              <div class="sat-hole-step" data-step="agent">5 · 启动 remote-agent 并验证</div>
            </div>
            <div class="remote-direct-steps hidden">
              <div class="sat-hole-step remote-direct-step" data-direct-step="map">1 · 映射</div>
              <div class="sat-hole-step remote-direct-step" data-direct-step="verify">2 · 验证</div>
              <div class="sat-hole-step remote-direct-step" data-direct-step="agent">3 · 启动 remote-agent 并验证</div>
            </div>
            <div class="sat-hole-dl sat-hole-dl-target remote-hole-dl" hidden>
              <div class="sat-hole-dl-head"><strong>目标端 cloudflared</strong><span class="sat-hole-dl-status remote-hole-dl-status"></span></div>
              <div class="sat-hole-bar"><span></span></div>
              <textarea class="sat-hole-cmd remote-hole-cmd-target" rows="2" readonly></textarea>
              <div class="sat-hole-dl-actions">
                <button type="button" class="btn-primary remote-hole-dl-target">下载 cloudflared</button>
                <button type="button" class="btn-secondary remote-hole-copy-target">复制命令</button>
              </div>
            </div>
            <div class="sat-hole-dl sat-hole-dl-source remote-hole-dl" hidden>
              <div class="sat-hole-dl-head"><strong>源端 cloudflared</strong><span class="sat-hole-dl-status remote-hole-dl-status"></span></div>
              <div class="sat-hole-bar"><span></span></div>
              <textarea class="sat-hole-cmd remote-hole-cmd-source" rows="2" readonly></textarea>
              <div class="sat-hole-dl-actions">
                <button type="button" class="btn-primary remote-hole-dl-source">下载 cloudflared</button>
                <button type="button" class="btn-secondary remote-hole-copy-source">复制命令</button>
              </div>
            </div>
            <pre class="sat-hole-logs remote-hole-logs"></pre>
            <div class="sat-hole-success remote-hole-success" hidden>
              <p>打洞已连通：<code class="remote-hole-hostname"></code></p>
            </div>
            <p class="sat-hole-error remote-hole-error" hidden></p>
            <div class="modal-footer">
              <button type="button" class="btn-secondary remote-progress-cancel">取消启动</button>
              <button type="button" class="btn-primary remote-progress-open" hidden>打开远控</button>
            </div>
          </div>
        </div>
      </div>
      <div class="sm-toast remote-toast" hidden></div>
      `,
    );
    this.overlay = root.querySelector('.remote-overlay')!;
    this.configOverlay = root.querySelector('.remote-config-overlay')!;
    this.progressOverlay = root.querySelector('.remote-progress-overlay')!;
    this.listEl = root.querySelector('.remote-targets')!;
    this.toastEl = root.querySelector('.remote-toast')!;

    root.querySelector('.remote-close')?.addEventListener('click', () => this.close());
    root.querySelector('.remote-refresh')?.addEventListener('click', () => void this.refreshTargets());
    root.querySelector('.remote-config-close')?.addEventListener('click', () => this.closeConfig());
    root.querySelector('.remote-config-cancel')?.addEventListener('click', () => this.closeConfig());
    root.querySelector('.remote-config-form')?.addEventListener('submit', (ev) => {
      ev.preventDefault();
      void this.startRemote();
    });
    root.querySelectorAll<HTMLButtonElement>('.remote-preset').forEach((btn) => {
      btn.addEventListener('click', () => {
        const key = btn.dataset.preset;
        if (key === 'low') this.applyPreset(1, 5, 96, btn);
        else if (key === 'medium') this.applyPreset(2, 10, 512, btn);
        else if (key === 'high') this.applyPreset(0, 15, 3000, btn);
      });
    });
    bindBackdropDismiss(this.overlay, () => this.close());
    bindBackdropDismiss(this.configOverlay, () => this.closeConfig());
    root.querySelector('.remote-progress-close')?.addEventListener('click', () => this.closeProgress());
    root.querySelector('.remote-progress-cancel')?.addEventListener('click', () => void this.cancelProgress());
    root.querySelector('.remote-progress-open')?.addEventListener('click', () => {
      if (this.progressUrl) window.open(this.progressUrl, '_blank', 'noopener');
    });
    root.querySelector('.remote-hole-dl-target')?.addEventListener('click', () => void this.downloadHolePart('target'));
    root.querySelector('.remote-hole-dl-source')?.addEventListener('click', () => void this.downloadHolePart('source'));
    root.querySelector('.remote-hole-copy-target')?.addEventListener('click', () => void this.copyHoleCommand('target'));
    root.querySelector('.remote-hole-copy-source')?.addEventListener('click', () => void this.copyHoleCommand('source'));
    this.listEl.addEventListener('click', (ev) => {
      const btn = (ev.target as HTMLElement).closest<HTMLButtonElement>('button[data-remote-target]');
      if (!btn) return;
      const idx = Number(btn.dataset.remoteTarget);
      const t = this.targets[idx];
      if (t) void this.chooseTarget(t);
    });
    root.querySelector('.remote-sessions')?.addEventListener('change', (ev) => {
      const cb = (ev.target as HTMLElement).closest<HTMLInputElement>('input[data-session-access]');
      if (!cb) return;
      void this.setExternalAccess(cb.dataset.sessionAccess ?? '', cb.checked);
    });
    root.querySelector('.remote-sessions')?.addEventListener('click', (ev) => {
      const btn = (ev.target as HTMLElement).closest<HTMLButtonElement>('button[data-session-action]');
      if (!btn) return;
      const id = btn.dataset.sessionId ?? '';
      const s = this.sessions.find((x) => x.id === id);
      if (!s) return;
      if (btn.dataset.sessionAction === 'open' && s.url) window.open(this.viewerUrl(s.url), '_blank', 'noopener');
      else if (btn.dataset.sessionAction === 'copy' && s.url) void this.copySessionLink(s);
      else if (btn.dataset.sessionAction === 'stop') void this.stopSession(s);
    });
  }

  open(): void {
    this.overlay.hidden = false;
    void this.refreshTargets();
    if (!this.refreshTimer) {
      this.refreshTimer = setInterval(() => void this.refreshTargets(), 3000);
    }
  }

  close(): void {
    this.overlay.hidden = true;
    if (this.refreshTimer) {
      clearInterval(this.refreshTimer);
      this.refreshTimer = null;
    }
    this.closeConfig();
  }

  private closeConfig(): void {
    this.configOverlay.hidden = true;
    this.selected = null;
  }

  private showToast(message: string, danger = false): void {
    this.toastEl.textContent = message;
    this.toastEl.classList.toggle('sm-toast-error', danger);
    this.toastEl.hidden = false;
    if (this.toastTimer) clearTimeout(this.toastTimer);
    this.toastTimer = setTimeout(() => { this.toastEl.hidden = true; }, 3600);
  }

  private async refreshTargets(): Promise<void> {
    try {
      const res = await remoteControlApi.targets();
      this.targets = res.targets;
      this.sessions = res.sessions;
      this.render();
    } catch (e) {
      this.showToast(e instanceof Error ? e.message : '加载失败', true);
    }
  }

  private render(): void {
    this.listEl.innerHTML = this.targets
      .map((t, i) => `<button type="button" class="remote-target" data-remote-target="${i}" ${t.online ? '' : 'disabled'}>
        <span class="remote-target-name">${escapeHtml(t.name)}</span>
        <span class="remote-target-meta">${escapeHtml(t.kind === 'local' ? '本机' : `${t.os}/${t.arch}`)} · ${t.online ? '在线' : '离线'}</span>
      </button>`)
      .join('');
    const sessionsEl = this.overlay.querySelector<HTMLElement>('.remote-sessions');
    if (!sessionsEl) return;
    sessionsEl.innerHTML = this.sessions.length === 0
      ? ''
      : `<h3 class="remote-section-title">当前远控</h3>` +
        this.sessions.map((s) => `<div class="remote-session">
          <span>${escapeHtml(s.targetName)} · ${s.mode === 'cloudflared' ? '打洞' : '映射'} · ${s.clients ?? 0} 个客户端</span>
          <span class="remote-session-status">${s.status === 'running' ? '运行中' : s.status === 'error' ? escapeHtml(s.error ?? '失败') : '启动中'}</span>
          <label class="remote-session-access" title="允许不登录 browser-terminal 直接打开此远控页面">
            <input type="checkbox" data-session-access="${escapeHtml(s.id)}" ${s.externalAccess ? 'checked' : ''} /> 外部访问
          </label>
          ${s.externalAccess && s.url && s.status === 'running' ? `<button type="button" class="btn-secondary" data-session-action="copy" data-session-id="${escapeHtml(s.id)}">复制链接</button>` : ''}
          ${s.url && s.status === 'running' ? `<button type="button" class="btn-secondary" data-session-action="open" data-session-id="${escapeHtml(s.id)}">打开</button>` : ''}
          <button type="button" class="btn-secondary" data-session-action="stop" data-session-id="${escapeHtml(s.id)}">停止</button>
        </div>`).join('');
  }

  private async chooseTarget(target: RemoteTarget): Promise<void> {
    if (!target.online) return;
    try {
      this.showToast('正在检测目标图形界面…');
      const ref = targetRef(target);
      const check = await remoteControlApi.checkGraphics(ref);
      this.selected = target;
      this.openConfig(target, check.info);
    } catch (e) {
      this.showToast(e instanceof Error ? e.message : '目标没有可用图形界面', true);
    }
  }

  private openConfig(target: RemoteTarget, info?: RemoteCheckInfo): void {
    this.configOverlay.hidden = false;
    const title = this.configOverlay.querySelector<HTMLElement>('.remote-config-target');
    if (title) title.textContent = target.name;
    const modeField = this.configOverlay.querySelector<HTMLElement>('.remote-mode-field');
    const mode = this.configOverlay.querySelector<HTMLSelectElement>('.remote-mode');
    if (mode) mode.disabled = target.kind === 'local';
    if (modeField) modeField.hidden = target.kind === 'local';
    this.renderDisplayOptions(info);
    this.configOverlay.querySelector<HTMLElement>('.remote-warn')!.hidden = true;
  }

  /** 列出探测到的所有 X11 显示（老版本 agent 只返回单个 display 时也兼容显示一项）。 */
  private renderDisplayOptions(info?: RemoteCheckInfo): void {
    const field = this.configOverlay.querySelector<HTMLElement>('.remote-display-field');
    const select = this.configOverlay.querySelector<HTMLSelectElement>('.remote-display');
    if (!field || !select) return;
    const list: Array<{ name: string; width: number; height: number }> = Array.isArray(info?.displays)
      ? info.displays.filter((d) => d && typeof d.name === 'string' && d.name.startsWith(':'))
      : [];
    if (list.length === 0 && typeof info?.display === 'string' && info.display.startsWith(':')) {
      list.push({ name: info.display, width: Number(info.width) || 0, height: Number(info.height) || 0 });
    }
    if (list.length === 0) {
      field.hidden = true;
      select.innerHTML = '';
      return;
    }
    field.hidden = false;
    select.innerHTML = list.map((d) => {
      const size = d.width > 0 && d.height > 0 ? ` · ${d.width}×${d.height}` : '';
      return `<option value="${escapeHtml(d.name)}">${escapeHtml(d.name)}${size}</option>`;
    }).join('');
    const current = typeof info?.display === 'string' ? info.display : '';
    if (current && list.some((d) => d.name === current)) select.value = current;
  }

  private applyPreset(colorMode: number, fps: number, bitrate: number, button: HTMLButtonElement): void {
    const color = this.configOverlay.querySelector<HTMLSelectElement>('.remote-color');
    const fpsEl = this.configOverlay.querySelector<HTMLSelectElement>('.remote-fps');
    const bitrateEl = this.configOverlay.querySelector<HTMLInputElement>('.remote-bitrate');
    if (color) color.value = String(colorMode);
    if (fpsEl) fpsEl.value = String(fps);
    if (bitrateEl) bitrateEl.value = String(bitrate);
    this.configOverlay.querySelectorAll('.remote-preset').forEach((el) => el.classList.remove('is-active'));
    button.classList.add('is-active');
  }

  private async startRemote(): Promise<void> {
    const target = this.selected;
    if (!target) return;
    const q = this.configOverlay.querySelector.bind(this.configOverlay);
    const profile: RemoteProfile = {
      width: 0,
      height: 0,
      fps: Number((q('.remote-fps') as HTMLSelectElement).value) || 5,
      bitrate: Math.max(96, Number((q('.remote-bitrate') as HTMLInputElement).value) || 96),
      colorMode: (() => { const v = Number((q('.remote-color') as HTMLSelectElement).value); return Number.isFinite(v) ? v : 2; })(),
      brightness: 50,
      contrast: 50,
      saturation: 50,
    };
    const mode = target.kind === 'local' ? 'direct' : ((q('.remote-mode') as HTMLSelectElement).value === 'cloudflared' ? 'cloudflared' : 'direct');
    const displayField = q('.remote-display-field') as HTMLElement | null;
    const displayEl = q('.remote-display') as HTMLSelectElement | null;
    const display = displayField && !displayField.hidden && displayEl && displayEl.value ? displayEl.value : undefined;
    const startBtn = q('.remote-config-start') as HTMLButtonElement;
    startBtn.disabled = true;
    startBtn.textContent = '启动中…';
    try {
      const started = await remoteControlApi.start({ target: targetRef(target), mode, profile, display });
      this.progressUrl = null;
      this.closeConfig();
      this.showProgress(started.session, target.name);
      void this.pollProgress(started.session.id);
      await this.refreshTargets();
    } catch (e) {
      const warn = q('.remote-warn') as HTMLElement;
      warn.textContent = e instanceof Error ? e.message : '启动失败';
      warn.hidden = false;
      this.showToast(warn.textContent, true);
    } finally {
      startBtn.disabled = false;
      startBtn.textContent = '开始远控';
    }
  }

  private viewerUrl(raw: string): string {
    const url = new URL(raw, document.baseURI);
    try {
      const bg = getComputedStyle(document.documentElement).getPropertyValue('--theme-bg').trim();
      if (/^#[0-9a-f]{6}$/i.test(bg)) url.searchParams.set('bg', bg.slice(1));
    } catch { /* ignore */ }
    return url.toString();
  }

  private showProgress(session: RemoteSession, targetName: string): void {
    this.progressSessionId = session.id;
    this.progressSession = session;
    this.progressOverlay.hidden = false;
    const title = this.progressOverlay.querySelector<HTMLElement>('#remote-progress-title');
    if (title) title.textContent = session.mode === 'cloudflared' ? '打洞进度' : '端口映射进度';
    const targetEl = this.progressOverlay.querySelector<HTMLElement>('.remote-progress-target');
    if (targetEl) targetEl.textContent = targetName;
    const open = this.progressOverlay.querySelector<HTMLButtonElement>('.remote-progress-open');
    if (open) open.hidden = true;
    const cancel = this.progressOverlay.querySelector<HTMLButtonElement>('.remote-progress-cancel');
    if (cancel) cancel.textContent = session.mode === 'cloudflared' ? '取消打洞' : '取消启动';
    this.updateProgress(session);
  }

  private updateProgress(session: RemoteSession): void {
    this.progressSession = session;
    const root = this.progressOverlay;
    const phase = root.querySelector<HTMLElement>('.remote-hole-phase');
    const logs = root.querySelector<HTMLElement>('.remote-hole-logs');
    const err = root.querySelector<HTMLElement>('.remote-hole-error');
    const success = root.querySelector<HTMLElement>('.remote-hole-success');
    const hostname = root.querySelector<HTMLElement>('.remote-hole-hostname');
    if (!phase || !logs || !err) return;
    const hole = session.hole;
    const isHole = session.mode === 'cloudflared';
    const holeSteps = root.querySelector<HTMLElement>('.remote-hole-steps');
    const directSteps = root.querySelector<HTMLElement>('.remote-direct-steps');
    if (holeSteps) holeSteps.classList.toggle('hidden', !isHole);
    if (directSteps) directSteps.classList.toggle('hidden', isHole);
    const order = ['target', 'source', 'punch', 'verify', 'agent'] as const;
    let active = isHole ? 0 : 4;
    if (isHole && hole) {
      const holeOrder = ['target', 'source', 'punch', 'verify'] as const;
      const idx = hole.step === 'done' ? 4 : holeOrder.indexOf(hole.step);
      active = Math.max(0, idx);
      if (hole.step === 'done' || session.stage === 'agent' || session.stage === 'relay') active = 4;
    }
    if (session.status === 'running') active = 5;
    if (session.status === 'error') active = Math.min(active, 4);
    for (const el of root.querySelectorAll<HTMLElement>('.remote-hole-steps .sat-hole-step')) {
      const idx = order.indexOf(el.dataset.step as (typeof order)[number]);
      const transportStep = idx < 4;
      if (transportStep) el.hidden = !isHole;
      el.classList.toggle('is-done', idx < active);
      el.classList.toggle('is-active', idx === active && session.status !== 'running');
      el.classList.toggle('is-error', idx === active && session.status === 'error');
    }
    const directOrder = ['map', 'verify', 'agent'] as const;
    let directActive = 0;
    if (session.stage === 'verify') directActive = 1;
    else if (session.stage === 'agent' || session.stage === 'relay') directActive = 2;
    else if (session.stage === 'running') directActive = 3;
    else if (session.stage === 'error') directActive = -1;
    for (const el of root.querySelectorAll<HTMLElement>('.remote-direct-step')) {
      const idx = directOrder.indexOf(el.dataset.directStep as (typeof directOrder)[number]);
      el.classList.toggle('is-done', directActive > idx);
      el.classList.toggle('is-active', directActive === idx && session.status !== 'error' && session.status !== 'running');
      el.classList.toggle('is-error', directActive === idx && session.status === 'error');
    }
    if (isHole && hole) {
      const phaseText = hole.phase === 'running' ? '运行中'
        : hole.phase === 'error' ? '失败'
          : hole.phase === 'stopped' ? '已停止'
            : '准备中';
      if (hole.step === 'done' && session.stage !== 'running') {
        phase.textContent = '打洞已连通，正在启动 remote-agent 并验证…';
      } else {
        phase.textContent = `${phaseText}${hole.error ? `：${hole.error}` : ''}`;
      }
      const targetBlock = root.querySelector<HTMLElement>('.sat-hole-dl-target');
      const sourceBlock = root.querySelector<HTMLElement>('.sat-hole-dl-source');
      const viewed = hole.step === 'done' ? 'agent' : hole.step;
      if (targetBlock) targetBlock.hidden = viewed !== 'target';
      if (sourceBlock) sourceBlock.hidden = viewed !== 'source';
      this.updateDownload('.sat-hole-dl-target', hole.target_download);
      this.updateDownload('.sat-hole-dl-source', hole.source_download);
      const targetBtn = root.querySelector<HTMLButtonElement>('.remote-hole-dl-target');
      const sourceBtn = root.querySelector<HTMLButtonElement>('.remote-hole-dl-source');
      if (targetBtn) {
        targetBtn.disabled = hole.target_ready || hole.phase === 'downloading' || hole.step !== 'target';
        targetBtn.textContent = hole.target_ready ? '已安装' : hole.step === 'target' ? '下载 cloudflared' : '已完成';
      }
      if (sourceBtn) {
        sourceBtn.disabled = hole.source_ready || hole.phase === 'downloading' || hole.step !== 'source';
        sourceBtn.textContent = hole.source_ready ? '已安装' : hole.step === 'source' ? '下载 cloudflared' : '已完成';
      }
      const targetCmd = root.querySelector<HTMLTextAreaElement>('.remote-hole-cmd-target');
      const sourceCmd = root.querySelector<HTMLTextAreaElement>('.remote-hole-cmd-source');
      if (targetCmd) targetCmd.value = hole.target_command || '';
      if (sourceCmd) sourceCmd.value = hole.source_command || '';
      logs.hidden = hole.step === 'target' || hole.step === 'source';
      logs.classList.toggle('hidden', logs.hidden);
      logs.textContent = (hole.logs ?? []).join('\n');
      if (success) success.hidden = hole.phase !== 'running';
      if (hostname) hostname.textContent = hole.hostname ?? '—';
    } else {
      if (session.status === 'error') phase.textContent = `启动失败${session.error ? `：${session.error}` : ''}`;
      else if (session.stage === 'checking') phase.textContent = '正在检查图形界面…';
      else if (session.stage === 'mapping' || session.stage === 'transport') phase.textContent = '正在创建临时映射…';
      else if (session.stage === 'verify') phase.textContent = '正在验证临时映射…';
      else if (session.stage === 'agent') phase.textContent = '正在启动 remote-agent 并验证…';
      else if (session.stage === 'relay') phase.textContent = '正在启动中继…';
      else if (session.stage === 'running') phase.textContent = '完成';
      else phase.textContent = '正在启动远程控制…';
      for (const el of root.querySelectorAll<HTMLElement>('.remote-hole-dl')) el.hidden = true;
      logs.hidden = true;
      logs.classList.add('hidden');
      logs.textContent = '';
      if (success) success.hidden = true;
    }
    if (session.status === 'error') {
      phase.textContent = `启动失败${session.error ? `：${session.error}` : ''}`;
    }
    if (session.error) {
      err.textContent = session.error;
      err.hidden = false;
    } else {
      err.hidden = true;
    }
  }

  private updateDownload(prefix: string, dl: { status: string; downloaded: number; total: number; percent: number; error: string | null }): void {
    const root = this.progressOverlay;
    const status = root.querySelector<HTMLElement>(`${prefix} .remote-hole-dl-status`);
    const bar = root.querySelector<HTMLElement>(`${prefix} .sat-hole-bar span`);
    const label = dl.status === 'done' || dl.status === 'exists' ? '完成'
      : dl.status === 'downloading' ? `${Math.round(dl.percent)}%`
        : dl.status === 'error' ? '失败' : '等待';
    if (status) {
      status.textContent = dl.total > 0 ? `${label}（${formatBytes(dl.downloaded)} / ${formatBytes(dl.total)}）` : label;
      status.classList.toggle('is-error', dl.status === 'error');
    }
    if (bar) bar.style.width = `${Math.max(0, Math.min(100, dl.percent))}%`;
  }

  private async downloadHolePart(side: 'target' | 'source'): Promise<void> {
    const hole = this.progressSession?.hole;
    if (!hole?.mapping_id) return;
    const command = this.progressOverlay.querySelector<HTMLTextAreaElement>(
      side === 'target' ? '.remote-hole-cmd-target' : '.remote-hole-cmd-source',
    )?.value ?? '';
    try {
      await portMappingApi.downloadHole(hole.mapping_id, side, command);
      await portMappingApi.toggle(hole.mapping_id, true).catch(() => undefined);
      await this.pollProgress(this.progressSessionId);
    } catch (e) {
      this.showToast(e instanceof Error ? e.message : '安装失败', true);
    }
  }

  private async copyHoleCommand(side: 'target' | 'source'): Promise<void> {
    const command = this.progressOverlay.querySelector<HTMLTextAreaElement>(
      side === 'target' ? '.remote-hole-cmd-target' : '.remote-hole-cmd-source',
    )?.value ?? '';
    if (!command) return;
    try {
      await navigator.clipboard.writeText(command);
      this.showToast('安装命令已复制');
    } catch {
      const ta = document.createElement('textarea');
      ta.value = command;
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      ta.remove();
      this.showToast('安装命令已复制');
    }
  }

  private async pollProgress(id: string): Promise<void> {
    if (this.progressSessionId !== id) return;
    if (this.progressTimer) { clearTimeout(this.progressTimer); this.progressTimer = null; }
    try {
      const res = await remoteControlApi.session(id);
      const s = res.session;
      if (this.progressSessionId !== id) return;
      this.updateProgress(s);
      if (s.status === 'running' && s.url) {
        const url = this.viewerUrl(s.url);
        this.progressUrl = url;
        const phase = this.progressOverlay.querySelector<HTMLElement>('.remote-hole-phase');
        if (phase) phase.textContent = '远控已就绪';
        const open = this.progressOverlay.querySelector<HTMLButtonElement>('.remote-progress-open');
        if (open) open.hidden = false;
        // Do not create an empty tab before the session is ready. Try to open the real viewer only
        // now; if the browser blocks a popup opened from this async callback, the overlay keeps the
        // "打开远控" button as the fallback.
        let viewer: Window | null = null;
        try { viewer = window.open(url, '_blank'); } catch { viewer = null; }
        if (viewer) {
          try { viewer.opener = null; } catch { /* ignore */ }
          this.closeProgress();
        }
        await this.refreshTargets();
        return;
      }
      if (s.status === 'error' || s.status === 'stopped') {
        await this.refreshTargets();
        return;
      }
      this.progressTimer = setTimeout(() => void this.pollProgress(id), 500);
    } catch (e) {
      const err = this.progressOverlay.querySelector<HTMLElement>('.remote-hole-error');
      if (err) { err.textContent = e instanceof Error ? e.message : '查询启动状态失败'; err.hidden = false; }
      this.progressTimer = setTimeout(() => void this.pollProgress(id), 1000);
    }
  }

  private closeProgress(): void {
    if (this.progressTimer) { clearTimeout(this.progressTimer); this.progressTimer = null; }
    this.progressSessionId = '';
    this.progressSession = null;
    this.progressOverlay.hidden = true;
    this.progressUrl = null;
  }

  private async cancelProgress(): Promise<void> {
    const id = this.progressSessionId;
    if (id) {
      try { await remoteControlApi.stop(id); } catch { /* ignore */ }
    }
    this.closeProgress();
    await this.refreshTargets();
  }

  private async setExternalAccess(id: string, enabled: boolean): Promise<void> {
    if (!id) return;
    try {
      const res = await remoteControlApi.setExternalAccess(id, enabled);
      const local = this.sessions.find((x) => x.id === id);
      if (local) local.externalAccess = res.session.externalAccess;
      this.render();
      this.showToast(enabled ? '已允许外部访问' : '已关闭外部访问');
    } catch (e) {
      this.showToast(e instanceof Error ? e.message : '设置失败', true);
      await this.refreshTargets();
    }
  }

  private async copySessionLink(session: RemoteSession): Promise<void> {
    if (!session.url) return;
    const link = this.viewerUrl(session.url);
    try {
      await navigator.clipboard.writeText(link);
      this.showToast('远控链接已复制');
    } catch {
      const ta = document.createElement('textarea');
      ta.value = link;
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      ta.remove();
      this.showToast('远控链接已复制');
    }
  }

  private async stopSession(session: RemoteSession): Promise<void> {
    try {
      await remoteControlApi.stop(session.id);
      await this.refreshTargets();
      this.showToast('远控已停止');
    } catch (e) {
      this.showToast(e instanceof Error ? e.message : '停止失败', true);
    }
  }
}
