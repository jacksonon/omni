import { tokenRate, sumGeneration } from '../output/token-rate.js';
/**
 * TUI 内容行构建：状态 → 全部内容行（buildBody）→ 可见窗口（computeRows）。
 *
 * 从 render.ts 拆出（业务划分）：纯函数行构建与滚动数学独立成层（不依赖
 * OpenTUI renderable），render.ts 只做挂载/重绘/事件编排。行式渲染的核心
 * 折行数学在 layout.ts，主题取色在 theme.ts。
 */
import { statSync } from 'node:fs';
import path from 'node:path';
import {
  cardBottomLine,
  cardContentLine,
  cardInnerWidth,
  cardTitleLine,
  toolCardLines,
  truncateToWidth,
  wrapText,
  type DiffHalfKind,
  type ToolCardLine,
  type ToolCardRole,
} from '../output/format.js';
import { INLINE_CODE_FG, inlineMathToText, markdownToRows, type MdChunk } from './markdown.js';
import { t, tf, type TuiLang } from './i18n.js';
import { CONTENT_PAD, STREAM_CURSOR, colToChar, fitCount, formatCompact, formatToolDur, userPadRow, wrapChunks, wrapRow, wrapUserLine } from './layout.js';
import { visualWidth } from './width.js';
import { isLightTheme, themeColor, themeFor, type TuiTheme } from './theme.js';
import { SPINNER_FRAMES, type CmdPanel, type TuiLineKind, type TuiMenu, type TuiState, type ToolStatus } from './state.js';
import { clampPaletteSelection, type PaletteEntry, type TuiPalette } from './palette.js';
import { currentFindIndex, findTranscriptMatches, selectionLineRange } from './transcript.js';

/** 行样式（对应 createTextAttributes 的字段） */
export interface RowStyle {
  dim?: boolean;
  bold?: boolean;
  fg?: string;
  bg?: string;
}

/** 每种内容行的展示样式：思考浅色、警告黄、用户蓝加粗、任务青加粗、meta 浅色 */
export function rowStyle(kind: TuiLineKind): RowStyle {
  switch (kind) {
    case 'thinking':
    case 'tokens':
      return { dim: true };
    case 'warn':
      return { fg: 'yellow' };
    case 'user':
      return { fg: 'blue', bold: true };
    case 'task':
      return { fg: 'cyan', bold: true };
    case 'meta':
      return { dim: true };
    default:
      return {};
  }
}

export interface Row {
  text: string;
  style: RowStyle;
  /** 行内样式片段（answer 行走 Markdown 渲染时存在；否则用整行 style） */
  chunks?: MdChunk[];
  /** 所属工具卡片的 id（用于点击命中判定；非卡片行为 undefined） */
  cardId?: number;
  /** 工具卡片的「⏹ 停止」行（delegate 子代理运行中）：点击停止而非展开/收起 */
  cardStop?: boolean;
  /** 所属思考行的下标（折叠态下可点击单独展开/收起；非思考行为 undefined） */
  thinkingIdx?: number;
  /** 所属 token 统计模块的行下标（tokens 行点击展开/收起；非 tokens 行为 undefined） */
  tokensIdx?: number;
  /** 审批卡片的 id（state.approval；点击「批准/拒绝」区域用） */
  approvalId?: number;
  /** 审批卡片的「[y] 批准 [n] 拒绝」提示行（仅点击该行才解析批准/拒绝，点正文不误批） */
  approvalHint?: boolean;
  /** 本行内的可点击本地文件链接（行内代码里的真实文件路径）：{ 行内起始列, 显示宽度, 绝对路径 } */
  fileLinks?: { col: number; width: number; path: string }[];
  /** 菜单面板行的选项下标（menuPanelRows 窗口内选项行；标题/提示/底边行 = undefined，点击忽略） */
  menuIdx?: number;
}

/**
 * 拖选选区（字符级）：{anchor/focus} 以行下标 + 列（显示列）表示。
 * anchor = 按下起点、focus = 当前焦点；渲染/提取时归一化成 [start..end]。
 */
export interface TuiSelection {
  /** 起点的内容行下标（rows 数组索引） */
  aRow: number;
  /** 起点的显示列（0-based，相对行首） */
  aCol: number;
  /** 焦点的内容行下标 */
  fRow: number;
  /** 焦点的显示列 */
  fCol: number;
}

/**
 * 判断一个选区是否跨了多余一行（用于鼠标 up 时判断「是否发生了拖动」：
 * 起点与焦点同行同列 = 纯点击，不复制）。
 */
export function selectionMoved(sel: TuiSelection): boolean {
  return sel.aRow !== sel.fRow || sel.aCol !== sel.fCol;
}

/** 归一化选区：返回 [start, end] 两个 {row, col}（按行优先排序） */
function normRange(sel: TuiSelection): { s: { row: number; col: number }; e: { row: number; col: number } } {
  const a = { row: sel.aRow, col: sel.aCol };
  const f = { row: sel.fRow, col: sel.fCol };
  if (a.row < f.row || (a.row === f.row && a.col <= f.col)) return { s: a, e: f };
  return { s: f, e: a };
}

/**
 * 横向取一行内某个字符区间（半开 [startCharInc, endCharExc)）在显示列上的范围。
 * 拖选列坐标直接用显示列（字符宽度经 colToChar 换算），无需在这里折行。
 */
export function rowSelChars(row: Row, aCol: number, bCol: number): { start: number; end: number } {
  // layout 只 type-import Row，无值级循环依赖，直接导入即可
  // 拖到行尾之外 → 取到行尾（colToChar 递进式会漏最后一个字符：如行宽 11、拖到列 12
  // → 只含前 7 字符漏末字。这里先把超宽列对准行尾，再交给 colToChar 换算）
  const w = visualWidth(row.text);
  const a = aCol >= w ? row.text.length : colToChar(row.text, aCol);
  const b = bCol >= w ? row.text.length : colToChar(row.text, bCol);
  return { start: a, end: b };
}

/**
 * 对一行应用选区高亮：把 [aCol, bCol) 的显示列范围标成 selBg/selFg。
 * 返回克隆后的 Row（chunks 重建；不修改原行）。woodrow 与原 chunks 同结构。
 */
export function markRowSelected(row: Row, aCol: number, bCol: number, theme: TuiTheme): Row {
  if (aCol >= bCol) return row;
  const { start, end } = rowSelChars(row, aCol, bCol);
  if (start >= end) return row;
  const text = row.text;
  const base: MdChunk[] = row.chunks ?? [{ text, ...row.style }];
  const out: MdChunk[] = [];
  let charIdx = 0;
  for (const c of base) {
    const cEnd = charIdx + c.text.length;
    // 片段落在选中区间之外：原样
    if (start >= cEnd || end <= charIdx) {
      out.push(c);
      charIdx = cEnd;
      continue;
    }
    // 片段前半（未选中）
    if (charIdx < start && start < cEnd) {
      out.push({ ...c, text: c.text.slice(0, start - charIdx) });
    }
    // 选中部分
    const selStart = Math.max(start, charIdx);
    const selEnd = Math.min(end, cEnd);
    out.push({
      ...c,
      text: c.text.slice(selStart - charIdx, selEnd - charIdx),
      fg: theme.selFg,
      bg: theme.selBg,
      bold: false,
      dim: false,
      italic: false,
      underline: false,
      strike: false,
    });
    // 片段后半（未选中）
    if (cEnd > end) {
      out.push({ ...c, text: c.text.slice(selEnd - charIdx) });
    }
    charIdx = cEnd;
  }
  return { ...row, chunks: out.filter((c) => c.text.length > 0) };
}

/**
 * 对一行应用字符区间 [startChar, endChar) 高亮（find 匹配 / 整行区域选中用）。
 * 返回克隆后的 Row（chunks 重建；不修改原行）。
 */
export function markRowChars(row: Row, start: number, end: number, theme: TuiTheme, fg: string, bg: string): Row {
  if (start >= end) return row;
  const text = row.text;
  const s = Math.max(0, Math.min(start, text.length));
  const e = Math.max(s, Math.min(end, text.length));
  if (s >= e) return row;
  const base: MdChunk[] = row.chunks ?? [{ text, ...row.style }];
  const out: MdChunk[] = [];
  let charIdx = 0;
  for (const c of base) {
    const cEnd = charIdx + c.text.length;
    if (s >= cEnd || e <= charIdx) {
      out.push(c);
      charIdx = cEnd;
      continue;
    }
    if (charIdx < s && s < cEnd) out.push({ ...c, text: c.text.slice(0, s - charIdx) });
    const selStart = Math.max(s, charIdx);
    const selEnd = Math.min(e, cEnd);
    out.push({
      ...c,
      text: c.text.slice(selStart - charIdx, selEnd - charIdx),
      fg,
      bg,
      bold: false,
      dim: false,
      italic: false,
      underline: false,
      strike: false,
    });
    if (cEnd > e) out.push({ ...c, text: c.text.slice(e - charIdx) });
    charIdx = cEnd;
  }
  return { ...row, chunks: out.filter((c) => c.text.length > 0) };
}

/** 从 rows 提取选区文本（跨多行用 \n 连接）；字符级精选取（列坐标按行 text 换算） */
export function selectionText(rows: Row[], sel: TuiSelection): string {
  const { s, e } = normRange(sel);
  const lines: string[] = [];
  for (let r = s.row; r <= e.row; r++) {
    const row = rows[r];
    if (!row) continue;
    const aCol = r === s.row ? s.col : 0;
    const bCol = r === e.row ? e.col : row.text.length * 2; // 中间行取到底
    const { start, end } = rowSelChars(row, aCol, bCol);
    if (start < end) lines.push(row.text.slice(start, end));
  }
  return lines.join('\n');
}

