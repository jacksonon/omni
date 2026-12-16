import assert from 'node:assert/strict';
import test from 'node:test';
import { commandPaletteEntries, TUI_COMMANDS } from './commands.js';
import {
  appendPaletteQuery,
  backspacePaletteQuery,
  clampPaletteSelection,
  clearPaletteQuery,
  createPalette,
  filterPaletteEntries,
  handlePaletteKey,
  isPaletteToggleKey,
  movePaletteSelection,
  pagePaletteSelection,
  setPaletteQuery,
  type PaletteEntry,
} from './palette.js';
import { palettePanelRows } from './rows.js';
import { visualWidth } from './width.js';

function entry(
  name: string,
  opts: {
    description?: string;
    descriptionEn?: string;
    aliases?: string[];
    group?: PaletteEntry['group'];
  } = {},
): PaletteEntry {
  return {
    name,
    command: `/${name}`,
    description: opts.description ?? `描述 ${name}`,
    ...(opts.descriptionEn ? { descriptionEn: opts.descriptionEn } : {}),
    aliases: opts.aliases ?? [],
    group: opts.group ?? 'system',
  };
}

test('命令面板条目严格从 TUI_COMMANDS 派生，默认分组顺序稳定', () => {
  const entries = commandPaletteEntries();
  assert.equal(entries.length, TUI_COMMANDS.length);
  const seen = new Set(entries.map((item) => item.name));
  for (const cmd of TUI_COMMANDS) {
    assert.ok(seen.has(cmd.name), `缺少命令 ${cmd.name}`);
    const item = entries.find((candidate) => candidate.name === cmd.name)!;
    assert.equal(item.command, `/${cmd.name}`);
    assert.deepEqual(item.aliases, cmd.aliases ?? []);
    assert.equal(item.description, cmd.description);
  }
  const groupRank: Record<PaletteEntry['group'], number> = { session: 0, model: 1, agent: 2, system: 3 };
  for (let i = 1; i < entries.length; i++) {
    assert.ok(groupRank[entries[i - 1]!.group] <= groupRank[entries[i]!.group], '默认顺序必须按分组单调');
  }
  // 组内保持注册表顺序（稳定排序）
  for (const group of Object.keys(groupRank) as PaletteEntry['group'][]) {
    const indices = entries
      .filter((item) => item.group === group)
      .map((item) => TUI_COMMANDS.findIndex((cmd) => cmd.name === item.name));
    assert.deepEqual(indices, [...indices].sort((a, b) => a - b));
  }
  assert.deepEqual(entries.find((item) => item.name === 'exit')?.aliases, ['quit']);
});

test('筛选排序：空查询稳定，名称/别名/中英文描述命中，模糊与相关性排序', () => {
  const entries = [
    entry('model', { description: '切换模型', descriptionEn: 'Switch model', group: 'model' }),
    entry('permission', { description: '切换安全权限', descriptionEn: 'Switch security level', group: 'system' }),
    entry('exit', { description: '退出 TUI', descriptionEn: 'Quit TUI', aliases: ['quit'] }),
    entry('clear', { description: '清空对话上下文', descriptionEn: 'Clear conversation context', group: 'session' }),
    entry('variants', { description: '切换模型思考级别', descriptionEn: 'Switch model reasoning effort', group: 'model' }),
    entry('memory-apply', { description: '应用项目记忆', descriptionEn: 'Apply project memory', group: 'session' }),
  ];
  const empty = filterPaletteEntries(entries, '');
  assert.deepEqual(empty.map((item) => item.name), entries.map((item) => item.name));
  assert.deepEqual(filterPaletteEntries(entries, '   ').map((item) => item.name), entries.map((item) => item.name));
  assert.deepEqual(filterPaletteEntries(entries, '/').map((item) => item.name), entries.map((item) => item.name));

  assert.deepEqual(filterPaletteEntries(entries, 'model').map((item) => item.name), ['model', 'variants']);
  assert.equal(filterPaletteEntries(entries, '/MOD').at(0)?.name, 'model');
  assert.equal(filterPaletteEntries(entries, 'quit').at(0)?.name, 'exit');
  assert.equal(filterPaletteEntries(entries, '安全权限').at(0)?.name, 'permission');
  assert.equal(filterPaletteEntries(entries, 'security').at(0)?.name, 'permission');
  assert.equal(filterPaletteEntries(entries, 'mdl')[0]?.name, 'model', '名称模糊命中必须排在描述模糊命中之前');
  assert.equal(filterPaletteEntries(entries, 'clr')[0]?.name, 'clear');
  assert.equal(filterPaletteEntries(entries, 'mry')[0]?.name, 'memory-apply');
  assert.deepEqual(filterPaletteEntries(entries, 'model panel'), []);
  assert.deepEqual(filterPaletteEntries(entries, '不存在'), []);

  // 同分保持输入顺序（稳定），且不移输入数组
  const tied = [entry('one', { description: 'shared text' }), entry('two', { description: 'shared text' })];
  const before = tied.map((item) => item.name);
  assert.deepEqual(filterPaletteEntries(tied, 'shared').map((item) => item.name), ['one', 'two']);
  assert.deepEqual(tied.map((item) => item.name), before);
});

