import { ICONS } from './icons';
import { bindBackdropDismiss } from './modal-backdrop';
import { processApi, type ProcInfo } from './process-api';

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

const REFRESH_MS = 3000;

export class ProcessUi {
  private overlay: HTMLElement;
  private tbody: HTMLElement;
  private emptyEl: HTMLElement;
  private countEl: HTMLElement;
  private killBtn: HTMLButtonElement;
  private toastEl: HTMLElement;
  private refreshTimer: ReturnType<typeof setInterval> | null = null;
  private lastRenderKey = '';
  private procs: ProcInfo[] = [];
  private sortKey: 'name' | 'pid' | 'ppid' | 'cpu' | 'mem' | 'args' = 'cpu';
  private sortDir: 'asc' | 'desc' = 'desc';
  private selectedPid: number | null = null;
  /** 第一次点「结束进程」进入确认态，再点一次才真正执行 */
  private confirmPid: number | null = null;
  private confirmTimer: ReturnType<typeof setTimeout> | null = null;
  private toastTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(root: HTMLElement) {
    root.insertAdjacentHTML(
      'beforeend',
      `
      <div class="proc-overlay modal-overlay" hidden>
        <div class="modal proc-dialog" role="dialog" aria-labelledby="proc-title">
          <header class="modal-header">
            <div class="modal-header-text">
              <h2 id="proc-title">进程管理器</h2>
              <p class="proc-meta">仅显示服务器本机进程，每 3 秒自动刷新</p>
            </div>
            <div class="sm-header-actions">
              <button type="button" class="btn-secondary sm-btn proc-refresh" title="立即刷新" aria-label="立即刷新">↻</button>
              <button type="button" class="modal-close proc-close" aria-label="关闭">×</button>
            </div>
          </header>
          <div class="modal-body proc-body">
            <div class="proc-table-wrap">
              <table class="proc-table">
                <thead>
                  <tr>
                    <th class="proc-sortable" data-sort="name">名称<span class="proc-sort-mark"></span></th>
                    <th class="proc-sortable" data-sort="pid">PID<span class="proc-sort-mark"></span></th>
                    <th class="proc-sortable" data-sort="ppid" title="父进程 PID">父PID<span class="proc-sort-mark"></span></th>
                    <th class="proc-sortable" data-sort="cpu">CPU<span class="proc-sort-mark"></span></th>
                    <th class="proc-sortable" data-sort="mem">内存<span class="proc-sort-mark"></span></th>
                    <th class="proc-sortable" data-sort="args">命令行参数<span class="proc-sort-mark"></span></th>
                  </tr>
                </thead>
                <tbody></tbody>
              </table>
            </div>
            <p class="proc-empty" hidden></p>
          </div>
          <footer class="modal-footer proc-footer">
            <span class="proc-count">共 0 个进程</span>
            <button type="button" class="btn-danger proc-kill" disabled>结束进程</button>
          </footer>
        </div>
      </div>
      <div class="sm-toast proc-toast" hidden></div>
    `,
    );

    this.overlay = root.querySelector('.proc-overlay')!;
    this.tbody = root.querySelector('.proc-table tbody')!;
    this.emptyEl = root.querySelector<HTMLElement>('.proc-empty')!;
    this.countEl = root.querySelector<HTMLElement>('.proc-count')!;
    this.killBtn = root.querySelector<HTMLButtonElement>('.proc-kill')!;
    this.toastEl = root.querySelector<HTMLElement>('.proc-toast')!;

    root.querySelector('.proc-close')?.addEventListener('click', () => this.close());
    root.querySelector('.proc-refresh')?.addEventListener('click', () => void this.refresh(true));
    bindBackdropDismiss(this.overlay, () => this.close());
    this.killBtn.addEventListener('click', () => void this.onKillClick());
    this.tbody.parentElement
      ?.querySelector('thead')
      ?.addEventListener('click', (ev) => {
        const th = (ev.target as HTMLElement).closest<HTMLTableCellElement>('th[data-sort]');
        if (!th) return;
        const key = th.dataset.sort as typeof this.sortKey;
        if (key === this.sortKey) {
          this.sortDir = this.sortDir === 'desc' ? 'asc' : 'desc';
        } else {
          this.sortKey = key;
          // 文本列默认从 A 到 Z，数字列默认从大到小
          this.sortDir = key === 'name' || key === 'args' ? 'asc' : 'desc';
        }
        this.updateSortMarks();
        this.render();
        this.updateSelectionUi();
      });
  }

  open(): void {
    this.overlay.hidden = false;
    this.lastRenderKey = '';
    this.selectedPid = null;
    this.resetConfirm();
    void this.refresh(true);
    this.refreshTimer = setInterval(() => void this.refresh(false), REFRESH_MS);
  }

  close(): void {
    this.overlay.hidden = true;
    if (this.refreshTimer) clearInterval(this.refreshTimer);
    this.refreshTimer = null;
    this.resetConfirm();
    this.lastRenderKey = '';
  }

  private showToast(msg: string, error = false): void {
    this.toastEl.textContent = msg;
    this.toastEl.classList.toggle('proc-toast-error', error);
    this.toastEl.hidden = false;
    if (this.toastTimer) clearTimeout(this.toastTimer);
    this.toastTimer = setTimeout(() => {
      this.toastEl.hidden = true;
    }, 3500);
  }