/**
 * 工具卡片块底色 + 文字色：按执行状态取色——成功 → 淡绿底深字、
 * 失败 → 淡红底深红字、执行中 → 超淡黄底深棕字（用户要求「执行成功淡绿色背景，
 * 执行异常淡红色背景」；两主题统一）。
 */
function toolCardColors(status: ToolStatus, theme: TuiTheme): { bg: string; dim: string } {
  if (status === 'ok') return { bg: theme.cardOkBg, dim: theme.cardOkDim };
  if (status === 'err') return { bg: theme.cardErrBg, dim: theme.cardErrDim };
  return { bg: theme.cardBg, dim: theme.cardDim };
}

/** 工具卡片的行样式：命令加粗深色、执行/结果/分隔/输出/提示深色；顶/底为空白留白行 */
function toolRowStyle(role: ToolCardRole, status: ToolStatus, theme: TuiTheme): RowStyle {
  const { dim } = toolCardColors(status, theme);
  switch (role) {
    case 'top':
    case 'bottom':
      // 顶/底留白行：只有底色（块式卡片的垂直边距），无文字样式
      return {};
    case 'cmd':
      // 第一行命令：加粗 + 状态色深字（淡底上默认白字/黑字都不可读，统一深色）
      return { bold: true, fg: dim };
    case 'exec':
    case 'result':
    case 'sep':
    case 'out':
    case 'hint':
      // 状态色深字：与底色（淡绿/淡红/淡黄）协调
      return { fg: dim };
    case 'stop':
      // 子代理「⏹ 停止」可点行：红字加粗（diffRem 删除红在浅底上可读，两主题统一）
      return { fg: theme.diffRem, bold: true };
    case 'diff':
      // diff 行颜色按半列/整行在 toolCardRow 里逐 chunk 指定（红=删除、绿=新增）
      return {};
    default:
      return {};
  }
}

/**
 * 工具卡片行（块式）：不再用 ╭─╮│╰╯ 边框——整行以状态底色（成功淡绿/失败淡红/
 * 执行中超淡黄）填充成色块（用户要求「代码执行使用有颜色背景区域的块，而不是用
 * 一个边框」），文字按角色着色（命令加粗、执行/结果/输出状态色深字）。每行已由
 * toolCardLines 补齐到内容宽度，背景色填满整行，多行拼成完整色块。
 *
 * **完整长方形**（用户要求「不要缺角」）：顶/底留白行也整行状态底色填满——
 * 不再是左右角透明的圆角块，四角直角、无缺口。
 *
 * diff 行（write_file 左右对比）：按 ToolCardLine.diff 的左右两半**逐 chunk 着色**
 * ——删除半列红、新增半列绿、未改动半列状态深字，中间 `│` 分隔；统一 diff 行
 *（diffRole）只着文字色（新增绿字/删除红字/上下文灰字），无行级背景。
 */
function toolCardRow(line: ToolCardLine, status: ToolStatus, theme: TuiTheme, toolName?: string): Row {
  if (line.diffRole) {
    // 整行 diff 色（统一 diff 行：新增绿字/删除红字/上下文灰字）——只着文字色，
    // 不加行级背景（用户要求：新建文件全文绿底连成绿板太违和；对标 diff 纯文本风）
    const fg = line.diffRole === 'add' ? theme.diffAdd : line.diffRole === 'rem' ? theme.diffRem : theme.cardDim;
    const chunks: MdChunk[] = [{ text: line.text, fg }];
    return { text: line.text, style: {}, chunks };
  }

  // 扁平无底色（对齐 Web `.tool-card` 透明卡）：执行中 / 已扁平化的只读类工具 /
  // delegate 子代理结果卡（用户要求 delegate 不要整块背景色——收起标题 + 展开明细
  // 全部走思考/meta 式扁平行，点击整卡展开/收起的交互不变）
  const isNoBg =
    status === 'running' ||
    toolName === 'read_file' ||
    toolName === 'search_code' ||
    toolName === 'list_directory' ||
    toolName === 'run_command' ||
    toolName === 'web_fetch' ||
    toolName === 'web_search' ||
    toolName === 'write_file' ||
    toolName === 'edit_file' ||
    toolName === 'delegate';
  if (isNoBg) {
    if (line.role === 'top' || line.role === 'bottom') {
      return { text: '', style: {} };
    }
    const contentStyle = toolRowStyle(line.role, status, theme);
    if (line.role === 'cmd' && (line.text.includes('● Bash') || line.text.startsWith('$ ') || line.text.trim().startsWith('$'))) {
      const match = line.text.match(/^(\s*)(\$|●\s*Bash)(\s*)(.*)$/);
      if (match) {
        const [, sp1, prompt, sp2, cmd] = match;
        const chunks: MdChunk[] = [
          { text: sp1 },
          { text: prompt, fg: theme.modeBuild, bold: true },
          { text: sp2 },
          { text: cmd, fg: theme.cardDim, bold: true },
        ];
        return { text: line.text, style: {}, chunks };
      }
    }
    return { text: line.text, style: contentStyle, chunks: [{ text: line.text, ...contentStyle }] };
  }

  const { bg } = toolCardColors(status, theme);
  if (line.role === 'top' || line.role === 'bottom') {
    // 完整长方形：整行状态底色填满（text 为全空格，长度 == 列数），无透明角
    const w = Math.max(3, line.text.length);
    const chunks: MdChunk[] = [{ text: ' '.repeat(w), bg }];
    return { text: line.text, style: {}, chunks };
  }
  if (line.diff) {
    // 左右对比：左半（删除红/未改动深色）+ `│` 分隔 + 右半（新增绿/未改动深色）
    const { left, lk, right, rk } = line.diff;
    const halfStyle = (k: DiffHalfKind): RowStyle =>
      k === 'rem' ? { fg: theme.diffRem } : k === 'add' ? { fg: theme.diffAdd } : { fg: theme.cardDim };
    const lc = halfStyle(lk);
    const rc = halfStyle(rk);
    const chunks: MdChunk[] = [
      { text: ` ${left}`, ...lc, bg },
      { text: '│', fg: theme.cardDim, bg },
      { text: right, ...rc, bg },
    ];
    return { text: line.text, style: {}, chunks };
  }
  if (line.diffRole) {
    // 整行 diff 色（统一 diff 行：新增绿字/删除红字/上下文灰字）——只着文字色无底色
    //（同上：去行级背景，防全文绿板）
    const fg = line.diffRole === 'add' ? theme.diffAdd : line.diffRole === 'rem' ? theme.diffRem : theme.cardDim;
    const chunks: MdChunk[] = [{ text: line.text, fg }];
    return { text: line.text, style: {}, chunks };
  }
  const contentStyle = toolRowStyle(line.role, status, theme);
  const chunks: MdChunk[] = [{ text: line.text, ...contentStyle, bg }];
  return { text: line.text, style: {}, chunks };
}

/**
 * 命令面板的行（圆角方框，复用工具卡片边框）：
 *
 *   ╭─ 主题 ────────────╮
 *   │ › 跟随系统 ✓      │   ← 当前值 ✓，高亮项 ›
 *   │   亮色            │
 *   │   深色            │
 *   │ ↑/↓ 选择 · Enter 确认 · Esc 取消 │
 *   ╰───────────────────╯
 */
/**
 * 扁平面板行（菜单/命令输出面板，同联想下拉风格——无圆角边框）：
 * 行首 1 空格 + 文本截断兜底 + 补空格铺满整行（总宽恒 = width）。
 */
function flatPanelLine(text: string, width: number): string {
  const t = truncateToWidth(text, width - 1);
  return ` ${t}${' '.repeat(Math.max(0, width - 1 - visualWidth(t)))}`;
}

/** 模型专用 sheet：中性色标题/计数、整行蓝底选择、右侧当前标记。 */
export function modelMenuRows(menu: TuiMenu, contentWidth: number, lang: TuiLang, maxVisible: number, theme: TuiTheme): Row[] {
  const win = Math.max(1, Math.min(maxVisible, menu.options.length));
  const maxTop = Math.max(0, menu.options.length - win);
  let top = Math.max(0, Math.min(menu.scrollTop, maxTop));
  if (menu.selectedIndex < top) top = menu.selectedIndex;
  else if (menu.selectedIndex >= top + win) top = menu.selectedIndex - win + 1;
  // 选中项位于窗口首行且前一项是分组头：连带拉入分组头，避免组头孤立在视口外
  if (win >= 2 && top > 0 && menu.selectedIndex === top && menu.options[top - 1]?.group) {
    top -= 1;
  }
  menu.scrollTop = top;
  menu.window = win;
  const line = (text: string, fg = theme.suggestText, bg = theme.suggestBg, bold = false): Row => ({
    text: flatPanelLine(text, contentWidth),
    style: {},
    chunks: [{ text: flatPanelLine(text, contentWidth), fg, bg, bold }],
  });
  const count = menu.options.filter(option => !option.group).length;
  const queryLabel = menu.query ? `  /${menu.query}` : '';
  const title = truncateToWidth(menu.title + queryLabel, Math.max(1, contentWidth - 8));
  const summary = tf(lang, 'menu.model.count', { n: count });
  const countText = contentWidth - visualWidth(title) - visualWidth(summary) >= 9 ? `  ${summary}` : '';
  const gap = ' '.repeat(Math.max(1, contentWidth - visualWidth(title + countText) - 5));
  const header = ` ${title}${countText}${gap}esc `;
  const rows: Row[] = [line(''), {
    text: header,
    style: {},
    chunks: [
      { text: ` ${title}`, fg: theme.suggestText, bg: theme.suggestBg, bold: true },
      { text: `${countText}${gap}esc `, fg: theme.footerDim, bg: theme.suggestBg },
    ],
  }, line('')];
  if (menu.options.length === 0) {
    rows.push(line(t(lang, 'menu.model.noMatch'), theme.footerDim), line(''), line(t(lang, 'menu.model.hint'), theme.footerDim));
    return rows;
  }
  if (top > 0) rows.push(line(tf(lang, 'suggest.hint', { arrow: '↑', n: top }), theme.footerDim));
  for (let k = top; k < top + win; k++) {
    const option = menu.options[k]!;
    if (option.group) {
      rows.push(line(option.label.replace(/^\[(.*)\]$/, '$1'), theme.suggestGroup));
      continue;
    }
    const selected = k === menu.selectedIndex;
    const markerParts = [option.right ?? '', option.value === menu.currentValue ? `✓ ${t(lang, 'menu.model.current')}` : ''].filter(Boolean);
    const marker = markerParts.join('  ');
    const available = Math.max(1, contentWidth - 5 - (marker ? visualWidth(marker) + 2 : 0));
    const label = truncateToWidth(option.label, available);
    const prefix = selected ? '› ' : '  ';
    const space = ' '.repeat(Math.max(1, contentWidth - 2 - visualWidth(prefix + label + marker)));
    const row = line(`${prefix}${label}${space}${marker}`, selected ? '#ffffff' : theme.suggestText,
      selected ? '#2563eb' : theme.suggestBg, selected);
    row.menuIdx = k;
    rows.push(row);
  }
  const below = Math.max(0, menu.options.length - top - win);
  if (below > 0) rows.push(line(tf(lang, 'suggest.hint', { arrow: '↓', n: below }), theme.footerDim));
  rows.push(line(''), line(t(lang, 'menu.model.hint'), theme.footerDim));
  return rows;
}

