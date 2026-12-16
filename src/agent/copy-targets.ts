/**
 * Markdown 回复的复制目标提取（纯函数，无 UI/IO）。
 *
 * 对齐 Codex `/copy` picker：整条回复、fenced code blocks、blockquotes 都可以作为
 * 独立剪贴板目标，按源码顺序排列并完整保留原文（含缩进、空行、CRLF 与 Unicode）。
 */

export type CopyTargetKind = 'reply' | 'code' | 'quote';

export interface CopyTarget {
  /** 同一回复内稳定标识：`reply` / `code-1` / `quote-1` … */
  id: string;
  kind: CopyTargetKind;
  /** 整条回复为 0；代码块/引用按各自类型从 1 递增。 */
  index: number;
  /** fenced block info string 的首 token（仅代码块，缺省省略）。 */
  language?: string;
  /** 选择器/列表用短标签，例如 `整条回复`、`typescript 代码 1`、`引用 1`。 */
  label: string;
  /** 写入剪贴板的精确文本。 */
  text: string;
  /** Unicode 码点字符数（emoji 不按 UTF-16 代理对重复计数）。 */
  chars: number;
}

export interface ExtractCopyTargetsOptions {
  /**
   * 是否把整条回复作为第一个目标（默认 true）。
   * 只需要代码块/引用时传 false。
   */
  includeReply?: boolean;
}

interface SourceLine {
  text: string;
  eol: string;
}

interface FenceOpen {
  char: '`' | '~';
  length: number;
  language?: string;
}

interface ExtractionState {
  targets: CopyTarget[];
  codeCount: number;
  quoteCount: number;
}

/** 统计 Unicode 码点字符数，不拆开 emoji / 代理对。 */
export function copyCharCount(text: string): number {
  return Array.from(text).length;
}

/** 短标签：整条回复 / `<语言> 代码 N` 或 `代码块 N` / `引用 N`。 */
export function copyTargetLabel(target: Pick<CopyTarget, 'kind' | 'index' | 'language'>): string {
  if (target.kind === 'reply') return '整条回复';
  const ordinal = target.index > 0 ? target.index : 1;
  if (target.kind === 'quote') return `引用 ${ordinal}`;
  const language = target.language?.trim();
  return `${language ? `${language} 代码` : '代码块'} ${ordinal}`;
}

function makeTarget(
  kind: CopyTargetKind,
  index: number,
  text: string,
  language?: string
): CopyTarget {
  const normalizedLanguage = kind === 'code' ? language?.trim() || undefined : undefined;
  return {
    id: kind === 'reply' ? 'reply' : `${kind}-${index}`,
    kind,
    index,
    ...(normalizedLanguage ? { language: normalizedLanguage } : {}),
    label: copyTargetLabel({ kind, index, ...(normalizedLanguage ? { language: normalizedLanguage } : {}) }),
    text,
    chars: copyCharCount(text),
  };
}

/** 按行拆分但保留每一行的原始换行符（CRLF / LF / 孤立 CR）。 */
function splitSourceLines(source: string): SourceLine[] {
  const lines: SourceLine[] = [];
  let start = 0;
  for (let i = 0; i < source.length; i++) {
    const ch = source[i];
    if (ch !== '\n' && ch !== '\r') continue;
    const eol = ch === '\r' && source[i + 1] === '\n' ? '\r\n' : ch;
    lines.push({ text: source.slice(start, i), eol });
    if (eol === '\r\n') i++;
    start = i + 1;
  }
  if (start < source.length) lines.push({ text: source.slice(start), eol: '' });
  return lines;
}

function joinSourceLines(lines: readonly SourceLine[]): string {
  let out = '';
  for (const line of lines) out += line.text + line.eol;
  return out;
}

/** 识别 opening fence：最多 3 空格缩进、3+ 个同字符 ` 或 ~；反引号 info 不得含反引号。 */
function parseFenceOpen(line: string): FenceOpen | null {
  const match = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
  if (!match) return null;
  const marker = match[1]!;
  const char = marker[0] as '`' | '~';
  const info = match[2] ?? '';
  if (char === '`' && info.includes('`')) return null;
  const language = info.trim().split(/[\s,]+/).find(Boolean);
  return { char, length: marker.length, ...(language ? { language } : {}) };
}

