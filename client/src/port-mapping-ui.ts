import { ICONS } from './icons';
import { bindBackdropDismiss } from './modal-backdrop';
import { confirmAction } from './confirm-dialog';
import {
  portMappingApi,
  type DeviceRef,
  type DeviceView,
  type PortMappingInput,
  type PortMappingState,
  type PortMappingView,
  type CloudflaredHoleView,
  type HoleDownloadView,
  type MappingMode,
} from './port-mapping-api';

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function deviceLabel(d: DeviceView): string {
  return d.name;
}

function formatBytes(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  let v = n;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
  return `${v.toFixed(i === 0 ? 0 : 1)} ${units[i]}`;
}

export class PortMappingUi {
  private listOverlay: HTMLElement;
  private formOverlay: HTMLElement;
  private listEl: HTMLElement;
  private emptyEl: HTMLElement;
  private toastEl: HTMLElement;
  private formTitle: HTMLElement;
  private formSubmit: HTMLButtonElement;
  private sourceSelect: HTMLSelectElement;
  private targetSelect: HTMLSelectElement;
  private bindLabel: HTMLElement;
  private targetLabel: HTMLElement;
  private modeSelect: HTMLSelectElement;
  private warnEl: HTMLElement;
  private holeOverlay: HTMLElement;
  private holePhaseEl: HTMLElement;
  private holeLogsEl: HTMLElement;
  private holeSuccessEl: HTMLElement;
  private holeErrorEl: HTMLElement;
  private holeHostnameEl: HTMLElement;
  private holeTargetTitleEl: HTMLElement;
  private holeSourceTitleEl: HTMLElement;
  private activeHoleId: string | null = null;
  private holeTimer: ReturnType<typeof setInterval> | null = null;
  private holeViewedStep: 'target' | 'source' | 'punch' | 'verify' | null = null;
  private holeTargetCmdEdited: string | null = null;
  private holeSourceCmdEdited: string | null = null;
  private state: PortMappingState | null = null;
  private editId: string | null = null;
  private editEnabled = true;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private toastTimer: ReturnType<typeof setTimeout> | null = null;
  private busy = false;
  private refreshing = false;
  private dragging = false;

