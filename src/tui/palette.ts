/**
 * TUI 全局命令面板（Ctrl+P，对标 OpenCode TUI / Codex 命令面板）的纯状态机。
 *
 * 设计边界：
 *   · 本模块不依赖 OpenTUI / render / commands，便于单测与复用；
 *   · 全部命令条目由 commands.ts 从 TUI_COMMANDS 派生后注入（单一事实源），
 *     避免 palette ↔ commands 循环依赖；
 *   · 面板打开期间所有按键由 handlePaletteKey 消费，主输入框草稿完全不动。
 */

/** 命令面板分组（与 commands.ts CommandGroupId 结构一致；避免反向 import） */
export type PaletteGroupId = 'session' | 'model' | 'agent' | 'system';

/** 从 TUI_COMMANDS 派生的一条面板条目 */
export interface PaletteEntry {
  /** 命令名（不含前导 /） */
  name: string;
  /** 实际分发的斜杠命令（含前导 /） */
  command: string;
  /** 中文描述（始终可搜索） */
  description: string;
  /** 英文描述（界面语言 en 时展示，同时也参与搜索） */
  descriptionEn?: string;
  /** 命令别名（不含前导 /；搜索时与 name 同权） */
  aliases: readonly string[];
  /** 展示用分组标识 */
  group: PaletteGroupId;
}

/** 命令面板可变状态（挂在 TuiState.palette 上） */
export interface TuiPalette {
  /** 打开面板时的完整条目快照（来自 TUI_COMMANDS，稳定分组顺序） */
  entries: readonly PaletteEntry[];
  /** 当前查询对应的过滤 + 相关性排序结果（渲染与鼠标命中直接读取） */
  results: PaletteEntry[];
  /** 搜索框文本（不含前导 / 也可匹配，查询时统一归一化） */
  query: string;
  /** 当前高亮项在 results 中的下标 */
  selectedIndex: number;
  /** 当前可见窗口首项在 results 中的下标 */
  scrollTop: number;
  /** 最近一次渲染算出的可见结果行数（0 = 尚未渲染，翻页回退默认页大小） */
  window: number;
}

/** 按键结构子集（兼容 OpenTUI KeyEvent 与测试假按键） */
export interface PaletteKey {
  name?: string;
  sequence?: string;
  ctrl?: boolean;
  meta?: boolean;
  shift?: boolean;
  super?: boolean;
  option?: boolean;
}

/** handlePaletteKey 的纯动作结果；consumed 恒为 true（面板打开期间不向主输入框放行） */
export type PaletteKeyAction =
  | { kind: 'noop'; consumed: true }
  | { kind: 'update'; consumed: true }
  | { kind: 'close'; consumed: true }
  | { kind: 'select'; entry: PaletteEntry; consumed: true };

/** 未渲染过的面板分页步长 */
const DEFAULT_PAGE_SIZE = 8;

/** 是否为 Ctrl+P（支持 OpenTUI 的 name='p' 与原始 \x10 两种形态） */
export function isPaletteToggleKey(key: PaletteKey): boolean {
  if (!key.ctrl || key.meta || key.super || key.option) return false;
  return key.name === 'p' || (!key.name && key.sequence === '\x10');
}

/** 搜索归一化：NFKC + 小写（全角字母/大小写都能匹配） */
function normalize(text: string): string {
  return text.normalize('NFKC').toLowerCase();
}

/** 去除前导斜杠后的命令/别名文本 */
function stripSlash(text: string): string {
  return text.replace(/^\/+/, '');
}

/**
 * 模糊子序列匹配：needle 的码点须按顺序出现在 haystack 中。
 * 返回跨度内多余字符数（越小越紧凑），不匹配返回 null。
 */
function fuzzySubsequenceGaps(needle: string, haystack: string): number | null {
  const n = [...needle];
  if (n.length === 0) return 0;
  const h = [...haystack];
  if (n.length > h.length) return null;
  let hi = 0;
  let first = -1;
  for (const ch of n) {
    while (hi < h.length && h[hi] !== ch) hi++;
    if (hi >= h.length) return null;
    if (first < 0) first = hi;
    hi++;
  }
  return hi - first - n.length;
}

interface FieldWeights {
  exact: number;
  prefix: number;
  substring: number;
  fuzzy: number;
}

/**
 * 单字段匹配评分（越低越相关）：
 * 精确 > 前缀 > 子串 > 模糊子序列；同级按位置/长度差/跨度做细分。
 */
