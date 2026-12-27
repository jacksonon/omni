import { isMiniSteerKey, miniExtendedKey, type MiniInputActions, type MiniInputKey, type MiniPendingInput, type MiniSubmitMode } from './mini-input.js';
import { dockMiniViewport, restoreMiniViewport } from './mini-viewport.js';
import { miniPanelBackground, miniSelection, miniStatusColor } from './mini-theme.js';
/** mini 输入区装饰：原生 readline 负责编辑，显示层补灰底、占位与两行状态。 */
import { applyMentionInsert, fuzzySlashMatch, matchMention, MINI_SLASH_DESCRIPTIONS } from './picker.js';
import { formatTokenCount } from '../config/model-context.js';
import { bold, dim, magenta, red, useColor, yellow } from '../ui.js';
import { detectMention } from '../tui/mention.js';
import { visualWidth } from '../tui/width.js';
import { truncateToWidth } from '../output/format.js';

export interface MiniComposerStatus {
  model: string;
  effort?: string;
  contextLimit?: number;
  contextUsed?: number;
  estimated?: boolean;
  running: boolean;
  plan: boolean;
  /** mini 状态行扩展数据（Codex status_line 项数据源；由 interactive provider 注入） */
  cwd?: string;
  gitBranch?: string | null;
  permission?: string;
  version?: string;
  inputTokens?: number;
  outputTokens?: number;
  costUsd?: number;
  sessionId?: string;
  taskProgress?: string;
  /** 配置 `mini.statusLine` 有序项（缺省 DEFAULT_MINI_STATUS_ITEMS；空数组隐藏状态行） */
  statusLineItems?: string[];
}

/** Codex `status_line` 对等项（id 与 Codex 序列化名一致；`status`/`plan-mode` 为 Omni 扩展） */
export const MINI_STATUS_ITEMS: { id: string; label: string; labelEn: string }[] = [
  { id: 'model-with-reasoning', label: '模型 + 思考级别', labelEn: 'Model with reasoning' },
  { id: 'model', label: '模型名', labelEn: 'Model name' },
  { id: 'reasoning', label: '思考级别', labelEn: 'Reasoning' },
  { id: 'context-window-size', label: '上下文窗口大小', labelEn: 'Context window size' },
  { id: 'context-remaining', label: '上下文剩余百分比', labelEn: 'Context remaining' },
  { id: 'context-used', label: '上下文已用百分比', labelEn: 'Context used' },
  { id: 'used-tokens', label: '会话总 token', labelEn: 'Used tokens' },
  { id: 'total-input-tokens', label: '输入 token', labelEn: 'Total input tokens' },
  { id: 'total-output-tokens', label: '输出 token', labelEn: 'Total output tokens' },
  { id: 'current-dir', label: '当前目录', labelEn: 'Current directory' },
  { id: 'project-name', label: '项目名', labelEn: 'Project name' },
  { id: 'git-branch', label: 'Git 分支', labelEn: 'Git branch' },
  { id: 'status', label: '运行状态', labelEn: 'Run state' },
  { id: 'permissions', label: '权限档位', labelEn: 'Permissions' },
  { id: 'version', label: '版本号', labelEn: 'Version' },
  { id: 'estimated-thread-cost', label: '会话成本估算', labelEn: 'Estimated cost' },
  { id: 'session-id', label: '会话 ID', labelEn: 'Session ID' },
  { id: 'task-progress', label: '任务进度', labelEn: 'Task progress' },
  { id: 'plan-mode', label: '计划模式标记', labelEn: 'Plan mode' },
];

/** 缺省项 = 原 mini 固定状态行（model+effort · window · Context left · Plan · Working/Ready） */
export const DEFAULT_MINI_STATUS_ITEMS = [
  'model-with-reasoning',
  'context-window-size',
  'context-remaining',
  'plan-mode',
  'run-state',
];

type StatusSegKind = 'model' | 'muted' | 'warn' | 'danger' | 'plan' | 'working' | 'ready';