  constructor(root: HTMLElement) {
    root.insertAdjacentHTML(
      'beforeend',
      `
      <div class="port-map-overlay modal-overlay" hidden>
        <div class="modal port-map-dialog" role="dialog" aria-labelledby="pm-title">
          <header class="modal-header sm-modal-header pm-header">
            <div class="modal-header-text">
              <h2 id="pm-title">端口映射</h2>
            </div>
            <div class="sm-header-actions">
              <button type="button" class="btn-add-ssh pm-add">+ 添加端口映射</button>
              <button type="button" class="modal-close pm-close" aria-label="关闭">${ICONS.close}</button>
            </div>
          </header>
          <div class="modal-body pm-body">
            <div class="sat-map-list pm-list"></div>
            <p class="pm-empty" hidden>还没有端口映射，点击「添加端口映射」创建。</p>
          </div>
        </div>
      </div>
      <div class="port-map-form-overlay modal-overlay" hidden>
        <div class="modal sat-map-dialog pm-form-dialog" role="dialog" aria-labelledby="pm-form-title">
          <header class="modal-header">
            <div class="modal-header-text">
              <h2 id="pm-form-title" class="pm-form-title">添加端口映射</h2>
            </div>
            <button type="button" class="modal-close pm-form-close" aria-label="关闭">${ICONS.close}</button>
          </header>
          <form class="sat-map-form pm-form modal-body">
            <label class="settings-field">
              <span>名称</span>
              <input class="pm-f-name" placeholder="如：家庭 NAS 面板" maxlength="64" />
            </label>
            <div class="settings-field">
              <span>访问方向</span>
              <div class="pm-route">
                <span class="pm-route-label">访问 →</span>
                <select class="pm-f-source" aria-label="源设备"></select>
                <span class="pm-route-label">→</span>
                <select class="pm-f-target" aria-label="目标设备"></select>
              </div>
              <p class="pm-route-hint">第一个设备负责监听端口，第二个设备是最终访问目标。</p>
            </div>
            <div class="pm-pair">
              <label class="settings-field">
                <span class="pm-bind-label">监听地址</span>
                <select class="pm-f-bind" aria-label="监听地址"></select>
              </label>
              <label class="settings-field">
                <span>监听端口</span>
                <input class="pm-f-bindport" type="number" min="1" max="65535" placeholder="8080" />
              </label>
            </div>
            <div class="pm-pair">
              <label class="settings-field">
                <span class="pm-target-label">目标地址</span>
                <input class="pm-f-targetaddr" value="127.0.0.1" placeholder="127.0.0.1" />
              </label>
              <label class="settings-field">
                <span>目标端口</span>
                <input class="pm-f-targetport" type="number" min="1" max="65535" placeholder="80" />
              </label>
            </div>
            <label class="settings-field">
              <span>连接方式</span>
              <select class="pm-f-mode" aria-label="连接方式">
                <option value="direct">直接映射</option>
                <option value="cloudflared">cloudflared 打洞</option>
              </select>
              <p class="pm-route-hint pm-mode-hint">直接映射由服务端桥接；打洞模式在源端运行 access、目标端运行 tunnel，支持信标 ↔ 信标。</p>
            </label>
            <p class="pm-warn" hidden></p>
            <div class="modal-footer">
              <button type="button" class="btn-secondary pm-form-cancel">取消</button>
              <button type="submit" class="btn-primary pm-form-submit">添加端口映射</button>
            </div>
          </form>
        </div>
      </div>
      <div class="sat-hole-progress-overlay modal-overlay pm-hole-overlay" hidden>
        <div class="modal satellite-dialog sat-hole-progress-dialog" role="dialog" aria-labelledby="pm-hole-title">
          <header class="modal-header sm-modal-header">
            <div class="modal-header-text">
              <h2 id="pm-hole-title">打洞进度</h2>
              <p class="sat-hole-phase pm-hole-phase">准备中…</p>
            </div>
            <div class="sm-header-actions">
              <button type="button" class="modal-close pm-hole-close" aria-label="关闭">${ICONS.close}</button>
            </div>
          </header>
          <div class="modal-body satellite-body">
            <div class="sat-hole-steps">
              <div class="sat-hole-step" data-step="target">1 · 目标端准备</div>
              <div class="sat-hole-step" data-step="source">2 · 源端准备</div>
              <div class="sat-hole-step" data-step="punch">3 · 打洞</div>
              <div class="sat-hole-step" data-step="verify">4 · 验证</div>
            </div>
            <div class="sat-hole-dl sat-hole-dl-target">
              <div class="sat-hole-dl-head"><strong class="pm-hole-target-title">目标端 cloudflared</strong><span class="sat-hole-dl-status">等待</span></div>
              <div class="sat-hole-bar"><span></span></div>
              <textarea class="sat-hole-cmd pm-hole-cmd-target" rows="3" spellcheck="false"></textarea>
              <div class="sat-hole-dl-actions">
                <button type="button" class="btn-primary pm-hole-dl-target">下载 cloudflared</button>
                <button type="button" class="btn-secondary pm-hole-copy-target">复制命令</button>
              </div>
            </div>
            <div class="sat-hole-dl sat-hole-dl-source">
              <div class="sat-hole-dl-head"><strong class="pm-hole-source-title">源端 cloudflared</strong><span class="sat-hole-dl-status">等待</span></div>
              <div class="sat-hole-bar"><span></span></div>
              <textarea class="sat-hole-cmd pm-hole-cmd-source" rows="3" spellcheck="false"></textarea>
              <div class="sat-hole-dl-actions">
                <button type="button" class="btn-primary pm-hole-dl-source">下载 cloudflared</button>
                <button type="button" class="btn-secondary pm-hole-copy-source">复制命令</button>
              </div>
            </div>
            <pre class="sat-hole-logs pm-hole-logs"></pre>
            <div class="sat-hole-success pm-hole-success" hidden>
              <p>打洞已连通：<code class="pm-hole-hostname"></code></p>
            </div>
            <p class="sat-hole-error pm-hole-error" hidden></p>
            <div class="modal-footer">
              <button type="button" class="btn-secondary pm-hole-stop">停止打洞</button>
            </div>
          </div>
        </div>
      </div>
      <div class="sm-toast pm-toast" hidden></div>
    `,
    );

    this.listOverlay = root.querySelector('.port-map-overlay')!;
    this.formOverlay = root.querySelector('.port-map-form-overlay')!;
    this.listEl = root.querySelector('.pm-list')!;
    this.emptyEl = root.querySelector('.pm-empty')!;
    this.toastEl = root.querySelector('.pm-toast')!;
    this.formTitle = root.querySelector('.pm-form-title')!;
    this.formSubmit = root.querySelector('.pm-form-submit')!;
    this.sourceSelect = root.querySelector('.pm-f-source')!;
    this.targetSelect = root.querySelector('.pm-f-target')!;
    this.bindLabel = root.querySelector('.pm-bind-label')!;
    this.targetLabel = root.querySelector('.pm-target-label')!;
    this.modeSelect = root.querySelector('.pm-f-mode')!;
    this.warnEl = root.querySelector('.pm-warn')!;
    this.holeOverlay = root.querySelector('.pm-hole-overlay')!;
    this.holePhaseEl = root.querySelector('.pm-hole-phase')!;
    this.holeLogsEl = root.querySelector('.pm-hole-logs')!;
    this.holeSuccessEl = root.querySelector('.pm-hole-success')!;
    this.holeErrorEl = root.querySelector('.pm-hole-error')!;
    this.holeHostnameEl = root.querySelector('.pm-hole-hostname')!;
    this.holeTargetTitleEl = root.querySelector('.pm-hole-target-title')!;
    this.holeSourceTitleEl = root.querySelector('.pm-hole-source-title')!;

    root.querySelector('.pm-close')?.addEventListener('click', () => this.close());
    root.querySelector('.pm-add')?.addEventListener('click', () => void this.openForm());
    root.querySelector('.pm-form-close')?.addEventListener('click', () => this.closeForm());
    root.querySelector('.pm-form-cancel')?.addEventListener('click', () => this.closeForm());
    root.querySelector('.pm-form')?.addEventListener('submit', (ev) => {
      ev.preventDefault();
      void this.submit();
    });
    this.sourceSelect.addEventListener('change', () => this.syncLabels());
    this.targetSelect.addEventListener('change', () => this.syncLabels());
    root.querySelector('.pm-f-bind')?.addEventListener('change', () => this.syncLabels());
    this.modeSelect.addEventListener('change', () => this.syncLabels());
    root.querySelector('.pm-hole-close')?.addEventListener('click', () => this.closeHoleProgress());
    bindBackdropDismiss(this.holeOverlay, () => this.closeHoleProgress());
    root.querySelector<HTMLTextAreaElement>('.pm-hole-cmd-target')?.addEventListener('input', (ev) => {
      this.holeTargetCmdEdited = (ev.currentTarget as HTMLTextAreaElement).value;
    });
    root.querySelector<HTMLTextAreaElement>('.pm-hole-cmd-source')?.addEventListener('input', (ev) => {
      this.holeSourceCmdEdited = (ev.currentTarget as HTMLTextAreaElement).value;
    });
    for (const el of this.holeOverlay.querySelectorAll<HTMLElement>('.sat-hole-step')) {
      el.addEventListener('click', () => {
        const step = el.dataset.step as 'target' | 'source' | 'punch' | 'verify' | undefined;
        if (step) this.viewHoleStep(step);
      });
    }
    root.querySelector('.pm-hole-dl-target')?.addEventListener('click', () => void this.downloadHolePart('target'));
    root.querySelector('.pm-hole-dl-source')?.addEventListener('click', () => void this.downloadHolePart('source'));
    root.querySelector('.pm-hole-copy-target')?.addEventListener('click', () => void this.copyHoleCommand('target'));
    root.querySelector('.pm-hole-copy-source')?.addEventListener('click', () => void this.copyHoleCommand('source'));
    root.querySelector('.pm-hole-stop')?.addEventListener('click', () => void this.stopHoleMapping());
    root.querySelector('.pm-hole-phase')?.addEventListener('click', () => {});

    bindBackdropDismiss(this.listOverlay, () => this.close());
    bindBackdropDismiss(this.formOverlay, () => this.closeForm());

    this.listEl.addEventListener('click', (ev) => {
      const btn = (ev.target as HTMLElement).closest<HTMLButtonElement>('button[data-action]');
      if (!btn) return;
      const row = btn.closest<HTMLElement>('[data-id]');
      const id = row?.dataset.id;
      if (!id) return;
      const mapping = this.state?.mappings.find((m) => m.id === id);
      if (!mapping) return;
      const action = btn.dataset.action;
      if (action === 'edit') void this.openForm(mapping);
      else if (action === 'delete') void this.remove(mapping);
      else if (action === 'toggle') void this.toggle(mapping);
      else if (action === 'hole') this.openHoleProgress(mapping);
    });
  }

