/**
 * 工具调用的展示格式化（console / TUI 共用）。
 *
 * 替代直接把工具参数 JSON 原样倒出来的做法：按工具类型提取人类可读的
 * 关键信息——run_command 显示 `$ 命令`（shell 风格）、文件类显示路径、
 * 搜索显示关键词；工具输出只预览前几行；整体画成圆角方框卡片
 * （TUI 可点击展开/收起，console 静态展开）。
 */
import { charWidth, visualWidth } from '../tui/width.js';

/** 取参数里某字段的字符串表示（缺省返回空串） */
function argStr(args: Record<string, unknown>, key: string): string {
  const v = args[key];
  if (v === undefined || v === null) return '';
  return typeof v === 'string' ? v : JSON.stringify(v);
}

/** 工具摘要的最大显示列数（超长命令截断为一行摘要，避免卡片被整段脚本刷屏） */
const SUMMARY_MAX_COLS = 120;

/**
 * 工具调用摘要：一行人类可读描述。
 *
 * - run_command → `$ freebuff --continue ...`（shell 提示符风格；换行折叠为空格）
 * - read_file → `* Read 路径`（对标 opencode；并行多读合并成 `→ Explored — N reads` 在 TUI 层）
 * - write_file → `← Write 路径`
 * - edit_file → `← Edit 路径 · +A −D 行`（Claude Code Edit 风格摘要：路径 + 改动统计）
 * - list_directory → `* List 路径`
 * - search_code → `* Grep "关键词"`
 * - 精简图标风格（用户要求）：全 ASCII 词前缀（`$` `*` `←` `→` `?`），不用 emoji——
 *   web_fetch `* Fetch` / web_search `* Search` / skill `* Skill` / ask_user `? 问题` /
 *   diagnose `* Check` / memory_search `* Recall` / memory_read `* Memory`
 * - 未知工具 → `k=v` 列表兜底
 *
 * 返回恒为单行（多行命令的 \n 折叠为空格），并按显示列数截断——多行摘要或超长
 * 摘要留在卡片里会打破边框对齐（\n 让 │ 边框断行），这是用户报告的"运行指令乱码"
 * 根因（如 `python3 -c "import json,sys\n..."` 整段脚本进入摘要）。
 */
export function formatToolCall(name: string, args: Record<string, unknown>): string {
  let s: string;
  switch (name) {
    case 'run_command': {
      const cmd = argStr(args, 'command').trim().replace(/\s*\n\s*/g, ' ');
      s = cmd ? `$ ${cmd}` : '$';
      break;
    }
    case 'read_file':
      s = `* Read ${argStr(args, 'path')}`;
      break;
    case 'write_file':
      s = `← Write ${argStr(args, 'path')}`;
      break;
    case 'edit_file': {
      s = `← Edit ${argStr(args, 'path')}`;
      break;
    }
    case 'list_directory':
      s = `* List ${argStr(args, 'path') || '.'}`;
      break;
    case 'search_code': {
      const pat = argStr(args, 'pattern');
      const p = argStr(args, 'path');
      s = p ? `* Grep "${pat}" in ${p}` : `* Grep "${pat}"`;
      break;
    }
    case 'web_fetch': {
      const url = argStr(args, 'url');
      s = `* Fetch ${url}`;
      break;
    }
    case 'web_open': {
      s = `* Open ${argStr(args, 'url')}`;
      break;
    }
    case 'web_find': {
      const url = argStr(args, 'url');
      s = url ? `* Find ${argStr(args, 'pattern')} @ ${url}` : `* Find ${argStr(args, 'pattern')}`;
      break;
    }
    case 'web_read_link': {
      s = `* Read ${argStr(args, 'url')}`;
      break;
    }
    case 'web_search': {
      const query = argStr(args, 'query');
      const deep = args.deep === true || argStr(args, 'kind') === 'deep_search';
      s = `${deep ? '* Deep search' : '* Search'} ${query}`;
      break;
    }
    case 'deep_search':
    case 'image_search':
    case 'deep_image_search': {
      const query = argStr(args, 'query');
      const label = name === 'deep_search' ? 'Deep search' : name === 'image_search' ? 'Image search' : 'Deep image search';
      s = `* ${label} ${query}`;
      break;
    }
    case 'skill': {
      s = `* Skill ${argStr(args, 'name')}`;
      break;
    }
    case 'ask_user': {
      const q = argStr(args, 'question').split('\n').map((l) => l.trim()).find(Boolean) ?? '';
      s = `? ${q}`;
      break;
    }
    case 'delegate': {
      const task = argStr(args, 'task').split('\n').map((l) => l.trim()).find(Boolean) ?? '';
      const agent = argStr(args, 'agent').trim();
      s = agent ? `→ ${agent} · ${task}` : `→ 子代理 · ${task}`;
      break;
    }
    case 'diagnose': {
      s = `* Check ${argStr(args, 'scope') || 'all'}`;
      break;
    }
    case 'todo_write': {
      const todos = Array.isArray(args.todos) ? args.todos : [];
      const done = todos.filter((t) => t && typeof t === 'object' && (t as { status?: unknown }).status === 'completed').length;
      s = `☑ ${done}/${todos.length} 完成`;
      break;
    }
    case 'memory_search': {
      s = `* Recall ${argStr(args, 'query')}`;
      break;
    }
    case 'memory_read': {
      s = `* Memory ${argStr(args, 'path')}`;
      break;
    }
    default:
      s = Object.entries(args)
        .map(([k, v]) => `${k}=${typeof v === 'string' ? v : JSON.stringify(v)}`)
        .join('  ');
  }
  // 统一按显示列数截断（命令/路径/模式超长时保底，卡内最多折 1-2 行）
  return truncateToWidth(s, SUMMARY_MAX_COLS);
}

