/** 文件传输弹层：左右两个设备（本机 / SSH / 信标）+ 文件树 + 方向按钮 + 任务列表 */
import { ICONS } from './icons';
import { bindBackdropDismiss } from './modal-backdrop';
import { confirmAction } from './confirm-dialog';
import {
  fileTransferApi,
  type DeviceOption,
  type DeviceRef,
  type FsEntry,
  type JobSide,
  type TransferJob,
  type TransferMode,
} from './file-transfer-api';

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function formatBytes(n: number | null): string {
  if (n === null || !Number.isFinite(n)) return '—';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`;
  return `${(n / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

function formatRate(bps: number): string {
  if (!Number.isFinite(bps) || bps <= 0) return '';
  if (bps < 1024) return `${bps.toFixed(0)} B/s`;
  if (bps < 1024 * 1024) return `${(bps / 1024).toFixed(0)} KB/s`;
  return `${(bps / 1024 / 1024).toFixed(1)} MB/s`;
}

function baseName(p: string): string {
  const idx = Math.max(p.lastIndexOf('/'), p.lastIndexOf('\\'));
  return idx < 0 ? p : p.slice(idx + 1);
}

function joinPath(dir: string, name: string, sep: string): string {
  if (!dir) return name;
  const last = dir[dir.length - 1];
  if (last === '/' || last === '\\') return dir + name;
  return dir + (sep || '/') + name;
}

function parentPath(p: string): string {
  const idx = Math.max(p.lastIndexOf('/'), p.lastIndexOf('\\'));
  if (idx < 0) return p;
  if (idx === 0) return p.slice(0, 1);
  return p.slice(0, idx);
}

const STATE_LABEL: Record<string, string> = {
  queued: '排队中',
  running: '传输中',
  paused: '已暂停',
  interrupted: '已中断',
  done: '完成',
  failed: '失败',
  cancelled: '已取消',
};

const MODE_LABEL: Record<string, string> = {
  file: '文件',
  'tree-per-file': '逐文件',
  'tree-compressed': '压缩',
};

interface SideState {
  deviceId: string;
  device: DeviceRef | null;
  password: string;
  path: string;
  sep: string;
  entries: FsEntry[];
  selected: FsEntry | null;
  loading: boolean;
  error: string | null;
}

export class FileTransferUi {
  private root: HTMLElement;
  private overlay: HTMLElement;
  private modeOverlay: HTMLElement;
  private toastEl: HTMLElement;
  private sides: Record<'left' | 'right', SideState> = {
    left: this.emptySide(),
    right: this.emptySide(),
  };
  private devices: DeviceOption[] = [];
  private jobs: TransferJob[] = [];
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private rememberMode: TransferMode | null =
    (localStorage.getItem('bt-ft-mode') as TransferMode) || null;
  private pendingMode: { src: SideState; dst: SideState; side: 'left' | 'right' } | null = null;
  private busy = false;

  constructor(root: HTMLElement) {
    this.root = root;
    root.insertAdjacentHTML(
      'beforeend',
      `
      <div class="ft-overlay modal-overlay" hidden>
        <div class="modal ft-dialog" role="dialog" aria-labelledby="ft-title">
          <header class="modal-header sm-modal-header">
            <div class="modal-header-text"><h2 id="ft-title">文件传输</h2></div>
            <div class="sm-header-actions">
              <button type="button" class="modal-close ft-close" aria-label="关闭">${ICONS.close}</button>
            </div>
          </header>
          <div class="ft-body">
            <div class="ft-panes">
              ${this.paneHtml('left')}
              <div class="ft-arrows">
                <button type="button" class="ft-arrow ft-arrow-right" title="左侧选中项 → 右侧" aria-label="传到右侧">→</button>
                <button type="button" class="ft-arrow ft-arrow-left" title="右侧选中项 → 左侧" aria-label="传到左侧">←</button>
              </div>
              ${this.paneHtml('right')}
            </div>
            <section class="ft-jobs">
              <div class="ft-jobs-head">
                <span class="ft-jobs-title">传输任务</span>
                <div class="ft-jobs-actions">
                  <button type="button" class="btn-secondary sm-btn-text" data-ft="pause-all">全部暂停</button>
                  <button type="button" class="btn-secondary sm-btn-text" data-ft="resume-all">全部开始</button>
                  <button type="button" class="btn-secondary sm-btn-text" data-ft="cancel-all">全部取消</button>
                  <button type="button" class="btn-secondary sm-btn-text" data-ft="clear-finished">清除已完成</button>
                </div>
              </div>
              <div class="ft-jobs-list"></div>
            </section>
          </div>
          <div class="sm-toast ft-toast" hidden></div>
        </div>
      </div>
      <div class="ft-mode-overlay modal-overlay" hidden>
        <div class="modal ft-mode-dialog" role="dialog" aria-labelledby="ft-mode-title">
          <header class="modal-header">
            <div class="modal-header-text"><h2 id="ft-mode-title">传输文件夹</h2></div>
          </header>
          <div class="modal-body">
            <p class="ft-mode-src"></p>
            <label class="ft-mode-option">
              <input type="radio" name="ft-mode" value="tree-per-file" />
              <span><b>逐个文件传输（推荐）</b><small>能看到每个文件的进度，支持断点续传</small></span>
            </label>
            <label class="ft-mode-option">
              <input type="radio" name="ft-mode" value="tree-compressed" />
              <span><b>压缩传输（tar）</b><small>小文件多时更快，但中断后只能从头重传</small></span>
            </label>
            <label class="ft-mode-remember">
              <input type="checkbox" class="ft-mode-remember-box" /> 记住我的选择
            </label>
            <div class="ft-mode-actions">
              <button type="button" class="btn-secondary ft-mode-cancel">取消</button>
              <button type="button" class="btn-primary ft-mode-ok">开始传输</button>
            </div>
          </div>
        </div>
      </div>
    `,
    );

    this.overlay = root.querySelector('.ft-overlay')!;
    this.modeOverlay = root.querySelector('.ft-mode-overlay')!;
    this.toastEl = root.querySelector('.ft-toast')!;

    root.querySelector('.ft-close')?.addEventListener('click', () => this.close());
    bindBackdropDismiss(this.overlay, () => this.close());
    bindBackdropDismiss(this.modeOverlay, () => this.closeModeDialog());
    root.querySelector('.ft-mode-cancel')?.addEventListener('click', () => this.closeModeDialog());
    root.querySelector('.ft-mode-ok')?.addEventListener('click', () => void this.confirmModeDialog());

    for (const side of ['left', 'right'] as const) this.bindSide(side);

    root.querySelector('.ft-arrow-right')?.addEventListener('click', () => void this.startTransfer('left'));
    root.querySelector('.ft-arrow-left')?.addEventListener('click', () => void this.startTransfer('right'));
    for (const btn of this.root.querySelectorAll<HTMLButtonElement>('[data-ft]')) {
      btn.addEventListener('click', () => void this.bulkAction(btn.dataset.ft as string));
    }
  }

  private emptySide(): SideState {
    return {
      deviceId: '',
      device: null,
      password: '',
      path: '',
      sep: '/',
      entries: [],
      selected: null,
      loading: false,
      error: null,
    };
  }

  private paneHtml(side: 'left' | 'right'): string {
    return `
      <section class="ft-pane" data-side="${side}">
        <div class="ft-pane-head">
          <select class="form-input ft-device" aria-label="选择设备"></select>
          <input class="form-input ft-password" type="password" placeholder="SSH 密码" hidden />
        </div>
        <div class="ft-pathbar">
          <button type="button" class="btn-secondary sm-btn ft-up" title="上一级">↑</button>
          <input class="form-input ft-path" spellcheck="false" placeholder="路径" />
          <button type="button" class="btn-secondary sm-btn-text ft-go">转到</button>
        </div>
        <div class="ft-tree" role="listbox" aria-label="文件列表"></div>
        <div class="ft-pane-foot">已选：<span class="ft-selected">未选择</span></div>
      </section>`;
  }

  private bindSide(side: 'left' | 'right'): void {
    const el = this.overlay.querySelector<HTMLElement>(`.ft-pane[data-side="${side}"]`)!;
    el.querySelector<HTMLSelectElement>('.ft-device')!.addEventListener('change', (ev) => {
      const id = (ev.target as HTMLSelectElement).value;
      void this.selectDevice(side, id);
    });
    el.querySelector<HTMLInputElement>('.ft-password')!.addEventListener('change', () => {
      this.sides[side].password = el.querySelector<HTMLInputElement>('.ft-password')!.value;
    });
    el.querySelector<HTMLButtonElement>('.ft-up')!.addEventListener('click', () => {
      const st = this.sides[side];
      if (!st.path) return;
      void this.navigate(side, parentPath(st.path));
    });
    el.querySelector<HTMLButtonElement>('.ft-go')!.addEventListener('click', () => {
      const input = el.querySelector<HTMLInputElement>('.ft-path')!;
      void this.navigate(side, input.value.trim());
    });
    el.querySelector<HTMLInputElement>('.ft-path')!.addEventListener('keydown', (ev) => {
      if (ev.key !== 'Enter') return;
      ev.preventDefault();
      const input = el.querySelector<HTMLInputElement>('.ft-path')!;
      void this.navigate(side, input.value.trim());
    });
  }

  open(): void {
    this.overlay.hidden = false;
    void this.init();
    this.pollTimer = setInterval(() => void this.pollJobs(), 1500);
  }

  close(): void {
    this.overlay.hidden = true;
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  }

  private async init(): Promise<void> {
    try {
      const res = await fileTransferApi.devices();
      this.devices = res.devices;
      for (const side of ['left', 'right'] as const) this.renderDeviceSelect(side);
      // 默认：左边本机，右边第一个信标（没有就 SSH）
      if (!this.sides.left.deviceId) {
        await this.selectDevice('left', this.devices[0]?.id ?? '');
      }
      if (!this.sides.right.deviceId) {
        const right =
          this.devices.find((d) => d.kind === 'beacon' && d.online) ??
          this.devices.find((d) => d.kind === 'ssh') ??
          this.devices[1] ??
          this.devices[0];
        if (right) await this.selectDevice('right', right.id);
      }
      await this.pollJobs();
    } catch (e) {
      this.toast(e instanceof Error ? e.message : '加载设备失败', true);
    }
  }

  private renderDeviceSelect(side: 'left' | 'right'): void {
    const st = this.sides[side];
    const sel = this.overlay.querySelector<HTMLSelectElement>(
      `.ft-pane[data-side="${side}"] .ft-device`,
    )!;
    sel.innerHTML = this.devices
      .map((d) => {
        const label = `${d.kind === 'local' ? '💻' : d.kind === 'ssh' ? '🔗' : '📡'} ${d.name}${
          d.online ? '' : '（不可用）'
        }`;
        return `<option value="${escapeHtml(d.id)}" ${d.id === st.deviceId ? 'selected' : ''}${
          d.online ? '' : ' disabled'
        }>${escapeHtml(label)}</option>`;
      })
      .join('');
    if (st.deviceId) sel.value = st.deviceId;
  }

  private async selectDevice(side: 'left' | 'right', id: string): Promise<void> {
    const st = this.sides[side];
    const dev = this.devices.find((d) => d.id === id);
    if (!dev) return;
    st.deviceId = id;
    st.device = dev.ref;
    st.selected = null;
    st.entries = [];
    st.error = null;
    st.path = '';
    this.renderDeviceSelect(side);
    const sel = this.overlay.querySelector<HTMLSelectElement>(
      `.ft-pane[data-side="${side}"] .ft-device`,
    )!;
    sel.value = id;
    // 私钥认证 / 系统私钥认证不需要密码，别显示密码框
    const needPassword = dev.kind === 'ssh' && Boolean(dev.needsPassword);
    const pw = this.overlay.querySelector<HTMLInputElement>(`.ft-pane[data-side="${side}"] .ft-password`)!;
    pw.hidden = !needPassword;
    pw.value = needPassword ? st.password : '';
    if (!dev.online) {
      st.error = dev.reason ?? '设备不可用';
      this.renderSide(side);
      return;
    }
    await this.navigate(side, '');
  }

  private async navigate(side: 'left' | 'right', target: string): Promise<void> {
    const st = this.sides[side];
    if (!st.device || st.loading) return;
    st.loading = true;
    st.error = null;
    this.renderSide(side);
    try {
      const res = await fileTransferApi.list(st.device, target, st.password);
      st.path = res.path;
      st.sep = res.sep || '/';
      st.entries = res.entries;
      st.selected = null;
    } catch (e) {
      st.error = e instanceof Error ? e.message : '列目录失败';
    } finally {
      st.loading = false;
      this.renderSide(side);
      this.syncArrows();
    }
  }

  private renderSide(side: 'left' | 'right'): void {
    const st = this.sides[side];
    const el = this.overlay.querySelector<HTMLElement>(`.ft-pane[data-side="${side}"]`)!;
    el.querySelector<HTMLInputElement>('.ft-path')!.value = st.path;
    const tree = el.querySelector<HTMLElement>('.ft-tree')!;
    if (st.error) {
      tree.innerHTML = `<p class="ft-tree-hint">${escapeHtml(st.error)}</p>`;
    } else if (st.loading && st.entries.length === 0) {
      tree.innerHTML = `<p class="ft-tree-hint">加载中…</p>`;
    } else if (st.entries.length === 0) {
      tree.innerHTML = `<p class="ft-tree-hint">（空目录）</p>`;
    } else {
      tree.innerHTML = st.entries
        .map((e) => {
          const selected = st.selected?.name === e.name && st.selected?.type === e.type;
          const icon = e.type === 'dir' ? '📁' : '📄';
          return `<div class="ft-row${selected ? ' ft-row-selected' : ''}" data-name="${escapeHtml(
            e.name,
          )}" data-type="${e.type}" role="option" aria-selected="${selected}">
            <span class="ft-row-name">${icon} ${escapeHtml(e.name)}</span>
            <span class="ft-row-meta">${e.type === 'dir' ? '' : formatBytes(e.size)}</span>
          </div>`;
        })
        .join('');
      for (const row of tree.querySelectorAll<HTMLElement>('.ft-row')) {
        const name = row.dataset.name ?? '';
        const type = row.dataset.type as 'file' | 'dir';
        row.addEventListener('click', () => {
          st.selected = st.entries.find((e) => e.name === name) ?? null;
          this.renderSide(side);
          this.syncArrows();
        });
        row.addEventListener('dblclick', () => {
          if (type === 'dir') void this.navigate(side, joinPath(st.path, name, st.sep));
        });
      }
    }
    const selectedText = st.selected
      ? `${st.selected.name}（${st.selected.type === 'dir' ? '文件夹' : formatBytes(st.selected.size)}）`
      : '未选择';
    el.querySelector<HTMLElement>('.ft-selected')!.textContent = selectedText;
  }

  private syncArrows(): void {
    const left = this.sides.left;
    const right = this.sides.right;
    const leftOk = Boolean(left.selected && right.device && this.deviceOnline(right));
    const rightOk = Boolean(right.selected && left.device && this.deviceOnline(left));
    this.overlay.querySelector<HTMLButtonElement>('.ft-arrow-right')!.disabled = !leftOk;
    this.overlay.querySelector<HTMLButtonElement>('.ft-arrow-left')!.disabled = !rightOk;
  }

  private deviceOnline(st: SideState): boolean {
    const dev = this.devices.find((d) => d.id === st.deviceId);
    return Boolean(dev?.online);
  }

  private sideToJobSide(st: SideState): JobSide | null {
    if (!st.device || !st.selected) return null;
    const dev = this.devices.find((d) => d.id === st.deviceId);
    return {
      device: st.device,
      deviceName: dev?.name ?? '设备',
      path: joinPath(st.path, st.selected.name, st.sep),
    };
  }

  /** 按方向按钮：src 侧选中项传到 dst 侧选中项（文件夹则放进去，文件则覆盖它） */
  private async startTransfer(from: 'left' | 'right'): Promise<void> {
    if (this.busy) return;
    const src = this.sides[from];
    const dst = this.sides[from === 'left' ? 'right' : 'left'];
    const srcSide = this.sideToJobSide(src);
    if (!srcSide) return;
    // 目标：选中的是文件夹 → 传进去；选中的是文件 → 覆盖它
    let dstSide: JobSide | null = null;
    if (dst.device && dst.selected) {
      const dev = this.devices.find((d) => d.id === dst.deviceId);
      dstSide = {
        device: dst.device,
        deviceName: dev?.name ?? '设备',
        path:
          dst.selected.type === 'dir'
            ? joinPath(dst.path, dst.selected.name, dst.sep)
            : joinPath(dst.path, dst.selected.name, dst.sep),
      };
    } else if (dst.device && dst.path) {
      // 目标侧没选东西：用它的当前目录
      const dev = this.devices.find((d) => d.id === dst.deviceId);
      dstSide = { device: dst.device, deviceName: dev?.name ?? '设备', path: dst.path };
    }
    if (!dstSide) {
      this.toast('请先在对侧选择目标文件或文件夹', true);
      return;
    }

    const srcIsDir = src.selected!.type === 'dir';
    let mode: TransferMode = 'file';
    if (srcIsDir) {
      if (this.rememberMode) {
        mode = this.rememberMode;
      } else {
        this.pendingMode = { src, dst, side: from };
        this.openModeDialog(srcSide, dstSide);
        return;
      }
    }
    await this.beginTransfer(srcSide, dstSide, mode);
  }

  private async beginTransfer(srcSide: JobSide, dstSide: JobSide, mode: TransferMode): Promise<void> {
    this.busy = true;
    try {
      // 覆盖确认：目标是文件 → 直接覆盖；目标是文件夹 → 检查里面有没有同名项
      const isFileSrc = mode === 'file' && !srcSide.path.endsWith('/');
      if (mode === 'file') {
        const targetPath = dstSide.path;
        const st = await fileTransferApi.stat(
          dstSide.device,
          targetPath,
          this.passwordFor(dstSide.device),
        );
        if (st.exists && st.type === 'file') {
          const ok = await confirmAction({
            title: '覆盖文件',
            message: `目标已存在文件：\n${dstSide.deviceName}:${targetPath}\n\n确定覆盖吗？`,
            confirmText: '覆盖',
            danger: true,
          });
          if (!ok) return;
        }
      } else {
        const sep = '/';
        const candidate = joinPath(dstSide.path, baseName(srcSide.path), sep);
        const st = await fileTransferApi.stat(
          dstSide.device,
          candidate,
          this.passwordFor(dstSide.device),
        );
        if (st.exists) {
          const ok = await confirmAction({
            title: '目标已存在',
            message: `目标里已有同名项：\n${dstSide.deviceName}:${candidate}\n\n继续传输会合并/覆盖同名文件，确定吗？`,
            confirmText: '继续',
            danger: true,
          });
          if (!ok) return;
        }
      }
      void isFileSrc;
      const res = await fileTransferApi.createJob({ src: srcSide, dst: dstSide, mode });
      this.jobs = res.jobs;
      this.renderJobs();
      this.toast('已加入传输队列');
    } catch (e) {
      this.toast(e instanceof Error ? e.message : '创建传输任务失败', true);
    } finally {
      this.busy = false;
    }
  }

  private passwordFor(device: DeviceRef): string | undefined {
    if (device.kind !== 'ssh') return undefined;
    const side = device.profileId && this.sides.left.device?.profileId === device.profileId
      ? this.sides.left
      : this.sides.right;
    return side.password || undefined;
  }

  private openModeDialog(src: JobSide, dst: JobSide): void {
    const el = this.modeOverlay;
    el.querySelector<HTMLElement>('.ft-mode-src')!.textContent =
      `${src.deviceName}:${src.path}  →  ${dst.deviceName}:${dst.path}`;
    const defaultMode = this.rememberMode ?? 'tree-per-file';
    const radio = el.querySelector<HTMLInputElement>(`input[value="${defaultMode}"]`);
    if (radio) radio.checked = true;
    this.modeOverlay.hidden = false;
  }

  private closeModeDialog(): void {
    this.modeOverlay.hidden = true;
    this.pendingMode = null;
  }

  private async confirmModeDialog(): Promise<void> {
    const el = this.modeOverlay;
    const checked = el.querySelector<HTMLInputElement>('input[name="ft-mode"]:checked');
    const mode = (checked?.value as TransferMode) ?? 'tree-per-file';
    const remember = el.querySelector<HTMLInputElement>('.ft-mode-remember-box')!.checked;
    if (remember) {
      this.rememberMode = mode;
      localStorage.setItem('bt-ft-mode', mode);
    }
    const pending = this.pendingMode;
    this.modeOverlay.hidden = true;
    this.pendingMode = null;
    if (!pending) return;
    // 重新计算两侧路径（期间用户可能改了选择）
    const srcSide = this.sideToJobSide(pending.src);
    const dstSel = pending.dst.selected;
    if (!srcSide || !pending.dst.device) return;
    const dev = this.devices.find((d) => d.id === pending.dst.deviceId);
    const dstSide: JobSide = {
      device: pending.dst.device,
      deviceName: dev?.name ?? '设备',
      path: dstSel
        ? joinPath(pending.dst.path, dstSel.name, pending.dst.sep)
        : pending.dst.path,
    };
    await this.beginTransfer(srcSide, dstSide, mode);
  }

  private async pollJobs(): Promise<void> {
    try {
      const res = await fileTransferApi.jobs();
      this.jobs = res.jobs;
      this.renderJobs();
    } catch {
      /* 轮询失败忽略 */
    }
  }

  private renderJobs(): void {
    const list = this.overlay.querySelector<HTMLElement>('.ft-jobs-list')!;
    if (this.jobs.length === 0) {
      list.innerHTML = `<p class="ft-jobs-empty">还没有传输任务</p>`;
      return;
    }
    list.innerHTML = this.jobs
      .map((j) => {
        const percent =
          j.bytesTotal && j.bytesTotal > 0
            ? Math.min(100, Math.round((j.bytesDone / j.bytesTotal) * 100))
            : null;
        const deviceOk = j.deviceOnline ? '' : ' ft-job-offline';
        const actions: string[] = [];
        if (j.canPause) actions.push(`<button type="button" class="sm-btn-text" data-act="pause">暂停</button>`);
        if (j.canResume) actions.push(`<button type="button" class="sm-btn-text" data-act="resume">${j.state === 'paused' ? '继续' : '断点续传'}</button>`);
        if (j.canRetry) actions.push(`<button type="button" class="sm-btn-text" data-act="retry">重试</button>`);
        if (j.canCancel) actions.push(`<button type="button" class="sm-btn-text sm-btn-danger" data-act="cancel">取消</button>`);
        if (!j.canPause && !j.canResume && !j.canCancel) actions.push(`<button type="button" class="sm-btn-text" data-act="delete">删除</button>`);

        // 只有"传输中"才折成两行；暂停/中断/完成等都保持单行紧凑显示
        const active = j.state === 'running';
        const progressText =
          j.state === 'running' || j.state === 'paused' || j.state === 'interrupted'
            ? `${formatBytes(j.bytesDone)}${j.bytesTotal ? ` / ${formatBytes(j.bytesTotal)}` : ''}${
                j.filesTotal ? ` · 文件 ${j.filesDone}/${j.filesTotal}` : ''
              }`
            : j.state === 'done'
              ? formatBytes(j.bytesDone)
              : '';
        // 第一行显示"总进度"（整个任务），第二行才是当前文件的进度
        const headTail = active
          ? `<span class="ft-job-total-progress">
              ${
                percent !== null
                  ? `<span class="ft-job-bar"><span style="width:${percent}%"></span></span><span class="ft-job-pct">${percent}%</span>`
                  : ''
              }
              <span class="ft-job-bytes">${progressText}</span>
            </span>
            <span class="ft-job-actions">${actions.join('')}</span>`
          : `<span class="ft-job-tail">
              ${j.currentFile && j.state !== 'done' ? `<span class="ft-job-inline-file">${escapeHtml(j.currentFile)}</span>` : ''}
              <span class="ft-job-bytes">${progressText}</span>
              <span class="ft-job-actions">${actions.join('')}</span>
            </span>`;
        const head = `<div class="ft-job-head">
          <span class="ft-job-state">${STATE_LABEL[j.state] ?? j.state}</span>
          <span class="ft-job-paths">
            <b>${escapeHtml(j.src.deviceName)}</b>:${escapeHtml(j.src.path)}
            <span class="ft-job-arrow">→</span>
            <b>${escapeHtml(j.dst.deviceName)}</b>:${escapeHtml(j.dst.path)}
            <span class="ft-job-mode">${MODE_LABEL[j.mode] ?? j.mode}</span>
          </span>
          ${headTail}
        </div>`;
        // 第二行：当前文件 + 进度（同一个行内显示，不再拆成两行）
        const fileTotal = j.currentFileSize ?? null;
        const fileDone = j.currentFileDone ?? 0;
        const filePercent =
          fileTotal && fileTotal > 0 ? Math.min(100, Math.round((fileDone / fileTotal) * 100)) : null;
        const fileText =
          fileTotal && fileTotal > 0
            ? `${formatBytes(fileDone)} / ${formatBytes(fileTotal)}`
            : formatBytes(fileDone);
        const detailLine = active
          ? `<div class="ft-job-detail">
              <span class="ft-job-file">当前文件：${escapeHtml(j.currentFile ?? '（准备中）')}</span>
              <span class="ft-job-progress">
                ${
                  filePercent !== null
                    ? `<span class="ft-job-bar"><span style="width:${filePercent}%"></span></span><span class="ft-job-pct">${filePercent}%</span>`
                    : ''
                }
                <span class="ft-job-bytes">${fileText}</span>
              </span>
              <span class="ft-job-speed">${
                formatRate(j.speed) || (j.bytesDone > 0 ? '—' : '连接/准备中')
              }</span>
            </div>`
          : '';
        const errorLine = j.error ? `<div class="ft-job-error">${escapeHtml(j.error)}</div>` : '';
        return `<div class="ft-job ft-job-${j.state}${deviceOk}" data-id="${j.id}">
          ${head}
          ${detailLine}
          ${errorLine}
        </div>`;
      })
      .join('');
    for (const row of list.querySelectorAll<HTMLElement>('.ft-job')) {
      const id = row.dataset.id ?? '';
      for (const btn of row.querySelectorAll<HTMLButtonElement>('[data-act]')) {
        btn.addEventListener('click', () => void this.jobAction(id, btn.dataset.act as string));
      }
    }
  }

  private async jobAction(id: string, act: string): Promise<void> {
    try {
      if (act === 'delete') {
        const res = await fileTransferApi.jobAction(id, 'delete');
        this.jobs = res.jobs;
      } else if (act === 'retry') {
        await fileTransferApi.jobAction(id, 'resume');
        await this.pollJobs();
      } else {
        const res = await fileTransferApi.jobAction(id, act as 'pause' | 'resume' | 'cancel');
        this.jobs = res.jobs;
      }
      this.renderJobs();
    } catch (e) {
      this.toast(e instanceof Error ? e.message : '操作失败', true);
    }
  }

  private async bulkAction(act: string): Promise<void> {
    try {
      const res = await fileTransferApi.bulk(
        act as 'pause-all' | 'resume-all' | 'cancel-all' | 'clear-finished',
      );
      this.jobs = res.jobs;
      this.renderJobs();
      if (act === 'clear-finished') this.toast(`已清除 ${res.count} 条记录`);
    } catch (e) {
      this.toast(e instanceof Error ? e.message : '操作失败', true);
    }
  }

  private toast(text: string, error = false): void {
    this.toastEl.textContent = text;
    this.toastEl.classList.toggle('sm-toast-error', error);
    this.toastEl.hidden = false;
    window.setTimeout(() => {
      this.toastEl.hidden = true;
    }, 3200);
  }

  /** 供图标动画用：是否有进行中的任务 */
  static async hasActiveJobs(): Promise<boolean> {
    try {
      const res = await fileTransferApi.jobs();
      return res.jobs.some(
        (j) => j.state === 'running' || j.state === 'queued' || j.state === 'paused',
      );
    } catch {
      return false;
    }
  }
}