test('查询编辑：可打印字符/粘贴、Unicode 退格、Ctrl+U 与全部控制键消费', () => {
  const entries = [entry('model'), entry('memory-apply'), entry('清空')];
  const palette = createPalette(entries);
  const update = handlePaletteKey(palette, { name: '', sequence: 'mod' });
  assert.equal(update.kind, 'update');
  assert.equal(update.consumed, true);
  assert.equal(palette.query, 'mod');
  assert.equal(palette.selectedIndex, 0);
  assert.equal(palette.scrollTop, 0);
  assert.equal(palette.results[0]?.name, 'model');

  handlePaletteKey(palette, { name: 'space', sequence: ' ' });
  assert.equal(palette.query, 'mod ');

  /** 选中/滚动被手工扰动后，任意 query 编辑必须重置 */
  palette.selectedIndex = 1;
  palette.scrollTop = 1;
  handlePaletteKey(palette, { name: 'backspace', sequence: '\x7f' });
  assert.equal(palette.query, 'mod');
  assert.equal(palette.selectedIndex, 0);
  assert.equal(palette.scrollTop, 0);

  setPaletteQuery(palette, 'a😀中');
  handlePaletteKey(palette, { name: 'backspace', sequence: '\x7f' });
  assert.equal(palette.query, 'a😀', '退格必须按码点删除，不切开 emoji 代理对');
  handlePaletteKey(palette, { name: 'backspace', sequence: '\x7f' });
  assert.equal(palette.query, 'a');

  clearPaletteQuery(palette);
  assert.equal(palette.query, '');
  appendPaletteQuery(palette, '模型');
  backspacePaletteQuery(palette);
  assert.equal(palette.query, '模');
  handlePaletteKey(palette, { name: 'u', sequence: '\x15', ctrl: true });
  assert.equal(palette.query, '', 'Ctrl+U 必须清空查询');

  for (const key of [
    { name: 'left', sequence: '\x1b[D' },
    { name: 'right', sequence: '\x1b[C' },
    { name: 'tab', sequence: '\t' },
    { name: 'a', sequence: '\x01', ctrl: true },
    { name: '', sequence: '\x1b[A' },
    { name: 'f1', sequence: '\x1bOP' },
  ]) {
    const action = handlePaletteKey(palette, key);
    assert.equal(action.kind, 'noop');
    assert.equal(action.consumed, true);
    assert.equal(palette.query, '');
  }

  assert.equal(isPaletteToggleKey({ ctrl: true, name: 'p', sequence: '\x10' }), true);
  assert.equal(isPaletteToggleKey({ ctrl: true, name: '', sequence: '\x10' }), true);
  assert.equal(isPaletteToggleKey({ name: 'p', sequence: 'p' }), false);
  assert.equal(isPaletteToggleKey({ ctrl: true, meta: true, name: 'p' }), false);
});