function scoreField(value: string, query: string, w: FieldWeights): number | null {
  if (!value || !query) return null;
  if (value === query) return w.exact;
  if (value.startsWith(query)) return w.prefix + Math.min(20, value.length - query.length);
  const idx = value.indexOf(query);
  if (idx >= 0) {
    return w.substring + Math.min(20, idx) * 2 + Math.min(20, value.length - query.length);
  }
  const gaps = fuzzySubsequenceGaps(query, value);
  if (gaps !== null) return w.fuzzy + Math.min(40, gaps * 2);
  return null;
}

const NAME_WEIGHT: FieldWeights = { exact: 0, prefix: 10, substring: 30, fuzzy: 70 };
const ALIAS_WEIGHT: FieldWeights = { exact: 6, prefix: 16, substring: 38, fuzzy: 80 };
const DESC_WEIGHT: FieldWeights = { exact: 44, prefix: 46, substring: 50, fuzzy: 100 };

/** 计算单 token 对一条命令的最佳匹配分；完全无匹配返回 null */
function scoreToken(entry: PaletteEntry, token: string): number | null {
  const q = stripSlash(token);
  if (!q) return 0;
  const name = normalize(stripSlash(entry.name));
  const aliases = entry.aliases.map((a) => normalize(stripSlash(a)));
  const descriptions = [entry.description, entry.descriptionEn ?? '']
    .filter((d) => d.length > 0)
    .map(normalize);

  let best: number | null = null;
  const consider = (score: number | null): void => {
    if (score === null) return;
    if (best === null || score < best) best = score;
  };

  consider(scoreField(name, q, NAME_WEIGHT));
  for (const alias of aliases) consider(scoreField(alias, q, ALIAS_WEIGHT));
  for (const desc of descriptions) consider(scoreField(desc, q, DESC_WEIGHT));
  return best;
}

/**
 * 过滤 + 相关性排序（纯函数，不修改入参）：
 *   · 空查询 / 仅空白或仅斜杠 → 原顺序返回全部（commands.ts 已按分组稳定排序）；
 *   · 非空查询 → 支持名称、别名、中英文描述的子串与模糊子序列匹配，
 *     多 token 采用 AND 语义；
 *   · 同分保持输入顺序（稳定排序），默认分组顺序不会被查询打散时任意抖动。
 */
export function filterPaletteEntries(entries: readonly PaletteEntry[], query: string): PaletteEntry[] {
  const normalized = normalize(query).trim();
  if (!normalized || stripSlash(normalized).trim() === '') return entries.slice();
  const tokens = normalized
    .split(/\s+/)
    .map((token) => stripSlash(token))
    .filter(Boolean);
  if (tokens.length === 0) return entries.slice();

  const scored: { entry: PaletteEntry; score: number; index: number }[] = [];
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i]!;
    let total = 0;
    let matched = true;
    for (const token of tokens) {
      const score = scoreToken(entry, token);
      if (score === null) {
        matched = false;
        break;
      }
      total += score;
    }
    if (matched) scored.push({ entry, score: total, index: i });
  }
  scored.sort((a, b) => a.score - b.score || a.index - b.index);
  return scored.map((item) => item.entry);
}

/** 创建命令面板初始状态（空查询、选中第一项；entries 拷贝防止外部数组变化） */
export function createPalette(entries: readonly PaletteEntry[]): TuiPalette {
  const snapshot = [...entries];
  return {
    entries: snapshot,
    results: snapshot.slice(),
    query: '',
    selectedIndex: 0,
    scrollTop: 0,
    window: 0,
  };
}

/** 替换查询并重置选中/滚动；结果立即按相关性重算 */
export function setPaletteQuery(palette: TuiPalette, query: string): void {
  palette.query = query;
  palette.results = filterPaletteEntries(palette.entries, query);
  palette.selectedIndex = 0;
  palette.scrollTop = 0;
}

/** 追加文本（可打印字符 / 粘贴的多字符一次进入查询） */
export function appendPaletteQuery(palette: TuiPalette, text: string): void {
  if (!text) return;
  setPaletteQuery(palette, palette.query + text);
}

/** 退格：按 Unicode 码点删除最后一个字符（CJK/emoji 不会删半个代理对） */
export function backspacePaletteQuery(palette: TuiPalette): void {
  if (!palette.query) return;
  const chars = [...palette.query];
  chars.pop();
  setPaletteQuery(palette, chars.join(''));
}

/** 清空查询（Ctrl+U）；空查询时保持当前选中项不变 */
export function clearPaletteQuery(palette: TuiPalette): void {
  if (palette.query !== '') setPaletteQuery(palette, '');
}

