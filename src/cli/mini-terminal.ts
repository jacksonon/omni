/**
 * mini 终端标题（对标 Codex `terminal_title.rs` / `bottom_pane/title_setup.rs` /
 * `chatwidget/status_surfaces.rs`）：`mini.terminalTitle` 为有序项数组（缺省
 * Codex 默认 `['activity','thread-name','project-name']`），false 关闭标题管理。
 * - 项之间用 ` | ` 连接；activity 项两侧用单个空格（`project <activity> Working`）
 * - 等待审批/提问且包含 activity 时使用 `[ ! ] Action Required | ...` 前缀
 * - 空数组/全部项无值 → 返回 ''（调用方清空标题）
 */
import { formatTokenCount } from '../config/model-context.js';
import { formatCompact } from '../tui/layout.js';

export const MINI_TERMINAL_SPINNER_FRAMES = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];
export const ACTION_REQUIRED_PREFIX = '[ ! ] Action Required';
export const DEFAULT_MINI_TERMINAL_TITLE_ITEMS = ['activity', 'thread-name', 'project-name'];

export interface MiniTerminalTitleData {
  appName?: string;
  cwd?: string;
  projectName?: string;
  gitBranch?: string | null;
  /** 当前运行态：idle / running / action（等待审批或回答） */
  state?: 'idle' | 'running' | 'action';
  /** 活动帧下标（缺省按时间计算；测试可固定） */
  activityFrame?: number;
  /** 线程名（未命名时省略） */
  threadName?: string;
  /** 线程标题（未命名时回退 threadName/sessionId） */
  threadTitle?: string;
  sessionId?: string;
  model?: string;
  modelWithReasoning?: string;
  reasoning?: string;
  contextLimit?: number;
  contextUsed?: number;
  estimated?: boolean;
  version?: string;
  usedTokens?: number;
  inputTokens?: number;
  outputTokens?: number;
  estimatedThreadCost?: number;
  permission?: string;
  taskProgress?: string;
}

/** 兼容 Codex 别名（spinner/status/thread/project/session-id 等） */
const ITEM_ALIASES: Record<string, string> = {
  spinner: 'activity',
  status: 'run-state',
  thread: 'thread-title',
  project: 'project-name',
  'project-root': 'project-name',
  'session-id': 'thread-id',
  'model-name': 'model',
  'context-usage': 'context-used',
};

export function normalizeMiniTerminalTitleItems(items: readonly unknown[]): string[] {
  const out: string[] = [];
  for (const raw of items) {
    if (typeof raw !== 'string') continue;
    const id = ITEM_ALIASES[raw.trim()] ?? raw.trim();
    if (!id || out.includes(id)) continue;
    out.push(id);
  }
  return out;
}

function projectNameOf(data: MiniTerminalTitleData): string {
  if (data.projectName) return data.projectName;
  const cwd = (data.cwd ?? '').replace(/\/+$/, '');
  if (!cwd) return '';
  return cwd.split('/').filter(Boolean).pop() ?? '/';
}

function frameOf(data: MiniTerminalTitleData): string {
  const index = data.activityFrame ?? Math.floor(Date.now() / 100);
  return MINI_TERMINAL_SPINNER_FRAMES[((index % MINI_TERMINAL_SPINNER_FRAMES.length) + MINI_TERMINAL_SPINNER_FRAMES.length) % MINI_TERMINAL_SPINNER_FRAMES.length]!;
}

/** 单项取值（无数据返回 null，调用方省略该项） */
export function miniTerminalTitleValue(id: string, data: MiniTerminalTitleData): string | null {
  switch (id) {
    case 'app-name':
      return data.appName ?? 'Omni';
    case 'project-name': {
      const name = projectNameOf(data);
      return name || null;
    }
    case 'current-dir':
      return data.cwd || null;
    case 'activity':
      if (data.state === 'running') return frameOf(data);
      return null;
    case 'run-state':
      if (data.state === 'running') return 'Working';
      if (data.state === 'action') return 'Action Required';
      return 'Ready';
    case 'thread-name':
      return data.threadName || null;
    case 'thread-title':
      return data.threadTitle || data.threadName || data.sessionId || null;
    case 'thread-id':
      return data.sessionId || null;
    case 'git-branch':
      return data.gitBranch || null;
    case 'context-remaining':
      if (!data.contextLimit || data.contextUsed === undefined) return null;
      return `Context ${data.estimated ? '~' : ''}${Math.max(0, Math.min(100, Math.round((1 - data.contextUsed / data.contextLimit) * 100)))}% left`;
    case 'context-used':
      if (!data.contextLimit || data.contextUsed === undefined) return null;
      return `Context ${data.estimated ? '~' : ''}${Math.max(0, Math.min(100, Math.round((data.contextUsed / data.contextLimit) * 100)))}% used`;
    case 'context-window-size':
      return data.contextLimit ? `${formatTokenCount(data.contextLimit)} window` : null;
    case 'model':
      return data.model || null;
    case 'model-with-reasoning':
      if (!data.model) return null;
      return data.modelWithReasoning ?? (data.reasoning ? `${data.model} ${data.reasoning}` : data.model);
    case 'reasoning':
      return data.reasoning || null;
    case 'version':
      return data.version ? `v${data.version}` : null;
    case 'used-tokens': {
      const total = data.usedTokens ?? ((data.inputTokens ?? 0) + (data.outputTokens ?? 0));
      return total > 0 ? `${formatCompact(total)} tokens` : null;
    }
    case 'total-input-tokens':
      return (data.inputTokens ?? 0) > 0 ? `In ${formatCompact(data.inputTokens!)}` : null;
    case 'total-output-tokens':
      return (data.outputTokens ?? 0) > 0 ? `Out ${formatCompact(data.outputTokens!)}` : null;
    case 'estimated-thread-cost':
      return (data.estimatedThreadCost ?? 0) > 0 ? `$${data.estimatedThreadCost!.toFixed(4)}` : null;
    case 'permissions':
      return data.permission || null;
    case 'task-progress':
      return data.taskProgress || null;
    default:
      return null;
  }
}

/** 构建终端标题（纯函数） */
export function buildMiniTerminalTitle(
  items: readonly string[] | undefined,
  data: MiniTerminalTitleData
): string {
  const ids = normalizeMiniTerminalTitleItems(items ?? DEFAULT_MINI_TERMINAL_TITLE_ITEMS);
  if (ids.length === 0) return '';
  const actionRequired = data.state === 'action' && (ids.includes('activity') || ids.includes('spinner'));
  if (actionRequired) {
    const parts = [ACTION_REQUIRED_PREFIX];
    for (const id of ids) {
      if (id === 'activity' || id === 'run-state') continue;
      const value = miniTerminalTitleValue(id, data);
      if (value) parts.push(value);
    }
    return parts.join(' | ');
  }
  let out = '';
  let prev: string | null = null;
  for (const id of ids) {
    const value = miniTerminalTitleValue(id, data);
    if (!value) continue;
    if (prev !== null) {
      out += prev === 'activity' || id === 'activity' ? ' ' : ' | ';
    }
    out += value;
    prev = id;
  }
  return out;
}