/**
 * 通用菜单面板行：扁平面板 + 选项列表；选项超高时按 scrollTop 窗口滚动，
 * 保持选中项可见，窗口上下显示剩余项数。模型 sheet 单独走 modelMenuRows。
 */
export function menuPanelRows(
  menu: TuiMenu,
  contentWidth: number,
  lang: TuiLang = 'zh',
  maxVisible?: number
): Row[] {
  // 窗口大小：全部放得下就不滚；否则按预算收缩（至少 1 行，且不超过选项总数）
  const win = maxVisible === undefined ? menu.options.length : Math.max(1, Math.min(maxVisible, menu.options.length));
  // 滚动位置收敛：选中项必须保持在窗口内（交互层已维护，这里兜底外部状态变更）
  const maxTop = Math.max(0, menu.options.length - win);
  let top = Math.max(0, Math.min(menu.scrollTop ?? 0, maxTop));
  if (menu.selectedIndex < top) top = menu.selectedIndex;
  else if (menu.selectedIndex >= top + win) top = Math.max(0, Math.min(maxTop, menu.selectedIndex - win + 1));
  // 选中项位于窗口首行且前一项是分组头：连带拉入分组头，避免组头孤立在视口外
  if (win >= 2 && top > 0 && menu.selectedIndex === top && menu.options[top - 1]?.group) {
    top -= 1;
  }
  menu.scrollTop = top;
  menu.window = win;
  const above = top; // 窗口上方还有的项数
  const below = Math.max(0, menu.options.length - (top + win)); // 窗口下方还有的项数
  // 顶部留白行（空格，空文本高度 0 不能用）：标题不贴面板顶边（用户要求）
  const rows: Row[] = [
    { text: ' ', style: {} },
    { text: flatPanelLine(menu.title, contentWidth), style: { fg: 'cyan', bold: true } },
  ];
  if (above > 0) {
    rows.push({
      text: flatPanelLine(tf(lang, 'suggest.hint', { arrow: '↑', n: above }), contentWidth),
      style: { dim: true },
    });
  }
  for (let k = top; k < top + win; k++) {
    const opt = menu.options[k]!;
    if (opt.group) {
      // 分组头行：dim、不可选中（不渲染光标/✓，不登记 menuIdx——点击忽略）
      rows.push({
        text: flatPanelLine(opt.label, contentWidth),
        style: { dim: true },
      });
      continue;
    }
    const cursor = k === menu.selectedIndex ? '› ' : '  ';
    const check = opt.value === menu.currentValue ? ' ✓' : '';
    // 右对齐尾段（session 条数等）：左 label + 右 right 撑满整行（用户要求单条文本撑满宽度）
    // 预算 = contentWidth - 2（flatPanelLine 内 truncateToWidth 留 width-2 列 + `…`，
    // 行首再占 1 列空格；超预算会被它截断吃字——`条` 变 `…` 的根因）
    const right = typeof opt.right === 'string' && opt.right ? opt.right : '';
    let rowText = `${cursor}${opt.label}${check}`;
    if (right) {
      const budget = contentWidth - 2;
      const maxLeft = Math.max(4, budget - 2 - visualWidth(right));
      let left = rowText;
      if (visualWidth(left) > maxLeft) {
        const cut = fitCount(left, maxLeft - 1);
        left = `${left.slice(0, Math.max(0, cut))}…`;
      }
      const gap = Math.max(2, budget - visualWidth(left) - visualWidth(right));
      rowText = `${left}${' '.repeat(gap)}${right}`;
    }
    rows.push({
      text: flatPanelLine(rowText, contentWidth),
      style: k === menu.selectedIndex ? { fg: 'cyan', bold: true } : {},
      menuIdx: k,
    });
  }
  if (below > 0) {
    rows.push({
      text: flatPanelLine(tf(lang, 'suggest.hint', { arrow: '↓', n: below }), contentWidth),
      style: { dim: true },
    });
  }
  rows.push({ text: flatPanelLine(t(lang, 'menu.hint'), contentWidth), style: { dim: true } });
  return rows;
}

/** 搜索框末尾保留截断（窄屏优先显示刚输入的尾部，前部以 … 省略） */
function fitTail(text: string, width: number): string {
  if (width <= 0) return '';
  if (visualWidth(text) <= width) return text;
  if (width === 1) return '…';
  const chars = [...text];
  let cols = 1; // 前导省略号
  const tail: string[] = [];
  for (let i = chars.length - 1; i >= 0; i--) {
    const w = visualWidth(chars[i]!);
    if (cols + w > width) break;
    cols += w;
    tail.push(chars[i]!);
  }
  return `…${tail.reverse().join('')}`;
}

/** 按显示列右补空格到指定宽度（已超宽则原样返回） */
function padDisplay(text: string, width: number): string {
  const w = visualWidth(text);
  return w >= width ? text : text + ' '.repeat(width - w);
}

/** 命令面板搜索行：始终展示输入焦点符 ▏；查询超宽时保留尾部便于继续编辑 */
function paletteSearchRow(palette: TuiPalette, contentWidth: number, lang: TuiLang): Row {
  const usable = Math.max(1, contentWidth - 1); // flatPanelLine 行首占 1 列
  const prefix = `${t(lang, 'palette.searchLabel')}  `;
  const cursor = '▏';
  const avail = Math.max(1, usable - visualWidth(prefix) - visualWidth(cursor));
  if (palette.query === '') {
    const placeholder = truncateToWidth(t(lang, 'palette.searchPlaceholder'), avail);
    return {
      text: flatPanelLine(`${prefix}${placeholder}${cursor}`, contentWidth),
      style: { dim: true },
    };
  }
  return {
    text: flatPanelLine(`${prefix}${fitTail(palette.query, avail)}${cursor}`, contentWidth),
    style: { bold: true },
  };
}

/** 单条命令行：命令名 + 清晰分组徽标 + 描述；宽屏对齐列，窄屏优先保留命令名/分组/描述截断 */
function paletteItemText(
  entry: PaletteEntry,
  selected: boolean,
  lang: TuiLang,
  usable: number,
  aligned: { nameWidth: number; badgeWidth: number } | null,
): string {
  const cursor = selected ? '› ' : '  ';
  const fullName = `/${entry.name}`;
  const badge = `[${t(lang, `cmdgroup.${entry.group}`)}]`;
  const desc = lang === 'en' ? (entry.descriptionEn ?? entry.description) : entry.description;
  if (aligned) {
    let text = `${cursor}${padDisplay(fullName, aligned.nameWidth)} ${padDisplay(badge, aligned.badgeWidth)}  `;
    const descBudget = usable - visualWidth(text);
    if (descBudget > 0) text += truncateToWidth(desc, descBudget);
    return text;
  }
  let text = cursor;
  let left = usable - visualWidth(cursor);
  const name = truncateToWidth(fullName, Math.max(0, left));
  text += name;
  left -= visualWidth(name);
  if (left >= 2) {
    const shownBadge = truncateToWidth(badge, Math.max(0, left - 1));
    if (shownBadge && visualWidth(shownBadge) + 1 <= left) {
      text += ` ${shownBadge}`;
      left -= visualWidth(shownBadge) + 1;
    }
  }
  if (left >= 5 && desc) {
    const shownDesc = truncateToWidth(desc, left - 2);
    if (shownDesc) text += `  ${shownDesc}`;
  }
  return text;
}

/**
 * 全局命令面板行（Ctrl+P）：复用 menuOverlay 的扁平面板/配色，不另起视觉体系。
 * 行结构：顶部留白 + 标题/计数 + 搜索行 + [上滚动提示] + 命令行* + [下滚动提示] + 操作提示。
 * maxRows 是面板内部总行数预算（含搜索/提示，不含左侧竖线），默认最多 18 行；
 * 结果超长时按窗口滚动并回写 palette.window/scrollTop，row.menuIdx = results 下标。
 */
