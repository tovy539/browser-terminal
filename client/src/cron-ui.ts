import { ICONS } from './icons';
import { bindBackdropDismiss } from './modal-backdrop';
import { confirmAction } from './confirm-dialog';
import { cronApi, type CronTask, type CronTaskInput } from './cron-api';
import {
  cronToFriendly,
  friendlyToCron,
  nextCronRun,
  parseCron,
  type FriendlySchedule,
} from '../../shared/cron-expr';

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function formatTime(iso: string | null): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleString('zh-CN', { hour12: false });
}

function runStatusText(task: CronTask): string {
  if (!task.last_run_at) return '从未执行';
  const when = formatTime(task.last_run_at);
  if (task.last_status === 'ok') return `成功 · ${when}`;
  if (task.last_status === 'fail') return `失败 · ${when}`;
  return when;
}

const WEEKDAYS = [
  { value: 1, label: '周一' },
  { value: 2, label: '周二' },
  { value: 3, label: '周三' },
  { value: 4, label: '周四' },
  { value: 5, label: '周五' },
  { value: 6, label: '周六' },
  { value: 0, label: '周日' },
];

const MINUTE_STEPS = [2, 5, 10, 15, 20, 30];
const HOUR_STEPS = [1, 2, 3, 4, 6, 8, 12];

/** 调度相关控件按模式显隐：data-for="daily weekdays" 等 */
const SCHEDULE_MODES = [
  { value: 'everyMinute', label: '每分钟' },
  { value: 'everyNMinutes', label: '每 N 分钟' },
  { value: 'hourly', label: '每小时' },
  { value: 'everyNHours', label: '每 N 小时' },
  { value: 'daily', label: '每天' },
  { value: 'weekly', label: '每周' },
  { value: 'weekdays', label: '工作日（周一至周五）' },
  { value: 'monthly', label: '每月' },
  { value: 'custom', label: '自定义 Cron（高级）' },
];

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

function timeValue(hour: number, minute: number): string {
  return `${pad2(hour)}:${pad2(minute)}`;
}

function parseTime(text: string): { hour: number; minute: number } {
  const m = /^(\d{1,2}):(\d{1,2})$/.exec(String(text).trim());
  if (!m) return { hour: 9, minute: 0 };
  return {
    hour: Math.min(23, Math.max(0, Number(m[1]))),
    minute: Math.min(59, Math.max(0, Number(m[2]))),
  };
}

export class CronUi {
  private overlay: HTMLElement;
  private listEl: HTMLElement;
  private toastEl: HTMLElement;
  private formHost: HTMLElement;
  private logHost: HTMLElement;
  private refreshTimer: ReturnType<typeof setInterval> | null = null;
  private lastFingerprint = '';
  /** 拖动排序进行中：暂停轮询重排 DOM */
  private dragging = false;
  private busyId: number | null = null;
  private toastTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(root: HTMLElement) {
    root.insertAdjacentHTML(
      'beforeend',
      `
      <div class="cron-overlay modal-overlay" hidden>
        <div class="modal cron-dialog" role="dialog" aria-labelledby="cron-title">
          <header class="modal-header sm-modal-header">
            <div class="modal-header-text">
              <h2 id="cron-title">定时任务</h2>
            </div>
            <div class="sm-header-actions">
              <button type="button" class="btn-add-ssh cron-create">+ 新建任务</button>
              <button type="button" class="modal-close cron-close" aria-label="关闭">${ICONS.close}</button>
            </div>
          </header>
          <div class="modal-body cron-body">
            <div class="cron-list"></div>
          </div>
        </div>
      </div>
      <div class="cron-form-overlay modal-overlay" hidden></div>
      <div class="cron-log-overlay modal-overlay" hidden>
        <div class="modal cron-log-dialog" role="dialog" aria-labelledby="cron-log-title">
          <header class="modal-header">
            <div class="modal-header-text">
              <h2 id="cron-log-title">执行日志</h2>
              <p class="cron-log-meta"></p>
            </div>
            <button type="button" class="modal-close cron-log-close" aria-label="关闭">×</button>
          </header>
          <div class="modal-body">
            <div class="cron-log-list" hidden></div>
            <p class="cron-log-empty" hidden></p>
          </div>
        </div>
      </div>
      <div class="sm-toast cron-toast" hidden></div>
    `,
    );

    this.overlay = root.querySelector('.cron-overlay')!;
    this.listEl = root.querySelector('.cron-list')!;
    this.formHost = root.querySelector('.cron-form-overlay')!;
    this.logHost = root.querySelector('.cron-log-overlay')!;
    this.toastEl = root.querySelector('.cron-toast')!;

    root.querySelector('.cron-close')?.addEventListener('click', () => this.close());
    root.querySelector('.cron-create')?.addEventListener('click', () => this.openForm(null));
    bindBackdropDismiss(this.overlay, () => this.close());
    bindBackdropDismiss(this.formHost, () => {
      this.formHost.hidden = true;
    });
    bindBackdropDismiss(this.logHost, () => {
      this.logHost.hidden = true;
    });
    root.querySelector('.cron-log-close')?.addEventListener('click', () => {
      this.logHost.hidden = true;
    });
  }