/** 收敛 selectedIndex / scrollTop，并保证选中项落在可见窗口内；返回结果数 */
export function clampPaletteSelection(palette: TuiPalette): number {
  const count = palette.results.length;
  if (count === 0) {
    palette.selectedIndex = 0;
    palette.scrollTop = 0;
    return 0;
  }
  palette.selectedIndex = Math.max(0, Math.min(palette.selectedIndex, count - 1));
  const win = palette.window > 0 ? Math.min(palette.window, count) : count;
  const maxTop = Math.max(0, count - win);
  let top = Math.max(0, Math.min(palette.scrollTop, maxTop));
  if (palette.selectedIndex < top) top = palette.selectedIndex;
  else if (palette.selectedIndex >= top + win) top = palette.selectedIndex - win + 1;
  palette.scrollTop = Math.max(0, Math.min(top, maxTop));
  return count;
}

/** 移动选择；默认首尾循环（键盘 ↑/↓），鼠标滚轮传 wrap=false 夹在边界 */
export function movePaletteSelection(
  palette: TuiPalette,
  delta: number,
  opts?: { wrap?: boolean },
): void {
  const count = clampPaletteSelection(palette);
  if (count === 0 || delta === 0) return;
  const wrap = opts?.wrap !== false;
  let next = palette.selectedIndex + delta;
  if (wrap) next = ((next % count) + count) % count;
  else next = Math.max(0, Math.min(count - 1, next));
  palette.selectedIndex = next;
  if (palette.window > 0) clampPaletteSelection(palette);
}

/** 翻页（PgUp/PgDn）：按最近一次渲染的可见结果数移动，边界不循环 */
export function pagePaletteSelection(palette: TuiPalette, direction: -1 | 1): void {
  const step = Math.max(1, palette.window > 0 ? palette.window : DEFAULT_PAGE_SIZE);
  movePaletteSelection(palette, direction * step, { wrap: false });
}

/**
 * 面板打开时的完整按键状态机：
 *   · Esc / Ctrl+P → close
 *   · Enter → 有结果时 select，空结果保持打开并 noop
 *   · ↑/↓ → 循环移动；PgUp/PgDn → 按页移动；Home/End → 首尾
 *   · Backspace/Delete → 删除末码点；Ctrl+U → 清空查询
 *   · 可打印字符（含粘贴）→ 追加查询；其余控制键全部 noop 消费
 *
 * 调用方在调用后必须 preventDefault（面板拥有输入权，主输入框绝不参与）。
 */
export function handlePaletteKey(palette: TuiPalette, key: PaletteKey): PaletteKeyAction {
  const name = key.name ?? '';
  if (isPaletteToggleKey(key) || name === 'escape' || name === 'esc') {
    return { kind: 'close', consumed: true };
  }
  if (key.ctrl && !key.meta && !key.super && !key.option && name === 'u') {
    clearPaletteQuery(palette);
    return { kind: 'update', consumed: true };
  }
  if (name === 'return' || name === 'kpenter' || name === 'linefeed') {
    const count = clampPaletteSelection(palette);
    if (count === 0) return { kind: 'noop', consumed: true };
    const entry = palette.results[palette.selectedIndex];
    return entry ? { kind: 'select', entry, consumed: true } : { kind: 'noop', consumed: true };
  }
  if (name === 'up' || name === 'down') {
    movePaletteSelection(palette, name === 'up' ? -1 : 1, { wrap: true });
    return { kind: 'update', consumed: true };
  }
  if (name === 'pageup' || name === 'pagedown') {
    pagePaletteSelection(palette, name === 'pageup' ? -1 : 1);
    return { kind: 'update', consumed: true };
  }
  if (name === 'home' || name === 'end') {
    const count = clampPaletteSelection(palette);
    if (count > 0) {
      palette.selectedIndex = name === 'home' ? 0 : count - 1;
      clampPaletteSelection(palette);
    }
    return { kind: 'update', consumed: true };
  }
  if (name === 'backspace' || name === 'delete') {
    backspacePaletteQuery(palette);
    return { kind: 'update', consumed: true };
  }

  // 可打印字符 / bracketed paste：带 Ctrl/Meta/Super/Option 的组合键不作为查询文本。
  const modified = !!(key.ctrl || key.meta || key.super || key.option);
  if (!modified) {
    const seq = key.sequence ?? '';
    if (seq.length > 0 && !/[\u0000-\u001f\u007f-\u009f]/u.test(seq)) {
      appendPaletteQuery(palette, seq);
      return { kind: 'update', consumed: true };
    }
    if (name === 'space') {
      appendPaletteQuery(palette, ' ');
      return { kind: 'update', consumed: true };
    }
  }

  // 其余控制键（左右方向、Tab、未识别 Ctrl 组合等）同样消费但不改动状态。
  return { kind: 'noop', consumed: true };
}