  open(): void {
    this.listOverlay.hidden = false;
    void this.refresh();
    if (!this.pollTimer) {
      this.pollTimer = setInterval(() => void this.refresh(), 2000);
    }
  }

  close(): void {
    this.listOverlay.hidden = true;
    this.closeForm();
    this.closeHoleProgress();
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  }

  private closeForm(): void {
    this.formOverlay.hidden = true;
    this.editId = null;
    this.warnEl.hidden = true;
  }

  private async refresh(): Promise<void> {
    if (this.refreshing) return;
    this.refreshing = true;
    try {
      this.state = await portMappingApi.state();
      if (!this.dragging) this.renderList();
    } catch (e) {
      this.showToast(e instanceof Error ? e.message : '加载端口映射失败', true);
    } finally {
      this.refreshing = false;
    }
  }

  private renderList(): void {
    const list = this.state?.mappings ?? [];
    this.emptyEl.hidden = list.length > 0;
    this.listEl.innerHTML = list.map((m) => this.renderRow(m)).join('');
    this.bindDragSort();
  }

  private renderRow(m: PortMappingView): string {
    const source = deviceLabel(m.source);
    const target = deviceLabel(m.target);
    const route = `访问 → ${escapeHtml(source)}:${m.bind_port} → ${escapeHtml(target)}:${m.target_port}`;
    const endpoints = `源 ${escapeHtml(m.bind_addr)}:${m.bind_port} → 目标 ${escapeHtml(m.target_addr)}:${m.target_port}`;
    const chips: string[] = [];
    chips.push(`<span class="sat-chip pm-mode-chip">${m.mode === 'cloudflared' ? '打洞' : '直接'}</span>`);
    if (!m.enabled) chips.push('<span class="sat-chip sat-chip-stop">已停用</span>');
    else if (m.orphan) chips.push('<span class="sat-chip sat-chip-err">设备已删除</span>');
    else if (m.mode === 'cloudflared') {
      const h = m.hole;
      if (h?.phase === 'error') {
        chips.push(`<span class="sat-chip sat-chip-err" title="${escapeHtml(h.error ?? m.error ?? '')}">异常</span>`);
      } else if (h?.phase === 'running') {
        chips.push('<span class="sat-chip sat-chip-ok">运行中</span>');
      } else if (h?.active) {
        chips.push(`<span class="sat-chip sat-chip-wait">${h.step === 'punch' ? '打洞中' : h.step === 'verify' ? '验证中' : '准备中'}</span>`);
      } else {
        chips.push('<span class="sat-chip sat-chip-stop">待启动</span>');
      }
    } else if (m.status === 'error') {
      chips.push(
        `<span class="sat-chip sat-chip-err" title="${escapeHtml(m.error ?? '')}">异常</span>`,
      );
    } else if (m.status === 'waiting') {
      chips.push(
        `<span class="sat-chip sat-chip-wait" title="${escapeHtml(m.error ?? '')}">等待中</span>`,
      );
    } else {
      chips.push(
        `<span class="sat-chip sat-chip-ok">运行中${m.active_streams ? ` · ${m.active_streams} 流` : ''}</span>`,
      );
      if (m.target.kind === 'beacon' && !m.target.online) {
        chips.push('<span class="sat-chip sat-chip-wait">目标离线</span>');
      }
    }
    const errorLine = m.error
      ? `<div class="sat-map-dir pm-error" title="${escapeHtml(m.error)}">${escapeHtml(m.error)}</div>`
      : '';
    const toggleTitle = m.mode === 'cloudflared' ? (m.enabled ? '停止打洞' : '启动打洞') : (m.enabled ? '停用映射' : '启用映射');
    return `
      <div class="sat-map-row ${m.orphan ? 'sat-map-row-orphan' : ''}" data-id="${escapeHtml(m.id)}">
        <button type="button" class="btn-secondary sm-target-grip pm-drag" draggable="true" title="拖动排序" aria-label="拖动排序">${ICONS.grip}</button>
        <div class="sat-map-main">
          <div class="sat-map-name">${escapeHtml(m.name)} ${chips.join('')}</div>
          <div class="sat-map-dir">${route}</div>
          <div class="sat-map-target">${endpoints}</div>
          ${errorLine}
        </div>
        <div class="sat-map-btns">
          ${m.orphan ? '' : `${m.mode === 'cloudflared' && m.enabled ? `<button type="button" class="btn-secondary sm-btn pm-hole-open" data-action="hole" title="查看打洞进度" aria-label="查看打洞进度">${ICONS.activity}</button>` : ''}
          <button type="button" class="btn-secondary sm-btn pm-toggle" data-action="toggle" title="${toggleTitle}" aria-label="${toggleTitle}">${m.enabled ? ICONS.stop : ICONS.play}</button>
          <button type="button" class="btn-secondary sm-btn" data-action="edit" title="编辑" aria-label="编辑">${ICONS.edit}</button>`}
          <button type="button" class="btn-secondary sm-btn sm-btn-danger" data-action="delete" title="删除" aria-label="删除">${ICONS.trash}</button>
        </div>
      </div>
    `;
  }