/** 纯函数：按 statusLineItems 生成 Codex 风格状态段（空文本项隐藏） */
export function miniStatusSegments(status: MiniComposerStatus): Array<{ text: string; kind: StatusSegKind }> {
  const items = status.statusLineItems ?? DEFAULT_MINI_STATUS_ITEMS;
  const segments: Array<{ text: string; kind: StatusSegKind }> = [];
  const add = (text: string, kind: StatusSegKind): void => {
    if (text) segments.push({ text, kind });
  };
  for (const raw of items) {
    const id = raw === 'run-state' ? 'status' : raw;
    switch (id) {
      case 'model':
        add(status.model, 'model');
        break;
      case 'model-with-reasoning':
        add(status.model + (status.effort ? ` ${status.effort}` : ''), 'model');
        break;
      case 'reasoning':
        add(status.effort ?? '', 'muted');
        break;
      case 'context-window-size':
        add(status.contextLimit ? `${formatTokenCount(status.contextLimit)} window` : '', 'muted');
        break;
      case 'context-remaining':
        if (status.contextLimit && status.contextUsed !== undefined) {
          const left = Math.max(0, Math.min(100, Math.round((1 - status.contextUsed / status.contextLimit) * 100)));
          add(`Context ${status.estimated ? '~' : ''}${left}% left`, left < 10 ? 'danger' : left < 25 ? 'warn' : 'muted');
        }
        break;
      case 'context-used':
        if (status.contextLimit && status.contextUsed !== undefined) {
          const used = Math.max(0, Math.min(100, Math.round((status.contextUsed / status.contextLimit) * 100)));
          add(`Context ${status.estimated ? '~' : ''}${used}% used`, used >= 90 ? 'danger' : used >= 75 ? 'warn' : 'muted');
        }
        break;
      case 'used-tokens': {
        const total = (status.inputTokens ?? 0) + (status.outputTokens ?? 0);
        add(total > 0 ? `${formatTokenCount(total)} tokens` : '', 'muted');
        break;
      }
      case 'total-input-tokens':
        add((status.inputTokens ?? 0) > 0 ? `In ${formatTokenCount(status.inputTokens!)}` : '', 'muted');
        break;
      case 'total-output-tokens':
        add((status.outputTokens ?? 0) > 0 ? `Out ${formatTokenCount(status.outputTokens!)}` : '', 'muted');
        break;
      case 'current-dir':
        add(status.cwd ?? '', 'muted');
        break;
      case 'project-name':
        add(status.cwd ? status.cwd.split('/').filter(Boolean).pop() ?? '/' : '', 'muted');
        break;
      case 'git-branch':
        add(status.gitBranch ?? '', 'muted');
        break;
      case 'status':
        add(status.running ? 'Working' : 'Ready', status.running ? 'working' : 'ready');
        break;
      case 'permissions':
        add(status.permission ?? '', 'muted');
        break;
      case 'version':
        add(status.version ? `v${status.version}` : '', 'muted');
        break;
      case 'estimated-thread-cost':
        add((status.costUsd ?? 0) > 0 ? `$${status.costUsd!.toFixed(4)}` : '', 'muted');
        break;
      case 'session-id':
        add(status.sessionId ?? '', 'muted');
        break;
      case 'task-progress':
        add(status.taskProgress ?? '', 'muted');
        break;
      case 'plan-mode':
        if (status.plan) add('Plan', 'plan');
        break;
      default:
        break;
    }
  }
  return segments;
}

export function miniComposerStatus(status: MiniComposerStatus, width: number): string {
  const segments = miniStatusSegments(status);
  if (segments.length === 0) return '';
  const maxW = Math.max(1, width - 1);
  // 窄屏优先保留模型与运行状态，超长模型名按显示列裁剪（全部在纯文本阶段完成，避免截断 ANSI）。
  while (segments.length > 2 && visualWidth(`  ${segments.map(s => s.text).join(' · ')}`) > maxW) {
    segments.splice(1, 1);
  }
  if (segments.length === 2) {
    // plain 前缀 `  ` 占 2 列，另有 ` · ` 分隔符；旧公式漏扣 2 列会导致末尾溢出一列。
    const room = maxW - 2 - visualWidth(` · ${segments[1]!.text}`);
    segments[0]!.text = truncateToWidth(segments[0]!.text, Math.max(0, room));
  }
  const plain = `  ${segments.map(s => s.text).join(' · ')}`;
  if (!useColor) {
    return visualWidth(plain) <= maxW ? plain : truncateToWidth(plain, maxW);
  }
  if (visualWidth(plain) > maxW) {
    return `${miniStatusColor()}${truncateToWidth(plain, maxW)}\x1b[0m`;
  }
  const sep = dim(' · ');
  const styled = segments.map((seg) => {
    switch (seg.kind) {
      case 'model': return `${miniStatusColor(false)}${seg.text}\x1b[0m`;
      case 'danger': return red(seg.text);
      case 'warn': return yellow(seg.text);
      case 'plan': return magenta(seg.text);
      case 'working': return `\x1b[1m${miniStatusColor(true)}${seg.text}\x1b[0m`;
      case 'ready':
      case 'muted':
      default:
        return dim(seg.text);
    }
  });
  return `  ${styled.join(sep)}`;
}

