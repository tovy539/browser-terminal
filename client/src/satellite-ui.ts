import { ICONS } from './icons';
import { bindBackdropDismiss } from './modal-backdrop';
import { confirmAction, promptAction } from './confirm-dialog';
import {
  satelliteApi,
  type BuildTarget,
  type SatelliteInfo,
  type SatelliteLatency,
  type SatelliteMapping,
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

const DIRECTION_LABELS: Record<SatelliteMapping['direction'], string> = {
  reverse: '访问 → 服务端端口 → 信标端口',
  forward: '访问 → 信标端口 → 服务端端口',
};

function statusChip(m: SatelliteMapping): string {
  if (!m.enabled) return `<span class="sat-chip sat-chip-stop">已停用</span>`;
  if (m.status === 'listening')
    return `<span class="sat-chip sat-chip-ok">运行中${m.active_streams ? ` · ${m.active_streams} 流` : ''}</span>`;
  if (m.status === 'error')
    return `<span class="sat-chip sat-chip-err" title="${escapeHtml(m.error ?? '')}">异常</span>`;
  return `<span class="sat-chip sat-chip-wait">等待中</span>`;
}

export class SatelliteUi {
  private overlay: HTMLElement;
  private detailOverlay: HTMLElement;
  private listEl: HTMLElement;
  private orphanBlockEl: HTMLElement;
  private orphanListEl: HTMLElement;
  private inviteOverlay: HTMLElement;
  private inviteListEl: HTMLElement;
  private inviteNameEl: HTMLInputElement;
  private inviteHoursEl: HTMLInputElement;
  private invites: SatelliteInvite[] = [];
  private inviteCreatedFor = '';
  private mapListEl: HTMLElement;
  private osSelect: HTMLSelectElement;
  private archSelect: HTMLSelectElement;
  private copyUrlBtn: HTMLButtonElement;
  private toastEl: HTMLElement;
  private detailTitleEl: HTMLElement;
  private detailMetaEl: HTMLElement;
  private updateNoteEl: HTMLElement;
  private updateDetailBtn: HTMLButtonElement;
  private mapsSectionEl: HTMLElement;
  private mapOverlay: HTMLElement;
  private speedDownBtn: HTMLButtonElement;
  private speedUpBtn: HTMLButtonElement;
  private speedStopBtn: HTMLButtonElement;
  private speedStatEl: HTMLElement;

  private state: SatelliteState | null = null;
  private current: SatelliteInfo | null = null;
  private editId: string | null = null;
  private refreshTimer: ReturnType<typeof setInterval> | null = null;
  private speedPollTimer: ReturnType<typeof setInterval> | null = null;
  private speed: SatelliteSpeed | null = null;
  private latencyBtn: HTMLButtonElement;
  private latStatEl: HTMLElement;
  private latencyRunning = false;
  private latencyError: string | null = null;
  private latencies = new Map<string, SatelliteLatency>();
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
            <section class="sat-block sat-orphan-block" hidden>
              <h3>已失效的映射</h3>
              <p class="sat-orphan-hint">这些映射所属的信标已经不在列表里（信标重装后 id 会变），永远不会生效，也不会占用端口号；可以直接删掉后重新添加。</p>
              <div class="sat-orphan-list"></div>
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
            <section class="sat-block sat-maps-section">
              <div class="sat-maps-head">
                <h3>端口映射</h3>
                <button type="button" class="btn-secondary sat-add-map">+ 添加端口映射</button>
              </div>
              <div class="sat-map-list"></div>
            </section>
            <section class="sat-block sat-speed-block">
              <h3>测速</h3>
              <div class="sat-speed-row">
                <button type="button" class="btn-secondary sat-speed-down">服务端 → 信标</button>
                <button type="button" class="btn-secondary sat-speed-up">信标 → 服务端</button>
                <button type="button" class="btn-secondary sat-speed-lat">测响应</button>
                <button type="button" class="btn-secondary sat-speed-stop" hidden>停止测速</button>
              </div>
              <p class="sat-speed-stat">点上面的按钮开始测速，点「停止测速」结束。</p>
              <p class="sat-speed-stat sat-lat-stat">测一下到信标的往返延迟（ping 6 次取平均）。</p>
            </section>
          </div>
        </div>
      </div>
      <!-- 端口映射配置弹层（新增 / 编辑都走这里，风格与定时任务等编辑框一致） -->
      <div class="satellite-map-overlay modal-overlay" hidden>
        <div class="modal sat-map-dialog" role="dialog" aria-labelledby="sat-map-title">
          <header class="modal-header">
            <div class="modal-header-text">
              <h2 id="sat-map-title" class="sat-map-title">端口映射</h2>
            </div>
            <button type="button" class="modal-close sat-map-close" aria-label="关闭">${ICONS.close}</button>
          </header>
          <form class="sat-map-form modal-body">
            <label class="settings-field">
              <span>名称</span>
              <input class="sat-f-name" placeholder="如：家庭 NAS 面板" maxlength="64" />
            </label>
            <label class="settings-field">
              <span>访问方向</span>
              <select class="sat-f-direction">
                <option value="reverse">访问 → 服务端端口 → 信标端口</option>
                <option value="forward">访问 → 信标端口 → 服务端端口</option>
              </select>
            </label>
            <div class="settings-row">
              <label class="settings-field settings-field-grow">
                <span class="sat-bind-label">服务端地址</span>
                <input class="sat-f-bind" value="127.0.0.1" placeholder="127.0.0.1 或 0.0.0.0" />
              </label>
              <label class="settings-field settings-field-port">
                <span>监听端口</span>
                <input class="sat-f-bindport" type="number" min="1" max="65535" placeholder="8080" />
              </label>
            </div>
            <div class="settings-row">
              <label class="settings-field settings-field-grow">
                <span class="sat-target-label">信标地址</span>
                <input class="sat-f-target" value="127.0.0.1" placeholder="127.0.0.1" />
              </label>
              <label class="settings-field settings-field-port">
                <span>目标端口</span>
                <input class="sat-f-targetport" type="number" min="1" max="65535" placeholder="80" />
              </label>
            </div>
            <label class="settings-field sm-check">
              <input type="checkbox" class="sat-f-enabled" checked />
              启用
            </label>
            <div class="modal-footer">
              <button type="button" class="btn-secondary sat-form-cancel">取消</button>
              <button type="submit" class="btn-primary sat-form-submit">添加端口映射</button>
            </div>
          </form>
        </div>
      </div>
      <div class="sm-toast sat-toast" hidden></div>
    `,
    );

    this.overlay = root.querySelector('.satellite-overlay')!;
    this.detailOverlay = root.querySelector('.satellite-detail-overlay')!;
    this.listEl = root.querySelector('.sat-list')!;
    this.orphanBlockEl = root.querySelector('.sat-orphan-block')!;
    this.orphanListEl = root.querySelector('.sat-orphan-list')!;
    this.inviteOverlay = root.querySelector('.satellite-invite-overlay')!;
    this.inviteListEl = root.querySelector('.sat-invite-list')!;
    this.inviteNameEl = root.querySelector('.sat-invite-name')!;
    this.inviteHoursEl = root.querySelector('.sat-invite-hours')!;
    this.mapListEl = root.querySelector('.sat-map-list')!;
    this.mapsSectionEl = root.querySelector('.sat-maps-section')!;
    this.mapOverlay = root.querySelector('.satellite-map-overlay')!;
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
    root.querySelector('.sat-add-map')?.addEventListener('click', () => this.openMapForm());
    root.querySelector('.sat-map-close')?.addEventListener('click', () => this.closeMapForm());
    root.querySelector('.sat-form-cancel')?.addEventListener('click', () => this.closeMapForm());
    root.querySelector('.sat-map-form')?.addEventListener('submit', (ev) => {
      ev.preventDefault();
      void this.submitMapping();
    });
    bindBackdropDismiss(this.mapOverlay, () => this.closeMapForm());

    this.speedDownBtn.addEventListener('click', () => void this.startSpeed('down'));
    this.speedUpBtn.addEventListener('click', () => void this.startSpeed('up'));
    this.speedStopBtn.addEventListener('click', () => void this.stopSpeed());
    this.latencyBtn.addEventListener('click', () => void this.measureLatency());

    // 访问方向决定哪一侧在监听：地址标签随之切换
    this.mapOverlay.querySelector<HTMLSelectElement>('.sat-f-direction')?.addEventListener('change', () => this.syncDirectionLabels());
    this.syncDirectionLabels();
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
    this.mapOverlay.hidden = true;
    this.detailOverlay.hidden = true;
    this.current = null;
    if (this.speedPollTimer) {
      clearInterval(this.speedPollTimer);
      this.speedPollTimer = null;
    }
    this.resetForm();
    void this.refresh();
  }

  close(): void {
    this.overlay.hidden = true;
    this.mapOverlay.hidden = true;
    this.detailOverlay.hidden = true;
    this.current = null;
    this.resetForm();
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
      const fp = JSON.stringify([state.satellites, state.mappings, state.invites]);
      if (!force && fp === this.lastFp) return;
      this.lastFp = fp;
      const targetsFp = JSON.stringify(state.targets);
      if (force || targetsFp !== this.lastTargetsFp) {
        this.lastTargetsFp = targetsFp;
        this.renderTargets(state.targets);
      }
      this.renderList(state.satellites);
      this.renderOrphanMappings(state.mappings);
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
    const oss = [...new Set(targets.map((t) => t.os))];
    const keepOs = oss.includes(this.osSelect.value) ? this.osSelect.value : oss[0];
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
    const keepArch = this.archSelect.value;
    const archs = [...new Set(targets.map((t) => t.arch))];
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
                title="点击查看端口映射">
          <button type="button" class="sat-drag sm-drag-handle" draggable="true"
                  title="拖动排序" aria-label="拖动排序">${ICONS.grip}</button>
          <span class="sat-item-main">
            <span class="sat-item-head">
              <span class="sat-item-name">${badge} ${escapeHtml(s.name || s.id.slice(0, 8))}</span>
              <span class="sat-item-count">映射 ${s.mappings} 条</span>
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
        this.resetForm();
        this.renderDetail(this.state!);
        this.detailOverlay.hidden = false;
        // 进来时拉一次测速状态：如果这台正在测（或别的信标在测），界面要立刻反映
        void this.refreshSpeed();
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
        this.lastFp = JSON.stringify([res.satellites, this.state.mappings]);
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

  /** 所属信标已不存在的映射：列在面板底部，方便一眼看到并清理 */
  private renderOrphanMappings(mappings: SatelliteMapping[]): void {
    const orphans = mappings.filter((m) => m.orphan);
    this.orphanBlockEl.hidden = orphans.length === 0;
    if (orphans.length === 0) {
      this.orphanListEl.innerHTML = '';
      return;
    }
    this.orphanListEl.innerHTML = orphans
      .map(
        (m) => `<div class="sat-map-row sat-map-row-orphan" data-id="${escapeHtml(m.id)}">
          <div class="sat-map-main">
            <span class="sat-map-name">${escapeHtml(m.name)}</span>
            <span class="sat-map-dir">${DIRECTION_LABELS[m.direction]}</span>
          </div>
          <code class="sat-map-target">${escapeHtml(m.bind_addr)}:${m.bind_port} → ${escapeHtml(
            m.target_addr,
          )}:${m.target_port}</code>
          <span class="sat-chip sat-chip-stop">信标已不存在</span>
          <div class="sat-map-btns">
            <button type="button" class="btn-secondary sm-btn sm-btn-danger sat-orphan-del" title="删除">${ICONS.trash}</button>
          </div>
        </div>`,
      )
      .join('');
    this.orphanListEl.querySelectorAll<HTMLButtonElement>('.sat-orphan-del').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const id = btn.closest('.sat-map-row')?.getAttribute('data-id');
        const m = orphans.find((x) => x.id === id);
        if (!m) return;
        const ok = await confirmAction({
          title: '删除失效映射',
          message: `确定删除失效映射「${m.name}」？它的信标已经不存在，删掉不影响任何设备。`,
          confirmText: '删除',
          danger: true,
        });
        if (!ok) return;
        try {
          await satelliteApi.deleteMapping(m.id);
          this.showToast('已删除');
          await this.refresh();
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
        `已传 ${formatBytes(own.bytes)} · 用时 ${formatDuration(own.elapsed_ms)}`;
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
    this.speedStatEl.textContent = '点上面的按钮开始测速，点「停止测速」结束。';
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
    const maps = state.mappings.filter((m) => m.satellite_id === sat.id);
    this.renderSpeed();
    this.mapsSectionEl.hidden = false;
    this.mapListEl.innerHTML = maps
      .map((m) => {
        const dir = DIRECTION_LABELS[m.direction];
        const target = `${escapeHtml(m.bind_addr)}:${m.bind_port} → ${escapeHtml(m.target_addr)}:${m.target_port}`;
        return `<div class="sat-map-row" data-id="${escapeHtml(m.id)}">
          <div class="sat-map-main">
            <span class="sat-map-name">${escapeHtml(m.name)}</span>
            <span class="sat-map-dir">${dir}</span>
          </div>
          <code class="sat-map-target">${target}</code>
          ${statusChip(m)}
          ${sat.connected ? '' : `<span class="sat-chip sat-chip-wait">信标离线，重连后自动恢复</span>`}
          <div class="sat-map-btns">
            <button type="button" class="btn-secondary sm-btn sat-toggle" title="${m.enabled ? '停用' : '启用'}">${m.enabled ? ICONS.stop : ICONS.play}</button>
            <button type="button" class="btn-secondary sm-btn sat-edit" title="编辑">${ICONS.edit}</button>
            <button type="button" class="btn-secondary sm-btn sm-btn-danger sat-del" title="删除">${ICONS.trash}</button>
          </div>
        </div>`;
      })
      .join('');

    this.mapListEl.querySelectorAll<HTMLButtonElement>('.sat-toggle').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const m = maps.find((x) => x.id === btn.closest('.sat-map-row')?.getAttribute('data-id'));
        if (!m) return;
        try {
          await satelliteApi.toggleMapping(m.id, !m.enabled);
          await this.refresh();
        } catch (e) {
          this.showToast(e instanceof Error ? e.message : '操作失败', true);
        }
      });
    });
    this.mapListEl.querySelectorAll<HTMLButtonElement>('.sat-del').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const m = maps.find((x) => x.id === btn.closest('.sat-map-row')?.getAttribute('data-id'));
        if (!m) return;
        const ok = await confirmAction({
          title: '删除端口映射',
          message: `确定删除映射「${m.name}」？`,
          confirmText: '删除',
          danger: true,
        });
        if (!ok) return;
        try {
          await satelliteApi.deleteMapping(m.id);
          this.showToast('已删除');
          await this.refresh();
        } catch (e) {
          this.showToast(e instanceof Error ? e.message : '删除失败', true);
        }
      });
    });
    this.mapListEl.querySelectorAll<HTMLButtonElement>('.sat-edit').forEach((btn) => {
      btn.addEventListener('click', () => {
        const m = maps.find((x) => x.id === btn.closest('.sat-map-row')?.getAttribute('data-id'));
        if (m) {
          // 编辑模式：填值后直接显示配置框（不能再走 openMapForm，否则会复位成新增模式）
          this.fillForm(m);
          this.mapOverlay.hidden = false;
        }
      });
    });
  }

  // ---------- 映射表单 ----------

  /** 打开新增配置弹层（新增模式） */
  private openMapForm(): void {
    this.resetForm();
    this.mapOverlay.hidden = false;
  }

  /** 关闭配置弹层并复位表单 */
  private closeMapForm(): void {
    this.mapOverlay.hidden = true;
    this.resetForm();
  }

  /** 读地址：输入框里的地址 */
  private addrValue(sel: '.sat-f-bind' | '.sat-f-target'): string {
    return this.mapOverlay.querySelector<HTMLInputElement>(sel)!.value.trim();
  }

  /** 回填地址 */
  private setAddrValue(sel: '.sat-f-bind' | '.sat-f-target', value: string): void {
    this.mapOverlay.querySelector<HTMLInputElement>(sel)!.value = value;
  }

  /** 访问方向切换时更新两侧地址标签 */
  private syncDirectionLabels(): void {
    const dir = this.mapOverlay.querySelector<HTMLSelectElement>('.sat-f-direction')?.value;
    const bindLabel = this.mapOverlay.querySelector('.sat-bind-label');
    const targetLabel = this.mapOverlay.querySelector('.sat-target-label');
    if (!bindLabel || !targetLabel) return;
    const forward = dir === 'forward';
    bindLabel.textContent = forward ? '信标地址' : '服务端地址';
    targetLabel.textContent = forward ? '服务端地址' : '信标地址';
  }

  private fillForm(m: SatelliteMapping): void {
    this.editId = m.id;
    this.mapOverlay.querySelector<HTMLInputElement>('.sat-f-name')!.value = m.name;
    this.mapOverlay.querySelector<HTMLSelectElement>('.sat-f-direction')!.value = m.direction;
    this.setAddrValue('.sat-f-bind', m.bind_addr);
    this.mapOverlay.querySelector<HTMLInputElement>('.sat-f-bindport')!.value = String(m.bind_port);
    this.setAddrValue('.sat-f-target', m.target_addr);
    this.mapOverlay.querySelector<HTMLInputElement>('.sat-f-targetport')!.value = String(m.target_port);
    this.mapOverlay.querySelector<HTMLInputElement>('.sat-f-enabled')!.checked = m.enabled;
    this.mapOverlay.querySelector('.sat-map-title')!.textContent = '编辑端口映射';
    this.mapOverlay.querySelector<HTMLButtonElement>('.sat-form-submit')!.textContent = '保存修改';
    this.syncDirectionLabels();
  }

  private resetForm(): void {
    this.editId = null;
    const q = this.mapOverlay.querySelector.bind(this.mapOverlay);
    (q('.sat-f-name') as HTMLInputElement).value = '';
    (q('.sat-f-direction') as HTMLSelectElement).value = 'reverse';
    this.setAddrValue('.sat-f-bind', '127.0.0.1');
    (q('.sat-f-bindport') as HTMLInputElement).value = '';
    this.setAddrValue('.sat-f-target', '127.0.0.1');
    (q('.sat-f-targetport') as HTMLInputElement).value = '';
    (q('.sat-f-enabled') as HTMLInputElement).checked = true;
    this.mapOverlay.querySelector('.sat-map-title')!.textContent = '端口映射';
    this.mapOverlay.querySelector<HTMLButtonElement>('.sat-form-submit')!.textContent = '添加端口映射';
    this.syncDirectionLabels();
  }

  private async submitMapping(): Promise<void> {
    if (!this.current || this.busy) return;
    const q = this.mapOverlay.querySelector.bind(this.mapOverlay);
    const body = {
      satellite_id: this.current.id,
      name: (q('.sat-f-name') as HTMLInputElement).value,
      direction: (q('.sat-f-direction') as HTMLSelectElement).value as SatelliteMapping['direction'],
      bind_addr: this.addrValue('.sat-f-bind'),
      bind_port: Number((q('.sat-f-bindport') as HTMLInputElement).value),
      target_addr: this.addrValue('.sat-f-target'),
      target_port: Number((q('.sat-f-targetport') as HTMLInputElement).value),
      enabled: (q('.sat-f-enabled') as HTMLInputElement).checked,
    };
    if (!body.bind_addr || !body.target_addr) {
      this.showToast('请填写监听地址和目标地址', true);
      return;
    }
    if (!body.bind_port || !body.target_port) {
      this.showToast('请填写监听端口和目标端口', true);
      return;
    }
    this.busy = true;
    try {
      if (this.editId) await satelliteApi.updateMapping(this.editId, body);
      else await satelliteApi.createMapping(body);
      this.showToast(this.editId ? '映射已更新' : '映射已添加');
      this.closeMapForm();
      await this.refresh();
    } catch (e) {
      this.showToast(e instanceof Error ? e.message : '保存失败', true);
    } finally {
      this.busy = false;
    }
  }
}