  /** 拖动每行左侧把手调整映射顺序，松手后保存 */
  private bindDragSort(): void {
    let dragId: string | null = null;
    const rowOf = (id: string): HTMLElement | null =>
      this.listEl.querySelector(`.sat-map-row[data-id="${CSS.escape(id)}"]`);

    for (const handle of this.listEl.querySelectorAll('.pm-drag')) {
      handle.addEventListener('dragstart', (ev) => {
        const drag = ev as DragEvent;
        const row = (drag.currentTarget as HTMLElement).closest('.sat-map-row') as HTMLElement | null;
        dragId = row?.dataset.id || null;
        if (!dragId || !drag.dataTransfer) return;
        drag.dataTransfer.effectAllowed = 'move';
        drag.dataTransfer.setData('text/plain', dragId);
        row?.classList.add('sm-row-dragging');
        this.dragging = true;
      });

      const finish = (): void => {
        for (const row of this.listEl.querySelectorAll('.sat-map-row')) {
          row.classList.remove('sm-row-dragging');
        }
        const id = dragId;
        dragId = null;
        if (!id) {
          this.dragging = false;
          return;
        }
        const domOrder = [...this.listEl.querySelectorAll<HTMLElement>('.sat-map-row')]
          .map((row) => row.dataset.id)
          .filter((x): x is string => !!x);
        const saved = (this.state?.mappings ?? []).map((m) => m.id);
        if (domOrder.length > 0 && domOrder.join() !== saved.join()) {
          this.dragging = true;
          void this.persistOrder(domOrder);
        } else {
          this.dragging = false;
        }
      };

      handle.addEventListener('dragend', finish);
    }

    for (const row of this.listEl.querySelectorAll<HTMLElement>('.sat-map-row')) {
      row.addEventListener('dragover', (ev) => {
        if (!dragId) return;
        const target = ev.currentTarget as HTMLElement;
        const id = target.dataset.id;
        if (!id || id === dragId) return;
        const drag = ev as DragEvent;
        drag.preventDefault();
        if (drag.dataTransfer) drag.dataTransfer.dropEffect = 'move';
        const dragRow = rowOf(dragId);
        if (!dragRow) return;
        const rect = target.getBoundingClientRect();
        if (drag.clientY > rect.top + rect.height / 2) {
          if (dragRow !== target.nextElementSibling) target.after(dragRow);
        } else if (dragRow !== target.previousElementSibling) {
          target.before(dragRow);
        }
      });
      row.addEventListener('drop', (ev) => ev.preventDefault());
    }
  }