/** 跟进消息属于输入区上方的临时对话流；消费后由正式用户消息接替。 */
export function miniPendingRows(items: readonly MiniPendingInput[], width: number, limit: number): string[] {
  if (items.length === 0 || limit < 2) return [];
  const rows: Array<{ text: string; style: 'bold' | 'dim' }> = [];
  const steering = items.filter(item => item.mode === 'steer');
  const queued = items.filter(item => item.mode === 'queue');
  if (steering.length) {
    rows.push({ text: '• Steering current turn', style: 'bold' });
    for (const item of steering) rows.push({ text: `  ↳ ${item.text.replace(/\s+/g, ' ')}`, style: 'dim' });
  }
  if (queued.length) {
    rows.push({ text: '• Queued follow-up inputs', style: 'bold' });
    for (const item of queued) rows.push({ text: `  ↳ ${item.text.replace(/\s+/g, ' ')}`, style: 'dim' });
    rows.push({ text: '  ↑ edit last queued message', style: 'dim' });
  }
  const visible = rows.length > limit
    ? [rows[0]!, { text: `  … ${items.length} pending messages`, style: 'dim' as const }, ...(limit > 2 ? rows.slice(-(limit - 2)) : [])]
    : rows;
  const maxW = Math.max(1, width - 1);
  // 先按显示宽度截断纯文本，再包裹 ANSI 样式，防止截断 SGR 序列导致样式泄漏。
  return visible.map(({ text, style }) => {
    const clipped = truncateToWidth(text, maxW);
    return style === 'bold' ? bold(clipped) : dim(clipped);
  });
}

/** 多行草稿已缓冲的前置行预览（显示在活跃 `… ` 续行上方，最多展示 4 行）。 */
export function miniContinuedRows(lines: readonly string[], width: number, limit: number): string[] {
  if (lines.length === 0 || limit < 1) return [];
  const maxShow = Math.min(4, limit);
  const maxW = Math.max(1, width - 1);
  const out: string[] = [];
  if (lines.length > maxShow) {
    if (maxShow === 1) {
      return [dim(truncateToWidth(`  … (${lines.length} lines above)`, maxW))];
    }
    const hidden = lines.length - (maxShow - 1);
    out.push(dim(truncateToWidth(`  … (${hidden} more ${hidden === 1 ? 'line' : 'lines'} above)`, maxW)));
    for (const l of lines.slice(-(maxShow - 1))) {
      out.push(dim(truncateToWidth(`  ${l.replace(/\t/g, '  ')}`, maxW)));
    }
    return out;
  }
  lines.forEach((l, i) => {
    const prefix = i === 0 ? '› ' : '  ';
    out.push(dim(truncateToWidth(`${prefix}${l.replace(/\t/g, '  ')}`, maxW)));
  });
  return out;
}

/** Node promises readline 用 Symbol 方法，旧运行时用字符串别名。 */
function methodKey(rl: object, name: string): string | symbol | undefined {
  for (let proto: object | null = rl; proto; proto = Object.getPrototypeOf(proto)) {
    const key = Object.getOwnPropertySymbols(proto).find(symbol => symbol.description === name);
    if (key) return key;
  }
  return name in rl ? name : undefined;
}

export interface MiniComposer {
  clearInput(): void;
  suspend(): void;
  resume(): void;
  /** 提交后清除完整编辑块（含上下留白），供消息流重新排版。 */
  clearSubmitted(): boolean;
  dispose(): void;
}

