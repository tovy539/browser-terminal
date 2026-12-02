export const DEFAULT_THEME_BACKGROUND = '#252526';
export const DEFAULT_THEME_UI = '#2d2d2d';
export const DEFAULT_THEME_TEXT = '#cccccc';

export interface ThemePalette {
  background: string;
  ui: string;
  text: string;
}

export function defaultThemePalette(): ThemePalette {
  return {
    background: DEFAULT_THEME_BACKGROUND,
    ui: DEFAULT_THEME_UI,
    text: DEFAULT_THEME_TEXT,
  };
}

export function normalizeHex(raw: unknown, fallback: string): string {
  if (typeof raw !== 'string') return fallback;
  const expanded = expandHex(raw.trim());
  if (!expanded) return fallback;
  return expanded.toLowerCase();
}

export function normalizeThemePalette(source: {
  themeBackground?: unknown;
  themeUi?: unknown;
  themeText?: unknown;
  themeColor?: unknown;
}): ThemePalette {
  const d = defaultThemePalette();
  return {
    background: normalizeHex(source.themeBackground, d.background),
    ui: normalizeHex(source.themeUi, d.ui),
    text: normalizeHex(source.themeText, d.text),
  };
}

function expandHex(raw: string): string | null {
  let h = raw;
  if (!h.startsWith('#')) h = `#${h}`;
  if (/^#[0-9a-fA-F]{3}$/.test(h)) {
    h = `#${h[1]}${h[1]}${h[2]}${h[2]}${h[3]}${h[3]}`;
  }
  if (!/^#[0-9a-fA-F]{6}$/.test(h)) return null;
  return h;
}

function parseHex(hex: string): { r: number; g: number; b: number } | null {
  const h = expandHex(hex);
  if (!h) return null;
  return {
    r: parseInt(h.slice(1, 3), 16),
    g: parseInt(h.slice(3, 5), 16),
    b: parseInt(h.slice(5, 7), 16),
  };
}

function clampByte(n: number): number {
  return Math.max(0, Math.min(255, Math.round(n)));
}

function toHex(r: number, g: number, b: number): string {
  return `#${[r, g, b]
    .map((c) => clampByte(c).toString(16).padStart(2, '0'))
    .join('')}`;
}

function mixColors(a: string, b: string, t: number): string {
  const ca = parseHex(a);
  const cb = parseHex(b);
  if (!ca || !cb) return a;
  const u = Math.max(0, Math.min(1, t));
  return toHex(
    ca.r * (1 - u) + cb.r * u,
    ca.g * (1 - u) + cb.g * u,
    ca.b * (1 - u) + cb.b * u,
  );
}

function mixWhite(hex: string, whiteRatio: number): string {
  return mixColors(hex, '#ffffff', whiteRatio);
}

function mixBlack(hex: string, blackRatio: number): string {
  return mixColors(hex, '#000000', blackRatio);
}

function channelLuminance(v: number): number {
  const c = v / 255;
  return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}

/** WCAG 相对亮度 */
function relativeLuminance(hex: string): number {
  const c = parseHex(hex);
  if (!c) return 0;
  return 0.2126 * channelLuminance(c.r) + 0.7152 * channelLuminance(c.g) + 0.0722 * channelLuminance(c.b);
}

/** WCAG 对比度（1~21） */
function contrastRatio(a: string, b: string): number {
  const la = relativeLuminance(a);
  const lb = relativeLuminance(b);
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

/**
 * 把文字色尽量往背景色靠（保持主次层级），但保证它对每个实际出现过的底色
 * 都还有 target 以上的对比度。以前固定混 52%/65% 会在偏亮的卡片底色上掉到
 * 1.7:1，说明文字几乎看不见。
 */
function dimWhileReadable(text: string, bg: string, surfaces: string[], target: number): string {
  const ok = (c: string) => surfaces.every((s) => contrastRatio(c, s) >= target);
  if (!ok(text)) return text;
  let lo = 0;
  let hi = 1;
  for (let i = 0; i < 18; i++) {
    const mid = (lo + hi) / 2;
    if (ok(mixColors(text, bg, mid))) lo = mid;
    else hi = mid;
  }
  return mixColors(text, bg, lo);
}

/**
 * 主按钮填充色：白字要在上面看得清，就先按需要压暗 accent。
 * （默认配色的 accent 是中性灰，白字只有 3.4:1）
 */
function accentFillForWhiteText(accent: string): string {
  const target = 4.6;
  if (contrastRatio('#ffffff', accent) >= target) return accent;
  let lo = 0;
  let hi = 1;
  for (let i = 0; i < 16; i++) {
    const mid = (lo + hi) / 2;
    if (contrastRatio('#ffffff', mixBlack(accent, mid)) >= target) hi = mid;
    else lo = mid;
  }
  return mixBlack(accent, hi);
}

function setAccentVars(root: HTMLElement, accent: string): void {
  const rgb = parseHex(accent);
  if (!rgb) return;
  const { r, g, b } = rgb;
  root.style.setProperty('--theme-accent', accent);
  root.style.setProperty('--theme-accent-hover', mixWhite(accent, 0.18));
  root.style.setProperty('--theme-accent-dim', mixBlack(accent, 0.18));
  root.style.setProperty('--theme-accent-text', mixWhite(accent, 0.42));
  root.style.setProperty('--theme-accent-soft', `rgba(${r},${g},${b},0.13)`);
  root.style.setProperty('--theme-accent-medium', `rgba(${r},${g},${b},0.27)`);
  root.style.setProperty('--theme-accent-border', `rgba(${r},${g},${b},0.4)`);
  root.style.setProperty('--theme-accent-outline', `rgba(${r},${g},${b},0.53)`);
  root.style.setProperty('--theme-accent-shadow', `rgba(${r},${g},${b},0.33)`);
  const fill = accentFillForWhiteText(accent);
  root.style.setProperty('--theme-accent-fill', fill);
  root.style.setProperty('--theme-accent-fill-hover', mixBlack(fill, 0.12));
}

/** 写入 document 上的主题 CSS 变量（背景 / UI / 文字） */
export function applyThemePaletteToDocument(palette: ThemePalette): void {
  const bg = palette.background;
  const ui = palette.ui;
  const text = palette.text;
  const root = document.documentElement;

  root.style.setProperty('--theme-bg', bg);
  root.style.setProperty('--theme-bg-deep', mixColors(bg, '#000000', 0.32));
  root.style.setProperty('--theme-ui', ui);
  root.style.setProperty('--theme-ui-elevated', mixWhite(ui, 0.08));
  root.style.setProperty('--theme-ui-panel', mixColors(ui, bg, 0.38));
  root.style.setProperty('--theme-ui-control', mixWhite(ui, 0.15));
  root.style.setProperty('--theme-ui-control-hover', mixWhite(ui, 0.22));
  root.style.setProperty('--theme-ui-input', mixBlack(ui, 0.2));
  root.style.setProperty('--theme-ui-border', mixWhite(ui, 0.2));
  root.style.setProperty('--theme-ui-border-subtle', mixBlack(ui, 0.1));
  root.style.setProperty('--theme-text', text);
  // 说明文字会出现在背景、面板、卡片、输入框等多种底色上，按「最不利底色」兜底对比度
  const surfaces = [
    bg,
    mixColors(bg, '#000000', 0.32),
    ui,
    mixColors(ui, bg, 0.38),
    mixWhite(ui, 0.08),
    mixBlack(ui, 0.2),
  ];
  root.style.setProperty('--theme-text-muted', dimWhileReadable(text, bg, surfaces, 5.2));
  root.style.setProperty('--theme-text-subtle', dimWhileReadable(text, bg, surfaces, 4.6));
  root.style.setProperty('--theme-text-heading', mixWhite(text, 0.05));
  root.style.setProperty('--theme-text-strong', mixWhite(text, 0.02));

  const accent = mixWhite(mixColors(ui, text, 0.42), 0.18);
  setAccentVars(root, accent);
}

export function readTerminalThemeFromDocument(): {
  background: string;
  foreground: string;
  cursor: string;
} {
  const s = getComputedStyle(document.documentElement);
  const pick = (name: string, fallback: string) =>
    s.getPropertyValue(name).trim() || fallback;
  const foreground = pick('--theme-text', DEFAULT_THEME_TEXT);
  return {
    background: pick('--theme-bg-deep', '#1e1e1e'),
    foreground,
    cursor: foreground,
  };
}