/**
 * 工具输出的终端预览：取前几行、单行过长截断、总量封顶。
 * 返回空数组表示没有可展示的内容。
 */
export function previewOutput(text: string, maxLines = 5, maxChars = 400): string[] {
  const lines: string[] = [];
  let used = 0;
  for (const raw of text.split('\n')) {
    if (lines.length >= maxLines) {
      lines.push('…（输出过长，已省略剩余）');
      break;
    }
    // 按列数截断超长行；截断点落在代理对后半（emoji）时回退一位，避免切出半个乱码
    let line = raw;
    if (line.length > 90) {
      let cut = 90;
      const code = line.charCodeAt(cut);
      if (code >= 0xdc00 && code <= 0xdfff) cut--;
      line = `${line.slice(0, cut)}…`;
    }
    used += line.length;
    if (used > maxChars) {
      lines.push('…（输出过长，已省略剩余）');
      break;
    }
    lines.push(line);
  }
  return lines.filter((l) => l.trim() !== '');
}

/** 工具卡片的展示数据（TUI 的 ToolCard 与 console 端通用子集） */
export interface ToolCardView {
  name: string;
  summary: string;
  status: 'running' | 'ok' | 'err';
  output: string[];
  expanded: boolean;
  /** 工具返回的字符数（执行缩略行显示，如 `✓ 执行成功 · 14 字符`） */
  chars?: number;
  /**
   * 当前 spinner 动画帧（工具执行中由 TUI 传入，如 ⠋⠙⠹…；缺省回退 ⏳）。
   * 让执行中行显示动画 loading 而非静态文本（用户要求）。
   */
  spinner?: string;
  /**
   * read_file：并行多读合并的路径列表（>1 时标题显示 `→ Read N files`，
   * 展开后逐条列出；单读时为空/单元素——对标 opencode）。
   */
  paths?: string[];
  /** write_file 写入前后对比（新增=original null / 修改=左右对比；无对比数据为 null/undefined） */
  diff?: WriteDiff | null;
  /** edit_file 局部替换 diff（仅替换区域；新增 edit-file.ts 时配套使用） */
  edit?: EditDiff | null;
  /**
   * run_command 实时输出（live streaming）：仅 status='running' 时有效。
   * 显示在执行中行的下方（最多 3 行，超出显示 `… N 行被隐藏`），让用户看到命令在"打字"。
   */
  liveLines?: string[];
  /** delegate 子代理结果摘要（onSubagentEvent end 填充）：收起态显示命令行 + `✓ N 步 · 结果首行` */
  subagent?: { name: string; ok: boolean; steps: number; summary?: string; stopped?: boolean; durationMs?: number };
  /**
   * delegate 子代理执行明细（1.0 可视化：展开后查看思考与工具全过程）。
   * 运行中 = 动态状态；items = 按序事件明细；dropped = 超限丢弃的早先条数。
   * TUI 专用（ToolCard.subagentDetail 的展示子集）；Web 端由前端自行聚合。
   */
  subagentDetail?: {
    status?: string;
    stopped?: boolean;
    items: { kind: 'think' | 'tool' | 'result'; text: string; name?: string; ok?: boolean }[];
    dropped?: number;
  };
  /** delegate 运行中且可停止（TUI 有停止入口时）：展开明细底部显示 `⏹ 停止` 可点行 */
  canStop?: boolean;
}

/**
 * 把单行文本按显示列数折行（空格/标点/硬断，代理对安全）；内容宽度过窄时退化。
 * 供 console 端卡片复用（TUI 内 toolCardLines 直接调用）。
 *
 * 防御：输入可能含换行（多行命令摘要等）——先按 \n 拆段再逐段折行，否则 \n 留在
 * 折行结果里会打破卡片边框（│ 断行 → 乱码）。
 */