  private async persistOrder(order: string[]): Promise<void> {
    try {
      const res = await portMappingApi.reorder(order);
      if (this.state) this.state.mappings = res.mappings;
    } catch (e) {
      this.showToast(e instanceof Error ? e.message : '保存排序失败', true);
    } finally {
      this.dragging = false;
    }
    await this.refresh();
  }

  private async openForm(mapping?: PortMappingView): Promise<void> {
    if (!this.state) await this.refresh();
    const devices = this.state?.devices;
    if (!devices) return;
    this.editId = mapping?.id ?? null;
    this.editEnabled = mapping?.enabled ?? true;
    if (mapping?.orphan) {
      this.showToast('该映射引用的设备已删除，请重新选择源/目标设备', true);
    }
    this.formOverlay.hidden = false;
    const options = this.deviceOptions(devices);
    this.sourceSelect.innerHTML = options;
    this.targetSelect.innerHTML = options;
    const q = this.formOverlay.querySelector.bind(this.formOverlay);
    if (mapping) {
      (q('.pm-f-name') as HTMLInputElement).value = mapping.name;
      this.sourceSelect.value = this.deviceValue(mapping.source);
      this.targetSelect.value = this.deviceValue(mapping.target);
      const bindSelect = q('.pm-f-bind') as HTMLSelectElement;
      bindSelect.innerHTML = this.bindOptions(mapping.bind_addr);
      bindSelect.value = mapping.bind_addr;
      (q('.pm-f-bindport') as HTMLInputElement).value = String(mapping.bind_port);
      (q('.pm-f-targetaddr') as HTMLInputElement).value = mapping.target_addr;
      (q('.pm-f-targetport') as HTMLInputElement).value = String(mapping.target_port);
      this.modeSelect.value = mapping.mode;
      this.formTitle.textContent = '编辑端口映射';
      this.formSubmit.textContent = '保存修改';
    } else {
      (q('.pm-f-name') as HTMLInputElement).value = '';
      this.sourceSelect.value = 'local';
      const firstBeacon = devices.beacons[0];
      this.targetSelect.value = firstBeacon ? `beacon:${firstBeacon.id}` : 'local';
      const bindSelect = q('.pm-f-bind') as HTMLSelectElement;
      bindSelect.innerHTML = this.bindOptions();
      bindSelect.value = '127.0.0.1';
      (q('.pm-f-bindport') as HTMLInputElement).value = '';
      (q('.pm-f-targetaddr') as HTMLInputElement).value = '127.0.0.1';
      (q('.pm-f-targetport') as HTMLInputElement).value = '';
      this.modeSelect.value = 'direct';
      this.formTitle.textContent = '添加端口映射';
      this.formSubmit.textContent = '添加端口映射';
    }
    this.syncLabels();
    (q('.pm-f-name') as HTMLInputElement).focus();
  }

