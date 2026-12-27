import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { stripVTControlCharacters } from 'node:util';
import { MiniHistory, findMiniMatches, highlightMiniRow, miniExpandedRows, openMiniExpansion } from './mini-expand.js';
import { visualWidth } from '../tui/width.js';

test('mini 展开：长行保留全文与缩进，ANSI 不占宽，不执行内容中的控制序列', () => {
  const text = '\x1b[32m中文 alpha beta gamma 😀 tail\x1b[0m\x1b[2J';
  const rows = miniExpandedRows(text, 18, '\x1b[1m• Ran \x1b[0m', '  ');
  assert.ok(rows.length > 1);
  for (const row of rows) assert.ok(visualWidth(stripVTControlCharacters(row)) <= 18, row);
  assert.equal(rows.map(stripVTControlCharacters).map((line, i) => line.slice(i ? 2 : 6)).join(''), '中文 alpha beta gamma 😀 tail');
  assert.ok(!rows.join('').includes('\x1b[2J'));
  assert.ok(rows.slice(1).every(row => row.startsWith('  ')));
});

test('mini 展开：对话与工具单元格保持顺序，可读到迟到的完整结果，清理不串会话', () => {
  const history = new MiniHistory();
  let output = 'running';
  history.line('› user');
  history.cell(width => miniExpandedRows(output, width, '  └ ', '    '));
  history.line('• answer');
  output = 'first\nhidden final';
  const lines = history.rows(40).map(stripVTControlCharacters);
  assert.deepEqual(lines, ['› user', '  └ first', '    hidden final', '• answer']);
  history.clear();
  assert.deepEqual(history.rows(40), []);
});

test('openMiniExpansion：带 \\x1b[K 结尾的灰底页脚行不再追加 \\x1b[0m\\x1b[K 抹除背景', () => {
  const frames: string[] = [];
  const origWrite = process.stdout.write;
  const origCols = (process.stdout as { columns?: number }).columns;
  const origRows = (process.stdout as { rows?: number }).rows;
  let close: (() => void) | null = null;
  Object.defineProperty(process.stdout, 'columns', { value: 60, configurable: true });
  Object.defineProperty(process.stdout, 'rows', { value: 12, configurable: true });
  (process.stdout as { write: unknown }).write = ((chunk: string | Uint8Array) => {
    frames.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
    return true;
  }) as typeof process.stdout.write;
  try {
    close = openMiniExpansion({
      rows: () => ['line-a'],
      footer: () => ['\x1b[48;2;52;52;58m› draft\x1b[K', 'plain row'],
      onClose: () => {},
    });
  } finally {
    close?.();
    process.stdout.write = origWrite;
    Object.defineProperty(process.stdout, 'columns', { value: origCols, configurable: true });
    Object.defineProperty(process.stdout, 'rows', { value: origRows, configurable: true });
  }
  const all = frames.join('');
  assert.ok(all.includes('\x1b[48;2;52;52;58m› draft\x1b[K\x1b[0m'), '保留 \\x1b[K 填充灰底，仅追加 \\x1b[0m');
  assert.ok(!all.includes('› draft\x1b[K\x1b[0m\x1b[K'), '禁止在 \\x1b[K 后再次用默认背景 \\x1b[K 覆盖');
  assert.ok(all.includes('plain row\x1b[0m\x1b[K'), '未自清行的普通文本仍补 \\x1b[0m\\x1b[K');
});

test('mini 查找纯函数：大小写不敏感多匹配/CJK/高亮不改变可见文本与宽度', () => {
  const rows = ['alpha needle one', 'beta', 'NEEDLE two needle', '中文关键词结束'];
  const matches = findMiniMatches(rows, 'needle');
  assert.deepEqual(matches, [
    { row: 0, start: 6, end: 12 },
    { row: 2, start: 0, end: 6 },
    { row: 2, start: 11, end: 17 },
  ]);
  assert.deepEqual(findMiniMatches(rows, '关键词'), [{ row: 3, start: 2, end: 5 }]);
  assert.deepEqual(findMiniMatches(rows, ''), []);
  assert.deepEqual(findMiniMatches(rows, 'absent'), []);
  const rowMatches = matches.filter((m) => m.row === 2);
  const current = highlightMiniRow(rows[2]!, rowMatches, 1);
  const other = highlightMiniRow(rows[2]!, rowMatches, 1);
  assert.equal(stripVTControlCharacters(current), rows[2]);
  assert.equal(visualWidth(stripVTControlCharacters(current)), visualWidth(rows[2]!));
  assert.ok(other.includes('\x1b[4mNEEDLE\x1b[24m'), '非当前匹配下划线');
  assert.ok(other.includes('\x1b[7mneedle\x1b[27m'), '当前匹配反色');
  assert.equal(highlightMiniRow('plain', [], -1), 'plain');
});

