/**
 * 纯逻辑的 Cron 表达式解析与"下次执行时间"计算。
 * 前后端共用（server 调度 / client 表单实时预览），不得依赖 DOM 或 Node API。
 *
 * 支持标准 5 段格式：分 时 日 月 周
 *   - 每段支持 *、?（视为 *）、数字、区间 a-b、步进 星号加斜杠 n、a-b/n、逗号列表
 *   - 月支持 1-12 与英文名 JAN-DEC；周支持 0-7（0 与 7 都表示周日）与 SUN-SAT
 *   - 日与周同时受限时按标准 cron 语义：满足其一即命中（OR）
 */

const CRON_NAMES: Record<string, number> = (() => {
  const months = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];
  const days = ['SUN', 'MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT'];
  const out: Record<string, number> = {};
  months.forEach((m, i) => {
    out[m] = i + 1;
  });
  days.forEach((d, i) => {
    out[d] = i; // SUN=0 ... SAT=6
  });
  return out;
})();

export interface CronFields {
  minutes: Set<number>;
  hours: Set<number>;
  doms: Set<number>;
  months: Set<number>;
  dows: Set<number>;
}

export type CronParseResult =
  | { ok: true; fields: CronFields }
  | { ok: false; error: string };

const FIELD_LABELS = ['分', '时', '日', '月', '周'];

function parseField(raw: string, min: number, max: number, label: string): Set<number> {
  const parts = raw.split(',');
  if (parts.length === 0) throw new Error(`${label}为空`);
  const out = new Set<number>();
  for (const part of parts) {
    const trimmed = part.trim();
    if (!trimmed) throw new Error(`${label}包含空项`);
    let body = trimmed;
    let step = 1;
    const slash = body.indexOf('/');
    if (slash >= 0) {
      const stepRaw = body.slice(slash + 1);
      if (!/^\d+$/.test(stepRaw)) throw new Error(`${label}步进无效：${stepRaw}`);
      step = Number(stepRaw);
      if (step < 1) throw new Error(`${label}步进必须 ≥ 1`);
      body = body.slice(0, slash);
    }
    const expand = (from: number, to: number): void => {
      if (from < min || to > max || from > to) {
        throw new Error(`${label}范围超出 ${min}-${max}：${trimmed}`);
      }
      for (let v = from; v <= to; v += step) out.add(v);
    };
    if (body === '*' || body === '?') {
      expand(min, max);
    } else if (/^\d+-\d+$/.test(body)) {
      // 数字区间（如 1-5、8-18）
      const [f, t] = body.split('-').map(Number);
      expand(f, t);
    } else if (/^\d+$/.test(body)) {
      const v = Number(body);
      if (v < min || v > max) throw new Error(`${label}数值超出 ${min}-${max}：${v}`);
      out.add(v);
    } else {
      // 名字 / 名字区间（如 JAN-DEC、MON-FRI、SUN）
      const named = body
        .split('-')
        .map((s) => s.trim().toUpperCase())
        .map((s) => {
          if (!(s in CRON_NAMES)) {
            throw new Error(`${label}无法识别的项：${s}`);
          }
          let v = CRON_NAMES[s];
          if (label === '周' && v === 7) v = 0;
          return v;
        });
      if (named.length === 1) {
        out.add(named[0]);
      } else if (named.length === 2) {
        expand(named[0], named[1]);
      } else {
        throw new Error(`${label}区间无效：${body}`);
      }
    }
  }
  if (out.size === 0) throw new Error(`${label}没有任何可选值`);
  // cron 规范：周字段的 7 与 0 都表示周日
  if (label === '周' && out.has(7)) {
    out.delete(7);
    out.add(0);
  }
  return out;
}