  /** 监听地址只给两个常用选项；编辑老数据时保留它原来的地址 */
  private bindOptions(current?: string): string {
    const addrs = ['127.0.0.1', '0.0.0.0'];
    if (current && !addrs.includes(current)) addrs.push(current);
    return addrs
      .map((a) => `<option value="${escapeHtml(a)}">${escapeHtml(a)}</option>`)
      .join('');
  }

  private deviceOptions(devices: PortMappingState['devices']): string {
    const parts = [`<option value="local">${escapeHtml(devices.local.name)}</option>`];
    if (devices.beacons.length > 0) {
      parts.push('<optgroup label="信标">');
      for (const b of devices.beacons) {
        parts.push(`<option value="beacon:${escapeHtml(b.id)}">${escapeHtml(b.name)}</option>`);
      }
      parts.push('</optgroup>');
    }
    return parts.join('');
  }

  private deviceValue(ref: DeviceView): string {
    return ref.kind === 'local' ? 'local' : `beacon:${ref.id}`;
  }

  private selectedDevice(select: HTMLSelectElement): DeviceRef {
    if (select.value === 'local') return { kind: 'local' };
    if (select.value.startsWith('beacon:')) {
      return { kind: 'beacon', satelliteId: select.value.slice('beacon:'.length) };
    }
    return { kind: 'local' };
  }

  private syncLabels(): void {
    const source = this.selectedDevice(this.sourceSelect);
    const target = this.selectedDevice(this.targetSelect);
    this.bindLabel.textContent = source.kind === 'local' ? '本机监听地址' : '信标监听地址';
    this.targetLabel.textContent = target.kind === 'local' ? '本机目标地址' : '信标目标地址';
    const bind = (this.formOverlay.querySelector('.pm-f-bind') as HTMLSelectElement)?.value;
    const warns: string[] = [];
    if (bind === '0.0.0.0' || bind === '::') {
      warns.push('监听 0.0.0.0 会暴露到所有网卡，请确认防火墙和访问鉴权。');
    }
    if (this.modeSelect.value === 'cloudflared') {
      if (source.kind === 'local' && target.kind === 'local') {
        warns.push('打洞模式至少需要一端是信标；本机到本机请用直接映射。');
      } else if (source.kind === 'beacon' && target.kind === 'beacon' && source.satelliteId === target.satelliteId) {
        warns.push('打洞模式的源和目标不能是同一台信标。');
      }
    }
    this.warnEl.textContent = warns.join('');
    this.warnEl.hidden = warns.length === 0;
  }

  private async submit(): Promise<void> {
    if (this.busy) return;
    const q = this.formOverlay.querySelector.bind(this.formOverlay);
    const source = this.selectedDevice(this.sourceSelect);
    const target = this.selectedDevice(this.targetSelect);
    const bindAddr = (q('.pm-f-bind') as HTMLSelectElement).value;
    const targetAddr = (q('.pm-f-targetaddr') as HTMLInputElement).value.trim();
    const bindPort = Number((q('.pm-f-bindport') as HTMLInputElement).value);
    const targetPort = Number((q('.pm-f-targetport') as HTMLInputElement).value);
    if (!bindAddr || !targetAddr) {
      this.showToast('请填写监听地址和目标地址', true);
      return;
    }
    if (!bindPort || !targetPort) {
      this.showToast('请填写监听端口和目标端口', true);
      return;
    }
    const mode: MappingMode = this.modeSelect.value === 'cloudflared' ? 'cloudflared' : 'direct';
    const body: PortMappingInput = {
      name: (q('.pm-f-name') as HTMLInputElement).value,
      mode,
      source,
      bind_addr: bindAddr,
      bind_port: bindPort,
      target,
      target_addr: targetAddr,
      target_port: targetPort,
      enabled: this.editId ? this.editEnabled : true,
    };
    this.busy = true;
    this.formSubmit.disabled = true;
    try {
      if (this.editId) await portMappingApi.update(this.editId, body);
      else await portMappingApi.create(body);
      this.showToast(this.editId ? '映射已更新' : '映射已添加');
      this.closeForm();
      await this.refresh();
    } catch (e) {
      this.showToast(e instanceof Error ? e.message : '保存失败', true);
    } finally {
      this.busy = false;
      this.formSubmit.disabled = false;
    }
  }

  private async remove(mapping: PortMappingView): Promise<void> {
    const yes = await confirmAction({
      title: '删除端口映射',
      message: `确定删除映射「${mapping.name}」？删除后监听端口会立即释放。`,
      confirmText: '删除',
      danger: true,
    });
    if (!yes) return;
    try {
      await portMappingApi.remove(mapping.id);
      this.showToast('映射已删除');
      await this.refresh();
    } catch (e) {
      this.showToast(e instanceof Error ? e.message : '删除失败', true);
    }
  }