export function wrapText(text: string, width: number): string[] {
  if (width < 2) return [text];
  const out: string[] = [];
  for (const raw of text.split('\n')) {
    if (raw.length === 0) {
      out.push('');
      continue;
    }
    if (visualWidth(raw) <= width) {
      out.push(raw);
      continue;
    }
    let rest = raw;
    while (rest.length > 0) {
      if (visualWidth(rest) <= width) {
        out.push(rest);
        break;
      }
      let cols = 0;
      let cut = 0;
      for (let i = 0; i < rest.length; i++) {
        const w = charWidth(rest[i]);
        if (cols + w > width) break;
        cols += w;
        cut = i + 1;
      }
      // 代理对回退：不切出半个 emoji
      while (cut > 0 && cut < rest.length) {
        const code = rest.charCodeAt(cut);
        if (code >= 0xdc00 && code <= 0xdfff) cut--;
        else break;
      }
      // 断点优先级：空格 > 标点后 > 硬断
      const prefix = rest.slice(0, cut);
      const sp = prefix.lastIndexOf(' ');
      let cut2 = cut;
      if (sp > 0) {
        cut2 = sp;
      } else {
        let pi = -1;
        for (const ch of '，。、；：！？）》」』】…·,.;:!?)]}') {
          const idx = prefix.lastIndexOf(ch);
          if (idx > pi) pi = idx;
        }
        if (pi > 0) cut2 = pi + 1;
      }
      out.push(rest.slice(0, cut2));
      rest = rest.slice(cut2);
      if (rest.startsWith(' ')) rest = rest.slice(1);
    }
  }
  return out;
}

/**
 * 工具卡片文本（**颜色背景块**，不再用 ╭─╮│╰╯ 边框——用户要求「代码执行使用
 * 有颜色背景区域的块，而不是用一个边框」）。每行带角色（role），TUI 按角色着色：
 *
 * 收起（默认）：┌─────────────────┐ ← 整块背景色填充（成功淡绿/失败淡红/执行中超淡黄）
 *             │ $ echo mock-ok  │    cmd 命令（加粗，与执行/结果区分）
 *             │ ✓ 执行成功      │    exec 执行缩略（dim）
 *             │ echo 输出内容   │    result 结果缩略（dim，首个非「退出码: 0」行）
 *             └─────────────────┘
 *  * 展开：命令 + 分隔线 + 完整输出 + 「▾ 点击收起」；running 态：命令 + 动画 loading（仅 spinner，无执行中文字）。
 * 每行恰好 1 个终端行（内容先折行再补齐宽度），整块被背景色填满，TUI 行数预算不变。
 * console 端仍用增量方框（cardContentLine/cardSepLine/cardBottomLine），不在此处。
 */
export type ToolCardRole = 'top' | 'cmd' | 'exec' | 'result' | 'sep' | 'out' | 'hint' | 'diff' | 'bottom' | 'stop';

export interface ToolCardLine {
  text: string;
  role: ToolCardRole;
/**
 * 左右对比行：left/right 为已按列宽补齐的两半文本——渲染时两半分别着色
 * （删除=左红、新增=右绿、未改动=普通深色），中间 `│` 分隔。
 */
diff?: DiffRow;
/** 整行 diff 色（统一 diff 行：新增绿/删除红/上下文灰） */
diffRole?: DiffHalfKind;
}
/**
 * 卡片内容区宽度（两侧边框之间的总列数）。
 *
 * 约定：**卡片每一行（标题/内容/分隔/底边）总宽都恰为 contentWidth = inner + 2**。
 * 早期各行宽度不一致（标题 inner+1、内容 inner+3、底边 inner+2），内容行超宽 1 列，
 * TUI 折行时把右侧边框 `│` 挤到下一行——用户报告的「右侧没框住」根因。
 */
export function cardInnerWidth(contentWidth: number): number {
  return Math.max(2, contentWidth - 2);
}

/** 卡片标题行：`╭─ 标签 状态 ─…╮`（放不下时截断标题；总宽 = contentWidth） */
export function cardTitleLine(title: string, mark: string, inner: number): string {
  // mark 为空（如菜单面板）时不留双空格：`─ 主题 ─…╮`，工具卡片 `─ 执行命令 ✓ ─…╮`
  const mid = `${title}${mark ? ` ${mark}` : ''}`;
  let t = `─ ${mid} `;
  if (visualWidth(t) > inner) t = `─ ${truncateToWidth(mid, inner - 4)} …`;
  return `╭${t}${'─'.repeat(Math.max(0, inner - visualWidth(t)))}╮`;
}

/** 卡片内容行：`│ 内容 │`（文本区 = inner-1，总宽 = contentWidth） */
export function cardContentLine(text: string, inner: number): string {
  // 超出文本区宽度的内容**截断 + 省略号**（padInner 原本原样返回会把右侧 `│` 挤出——
  // 用户反馈 session 面板模型名过长「超出显示范围」的根因）。调用方应自行折行
  // （wrapText）或截断（truncateToWidth）；这里兜底保证**任何内容行总宽恒为 contentWidth**。
  return `│ ${padInner(truncateToWidth(text, inner - 1), inner - 1)}│`;
}

/** 卡片分隔行：`│ ─…─ │`（总宽 = contentWidth） */
export function cardSepLine(inner: number): string {
  return `│ ${'─'.repeat(Math.max(0, inner - 1))}│`;
}