export function palettePanelRows(
  palette: TuiPalette,
  contentWidth: number,
  lang: TuiLang = 'zh',
  maxRows = 18,
): Row[] {
  const usable = Math.max(1, contentWidth - 1); // flatPanelLine 行首留 1 列
  const total = palette.results.length;
  const budget = Math.max(5, maxRows);
  const fixed = 4; // 顶部留白 + 标题 + 搜索行 + 底部操作提示
  const resultCapacity = Math.max(1, budget - fixed);
  let win = 0;
  if (total > 0) {
    win = Math.min(total, resultCapacity);
    if (total > win && resultCapacity >= 3) {
      // 需要滚动时预留上下各一行提示（最多 2 行），避免提示挤掉输入区
      win = Math.min(total, Math.max(1, resultCapacity - 2));
    }
  }
  palette.window = win;
  clampPaletteSelection(palette);

  const header = `${t(lang, 'palette.title')}  ${total}/${palette.entries.length}`;
  const rows: Row[] = [
    { text: ' ', style: {} },
    { text: flatPanelLine(header, contentWidth), style: { fg: 'cyan', bold: true } },
    paletteSearchRow(palette, contentWidth, lang),
  ];
  if (total === 0) {
    rows.push({ text: flatPanelLine(t(lang, 'palette.empty'), contentWidth), style: { dim: true } });
    rows.push({ text: flatPanelLine(t(lang, 'palette.hint'), contentWidth), style: { dim: true } });
    return rows;
  }

  const top = palette.scrollTop;
  const above = top;
  const below = Math.max(0, total - (top + win));
  const hintsEnabled = resultCapacity >= 3;
  if (hintsEnabled && above > 0) {
    rows.push({ text: flatPanelLine(tf(lang, 'palette.moreAbove', { n: above }), contentWidth), style: { dim: true } });
  }
  const visible = palette.results.slice(top, top + win);
  const maxName = Math.max(...visible.map((e) => visualWidth(`/${e.name}`)));
  const maxBadge = Math.max(...visible.map((e) => visualWidth(`[${t(lang, `cmdgroup.${e.group}`)}]`)));
  const aligned = usable >= 44 && usable >= 2 + maxName + 1 + maxBadge + 8
    ? { nameWidth: maxName, badgeWidth: maxBadge }
    : null;
  for (let k = top; k < top + win; k++) {
    const entry = palette.results[k]!;
    const selected = k === palette.selectedIndex;
    rows.push({
      text: flatPanelLine(paletteItemText(entry, selected, lang, usable, aligned), contentWidth),
      style: selected ? { fg: 'cyan', bold: true } : {},
      menuIdx: k,
    });
  }
  if (hintsEnabled && below > 0) {
    rows.push({ text: flatPanelLine(tf(lang, 'palette.moreBelow', { n: below }), contentWidth), style: { dim: true } });
  }
  rows.push({ text: flatPanelLine(t(lang, 'palette.hint'), contentWidth), style: { dim: true } });
  return rows;
}

/**
 * 命令输出面板行（所有 / 命令的独立窗口）：扁平面板 + 标题 + 输出行 + 滚动提示。
 * 内容行按面板宽折行（每行恰好 1 个终端行），超高时垂直滚动
 * （panel.scroll 由交互层 ↑/↓ 调整，这里 clamp 到合法区间并回写）。
 */
export function cmdPanelRows(panel: CmdPanel, contentWidth: number, footerTop: number, lang: TuiLang = 'zh'): Row[] {
  // 可见主体行数：面板总高（留白 1 + 标题 1 + 主体 + 提示 1）≤ footerTop - 1（顶 ≥1、底贴灰块）
  const maxVisible = Math.max(2, footerTop - 4);
  // 长行折行成多行（内容完整可滚动查看，不截断）；源行之间不插空行（保持紧凑）
  const body: string[] = [];
  for (const raw of panel.lines) {
    for (const seg of wrapText(raw, contentWidth - 1)) body.push(seg);
  }
  const total = body.length;
  const scroll = Math.min(Math.max(0, panel.scroll), Math.max(0, total - maxVisible));
  panel.scroll = scroll;
  const visible = body.slice(scroll, scroll + maxVisible);
  const rows: Row[] = [{ text: flatPanelLine(panel.title, contentWidth), style: { fg: 'cyan', bold: true } }];
  if (visible.length === 0) rows.push({ text: flatPanelLine(t(lang, 'cmdpanel.none'), contentWidth), style: { dim: true } });
  for (const t of visible) rows.push({ text: flatPanelLine(t, contentWidth), style: {} });
  const remain = total - (scroll + maxVisible);
  rows.push({
    text: flatPanelLine(remain > 0 ? tf(lang, 'cmdpanel.hint', { n: remain }) : t(lang, 'cmdpanel.close'), contentWidth),
    style: { dim: true },
  });
  return rows;
}

/**
 * 工具调用审批卡片（安全护栏）：`state.approval` 非空时渲染。
 * 与工具卡片同款圆角方框：标题行 `╭─ 需要审批 ─╮` + 工具/摘要/原因（多行自动折行并封顶）+ 批准/拒绝提示行。
 * 点击提示行 `[y]` 区域批准、`[n]` 及右侧区域拒绝（点正文行不误批）；
 * 键盘：仅 `y` 批准，`n`/`Enter`/`Esc` 均安全拒绝（fail-safe）。
 */
export function approvalPanelRows(
  approval: { tool: string; summary: string; reason: string; feedbackMode?: boolean; feedback?: string },
  contentWidth: number,
  lang: TuiLang = 'zh'
): Row[] {
  const inner = cardInnerWidth(contentWidth);
  const wrapW = Math.max(4, inner - 1);
  const rows: Row[] = [{ text: `╭${'─'.repeat(inner)}╮`, style: { fg: 'yellow' } }];
  rows.push({ text: cardContentLine(tf(lang, 'approval.tool', { tool: approval.tool }), inner), style: { bold: true } });
  const MAX_SUMMARY_LINES = 4;
  const summaryLines: string[] = [];
  for (const seg of approval.summary.split('\n')) {
    for (const w of wrapText(seg, wrapW)) summaryLines.push(w);
  }
  const cappedSummary = summaryLines.length > MAX_SUMMARY_LINES
    ? [...summaryLines.slice(0, MAX_SUMMARY_LINES - 1), '…']
    : summaryLines;
  for (const line of cappedSummary) {
    rows.push({ text: cardContentLine(line, inner), style: { dim: true } });
  }
  const MAX_REASON_LINES = 10;
  const reasonLines: string[] = [];
  for (const seg of tf(lang, 'approval.reason', { reason: approval.reason }).split('\n')) {
    for (const w of wrapText(seg, wrapW)) reasonLines.push(w);
  }
  const cappedReason = reasonLines.length > MAX_REASON_LINES
    ? [...reasonLines.slice(0, MAX_REASON_LINES - 1), '…']
    : reasonLines;
  for (const line of cappedReason) {
    rows.push({ text: cardContentLine(line, inner), style: { dim: true } });
  }
  if (approval.feedbackMode) {
    // 拒绝并说明（Codex "No, and tell Codex what to do differently" / OpenCode reject message）：
    // 卡片内独立输入缓冲，Enter 提交反馈（空输入 = 普通拒绝），Esc 返回审批卡。
    const prefix = t(lang, 'approval.feedbackPrefix');
    const fbText = approval.feedback && approval.feedback.length > 0 ? approval.feedback : t(lang, 'approval.feedbackPlaceholder');
    const avail = Math.max(4, wrapW - visualWidth(prefix) - 1);
    rows.push({
      text: cardContentLine(`${prefix}${fitCount(fbText, avail)}▏`, inner),
      style: { fg: 'cyan', bold: true },
    });
    rows.push({
      text: cardContentLine(t(lang, 'approval.feedbackHint'), inner),
      style: { bold: true },
      approvalHint: true,
    });
  } else {
    rows.push({
      text: cardContentLine(t(lang, 'approval.hint'), inner),
      style: { bold: true },
      approvalHint: true,
    });
  }
  rows.push({ text: cardBottomLine(inner), style: { fg: 'yellow' } });
  return rows;
}

/**
 * 把行内代码文本解析为磁盘上真实存在的本地文件（绝对路径或相对 cwd）。
 * 只认**文件**（目录不算可点击链接）；去掉结尾常见标点（散文里 `` `path` `` 后
 * 常跟逗号/句号/括号等——`src/foo.ts,` 应命中 `src/foo.ts`）；不存在/含换行返回 null。
 * 每次实时 stat（不缓存）：会话中 agent 可能刚 write_file 创建了该文件，缓存会让
 * 渲染过的路径永远不可点（负缓存更糟——写文件后仍不可点）。
 */
export function resolveLocalFile(text: string, cwd: string): string | null {
  let p = text.trim();
  p = p.replace(/[,.;:!?)\]}>，。；：！？）》」』、]+$/, '');
  if (!p || p.includes('\n')) return null;
  const abs = p.startsWith('/') ? p : path.resolve(cwd, p);
  try {
    return statSync(abs).isFile() ? abs : null;
  } catch {
    return null;
  }
}

/**
 * 收集一行（已折行）chunks 内的可点击文件链接：遍历 chunks 累计显示列偏移，
 * 带 `link` 的 chunk（行内代码且磁盘真实存在）记一个 { col, width, path } 跨度。
 * 路径若被折行拆成多段，每段各自带 link——每行各得一个部分宽度跨度，点任一段都打开。
 */
export function collectFileLinks(chunks: MdChunk[] | undefined): { col: number; width: number; path: string }[] | undefined {
  if (!chunks) return undefined;
  let links: { col: number; width: number; path: string }[] | undefined;
  let col = 0;
  for (const c of chunks) {
    const w = visualWidth(c.text);
    if (c.link) (links ??= []).push({ col, width: w, path: c.link });
    col += w;
  }
  return links;
}

/** 状态 → 全部内容行（未裁剪窗口），每行已按内容宽度折行（不截断） */
export interface RowSpan {
  start: number;
  end: number;
}