  private async toggle(mapping: PortMappingView): Promise<void> {
    try {
      if (mapping.mode === 'cloudflared') {
        if (mapping.enabled) {
          await portMappingApi.toggle(mapping.id, false);
          if (this.activeHoleId === mapping.id) this.closeHoleProgress();
          this.showToast('打洞已停止');
          await this.refresh();
        } else {
          await portMappingApi.toggle(mapping.id, true);
          await this.refresh();
          const updated = this.state?.mappings.find((x) => x.id === mapping.id) ?? mapping;
          this.openHoleProgress(updated);
        }
        return;
      }
      await portMappingApi.toggle(mapping.id, !mapping.enabled);
      this.showToast(mapping.enabled ? '映射已停用' : '映射已启用');
      await this.refresh();
    } catch (e) {
      this.showToast(e instanceof Error ? e.message : '操作失败', true);
    }
  }

  private openHoleProgress(mapping: PortMappingView): void {
    this.activeHoleId = mapping.id;
    this.holeViewedStep = null;
    this.holeTargetCmdEdited = null;
    this.holeSourceCmdEdited = null;
    this.holeTargetTitleEl.textContent = `目标端 cloudflared · ${mapping.target.name}`;
    this.holeSourceTitleEl.textContent = `源端 cloudflared · ${mapping.source.name}`;
    this.holeOverlay.hidden = false;
    if (mapping.hole) this.renderHoleProgress(mapping.hole);
    void this.refreshHoleProgress();
    if (!this.holeTimer) {
      this.holeTimer = setInterval(() => void this.refreshHoleProgress(), 500);
    }
  }

  private closeHoleProgress(): void {
    this.holeOverlay.hidden = true;
    this.activeHoleId = null;
    this.holeViewedStep = null;
    this.holeTargetCmdEdited = null;
    this.holeSourceCmdEdited = null;
    if (this.holeTimer) {
      clearInterval(this.holeTimer);
      this.holeTimer = null;
    }
  }

  private async refreshHoleProgress(): Promise<void> {
    const id = this.activeHoleId;
    if (!id) return;
    try {
      const res = await portMappingApi.hole(id);
      if (this.activeHoleId === id) this.renderHoleProgress(res.hole);
      const mapping = this.state?.mappings.find((m) => m.id === id);
      if (mapping) mapping.hole = res.hole;
    } catch {
      /* ignore */
    }
  }

  private viewHoleStep(step: 'target' | 'source' | 'punch' | 'verify'): void {
    const id = this.activeHoleId;
    if (!id) return;
    const hole = this.state?.mappings.find((m) => m.id === id)?.hole;
    if (!hole) return;
    const order = ['target', 'source', 'punch', 'verify'] as const;
    const maxView = hole.step === 'done' ? 3 : Math.max(0, order.indexOf(hole.step));
    if (order.indexOf(step) > maxView) return;
    this.holeViewedStep = step;
    this.renderHoleProgress(hole);
  }

  private updateDownloadView(prefix: string, dl: HoleDownloadView): void {
    const root = this.holeOverlay;
    const status = root.querySelector<HTMLElement>(`${prefix} .sat-hole-dl-status`);
    const bar = root.querySelector<HTMLElement>(`${prefix} .sat-hole-bar span`);
    const label =
      dl.status === 'done' || dl.status === 'exists' ? '完成'
        : dl.status === 'downloading' ? `${dl.percent.toFixed(1)}%`
          : dl.status === 'error' ? '失败' : '等待';
    if (status) {
      status.textContent = dl.total > 0 ? `${label}（${formatBytes(dl.downloaded)} / ${formatBytes(dl.total)}）` : label;
      status.classList.toggle('is-error', dl.status === 'error');
    }
    if (bar) bar.style.width = `${Math.max(0, Math.min(100, dl.percent))}%`;
  }

