/** Ctrl+T 的工具展开视图：复用对话单元格，临时屏幕退出后原历史与草稿原样恢复。
 *  同时提供 Codex 转录视图对等能力：F3 / Ctrl+F 全文查找（Enter 接受、
 *  Ctrl+N / Ctrl+P 下一个/上一个、Esc 取消），Alt+R（或 Ctrl+R）切换 raw 输出。 */
import { stripVTControlCharacters } from 'node:util';
import { visualWidth } from '../tui/width.js';
import { dim } from '../ui.js';
import { truncateToWidth } from '../output/format.js';
import type { MiniInputKey } from './mini-input.js';

/** 保留 SGR 样式的物理折行；跨换行延续当前 SGR 样式，其它终端控制序列不得进入历史重绘。 */
export function miniExpandedRows(text: string, width: number, first = '', rest = first): string[] {
  const rows: string[] = [];
  let initial = true;
  let style = '';
  for (const line of text.replace(/\t/g, '    ').split('\n')) {
    const safe = line.replace(/\x1b\].*?(?:\x07|\x1b\\)/g, '').replace(/\x1b\[[0-?]*[ -/]*([@-~])/g, (seq, end) => end === 'm' ? seq : '');
    let prefix = initial ? first : rest;
    initial = false;
    let row = prefix + style, columns = visualWidth(stripVTControlCharacters(prefix));
    for (const token of safe.match(/\x1b\[[0-9;:]*m|[^\x00-\x1f\x7f]/gu) ?? []) {
      if (token.startsWith('\x1b[')) {
        style = token === '\x1b[0m' || token === '\x1b[m' ? '' : style + token;
        row += token;
        continue;
      }
      const size = visualWidth(token);
      if (columns + size > Math.max(2, width) && columns > visualWidth(stripVTControlCharacters(prefix))) {
        rows.push(row + '\x1b[0m');
        prefix = rest; row = rest + style; columns = visualWidth(stripVTControlCharacters(rest));
      }
      row += token; columns += size;
    }
    rows.push(row + '\x1b[0m');
  }
  return rows;
}

export type MiniHistoryCell = (width: number) => string[];

/** 仅缓存展示单元格，不读取截断的事件账本。 */
export class MiniHistory {
  private cells: MiniHistoryCell[] = [];
  line(text: string): void {
    const plain = stripVTControlCharacters(text);
    const indent = /^[•›] /.test(plain) ? '  ' : plain.match(/^\s+/)?.[0] ?? '';
    this.cells.push(width => miniExpandedRows(text, width, '', indent));
  }
  cell(render: MiniHistoryCell): void { this.cells.push(render); }
  clear(): void { this.cells = []; }
  rows(width: number): string[] { return this.cells.flatMap(render => render(width)); }
}

/* ---------------- 全文查找（Codex find_transcript 对等） ---------------- */

export interface MiniFindMatch {
  row: number;
  /** 纯文本行内 UTF-16 起点 */
  start: number;
  /** 纯文本行内 UTF-16 终点（不含） */
  end: number;
}

/** 在纯文本行里做不区分大小写的字面量查找（跨行按行返回全部匹配）。 */
export function findMiniMatches(plainRows: readonly string[], query: string): MiniFindMatch[] {
  const q = query.toLowerCase();
  if (!q) return [];
  const matches: MiniFindMatch[] = [];
  plainRows.forEach((row, rowIndex) => {
    const hay = row.toLowerCase();
    let from = 0;
    for (;;) {
      const at = hay.indexOf(q, from);
      if (at < 0) break;
      matches.push({ row: rowIndex, start: at, end: at + q.length });
      from = at + Math.max(1, q.length);
    }
  });
  return matches;
}

/** 用 SGR 高亮单行中的匹配：当前项反色，其余下划线；不改变可见宽度。 */
export function highlightMiniRow(
  plainRow: string,
  matches: readonly MiniFindMatch[],
  currentIndex: number
): string {
  if (matches.length === 0) return plainRow;
  const sorted = [...matches].sort((a, b) => a.start - b.start);
  let out = '';
  let cursor = 0;
  for (const match of sorted) {
    if (match.start < cursor || match.end > plainRow.length) continue;
    out += plainRow.slice(cursor, match.start);
    const index = matches.indexOf(match);
    const seq = index === currentIndex ? '\x1b[7m' : '\x1b[4m';
    const reset = index === currentIndex ? '\x1b[27m' : '\x1b[24m';
    out += seq + plainRow.slice(match.start, match.end) + reset;
    cursor = match.end;
  }
  out += plainRow.slice(cursor);
  return out;
}

interface ExpansionStdout {
  columns?: number;
  rows?: number;
  write: NodeJS.WriteStream['write'];
  on(event: string, listener: (...args: any[]) => void): unknown;
  off(event: string, listener: (...args: any[]) => void): unknown;
  cork?(): void;
  uncork?(): void;
}
interface ExpansionStdin {
  on(event: string, listener: (...args: any[]) => void): unknown;
  once(event: string, listener: (...args: any[]) => void): unknown;
  off(event: string, listener: (...args: any[]) => void): unknown;
  listeners(event: string): Function[];
}

interface ExpansionOptions {
  rows(width: number): string[];
  /** raw 模式内容（可选；缺省把 rows 剥离 SGR 展示） */
  rawRows?(width: number): string[];
  footer(width: number): string[];
  onClose(): void;
  /** 测试注入：缺省 process.stdout / process.stdin */
  stdout?: ExpansionStdout;
  stdin?: ExpansionStdin;
}

type SearchMode = 'closed' | 'editing' | 'reading';

/** 后台继续画原屏幕的字节暂存，收起后回放；不把展开内容写进终端 scrollback。 */
export function openMiniExpansion(options: ExpansionOptions): () => void {
  const out = (options.stdout ?? process.stdout) as ExpansionStdout;
  const input = (options.stdin ?? process.stdin) as unknown as ExpansionStdin;
  const originalWrite = out.write;
  const write = originalWrite.bind(out);
  const saved = input.listeners('keypress').filter(fn => !(fn as { miniKeyNormalizer?: boolean }).miniKeyNormalizer);
  const buffered: Buffer[] = [];
  let bufferedBytes = 0, closed = false, timer: NodeJS.Timeout | undefined;
  let top: number | null = null;
  // 查找 / raw 状态（Codex find_transcript / toggle_raw_output 对等）
  let searchMode: SearchMode = 'closed';
  let query = '';
  let matches: MiniFindMatch[] = [];
  let matchIndex = -1;
  let matchesKey = '';
  let raw = false;
  let lastContentLength = 0;

  const isFindKey = (text: string, key?: MiniInputKey): boolean => {
    if (key?.name === 'f3' || key?.sequence === '\x1bOR' || key?.sequence === '\x1b[13~') return true;
    return !!key?.ctrl && (key.name === 'f' || key.name === 'F');
  };
  const isRawKey = (key?: MiniInputKey): boolean => !!key && (key.name === 'r' || key.name === 'R') && !!(key.meta || key.ctrl);
  const recomputeMatches = (plainRows: string[], preferredRow?: number): void => {
    matches = findMiniMatches(plainRows, query);
    if (matches.length === 0) {
      matchIndex = -1;
      return;
    }
    if (preferredRow !== undefined) {
      const atOrAfter = matches.findIndex(m => m.row >= preferredRow);
      matchIndex = atOrAfter >= 0 ? atOrAfter : matches.length - 1;
    } else if (matchIndex < 0 || matchIndex >= matches.length) {
      matchIndex = 0;
    }
  };
  const moveMatch = (delta: 1 | -1): void => {
    if (matches.length === 0) return;
    matchIndex = (matchIndex + delta + matches.length) % matches.length;
  };
  const ensureVisible = (row: number, contentLength: number, room: number): void => {
    const last = Math.max(0, contentLength - room);
    const current = top ?? last;
    if (row < current) top = row;
    else if (row >= current + room) top = row - room + 1;
    else top = current;
    top = Math.max(0, Math.min(last, top));
  };

  const paint = () => {
    timer = undefined;
    if (closed) return;
    const width = Math.max(4, (out.columns || 80) - 1), height = Math.max(2, out.rows || 24);
    const footer = options.footer(width).slice(-(height - 1));
    const styled = options.rows(width);
    const content = raw
      ? (options.rawRows ? options.rawRows(width) : styled.map(row => stripVTControlCharacters(row)))
      : styled;
    const plainRows = content.map(row => stripVTControlCharacters(row));
    lastContentLength = content.length;
    if (searchMode !== 'closed' || query) {
      const key = `${query}\u0000${plainRows.join('\n')}`;
      if (key !== matchesKey) {
        matchesKey = key;
        recomputeMatches(plainRows, top ?? undefined);
      }
    } else {
      matchesKey = '';
      matches = [];
      matchIndex = -1;
    }
    const currentMatch = matchIndex >= 0 ? matches[matchIndex] : undefined;
    const room = Math.max(1, height - footer.length - 1);
    const last = Math.max(0, content.length - room);
    if (currentMatch) ensureVisible(currentMatch.row, content.length, room);
    if (top !== null) top = Math.max(0, Math.min(top, last));
    const offset = top ?? last;
    const rows: string[] = [];
    for (let rowIndex = offset; rowIndex < Math.min(content.length, offset + room); rowIndex++) {
      if (query && matches.length > 0) {
        const rowMatches: { match: MiniFindMatch; globalIndex: number }[] = [];
        matches.forEach((m, index) => {
          if (m.row === rowIndex) rowMatches.push({ match: m, globalIndex: index });
        });
        if (rowMatches.length > 0) {
          const localCurrent = rowMatches.findIndex((m) => m.globalIndex === matchIndex);
          rows.push(highlightMiniRow(plainRows[rowIndex]!, rowMatches.map((m) => m.match), localCurrent));
        } else {
          rows.push(plainRows[rowIndex]!);
        }
      } else if (raw || query) {
        rows.push(plainRows[rowIndex]!);
      } else {
        rows.push(content[rowIndex]!);
      }
    }
    while (rows.length < room) rows.push('');
    const counter = `${offset + 1}/${Math.max(1, content.length)}`;
    const counterW = visualWidth(counter);
    const leftRoom = Math.max(0, width - counterW - 2);
    let leftHint = '';
    if (leftRoom > 0) {
      if (searchMode !== 'closed') {
        const pos = matches.length === 0
          ? (query ? 'no matches' : 'type to find')
          : `${matchIndex + 1}/${matches.length}`;
        const help = searchMode === 'editing'
          ? 'enter accept · ctrl+n/p next/prev · esc cancel'
          : 'ctrl+n/p next/prev · F3 edit · esc clear';
        leftHint = truncateToWidth(`Find: ${query}  ${pos}  ·  ${help}`, leftRoom);
      } else if (query && matches.length > 0) {
        leftHint = truncateToWidth(`Find: ${query}  ${matchIndex + 1}/${matches.length}`, leftRoom);
      } else {
        leftHint = truncateToWidth(
          `${raw ? '[raw] ' : ''}  ctrl+t collapse · ↑↓ scroll · PgUp/PgDn · F3 find · alt+r raw · q/Esc return`,
          leftRoom
        );
      }
    }
    const gap = leftRoom > 0 ? ' '.repeat(Math.max(1, width - visualWidth(leftHint) - counterW)) : '';
    const statusBar = leftRoom > 0 ? `${leftHint}${gap}${counter}` : truncateToWidth(counter, width);
    rows.push(dim(statusBar), ...footer);
    write('\x1b[?2026h\x1b[?25l\x1b[H\x1b[2J' + rows.map((row, i) => `\x1b[${i + 1};1H${row}${row.endsWith('\x1b[K') ? '\x1b[0m' : '\x1b[0m\x1b[K'}`).join('') + '\x1b[?2026l');
  };
  const schedule = () => { if (!timer && !closed) timer = setTimeout(paint, 32); };
  const close = () => {
    if (closed) return;
    closed = true;
    if (timer) clearTimeout(timer);
    out.write = originalWrite;
    input.off('keypress', onKey);
    input.off('end', close);
    out.off('resize', schedule);
    process.off('exit', close);
    for (const listener of saved) input.on('keypress', listener as (...args: any[]) => void);
    out.cork?.();
    try {
      write('\x1b[?2026h\x1b[?25l\x1b[?1049l');
      for (const chunk of buffered) write(chunk);
      buffered.length = 0;
      options.onClose();
    } finally {
      write('\x1b[?25h\x1b[?2026l');
      out.uncork?.();
    }
  };
  const forwardToSaved = (text: string, key?: MiniInputKey): void => {
    close();
    for (const listener of saved) listener.call(input, text, key);
  };
  const onKey = (text: string, key?: MiniInputKey) => {
    if (key?.miniBuffered) return;
    const name = key?.name;
    const width = Math.max(4, (out.columns || 80) - 1);
    const height = Math.max(2, out.rows || 24);
    const room = Math.max(1, height - options.footer(width).length - 1);

    // 查找编辑态（Codex SearchMode::Editing）：输入/退格/接受/取消都留在展开视图内
    if (searchMode === 'editing') {
      if (name === 'escape' || name === 'esc' || (key?.ctrl && (name === 'c' || name === 'C'))) {
        searchMode = 'closed';
        query = '';
        matches = [];
        matchIndex = -1;
        paint();
        return;
      }
      if (name === 'return' || name === 'enter' || name === 'kpenter' || name === 'linefeed') {
        if (query && matches.length > 0) {
          searchMode = 'reading';
          paint();
        }
        return;
      }
      if (key?.ctrl && (name === 'n' || name === 'N')) {
        moveMatch(1);
        paint();
        return;
      }
      if (key?.ctrl && (name === 'p' || name === 'P')) {
        moveMatch(-1);
        paint();
        return;
      }
      if (key?.ctrl && (name === 'u' || name === 'U')) {
        query = '';
        matches = [];
        matchIndex = -1;
        paint();
        return;
      }
      if (name === 'backspace' || name === 'delete' || text === '\x7f' || text === '\b') {
        const chars = Array.from(query);
        chars.pop();
        query = chars.join('');
        matches = [];
        matchIndex = -1;
        paint();
        return;
      }
      if (!key?.ctrl && !key?.meta && !key?.super && typeof text === 'string' && text.length > 0 && text >= ' ') {
        query += text;
        matches = [];
        matchIndex = -1;
        paint();
        return;
      }
      // 其它按键（方向键等）在查找编辑态消费，不转发 readline
      return;
    }

    // 查找阅读态（Codex SearchMode::Reading）：高亮保留，可继续上下翻页/切换匹配
    if (searchMode === 'reading') {
      if (name === 'escape' || name === 'esc') {
        searchMode = 'closed';
        query = '';
        matches = [];
        matchIndex = -1;
        paint();
        return;
      }
      if (isFindKey(text, key)) {
        searchMode = 'editing';
        paint();
        return;
      }
      if (isRawKey(key)) {
        raw = !raw;
        paint();
        return;
      }
      if (key?.ctrl && (name === 'n' || name === 'N')) {
        moveMatch(1);
        paint();
        return;
      }
      if (key?.ctrl && (name === 'p' || name === 'P')) {
        moveMatch(-1);
        paint();
        return;
      }
      if ((key?.ctrl && (name === 't' || name === 'c')) || (!key?.ctrl && !key?.meta && !key?.super && name === 'q')) {
        close();
        return;
      }
      if (['up', 'down', 'pageup', 'pagedown', 'home', 'end'].includes(name ?? '') && !key?.ctrl) {
        const page = Math.max(1, (out.rows || 24) - 8);
        const last = Math.max(0, lastContentLength - room);
        const current = top ?? last;
        top = name === 'home' ? 0 : name === 'end' ? null : Math.max(0, Math.min(last, current + (name === 'up' ? -1 : name === 'down' ? 1 : name === 'pageup' ? -page : page)));
        paint();
        return;
      }
      // 阅读态其它按键消费（像 Codex 一样不把按键漏进输入框）
      return;
    }

    // 浏览态：Ctrl+T / Ctrl+C / Esc / q 收起；Esc 在存在搜索高亮时先清搜索
    if (
      (key?.ctrl && (name === 't' || name === 'c')) ||
      name === 'escape' ||
      (!key?.ctrl && !key?.meta && !key?.super && name === 'q')
    ) {
      if (name === 'escape' && query) {
        query = '';
        matches = [];
        matchIndex = -1;
        paint();
        return;
      }
      close();
      return;
    }
    if (isFindKey(text, key)) {
      searchMode = 'editing';
      paint();
      return;
    }
    if (isRawKey(key)) {
      raw = !raw;
      paint();
      return;
    }
    const page = Math.max(1, (out.rows || 24) - 8);
    if (['up', 'down', 'pageup', 'pagedown', 'home', 'end'].includes(name ?? '') && !key?.ctrl) {
      const last = Math.max(0, lastContentLength - room);
      const current = top ?? last;
      top = name === 'home' ? 0 : name === 'end' ? null : Math.max(0, Math.min(last, current + (name === 'up' ? -1 : name === 'down' ? 1 : name === 'pageup' ? -page : page)));
      paint(); return;
    }
    // 输入或取消任务前先收起，原样交回 readline；不吞掉用户的下一次操作。
    forwardToSaved(text, key);
  };
  for (const listener of saved) input.off('keypress', listener as (...args: any[]) => void);
  input.on('keypress', onKey);
  input.once('end', close);
  out.on('resize', schedule);
  process.once('exit', close);
  write('\x1b[?1049h');
  out.write = ((chunk: string | Uint8Array, encoding?: BufferEncoding | ((error?: Error | null) => void), callback?: (error?: Error | null) => void) => {
    const data = typeof chunk === 'string' ? Buffer.from(chunk, typeof encoding === 'string' ? encoding : undefined) : Buffer.from(chunk);
    buffered.push(data); bufferedBytes += data.length;
    const done = typeof encoding === 'function' ? encoding : callback;
    if (done) queueMicrotask(() => done());
    if (bufferedBytes > 16 * 1024 * 1024) close();
    else schedule();
    return true;
  }) as typeof out.write;
  paint();
  return close;
}