test('openMiniExpansion：F3 查找输入增量匹配/Ctrl+N 下一个/Enter 阅读态/Esc 清除；Alt+R 切换 raw', async () => {
  const frames: string[] = [];
  const stdin = new EventEmitter() as unknown as {
    emit(event: string, ...args: unknown[]): boolean;
  };
  const stdout = {
    columns: 72,
    rows: 8,
    write: (chunk: string | Uint8Array) => {
      frames.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
      return true;
    },
    on: () => {},
    off: () => {},
    cork: () => {},
    uncork: () => {},
  };
  const flush = async (): Promise<void> => { await new Promise((r) => setTimeout(r, 55)); };
  let closed = 0;
  let close: (() => void) | null = null;
  try {
    close = openMiniExpansion({
      rows: () => ['\x1b[32malpha needle one\x1b[0m', 'beta', 'NEEDLE two needle'],
      footer: () => ['footer'],
      stdout: stdout as never,
      stdin: stdin as never,
      onClose: () => { closed += 1; },
    });
    const emit = (text: string, key: Record<string, unknown> = {}) => stdin.emit('keypress', text, key);
    emit('', { name: 'f3' });
    for (const ch of 'needle') emit(ch, { name: ch });
    await flush();
    const searchFrame = frames[frames.length - 1]!;
    assert.ok(searchFrame.includes('Find: needle'), searchFrame);
    assert.ok(searchFrame.includes('1/3'), searchFrame);
    assert.ok(searchFrame.includes('enter accept'), searchFrame);
    assert.ok(searchFrame.includes('\x1b[7m'), '当前匹配应反色高亮');
    emit('', { name: 'n', ctrl: true }); await flush();
    assert.ok(frames[frames.length - 1]!.includes('2/3'), frames[frames.length - 1]);
    assert.ok(stripVTControlCharacters(frames[frames.length - 1]!).includes('NEEDLE two needle'));
    emit('\r', { name: 'return' }); await flush();
    const reading = frames[frames.length - 1]!;
    assert.ok(reading.includes('F3 edit') && reading.includes('ctrl+n/p next/prev'), reading);
    emit('', { name: 'escape' }); await flush();
    assert.ok(!frames[frames.length - 1]!.includes('Find:'), 'Esc 先清除查找');
    emit('', { name: 'r', meta: true }); await flush();
    const rawFrame = frames[frames.length - 1]!;
    assert.ok(rawFrame.includes('[raw]'), rawFrame);
    assert.ok(rawFrame.includes('alpha needle one'));
    assert.ok(!rawFrame.includes('\x1b[32m'), 'raw 模式去除原始 SGR 样式');
    emit('', { name: 'r', meta: true }); await flush();
    assert.ok(!frames[frames.length - 1]!.includes('[raw]'));
    emit('', { name: 'f3' });
    for (const ch of 'beta') emit(ch, { name: ch });
    await flush();
    assert.ok(frames[frames.length - 1]!.includes('1/1'));
    emit('', { name: 'escape' }); await flush();
    emit('', { name: 'escape' });
    assert.equal(closed, 1);
    const all = frames.join('');
    assert.ok(all.includes('\x1b[?1049h') && all.includes('\x1b[?1049l'));
  } finally {
    close?.();
  }
});

test('openMiniExpansion：Ctrl+C 与 q 直接收起视图且不转发给原监听器；miniExpandedRows 跨换行保留 dim 样式', () => {
  const rows = miniExpandedRows('\x1b[2mline1\nline2\x1b[0m', 40, '  └ ', '    ');
  assert.equal(rows.length, 2);
  assert.ok(rows[0]!.includes('\x1b[2mline1'), '首行带 dim');
  assert.ok(rows[1]!.includes('\x1b[2mline2'), '续行延续跨换行 dim 样式');

  const origWrite = process.stdout.write;
  (process.stdout as { write: unknown }).write = (() => true) as typeof process.stdout.write;
  let forwarded = 0;
  const savedListener = () => {
    forwarded += 1;
  };
  process.stdin.on('keypress', savedListener);
  try {
    for (const key of [
      { name: 'c', ctrl: true },
      { name: 'q', ctrl: false },
    ]) {
      let closed = false;
      openMiniExpansion({
        rows: () => ['row-1'],
        footer: () => ['footer'],
        onClose: () => {
          closed = true;
        },
      });
      process.stdin.emit('keypress', key.name, key);
      assert.equal(closed, true, `${key.name} 应收起展开视图`);
      assert.equal(forwarded, 0, `${key.name} 不应转发给原 keypress 监听器`);
    }
  } finally {
    process.stdin.off('keypress', savedListener);
    process.stdout.write = origWrite;
  }
});
