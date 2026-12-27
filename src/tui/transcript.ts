/**
 * TUI 转录工具（OpenCode `routes/session/find.ts` / `find-view.tsx` 与 Codex
 * `markdown_copy.rs` / `select_transcript` / `toggle_raw_output` 对等）：
 * - 全文查找：仅搜索用户消息与助手正文（不含思考/工具输出），大小写不敏感，
 *   返回行号 + 字符区间；Enter/Down 下一个、Shift+Enter/Up 上一个、Esc 关闭；
 * - 键盘选区：按逻辑行选择转录文本（↑↓/j/k 移动、PgUp/PgDn 翻页、y 语义复制
 *   Markdown、h 复制 HTML、Esc 取消）；
 * - 语义复制：保留 Markdown 源码结构；HTML 输出转义后的语义标签；
 * - 原始输出模式：渲染层关闭 Markdown 样式，直接展示 Markdown 源文本。
 */
import type { TuiKey } from './render.js';
import type { TuiKbSelectState as KbSelectState, TuiLine, TuiState } from './state.js';
import { t, tf } from './i18n.js';

export interface FindMatch {
  /** state.lines 下标 */
  lineIndex: number;
  kind: TuiLine['kind'];
  /** 字符区间（基于 logical line text） */
  start: number;
  end: number;
  /** 该行内第几个匹配（0-based） */
  occurrence: number;
}

