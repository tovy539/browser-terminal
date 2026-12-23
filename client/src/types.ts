export type SplitDirection = 'row' | 'column';

export type PaneConnection =
  | { kind: 'local' }
  | { kind: 'ssh'; profileId: string }
  | { kind: 'anchor'; satelliteId: string };

/** WebSocket attach 时传递；sessionPassword 不落盘、不进共享状态 */
export type TerminalAttachConnection =
  | { kind: 'local' }
  | { kind: 'ssh'; profileId: string; sessionPassword?: string }
  | { kind: 'anchor'; satelliteId: string };

export interface PaneNode {
  type: 'pane';
  paneId: string;
  connection?: PaneConnection;
}

export interface SplitNode {
  type: 'split';
  direction: SplitDirection;
  /** 各子区域占比，总和为 1 */
  sizes: number[];
  children: LayoutNode[];
}

export type LayoutNode = PaneNode | SplitNode;

export interface TabState {
  id: string;
  title: string;
  layout: LayoutNode;
  activePaneId: string;
}

export type TabBarPosition = 'top' | 'bottom' | 'left' | 'right';

/** 界面视觉：纯色（默认）或全局渐变 */
export type VisualStyle = 'flat' | 'gradient';

/** 右上角可拖动排序的功能图标（设置、退出不在其中） */
export const TAB_ACTION_KEYS = [
  'ft',
  'browser',
  'proxy',
  'cron',
  'services',
  'process',
  'port-map',
  'satellite',
  'remote',
] as const;
export type TabActionKey = (typeof TAB_ACTION_KEYS)[number];
export const DEFAULT_TAB_ACTION_ORDER: TabActionKey[] = [...TAB_ACTION_KEYS];

export interface AppState {
  tabs: TabState[];
  activeTabId: string;
  tabBarPosition: TabBarPosition;
  /** xterm scrollback 行数 */
  terminalScrollbackLines: number;
  /** 同时允许的无头浏览器会话数（1–8） */
  browserSessionLimit: number;
  /** 隐藏底部快捷键提示栏 */
  hideHintBar: boolean;
  /** 隐藏标签栏（靠近配置的边缘时滑出） */
  hideTabBar: boolean;
  /** 界面风格：flat 纯色，gradient 渐变 */
  visualStyle: VisualStyle;
  /** 全局背景色 */
  themeBackground: string;
  /** 全局 UI 组件底色 */
  themeUi: string;
  /** 全局文字色 */
  themeText: string;
  /** 右上角功能图标的顺序（设置、退出固定在最右） */
  tabActionOrder: TabActionKey[];
  /** 在主界面隐藏的功能图标（设置、退出不在此列） */
  hiddenTabActions: TabActionKey[];
}