/** closing fence 必须同字符、长度不小于 opening，且 marker 后只有空白。 */
function isFenceClose(line: string, open: FenceOpen): boolean {
  const match = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line);
  if (!match) return false;
  const marker = match[1]!;
  return marker[0] === open.char && marker.length >= open.length;
}

function findFenceEnd(lines: readonly SourceLine[], start: number, open: FenceOpen): number {
  let i = start + 1;
  while (i < lines.length) {
    if (isFenceClose(lines[i]!.text, open)) return i + 1;
    i++;
  }
  return i;
}

/** 收集 code 内容：未闭合 fence 按 CommonMark 语义延续到容器末尾。 */
function collectFence(
  lines: readonly SourceLine[],
  start: number,
  open: FenceOpen
): { text: string; end: number } {
  let i = start + 1;
  let text = '';
  while (i < lines.length) {
    const line = lines[i]!;
    if (isFenceClose(line.text, open)) {
      i++;
      break;
    }
    text += line.text + line.eol;
    i++;
  }
  return { text, end: i };
}

/** 去掉一层 blockquote 前缀（0-3 个缩进空格 + `>` + 可选单个空格）。 */
function stripBlockquotePrefix(line: string): string | null {
  const match = /^ {0,3}>/.exec(line);
  if (!match) return null;
  const rest = line.slice(match[0].length);
  return rest.startsWith(' ') ? rest.slice(1) : rest;
}

function collectQuoteBlock(
  lines: readonly SourceLine[],
  start: number
): { dequoted: SourceLine[]; end: number } | null {
  if (stripBlockquotePrefix(lines[start]?.text ?? '') === null) return null;
  const dequoted: SourceLine[] = [];
  let i = start;
  while (i < lines.length) {
    const text = stripBlockquotePrefix(lines[i]!.text);
    if (text === null) break;
    dequoted.push({ text, eol: lines[i]!.eol });
    i++;
  }
  return { dequoted, end: i };
}

/** 与 Codex 一致：只含空白或仅含 fenced code 的引用块不生成重复的引用目标。 */
function containerHasProse(lines: readonly SourceLine[]): boolean {
  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    const fence = parseFenceOpen(line.text);
    if (fence) {
      i = findFenceEnd(lines, i, fence);
      continue;
    }
    if (stripBlockquotePrefix(line.text) !== null) {
      const quote = collectQuoteBlock(lines, i)!;
      if (containerHasProse(quote.dequoted)) return true;
      i = quote.end;
      continue;
    }
    if (line.text.trim() !== '') return true;
    i++;
  }
  return false;
}

function scanContainer(
  lines: readonly SourceLine[],
  emitQuotes: boolean,
  state: ExtractionState
): void {
  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    const fence = parseFenceOpen(line.text);
    if (fence) {
      const { text, end } = collectFence(lines, i, fence);
      state.codeCount += 1;
      state.targets.push(makeTarget('code', state.codeCount, text, fence.language));
      i = end;
      continue;
    }
    if (stripBlockquotePrefix(line.text) !== null) {
      const quote = collectQuoteBlock(lines, i)!;
      if (emitQuotes && containerHasProse(quote.dequoted)) {
        state.quoteCount += 1;
        state.targets.push(makeTarget('quote', state.quoteCount, joinSourceLines(quote.dequoted)));
      }
      // 代码块可嵌套在引用/嵌套引用内：递归进入已剥掉一层 `>` 的内容；
      // 引用目标只由最外层产生一次，源码顺序保证引用排在其内部代码之前。
      scanContainer(quote.dequoted, false, state);
      i = quote.end;
      continue;
    }
    i++;
  }
}

/**
 * 从 markdown 回复提取可复制目标。
 * 默认把整条回复作为第 1 个目标，其后按源码顺序追加引用与 fenced code blocks。
 * 空白回复返回 []；空 fenced block 保留为 0 字符目标（由调用方决定是否拒绝复制）。
 */
export function extractCopyTargets(
  markdown: string,
  options: ExtractCopyTargetsOptions = {}
): CopyTarget[] {
  if (!markdown || markdown.trim() === '') return [];
  const state: ExtractionState = { targets: [], codeCount: 0, quoteCount: 0 };
  if (options.includeReply !== false) {
    state.targets.push(makeTarget('reply', 0, markdown));
  }
  scanContainer(splitSourceLines(markdown), true, state);
  return state.targets;
}