/** OpenCode `findParts`：只搜索用户消息与助手正文（排除 reasoning / 工具输出） */
export function findSearchableLines(lines: readonly TuiLine[]): { lineIndex: number; text: string; kind: TuiLine['kind'] }[] {
  const out: { lineIndex: number; text: string; kind: TuiLine['kind'] }[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (line.kind !== 'user' && line.kind !== 'answer') continue;
    if (!line.text) continue;
    out.push({ lineIndex: i, text: line.text, kind: line.kind });
  }
  return out;
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** 非重叠、大小写不敏感匹配（查询两端空白忽略；空查询无匹配） */
export function findTranscriptMatches(lines: readonly TuiLine[], query: string): FindMatch[] {
  const q = query.trim();
  if (!q) return [];
  let re: RegExp;
  try {
    re = new RegExp(escapeRegExp(q), 'giu');
  } catch {
    return [];
  }
  const matches: FindMatch[] = [];
  for (const part of findSearchableLines(lines)) {
    re.lastIndex = 0;
    let m: RegExpExecArray | null;
    let occurrence = 0;
    while ((m = re.exec(part.text)) !== null) {
      const start = m.index;
      const end = start + m[0].length;
      matches.push({ lineIndex: part.lineIndex, kind: part.kind, start, end, occurrence: occurrence++ });
      if (m[0].length === 0) re.lastIndex++;
    }
  }
  return matches;
}

/** 当前匹配下标（clamp；无匹配返回 -1） */
export function currentFindIndex(state: Pick<TuiState, 'find'>, count: number): number {
  if (!state.find || count <= 0) return -1;
  return Math.max(0, Math.min(state.find.index, count - 1));
}

export function currentFindMatch(lines: readonly TuiLine[], state: Pick<TuiState, 'find'>): FindMatch | null {
  if (!state.find) return null;
  const matches = findTranscriptMatches(lines, state.find.query);
  const idx = currentFindIndex(state, matches.length);
  return idx >= 0 ? matches[idx]! : null;
}

/** 移动当前匹配（delta=+1 下一个 / -1 上一个，循环）；设置滚动目标行 */
export function moveFindMatch(state: Pick<TuiState, 'find' | 'lines'>, delta: 1 | -1): FindMatch | null {
  if (!state.find) return null;
  const matches = findTranscriptMatches(state.lines, state.find.query);
  if (matches.length === 0) {
    state.find.index = -1;
    state.find.scrollLine = null;
    return null;
  }
  let idx = state.find.index;
  if (idx < 0 || idx >= matches.length) idx = delta > 0 ? 0 : matches.length - 1;
  else idx = (idx + delta + matches.length) % matches.length;
  state.find.index = idx;
  state.find.scrollLine = matches[idx]!.lineIndex;
  return matches[idx]!;
}

/** 打开 Find（OpenCode `session.find`）：清空查询并进入增量查找态 */
export function openFindState(state: TuiState): void {
  state.find = { query: '', index: -1, scrollLine: null };
}

/**
 * Find 模式按键（纯函数；返回 true = 按键已消费）。全部按键在 Find 打开期间消费，
 * 主输入框草稿不受影响（OpenCode 用 FindBar 替换 prompt 的同语义）。
 */
export function handleFindKey(key: TuiKey, state: TuiState): boolean {
  if (!state.find) return false;
  const name = (key.name || '').toLowerCase();
  if (name === 'escape' || name === 'esc' || (key.ctrl && name === 'c')) {
    state.find = null;
    return true;
  }
  if (name === 'return' || name === 'kpenter' || name === 'linefeed') {
    moveFindMatch(state, key.shift ? -1 : 1);
    return true;
  }
  if (name === 'down') { moveFindMatch(state, 1); return true; }
  if (name === 'up') { moveFindMatch(state, -1); return true; }
  if (name === 'backspace' || name === 'delete') {
    state.find.query = Array.from(state.find.query).slice(0, -1).join('');
    state.find.index = -1;
    state.find.scrollLine = null;
    const matches = findTranscriptMatches(state.lines, state.find.query);
    if (matches.length) moveFindMatch(state, 1);
    return true;
  }
  if (key.ctrl && name === 'u') {
    state.find.query = '';
    state.find.index = -1;
    state.find.scrollLine = null;
    return true;
  }
  // 可打印字符（含中文/emoji；忽略带修饰键的组合）
  if (!key.ctrl && !key.meta && !key.option && !key.super) {
    const seq = key.sequence || '';
    const ch = seq && seq.length <= 4 && [...seq].length === 1 && seq >= ' ' ? seq : name.length === 1 && name >= ' ' ? name : name === 'space' ? ' ' : '';
    if (ch) {
      state.find.query += ch;
      state.find.index = -1;
      state.find.scrollLine = null;
      const matches = findTranscriptMatches(state.lines, state.find.query);
      if (matches.length) moveFindMatch(state, 1);
    }
  }
  return true;
}

/** FindBar 文本（渲染到状态行；OpenCode FindBar 同信息：查询 / Find · i of N · 按键提示） */
export function findBarText(state: TuiState): string {
  const find = state.find;
  if (!find) return '';
  const matches = findTranscriptMatches(state.lines, find.query);
  const idx = currentFindIndex(state, matches.length);
  const lang = state.language;
  const counter = !find.query.trim()
    ? ''
    : matches.length > 0
      ? tf(lang, 'find.count', { i: idx + 1, n: matches.length })
      : t(lang, 'find.noMatches');
  return tf(lang, 'find.bar', {
    query: find.query || t(lang, 'find.placeholder'),
    counter: counter ? ` · ${counter}` : '',
    hint: t(lang, 'find.hint'),
  });
}

/* ------------------------------------------------------------------ 键盘选区 */

/** 可被选区覆盖的所有逻辑行（含工具卡摘要行，便于整段复制） */
export function lineSemanticText(line: TuiLine): string {
  if (line.kind === 'tool' && line.card) {
    return line.card.summary || line.card.name;
  }
  return line.text;
}

export function enterSelectState(state: Pick<TuiState, 'lines' | 'kbSelect'>): boolean {
  if (state.lines.length === 0) {
    state.kbSelect = null;
    return false;
  }
  const last = state.lines.length - 1;
  state.kbSelect = { anchor: last, focus: last, scrollLine: last };
  return true;
}

export function selectionLineRange(sel: KbSelectState): { start: number; end: number } {
  return { start: Math.min(sel.anchor, sel.focus), end: Math.max(sel.anchor, sel.focus) };
}

export function moveSelectFocus(state: Pick<TuiState, 'lines' | 'kbSelect'>, delta: number): void {
  if (!state.kbSelect || state.lines.length === 0) return;
  const next = Math.max(0, Math.min(state.lines.length - 1, state.kbSelect.focus + delta));
  state.kbSelect.focus = next;
  state.kbSelect.scrollLine = next;
}

export function selectionBarText(state: Pick<TuiState, 'kbSelect' | 'language' | 'lines'>): string {
  if (!state.kbSelect) return '';
  const { start, end } = selectionLineRange(state.kbSelect);
  return tf(state.language, 'select.bar', {
    from: start + 1,
    to: end + 1,
    total: state.lines.length,
    hint: t(state.language, 'select.hint'),
  });
}

/** 从选区提取 Markdown 语义文本（answer 保留源 Markdown；工具行取摘要） */
export function selectionMarkdown(state: Pick<TuiState, 'lines' | 'kbSelect'>): string {
  if (!state.kbSelect) return '';
  const { start, end } = selectionLineRange(state.kbSelect);
  const out: string[] = [];
  for (let i = start; i <= end && i < state.lines.length; i++) {
    const line = state.lines[i];
    if (!line) continue;
    if (line.kind === 'tokens') continue;
    out.push(lineSemanticText(line));
  }
  return out.join('\n').trim();
}

function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function inlineMarkdownToHtml(text: string): string {
  // 先切出行内代码，避免代码里的 * / _ 被当成强调
  const parts = text.split(/(`[^`]+`)/g);
  return parts.map((part) => {
    if (part.startsWith('`') && part.endsWith('`') && part.length >= 2) {
      return `<code>${escapeHtml(part.slice(1, -1))}</code>`;
    }
    let s = escapeHtml(part);
    s = s.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
    s = s.replace(/(^|[\s(])\*([^*]+)\*/g, '$1<em>$2</em>');
    s = s.replace(/~~([^~]+)~~/g, '<del>$1</del>');
    s = s.replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, '<a href="$2">$1</a>');
    return s;
  }).join('');
}

/** 轻量 Markdown → HTML（块级：标题/围栏代码/引用/无序列表/有序列表/段落；行内：粗体/斜体/删除线/代码/链接） */
export function markdownToHtml(markdown: string): string {
  const lines = markdown.split('\n');
  const out: string[] = [];
  let i = 0;
  let paragraph: string[] = [];
  const flushParagraph = (): void => {
    if (paragraph.length === 0) return;
    out.push(`<p>${inlineMarkdownToHtml(paragraph.join(' '))}</p>`);
    paragraph = [];
  };
  while (i < lines.length) {
    const line = lines[i]!;
    const fence = /^(`{3,}|~{3,})\s*(\S*)/.exec(line);
    if (fence) {
      flushParagraph();
      const marker = fence[1]!;
      const lang = fence[2] ?? '';
      i++;
      const code: string[] = [];
      while (i < lines.length && !new RegExp(`^${escapeRegExp(marker[0]!)}${marker.length === 3 ? '' : `{${marker.length}}`}`).test(lines[i]!)) {
        code.push(lines[i]!);
        i++;
      }
      if (i < lines.length) i++;
      out.push(`<pre><code${lang ? ` class="language-${escapeHtml(lang)}"` : ''}>${escapeHtml(code.join('\n'))}</code></pre>`);
      continue;
    }
    const heading = /^(#{1,6})\s+(.*)$/.exec(line);
    if (heading) {
      flushParagraph();
      const level = heading[1]!.length;
      out.push(`<h${level}>${inlineMarkdownToHtml(heading[2]!)}</h${level}>`);
      i++;
      continue;
    }
    if (/^\s*>\s?/.test(line)) {
      flushParagraph();
      const quote: string[] = [];
      while (i < lines.length && /^\s*>\s?/.test(lines[i]!)) {
        quote.push(lines[i]!.replace(/^\s*>\s?/, ''));
        i++;
      }
      out.push(`<blockquote><p>${inlineMarkdownToHtml(quote.join(' '))}</p></blockquote>`);
      continue;
    }
    if (/^\s*[-*+]\s+/.test(line)) {
      flushParagraph();
      const items: string[] = [];
      while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i]!)) {
        items.push(lines[i]!.replace(/^\s*[-*+]\s+/, ''));
        i++;
      }
      out.push(`<ul>${items.map((it) => `<li>${inlineMarkdownToHtml(it)}</li>`).join('')}</ul>`);
      continue;
    }
    if (/^\s*\d+\.\s+/.test(line)) {
      flushParagraph();
      const items: string[] = [];
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i]!)) {
        items.push(lines[i]!.replace(/^\s*\d+\.\s+/, ''));
        i++;
      }
      out.push(`<ol>${items.map((it) => `<li>${inlineMarkdownToHtml(it)}</li>`).join('')}</ol>`);
      continue;
    }
    if (line.trim() === '') {
      flushParagraph();
      i++;
      continue;
    }
    paragraph.push(line.trim());
    i++;
  }
  flushParagraph();
  return out.join('\n');
}