export function cardBottomLine(inner: number): string {
  return `╰${'─'.repeat(Math.max(1, inner))}╯`;
}

/** 把文本补齐到 width 列（超出原样返回） */
function padInner(text: string, width: number): string {
  return `${text}${' '.repeat(Math.max(0, width - visualWidth(text)))}`;
}

/**
 * 「退出码: 0」行是否展示层过滤（用户要求「不显示退出码 0」）——执行成功已由
 * 淡绿色背景 + `✓ 执行成功` 传达，退出码行是噪音；只滤 0（失败时的 `退出码: N`
 * 是诊断信息保留）。完整结果仍回传模型，此处只影响终端展示。
 */
export function isExitCodeZeroLine(text: string): boolean {
  return /^退出码:\s*0\s*$/.test(text.trim());
}

/** write_file 的写入前后对比（TUI 工具卡片 diff 展示；original=null = 本次会话新建） */
export interface WriteDiff {
  path: string;
  /** 写入前文件内容（null = 文件此前不存在，本次新建） */
  original: string | null;
  /** 本次写入的内容 */
  content: string;
}

/**
 * edit_file 的局部替换 diff（TUI 工具卡片 + Web 工具卡片共用）：
 * 仅展示被替换区域的前后对比——比整文件 diff 视觉密度低，更聚焦。
 * oldLines / newLines 是「old_string / new_string 按行分割」的快照。
 */
export interface EditDiff {
  path: string;
  /** 旧内容（old_string，多行） */
  oldLines: string[];
  /** 新内容（new_string，多行；空数组 = 删除） */
  newLines: string[];
}

/** diff 半列类型：ctx=未改动 / rem=删除 / add=新增 */
export type DiffHalfKind = 'ctx' | 'rem' | 'add';

/** 左右对比的一行（left/right 已按列宽补齐；左空=纯新增行，右空=纯删除行） */
export interface DiffRow {
  left: string;
  lk: DiffHalfKind;
  right: string;
  rk: DiffHalfKind;
}

/**
 * 统一 diff 行（Claude Code Edit 风格）：行号 gutter + `+`/`-` 标记 + 行内容。
 * 行号缺省 = 不显示（正文 diff 围栏）；kind = 行类型。
 */
export interface UnifiedDiffLine {
  kind: DiffHalfKind;
  /** 行内容（不含 +/- 标记，已按内容宽截断） */
  text: string;
  /** 左侧行号（旧文件；ctx=原行号，rem=删除行原行号，add=空） */
  oldNo?: number;
  /** 右侧行号（新文件；ctx=新行号，add=新增行新行号，rem=空） */
  newNo?: number;
}

/** 统一 diff 视图（write_file 前后对比 / 正文 diff 围栏共用）：行级 LCS + 行号对齐 */
export interface UnifiedDiff {
  lines: UnifiedDiffLine[];
  truncated: boolean;
}

/** diff 展示行数上限（超出按行截断，防大文件把卡片撑爆） */
const DIFF_MAX_ROWS = 300;

/** LCS 矩阵单元预算：超大文件改用线性前缀/后缀裁剪，避免 O(n×m) 内存与卡顿 */
const MAX_DIFF_CELLS = 1_500_000;

/** 行级 LCS：未改动/删除/新增的操作序列（sideBySideDiff 与 countDiffLines 共用） */
function lineOps(original: string, content: string): { t: '=' | 'd' | 'i'; line: string }[] {
  const a = original.split('\n');
  const b = content.split('\n');
  const n = a.length;
  const m = b.length;
  if (n * m > MAX_DIFF_CELLS) {
    // 线性兜底：保留公共前后缀，中间整段替换（大文件 diff 预览足够且不爆内存）。
    let pre = 0;
    while (pre < n && pre < m && a[pre] === b[pre]) pre++;
    let suf = 0;
    while (suf < n - pre && suf < m - pre && a[n - 1 - suf] === b[m - 1 - suf]) suf++;
    const ops: { t: '=' | 'd' | 'i'; line: string }[] = [];
    for (let i = 0; i < pre; i++) ops.push({ t: '=', line: a[i]! });
    for (let i = pre; i < n - suf; i++) ops.push({ t: 'd', line: a[i]! });
    for (let i = pre; i < m - suf; i++) ops.push({ t: 'i', line: b[i]! });
    for (let i = n - suf; i < n; i++) ops.push({ t: '=', line: a[i]! });
    return ops;
  }
  const dp: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  const ops: { t: '=' | 'd' | 'i'; line: string }[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      ops.push({ t: '=', line: a[i] });
      i++;
      j++;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      ops.push({ t: 'd', line: a[i] });
      i++;
    } else {
      ops.push({ t: 'i', line: b[j] });
      j++;
    }
  }
  while (i < n) ops.push({ t: 'd', line: a[i++] });
  while (j < m) ops.push({ t: 'i', line: b[j++] });
  return ops;
}