export function parseCron(expr: string): CronParseResult {
  const text = String(expr ?? '').trim();
  if (!text) return { ok: false, error: '表达式不能为空' };
  const fields = text.split(/\s+/);
  if (fields.length !== 5) {
    return { ok: false, error: `需要 5 段（分 时 日 月 周），当前 ${fields.length} 段` };
  }
  try {
    return {
      ok: true,
      fields: {
        minutes: parseField(fields[0], 0, 59, FIELD_LABELS[0]),
        hours: parseField(fields[1], 0, 23, FIELD_LABELS[1]),
        doms: parseField(fields[2], 1, 31, FIELD_LABELS[2]),
        months: parseField(fields[3], 1, 12, FIELD_LABELS[3]),
        dows: parseField(fields[4], 0, 7, FIELD_LABELS[4]),
      },
    };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : '表达式无效' };
  }
}

function matchesDay(f: CronFields, y: number, m: number, d: number): boolean {
  if (!f.months.has(m)) return false;
  const dow = new Date(y, m - 1, d).getDay(); // 0=周日
  const domRestricted = f.doms.size < 31;
  const dowRestricted = f.dows.size < 7; // 归一化后 dows ⊆ 0..6
  if (domRestricted && dowRestricted) {
    // 日与周都受限：任一满足即可（vixie cron 语义）
    return f.doms.has(d) || f.dows.has(dow);
  }
  if (domRestricted) return f.doms.has(d);
  return f.dows.has(dow);
}

/** 从 fromMs 之后（不含该分钟）的下一个匹配时刻；找不到返回 null */
export function nextCronRun(f: CronFields, fromMs: number): number | null {
  const start = new Date(fromMs);
  const MAX_DAYS = 366 * 5; // 向后最多找 5 年
  const sortedHours = [...f.hours].sort((a, b) => a - b);
  const sortedMinutes = [...f.minutes].sort((a, b) => a - b);

  for (let off = 0; off < MAX_DAYS; off++) {
    const day = new Date(start.getFullYear(), start.getMonth(), start.getDate() + off);
    const y = day.getFullYear();
    const m = day.getMonth() + 1;
    const d = day.getDate();
    if (!matchesDay(f, y, m, d)) continue;
    const firstDay = off === 0;
    const startHour = firstDay ? start.getHours() : 0;
    const startMinute = firstDay ? start.getMinutes() : -1;
    for (const h of sortedHours) {
      if (h < startHour) continue;
      for (const min of sortedMinutes) {
        if (h === startHour && min <= startMinute) continue;
        return new Date(y, m - 1, d, h, min, 0, 0).getTime();
      }
    }
  }
  return null;
}

/** 校验 + 计算下一次执行（错误信息适合直接展示给用户） */
export function nextCronRunText(expr: string, fromMs: number): { ok: true; at: number } | { ok: false; error: string } {
  const parsed = parseCron(expr);
  if (!parsed.ok) return parsed;
  const at = nextCronRun(parsed.fields, fromMs);
  if (at == null) return { ok: false, error: '该表达式在未来 5 年内没有可执行时间，请检查 日/月/周 的组合' };
  return { ok: true, at };
}

export const CRON_HINT = '格式：分 时 日 月 周（5 段，空格分隔）。例：0 3 * * * 每天 03:00 执行；*/10 * * * * 每 10 分钟执行一次。';

/** 某个具体时刻是否命中该表达式（精确到分钟） */
export function matchesCron(f: CronFields, date: Date): boolean {
  if (!f.minutes.has(date.getMinutes())) return false;
  if (!f.hours.has(date.getHours())) return false;
  if (!f.months.has(date.getMonth() + 1)) return false;
  return matchesDay(f, date.getFullYear(), date.getMonth() + 1, date.getDate());
}

const SPECIAL_EXPANSION: Record<string, string> = {
  '@reboot': '@reboot',
  '@yearly': '0 0 1 1 *',
  '@annually': '0 0 1 1 *',
  '@monthly': '0 0 1 * *',
  '@weekly': '0 0 * * 0',
  '@daily': '0 0 * * *',
  '@midnight': '0 0 * * *',
  '@hourly': '0 * * * *',
};

export const SPECIAL_LABELS: Record<string, string> = {
  '@reboot': '开机时',
  '@yearly': '每年 1 月 1 日 00:00',
  '@annually': '每年 1 月 1 日 00:00',
  '@monthly': '每月 1 日 00:00',
  '@weekly': '每周日 00:00',
  '@daily': '每天 00:00',
  '@midnight': '每天 00:00',
  '@hourly': '每小时整点',
};