/** 提取选区 HTML 语义文本（answer 走 Markdown→HTML，其它行按段落转义） */
export function selectionHtml(state: Pick<TuiState, 'lines' | 'kbSelect'>): string {
  if (!state.kbSelect) return '';
  const { start, end } = selectionLineRange(state.kbSelect);
  const blocks: string[] = [];
  let bufferedKind: TuiLine['kind'] | null = null;
  let buffer: string[] = [];
  const flush = (): void => {
    if (buffer.length === 0) return;
    const text = buffer.join('\n');
    if (bufferedKind === 'answer') blocks.push(markdownToHtml(text));
    else blocks.push(`<p>${escapeHtml(text)}</p>`);
    buffer = [];
    bufferedKind = null;
  };
  for (let i = start; i <= end && i < state.lines.length; i++) {
    const line = state.lines[i];
    if (!line || line.kind === 'tokens') continue;
    const text = lineSemanticText(line);
    if (bufferedKind !== null && line.kind !== bufferedKind) flush();
    bufferedKind = line.kind;
    buffer.push(text);
  }
  flush();
  return blocks.join('\n');
}

/** 选区复制（format=markdown|html）；返回 {text, lines} */
export function copySelection(state: Pick<TuiState, 'lines' | 'kbSelect'>, format: 'markdown' | 'html'): { text: string; lines: number } {
  if (!state.kbSelect) return { text: '', lines: 0 };
  const { start, end } = selectionLineRange(state.kbSelect);
  const text = format === 'html' ? selectionHtml(state) : selectionMarkdown(state);
  return { text, lines: end - start + 1 };
}