/**
 * 行级 LCS 增删统计（write_file 收起态摘要：`修改 · +A −D 行`）。
 * 替换 = 1 增 + 1 删；纯新增/删除逐行计入。
 */
export function countDiffLines(original: string, content: string): { add: number; rem: number } {
  let add = 0;
  let rem = 0;
  for (const op of lineOps(original, content)) {
    if (op.t === 'd') rem++;
    else if (op.t === 'i') add++;
  }
  return { add, rem };
}

/**
 * 统一 diff（write_file 修改/新建展示 + 正文 diff 围栏）：行级 LCS 对齐，
 * 输出 Claude Code Edit 风格行序列（行号 + `+`/`-` 标记 + 内容）。
 *
 * 行号：ctx 行左右都是原/新行号（行号相同）；rem 行只有左号；add 行只有右号。
 * 新增文件（original=null）→ 全部 add 行（行号从 1 递增）。
 * 行数超 DIFF_MAX_ROWS 截断（truncated=true）。
 */
export function unifiedDiff(original: string | null, content: string): UnifiedDiff {
  if (original === null) {
    const lines: UnifiedDiffLine[] = String(content ?? '').split('\n').map((t, i) => ({
      kind: 'add',
      text: t,
      newNo: i + 1,
    }));
    return { lines: lines.slice(0, DIFF_MAX_ROWS), truncated: lines.length > DIFF_MAX_ROWS };
  }
  const ops = lineOps(original, content);
  const lines: UnifiedDiffLine[] = [];
  let oldNo = 0;
  let newNo = 0;
  for (const op of ops) {
    if (op.t === '=') {
      oldNo++;
      newNo++;
      lines.push({ kind: 'ctx', text: op.line, oldNo, newNo });
    } else if (op.t === 'd') {
      oldNo++;
      lines.push({ kind: 'rem', text: op.line, oldNo });
    } else {
      newNo++;
      lines.push({ kind: 'add', text: op.line, newNo });
    }
  }
  return { lines: lines.slice(0, DIFF_MAX_ROWS), truncated: lines.length > DIFF_MAX_ROWS };
}

/**
 * 审批用 diff 文本（纯文本，供 Safety.writeDiffSummary 组装进审批 reason，各端原样展示）：
 * 首行统计（`变更统计 · +A −R 行` / `新增文件 · 全文 N 行`），随后最多 maxLines 行
 * unified diff 正文（行号 + 符号 + 内容，无 ANSI，各端按既有 reason 样式渲染）。
 * 无实质变更返回 null（调用方不附加）。超限截断并注记行数。
 */
export function approvalDiffText(
  original: string | null,
  content: string,
  maxLines = 12
): string | null {
  const text = String(content ?? '');
  if (original === null) {
    const rows = text.split('\n');
    const nonEmpty = rows.filter((l) => l !== '');
    if (nonEmpty.length === 0) return null;
    const head = rows.slice(0, maxLines).map((l, i) => `${String(i + 1).padStart(3, ' ')} +  ${l}`);
    if (rows.length > maxLines) head.push(`…（新建文件共 ${rows.length} 行，仅显示前 ${maxLines} 行）`);
    return [`新增文件 · 全文 ${rows.length} 行`, ...head].join('\n');
  }
  const counts = countDiffLines(original, text);
  if (counts.add === 0 && counts.rem === 0) return null;
  const ud = unifiedDiff(original, text);
  const maxNo = ud.lines.reduce((m, l) => Math.max(m, l.oldNo ?? 0, l.newNo ?? 0), 0);
  const digits = Math.max(2, String(maxNo).length);
  const head = ud.lines
    .slice(0, maxLines)
    .map((dl) => formatUnifiedDiffLine(dl, digits));
  if (ud.lines.length > maxLines || ud.truncated) head.push(`…（仅显示前 ${maxLines} 行）`);
  return [`变更统计 · +${counts.add} −${counts.rem} 行`, ...head].join('\n');
}

/**
 * 多行文本逐行挂前缀（审批 reason 这类多行块在行式终端对齐用；纯文本拼接，不碰样式）。
 */
export function prefixLines(text: string, prefix: string): string {
  return String(text ?? '')
    .split('\n')
    .map((l) => `${prefix}${l}`)
    .join('\n');
}

/**
 * 左右对比 diff（write_file 修改展示，兼容旧接口）：LCS 行对齐——未改动行左右同列、
 * 删除行在左、新增行在右，**紧邻的删除+新增块按行配对成「替换」**。
 * 每半列按列宽截断（省略号），行数超 DIFF_MAX_ROWS 截断（truncated=true）。
 */