export function buildBody(state: TuiState, width: number, spans?: RowSpan[]): Row[] {
  const theme = themeFor(state);
  const body: Row[] = [];
  // 会话标题不显示在信息流里——首轮对话后由模型自动生成，改设为终端窗口/标签页标题
  // （setTerminalTitle，见 interactive.ts），保持对话流纯净。
  // 内容组间距：thinking / tool（工具卡片）/ other 三类内容组之间留空行。
  //（用户反馈「工具区域附近的思考或回答不要紧贴」）：工具卡片上方/下方与思考、回答
  // 之间都插空行；连续 thinking 段落之间不加；**每次工具执行之间也留 1 行间距**（用户
  // 反馈「每一次工具执行彼此不要合在一起」——同一轮并行调用各自成卡、不同轮多次调用
  // 的卡片不再紧贴，见下方 tool 分支的 cardId 判定）；已有空行不重复插（如 user 消息
  // 自带尾随空行）；**卡片顶/底留白行是卡片的一部分**（cardId 非空，带底色），不视为
  // 分隔空行——切出工具区域时仍要插真正的空行。
  // **所有组间切换统一留 1 行**（含 thinking ↔ 工具卡片——用户反馈「命令执行的块区域和
  // 下面的文字距离太远了」：此前 thinking↔tool 双向 2 行 + 卡片顶/底留白，卡片与下方
  // 思考/回答之间视觉间隔过大，统一收为 1 行）。
  // token 统计模块是独立组（tokens）：回答文本 → 统计模块之间插 1 行间距（用户反馈
  //「token 统计显示位置需要和回答中文本有一点间距，目前贴到一起了」）。
  let prevGroup: 'thinking' | 'tool' | 'tokens' | 'other' | null = null;
  const isRealBlank = (r: Row): boolean => r.text === '' && r.cardId === undefined;
  const pushGap = (rows: number): void => {
    for (let i = 0; i < rows; i++) body.push({ text: '', style: {} });
  };
  for (let li = 0; li < state.lines.length; li++) {
    if (spans && li > 0) spans[li - 1]!.end = body.length;
    const line = state.lines[li];
    const group: 'thinking' | 'tool' | 'tokens' | 'other' =
      line.kind === 'thinking' ? 'thinking' : line.kind === 'tool' ? 'tool' : line.kind === 'tokens' ? 'tokens' : 'other';
    if (group !== prevGroup && body.length > 0 && !isRealBlank(body[body.length - 1])) {
      pushGap(1);
    }
    if (spans) spans[li] = { start: body.length, end: body.length };
    prevGroup = group;
    if (line.kind === 'answer') {
      // 原始输出模式（Codex toggle_raw_output 对等）：不渲染 Markdown 样式，直接换行输出源文本
      if (state.rawMode) {
        for (const r of wrapRow({ text: line.text, style: rowStyle('answer') }, width)) body.push(r);
        continue;
      }
      // 最终回答走行式 Markdown 渲染（加粗/行内代码/代码块/标题/引用/表格/列表/任务清单等）。
      // 传内容宽度：表格按此收缩列宽（超宽截断），每行不折行、对齐不被打断。
      // 亮色模式下把 markdown 的浅色常量（代码块/行内代码/引用/标题 cyan）映射为深色变体，
      // 否则浅底上看不清（用户报告：亮色下 AI 输出白字）。
      // **本地文件链接**（用户要求）：行内代码 `` `path` `` 且磁盘上真实存在的文件 →
      // 标记 link + 下划线（可点击提示），点击在外部 $EDITOR 打开（见 render.ts）。
      // 检测在主题映射之前：INLINE_CODE_FG 是行内代码的原始色（themeColor 会改写）。
      for (const md of markdownToRows(line.text, width)) {
        const chunks = md.chunks.map((c) => {
          const themed = c.fg ? { ...c, fg: themeColor(c.fg, theme) } : c;
          if (c.fg === INLINE_CODE_FG) {
            const abs = resolveLocalFile(c.text, state.cwd);
            if (abs) return { ...themed, link: abs, underline: true };
          }
          return themed;
        });
        for (const w of wrapRow(
          { text: chunks.map((c) => c.text).join(''), style: rowStyle(line.kind), chunks },
          width
        )) {
          const links = collectFileLinks(w.chunks);
          body.push(links && links.length > 0 ? { ...w, fileLinks: links } : w);
        }
      }
      continue;
    }
    if (line.kind === 'tool' && line.card) {
      // 每次工具执行之间留 1 行间距：连续工具卡片（同一轮并行调用各自成卡、不同轮多次
      // 调用）彼此不再紧贴——用户要求「每一次工具执行彼此不要合在一起」。判定锚点是
      // 上一行是否属于另一张卡片（工具卡片的顶/底留白行也带 cardId，天然可判）：
      // cardId 非空且与当前卡不同才插空行——并行多读合并成的同一张卡不重复插，
      // 卡片与思考/回答/用户消息之间的间距已由上方组间距逻辑处理，这里不掺和。
      const lastRow = body[body.length - 1];
      if (lastRow && lastRow.cardId !== undefined && lastRow.cardId !== line.card.id) {
        pushGap(1);
      }
      // ask_user 不渲染成色块卡片（用户要求无灰色背景）：问题在输入区上方的提问面板里
      // 已有完整交互（问题/选项/自定义输入），流内只留一行 dim 问题记录——无底色，
      // 与其它非主要模块（思考/meta）融合
      if (line.card.name === 'ask_user') {
        for (const seg of line.card.summary.split('\n')) {
          for (const r of wrapRow({ text: seg, style: rowStyle('meta'), cardId: line.card.id }, width)) {
            body.push(r);
          }
        }
        continue;
      }
      // delegate 子代理结果卡：thought 式扁平渲染（对齐 thought/Web 透明卡——无底色块）：
      // 收起单行 `  + Subagent: <标题> · <状态>`；展开头行 `  - Subagent: · <状态> · <耗时>`
      // + 空行 + 4 格缩进 dim 明细（think 原文 / tool `→` / result `✓`/`✗`）+ 结果摘要。
      // 点击整卡展开/收起走通用 cardId 链路（hitTestCard）。运行中（status=running）与
      // 无摘要的旧卡仍走通用工具卡路径。
      if (line.card.name === 'delegate' && line.card.status !== 'running' && line.card.subagent) {
        const sa = line.card.subagent;
        const dLang = state.language;
        const dFailed = line.card.status === 'err' && !sa.stopped;
        const dStatus = sa.stopped
          ? `⏹ ${t(dLang, 'subagent.status.stopped')}`
          : sa.ok && !dFailed
            ? `✓ ${tf(dLang, 'subagent.status.doneSteps', { steps: sa.steps ?? 0 })}`
            : `✗ ${t(dLang, 'subagent.status.failed')}`;
        const dStrong = sa.stopped || dFailed; // 失败/停止红色高亮，其余走 thought 式 dim
        const dLabel = t(dLang, 'subagent.label');
        if (!line.card.expanded) {
          const suffix = ` · ${dStatus}`;
          const title = truncateToWidth(line.card.summary, Math.max(8, width - 14 - visualWidth(suffix)));
          body.push({
            text: `  + ${dLabel}: ${title}${suffix}`,
            style: {},
            chunks: [
              { text: '  + ', dim: true },
              { text: `${dLabel}:`, fg: 'yellow', bold: true },
              { text: ` ${title}` },
              { text: suffix, ...(dStrong ? { fg: theme.diffRem } : { dim: true }) },
            ],
            cardId: line.card.id,
          });
          continue;
        }
        const dDur = sa.durationMs != null && sa.durationMs > 0 ? ` · ${formatToolDur(sa.durationMs)}` : '';
        const headFixed = `  - ${dLabel}:`;
        const statusPart = ` · ${dStatus}`;
        const tailBudget = Math.max(4, width - visualWidth(headFixed));
        const tailFull = `${statusPart}${dDur}`;
        const tailTrunc = truncateToWidth(tailFull, tailBudget);
        const statusFit = truncateToWidth(statusPart, tailBudget);
        const durFit = visualWidth(tailFull) <= tailBudget
          ? dDur
          : visualWidth(statusPart) < tailBudget
            ? truncateToWidth(dDur, Math.max(0, tailBudget - visualWidth(statusPart)))
            : '';
        body.push({
          text: `${headFixed}${tailTrunc}`,
          style: {},
          chunks: [
            { text: '  - ', dim: true },
            { text: `${dLabel}:`, fg: 'yellow', bold: true },
            { text: statusFit, ...(dStrong ? { fg: theme.diffRem } : { dim: true }) },
            ...(durFit ? [{ text: durFit, dim: true }] : []),
          ],
          cardId: line.card.id,
        });
        body.push({ text: '', style: {}, chunks: [], cardId: line.card.id });
        const dDet = line.card.subagentDetail;
        const dItems = dDet?.items ?? [];
        const dDropped = dDet?.dropped ?? 0;
        const dPushIndented = (text: string, style: RowStyle) => {
          // 与思考正文同式：按 width-4 折行，每个视觉行统一加 4 格前缀
          const innerW = Math.max(1, width - 4);
          for (const seg of text.split('\n')) {
            if (!seg) {
              body.push({ text: '', style: {}, chunks: [], cardId: line.card!.id });
              continue;
            }
            for (const r of wrapRow({ text: seg, style }, innerW)) {
              body.push({ ...r, text: `    ${r.text}`, cardId: line.card!.id });
            }
          }
        };
        if (dItems.length > 36 || dDropped > 0) {
          const extra = dDropped > 0 ? tf(dLang, 'delegate.extraTruncated', { n: dDropped }) : '';
          dPushIndented(`… ${tf(dLang, 'delegate.earlierHidden', { n: Math.max(0, dItems.length - 36) })}${extra}`, rowStyle('meta'));
        }
        for (const it of dItems.slice(-36)) {
          if (it.kind === 'think') dPushIndented(it.text, rowStyle('meta'));
          else if (it.kind === 'tool') dPushIndented(`→ ${it.text}`, {});
          else dPushIndented(`${it.ok !== false ? '✓' : '✗'} ${it.text}`, it.ok !== false ? rowStyle('meta') : { fg: theme.diffRem });
        }
        // 结果摘要（停止态的摘要即“已停止”，头行已表达，不重复）
        if (!sa.stopped && sa.summary) dPushIndented(sa.summary, rowStyle('meta'));
        continue;
      }
      // 工具调用卡片：颜色背景块（命令/执行缩略/结果缩略），收起/展开由
      // card.expanded 决定（点击切换）。执行中（status=running）时把当前 spinner
      // 帧传进卡片——执行中行只显示动画 loading、**无「执行中…」文字**（用户要求）；
      // 帧由 TuiOutput 的 200ms 定时器推进，无动画（spinnerIndex=-1）时缺省 ⏳。
      // delegate 运行中已走输入区上方面板（delegateRuns，不在此渲染）；流内 delegate
      // 卡是完成后的**结果卡**（无停止入口——停止只作用于运行中的面板行）。
      const spinner =
        state.spinnerIndex >= 0 ? SPINNER_FRAMES[state.spinnerIndex % SPINNER_FRAMES.length] : undefined;
      const lines = toolCardLines({ ...line.card, spinner }, width);
      for (const l of lines) {
        const row = toolCardRow(l, line.card.status, theme, line.card.name);
        if (row.text || (row.chunks && row.chunks.length > 0)) {
          body.push({ ...row, cardId: line.card.id });
        }
      }
      continue;
    }
    if (line.kind === 'user') {
      // 用户消息：整块灰色背景气泡（对标 opencode 用户气泡）——顶部留白 + 文本行
      // （每行左侧蓝色竖粗线，折行后连续，整段消息被竖线框住）+ 底部留白。上下留白
      // 让气泡高度略高于文本（用户要求「灰色背景区域高度稍微高一点，不要和文本等高」）。
      body.push(userPadRow(width, theme));
      for (const seg of line.text.split('\n')) {
        body.push(...wrapUserLine(seg, width, theme));
      }
      body.push(userPadRow(width, theme));
      // 用户消息与后续内容（思考/回答/工具卡片）之间留 1 行间距，
      // 避免用户输入与 AI 思考紧贴（用户反馈距离太近）
      body.push({ text: '', style: {} });
      continue;
    }
    if (line.kind === 'tokens' && line.tokens) {
      // 当次 token 使用与耗时统计模块（对标 Web GUI 风格，可点击展开/收起）：
      //   头行 = `Build · <model> · <dur> · <rate> tok/s`
      //   汇总行 = `- Tokens: <N> steps · <new> new · <cached> cached · <total> total`
      //   展开态 = Step 表格明细（Step / New / Cached / Total）
      if (!state.showTokens) continue; // /tokens 关闭：该行不渲染（数据保留在 state.lines）
      const usages = line.tokens.usages;
      const sum = usages.reduce(
        (a, u) => ({
          prompt: a.prompt + u.prompt,
          completion: a.completion + u.completion,
          cached: a.cached + (u.cached ?? 0),
        }),
        { prompt: 0, completion: 0, cached: 0 }
      );
      const fmt = (n: number): string => formatCompact(n);

      const durStr = line.tokens.durMs ? formatToolDur(line.tokens.durMs) : '';
      const model = line.tokens.model || state.model || 'Omni';
      const compSum = usages.reduce((acc, u) => acc + u.completion, 0);
      const sample = sumGeneration(usages, compSum, line.tokens.durMs ?? 0);
      const rate = tokenRate(sample.tokens, sample.ms);
      const ftAvg = line.tokens.firstTokenAvg;
      const ftStr = ftAvg != null && ftAvg > 0 ? tf(state.language, 'turn.firstToken', { dur: (ftAvg / 1000).toFixed(1) }) : '';
      const rateStr = rate > 0 ? ` · ${rate} tok/s` : '';
      // 模式标签与配色跟随本轮模式快照（plan?: boolean）——与输入区模型行 Build 青/Plan 洋红
      // 一致（用户要求对话流与输入区同色；旧历史无 plan 字段 → 按 Build 渲染）
      const isPlan = line.tokens.plan === true;
      const modeLabel = isPlan ? 'Plan' : 'Build';
      const modeFg = isPlan ? theme.modePlan : theme.modeBuild;
      const buildRest = truncateToWidth(
        ` · ${model}${durStr ? ` · ${durStr}` : ''}${ftStr}${rateStr}`,
        Math.max(4, width - visualWidth(modeLabel))
      );
      const buildText = `${modeLabel}${buildRest}`;

      // 第一行：模式元信息（模式词用模式色，余段 dim；窄屏截断防溢出）
      body.push({
        text: buildText,
        style: {},
        chunks: [
          { text: modeLabel, fg: modeFg, bold: true },
          { text: buildRest, dim: true },
        ],
        tokensIdx: li,
      });

      // Build 与 Tokens 之间留空行间距（用户要求：build / tokens 要有点间距）
      body.push({
        text: '',
        style: {},
        chunks: [],
        tokensIdx: li,
      });

      // 第二行：Tokens 汇总（展开时 -，收起时 +；窄屏截断防溢出）
      const prefix = line.tokens.expanded ? '- ' : '+ ';
      const stepCount = Math.max(1, usages.length);
      const sumNew = Math.max(0, sum.prompt - sum.cached);
      const sumTot = sum.prompt + sum.completion;
      const tokensRest = truncateToWidth(
        `${stepCount} step${stepCount > 1 ? 's' : ''} · ${fmt(sumNew)} new · ${fmt(sum.cached)} cached · ${fmt(sumTot)} total`,
        Math.max(4, width - visualWidth(prefix) - visualWidth('Tokens: '))
      );
      const tokensText = `${prefix}Tokens: ${tokensRest}`;
      body.push({
        text: tokensText,
        style: {},
        chunks: [
          { text: prefix, dim: true },
          { text: 'Tokens: ', dim: true, bold: true },
          { text: tokensRest, dim: true },
        ],
        tokensIdx: li,
      });

      if (line.tokens.expanded) {
        // 展开态：Step 表格严格对齐（固定列宽 + 表头/数据右对齐，窄视口截断防溢出）
        const colStep = 14;
        const colNew = 10;
        const colCached = 10;
        const colTotal = 10;

        const hStep = 'Step'.padEnd(colStep);
        const hNew = 'New'.padStart(colNew);
        const hCached = 'Cached'.padStart(colCached);
        const hTotal = 'Total'.padStart(colTotal);
        const headerText = truncateToWidth(`  ${hStep}${hNew}${hCached}${hTotal}`, Math.max(4, width));

        body.push({
          text: headerText,
          style: { dim: true },
          chunks: [{ text: headerText, dim: true }],
          tokensIdx: li,
        });

        for (let i = 0; i < usages.length; i++) {
          const u = usages[i]!;
          const stepName = i === usages.length - 1 ? 'stop' : 'tool-call';
          const uCached = u.cached ?? 0;
          const uNew = Math.max(0, u.prompt - uCached);
          const uTot = u.prompt + u.completion;

          const dStep = stepName.padEnd(colStep);
          const dNew = fmt(uNew).padStart(colNew);
          const dCached = fmt(uCached).padStart(colCached);
          const dTotal = fmt(uTot).padStart(colTotal);
          const rowText = truncateToWidth(`  ${dStep}${dNew}${dCached}${dTotal}`, Math.max(4, width));

          body.push({
            text: rowText,
            style: { dim: true },
            chunks: [{ text: rowText, dim: true }],
            tokensIdx: li,
          });
        }
      }
      continue;
    }
    if (line.kind === 'thinking') {
      // /thinking 关闭（state.thinkingShow=false）：完全不展示思考流
      if (!state.thinkingShow) continue;
      const expanded = state.thinkingExpanded
        ? !state.collapsedThinking.has(li)
        : state.expandedThinking.has(li);
      if (expanded) {
        // 展开态头行（向右缩进 2 格，不与正文顶格）：`  - Thought: · 2.8s` / `  ⠹ Thought: · 2.8s`
        const time = line.thinkingMs != null ? ` · ${formatToolDur(line.thinkingMs)}` : '';
        // 思考中恒显示 loading 动画（用户要求不显示沙漏 ⏳）：spinnerIndex 空闲时（流式
        // reasoning 阶段 onStreamStart 已停 spinner）回退会话级 loading 帧（200ms 定时器照转）
        const prefix = line.thinkingRunning
          ? state.spinnerIndex >= 0
            ? SPINNER_FRAMES[state.spinnerIndex % SPINNER_FRAMES.length]
            : SPINNER_FRAMES[Math.max(0, state.loadingIndex) % SPINNER_FRAMES.length]
          : '-';
        body.push({
          text: `  ${prefix} Thought:${time}`,
          style: { fg: 'yellow' },
          chunks: [
            { text: `  ${prefix} `, dim: true },
            { text: 'Thought:', fg: 'yellow', bold: true },
            ...(time ? [{ text: time, dim: true }] : []),
          ],
          thinkingIdx: li,
        });
        // 思考正文：整体缩进 4 格并使用 dim 暗色展示（对标 Web GUI，弱化非主要回答）
        if (line.text) {
          // 头行与思考正文之间留 1 行空行间距（用户要求：thought 和 具体的thinking 内容也需要间距）
          body.push({ text: '', style: {}, chunks: [], thinkingIdx: li });
          // 缩进前缀不能只加在逻辑行首——wrapRow 按宽度折行后续行不带前缀（顶格），
          // 长句续行会与 Thought 正文错位（用户要求续行也与正文同缩进）。
          // 因此按 width-4 折行，再给每个视觉行（含续行）统一加 4 格前缀。
          // 思考正文同样转行内数学（`$\rightarrow$` → `→`）：thinking 行不走 markdown，
          // 行内 `$…$` 无人处理、用户误以为重载丢格式；纯文本替换、零样式变化
          const innerW = Math.max(1, width - 4);
          for (const seg of inlineMathToText(line.text).split('\n')) {
            if (!seg) {
              body.push({ text: '', style: {}, chunks: [], thinkingIdx: li });
              continue;
            }
            for (const r of wrapRow({ text: seg, style: rowStyle(line.kind), thinkingIdx: li }, innerW)) {
              body.push({ ...r, text: `    ${r.text}` });
            }
          }
        }
      } else {
        // 收起态头行（向右缩进 2 格）：`  + Thought:` / `  ⠹ Thought:`（思考中恒 loading
        // 动画——不显示沙漏 ⏳，spinnerIndex 空闲时回退会话级 loading 帧）
        const prefix = line.thinkingRunning
          ? state.spinnerIndex >= 0
            ? SPINNER_FRAMES[state.spinnerIndex % SPINNER_FRAMES.length]
            : SPINNER_FRAMES[Math.max(0, state.loadingIndex) % SPINNER_FRAMES.length]
          : '+';
        body.push({
          text: `  ${prefix} Thought:`,
          style: { fg: 'yellow' },
          chunks: [
            { text: `  ${prefix} `, dim: true },
            { text: 'Thought:', fg: 'yellow', bold: true },
          ],
          thinkingIdx: li,
        });
      }
      continue;
    }
    for (const seg of line.text.split('\n')) {
      body.push(...wrapRow({ text: seg, style: rowStyle(line.kind) }, width));
    }
  }
  // 工具调用审批卡片（安全护栏）：state.approval 非空时追加在内容流末尾（独立卡片）
  if (state.approval) {
    for (const r of approvalPanelRows(state.approval, width, state.language)) {
      body.push({ ...r, approvalId: 1 });
    }
  }
  // 命令面板（/theme 等）是绝对定位浮层（menuOverlay），不占用内容流——
  // 会话内容与菜单互不干扰（用户要求 alert 形式，见 mountTree/repaintTree）。
  // 正在流式生成时，在最后一行输出末尾追加光标（代替状态栏“生成中…”文案）
  if (state.generating && body.length > 0) {
    const last = body[body.length - 1];
    if (last.cardId === undefined && last.approvalId === undefined) {
      if (last.chunks) {
        // 行式 Markdown：追到最后一个片段；尾随换行产生 chunks=[] 时补独立光标片段（避免 StyledText 渲染空白）
        if (last.chunks.length > 0) last.chunks[last.chunks.length - 1].text += STREAM_CURSOR;
        else last.chunks.push({ text: STREAM_CURSOR });
        last.text += STREAM_CURSOR;
      } else {
        last.text += STREAM_CURSOR;
      }
    }
  }
  if (spans && state.lines.length > 0) spans[state.lines.length - 1]!.end = body.length;
  return body;
}

