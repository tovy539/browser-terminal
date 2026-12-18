import { ICONS } from './icons';
import { bindBackdropDismiss } from './modal-backdrop';
import { confirmAction, promptAction } from './confirm-dialog';
import {
  beaconHoleApi,
  type BeaconHole,
  type HoleDownload,
} from './beacon-hole-api';
import {
  satelliteApi,
  type BuildTarget,
  type SatelliteInfo,
  type SatelliteLatency,
  type SatelliteInvite,
  type SatelliteSpeed,
  type SatelliteState,
} from './satellite-api';

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

function formatRate(bps: number): string {
  if (!Number.isFinite(bps) || bps <= 0) return '0 B/s';
  const mbps = (bps * 8) / 1e6;
  if (bps < 1024) return `${Math.round(bps)} B/s`;
  if (bps < 1024 * 1024) return `${(bps / 1024).toFixed(1)} KB/s (${mbps.toFixed(2)} Mbps)`;
  return `${(bps / 1024 / 1024).toFixed(2)} MB/s (${mbps.toFixed(1)} Mbps)`;
}

function formatDuration(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s} 秒`;
  return `${Math.floor(s / 60)} 分 ${s % 60} 秒`;
}

function formatTime(iso: string | null): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleString('zh-CN', { hour12: false });
}

function osLabel(os: string): string {
  return os === 'windows' ? 'Windows' : os === 'linux' ? 'Linux' : os;
}

function archLabel(arch: string): string {
  return arch === 'amd64' ? 'x86_64' : arch === 'arm64' ? 'ARM64' : arch === 'armv7' ? 'ARMv7' : arch;
}

export class SatelliteUi {
  private overlay: HTMLElement;
  private detailOverlay: HTMLElement;
  private listEl: HTMLElement;
  private inviteOverlay: HTMLElement;
  private inviteListEl: HTMLElement;
  private inviteNameEl: HTMLInputElement;
  private inviteHoursEl: HTMLInputElement;
  private invites: SatelliteInvite[] = [];
  private inviteCreatedFor = '';
  private osSelect: HTMLSelectElement;
  private archSelect: HTMLSelectElement;
  private copyUrlBtn: HTMLButtonElement;
  private toastEl: HTMLElement;
  private detailTitleEl: HTMLElement;
  private detailMetaEl: HTMLElement;
  private updateNoteEl: HTMLElement;
  private updateDetailBtn: HTMLButtonElement;
  private speedDownBtn: HTMLButtonElement;
  private speedUpBtn: HTMLButtonElement;
  private speedStopBtn: HTMLButtonElement;
  private speedStatEl: HTMLElement;

  private state: SatelliteState | null = null;
  private current: SatelliteInfo | null = null;
  private refreshTimer: ReturnType<typeof setInterval> | null = null;
  private speedPollTimer: ReturnType<typeof setInterval> | null = null;
  private speed: SatelliteSpeed | null = null;
  private latencyBtn: HTMLButtonElement;
  private latStatEl: HTMLElement;
  private latencyRunning = false;
  private latencyError: string | null = null;
  private latencies = new Map<string, SatelliteLatency>();
  private holeFormOverlay: HTMLElement;
  private holeProgressOverlay: HTMLElement;
  private holeFormTitleEl: HTMLElement;
  private holeFormSubmitEl: HTMLButtonElement;
  private holeFormWarnEl: HTMLElement;
  private holeSourceEl: HTMLSelectElement;
  private holeTargetEl: HTMLSelectElement;
  private detailHoleListEl: HTMLElement;
  private holeFormEl: HTMLFormElement;
  private holeNameEl: HTMLInputElement;
  private holeBindEl: HTMLSelectElement;
  private holePortEl: HTMLInputElement;
  private holeTargetAddrEl: HTMLInputElement;
  private holeTargetPortEl: HTMLInputElement;
  private holePhaseEl: HTMLElement;
  private holeLogsEl: HTMLElement;
  private holeSuccessEl: HTMLElement;
  private holeErrorEl: HTMLElement;
  private holeHostnameEl: HTMLElement;
  private holes: BeaconHole[] = [];
  private activeHoleId: string | null = null;
  private activeHole: BeaconHole | null = null;
  private holeViewedStep: 'server' | 'beacon' | 'punch' | 'verify' | null = null;
  private holeServerCmdEdited: string | null = null;
  private holeBeaconCmdEdited: string | null = null;
  private holeEditId: string | null = null;
  private holePollTimer: ReturnType<typeof setInterval> | null = null;
  private lastHolesFp = '';
  private lastFp = '';
  /** 构建产物列表指纹：没变就不重建 OS/架构下拉，避免把用户的选择重置掉 */
  private lastTargetsFp = '';
  private toastTimer: ReturnType<typeof setTimeout> | null = null;
  private busy = false;

  constructor(root: HTMLElement) {
    root.insertAdjacentHTML(
      'beforeend',
      `
      <div class="satellite-overlay modal-overlay" hidden>
        <div class="modal satellite-dialog" role="dialog" aria-labelledby="satellite-title">
          <header class="modal-header sm-modal-header">
            <div class="modal-header-text">
              <h2 id="satellite-title">信标</h2>
            </div>
            <div class="sm-header-actions">
              <button type="button" class="btn-secondary sat-invite-open">邀请码</button>
              <button type="button" class="btn-secondary sat-refresh">刷新</button>
              <button type="button" class="modal-close satellite-close" aria-label="关闭">${ICONS.close}</button>
            </div>
          </header>
          <div class="modal-body satellite-body">
            <section class="sat-block">
              <h3>1 · 下载信标程序</h3>
              <div class="sat-download-row">
                <select class="sat-os form-input"></select>
                <select class="sat-arch form-input"></select>
                <button type="button" class="btn-secondary sat-copy-url">复制下载地址</button>
                <button type="button" class="btn-primary sat-download">下载</button>
              </div>
            </section>
            <section class="sat-block">
              <h3>2 · 已接入的信标</h3>
              <div class="sat-list"></div>
            </section>
          </div>
        </div>
      </div>
      <div class="satellite-invite-overlay modal-overlay" hidden>
        <div class="modal satellite-dialog sat-invite-dialog" role="dialog" aria-labelledby="sat-invite-title">
          <header class="modal-header sm-modal-header">
            <div class="modal-header-text">
              <h2 id="sat-invite-title">邀请码</h2>
            </div>
            <div class="sm-header-actions">
              <button type="button" class="modal-close sat-invite-close" aria-label="关闭">${ICONS.close}</button>
            </div>
          </header>
          <div class="modal-body satellite-body">
            <section class="sat-block">
              <h3>生成邀请码</h3>
              <form class="sat-invite-form">
                <div class="settings-row">
                  <label class="settings-field settings-field-grow">
                    <span>名称</span>
                    <input class="form-input sat-invite-name" type="text" maxlength="64" placeholder="例如：办公室笔记本" autocomplete="off" />
                  </label>
                  <label class="settings-field sat-invite-hours-field">
                    <span>有效时间（小时）</span>
                    <input class="form-input sat-invite-hours" type="number" min="1" max="2160" step="1" value="24" />
                  </label>
                  <button type="submit" class="btn-primary sat-invite-create">生成</button>
                </div>
              </form>
            </section>
            <section class="sat-block">
              <h3>未使用的邀请码</h3>
              <div class="sat-invite-list"></div>
            </section>
          </div>
        </div>
      </div>
      <div class="satellite-detail-overlay modal-overlay" hidden>
        <div class="modal satellite-dialog sat-detail-dialog" role="dialog" aria-labelledby="sat-detail-title">
          <header class="modal-header sm-modal-header">
            <div class="modal-header-text">
              <h2 id="sat-detail-title" class="sat-detail-title"></h2>
              <p class="sat-detail-meta"></p>
              <p class="sat-update-note" hidden></p>
            </div>
            <div class="sm-header-actions">
              <button type="button" class="btn-secondary sm-btn sat-rename-detail" title="改名" aria-label="改名">${ICONS.edit}</button>
              <button type="button" class="btn-secondary sm-btn-text sat-update-detail" hidden>更新程序</button>
              <button type="button" class="btn-secondary sm-btn-text sm-btn-danger sat-unbind-detail">解除绑定</button>
              <button type="button" class="modal-close sat-detail-close" aria-label="关闭">${ICONS.close}</button>
            </div>
          </header>
          <div class="modal-body satellite-body">
            <section class="sat-block sat-speed-block">
              <h3>测速</h3>
              <div class="sat-speed-row">
                <button type="button" class="btn-secondary sat-speed-down">服务端 → 信标</button>
                <button type="button" class="btn-secondary sat-speed-up">信标 → 服务端</button>
                <button type="button" class="btn-secondary sat-speed-lat">测响应</button>
                <button type="button" class="btn-secondary sat-speed-stop" hidden>停止测速</button>
              </div>
              <p class="sat-speed-stat">点上面的按钮开始测速，最长 60 秒；也可点「停止测速」提前结束。</p>
              <p class="sat-speed-stat sat-lat-stat">测一下到信标的往返延迟（ping 6 次取平均）。</p>
            </section>
            <section class="sat-block">
              <div class="sat-block-head">
                <h3>打洞</h3>
                <button type="button" class="btn-add-ssh sat-hole-open">+添加打洞</button>
              </div>
              <div class="sat-detail-holes sat-hole-list"></div>
            </section>
          </div>
        </div>
      </div>
      <div class="sm-toast sat-toast" hidden></div>
      <div class="sat-hole-form-overlay modal-overlay" hidden>
        <div class="modal sat-map-dialog sat-hole-form-dialog" role="dialog" aria-labelledby="sat-hole-form-title">
          <header class="modal-header sm-modal-header">
            <div class="modal-header-text">
              <h2 id="sat-hole-form-title" class="sat-hole-form-title">添加打洞</h2>
            </div>
            <div class="sm-header-actions">
              <button type="button" class="modal-close sat-hole-form-close" aria-label="关闭">${ICONS.close}</button>
            </div>
          </header>
          <form class="sat-map-form sat-hole-form modal-body">
            <label class="settings-field">
              <span>名称</span>
              <input class="sat-hole-name" type="text" maxlength="64" placeholder="如：家里 NAS 的 HDC" autocomplete="off" />
            </label>
            <div class="settings-field">
              <span>访问方向</span>
              <div class="pm-route">
                <span class="pm-route-label">访问 →</span>
                <select class="sat-hole-source" aria-label="源设备"></select>
                <span class="pm-route-label">→</span>
                <select class="sat-hole-target" aria-label="目标设备"></select>
              </div>
              <p class="pm-route-hint">第一个设备运行 cloudflared access 监听端口，第二个设备运行 cloudflared tunnel 连接目标服务。</p>
            </div>
            <div class="pm-pair">
              <label class="settings-field">
                <span>源端监听 IP</span>
                <select class="sat-hole-bind">
                  <option value="127.0.0.1">127.0.0.1</option>
                  <option value="0.0.0.0">0.0.0.0</option>
                </select>
              </label>
              <label class="settings-field">
                <span>源端端口</span>
                <input class="sat-hole-port" type="number" min="1" max="65535" step="1" placeholder="15003" required />
              </label>
            </div>
            <div class="pm-pair">
              <label class="settings-field">
                <span>目标地址</span>
                <input class="sat-hole-target-addr" type="text" maxlength="255" placeholder="127.0.0.1" value="127.0.0.1" required />
              </label>
              <label class="settings-field">
                <span>目标端口</span>
                <input class="sat-hole-target-port" type="number" min="1" max="65535" step="1" placeholder="15003" required />
              </label>
            </div>
            <p class="sat-hole-form-warn" hidden></p>
            <div class="modal-footer">
              <button type="button" class="btn-secondary sat-hole-form-cancel">取消</button>
              <button type="submit" class="btn-primary sat-hole-form-submit">添加打洞</button>
            </div>
          </form>
        </div>
      </div>
      <div class="sat-hole-progress-overlay modal-overlay" hidden>
        <div class="modal satellite-dialog sat-hole-progress-dialog" role="dialog" aria-labelledby="sat-hole-progress-title">
          <header class="modal-header sm-modal-header">
            <div class="modal-header-text">
              <h2 id="sat-hole-progress-title">打洞进度</h2>
              <p class="sat-hole-phase">准备中…</p>
            </div>
            <div class="sm-header-actions">
              <button type="button" class="modal-close sat-hole-progress-close" aria-label="关闭">${ICONS.close}</button>
            </div>
          </header>
          <div class="modal-body satellite-body">
            <div class="sat-hole-steps">
              <div class="sat-hole-step" data-step="server">1 · 服务端准备</div>
              <div class="sat-hole-step" data-step="beacon">2 · 信标端准备</div>
              <div class="sat-hole-step" data-step="punch">3 · 打洞</div>
              <div class="sat-hole-step" data-step="verify">4 · 验证</div>
            </div>
            <div class="sat-hole-dl sat-hole-dl-server">
              <div class="sat-hole-dl-head"><strong>服务端 cloudflared</strong><span class="sat-hole-dl-status">等待</span></div>
              <div class="sat-hole-bar"><span></span></div>
              <textarea class="sat-hole-cmd sat-hole-cmd-server" rows="3" spellcheck="false"></textarea>
              <div class="sat-hole-dl-actions">
                <button type="button" class="btn-primary sat-hole-dl-server-btn">下载 cloudflared</button>
                <button type="button" class="btn-secondary sat-hole-copy-server">复制命令</button>
              </div>
            </div>
            <div class="sat-hole-dl sat-hole-dl-beacon">
              <div class="sat-hole-dl-head"><strong>信标 cloudflared</strong><span class="sat-hole-dl-status">等待</span></div>
              <div class="sat-hole-bar"><span></span></div>
              <textarea class="sat-hole-cmd sat-hole-cmd-beacon" rows="3" spellcheck="false"></textarea>
              <div class="sat-hole-dl-actions">
                <button type="button" class="btn-primary sat-hole-dl-beacon-btn">下载 cloudflared</button>
                <button type="button" class="btn-secondary sat-hole-copy-beacon">复制命令</button>
              </div>
            </div>
            <pre class="sat-hole-logs"></pre>
            <div class="sat-hole-success" hidden>
              <p>打洞已连通：<code class="sat-hole-hostname"></code></p>
            </div>
            <p class="sat-hole-error" hidden></p>
          </div>
        </div>
      </div>
    `,
    );

    this.overlay = root.querySelector('.satellite-overlay')!;
    this.detailOverlay = root.querySelector('.satellite-detail-overlay')!;
    this.listEl = root.querySelector('.sat-list')!;
    this.inviteOverlay = root.querySelector('.satellite-invite-overlay')!;
    this.inviteListEl = root.querySelector('.sat-invite-list')!;
    this.inviteNameEl = root.querySelector('.sat-invite-name')!;
    this.inviteHoursEl = root.querySelector('.sat-invite-hours')!;
    this.osSelect = root.querySelector('.sat-os')!;
    this.archSelect = root.querySelector('.sat-arch')!;
    this.copyUrlBtn = root.querySelector('.sat-copy-url')!;
    this.toastEl = root.querySelector('.sat-toast')!;
    this.detailTitleEl = root.querySelector('.sat-detail-title')!;
    this.detailMetaEl = root.querySelector('.sat-detail-meta')!;
    this.updateNoteEl = root.querySelector('.sat-update-note')!;
    this.updateDetailBtn = root.querySelector('.sat-update-detail')!;
    this.speedDownBtn = root.querySelector('.sat-speed-down')!;
    this.speedUpBtn = root.querySelector('.sat-speed-up')!;
    this.speedStopBtn = root.querySelector('.sat-speed-stop')!;
    this.speedStatEl = root.querySelector('.sat-speed-stat')!;
    this.latencyBtn = root.querySelector('.sat-speed-lat')!;
    this.latStatEl = root.querySelector('.sat-lat-stat')!;
    this.holeFormOverlay = root.querySelector('.sat-hole-form-overlay')!;
    this.holeProgressOverlay = root.querySelector('.sat-hole-progress-overlay')!;
    this.holeFormTitleEl = root.querySelector('.sat-hole-form-title')!;
    this.holeFormSubmitEl = root.querySelector('.sat-hole-form-submit')! as HTMLButtonElement;
    this.holeFormWarnEl = root.querySelector('.sat-hole-form-warn')!;
    this.holeSourceEl = root.querySelector('.sat-hole-source')!;
    this.holeTargetEl = root.querySelector('.sat-hole-target')!;
    this.detailHoleListEl = root.querySelector('.sat-detail-holes')!;
    this.holeFormEl = root.querySelector('.sat-hole-form')! as HTMLFormElement;
    this.holeNameEl = root.querySelector('.sat-hole-name')!;
    this.holeBindEl = root.querySelector('.sat-hole-bind')!;
    this.holePortEl = root.querySelector('.sat-hole-port')!;
    this.holeTargetAddrEl = root.querySelector('.sat-hole-target-addr')!;
    this.holeTargetPortEl = root.querySelector('.sat-hole-target-port')!;
    this.holePhaseEl = root.querySelector('.sat-hole-phase')!;
    this.holeLogsEl = root.querySelector('.sat-hole-logs')!;
    this.holeSuccessEl = root.querySelector('.sat-hole-success')!;
    this.holeErrorEl = root.querySelector('.sat-hole-error')!;
    this.holeHostnameEl = root.querySelector('.sat-hole-hostname')!;

    root.querySelector('.satellite-close')?.addEventListener('click', () => this.close());
    root.querySelector('.sat-detail-close')?.addEventListener('click', () => this.backToList());
    root.querySelector('.sat-rename-detail')?.addEventListener('click', () => void this.renameCurrent());
    this.updateDetailBtn.addEventListener('click', () => {
      const id = this.current?.id;
      if (id) void this.updateSatellite(id);
    });
    root.querySelector('.sat-unbind-detail')?.addEventListener('click', () => {
      const sat = this.current;
      if (!sat) return;
      void this.unbindSatellite(sat.id, this.state?.satellites ?? []);
    });
    root.querySelector('.sat-refresh')?.addEventListener('click', () => void this.refresh());
    root.querySelector('.sat-invite-open')?.addEventListener('click', () => this.openInvites());
    root.querySelector('.sat-invite-close')?.addEventListener('click', () => this.closeInvites());
    bindBackdropDismiss(this.inviteOverlay, () => this.closeInvites());
    root.querySelector('.sat-invite-form')?.addEventListener('submit', (ev) => {
      ev.preventDefault();
      void this.createInvite();
    });
    bindBackdropDismiss(this.overlay, () => this.close());
    bindBackdropDismiss(this.detailOverlay, () => this.backToList());

    this.osSelect.addEventListener('change', () => this.renderArch());
    this.archSelect.addEventListener('change', () => {})
    root.querySelector('.sat-download')?.addEventListener('click', () => this.download());
    this.copyUrlBtn.addEventListener('click', () => this.copyDownloadUrl());

    this.speedDownBtn.addEventListener('click', () => void this.startSpeed('down'));
    this.speedUpBtn.addEventListener('click', () => void this.startSpeed('up'));
    this.speedStopBtn.addEventListener('click', () => void this.stopSpeed());
    this.latencyBtn.addEventListener('click', () => void this.measureLatency());
    root.querySelector('.sat-hole-open')?.addEventListener('click', () => this.openHoleForm());
    root.querySelector('.sat-hole-form-close')?.addEventListener('click', () => this.closeHoleForm());
    root.querySelector('.sat-hole-form-cancel')?.addEventListener('click', () => this.closeHoleForm());
    bindBackdropDismiss(this.holeFormOverlay, () => this.closeHoleForm());
    this.holeSourceEl.addEventListener('change', () => this.syncHoleRoles('source'));
    this.holeTargetEl.addEventListener('change', () => this.syncHoleRoles('target'));
    this.holeFormEl.addEventListener('submit', (ev) => {
      ev.preventDefault();
      void this.submitHoleForm();
    });
    root.querySelector('.sat-hole-progress-close')?.addEventListener('click', () => this.closeHoleProgress());
    bindBackdropDismiss(this.holeProgressOverlay, () => this.closeHoleProgress());
    root.querySelector<HTMLTextAreaElement>('.sat-hole-cmd-server')?.addEventListener('input', (ev) => {
      this.holeServerCmdEdited = (ev.currentTarget as HTMLTextAreaElement).value;
    });
    root.querySelector<HTMLTextAreaElement>('.sat-hole-cmd-beacon')?.addEventListener('input', (ev) => {
      this.holeBeaconCmdEdited = (ev.currentTarget as HTMLTextAreaElement).value;
    });
    for (const el of root.querySelectorAll<HTMLElement>('.sat-hole-step')) {
      el.addEventListener('click', () => {
        const step = el.dataset.step as 'server' | 'beacon' | 'punch' | 'verify' | undefined;
        if (step) this.viewHoleStep(step);
      });
    }
    root.querySelector('.sat-hole-dl-server-btn')?.addEventListener('click', () => void this.downloadHolePart('server'));
    root.querySelector('.sat-hole-dl-beacon-btn')?.addEventListener('click', () => void this.downloadHolePart('beacon'));
    root.querySelector('.sat-hole-copy-server')?.addEventListener('click', () => void this.copyHoleCommand('server'));
    root.querySelector('.sat-hole-copy-beacon')?.addEventListener('click', () => void this.copyHoleCommand('beacon'));

  }

  open(): void {
    this.overlay.hidden = false;
    this.lastFp = '';
    void this.refresh();
    this.refreshTimer = setInterval(() => void this.refresh(false), 5000);
    void this.refreshSpeed();
  }

  /** 详情弹层返回列表（不关闭整个信标面板）；关闭按钮就是这个功能 */
  private backToList(): void {
    this.detailOverlay.hidden = true;
    this.holeFormOverlay.hidden = true;
    this.holeProgressOverlay.hidden = true;
    this.stopHolePoll();
    this.activeHoleId = null;
    this.activeHole = null;
    this.current = null;
    if (this.speedPollTimer) {
      clearInterval(this.speedPollTimer);
      this.speedPollTimer = null;
    }
    void this.refresh();
  }

  close(): void {
    this.overlay.hidden = true;
    this.detailOverlay.hidden = true;
    this.holeFormOverlay.hidden = true;
    this.holeProgressOverlay.hidden = true;
    this.stopHolePoll();
    this.activeHoleId = null;
    this.activeHole = null;
    this.current = null;
    if (this.refreshTimer) clearInterval(this.refreshTimer);
    this.refreshTimer = null;
    if (this.speedPollTimer) clearInterval(this.speedPollTimer);
    this.speedPollTimer = null;
    this.lastFp = '';
  }

  private showToast(msg: string, error = false): void {
    this.toastEl.textContent = msg;
    this.toastEl.classList.toggle('sm-toast-error', error);
    this.toastEl.hidden = false;
    if (this.toastTimer) clearTimeout(this.toastTimer);
    this.toastTimer = setTimeout(() => {
      this.toastEl.hidden = true;
    }, 3500);
  }

  private async refresh(force = true): Promise<void> {
    try {
      const state = await satelliteApi.state();
      this.state = state;
      const fp = JSON.stringify([state.satellites, state.invites]);
      if (!force && fp === this.lastFp) return;
      this.lastFp = fp;
      const targetsFp = JSON.stringify(state.targets);
      if (force || targetsFp !== this.lastTargetsFp) {
        this.lastTargetsFp = targetsFp;
        this.renderTargets(state.targets);
      }
      this.renderList(state.satellites);
      this.invites = state.invites ?? [];
      this.renderInvites();
      if (this.current) {
        const live = state.satellites.find((s) => s.id === this.current!.id);
        if (!live) {
          this.detailOverlay.hidden = true;
          this.current = null;
          return;
        }
        this.current = live;
        this.renderDetail(state);
        if (!this.detailOverlay.hidden) void this.refreshHoles();
      }
    } catch (e) {
      const msg = e instanceof Error ? e.message : '加载失败';
      const html = `<p class="cron-error">${escapeHtml(msg)}</p>`;
      if (this.listEl.innerHTML !== html) this.listEl.innerHTML = html;
    }
  }

  // ---------- 下载区 ----------

  private selectedTarget(): BuildTarget | undefined {
    const os = this.osSelect.value;
    const arch = this.archSelect.value;
    if (!os || !arch) return undefined;
    return this.state?.targets.find((t) => t.os === os && t.arch === arch);
  }

  private downloadUrl(t: BuildTarget): string {
    return new URL(satelliteApi.downloadUrl(t.target), location.href).toString();
  }

  private renderTargets(targets: BuildTarget[]): void {
    if (targets.length === 0) {
      this.osSelect.innerHTML = `<option value="">（尚无构建产物，先去运行构建脚本）</option>`;
      this.archSelect.innerHTML = '';
      return;
    }
    const osLabelOf = (os: string): string => (os === 'windows' ? 'Windows' : os === 'linux' ? 'Linux' : os);
    const oss = [...new Set(targets.map((t) => t.os))] as Array<'linux' | 'windows'>;
    const currentOs = this.osSelect.value as 'linux' | 'windows';
    const keepOs = oss.includes(currentOs) ? currentOs : oss[0];
    this.osSelect.innerHTML = oss
      .map((os) => `<option value="${os}">${osLabelOf(os)}</option>`)
      .join('');
    this.osSelect.value = keepOs;
    this.renderArch();
  }

  /** 系统确定后渲染架构选项（Linux 有 armv7，Windows 没有） */
  private renderArch(): void {
    const targets = (this.state?.targets ?? []).filter((t) => t.os === this.osSelect.value);
    if (targets.length === 0) {
      this.archSelect.innerHTML = `<option value="">（该系统暂无构建产物）</option>`;
      return;
    }
    // 关键：先记住用户选的架构。innerHTML 重建选项会把 value 重置成第一项，
    // 之后再读 this.archSelect.value 就永远是第一项（表现为"切到 arm64 过几秒又跳回 x86"）
    const keepArch = this.archSelect.value as 'amd64' | 'arm64' | 'armv7';
    const archs = [...new Set(targets.map((t) => t.arch))] as Array<'amd64' | 'arm64' | 'armv7'>;
    this.archSelect.innerHTML = archs
      .map((a) => `<option value="${a}">${archLabel(a)}（${formatBytes(targets.find((t) => t.arch === a)!.size)}）</option>`)
      .join('');
    this.archSelect.value = archs.includes(keepArch) ? keepArch : archs[0];
  }

  private download(): void {
    const t = this.selectedTarget();
    if (!t) {
      this.showToast('请先选择系统和架构', true);
      return;
    }
    const a = document.createElement('a');
    a.href = satelliteApi.downloadUrl(t.target);
    a.download =
      t.os === 'windows' ? `anchor-${t.target}.zip` : `anchor-${t.target}.tar.gz`;
    document.body.appendChild(a);
    a.click();
    a.remove();
  }

  private async copyDownloadUrl(): Promise<void> {
    const t = this.selectedTarget();
    if (!t) {
      this.showToast('没有可选的目标', true);
      return;
    }
    const url = this.downloadUrl(t);
    try {
      await navigator.clipboard.writeText(url);
      this.showToast('下载地址已复制');
    } catch {
      const ta = document.createElement('textarea');
      ta.value = url;
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      ta.remove();
      this.showToast('下载地址已复制');
    }
  }

  private renderList(satellites: SatelliteInfo[]): void {
    if (satellites.length === 0) {
      this.listEl.innerHTML = `<p class="cron-empty">还没有信标接入。下载程序后，在目标设备上执行页面里的命令即可。</p>`;
      return;
    }
    this.listEl.innerHTML = satellites
      .map((s) => {
        const badge = s.connected
          ? `<span class="sat-chip sat-chip-ok">在线</span>`
          : `<span class="sat-chip sat-chip-stop">离线</span>`;
        const needUpdate = Boolean(s.update?.needed);
        const versionText = needUpdate
          ? `${escapeHtml(s.version)} → ${escapeHtml(s.update.server_version)}`
          : escapeHtml(s.version);
        const ipText = s.lan_ip || s.host;
        const meta = `${osLabel(s.os)} ${archLabel(s.arch)} · ${versionText} · ${escapeHtml(
          ipText,
        )} · 上次在线 ${formatTime(s.last_seen_at)}`;
        return `<div class="sat-item" data-id="${escapeHtml(s.id)}" role="button" tabindex="0"
                title="点击查看详情">
          <button type="button" class="sat-drag sm-drag-handle" draggable="true"
                  title="拖动排序" aria-label="拖动排序">${ICONS.grip}</button>
          <span class="sat-item-main">
            <span class="sat-item-head">
              <span class="sat-item-name">${badge} ${escapeHtml(s.name || s.id.slice(0, 8))}</span>
              ${
                needUpdate
                  ? `<span class="sat-chip sat-chip-update" title="可更新到 ${escapeHtml(s.update.server_version)}">可更新</span>`
                  : ''
              }
            </span>
            <span class="sat-item-meta">${meta}</span>
          </span>
        </div>`;
      })
      .join('');
    this.listEl.querySelectorAll<HTMLElement>('.sat-item').forEach((btn) => {
      const openDetail = (): void => {
        const sat = satellites.find((s) => s.id === btn.dataset.id);
        if (!sat) return;
        this.current = sat;
        this.holes = [];
        this.lastHolesFp = '';
        this.renderHoleLists();
        this.renderDetail(this.state!);
        this.detailOverlay.hidden = false;
        // 进来时拉一次测速状态：如果这台正在测（或别的信标在测），界面要立刻反映
        void this.refreshSpeed();
        void this.refreshHoles();
      };
      btn.addEventListener('click', openDetail);
      btn.addEventListener('keydown', (ev) => {
        if (ev.key === 'Enter' || ev.key === ' ') {
          ev.preventDefault();
          openDetail();
        }
      });
    });
    this.bindDragSort();
  }

  /** 拖动左侧把手调整信标顺序（和反代/服务管理一致），松手后保存 */
  private bindDragSort(): void {
    let dragId: string | null = null;
    const rowOf = (id: string): HTMLElement | null =>
      this.listEl.querySelector(`.sat-item[data-id="${CSS.escape(id)}"]`);

    for (const handle of this.listEl.querySelectorAll('.sat-drag')) {
      // 把手自己的点击不要触发"打开映射详情"
      handle.addEventListener('click', (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
      });
      handle.addEventListener('dragstart', (ev) => {
        const drag = ev as DragEvent;
        const row = (drag.currentTarget as HTMLElement).closest('.sat-item') as HTMLElement | null;
        dragId = row?.dataset.id ?? null;
        if (!dragId || !drag.dataTransfer) return;
        drag.dataTransfer.effectAllowed = 'move';
        drag.dataTransfer.setData('text/plain', dragId);
        row?.classList.add('sm-row-dragging');
      });
      const finish = (): void => {
        for (const row of this.listEl.querySelectorAll('.sat-item')) {
          row.classList.remove('sm-row-dragging');
        }
        const dragged = dragId;
        dragId = null;
        if (!dragged) return;
        const domOrder = this.domOrder();
        const savedOrder = (this.state?.satellites ?? []).map((s) => s.id);
        if (domOrder.length > 0 && domOrder.join() !== savedOrder.join()) {
          void this.persistOrder(domOrder);
        }
      };
      handle.addEventListener('dragend', finish);
      handle.addEventListener('drop', finish);
    }

    for (const row of this.listEl.querySelectorAll('.sat-item')) {
      row.addEventListener('dragover', (ev) => {
        if (!dragId) return;
        const drag = ev as DragEvent;
        drag.preventDefault();
        if (drag.dataTransfer) drag.dataTransfer.dropEffect = 'move';
        const target = drag.currentTarget as HTMLElement;
        const id = target.dataset.id;
        if (!id || id === dragId) return;
        const dragRow = rowOf(dragId);
        if (!dragRow) return;
        const rect = target.getBoundingClientRect();
        if (drag.clientY > rect.top + rect.height / 2) {
          if (dragRow === target.nextElementSibling) return;
          target.after(dragRow);
        } else {
          if (dragRow === target.previousElementSibling) return;
          target.before(dragRow);
        }
      });
      row.addEventListener('drop', (ev) => ev.preventDefault());
    }
  }

  private domOrder(): string[] {
    return [...this.listEl.querySelectorAll<HTMLElement>('.sat-item')]
      .map((row) => row.dataset.id)
      .filter((id): id is string => !!id);
  }

  private async persistOrder(order: string[]): Promise<void> {
    try {
      const res = await satelliteApi.reorder(order);
      if (this.state) {
        this.state.satellites = res.satellites;
        this.lastFp = JSON.stringify([res.satellites, this.state.invites]);
      }
      this.renderList(res.satellites);
    } catch (e) {
      this.showToast(e instanceof Error ? e.message : '保存排序失败', true);
      await this.refresh();
    }
  }

  // ---------- 邀请码 ----------

  private openInvites(): void {
    this.inviteOverlay.hidden = false;
    this.invites = this.state?.invites ?? this.invites;
    this.renderInvites();
    this.inviteNameEl.focus();
    void this.refresh();
  }

  private closeInvites(): void {
    this.inviteOverlay.hidden = true;
  }

  /** 生成邀请码：名称 + 有效小时数（默认 24） */
  private async createInvite(): Promise<void> {
    const name = this.inviteNameEl.value.trim();
    if (!name) {
      this.showToast('请填写名称', true);
      this.inviteNameEl.focus();
      return;
    }
    const hours = Number(this.inviteHoursEl.value);
    if (!Number.isFinite(hours) || hours <= 0) {
      this.showToast('有效时间必须大于 0 小时', true);
      return;
    }
    const btn = this.inviteOverlay.querySelector<HTMLButtonElement>('.sat-invite-create');
    if (btn) btn.disabled = true;
    try {
      const res = await satelliteApi.createInvite(name, hours);
      this.invites = res.invites;
      this.inviteCreatedFor = res.invite.code;
      this.inviteNameEl.value = '';
      this.renderInvites();
      this.showToast(`已生成邀请码 ${res.invite.code}`);
      try {
        await navigator.clipboard.writeText(res.invite.code);
      } catch {
        /* 复制失败不影响生成 */
      }
      void this.refresh();
    } catch (e) {
      this.showToast(e instanceof Error ? e.message : '生成失败', true);
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  private formatInviteExpiry(ts: number): string {
    const d = new Date(ts);
    const pad = (n: number): string => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }

  /** 未使用的邀请码：名称、邀请码、失效时间 */
  private renderInvites(): void {
    const list = this.invites;
    if (list.length === 0) {
      this.inviteListEl.innerHTML = `<p class="sat-invite-empty">暂无未使用的邀请码。生成后把 4 位邀请码给对方，用 <code>beacon --token 邀请码</code> 接入即可。</p>`;
      return;
    }
    this.inviteListEl.innerHTML = `
      <table class="sat-invite-table">
        <thead>
          <tr><th>名称</th><th>邀请码</th><th>失效时间</th><th></th></tr>
        </thead>
        <tbody>
          ${list
            .map(
              (i) => `<tr class="${i.code === this.inviteCreatedFor ? 'sat-invite-new' : ''}" data-code="${escapeHtml(i.code)}">
                <td class="sat-invite-cell-name">${escapeHtml(i.name)}</td>
                <td><code class="sat-invite-code">${escapeHtml(i.code)}</code></td>
                <td class="sat-invite-cell-exp">${this.formatInviteExpiry(i.expires_at)}</td>
                <td class="sat-invite-cell-actions">
                  <button type="button" class="btn-secondary sm-btn-text sat-invite-copy">复制</button>
                  <button type="button" class="btn-secondary sm-btn-text sm-btn-danger sat-invite-del">删除</button>
                </td>
              </tr>`,
            )
            .join('')}
        </tbody>
      </table>`;
    this.inviteListEl.querySelectorAll<HTMLButtonElement>('.sat-invite-copy').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const code = btn.closest('tr')?.getAttribute('data-code') ?? '';
        try {
          await navigator.clipboard.writeText(code);
          this.showToast(`已复制 ${code}`);
        } catch {
          this.showToast('复制失败，请手动选择', true);
        }
      });
    });
    this.inviteListEl.querySelectorAll<HTMLButtonElement>('.sat-invite-del').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const code = btn.closest('tr')?.getAttribute('data-code') ?? '';
        const rec = this.invites.find((i) => i.code === code);
        if (!rec) return;
        const ok = await confirmAction({
          title: '删除邀请码',
          message: `确定删除「${rec.name}」的邀请码 ${rec.code}？删除后该邀请码立即失效。`,
          confirmText: '删除',
          danger: true,
        });
        if (!ok) return;
        try {
          const res = await satelliteApi.deleteInvite(code);
          this.invites = res.invites;
          this.renderInvites();
          this.showToast('已删除');
          void this.refresh();
        } catch (e) {
          this.showToast(e instanceof Error ? e.message : '删除失败', true);
        }
      });
    });
  }

  private scheduleSpeedPoll(): void {
    if (this.speedPollTimer) return;
    this.speedPollTimer = setInterval(() => void this.refreshSpeed(), 300);
  }

  private async refreshSpeed(): Promise<void> {
    try {
      const res = await satelliteApi.speed();
      this.speed = res.speed;
    } catch {
      return;
    }
    this.renderSpeed();
    if (this.speed?.running) {
      this.scheduleSpeedPoll();
    } else if (this.speedPollTimer) {
      clearInterval(this.speedPollTimer);
      this.speedPollTimer = null;
    }
  }

  private renderSpeed(): void {
    this.renderLatency();
    const st = this.speed;
    const sat = this.current;
    // 服务端一次只跑一个测速：只有当前这台正在测，才显示本机测速状态
    const own = st && sat && st.satellite_id === sat.id ? st : null;
    const runningAny = Boolean(st?.running);
    const other = st?.running && !own ? st : null;
    this.speedStopBtn.hidden = !runningAny;
    // 测速中只留「停止测速」，避免重复点开始把上一轮冲掉
    this.speedDownBtn.disabled = runningAny || !sat?.connected;
    this.speedUpBtn.disabled = runningAny || !sat?.connected;
    const err = own?.error ?? null;
    if (err) {
      this.speedStatEl.textContent = err;
      this.speedStatEl.classList.add('sat-speed-err');
      return;
    }
    this.speedStatEl.classList.remove('sat-speed-err');
    // 旧版信标没有 speed 能力：直接提示先更新，别让用户点了才报错
    if (sat?.update?.needed) {
      this.speedDownBtn.disabled = true;
      this.speedUpBtn.disabled = true;
      this.speedStatEl.textContent =
        `信标 ${sat.version} 不支持测速，先点右上角「更新到 ${sat.update.server_version}」升级。`;
      return;
    }
    if (other) {
      const name =
        this.state?.satellites.find((s) => s.id === other.satellite_id)?.name ||
        other.satellite_id.slice(0, 8);
      this.speedStatEl.textContent = `另一台信标「${name}」正在测速，点停止会中断它。`;
      return;
    }
    if (own?.running) {
      const dirText = own.dir === 'down' ? '服务端 → 信标' : '信标 → 服务端';
      this.speedStatEl.textContent =
        `测速中：${dirText} · 速率 ${formatRate(own.bps)} · ` +
        `已传 ${formatBytes(own.bytes)} · 用时 ${formatDuration(own.elapsed_ms)} · 最长 60 秒`;
      return;
    }
    if (own) {
      const dirText = own.dir === 'down' ? '服务端 → 信标' : '信标 → 服务端';
      const secs = Math.max(1, own.elapsed_ms / 1000);
      this.speedStatEl.textContent =
        `已停止：${dirText} · 共传 ${formatBytes(own.bytes)} · ` +
        `平均 ${formatRate(own.bytes / secs)} · 用时 ${formatDuration(own.elapsed_ms)}`;
      return;
    }
    this.speedStatEl.textContent = '点上面的按钮开始测速，最长 60 秒；也可点「停止测速」提前结束。';
  }

  private renderLatency(): void {
    const sat = this.current;
    // 老信标（没有 speed 能力）也能测响应：ping/pong 一直都有
    this.latencyBtn.disabled = this.latencyRunning || !sat?.connected || Boolean(this.speed?.running);
    this.latencyBtn.textContent = this.latencyRunning ? '测量中…' : '测响应';
    if (this.latencyRunning) {
      this.latStatEl.textContent = '正在测响应（约 1 秒）…';
      this.latStatEl.classList.remove('sat-speed-err');
      return;
    }
    const err = this.latencyError;
    if (err) {
      this.latStatEl.textContent = err;
      this.latStatEl.classList.add('sat-speed-err');
      return;
    }
    this.latStatEl.classList.remove('sat-speed-err');
    const r = sat ? this.latencies.get(sat.id) : undefined;
    if (r) {
      this.latStatEl.textContent =
        `响应 ${r.ms} ms（最小 ${r.min} / 最大 ${r.max} / 抖动 ${r.jitter} ms，${r.samples} 次）`;
      return;
    }
    this.latStatEl.textContent = '测一下到信标的往返延迟（ping 6 次取平均）。';
  }

  private async measureLatency(): Promise<void> {
    const sat = this.current;
    if (!sat) {
      this.showToast('请先点选一台信标', true);
      return;
    }
    if (this.latencyRunning) return;
    this.latencyRunning = true;
    this.latencyError = null;
    this.renderLatency();
    try {
      const { latency } = await satelliteApi.latency(sat.id);
      this.latencies.set(sat.id, latency);
    } catch (e) {
      this.latencyError = e instanceof Error ? e.message : '测响应失败';
    } finally {
      this.latencyRunning = false;
      this.renderLatency();
    }
  }

  private async startSpeed(dir: 'down' | 'up'): Promise<void> {
    const sat = this.current;
    if (!sat) {
      this.showToast('请先点选一台信标', true);
      return;
    }
    try {
      const res = await satelliteApi.startSpeed(sat.id, dir);
      this.speed = res.speed;
      this.speedStatEl.classList.remove('sat-speed-err');
      this.renderSpeed();
      this.scheduleSpeedPoll();
    } catch (e) {
      const msg = e instanceof Error ? e.message : '启动测速失败';
      this.showToast(msg, true);
      this.speedStatEl.textContent = msg;
      this.speedStatEl.classList.add('sat-speed-err');
    }
  }

  private async stopSpeed(): Promise<void> {
    try {
      const res = await satelliteApi.stopSpeed();
      this.speed = res.speed;
      this.renderSpeed();
    } catch (e) {
      this.showToast(e instanceof Error ? e.message : '停止测速失败', true);
    }
    if (this.speedPollTimer) {
      clearInterval(this.speedPollTimer);
      this.speedPollTimer = null;
    }
  }

  /** 在线更新：把服务端的新信标程序推给该信标，信标解压覆盖自身并重启 */
  private async updateSatellite(id: string): Promise<void> {
    if (!id || this.busy) return;
    const sat = this.state?.satellites.find((s) => s.id === id);
    if (!sat) return;
    if (!sat.update?.needed) {
      this.showToast(sat.update?.reason ?? '信标已是最新版本', true);
      return;
    }
    if (!sat.connected) {
      this.showToast('信标不在线，无法更新', true);
      return;
    }
    const ok = await confirmAction({
      title: '更新信标程序',
      message:
        `把「${sat.name || id.slice(0, 8)}」从 ${sat.version} 更新到 ${sat.update.server_version}？` +
        '\n\n新程序会覆盖信标上的可执行文件，信标自动重启并重连；' +
        '设备 id 和接入令牌保持不变，端口映射、命令行标签都会自动恢复。',
      confirmText: '更新',
      danger: true,
    });
    if (!ok) return;
    this.busy = true;
    this.showToast('正在把新程序推送给信标…');
    try {
      const r = await satelliteApi.updateSatellite(id);
      this.showToast(`已更新 ${r.from} → ${r.to}，信标正在重启…`);
      setTimeout(() => void this.refresh(), 2500);
      setTimeout(() => void this.refresh(), 6000);
    } catch (e) {
      this.showToast('更新失败：' + ((e as Error).message ?? e), true);
    } finally {
      this.busy = false;
      void this.refresh();
    }
  }

  private async renameCurrent(): Promise<void> {
    const sat = this.current;
    if (!sat) return;
    const current = sat.name && sat.name !== sat.id.slice(0, 8) ? sat.name : '';
    const name = await promptAction({
      title: '给信标改名',
      message: '只改面板里的显示名，不影响令牌绑定；信标重连后仍然用这个名字。',
      value: current,
      placeholder: '例如：家里的 NAS / 公司测试机',
      maxLength: 64,
      confirmText: '保存',
    });
    if (name === null) return;
    try {
      await satelliteApi.renameSatellite(sat.id, name);
      this.showToast('已改名');
      await this.refresh();
    } catch (e) {
      this.showToast('改名失败：' + ((e as Error).message ?? e), true);
    }
  }

  private async unbindSatellite(id: string, satellites: SatelliteInfo[]): Promise<void> {
    const sat = satellites.find((s) => s.id === id);
    const label = sat?.name || id.slice(0, 8);
    const ok = await confirmAction({
      title: `解除信标「${label}」`,
      message: '解除后：\n\n1. 该设备会立即断开并退出程序；\n2. 它当前绑定的令牌将失效，不能再接入；\n3. 如需重新接入，请用面板上最新的接入令牌重新运行。',
      confirmText: '解除绑定',
      danger: true,
    });
    if (!ok) return;
    if (this.busy) return;
    this.busy = true;
    try {
      await satelliteApi.unbindSatellite(id);
      this.showToast('已解除绑定');
      if (this.current?.id === id) {
        this.detailOverlay.hidden = true;
        this.current = null;
      }
      await this.refresh();
    } catch (e) {
      this.showToast('解除失败：' + ((e as Error).message ?? e), true);
    } finally {
      this.busy = false;
    }
  }

  // ---------- 打洞 ----------

  private holePhaseLabel(phase: BeaconHole['phase']): string {
    switch (phase) {
      case 'downloading': return '下载 cloudflared';
      case 'tunnel': return '创建隧道';
      case 'access': return '启动本机 access';
      case 'testing': return '测试联通';
      case 'running': return '运行中';
      case 'error': return '失败';
      default: return '未启动';
    }
  }

  private async refreshHoles(): Promise<void> {
    const sat = this.current;
    if (!sat) return;
    const id = sat.id;
    try {
      const res = await beaconHoleApi.list(id);
      if (this.current?.id !== id) return;
      this.holes = res.holes;
      const fp = JSON.stringify(res.holes);
      if (fp !== this.lastHolesFp) {
        this.lastHolesFp = fp;
        this.renderHoleLists();
      }
      if (this.activeHoleId) {
        const active = res.holes.find((h) => h.id === this.activeHoleId);
        if (active) {
          this.activeHole = active;
          this.renderHoleProgress(active);
        }
      }
    } catch {
      /* 保持旧列表，避免轮询失败时闪空 */
    }
  }

  private holeSummary(h: BeaconHole): string {
    const source = h.sourceRole === 'local' ? '本机' : '信标';
    const target = h.targetRole === 'local' ? '本机' : '信标';
    return `${source} ${h.bindAddr}:${h.bindPort} → ${target} ${h.targetAddr}:${h.targetPort}`;
  }

  private renderHoleLists(): void {
    const detail = this.detailHoleListEl;
    if (this.holes.length === 0) {
      const empty = '<p class="sat-hint">还没有打洞记录。点「+添加打洞」创建。</p>';
      if (detail.innerHTML !== empty) detail.innerHTML = empty;
      return;
    }
    const html = this.holes
      .map(
        (h) => `<div class="sat-hole-row" data-id="${escapeHtml(h.id)}">
          <div class="sat-hole-row-main">
            <div class="sat-hole-name-line">
              <strong>${escapeHtml(h.name)}</strong>
              <span class="sat-hole-badge sat-hole-badge-${h.phase}">${this.holePhaseLabel(h.phase)}</span>
            </div>
            <small><span class="sat-hole-access-prefix">访问 → </span>${escapeHtml(this.holeSummary(h))}</small>
            ${h.hostname ? `<small class="sat-hole-host">${escapeHtml(h.hostname)}</small>` : ''}
          </div>
          <div class="sat-hole-row-actions">
            <button type="button" class="btn-secondary sm-btn sat-hole-toggle" title="${h.active ? '停止' : '启动'}" aria-label="${h.active ? '停止' : '启动'}">${h.active ? ICONS.stop : ICONS.play}</button>
            <button type="button" class="btn-secondary sm-btn sat-hole-edit" title="编辑" aria-label="编辑">${ICONS.edit}</button>
            <button type="button" class="btn-secondary sm-btn sm-btn-danger sat-hole-del" title="删除" aria-label="删除">${ICONS.trash}</button>
          </div>
        </div>`,
      )
      .join('');
    if (detail.innerHTML !== html) {
      detail.innerHTML = html;
      for (const row of detail.querySelectorAll<HTMLElement>('.sat-hole-row')) {
        const id = row.dataset.id ?? '';
        const hole = this.holes.find((h) => h.id === id);
        if (!hole) continue;
        row.querySelector('.sat-hole-toggle')?.addEventListener('click', () => {
          if (hole.active) void this.stopHole(hole);
          else void this.startHole(hole);
        });
        row.querySelector('.sat-hole-edit')?.addEventListener('click', () => this.openHoleForm(hole));
        row.querySelector('.sat-hole-del')?.addEventListener('click', () => void this.deleteHole(hole));
      }
    }
  }

  private openHoleForm(hole?: BeaconHole): void {
    const sat = this.current;
    if (!sat) return;
    this.holeEditId = hole?.id ?? null;
    this.holeFormEl.reset();
    const satName = sat.name || sat.id.slice(0, 8);
    const opts = `<option value="local">本机</option><option value="beacon">${escapeHtml(satName)}</option>`;
    this.holeSourceEl.innerHTML = opts;
    this.holeTargetEl.innerHTML = opts;
    this.holeSourceEl.value = hole?.sourceRole ?? 'local';
    this.holeTargetEl.value = hole?.targetRole ?? 'beacon';
    this.syncHoleRoles('source');
    this.holeNameEl.value = hole?.name ?? '';
    this.holeBindEl.value = hole?.bindAddr ?? '127.0.0.1';
    this.holePortEl.value = hole ? String(hole.bindPort) : '';
    this.holeTargetAddrEl.value = hole?.targetAddr ?? '127.0.0.1';
    this.holeTargetPortEl.value = hole ? String(hole.targetPort) : '';
    this.holeFormTitleEl.textContent = hole ? '编辑打洞' : '添加打洞';
    this.holeFormSubmitEl.textContent = hole ? '保存修改' : '添加打洞';
    this.holeFormWarnEl.hidden = true;
    this.holeFormOverlay.hidden = false;
    this.holeNameEl.focus();
  }

  private closeHoleForm(): void {
    this.holeFormOverlay.hidden = true;
    this.holeEditId = null;
    this.holeFormWarnEl.hidden = true;
  }

  private syncHoleRoles(changed: 'source' | 'target'): void {
    const other = (v: string): string => (v === 'local' ? 'beacon' : 'local');
    if (changed === 'source') {
      this.holeTargetEl.value = other(this.holeSourceEl.value);
    } else {
      this.holeSourceEl.value = other(this.holeTargetEl.value);
    }
  }

  private async submitHoleForm(): Promise<void> {
    const sat = this.current;
    if (!sat) return;
    const direction = this.holeSourceEl.value === 'beacon' ? 'beacon-to-local' : 'local-to-beacon';
    const bindPort = Math.trunc(Number(this.holePortEl.value));
    const targetPort = Math.trunc(Number(this.holeTargetPortEl.value));
    const targetAddr = this.holeTargetAddrEl.value.trim();
    const bad = (msg: string): void => {
      this.holeFormWarnEl.textContent = msg;
      this.holeFormWarnEl.hidden = false;
    };
    if (!Number.isInteger(bindPort) || bindPort <= 0 || bindPort > 65535) {
      bad('源端端口必须是 1–65535');
      return;
    }
    if (!Number.isInteger(targetPort) || targetPort <= 0 || targetPort > 65535) {
      bad('目标端口必须是 1–65535');
      return;
    }
    if (!targetAddr) {
      bad('请填写目标 IP');
      return;
    }
    const bindAddr = this.holeBindEl.value === '0.0.0.0' ? '0.0.0.0' : '127.0.0.1';
    const editing = !!this.holeEditId;
    const input = {
      direction,
      bindAddr,
      bindPort,
      targetAddr,
      targetPort,
      name: this.holeNameEl.value.trim(),
    } as const;
    try {
      if (this.holeEditId) {
        await beaconHoleApi.update(this.holeEditId, input);
      } else {
        await beaconHoleApi.create({ ...input, satelliteId: sat.id });
      }
      this.closeHoleForm();
      this.lastHolesFp = '';
      await this.refreshHoles();
      this.showToast(editing ? '打洞记录已保存' : '打洞记录已添加');
    } catch (e) {
      bad(e instanceof Error ? e.message : '保存失败');
    }
  }

  private async startHole(hole: BeaconHole): Promise<void> {
    try {
      const res = await beaconHoleApi.start(hole.id);
      this.activeHoleId = hole.id;
      this.activeHole = res.hole ?? hole;
      this.showHoleProgress();
    } catch (e) {
      this.showToast(e instanceof Error ? e.message : '启动失败', true);
    }
  }

  private async stopHole(hole: BeaconHole): Promise<void> {
    try {
      await beaconHoleApi.stop(hole.id);
      if (this.activeHoleId === hole.id) {
        this.activeHoleId = null;
        this.activeHole = null;
        this.closeHoleProgress();
      }
      this.lastHolesFp = '';
      await this.refreshHoles();
      this.showToast('已停止');
    } catch (e) {
      this.showToast(e instanceof Error ? e.message : '停止失败', true);
    }
  }

  private async deleteHole(hole: BeaconHole): Promise<void> {
    const ok = await confirmAction({
      title: '删除打洞记录',
      message: `确定删除「${hole.name}」吗？如果正在运行会先停止。`,
      confirmText: '删除',
      danger: true,
    });
    if (!ok) return;
    try {
      await beaconHoleApi.remove(hole.id);
      if (this.activeHoleId === hole.id) {
        this.activeHoleId = null;
        this.activeHole = null;
        this.closeHoleProgress();
      }
      this.lastHolesFp = '';
      await this.refreshHoles();
    } catch (e) {
      this.showToast(e instanceof Error ? e.message : '删除失败', true);
    }
  }

  private showHoleProgress(): void {
    this.holeViewedStep = null;
    this.holeServerCmdEdited = null;
    this.holeBeaconCmdEdited = null;
    this.holeProgressOverlay.hidden = false;
    if (this.activeHole) this.renderHoleProgress(this.activeHole);
    this.startHolePoll();
  }

  private closeHoleProgress(): void {
    this.holeProgressOverlay.hidden = true;
    this.holeViewedStep = null;
    this.holeServerCmdEdited = null;
    this.holeBeaconCmdEdited = null;
    this.stopHolePoll();
    this.activeHoleId = null;
    this.activeHole = null;
    void this.refreshHoles();
  }

  private startHolePoll(): void {
    this.stopHolePoll();
    const tick = async (): Promise<void> => {
      const id = this.activeHoleId;
      if (!id) return;
      try {
        const res = await beaconHoleApi.get(id);
        if (this.activeHoleId !== id) return;
        this.activeHole = res.hole;
        this.renderHoleProgress(res.hole);
        if (res.hole.phase === 'running' || res.hole.phase === 'error' || res.hole.phase === 'stopped') {
          this.stopHolePoll();
          this.lastHolesFp = '';
          void this.refreshHoles();
        }
      } catch {
        /* 继续轮询 */
      }
    };
    void tick();
    this.holePollTimer = setInterval(() => void tick(), 1000);
  }

  private stopHolePoll(): void {
    if (this.holePollTimer) clearInterval(this.holePollTimer);
    this.holePollTimer = null;
  }

  private updateDownloadView(prefix: string, dl: HoleDownload): void {
    const root = this.holeProgressOverlay;
    const status = root.querySelector<HTMLElement>(`${prefix} .sat-hole-dl-status`);
    const bar = root.querySelector<HTMLElement>(`${prefix} .sat-hole-bar span`);
    const label =
      dl.status === 'done' || dl.status === 'exists'
        ? '完成'
        : dl.status === 'downloading'
          ? `${dl.percent.toFixed(1)}%`
          : dl.status === 'error'
            ? '失败'
            : '等待';
    if (status) {
      status.textContent = dl.total > 0 ? `${label}（${formatBytes(dl.downloaded)} / ${formatBytes(dl.total)}）` : label;
      status.classList.toggle('is-error', dl.status === 'error');
    }
    if (bar) bar.style.width = `${Math.max(0, Math.min(100, dl.percent))}%`;
  }

  private renderHoleProgress(hole: BeaconHole): void {
    this.holePhaseEl.textContent = `${this.holePhaseLabel(hole.phase)}${hole.error ? `：${hole.error}` : ''}`;
    const order = ['server', 'beacon', 'punch', 'verify'] as const;
    const stepIndex = hole.step === 'done' ? order.length : order.indexOf(hole.step);
    const maxView = hole.step === 'done' ? order.length - 1 : Math.max(0, stepIndex);
    let viewedIndex = this.holeViewedStep ? order.indexOf(this.holeViewedStep) : maxView;
    if (viewedIndex < 0 || viewedIndex > maxView) {
      viewedIndex = maxView;
      this.holeViewedStep = null;
    }
    const viewedStep = order[viewedIndex];
    for (const el of this.holeProgressOverlay.querySelectorAll<HTMLElement>('.sat-hole-step')) {
      const idx = order.indexOf(el.dataset.step as (typeof order)[number]);
      el.classList.toggle('is-done', idx < stepIndex || hole.step === 'done');
      el.classList.toggle('is-active', idx === stepIndex && hole.step !== 'done');
      el.classList.toggle('is-error', idx === stepIndex && hole.phase === 'error');
      el.classList.toggle('is-clickable', idx <= maxView);
      el.classList.toggle('is-viewing', idx === viewedIndex);
    }
    const serverBlock = this.holeProgressOverlay.querySelector<HTMLElement>('.sat-hole-dl-server');
    const beaconBlock = this.holeProgressOverlay.querySelector<HTMLElement>('.sat-hole-dl-beacon');
    if (serverBlock) serverBlock.hidden = viewedStep !== 'server';
    if (beaconBlock) beaconBlock.hidden = viewedStep !== 'beacon';
    this.updateDownloadView('.sat-hole-dl-server', hole.serverDownload);
    this.updateDownloadView('.sat-hole-dl-beacon', hole.beaconDownload);
    const srvCmd = this.holeProgressOverlay.querySelector<HTMLTextAreaElement>('.sat-hole-cmd-server');
    const bcnCmd = this.holeProgressOverlay.querySelector<HTMLTextAreaElement>('.sat-hole-cmd-beacon');
    if (srvCmd && this.holeServerCmdEdited === null) srvCmd.value = hole.serverCommand;
    if (bcnCmd && this.holeBeaconCmdEdited === null) bcnCmd.value = hole.beaconCommand;
    const srvBtn = this.holeProgressOverlay.querySelector<HTMLButtonElement>('.sat-hole-dl-server-btn');
    const bcnBtn = this.holeProgressOverlay.querySelector<HTMLButtonElement>('.sat-hole-dl-beacon-btn');
    if (srvBtn) {
      srvBtn.disabled = hole.serverReady || hole.phase === 'downloading' || hole.step !== 'server';
      srvBtn.textContent = hole.serverReady ? '已安装' : hole.step === 'server' ? '下载 cloudflared' : '已完成';
    }
    if (bcnBtn) {
      bcnBtn.disabled = hole.beaconReady || hole.phase === 'downloading' || hole.step !== 'beacon';
      bcnBtn.textContent = hole.beaconReady ? '已安装' : hole.step === 'beacon' ? '下载 cloudflared' : '已完成';
    }
    // 只有查看「打洞 / 验证」时才显示命令执行日志；准备阶段只看安装信息。
    this.holeLogsEl.hidden = viewedStep !== 'punch' && viewedStep !== 'verify';
    this.holeLogsEl.textContent = hole.logs.join('\n');
    this.holeLogsEl.scrollTop = this.holeLogsEl.scrollHeight;
    this.holeHostnameEl.textContent = hole.hostname ?? '—';
    this.holeSuccessEl.hidden = hole.phase !== 'running';
    this.holeErrorEl.hidden = hole.phase !== 'error';
    this.holeErrorEl.textContent = hole.error ?? '';
  }

  private viewHoleStep(step: 'server' | 'beacon' | 'punch' | 'verify'): void {
    const hole = this.activeHole;
    if (!hole) return;
    const order = ['server', 'beacon', 'punch', 'verify'] as const;
    const maxView = hole.step === 'done' ? order.length - 1 : Math.max(0, order.indexOf(hole.step));
    if (order.indexOf(step) > maxView) return;
    this.holeViewedStep = step;
    this.renderHoleProgress(hole);
  }

  private async downloadHolePart(part: 'server' | 'beacon'): Promise<void> {
    const hole = this.activeHole;
    if (!hole) return;
    try {
      if (part === 'server') {
        await beaconHoleApi.downloadServer(hole.id, this.holeServerCmdEdited ?? hole.serverCommand);
      } else {
        await beaconHoleApi.downloadBeacon(hole.id, this.holeBeaconCmdEdited ?? hole.beaconCommand);
      }
      // 下载完成后自动继续检查下一步。
      const res = await beaconHoleApi.start(hole.id);
      this.activeHole = res.hole ?? hole;
      this.renderHoleProgress(this.activeHole);
      this.startHolePoll();
    } catch (e) {
      this.showToast(e instanceof Error ? e.message : '下载失败', true);
    }
  }

  private async copyHoleCommand(part: 'server' | 'beacon'): Promise<void> {
    const command =
      this.holeProgressOverlay.querySelector<HTMLTextAreaElement>(
        part === 'server' ? '.sat-hole-cmd-server' : '.sat-hole-cmd-beacon',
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

  private renderDetail(state: SatelliteState): void {
    const sat = state.satellites.find((s) => s.id === this.current?.id);
    if (!sat) return;
    this.detailTitleEl.innerHTML = `信标 · ${escapeHtml(sat.name || sat.id.slice(0, 8))}`;
    const status = sat.connected ? '在线' : '离线';
    this.detailMetaEl.textContent = `${status} · ${osLabel(sat.os)} ${archLabel(sat.arch)} · ${escapeHtml(
      sat.version,
    )} · ${escapeHtml(sat.lan_ip || sat.host)} · 启动于 ${formatTime(sat.connected_at)}`;
    // 在线更新入口：只有"信标比服务端旧且该平台有构建产物"时才给按钮
    const upd = sat.update;
    this.updateDetailBtn.hidden = !upd?.needed;
    this.updateDetailBtn.textContent = upd?.needed ? `更新到 ${upd.server_version}` : '更新程序';
    const note = upd?.reason ?? '';
    this.updateNoteEl.hidden = !note;
    this.updateNoteEl.textContent = note;
    this.renderSpeed();
    this.renderHoleLists();
  }

}