export function sideBySideDiff(
  original: string,
  content: string,
  widthL: number,
  widthR: number
): { rows: DiffRow[]; truncated: boolean } {
  const col = (text: string, w: number): string => {
    if (text === '') return ' '.repeat(Math.max(1, w));
    const t = truncateToWidth(text, w);
    return `${t}${' '.repeat(Math.max(0, w - visualWidth(t)))}`;
  };
  const rows: DiffRow[] = [];
  const ops = lineOps(original, content);
  let k = 0;
  while (k < ops.length) {
    if (ops[k].t === '=') {
      rows.push({ left: col(ops[k].line, widthL), lk: 'ctx', right: col(ops[k].line, widthR), rk: 'ctx' });
      k++;
      continue;
    }
    // 收集一段连续的删除+新增（直到未改动行/结尾）
    const dels: string[] = [];
    const adds: string[] = [];
    while (k < ops.length && ops[k].t !== '=') {
      (ops[k].t === 'd' ? dels : adds).push(ops[k].line);
      k++;
    }
    // 紧邻删除+新增 → 按行配对成替换（同一行左红右绿）；剩余各自独占一行
    const pairs = Math.min(dels.length, adds.length);
    for (let x = 0; x < pairs; x++) {
      rows.push({ left: col(dels[x], widthL), lk: 'rem', right: col(adds[x], widthR), rk: 'add' });
    }
    for (const l of dels.slice(pairs)) rows.push({ left: col(l, widthL), lk: 'rem', right: col('', widthR), rk: 'ctx' });
    for (const l of adds.slice(pairs)) rows.push({ left: col('', widthL), lk: 'ctx', right: col(l, widthR), rk: 'add' });
  }
  return { rows: rows.slice(0, DIFF_MAX_ROWS), truncated: rows.length > DIFF_MAX_ROWS };
}

/**
 * 把 edit_file 的 oldLines / newLines 转换为 UnifiedDiff（Claude Code Edit 风格统一单列 diff）
 */
export function editToUnifiedDiff(oldLines: string[], newLines: string[]): UnifiedDiff {
  const ops = lineOps(oldLines.join('\n'), newLines.join('\n'));
  const lines: UnifiedDiffLine[] = [];
  let oldNo = 0;
  let newNo = 0;
  for (const op of ops) {
    if (op.t === '=') {
      oldNo++;
      newNo++;
      lines.push({ kind: 'ctx', text: op.line, oldNo, newNo });
    } else if (op.t === 'd') {
      oldNo++;
      lines.push({ kind: 'rem', text: op.line, oldNo });
    } else {
      newNo++;
      lines.push({ kind: 'add', text: op.line, newNo });
    }
  }
  return { lines: lines.slice(0, DIFF_MAX_ROWS), truncated: lines.length > DIFF_MAX_ROWS };
}

/**
 * 格式化单行 unified diff 文本（图 2 样式：行号 gutter + " - " / " + " / "   " + 内容）
 */
export function formatUnifiedDiffLine(
  dl: UnifiedDiffLine,
  digits: number,
  contentW?: number
): string {
  const noStr = dl.kind === 'rem' ? (dl.oldNo != null ? String(dl.oldNo) : '') : (dl.newNo != null ? String(dl.newNo) : dl.oldNo != null ? String(dl.oldNo) : '');
  const padNo = noStr.padStart(digits, ' ');
  const sign = dl.kind === 'add' ? '+ ' : dl.kind === 'rem' ? '- ' : '  ';
  const text = contentW !== undefined ? truncateToWidth(dl.text, contentW) : dl.text;
  return `${padNo} ${sign} ${text}`;
}