/** 查找命中 / 键盘选区行高亮（逻辑行 → 渲染行映射由 buildBody spans 提供） */
function applyTranscriptHighlights(
  state: TuiState,
  body: Row[],
  spans: RowSpan[],
  theme: TuiTheme
): void {
  if (state.kbSelect) {
    const { start, end } = selectionLineRange(state.kbSelect);
    for (let li = start; li <= end && li < spans.length; li++) {
      const span = spans[li];
      if (!span) continue;
      for (let r = span.start; r < span.end && r < body.length; r++) {
        const row = body[r]!;
        if (!row.text) continue;
        body[r] = markRowChars(row, 0, row.text.length, theme, theme.selFg, theme.selBg);
      }
    }
  }
  const find = state.find;
  if (find && find.query.trim()) {
    const matches = findTranscriptMatches(state.lines, find.query);
    if (matches.length > 0) {
      const cur = currentFindIndex(state, matches.length);
      const currentLine = cur >= 0 ? matches[cur]!.lineIndex : -1;
      const q = find.query.trim();
      const seenLines = new Set<number>();
      for (const m of matches) {
        if (seenLines.has(m.lineIndex)) continue;
        seenLines.add(m.lineIndex);
        const span = spans[m.lineIndex];
        if (!span) continue;
        const re = new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'giu');
        const isCurrent = m.lineIndex === currentLine;
        for (let r = span.start; r < span.end && r < body.length; r++) {
          const row = body[r]!;
          if (!row.text) continue;
          re.lastIndex = 0;
          const ranges: [number, number][] = [];
          let mm: RegExpExecArray | null;
          while ((mm = re.exec(row.text)) !== null) {
            ranges.push([mm.index, mm.index + mm[0].length]);
            if (mm[0].length === 0) re.lastIndex++;
          }
          for (const [a, b] of ranges) {
            body[r] = markRowChars(body[r]!, a, b, theme, isCurrent ? theme.selFg : theme.cardDim, isCurrent ? theme.selBg : theme.cardBg);
          }
        }
      }
    }
  }
}

