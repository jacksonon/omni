import test from 'node:test';
import assert from 'node:assert/strict';
import { visualWidth } from './width.js';
import {
  DEFAULT_TUI_STATUS_ITEMS,
  buildCustomStatusLine,
  moveStatusLineItem,
  normalizeStatusLine,
  statusLineOptionRight,
  toggleStatusLineItem,
} from './statusline.js';

const values = {
  directory: '/Users/os/work/omni (main)',
  directoryShort: 'omni (main)',
  io: '输入 1.2K · 输出 300',
  cache: '缓存 40%',
  context: '███░░░ 3K/128K (2%)',
  cost: '$0.0042',
  model: 'mock-model demo',
  effort: 'medium',
  mode: 'Build',
  rate: '112 tok/s',
};

test('状态行配置：规范化过滤未知/重复并保留顺序', () => {
  assert.deepEqual(normalizeStatusLine(['io', 'bad', 'cache', 'io', '  directory  ', 42]), ['io', 'cache', 'directory']);
  assert.deepEqual(normalizeStatusLine([]), []);
  assert.deepEqual(normalizeStatusLine(null), []);
  assert.deepEqual(normalizeStatusLine(['context', 'model', 'effort', 'mode', 'rate', 'cost']), ['context', 'model', 'effort', 'mode', 'rate', 'cost']);
  assert.deepEqual(DEFAULT_TUI_STATUS_ITEMS, ['directory', 'io', 'cache', 'context', 'cost']);
});

test('buildCustomStatusLine：有序拼接、空段隐藏、窄屏丢尾段并回退短目录/截断', () => {
  const full = buildCustomStatusLine(['directory', 'io', 'cache', 'context', 'cost'], values, 200);
  assert.equal(full, '  /Users/os/work/omni (main) · 输入 1.2K · 输出 300 · 缓存 40% · ███░░░ 3K/128K (2%) · $0.0042');
  assert.equal(buildCustomStatusLine(['model', 'effort', 'mode', 'rate'], values, 200).trim(), 'mock-model demo · medium · Build · 112 tok/s');
  assert.equal(buildCustomStatusLine(['context', 'cache'], { ...values, cache: '' }, 200).trim(), '███░░░ 3K/128K (2%)');
  assert.equal(buildCustomStatusLine([], values, 200), '');
  // 宽 40：尾部 context/cost 被丢弃，保留 directory/io/cache 或继续退化短目录
  const narrow = buildCustomStatusLine(['directory', 'io', 'cache', 'context', 'cost'], values, 40);
  assert.ok(visualWidth(narrow) <= 40, narrow);
  assert.ok(narrow.includes('omni (main)'));
  assert.ok(!narrow.includes('$0.0042'));
  // 极窄：仅保留首段并截断
  const tiny = buildCustomStatusLine(['directory', 'io'], values, 10);
  assert.ok(visualWidth(tiny) <= 10, tiny);
  // 首段超短目录仍放不下 → truncateToWidth
  assert.ok(visualWidth(buildCustomStatusLine(['directory'], values, 8)) <= 8);
});

test('状态行面板操作：开关、排序与右侧顺序标注', () => {
  let active = [...DEFAULT_TUI_STATUS_ITEMS];
  assert.equal(statusLineOptionRight(active, 'io'), '✓ 2');
  assert.equal(statusLineOptionRight(active, 'model'), '·');
  active = toggleStatusLineItem(active, 'cache');
  assert.deepEqual(active, ['directory', 'io', 'context', 'cost']);
  active = toggleStatusLineItem(active, 'model');
  assert.deepEqual(active, ['directory', 'io', 'context', 'cost', 'model']);
  active = moveStatusLineItem(active, 'model', -1);
  assert.deepEqual(active, ['directory', 'io', 'context', 'model', 'cost']);
  active = moveStatusLineItem(active, 'directory', -1);
  assert.deepEqual(active, ['directory', 'io', 'context', 'model', 'cost'], '起点不能左移');
  active = moveStatusLineItem(active, 'directory', 1);
  assert.deepEqual(active, ['io', 'directory', 'context', 'model', 'cost']);
  assert.deepEqual(toggleStatusLineItem(active, 'unknown'), active);
});