export function expandSpecial(cron: string): string {
  const t = String(cron ?? '').trim().toLowerCase();
  return SPECIAL_EXPANSION[t] ?? t;
}

export function isSpecialCron(cron: string): boolean {
  return SPECIAL_EXPANSION[String(cron ?? '').trim().toLowerCase()] !== undefined;
}

const WEEKDAY_NAMES = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

/** 集合是否形如 {min, min+n, min+2n, ...} 的等差数列且从下限开始（用于识别「星号加斜杠 n」） */
function uniformStep(set: Set<number>, min: number): number | null {
  const arr = [...set].sort((a, b) => a - b);
  if (arr.length < 2 || arr[0] !== min) return null;
  const step = arr[1] - arr[0];
  if (step < 2) return null;
  for (let i = 1; i < arr.length; i++) {
    if (arr[i] - arr[i - 1] !== step) return null;
  }
  return step;
}

function daysToText(arr: number[]): string {
  // 连续区间（如 周一至周五）合并成区间显示
  const parts: string[] = [];
  let start = arr[0];
  let prev = arr[0];
  for (let i = 1; i <= arr.length; i++) {
    const cur = arr[i];
    if (cur === undefined || cur !== prev + 1) {
      parts.push(start === prev ? WEEKDAY_NAMES[start] : `${WEEKDAY_NAMES[start]}至${WEEKDAY_NAMES[prev]}`);
      start = cur as number;
    }
    prev = cur as number;
  }
  return parts.join('、');
}

function domsToText(arr: number[]): string {
  const parts: string[] = [];
  let start = arr[0];
  let prev = arr[0];
  for (let i = 1; i <= arr.length; i++) {
    const cur = arr[i];
    if (cur === undefined || cur !== prev + 1) {
      parts.push(start === prev ? `${start} 日` : `${start}-${prev} 日`);
      start = cur as number;
    }
    prev = cur as number;
  }
  return parts.join('、');
}

/** 把 cron 表达式翻译成普通人能看懂的中文描述（专用于列表展示） */
export function describeCron(expr: string): string {
  const t = String(expr ?? '').trim();
  const lower = t.toLowerCase();
  if (SPECIAL_LABELS[lower]) return SPECIAL_LABELS[lower];
  const parsed = parseCron(t);
  if (!parsed.ok) return t;
  const f = parsed.fields;
  const minArr = [...f.minutes].sort((a, b) => a - b);
  const hArr = [...f.hours].sort((a, b) => a - b);
  const domArr = [...f.doms].sort((a, b) => a - b);
  const dowArr = [...f.dows].sort((a, b) => a - b);
  const monArr = [...f.months].sort((a, b) => a - b);
  const domFull = f.doms.size === 31;
  const dowFull = f.dows.size === 7;
  const hFull = f.hours.size === 24;
  const minFull = f.minutes.size === 60;
  const monFull = f.months.size === 12;

  if (monFull && domFull && dowFull) {
    if (minFull && hFull) return '每分钟';
    const mStep = uniformStep(f.minutes, 0);
    if (mStep && hFull) return `每 ${mStep} 分钟`;
    if (hFull && minArr.length === 1) {
      return minArr[0] === 0 ? '每小时整点' : `每小时的 ${minArr[0]} 分`;
    }
    const hStep = uniformStep(f.hours, 0);
    if (hStep && minArr.length === 1 && minArr[0] === 0) return `每 ${hStep} 小时`;
  }

  // 生成可读的时刻列表（最多列 24 个）
  const times: string[] = [];
  for (const h of hArr) {
    for (const m of minArr) {
      if (times.length >= 24) break;
      times.push(`${pad2(h)}:${pad2(m)}`);
    }
    if (times.length >= 24) break;
  }

  let dayPart: string;
  if (domFull && dowFull) {
    dayPart = '每天';
  } else if (domFull && !dowFull) {
    dayPart = dowArr.length === 1 ? WEEKDAY_NAMES[dowArr[0]] : daysToText(dowArr);
  } else if (!domFull && dowFull) {
    dayPart = `每月 ${domsToText(domArr)}`;
  } else {
    dayPart = `每月 ${domsToText(domArr)} 或 ${daysToText(dowArr)}`;
  }
  const monthPart = monFull ? '' : `（${monArr.map((m) => `${m} 月`).join('、')}）`;
  if (times.length === 0) return `${dayPart}${monthPart}`;
  return `${dayPart}${monthPart} ${times.join('、')}`;
}