  private resetConfirm(): void {
    if (this.confirmTimer) clearTimeout(this.confirmTimer);
    this.confirmTimer = null;
    this.confirmPid = null;
  }

  private async refresh(force = false): Promise<void> {
    try {
      const { processes } = await processApi.list();
      this.procs = processes;
      const key = JSON.stringify(processes);
      if (force || key !== this.lastRenderKey) {
        this.lastRenderKey = key;
        this.render();
      }
      this.updateSelectionUi();
    } catch (e) {
      if (!force && this.lastRenderKey) return;
      const msg = e instanceof Error ? e.message : '加载失败';
      this.tbody.innerHTML = '';
      this.emptyEl.hidden = false;
      this.emptyEl.textContent = msg;
      this.countEl.textContent = '无法读取进程';
    }
  }

  private sortedProcs(): ProcInfo[] {
    const dir = this.sortDir === 'asc' ? 1 : -1;
    const key = this.sortKey;
    return [...this.procs].sort((a, b) => {
      let d: number;
      if (key === 'name') d = a.name.localeCompare(b.name) || a.pid - b.pid;
      else if (key === 'args') d = a.args.localeCompare(b.args) || a.pid - b.pid;
      else if (key === 'pid') d = a.pid - b.pid;
      else if (key === 'ppid') d = a.ppid - b.ppid;
      else if (key === 'cpu') d = a.cpu - b.cpu;
      else d = a.rss_kb - b.rss_kb;
      return d * dir;
    });
  }

  private updateSortMarks(): void {
    this.tbody.parentElement
      ?.querySelectorAll<HTMLTableCellElement>('th[data-sort]')
      .forEach((th) => {
        const mark = th.querySelector('.proc-sort-mark');
        if (!mark) return;
        mark.textContent =
          th.dataset.sort === this.sortKey ? (this.sortDir === 'desc' ? '▼' : '▲') : '';
      });
  }

  private render(): void {
    if (this.procs.length === 0) {
      this.tbody.innerHTML = '';
      this.emptyEl.hidden = false;
      this.emptyEl.textContent = '没有读取到进程信息。';
      this.countEl.textContent = '共 0 个进程';
      return;
    }
    this.emptyEl.hidden = true;
    this.tbody.innerHTML = this.sortedProcs()
      .map(
        (p) => `
        <tr class="proc-row" data-pid="${p.pid}" title="${escapeHtml(p.name)} (PID ${p.pid})">
          <td class="proc-name">${escapeHtml(p.name)}</td>
          <td class="proc-pid">${p.pid}</td>
          <td class="proc-pid">${p.ppid}</td>
          <td class="proc-cpu">${p.cpu.toFixed(1)}%</td>
          <td class="proc-mem" title="占物理内存 ${p.mem_percent.toFixed(1)}%">${(p.rss_kb / 1024).toFixed(1)} MB</td>
          <td class="proc-args" title="${escapeHtml(p.args)}">${escapeHtml(p.args)}</td>
        </tr>`,
      )
      .join('');
    this.updateSortMarks();
    this.tbody.querySelectorAll<HTMLTableRowElement>('.proc-row').forEach((row) => {
      row.addEventListener('click', (ev) => {
        const tr = ev.currentTarget as HTMLTableRowElement;
        this.selectedPid = Number(tr.dataset.pid);
        this.resetConfirm();
        this.updateSelectionUi();
      });
    });
    this.countEl.textContent = `共 ${this.procs.length} 个进程 · 每 3 秒自动刷新`;
  }

  private updateSelectionUi(): void {
    const selected = this.procs.find((p) => p.pid === this.selectedPid) ?? null;
    this.tbody.querySelectorAll('.proc-row').forEach((row) => {
      const tr = row as HTMLTableRowElement;
      tr.classList.toggle('proc-row-selected', Number(tr.dataset.pid) === this.selectedPid);
    });
    if (!selected) {
      this.selectedPid = null;
      this.killBtn.disabled = true;
      this.killBtn.textContent = '结束进程';
      return;
    }
    this.killBtn.disabled = false;
    this.killBtn.textContent =
      this.confirmPid === selected.pid
        ? `确认结束 ${selected.name}（PID ${selected.pid}）？`
        : '结束进程';
  }

  private async onKillClick(): Promise<void> {
    if (this.selectedPid == null) return;
    if (this.confirmPid !== this.selectedPid) {
      this.confirmPid = this.selectedPid;
      this.updateSelectionUi();
      if (this.confirmTimer) clearTimeout(this.confirmTimer);
      this.confirmTimer = setTimeout(() => {
        this.confirmPid = null;
        this.updateSelectionUi();
      }, 4000);
      return;
    }
    this.resetConfirm();
    try {
      const { message } = await processApi.kill(this.selectedPid);
      this.showToast(message);
      this.selectedPid = null;
      await this.refresh(true);
    } catch (e) {
      this.showToast(e instanceof Error ? e.message : '结束进程失败', true);
      await this.refresh(true);
    }
    this.updateSelectionUi();
  }
}