/**
 * 输入区上方附属面板的顶部呼吸位归属：ask 自带顶部留白且居最上（有 ask 时其它面板
 * 不需要）；ask 隐藏时由最上方那块可见面板多渲染 1 空行（面板底色内，与对话内容
 * 不断档、面板之间仍连续）。返回携带呼吸位的面板，无面板时 null。
 */
export function abovePadCarrier(state: TuiState): 'delegate' | 'todo' | 'queue' | null {
  if (state.ask) return null;
  if (state.delegateRuns.length > 0) return 'delegate';
  if (state.todoList.length > 0) return 'todo';
  if (state.pending.length > 0) return 'queue';
  return null;
}

/**
 * 运行中 delegate 面板的总行数预算（computeRows / repaintTree / hero 布局共用）：
 * 每条运行中 delegate 占：
 *   · 折叠态 = 标题 1 行；
 *   · 展开态 = 标题 1 + 明细行（最多 10 条，超出省略提示 1）+ 底部状态/停止行 1。
 * 明细展开上限与渲染保持一致（见 render.ts delegateBox 渲染段）。
 * delegate 为呼吸位归属时 +1（顶部空行，见 abovePadCarrier）。
 */
export function delegatePanelRows(state: TuiState): number {
  let rows = 0;
  for (const r of state.delegateRuns) {
    rows += 1;
    if (r.expanded) {
      const shown = Math.min(10, r.items.length);
      rows += shown;
      if (r.items.length > shown || r.dropped > 0) rows += 1; // … 更早 N 条已省略
      rows += 1; // ⏹ 停止 / 已停止 / 状态行
    }
  }
  if (rows > 0 && abovePadCarrier(state) === 'delegate') rows += 1;
  return rows;
}

/** 提问列表窗口与高度预算共用；确认/自定义始终保留，不被长列表挤出视口。 */
export function askPanelWindow(state: TuiState, height: number, reservedRows = 0): { top: number; end: number; above: number; below: number; rows: number } {
  const ask = state.ask;
  if (!ask) return { top: 0, end: 0, above: 0, below: 0, rows: 0 };
  const win = Math.min(ask.options.length, Math.max(1, Math.min(6, height - 17 - Math.max(1, state.inputLines) - reservedRows)));
  const maxTop = Math.max(0, ask.options.length - win);
  let top = Math.max(0, Math.min(ask.top ?? 0, maxTop));
  const cursor = Math.min(ask.cursor, Math.max(0, ask.options.length - 1));
  if (cursor < top) top = cursor;
  else if (cursor >= top + win) top = Math.max(0, cursor - win + 1);
  ask.top = top;
  const end = Math.min(ask.options.length, top + win);
  const below = ask.options.length - end;
  return { top, end, above: top, below, rows: end - top + 5 + (top > 0 ? 1 : 0) + (below > 0 ? 1 : 0) };
}

/** 状态 → 可见内容行（尾部窗口 + 滚动）。状态栏、灰色块与路径/token 行是独立的
 * renderable，不在这里。
 *
 * 行数预算：根 Box paddingY(2) = 2 行固定（无边框）；
 * 交互模式再占 状态栏间距(1) + 状态栏(1) + 灰色块（输入框 inputLines + 间距 1 + 模型 1，paddingY 0，gap 1）
 * + 统计行间距(1) + 统计行(1)，即内容区 = 高度 - 10 - inputLines（inputLines=1 时即高度 - 11）；
 * 单次模式内容区 = 高度 - 4。
 *
 * 多行输入框自动增高（Enter 发送 / Shift+Enter 换行），inputLines 由 repaintTree
 * 每次从输入框 lineCount 实时同步（蓝色细线同步增高）——输入框变高时内容区预算
 * 同步收缩，灰色块与统计行永远不会被挤出视口。
 *
 * 滚动：scrollTop = null 跟随最新；上滚时显示「内容窗 + 底部提示行」。
 * scrollIntent（按键发出的一次性指令）在此消费，滚动数学集中在这一处。
 */