test('选择移动：循环、翻页、可见窗口跟随与空结果', () => {
  const entries = Array.from({ length: 7 }, (_, i) => entry(`cmd-${i + 1}`));
  const palette = createPalette(entries);
  palette.window = 3;

  movePaletteSelection(palette, 2);
  assert.equal(palette.selectedIndex, 2);
  assert.equal(palette.scrollTop, 0);
  movePaletteSelection(palette, 1);
  assert.equal(palette.selectedIndex, 3);
  assert.equal(palette.scrollTop, 1, '选中项移出窗口时 scrollTop 必须跟随');

  movePaletteSelection(palette, -4);
  assert.equal(palette.selectedIndex, 6, '键盘 ↑/↓ 默认循环');
  assert.equal(palette.scrollTop, 4);

  movePaletteSelection(palette, 3, { wrap: false });
  assert.equal(palette.selectedIndex, 6, '滚轮/边界模式不循环');
  movePaletteSelection(palette, -10, { wrap: false });
  assert.equal(palette.selectedIndex, 0);
  assert.equal(palette.scrollTop, 0);

  pagePaletteSelection(palette, 1);
  assert.equal(palette.selectedIndex, 3);
  pagePaletteSelection(palette, -1);
  assert.equal(palette.selectedIndex, 0);

  palette.selectedIndex = 99;
  palette.scrollTop = 99;
  assert.equal(clampPaletteSelection(palette), 7);
  assert.equal(palette.selectedIndex, 6);
  assert.equal(palette.scrollTop, 4);

  setPaletteQuery(palette, 'zzzzzz');
  assert.equal(palette.results.length, 0);
  movePaletteSelection(palette, 1);
  pagePaletteSelection(palette, 1);
  assert.equal(palette.selectedIndex, 0);
  assert.equal(palette.scrollTop, 0);
  assert.equal(clampPaletteSelection(palette), 0);
});

test('Esc / Ctrl+P 关闭，Enter 选择，空结果 Enter 保持打开', () => {
  const palette = createPalette([entry('model'), entry('clear')]);
  setPaletteQuery(palette, 'model');
  const selected = handlePaletteKey(palette, { name: 'return', sequence: '\r' });
  assert.equal(selected.kind, 'select');
  assert.equal(selected.consumed, true);
  assert.equal(selected.kind === 'select' ? selected.entry.name : '', 'model');

  assert.equal(handlePaletteKey(palette, { name: 'kpenter', sequence: '\r' }).kind, 'select');
  assert.equal(handlePaletteKey(palette, { name: 'escape', sequence: '\x1b' }).kind, 'close');
  assert.equal(handlePaletteKey(palette, { name: 'esc', sequence: '\x1b' }).kind, 'close');
  assert.equal(handlePaletteKey(palette, { name: 'p', sequence: '\x10', ctrl: true }).kind, 'close');

  handlePaletteKey(palette, { name: 'u', sequence: '\x15', ctrl: true });
  handlePaletteKey(palette, { name: 'end', sequence: '\x1b[F' });
  assert.equal(palette.selectedIndex, 1);
  handlePaletteKey(palette, { name: 'home', sequence: '\x1b[H' });
  assert.equal(palette.selectedIndex, 0);

  setPaletteQuery(palette, 'no-such-command');
  const empty = handlePaletteKey(palette, { name: 'return', sequence: '\r' });
  assert.equal(empty.kind, 'noop', '空结果 Enter 不能关闭或选中');
  assert.equal(empty.consumed, true);
  assert.equal(palette.query, 'no-such-command');
});