  private renderHoleProgress(hole: CloudflaredHoleView): void {
    this.holePhaseEl.textContent = `${hole.phase === 'running' ? '运行中' : hole.phase === 'error' ? '失败' : hole.phase === 'stopped' ? '已停止' : '准备中'}${hole.error ? `：${hole.error}` : ''}`;
    const order = ['target', 'source', 'punch', 'verify'] as const;
    const stepIndex = hole.step === 'done' ? order.length : order.indexOf(hole.step);
    const maxView = hole.step === 'done' ? 3 : Math.max(0, stepIndex);
    let viewedIndex = this.holeViewedStep ? order.indexOf(this.holeViewedStep) : maxView;
    if (viewedIndex < 0 || viewedIndex > maxView) {
      viewedIndex = maxView;
      this.holeViewedStep = null;
    }
    const viewedStep = order[viewedIndex];
    for (const el of this.holeOverlay.querySelectorAll<HTMLElement>('.sat-hole-step')) {
      const idx = order.indexOf(el.dataset.step as (typeof order)[number]);
      el.classList.toggle('is-done', idx < stepIndex || hole.step === 'done');
      el.classList.toggle('is-active', idx === stepIndex && hole.step !== 'done');
      el.classList.toggle('is-error', idx === stepIndex && hole.phase === 'error');
      el.classList.toggle('is-clickable', idx <= maxView);
      el.classList.toggle('is-viewing', idx === viewedIndex);
    }
    const targetBlock = this.holeOverlay.querySelector<HTMLElement>('.sat-hole-dl-target');
    const sourceBlock = this.holeOverlay.querySelector<HTMLElement>('.sat-hole-dl-source');
    if (targetBlock) targetBlock.hidden = viewedStep !== 'target';
    if (sourceBlock) sourceBlock.hidden = viewedStep !== 'source';
    this.updateDownloadView('.sat-hole-dl-target', hole.target_download);
    this.updateDownloadView('.sat-hole-dl-source', hole.source_download);
    const targetCmd = this.holeOverlay.querySelector<HTMLTextAreaElement>('.pm-hole-cmd-target');
    const sourceCmd = this.holeOverlay.querySelector<HTMLTextAreaElement>('.pm-hole-cmd-source');
    if (targetCmd && this.holeTargetCmdEdited === null) targetCmd.value = hole.target_command;
    if (sourceCmd && this.holeSourceCmdEdited === null) sourceCmd.value = hole.source_command;
    const targetBtn = this.holeOverlay.querySelector<HTMLButtonElement>('.pm-hole-dl-target');
    const sourceBtn = this.holeOverlay.querySelector<HTMLButtonElement>('.pm-hole-dl-source');
    if (targetBtn) {
      targetBtn.disabled = hole.target_ready || hole.phase === 'downloading' || hole.step !== 'target';
      targetBtn.textContent = hole.target_ready ? '已安装' : hole.step === 'target' ? '下载 cloudflared' : '已完成';
    }
    if (sourceBtn) {
      sourceBtn.disabled = hole.source_ready || hole.phase === 'downloading' || hole.step !== 'source';
      sourceBtn.textContent = hole.source_ready ? '已安装' : hole.step === 'source' ? '下载 cloudflared' : '已完成';
    }
    this.holeLogsEl.hidden = viewedStep !== 'punch' && viewedStep !== 'verify';
    this.holeLogsEl.textContent = hole.logs.join('\n');
    this.holeLogsEl.scrollTop = this.holeLogsEl.scrollHeight;
    this.holeHostnameEl.textContent = hole.hostname ?? '—';
    this.holeSuccessEl.hidden = hole.phase !== 'running';
    this.holeErrorEl.hidden = hole.phase !== 'error';
    this.holeErrorEl.textContent = hole.error ?? '';
  }

  private async downloadHolePart(side: 'target' | 'source'): Promise<void> {
    const id = this.activeHoleId;
    if (!id) return;
    try {
      const mapping = this.state?.mappings.find((m) => m.id === id);
      const command = side === 'target'
        ? (this.holeTargetCmdEdited ?? mapping?.hole?.target_command ?? '')
        : (this.holeSourceCmdEdited ?? mapping?.hole?.source_command ?? '');
      const res = await portMappingApi.downloadHole(id, side, command);
      this.renderHoleProgress(res.hole);
      await portMappingApi.toggle(id, true);
      await this.refresh();
      await this.refreshHoleProgress();
    } catch (e) {
      this.showToast(e instanceof Error ? e.message : '安装失败', true);
    }
  }

  private async copyHoleCommand(side: 'target' | 'source'): Promise<void> {
    const command = this.holeOverlay.querySelector<HTMLTextAreaElement>(
      side === 'target' ? '.pm-hole-cmd-target' : '.pm-hole-cmd-source',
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

  private async stopHoleMapping(): Promise<void> {
    const id = this.activeHoleId;
    if (!id) return;
    try {
      await portMappingApi.toggle(id, false);
      await portMappingApi.stopHole(id).catch(() => undefined);
      this.closeHoleProgress();
      await this.refresh();
      this.showToast('打洞已停止');
    } catch (e) {
      this.showToast(e instanceof Error ? e.message : '停止失败', true);
    }
  }

  private showToast(message: string, danger = false): void {
    this.toastEl.textContent = message;
    this.toastEl.classList.toggle('sm-toast-error', danger);
    this.toastEl.hidden = false;
    if (this.toastTimer) clearTimeout(this.toastTimer);
    this.toastTimer = setTimeout(() => {
      this.toastEl.hidden = true;
    }, 2600);
  }
}