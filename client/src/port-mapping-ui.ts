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
  private warnEl: HTMLElement;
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
            <p class="pm-warn" hidden></p>
            <div class="modal-footer">
              <button type="button" class="btn-secondary pm-form-cancel">取消</button>
              <button type="submit" class="btn-primary pm-form-submit">添加端口映射</button>
            </div>
          </form>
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
    this.warnEl = root.querySelector('.pm-warn')!;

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
    if (!m.enabled) chips.push('<span class="sat-chip sat-chip-stop">已停用</span>');
    else if (m.orphan) chips.push('<span class="sat-chip sat-chip-err">设备已删除</span>');
    else if (m.status === 'error') {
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
    const toggleLabel = m.enabled ? '停用' : '启用';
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
          ${m.orphan ? '' : `<button type="button" class="btn-secondary pm-toggle" data-action="toggle">${toggleLabel}</button>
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
    const body: PortMappingInput = {
      name: (q('.pm-f-name') as HTMLInputElement).value,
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
      await portMappingApi.toggle(mapping.id, !mapping.enabled);
      this.showToast(mapping.enabled ? '映射已停用' : '映射已启用');
      await this.refresh();
    } catch (e) {
      this.showToast(e instanceof Error ? e.message : '操作失败', true);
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