/** 友好表单的调度类型；custom 为高级原始 cron 模式 */
export type FriendlySchedule =
  | { kind: 'everyMinute' }
  | { kind: 'everyNMinutes'; step: number }
  | { kind: 'hourly'; minute: number }
  | { kind: 'everyNHours'; step: number }
  | { kind: 'daily'; hour: number; minute: number }
  | { kind: 'weekdays'; hour: number; minute: number }
  | { kind: 'weekly'; weekday: number; hour: number; minute: number }
  | { kind: 'monthly'; day: number; hour: number; minute: number }
  | { kind: 'custom'; cron: string };

/** 友好表单状态 → cron 表达式 */
export function friendlyToCron(s: FriendlySchedule): string {
  switch (s.kind) {
    case 'everyMinute':
      return '* * * * *';
    case 'everyNMinutes':
      return `*/${s.step} * * * *`;
    case 'hourly':
      return `${Math.min(59, Math.max(0, Math.floor(s.minute)))} * * * *`;
    case 'everyNHours':
      return `0 */${s.step} * * *`;
    case 'daily':
      return `${s.minute} ${s.hour} * * *`;
    case 'weekdays':
      return `${s.minute} ${s.hour} * * 1-5`;
    case 'weekly':
      return `${s.minute} ${s.hour} * * ${s.weekday}`;
    case 'monthly':
      return `${s.minute} ${s.hour} ${s.day} * *`;
    case 'custom':
      return String(s.cron ?? '').trim();
  }
}

/** cron → 友好表单状态（识别不了就退回 custom 原始模式） */
export function cronToFriendly(cron: string): FriendlySchedule {
  const expanded = expandSpecial(cron);
  const t = String(expanded ?? '').trim();
  const parsed = parseCron(t);
  if (!parsed.ok) return { kind: 'custom', cron: String(cron ?? '').trim() };
  const f = parsed.fields;
  const domFull = f.doms.size === 31;
  const dowFull = f.dows.size === 7;
  const hFull = f.hours.size === 24;
  const minFull = f.minutes.size === 60;
  const minArr = [...f.minutes].sort((a, b) => a - b);
  const hArr = [...f.hours].sort((a, b) => a - b);

  if (minFull && hFull && domFull && dowFull) return { kind: 'everyMinute' };
  const mStep = uniformStep(f.minutes, 0);
  if (mStep && hFull && domFull && dowFull) return { kind: 'everyNMinutes', step: mStep };
  if (minArr.length === 1 && hFull && domFull && dowFull) {
    return { kind: 'hourly', minute: minArr[0] };
  }
  const hStep = uniformStep(f.hours, 0);
  if (hStep && minArr.length === 1 && domFull && dowFull) {
    if (minArr[0] === 0) return { kind: 'everyNHours', step: hStep };
    return { kind: 'custom', cron: t };
  }
  if (minArr.length === 1 && hArr.length === 1) {
    const mm = minArr[0];
    const hh = hArr[0];
    if (domFull && dowFull) return { kind: 'daily', hour: hh, minute: mm };
    if (
      domFull &&
      f.dows.size === 5 &&
      [1, 2, 3, 4, 5].every((d) => f.dows.has(d))
    ) {
      return { kind: 'weekdays', hour: hh, minute: mm };
    }
    if (domFull && f.dows.size === 1) {
      return { kind: 'weekly', weekday: [...f.dows][0], hour: hh, minute: mm };
    }
    if (dowFull && f.doms.size === 1) {
      return { kind: 'monthly', day: [...f.doms][0], hour: hh, minute: mm };
    }
  }
  return { kind: 'custom', cron: t };
}