export function installMiniComposer(input: object, getStatus: () => MiniComposerStatus, getActions: () => MiniInputActions | undefined = () => undefined): MiniComposer | null {
  if (!process.stdin.isTTY || !process.stdout.isTTY) return null;
  // readline 的内部绘制方法仅用于包裹渲染，不修改 line/cursor 的编辑语义。
  const rl = input as Record<string | symbol, any>;
  const refreshKey = methodKey(rl, '_refreshLine');
  const ttyKey = methodKey(rl, '_ttyWrite');
  const writeKey = methodKey(rl, '_writeToOutput');
  if (!refreshKey || !ttyKey || !writeKey) return null;
  const refresh = rl[refreshKey], ttyWrite = rl[ttyKey], write = rl[writeKey];
  const out = process.stdout;
  const bg = miniPanelBackground;
  let padded = false;
  let submittedRows = 0;
  let submittedCleared = false;
  let anchorNext = false;
  let contentAnchor = false;
  let anchoredHeight = 0;
  let drawing = false;
  let visible = false;
  let disposed = false;
  let suspended = false;
  let generation = 0;
  let renderedWidth = out.columns || 80;
  let renderedHeight = out.rows || 24;
  let menuHeight = 0;
  let menuVisibleRows = 8;
  let pendingHeight = 0;
  let contHeight = 0;
  let inPaste = false;
  let fromHistory = false;
  let selected = 0;
  let lastQuery = '';
  let dismissedFor: string | null = null;
  let mentionCache: { cwd: string; query: string; cands: string[]; at: number } | null = null;
  const cachedMatchMention = (line: string, cursor: number): ReturnType<typeof matchMention> => {
    if (line.trimStart().startsWith('/')) return null;
    const cwd = process.cwd();
    const detected = detectMention(line, cursor);
    if (!detected) return null;
    const now = Date.now();
    if (mentionCache && mentionCache.cwd === cwd && mentionCache.query === detected.query && now - mentionCache.at < 300) {
      return { atIndex: detected.atIndex, query: detected.query, cands: mentionCache.cands };
    }
    const res = matchMention(line, cwd, cursor);
    if (!res) return null;
    mentionCache = { cwd, query: res.query, cands: res.cands, at: now };
    return res;
  };
  type ComposerMenu =
    | { kind: 'slash'; items: string[]; dismissedKey: string }
    | { kind: 'mention'; items: string[]; atIndex: number; query: string; dismissedKey: string };
  const currentMenu = (): ComposerMenu | null => {
    if (inPaste || fromHistory) return null;
    const line = rl.line as string;
    if (dismissedFor !== null && line !== dismissedFor) dismissedFor = null;
    if (getStatus().running) return null;
    if (/^\/[a-zA-Z-]*$/.test(line)) {
      if (line === dismissedFor) return null;
      const commands = fuzzySlashMatch(line.slice(1));
      let items = commands;
      // 裸 / 优先显示常用入口，其余命令仍可通过方向键与过滤找到。
      if (line === '/') {
        const first = ['/model', '/variants', '/permission', '/status', '/context', '/plan', '/review', '/mcp'];
        items = [...first.filter(c => commands.includes(c)), ...commands.filter(c => !first.includes(c))];
      }
      if (items.length === 0) return null;
      if (line !== lastQuery) { selected = 0; lastQuery = line; }
      return { kind: 'slash', items, dismissedKey: line };
    }
    if (line === dismissedFor) return null;
    const cursor = typeof rl.cursor === 'number' ? rl.cursor : line.length;
    const mention = cachedMatchMention(line, cursor);
    if (!mention || mention.cands.length === 0) return null;
    const key = `m:${mention.atIndex}:${mention.query}`;
    if (key !== lastQuery) { selected = 0; lastQuery = key; }
    return { kind: 'mention', items: mention.cands, atIndex: mention.atIndex, query: mention.query, dismissedKey: line };
  };
  const positions = () => {
    const cursor = rl.cursor;
    const pos = rl.getCursorPos();
    try { rl.cursor = rl.line.length; return { pos, end: rl.getCursorPos() }; }
    finally { rl.cursor = cursor; }
  };
  const move = (rows: number) => rows ? `\x1b[${Math.abs(rows)}${rows > 0 ? 'B' : 'A'}` : '';
  const restoreColumn = (cols: number) => `\r${cols ? `\x1b[${cols}C` : ''}`;
  const restoreContent = (): boolean => {
    if (!contentAnchor) return false;
    restoreMiniViewport(out);
    contentAnchor = false;
    padded = false;
    menuHeight = 0;
    pendingHeight = 0;
    contHeight = 0;
    rl.prevRows = 0;
    visible = false;
    return true;
  };
  const hideFooter = () => {
    if (!visible) return;
    const { pos, end } = positions();
    const topRows = contHeight + (padded ? 1 : 0);
    if (topRows > 0) {
      out.write(`${move(-(pos.rows + topRows))}\r\x1b[0m`);
      for (let i = 0; i < topRows; i++) out.write('\x1b[2K\n\r');
      out.write(`${move(pos.rows)}${restoreColumn(pos.cols)}`);
    }
    const down = end.rows - pos.rows + 1;
    out.write(`\x1b[0m${move(down)}\r\x1b[0J${move(-down)}${restoreColumn(pos.cols)}`);
    visible = false;
  };
  rl[writeKey] = function(text: string) {
    if (!drawing) return write.call(this, text);
    const painted = text
      .replace(/\r?\n/g, `${bg()}\x1b[K\r\n${bg()}`)
      .replace(/\x1b\[0m/g, `\x1b[0m${bg()}`);
    return write.call(this, bg() + painted);
  };
  rl[refreshKey] = function() {
    if (disposed) return refresh.call(this);
    if (suspended || inPaste) return;
    // 无论启动、流式输出还是命令结束，新显示的输入区都走同一个页底布局。
    if (!visible) anchorNext = true;
    const width = out.columns || 80;
    const termRows = Math.max(1, out.rows || 24);
    const resized = width !== renderedWidth || termRows !== renderedHeight;
    if (resized) {
      renderedWidth = width;
      renderedHeight = termRows;
      // 终端已按新宽度重排，readline 的旧 prevRows 不能继续用来回退。
      rl.prevRows = rl.getCursorPos().rows;
    }
    const menu = currentMenu();
    const commands = menu?.items ?? [];
    const menuKind = menu?.kind;
    const endRows = positions().end.rows;
    // 极矮终端渐进收缩装饰行，确保输入区总高不超过 out.rows（防越底滚屏与光标漂移）。
    const showHint = termRows >= endRows + 5;
    const showTopPad = termRows >= endRows + 4;
    const showBottomPad = termRows >= endRows + 3;
    const showStatus = termRows >= endRows + 2;
    const chromeRows = (showTopPad ? 1 : 0) + (showBottomPad ? 1 : 0) + (showStatus ? 1 : 0) + (showHint ? 1 : 0);
    const baseHeight = endRows + 1 + chromeRows;
    const overlayBudget = Math.max(0, termRows - baseHeight - 1);
    const contLines = getActions()?.continuedLines?.() ?? [];
    const contRows = miniContinuedRows(contLines, width, overlayBudget);
    const afterContBudget = Math.max(0, overlayBudget - contRows.length);
    const height = afterContBudget >= 3
      ? Math.max(0, Math.min(8, afterContBudget - 2, commands.length))
      : 0;
    menuVisibleRows = Math.max(1, height || 8);
    const pendingItems = getActions()?.pending() ?? [];
    const pendingBudget = Math.max(0, afterContBudget - (height ? height + 2 : 0));
    const pendingRows = miniPendingRows(pendingItems, width, pendingBudget);
    const inputHeight = Math.min(termRows, baseHeight + (height ? height + 2 : 0) + pendingRows.length + contRows.length);
    if (contentAnchor && (resized || inputHeight !== anchoredHeight)) anchorNext = true;
    const anchorFrame = anchorNext && out.writableCorked === 0;
    if (anchorNext) {
      anchorNext = false;
      if (anchorFrame) {
        out.cork();
        out.write('\x1b[?2026h');
      }
      if (!restoreContent() && visible) {
        const { pos } = positions();
        out.write(`${move(-(pos.rows + menuHeight + pendingHeight + contHeight + (padded ? 1 : 0)))}\r\x1b[0m\x1b[0J`);
      }
      anchoredHeight = inputHeight;
      dockMiniViewport(out, inputHeight);
      contentAnchor = true;
      menuHeight = 0;
      pendingHeight = 0;
      contHeight = 0;
      padded = false;
      visible = false;
      rl.prevRows = 0;
    }
    selected = Math.min(selected, Math.max(0, commands.length - 1));
    // 面板与输入共用一块受控区域；行数变更先清旧块，再顺序重画，不覆盖聊天记录。
    const rebuild = menuHeight > 0 || height > 0 || pendingHeight > 0 || pendingRows.length > 0 || contHeight > 0 || contRows.length > 0;
    if (rebuild) {
      out.write(`\x1b[0m${move(-((rl.prevRows || 0) + menuHeight + pendingHeight + contHeight + (padded ? 1 : 0)))}\r\x1b[0J`);
      rl.prevRows = 0;
      const innerW = Math.max(1, width - 1);
      const start = Math.max(0, Math.min(selected - Math.floor(height / 2), commands.length - height));
      const nameWidth = Math.min(18, Math.max(8, Math.floor(width / 3)));
      const menuTitle = menuKind === 'mention' ? '  文件' : '  命令';
      if (height) {
        const counter = `${selected + 1}/${commands.length}`;
        const counterW = visualWidth(counter);
        const leftTitle = truncateToWidth(menuTitle, Math.max(1, innerW - counterW - 2));
        const headerPad = ' '.repeat(Math.max(1, innerW - visualWidth(leftTitle) - counterW));
        const header = visualWidth(leftTitle) + 1 + counterW <= innerW
          ? `${bold(leftTitle)}${bg()}${headerPad}${dim(counter)}`
          : bold(truncateToWidth(menuTitle, innerW));
        out.write(`${bg()}${header}${bg()}\x1b[K\x1b[0m\n\r`);
        for (let i = start; i < start + height; i++) {
          const item = commands[i]!;
          const label = menuKind === 'mention'
            ? `@${item}`
            : (width >= 36 ? truncateToWidth(item, nameWidth).padEnd(nameWidth) + '  ' + (MINI_SLASH_DESCRIPTIONS[item] ?? '') : item);
          const row = truncateToWidth(`${i === selected ? '› ' : '  '}${label}`, innerW);
          const color = i === selected ? miniSelection() : bg();
          out.write(`${color}${row}\x1b[K\x1b[0m\n\r`);
        }
        // 菜单面板与输入区之间留 1 行终端底色间隙，视觉层次清晰分离。
        out.write('\x1b[0m\x1b[K\n\r');
      }
      menuHeight = height ? height + 2 : 0;
      for (const row of pendingRows) out.write(`\x1b[0m${row}\x1b[K\n\r`);
      pendingHeight = pendingRows.length;
      padded = false;
      contHeight = 0;
    }
    if (showTopPad) {
      if (!padded || rebuild) {
        out.write(`${bg()}\x1b[K\n\r\x1b[0m`);
        padded = true;
      } else {
        // 重画顶部留白，不改变 readline 的行内位置。
        const pos = rl.getCursorPos();
        out.write(`${move(-(pos.rows + contHeight + 1))}\r${bg()}\x1b[K\x1b[0m${move(pos.rows + contHeight + 1)}${restoreColumn(pos.cols)}`);
      }
    } else {
      padded = false;
    }
    if (rebuild && contRows.length > 0) {
      for (const row of contRows) out.write(`${bg()}${row}${bg()}\x1b[K\x1b[0m\n\r`);
      contHeight = contRows.length;
    }
    drawing = true;
    // readline 自己的 ED 清屏必须使用终端底色；只在真正写文本时附加灰底。
    out.write('\x1b[0m');
    try { refresh.call(this); } finally { drawing = false; }
    const { pos, end } = positions();
    const tailRows = end.rows - pos.rows;
    out.write(`${move(tailRows)}${restoreColumn(end.cols)}${bg()}\x1b[K`);
    if (!rl.line && contRows.length === 0) {
      out.write(dim(truncateToWidth('Ask Omni to do anything', Math.max(0, width - end.cols - 1))));
    }
    let belowRows = 0;
    if (showBottomPad) {
      out.write(`${bg()}\n\r\x1b[K\x1b[0m`);
      belowRows += 1;
    } else {
      out.write('\x1b[0m');
    }
    if (showStatus) {
      out.write('\n\r\x1b[0J');
      out.write(miniComposerStatus(getStatus(), width));
      belowRows += 1;
    }
    if (showHint) {
      const hasQueued = pendingItems.some(p => p.mode === 'queue');
      const hintText = menuHeight
        ? (menuKind === 'mention' ? '  ↑↓ 选择 · tab/enter 插入 · esc 关闭' : '  ↑↓ 选择 · tab 填入 · enter 执行 · esc 关闭')
        : getStatus().running
          ? (hasQueued ? '  esc interrupt · tab queue · cmd/ctrl+enter steer · ↑ edit queue' : '  esc interrupt · tab queue · cmd/ctrl+enter steer')
          : '  @ 文件 · / 命令 · ? 快捷键 · ctrl+t 展开';
      out.write(`\n\r${dim(truncateToWidth(hintText, Math.max(1, width - 1)))}`);
      belowRows += 1;
    }
    out.write(`${move(-(end.rows - pos.rows + belowRows))}${restoreColumn(pos.cols)}\x1b[0m`);
    visible = true;
    generation++;
    if (anchorFrame) {
      out.write('\x1b[?2026l');
      out.uncork();
    }
  };
  const clearInput = () => {
    if (restoreContent()) return;
    if (!visible) { out.write('\r\x1b[2K'); return; }
    const { pos } = positions();
    out.write(`\x1b[0m${move(-(pos.rows + menuHeight + pendingHeight + contHeight + (padded ? 1 : 0)))}\r\x1b[0J`);
    menuHeight = 0;
    pendingHeight = 0;
    contHeight = 0;
    padded = false;
    rl.prevRows = 0;
    visible = false;
  };
  rl[ttyKey] = function(text: string, key?: MiniInputKey) {
    if (key?.miniBuffered) return;
    if (key?.name === 'paste-start') {
      inPaste = true;
      fromHistory = false;
      return ttyWrite.call(this, text, key);
    }
    if (key?.name === 'paste-end') {
      inPaste = false;
      const r = ttyWrite.call(this, text, key);
      if (!rl.closed) rl[refreshKey]();
      return r;
    }
    if (inPaste) {
      return ttyWrite.call(this, text, key);
    }
    const decoded = miniExtendedKey(key?.sequence ?? text ?? '');
    if (decoded?.release) {
      if (key) Object.assign(key, { name: undefined, ctrl: false, meta: false, super: false, miniHandled: true });
      return;
    }
    if (decoded) {
      key ??= {};
      Object.assign(key, decoded);
      text = decoded.super && decoded.name !== 'return' ? '' : decoded.text;
    }
    const actions = suspended ? undefined : getActions();
    const enter = key?.name === 'return' || key?.name === 'enter';
    const line = rl.line as string;
    const resetDraft = () => {
      clearInput();
      rl.line = ''; rl.cursor = 0; rl.prevRows = 0;
    };
    const isAltEnter = (key?.meta && enter) || key?.sequence === '\x1b\r' || key?.sequence === '\x1b\n';
    const isShiftEnter = (key?.shift && enter) || key?.sequence === '\x1b[13;2u' || key?.sequence === '\x1b[27;2;13~';
    if (actions && (isShiftEnter || isAltEnter) && !isMiniSteerKey(key)) {
      if (key) key.miniHandled = true;
      fromHistory = false;
      resetDraft();
      actions.continueLine(line);
      rl[refreshKey]();
      return;
    }
    if (actions && key?.name === 'up' && !line && !key.ctrl && !key.meta && !key.super) {
      const previous = actions.editLastQueued();
      if (previous !== null) {
        fromHistory = false;
        resetDraft();
        const parts = previous.replace(/\r\n/g, '\n').split('\n');
        if (parts.length > 1) {
          for (const p of parts.slice(0, -1)) actions.continueLine(p);
          rl.line = parts[parts.length - 1]!;
        } else {
          rl.line = previous;
        }
        rl.cursor = rl.line.length;
        rl[refreshKey]();
        return;
      }
    }
    const isBusy = !!actions?.busy();
    const tabMessage = isBusy && key?.name === 'tab' && !key.ctrl && !key.shift && !key.meta && !key.super && !!line.trim() &&
      !line.trimStart().startsWith('/') && !cachedMatchMention(line, rl.cursor);
    const steer = !!actions && isMiniSteerKey(key);
    const isStop = line.trim() === '/stop';
    if (actions && isBusy && !isStop && (steer || tabMessage || enter)) {
      if (key) key.miniHandled = true;
      fromHistory = false;
      resetDraft();
      const mode: MiniSubmitMode = steer && !line.trimStart().startsWith('/') ? 'steer' : 'queue';
      actions.submit(line, mode);
      rl[refreshKey]();
      return;
    }
    if (steer) {
      key ??= {};
      key.name = 'return'; key.ctrl = false; key.super = false;
      text = '\r';
    }
    const menu = currentMenu();
    // Node 对孤 ESC 延迟约 500ms 后发出 name=escape 且 meta=true（当作 Alt 前缀），
    // 若被 !meta 守卫挡住，Esc 关不掉面板、只会原样重绘——escape 单独放行。
    if (menu && !key?.super && (!key?.meta || key?.name === 'escape')) {
      const isUp = (!key?.ctrl && key?.name === 'up') || (key?.ctrl && key.name === 'p');
      const isDown = (!key?.ctrl && key?.name === 'down') || (key?.ctrl && key.name === 'n');
      if (isUp || isDown) {
        if (key) key.miniHandled = true;
        selected = (selected + (isUp ? -1 : 1) + menu.items.length) % menu.items.length;
        rl[refreshKey]();
        return;
      }
      if (!key?.ctrl && (key?.name === 'pageup' || key?.name === 'pagedown')) {
        if (key) key.miniHandled = true;
        selected = key.name === 'pageup'
          ? Math.max(0, selected - menuVisibleRows)
          : Math.min(menu.items.length - 1, selected + menuVisibleRows);
        rl[refreshKey]();
        return;
      }
      if (!key?.ctrl && (key?.name === 'home' || key?.name === 'end')) {
        if (key) key.miniHandled = true;
        selected = key.name === 'home' ? 0 : menu.items.length - 1;
        rl[refreshKey]();
        return;
      }
      if (!key?.ctrl && key?.name === 'escape') {
        if (key) key.miniHandled = true;
        dismissedFor = menu.dismissedKey;
        rl[refreshKey]();
        return;
      }
      if (!key?.ctrl && (key?.name === 'tab' || key?.name === 'return' || key?.name === 'enter')) {
        if (key) key.miniHandled = true;
        if (menu.kind === 'mention') {
          const picked = menu.items[selected]!;
          const ins = applyMentionInsert(line, menu.atIndex, menu.query.length, picked);
          rl.line = ins.text;
          rl.cursor = ins.cursor;
          dismissedFor = picked.endsWith('/') ? null : ins.text;
          rl[refreshKey]();
          return;
        }
        rl.line = menu.items[selected] + (key.name === 'tab' ? ' ' : '');
        rl.cursor = rl.line.length;
        dismissedFor = rl.line;
        rl[refreshKey]();
        if (key.name === 'tab') return;
      }
    }
    // 无菜单时 ↑/↓ 浏览输入历史，期间抑制 / 与 @ 菜单弹出，避免被历史命令锁住方向键。
    if (!menu && !key?.ctrl && !key?.meta && !key?.super && (key?.name === 'up' || key?.name === 'down')) {
      fromHistory = true;
    } else if (!['left', 'right', 'home', 'end'].includes(key?.name ?? '')) {
      fromHistory = false;
    }
    const submit = key?.name === 'return' || key?.name === 'enter';
    const isCtrlC = !!(key?.ctrl && key.name === 'c');
    const leave = submit || (!!key?.ctrl && (['d', 'z'].includes(key.name ?? '') || (isCtrlC && !isBusy)));
    if (key?.ctrl && key.name === 'l') {
      // readline 清屏会把光标复位到 (0,0)，先重置锚点状态让后续刷新重新定位到底部。
      contentAnchor = false;
      visible = false;
      padded = false;
      menuHeight = 0;
      pendingHeight = 0;
      contHeight = 0;
      rl.prevRows = 0;
    }
    if (leave) {
      if (submit) submittedCleared = false;
      if (menuHeight) { dismissedFor = rl.line; rl[refreshKey](); }
      if (submit && visible) {
        const { end } = positions();
        submittedRows = end.rows + 1 + contHeight + (padded ? 1 : 0);
      }
      hideFooter();
    }
    const before = generation;
    const result = ttyWrite.call(this, text, key);
    if (fromHistory && !rl.line) fromHistory = false;
    // readline 对行末插字/左右移动会走快速路径，必须同步清占位和重画灰底。
    if (!leave && !rl.closed && generation === before) rl[refreshKey]();
    return result;
  };
  const onLine = () => {
    fromHistory = false;
    if (restoreContent()) {
      submittedRows = 0;
      submittedCleared = true;
    }
    padded = false;
    contHeight = 0;
    visible = false;
    out.write('\x1b[0m');
  };
  rl.on('line', onLine);
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    restoreContent();
    rl[refreshKey] = refresh; rl[ttyKey] = ttyWrite; rl[writeKey] = write;
    rl.off('line', onLine);
    out.write('\x1b[0m');
  };
  // readline 已订阅 resize 并调用被装饰的 refresh；不再二次绘制。
  rl.once('close', dispose);
  return {
    suspend() { suspended = true; },
    resume() { suspended = false; },
    clearSubmitted() {
      if (submittedCleared) {
        submittedCleared = false;
        restoreContent(); // 排队消息之间可能已经重画过新的页底输入。
        return true;
      }
      if (!submittedRows) return false;
      out.write(`\x1b[0m${move(-submittedRows)}\r\x1b[0J`);
      submittedRows = 0;
      padded = false;
      rl.prevRows = 0;
      return true;
    },
    clearInput,
    dispose,
  };
}