export function toolCardLines(card: ToolCardView, contentWidth: number): ToolCardLine[] {
  const inner = cardInnerWidth(contentWidth); // 块内文本区宽度（内容折行宽度）
  const lines: ToolCardLine[] = [];
  const isRead = card.name === 'read_file';
  const isSearch = card.name === 'search_code';
  const isWriteDiff = card.name === 'write_file' && card.diff != null;
  const isEditDiff = card.name === 'edit_file' && card.edit != null;

  // 块式卡片（无边框字符）：顶/底为空白行（撑出垂直边距），内容行补齐到内容宽度
  lines.push({ text: ' '.repeat(Math.max(1, contentWidth)), role: 'top' });

  // 第一行：调用了哪个命令（折行；块内文本区为 inner-1，行总宽保持 contentWidth）
  const spinSuffix = card.status === 'running' ? ` ${card.spinner ?? '⏳'}` : '';
  if (isWriteDiff || isEditDiff) {
    const filePath = isWriteDiff ? card.diff!.path : card.edit!.path;
    const isNew = isWriteDiff && card.diff!.original === null;
    const prefix = isEditDiff ? '← Edit' : isNew ? '← Write' : '← Edit';
    lines.push({
      text: padInner(`  ${prefix} ${truncateToWidth(filePath, Math.max(8, inner - 8 - spinSuffix.length))}${spinSuffix}`, contentWidth),
      role: 'exec',
    });
  } else if (isRead) {
    const paths = card.paths ?? [];
    const head = paths.length > 1 ? `→ Explored — ${paths.length} reads` : card.summary;
    lines.push({ text: padInner(`  ${truncateToWidth(head, Math.max(1, inner - 2))}${spinSuffix}`, contentWidth), role: 'cmd' });
  } else if (isSearch || card.name === 'list_directory' || card.name === 'web_fetch') {
    lines.push({ text: padInner(`  ${truncateToWidth(card.summary, Math.max(1, inner - 2))}${spinSuffix}`, contentWidth), role: 'cmd' });
  } else {
    const segs = wrapText(card.summary, inner - 1 - spinSuffix.length);
    if (segs.length === 0) {
      lines.push({ text: padInner(`  ${card.summary}${spinSuffix}`, contentWidth), role: 'cmd' });
    } else {
      lines.push({ text: padInner(`  ${segs[0]}${spinSuffix}`, contentWidth), role: 'cmd' });
      for (let i = 1; i < segs.length; i++) {
        lines.push({ text: padInner(`  ${segs[i]}`, contentWidth), role: 'cmd' });
      }
    }
  }

  // delegate 运行中不占 liveLines 分支（子代理过程走明细渲染——展开实时可见，
  // 收起只显示命令行 + spinner）；run_command 等其它工具保持原逻辑
  if (card.status === 'running' && card.name !== 'delegate') {
    if (card.liveLines && card.liveLines.length > 0) {
      const maxShow = 3;
      const shown = card.liveLines.slice(-maxShow);
      const hidden = card.liveLines.length - shown.length;
      for (const raw of shown) {
        for (const seg of wrapText(raw, inner - 1)) lines.push({ text: padInner(`  ${seg}`, contentWidth), role: 'out' });
      }
      if (hidden > 0) {
        lines.push({ text: padInner(`  … ${hidden} 行已滚动`, contentWidth), role: 'out' });
      }
    }
  } else if (isRead) {
    if (card.expanded) {
      const paths = card.paths ?? [];
      if (paths.length > 1) {
        for (const p of paths) {
          lines.push({ text: padInner(`  ⤷ ${truncateToWidth(p, Math.max(1, inner - 4))}`, contentWidth), role: 'out' });
        }
      }
      const out = card.output.filter((l) => !isExitCodeZeroLine(l));
      for (const raw of out.length ? out : ['（无输出）']) {
        for (const seg of wrapText(raw, inner - 1)) lines.push({ text: padInner(`  ${seg}`, contentWidth), role: 'out' });
      }
    }
  } else if (isWriteDiff || isEditDiff) {
    // write_file / edit_file 统一走 Claude Code Edit 风格统一 diff（图 2 样式：扁平单层，无分割线/提示）
    const isNew = isWriteDiff && card.diff!.original === null;
    const diffData = isWriteDiff
      ? unifiedDiff(card.diff!.original, card.diff!.content)
      : editToUnifiedDiff(card.edit!.oldLines, card.edit!.newLines);

    if (!card.expanded) {
      if (isNew) {
        const rows = card.diff!.content.split('\n').length;
        lines.push({ text: padInner(`  ✓ 新增文件 · 全文 ${rows} 行`, contentWidth), role: 'exec' });
      } else if (isWriteDiff) {
        const stats = countDiffLines(card.diff!.original!, card.diff!.content);
        lines.push({ text: padInner(`  ✓ 修改 · +${stats.add} −${stats.rem} 行`, contentWidth), role: 'exec' });
      } else {
        const addCount = card.edit!.newLines.length;
        const remCount = card.edit!.oldLines.length;
        lines.push({ text: padInner(`  ✓ 修改 · +${addCount} −${remCount} 行`, contentWidth), role: 'exec' });
      }
    } else {
      const maxNo = diffData.lines.reduce((m, l) => Math.max(m, l.oldNo ?? 0, l.newNo ?? 0), 0);
      const digits = Math.max(3, String(maxNo).length);
      for (const dl of diffData.lines) {
        const contentW = Math.max(4, inner - 1 - (digits + 5));
        const formatted = formatUnifiedDiffLine(dl, digits, contentW);
        lines.push({ text: padInner(`  ${formatted}`, contentWidth), role: 'diff', diffRole: dl.kind });
      }
      if (diffData.truncated) {
        lines.push({ text: padInner(`  … diff 超长，仅展示前 ${DIFF_MAX_ROWS} 行`, contentWidth), role: 'out' });
      }
    }
  } else if (card.name === 'delegate' && card.expanded) {
    // delegate 子代理展开：**子代理执行全过程**（1.0 可视化）——
    // 分隔线 + 明细（思考 think / 工具 tool / 结果 result 三类条目按到达顺序）+ 省略提示。
    // 收起态只显示命令行 + 结果行（结果比命令重要）；展开后能看到子代理内部每一步。
    lines.push({ text: padInner(`  ${'─'.repeat(Math.max(1, inner - 2))}`, contentWidth), role: 'sep' });
    const det = card.subagentDetail;
    const items = det?.items ?? [];
    const dropped = det?.dropped ?? 0;
    const stopped = det?.stopped === true;
    if (!det || items.length === 0) {
      // 运行中尚无明细（委托刚建立）：只给操作提示；停止行在下方统一渲染
      if (!card.canStop) {
        lines.push({ text: padInner('  （子代理过程明细暂不可用——运行结束后重试）', contentWidth), role: 'out' });
      }
    } else {
      // 展开显示条数上限：明细可能很长（每步思考 + 工具），超过只保留最近片段
      const MAX_SHOW = 36;
      const from = Math.max(0, items.length - MAX_SHOW);
      const hidden = items.length - from;
      if (hidden > 0 || dropped > 0) {
        const extra = dropped > 0 ? `（含更早 ${dropped} 条已截断）` : '';
        lines.push({ text: padInner(`  … 更早 ${hidden} 条已省略${extra}`, contentWidth), role: 'out' });
      }
      for (let i = from; i < items.length; i++) {
        const it = items[i]!;
        if (it.kind === 'think') {
          // 思考增量：折叠成单行块（dim 前缀）；长思考截断到可视宽度并折行
          for (const seg of wrapText(`💭 ${it.text}`, Math.max(8, inner - 3))) {
            lines.push({ text: padInner(`  ${seg}`, contentWidth), role: 'out' });
          }
        } else if (it.kind === 'tool') {
          // 工具调用：accent 风格摘要（与主循环工具 cmd 行同构）
          for (const seg of wrapText(`→ ${it.text}`, Math.max(8, inner - 3))) {
            lines.push({ text: padInner(`  ${seg}`, contentWidth), role: 'cmd' });
          }
        } else {
          // 工具结果：✓/✗ + 输出预览首行
          const ok = it.ok !== false;
          const head = it.text.split('\n').find((l) => l.trim()) ?? '（无输出）';
          const prefix = ok ? '✓' : '✗';
          lines.push({ text: padInner(`  ${prefix} ${truncateToWidth(head, Math.max(8, inner - 5))}`, contentWidth), role: 'out' });
        }
      }
    }
    // 停止/已停止行：独立于明细区——运行中可停止（canStop）显示 `⏹ 停止`，
    // 已停止显示 `⏹ 已停止`（两者都贴明细底部）
    if (stopped) {
      lines.push({ text: padInner('  ⏹ 已停止', contentWidth), role: 'exec' });
    } else if (card.canStop) {
      lines.push({ text: padInner('  ⏹ 停止', contentWidth), role: 'stop' });
    }
    lines.push({ text: padInner('  ▾ 点击收起', contentWidth), role: 'hint' });
  } else if (card.expanded) {
    lines.push({ text: padInner(`  ${'─'.repeat(Math.max(1, inner - 2))}`, contentWidth), role: 'sep' });
    const out = card.output.filter((l) => !isExitCodeZeroLine(l));
    const shown = out.length ? out : ['（无输出）'];
    for (const raw of shown) {
      for (const seg of wrapText(raw, inner - 1)) lines.push({ text: padInner(`  ${seg}`, contentWidth), role: 'out' });
    }
    lines.push({ text: padInner('  ▾ 点击收起', contentWidth), role: 'hint' });
  }
  // 收起态（其余工具默认）：**只显示完整的执行命令**——执行结果/输出等点击展开才显示
  // （用户要求「执行命令默认只显示完整的执行命令」），且**不提示可以点击展开**。
  // 例外：write_file 带 diff 按 opencode 风格显示变更统计（上方 isWriteDiff 分支已加 `✓ 修改 · +A −D 行`）；
  // delegate 子代理按结果比命令重要（下方追加 `✓ N 步 · 结果首行`）。
  if (card.name === 'delegate' && card.subagent && card.status !== 'running') {
    const sa = card.subagent;
    const first = sa.summary ? ` · ${truncateToWidth(sa.summary, Math.max(8, inner - 16))}` : '';
    lines.push({
      text: padInner(` ${sa.ok ? '✓' : '✗'} 子代理 ${sa.name} · ${sa.steps} 步${first}`, contentWidth),
      role: 'exec',
    });
  }

  lines.push({ text: ' '.repeat(Math.max(1, contentWidth)), role: 'bottom' });
  return lines;
}

/** 按显示宽度截断（省略号结尾；**未超宽时原样返回不加省略号**——旧实现无条件拼 `…`，
 *  新调用点 cardContentLine 无条件调用时短文本也被追加省略号（用户实测面板行全带 `…`）） */
export function truncateToWidth(text: string, width: number): string {
  if (width <= 0) return '';
  if (visualWidth(text) <= width) return text;
  if (width === 1) return '…';
  let cols = 0;
  let i = 0;
  for (; i < text.length; i++) {
    const w = charWidth(text[i]);
    if (cols + w > width - 1) break;
    cols += w;
  }
  if (i === text.length) return text; // 未超宽：原样返回
  while (i > 0 && i < text.length) {
    const code = text.charCodeAt(i);
    if (code >= 0xdc00 && code <= 0xdfff) i--;
    else break;
  }
  return `${text.slice(0, i)}…`;
}