test('palettePanelRows：分组标识、亮/暗无关的宽度截断、滚动映射与空结果', () => {
  const entries = [
    entry('clear', { description: '清空对话上下文', group: 'session' }),
    entry('session', { description: '会话管理', group: 'session' }),
    entry('model', { description: '切换/添加模型', descriptionEn: 'Switch/add model', group: 'model' }),
    entry('variants', { description: '切换模型思考级别', descriptionEn: 'Switch reasoning effort', group: 'model' }),
    ...Array.from({ length: 10 }, (_, i) => entry(`extra-${i + 1}`, { description: `额外命令 ${i + 1}` })),
  ];
  const palette = createPalette(entries);
  const wide = palettePanelRows(palette, 56, 'zh', 12);
  assert.ok(wide.some((row) => row.text.includes('命令面板') && row.text.includes('14/14')));
  assert.ok(wide.some((row) => row.text.includes('/clear') && row.text.includes('[会话]')));
  assert.ok(wide.some((row) => row.text.includes('/model') && row.text.includes('[模型]')));
  assert.ok(wide.every((row) => visualWidth(row.text) <= 56));
  assert.ok(wide.slice(1).every((row) => visualWidth(row.text) === 56));
  assert.equal(wide.find((row) => row.text.includes('› /clear'))?.menuIdx, 0);
  assert.ok(palette.window > 0);

  for (const width of [48, 24, 16]) {
    const rows = palettePanelRows(createPalette(entries), width, 'zh', 12);
    assert.ok(rows.every((row) => visualWidth(row.text) <= width), `行宽不得超过面板宽（width=${width}）`);
    assert.ok(rows.slice(1).every((row) => visualWidth(row.text) === width), `内容行应铺满面板宽（width=${width}）`);
  }

  const narrowPalette = createPalette(entries);
  setPaletteQuery(narrowPalette, 'a-very-long-query-that-must-keep-its-tail');
  const narrow = palettePanelRows(narrowPalette, 20, 'zh', 8);
  const searchRow = narrow[2]!.text;
  assert.ok(searchRow.includes('…'), '窄屏长查询应省略前部');
  assert.ok(searchRow.includes('tail'), '窄屏长查询必须保留刚输入的尾部');
  assert.equal(visualWidth(searchRow), 20);

  const englishPalette = createPalette(entries);
  setPaletteQuery(englishPalette, 'model');
  const english = palettePanelRows(englishPalette, 56, 'en', 10);
  assert.ok(english.some((row) => row.text.includes('Command palette')));
  assert.ok(english.some((row) => row.text.includes('[Model]') && row.text.includes('Switch/add model')));

  const scrolling = createPalette(entries);
  const first = palettePanelRows(scrolling, 48, 'zh', 10);
  assert.ok(first.length <= 10);
  assert.ok(scrolling.window >= 1 && scrolling.window < entries.length);
  scrolling.selectedIndex = entries.length - 1;
  const last = palettePanelRows(scrolling, 48, 'zh', 10);
  assert.ok(scrolling.scrollTop > 0, '末项被选中时窗口必须向下滚动');
  assert.ok(last.length <= 10);
  assert.ok(last.some((row) => row.menuIdx === entries.length - 1));
  assert.ok(last.some((row) => row.text.includes('↑ 上方还有')));
  assert.ok(last.every((row) => visualWidth(row.text) <= 48));
  assert.ok(last.slice(1).every((row) => visualWidth(row.text) === 48));

  const emptyPalette = createPalette(entries);
  setPaletteQuery(emptyPalette, 'no-such-command');
  const emptyRows = palettePanelRows(emptyPalette, 40, 'zh', 10);
  assert.equal(emptyPalette.window, 0);
  assert.ok(emptyRows.some((row) => row.text.includes('没有匹配的命令')));
  assert.ok(emptyRows.every((row) => row.menuIdx === undefined));
  assert.ok(emptyRows.every((row) => visualWidth(row.text) <= 40));
  assert.ok(emptyRows.slice(1).every((row) => visualWidth(row.text) === 40));
});