  open(): void {
    this.overlay.hidden = false;
    this.lastFingerprint = '';
    void this.refresh(true);
    this.refreshTimer = setInterval(() => void this.refresh(false), 5000);
  }

  close(): void {
    this.overlay.hidden = true;
    this.formHost.hidden = true;
    this.logHost.hidden = true;
    if (this.refreshTimer) clearInterval(this.refreshTimer);
    this.refreshTimer = null;
    this.lastFingerprint = '';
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

  private async refresh(force = false): Promise<void> {
    try {
      const tasks = await cronApi.list();
      const fp = JSON.stringify(tasks);
      if (!force && fp === this.lastFingerprint) return;
      this.lastFingerprint = fp;
      // 拖动过程中轮询回来了也不要重排 DOM，松手后由 persistOrder 统一刷新
      if (!force && this.dragging) return;
      this.renderList(tasks);
    } catch (e) {
      const msg = e instanceof Error ? e.message : '加载失败';
      const html = `<p class="cron-error">${escapeHtml(msg)}</p>`;
      if (this.listEl.innerHTML !== html) this.listEl.innerHTML = html;
    }
  }

  private renderList(tasks: CronTask[]): void {
    if (tasks.length === 0) {
      this.listEl.innerHTML = `<p class="cron-empty">还没有定时任务。点击「新建任务」添加，或直接写入系统 crontab（会自动出现在这里）。</p>`;
      return;
    }

    const rows = tasks
      .map((t) => {
        const busy = this.busyId === t.id || t.running;
        const badge = t.enabled
          ? '<span class="sm-badge sm-badge-run">已启用</span>'
          : '<span class="sm-badge sm-badge-stop">已停用</span>';
        const runningBadge = t.running
          ? '<span class="sm-badge sm-badge-run">执行中</span>'
          : '';
        const editBtn = t.editable
          ? `<button type="button" class="btn-secondary sm-btn cron-edit" title="编辑" aria-label="编辑" ${busy ? 'disabled' : ''}>${ICONS.edit}</button>`
          : '';
        const grip = t.movable
          ? `<button type="button" class="btn-secondary sm-target-grip cron-drag" draggable="true" title="拖动排序" aria-label="拖动排序">${ICONS.grip}</button>`
          : '';
        return `
        <article class="cron-row${t.running ? ' cron-row-running' : ''}" data-id="${t.id}"${t.movable ? ` data-key="${escapeHtml(t.key)}"` : ''}>
          ${grip}
          <div class="cron-row-main">
            <div class="cron-row-title">
              <strong>${escapeHtml(t.name)}</strong>
              ${badge}${runningBadge}
              <span class="cron-schedule" title="cron 表达式：${escapeHtml(t.cron)}">${escapeHtml(t.schedule_text)}</span>
            </div>
            <div class="cron-row-command" title="执行命令">${escapeHtml(t.command)}</div>
            <div class="cron-row-meta">
              <span>下次：${formatTime(t.next_run_at)}</span>
              <span>上次：${runStatusText(t)}</span>
              <span>累计：${t.run_count} 次</span>
            </div>
          </div>
          <div class="cron-row-actions">
            <button type="button" class="btn-secondary sm-btn cron-run" title="立即执行" aria-label="立即执行" ${busy ? 'disabled' : ''}>${ICONS.play}</button>
            <button type="button" class="btn-secondary sm-btn cron-log" title="查看日志" aria-label="查看日志">${ICONS.logs}</button>
            ${editBtn}
            <button type="button" class="btn-secondary sm-btn sm-btn-danger cron-del" title="删除" aria-label="删除" ${busy ? 'disabled' : ''}>${ICONS.trash}</button>
          </div>
        </article>`;
      })
      .join('');

    this.listEl.innerHTML = rows;

    for (const row of this.listEl.querySelectorAll<HTMLElement>('.cron-row')) {
      const id = Number(row.dataset.id);
      const task = tasks.find((t) => t.id === id);
      if (!task) continue;
      row.querySelector('.cron-run')?.addEventListener('click', () => void this.runNow(task));
      row.querySelector('.cron-log')?.addEventListener('click', () => this.openLog(task));
      row.querySelector('.cron-edit')?.addEventListener('click', () => this.openForm(task));
      row.querySelector('.cron-del')?.addEventListener('click', () => void this.remove(task));
    }
    this.bindDragSort(tasks);
  }

  /** 拖动左侧把手调整任务在 crontab 里的顺序，松手后保存 */
  private bindDragSort(tasks: CronTask[]): void {
    let dragKey: string | null = null;
    const rowOf = (key: string): HTMLElement | null =>
      this.listEl.querySelector(`.cron-row[data-key="${CSS.escape(key)}"]`);

    for (const handle of this.listEl.querySelectorAll('.cron-drag')) {
      handle.addEventListener('dragstart', (ev) => {
        const drag = ev as DragEvent;
        const row = (drag.currentTarget as HTMLElement).closest('.cron-row') as HTMLElement | null;
        dragKey = row?.dataset.key || null;
        if (!dragKey || !drag.dataTransfer) return;
        drag.dataTransfer.effectAllowed = 'move';
        drag.dataTransfer.setData('text/plain', dragKey);
        row?.classList.add('sm-row-dragging');
        this.dragging = true;
      });
      const finish = (): void => {
        for (const row of this.listEl.querySelectorAll('.cron-row')) {
          row.classList.remove('sm-row-dragging');
        }
        const key = dragKey;
        dragKey = null;
        if (!key) {
          this.dragging = false;
          return;
        }
        const domOrder = [...this.listEl.querySelectorAll<HTMLElement>('.cron-row')]
          .map((row) => row.dataset.key)
          .filter((k): k is string => !!k);
        const saved = tasks.filter((t) => t.movable).map((t) => t.key);
        if (domOrder.length > 0 && domOrder.join() !== saved.join()) {
          this.dragging = true;
          void this.persistOrder(domOrder);
        } else {
          this.dragging = false;
        }
      };
      handle.addEventListener('dragend', finish);
      handle.addEventListener('drop', finish);
    }

    for (const row of this.listEl.querySelectorAll<HTMLElement>('.cron-row')) {
      row.addEventListener('dragover', (ev) => {
        if (!dragKey) return;
        const target = ev.currentTarget as HTMLElement;
        const key = target.dataset.key;
        if (!key || key === dragKey) return;
        const drag = ev as DragEvent;
        drag.preventDefault();
        if (drag.dataTransfer) drag.dataTransfer.dropEffect = 'move';
        const dragRow = rowOf(dragKey);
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
      const tasks = await cronApi.reorder(order);
      this.lastFingerprint = JSON.stringify(tasks);
      this.renderList(tasks);
    } catch (e) {
      this.showToast(e instanceof Error ? e.message : '保存排序失败', true);
      await this.refresh(true);
    } finally {
      this.dragging = false;
    }
  }

  private async runNow(task: CronTask): Promise<void> {
    this.busyId = task.id;
    await this.refresh(true);
    try {
      const r = await cronApi.runNow(task.id);
      this.showToast(r.message, !r.ok);
    } catch (e) {
      this.showToast(e instanceof Error ? e.message : '执行失败', true);
    } finally {
      this.busyId = null;
      await this.refresh(true);
    }
  }

  private async remove(task: CronTask): Promise<void> {
    const ok = await confirmAction({
      title: `删除定时任务「${task.name}」`,
      message: '删除后该任务不再执行，历史执行日志一并清除。',
      confirmText: '删除',
      danger: true,
    });
    if (!ok) return;
    this.busyId = task.id;
    await this.refresh(true);
    try {
      await cronApi.remove(task.id);
      this.showToast('已删除任务');
    } catch (e) {
      this.showToast(e instanceof Error ? e.message : '删除失败', true);
    } finally {
      this.busyId = null;
      await this.refresh(true);
    }
  }

  private openLog(task: CronTask): void {
    const titleEl = this.logHost.querySelector('#cron-log-title') as HTMLElement;
    const metaEl = this.logHost.querySelector<HTMLElement>('.cron-log-meta')!;
    const listEl = this.logHost.querySelector<HTMLElement>('.cron-log-list')!;
    const emptyEl = this.logHost.querySelector<HTMLElement>('.cron-log-empty')!;
    titleEl.textContent = `执行日志 · ${task.name}`;
    metaEl.textContent = '加载中…';
    listEl.hidden = true;
    listEl.innerHTML = '';
    emptyEl.hidden = true;
    this.logHost.hidden = false;

    void (async () => {
      try {
        const data = await cronApi.runs(task.id);
        if (!this.logHost.contains(listEl)) return;
        metaEl.textContent = `近 ${data.retention_days} 天共执行 ${data.total_runs} 次`;
        if (data.runs.length === 0) {
          emptyEl.hidden = false;
          emptyEl.textContent = `近 ${data.retention_days} 天没有执行记录。`;
          return;
        }
        const entries = data.runs
          .map((run) => {
            const dur =
              run.duration_ms != null ? ` · 用时 ${(run.duration_ms / 1000).toFixed(1)} 秒` : '';
            const status =
              run.status === 'ok'
                ? '<span class="cron-log-status cron-log-ok">成功</span>'
                : '<span class="cron-log-status cron-log-fail">失败</span>';
            return `
              <section class="cron-log-entry">
                <header class="cron-log-entry-head">
                  <span class="cron-log-time">${formatTime(run.started_at)}</span>
                  ${status}${dur}
                </header>
                <pre class="cron-log-pre">${escapeHtml(run.output || '（本次执行没有输出）')}</pre>
              </section>`;
          })
          .join('');
        listEl.innerHTML =
          entries +
          (data.runs.length >= 200
            ? '<p class="cron-log-empty">仅显示最近 200 条，更早的日志已省略。</p>'
            : '');
        listEl.hidden = false;
      } catch (e) {
        metaEl.textContent = '';
        emptyEl.hidden = false;
        emptyEl.textContent = e instanceof Error ? e.message : '读取日志失败';
      }
    })();
  }

  private openForm(task: CronTask | null): void {
    const sched: FriendlySchedule = task
      ? cronToFriendly(task.cron)
      : { kind: 'daily', hour: 9, minute: 0 };
    const time = timeValue(
      'hour' in sched ? sched.hour : 9,
      'minute' in sched ? sched.minute : 0,
    );
    const step = sched.kind === 'everyNMinutes' ? sched.step : 5;
    const hourStep = sched.kind === 'everyNHours' ? sched.step : 2;
    const weekday = sched.kind === 'weekly' ? sched.weekday : 1;
    const dom = sched.kind === 'monthly' ? sched.day : 1;
    const hourlyMinute = sched.kind === 'hourly' ? sched.minute : 0;
    const mode = sched.kind;
    const customCron = sched.kind === 'custom' ? sched.cron : '';

    // 已有任务的步长可能不在预设里（如 */7），必须原样保留，否则保存会悄悄改掉计划
    const withSelected = (values: number[], selected: number): number[] =>
      values.includes(selected) ? values : [...values, selected].sort((a, b) => a - b);
    const options = (values: number[], selected: number): string =>
      withSelected(values, selected)
        .map((v) => `<option value="${v}" ${v === selected ? 'selected' : ''}>${v}</option>`)
        .join('');

    this.formHost.innerHTML = `
      <div class="modal cron-form-dialog" role="dialog">
        <header class="modal-header">
          <div class="modal-header-text">
            <h2>${task ? `编辑 · ${escapeHtml(task.name)}` : '新建定时任务'}</h2>
          </div>
          <button type="button" class="modal-close cron-form-close" aria-label="关闭">×</button>
        </header>
        <form class="cron-form modal-body">
          <label class="settings-field">
            <span>任务名称 (*)</span>
            <input name="name" required maxlength="64" value="${escapeHtml(task?.name ?? '')}" placeholder="如：每日备份、证书自动续期" />
          </label>
          <div class="settings-row cron-schedule-row">
            <label class="settings-field settings-field-compact cron-mode-field">
              <span>执行频率</span>
              <select name="mode">
                ${SCHEDULE_MODES.map(
                  (m) =>
                    `<option value="${m.value}" ${m.value === mode ? 'selected' : ''}>${m.label}</option>`,
                ).join('')}
              </select>
            </label>
            <label class="settings-field settings-field-compact cron-opt" data-for="everyNMinutes" hidden>
              <span>间隔</span>
              <select name="minuteStep">
                ${options(MINUTE_STEPS, step)}
              </select>
            </label>
            <label class="settings-field settings-field-compact cron-opt" data-for="everyNHours" hidden>
              <span>间隔</span>
              <select name="hourStep">
                ${options(HOUR_STEPS, hourStep)}
              </select>
            </label>
            <label class="settings-field settings-field-compact cron-opt" data-for="hourly" hidden>
              <span>第几分钟</span>
              <input name="hourlyMinute" type="number" min="0" max="59" step="1" value="${hourlyMinute}" />
            </label>
            <label class="settings-field settings-field-compact cron-opt" data-for="weekly" hidden>
              <span>星期</span>
              <select name="weekday">
                ${WEEKDAYS.map(
                  (d) =>
                    `<option value="${d.value}" ${d.value === weekday ? 'selected' : ''}>${d.label}</option>`,
                ).join('')}
              </select>
            </label>
            <label class="settings-field settings-field-compact cron-opt" data-for="monthly" hidden>
              <span>日期</span>
              <select name="dom">
                ${options(
                  Array.from({ length: 31 }, (_, i) => i + 1),
                  dom,
                )}
              </select>
            </label>
            <label class="settings-field settings-field-compact cron-opt" data-for="daily weekly weekdays monthly" hidden>
              <span>时间</span>
              <input name="time" type="time" value="${time}" />
            </label>
          </div>
          <label class="settings-field cron-opt" data-for="custom" hidden>
            <span>Cron 表达式</span>
            <input name="customCron" value="${escapeHtml(customCron)}" placeholder="分 时 日 月 周，如 0 3 * * *" spellcheck="false" autocomplete="off" />
          </label>
          <p class="cron-hint cron-opt" data-for="custom" hidden>格式：分 时 日 月 周（5 段）。例：<code>0 3 * * *</code> 每天 03:00；<code>*/10 * * * *</code> 每 10 分钟。</p>
          <p class="cron-next-preview" hidden></p>
          <label class="settings-field">
            <span>执行命令 (*)</span>
            <textarea name="command" rows="3" required placeholder="如：/root/backup.sh" spellcheck="false">${escapeHtml(task?.command ?? '')}</textarea>
          </label>
          <label class="settings-field">
            <span>执行目录（可选）</span>
            <input name="dir" value="${escapeHtml(task?.dir ?? '')}" placeholder="绝对路径，如 /root/data" spellcheck="false" autocomplete="off" />
            <small class="cron-hint">留空 = 默认目录（用户 home）。填了会保存为 <code>cd '/目录' &amp;&amp; 命令</code>，可直接在系统 crontab 中看到。</small>
          </label>
          <label class="settings-field sm-check">
            <input type="checkbox" name="enabled" ${task ? (task.enabled ? 'checked' : '') : 'checked'} />
            启用（保存后按计划自动执行）
          </label>
          <div class="modal-footer">
            <button type="button" class="btn-secondary cron-form-cancel">取消</button>
            <button type="submit" class="btn-primary">保存</button>
          </div>
        </form>
      </div>`;

    this.formHost.hidden = false;
    const formEl = this.formHost.querySelector('.cron-form') as HTMLFormElement;
    const dirInput = formEl.querySelector<HTMLInputElement>('[name="dir"]');
    if (dirInput) {
      void cronApi
        .meta()
        .then((m) => {
          if (dirInput.isConnected) dirInput.placeholder = `绝对路径，如 /root/data（留空 = 默认目录 ${m.default_dir}）`;
        })
        .catch(() => {}); // 拿不到就保持静态占位符
    }
    const previewEl = formEl.querySelector<HTMLElement>('.cron-next-preview')!;
    const modeSelect = formEl.querySelector<HTMLSelectElement>('[name="mode"]')!;
    const customInput = formEl.querySelector<HTMLInputElement>('[name="customCron"]')!;

    const readForm = (): { cron: string; error: string | null } => {
      const mode = modeSelect.value;
      let sched: FriendlySchedule;
      switch (mode) {
        case 'everyMinute':
          sched = { kind: 'everyMinute' };
          break;
        case 'everyNMinutes':
          sched = {
            kind: 'everyNMinutes',
            step: Number(formEl.querySelector<HTMLSelectElement>('[name="minuteStep"]')!.value),
          };
          break;
        case 'hourly':
          sched = {
            kind: 'hourly',
            minute: Math.min(
              59,
              Math.max(
                0,
                Number(formEl.querySelector<HTMLInputElement>('[name="hourlyMinute"]')!.value) || 0,
              ),
            ),
          };
          break;
        case 'everyNHours':
          sched = {
            kind: 'everyNHours',
            step: Number(formEl.querySelector<HTMLSelectElement>('[name="hourStep"]')!.value),
          };
          break;
        case 'weekly': {
          const { hour, minute } = parseTime(formEl.querySelector<HTMLInputElement>('[name="time"]')!.value);
          sched = {
            kind: 'weekly',
            weekday: Number(formEl.querySelector<HTMLSelectElement>('[name="weekday"]')!.value),
            hour,
            minute,
          };
          break;
        }
        case 'monthly': {
          const { hour, minute } = parseTime(formEl.querySelector<HTMLInputElement>('[name="time"]')!.value);
          sched = {
            kind: 'monthly',
            day: Number(formEl.querySelector<HTMLSelectElement>('[name="dom"]')!.value),
            hour,
            minute,
          };
          break;
        }
        case 'weekdays': {
          const { hour, minute } = parseTime(formEl.querySelector<HTMLInputElement>('[name="time"]')!.value);
          sched = { kind: 'weekdays', hour, minute };
          break;
        }
        case 'custom':
          sched = { kind: 'custom', cron: customInput.value.trim() };
          break;
        case 'daily':
        default: {
          const { hour, minute } = parseTime(formEl.querySelector<HTMLInputElement>('[name="time"]')!.value);
          sched = { kind: 'daily', hour, minute };
          break;
        }
      }
      const cron = friendlyToCron(sched);
      const parsed = parseCron(cron);
      if (!parsed.ok) return { cron, error: parsed.error };
      return { cron, error: null };
    };

    const syncMode = (): void => {
      const mode = modeSelect.value;
      for (const el of formEl.querySelectorAll<HTMLElement>('.cron-opt[data-for]')) {
        const modes = (el.dataset.for ?? '').split(/\s+/);
        el.hidden = !modes.includes(mode);
      }
      updatePreview();
    };

    const updatePreview = (): void => {
      const { cron, error } = readForm();
      if (error) {
        previewEl.hidden = false;
        previewEl.textContent = `表达式无效：${error}`;
        previewEl.classList.add('cron-preview-error');
        return;
      }
      const parsed = parseCron(cron);
      if (!parsed.ok) return;
      const at = nextCronRun(parsed.fields, Date.now());
      if (at == null) {
        previewEl.hidden = false;
        previewEl.textContent = '该设置未来 5 年内没有可执行时间';
        previewEl.classList.add('cron-preview-error');
        return;
      }
      previewEl.hidden = false;
      previewEl.classList.remove('cron-preview-error');
      previewEl.textContent = `下次执行：${formatTime(new Date(at).toISOString())}`;
    };

    modeSelect.addEventListener('change', syncMode);
    formEl.addEventListener('input', updatePreview);
    formEl.addEventListener('change', updatePreview);
    syncMode();

    const close = (): void => {
      this.formHost.hidden = true;
    };
    // 关闭按钮在 <form> 外的 header 里，必须在 formHost 上查询
    this.formHost.querySelector('.cron-form-close')?.addEventListener('click', close);
    formEl.querySelector('.cron-form-cancel')?.addEventListener('click', close);
    this.formHost.querySelector('.cron-form-dialog')?.addEventListener('click', (ev) => ev.stopPropagation());

    formEl.addEventListener('submit', (ev) => {
      ev.preventDefault();
      const fd = new FormData(formEl);
      const { cron, error } = readForm();
      if (error) {
        this.showToast(`时间设置无效：${error}`, true);
        return;
      }
      const payload: CronTaskInput = {
        name: String(fd.get('name') || '').trim(),
        cron,
        command: String(fd.get('command') || '').trim(),
        enabled: fd.get('enabled') === 'on',
        dir: String(fd.get('dir') || '').trim() || null,
      };
      void (async () => {
        try {
          if (!task) {
            await cronApi.create(payload);
            this.showToast('任务已创建');
          } else {
            await cronApi.update(task.id, payload);
            this.showToast('任务已更新');
          }
          close();
          await this.refresh(true);
        } catch (e) {
          this.showToast(e instanceof Error ? e.message : '保存失败', true);
        }
      })();
    });

    requestAnimationFrame(() => formEl.querySelector<HTMLInputElement>('[name="name"]')?.focus());
  }
}