export function computeRows(
  state: TuiState,
  size: { height: number; width: number },
  opts?: { withInput?: boolean }
): Row[] {
  const { height, width } = size;
  const contentW = Math.max(1, (width ?? 80) - CONTENT_PAD);
  const spans: RowSpan[] = [];
  const body = buildBody(state, contentW, spans);
  applyTranscriptHighlights(state, body, spans, themeFor(state));
  // footer 高度预算：输入内容行数(1-5) + 间距 1 + 模型行 1 + 统计行 1（paddingY 0、gap 1，
  // 灰块低）+ 16px 圆角边框 2 行（rounded border 同色线）；极小高度时不强塞内容行（避免把灰色块挤出视口）
  const inputLines = opts?.withInput ? Math.min(5, Math.max(1, state.inputLines ?? 1)) : 0;
  // 命令联想列表是**独立浮层**（absolute 定位，见 repaintTree）——不占内容流，
  // 内容区预算不再减它的行数（对话不因联想出现而跳动）
  // 待发送消息区（输入框上方小视图）：每条一行「N queued · 文本」（最多 4 条）+
  // 超出时「还有 N 条」1 行（空列表 0 行）；为呼吸位归属时 +1 顶部空行；预算同步收缩（灰色块永远完整可见）。
  const pendingCount = state.pending.length;
  const carrier = opts?.withInput ? abovePadCarrier(state) : null;
  const pendingRows =
    opts?.withInput && pendingCount > 0
      ? Math.min(4, pendingCount) + (pendingCount > 4 ? 1 : 0) + (carrier === 'queue' ? 1 : 0)
      : 0;
  // 任务清单小视图（待发送区上方）：最多 4 条 + 超出时「还有 N 项」1 行（空清单 0 行）+
  // 呼吸位归属时 +1 顶部空行。
  const todoCount = opts?.withInput ? state.todoList.length : 0;
  const todoRows = todoCount > 0 ? Math.min(4, todoCount) + (todoCount > 4 ? 1 : 0) + (carrier === 'todo' ? 1 : 0) : 0;
  // ask_user 提问面板（输入区上方）：留白 1 + ? 问题行 1 + 每选项 1 行 + 自定义行 1 +
  // 确认行 1 + 提示行 1（空间不足时提示行被截，确认行恒保留）；预算同步收缩（同 pendingRows 语义）。
  // 运行中 delegate 面板（输入区上方、ask 之下）：每条 delegate 折叠 1 行 / 展开含明细
  const delegateRows = opts?.withInput ? delegatePanelRows(state) : 0;
  const askRows = opts?.withInput ? askPanelWindow(state, height, pendingRows + todoRows + delegateRows).rows : 0;
  // 根 Box paddingY(2) 固定；交互模式再占 状态栏间距(1) + 状态栏(1) + 灰色块(inputLines+4，含圆角边框与输入/模型间距 1) + 灰块外底行间距(1) + 灰块外底行(1) + 任务清单(todoRows) + 待发送区(pendingRows) + ask 面板(askRows) + delegate 面板(delegateRows)
  const cap = Math.max(0, (height ?? 24) - 2 - (opts?.withInput ? 2 + inputLines + 6 + pendingRows + todoRows + askRows + delegateRows : 2));
  const total = body.length;

  // Find / 键盘选区跳转：把目标逻辑行滚动到可见窗口中部（一次性目标，消费后清空）
  if (total > cap && cap >= 3) {
    const findTarget = state.find?.scrollLine ?? null;
    const selectTarget = state.kbSelect?.scrollLine ?? null;
    if (findTarget != null) state.find!.scrollLine = null;
    if (selectTarget != null) state.kbSelect!.scrollLine = null;
    const targetLine = findTarget ?? selectTarget;
    if (targetLine != null && targetLine >= 0 && targetLine < spans.length) {
      const contentCap = cap - 1;
      const maxTop = Math.max(0, total - contentCap);
      const rowIdx = spans[targetLine]!.start;
      state.scrollTop = Math.min(maxTop, Math.max(0, rowIdx - Math.floor(contentCap / 2)));
    }
  } else {
    if (state.find?.scrollLine != null) state.find.scrollLine = null;
    if (state.kbSelect?.scrollLine != null) state.kbSelect.scrollLine = null;
  }

  // 消费滚动意图（按键/滚轮 → 一次性指令 → 这里换算成 scrollTop）
  if (state.scrollIntent) {
    const { action, lines = 1 } = state.scrollIntent;
    state.scrollIntent = null;
    if (total > cap && cap >= 2) {
      const contentCap = cap - 1; // 上滚模式预留 1 行给提示条
      const maxTop = Math.max(0, total - contentCap);
      const cur = state.scrollTop ?? maxTop;
      const page = Math.max(1, contentCap);
      switch (action) {
        case 'line-up':
          state.scrollTop = Math.max(0, cur - lines);
          break;
        case 'line-down':
          state.scrollTop = cur + lines >= maxTop ? null : cur + lines;
          break;
        case 'page-up':
          state.scrollTop = Math.max(0, cur - page);
          break;
        case 'page-down':
          state.scrollTop = cur + page >= maxTop ? null : cur + page;
          break;
        case 'top':
          state.scrollTop = 0;
          break;
        case 'bottom':
          state.scrollTop = null;
          break;
      }
    }
  }

  if (total <= cap) {
    state.scrollTop = null;
    return body;
  }
  // 极小内容区预算（cap <= 1）：严守行数预算不溢出（否则压垮底部输入区）
  if (cap <= 0) return [];
  if (cap === 1) {
    const idx = state.scrollTop == null ? total - 1 : Math.max(0, Math.min(state.scrollTop, total - 1));
    if (state.scrollTop != null && idx >= total - 1) state.scrollTop = null;
    return [body[idx]!];
  }
  const contentCap = cap - 1;
  if (state.scrollTop == null) {
    // 跟随最新 + 溢出：窗口顶部加一行提示（否则用户不知道上面还有内容可上滚）
    const visible = body.slice(total - contentCap);
    visible.unshift({
      text: tf(state.language, 'scroll.topHint', { n: total - contentCap }),
      style: { dim: true },
    });
    return visible;
  }

  // 上滚模式：内容窗 cap-1 行 + 底部滚动提示行
  const top = Math.min(state.scrollTop, Math.max(0, total - contentCap));
  state.scrollTop = top;
  if (top + contentCap >= total) {
    // 已滚到内容最底（内容收缩等边界情况）→ 回到跟随模式（与上方分支保持一致，避免 1 行跳动）
    state.scrollTop = null;
    const visible = body.slice(total - contentCap);
    visible.unshift({
      text: tf(state.language, 'scroll.topHint', { n: total - contentCap }),
      style: { dim: true },
    });
    return visible;
  }
  const visible = body.slice(top, top + contentCap);
  visible.push({
    text: tf(state.language, 'scroll.backHint', { n: total - top - contentCap, total }),
    style: { dim: true },
  });
  return visible;
}

/**
 * 卡片屏幕区域（0-based 鼠标事件坐标）。
 *
 * 坐标语义（运行时实测）：OpenTUI 的 MouseEvent.y 是 0-based（SGR \x1b[<0;x;yM
 * 上报的 y 会减 1）。无边框布局下内容行 i 位于 1-based 屏幕行 1 + i
 * （paddingY 1），即事件坐标 y = (1 + i) - 1 = i。
 */
export interface CardRect {
  top: number;
  bottom: number;
}

/**
 * 点击命中判定（纯函数，供 startTui 的鼠标 handler 与快照单测共用）：
 * 命中某张卡片的 y 区间 → 切换该卡片的展开/收起，返回是否命中。
 * y 为 0-based 鼠标事件坐标（内容行 i 位于 y = i，无边框布局）。
 */
export function hitTestCard(state: TuiState, cardRects: Map<number, CardRect>, y: number): boolean {
  for (const [id, rect] of cardRects) {
    if (y >= rect.top && y <= rect.bottom) {
      for (const line of state.lines) {
        if (line.kind === 'tool' && line.card?.id === id) {
          line.card.expanded = !line.card.expanded;
          return true;
        }
      }
      return true; // 命中区间但找不到对应行（状态已清）——仍视为消费这次点击
    }
  }
  return false;
}

/**
 * 思考模块点击命中（纯函数，供 startTui 的鼠标 handler 与快照单测共用）：
 * 命中某条思考行的屏幕 y → 切换该段的展开/收起，返回是否命中。
 * y 为 0-based 鼠标事件坐标（内容行 i 位于 y = i，与卡片同一坐标系）。
 * 思考展开态（头行 + 内容）与折叠态（+ thinking）的行都带 thinkingIdx（thinkingRects
 * 恒有条目）——点击任意思考行即切换：全局展开态 → 收起（collapsedThinking）；
 * 全局折叠态 → 展开（expandedThinking）。两个集合互补，/thinking 切换时清空。
 */
export function hitTestThinking(state: TuiState, thinkingRects: Map<number, number>, y: number): boolean {
  const li = thinkingRects.get(y);
  if (li === undefined) return false;
  if (state.thinkingExpanded) {
    if (state.collapsedThinking.has(li)) state.collapsedThinking.delete(li);
    else state.collapsedThinking.add(li);
  } else {
    if (state.expandedThinking.has(li)) state.expandedThinking.delete(li);
    else state.expandedThinking.add(li);
  }
  return true;
}

/**
 * token 统计模块点击命中（纯函数，供 startTui 的鼠标 handler 与快照单测共用）：
 * 命中某条 tokens 行的屏幕 y → 切换该模块展开/收起（expanded 反置），返回是否命中。
 * y 为 0-based 鼠标事件坐标（与卡片/思考同一坐标系）。收起=汇总，展开=逐次明细。
 */
export function hitTestTokens(state: TuiState, tokensRects: Map<number, number>, y: number): boolean {
  const li = tokensRects.get(y);
  if (li === undefined) return false;
  const line = state.lines[li];
  if (line && line.kind === 'tokens' && line.tokens) line.tokens.expanded = !line.tokens.expanded;
  return true;
}

/**
 * 审批卡片点击命中（纯函数，供 startTui 的鼠标 handler 与快照单测共用）：
 * 命中审批卡片区域返回 true（调用方再按点击 x 列判定 批准/拒绝——左半批准右半拒绝）。
 * y 为 0-based 鼠标事件坐标（与卡片同一坐标系）。
 */
export function hitTestApproval(
  state: TuiState,
  approvalRect: { top: number; bottom: number } | null,
  y: number
): boolean {
  if (!state.approval || !approvalRect) return false;
  return y >= approvalRect.top && y <= approvalRect.bottom;
}
