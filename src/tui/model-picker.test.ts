import test from 'node:test';
import assert from 'node:assert/strict';
import type { ModelEndpoint } from '../client.js';
import {
  buildModelPickerOptions,
  modelPrefKey,
  rememberRecentModel,
  toggleFavoriteModel,
} from './model-picker.js';

const entries = [
  { label: 'gpt-6-luna', value: 'gpt-6-luna' },
  { label: 'deepseek-v4', value: 'deepseek-v4' },
  { label: 'muse-spark', value: 'muse-spark' },
  { label: 'claude-x', value: 'claude-x' },
];
const endpoints: ModelEndpoint[] = [
  { name: 'gpt-6-luna', provider: 'openai', reasoningEffort: 'high' },
  { name: 'deepseek-v4', provider: 'deepseek', reasoningEffort: 'medium', variants: { fast: { description: 'fast' } } },
  { name: 'claude-x', provider: 'anthropic' },
  { name: 'muse-spark', provider: 'deepseek', variant: 'fast' },
];

test('模型 Picker 默认：无收藏/最近时保持 provider 分组与原有 value 编码', () => {
  const options = buildModelPickerOptions(entries, endpoints, [], [], '', 'zh');
  assert.deepEqual(options.map((o) => [o.group ? 'G' : 'M', o.label, o.value]), [
    ['G', '[openai]', '__group__'],
    ['M', 'gpt-6-luna', 'openai\u0000gpt-6-luna'],
    ['G', '[deepseek]', '__group__'],
    ['M', 'deepseek-v4', 'deepseek\u0000deepseek-v4'],
    ['M', 'muse-spark', 'deepseek\u0000muse-spark'],
    ['G', '[anthropic]', '__group__'],
    ['M', 'claude-x', 'anthropic\u0000claude-x'],
  ]);
  assert.equal(options[1]?.right, 'effort:high');
  assert.equal(options[3]?.right, 'effort:medium');
  assert.equal(options[4]?.right, 'variant:fast');
  // 无 provider 时扁平列表（旧行为）
  const flat = buildModelPickerOptions([{ label: 'a', value: 'a' }, { label: 'b', value: 'b' }], undefined, [], [], '', 'zh');
  assert.deepEqual(flat.map((o) => o.value), ['a', 'b']);
});

test('模型 Picker 搜索：provider/model 多词匹配、收藏优先、空结果与中文标签', () => {
  const byProvider = buildModelPickerOptions(entries, endpoints, [], [], 'deepseek', 'zh');
  assert.deepEqual(byProvider.filter((o) => !o.group).map((o) => o.value), ['deepseek\u0000deepseek-v4', 'deepseek\u0000muse-spark']);
  assert.ok(byProvider.some((o) => o.group && o.label === '[deepseek]'));
  const multiToken = buildModelPickerOptions(entries, endpoints, [], [], 'deepseek spark', 'zh');
  assert.deepEqual(multiToken.filter((o) => !o.group).map((o) => o.value), ['deepseek\u0000muse-spark']);
  const favFirst = buildModelPickerOptions(entries, endpoints, ['anthropic/claude-x'], [], 'a', 'zh');
  // 匹配 "a"：openai(gpt-6-luna? label 不含 a；provider openai 含 a), deepseek(deepseek-v4, muse-spark 不含 a? provider deepseek 含 a), anthropic...
  assert.equal(favFirst.find((o) => !o.group)?.value, 'anthropic\u0000claude-x', '收藏命中优先');
  const none = buildModelPickerOptions(entries, endpoints, [], [], 'zzz', 'zh');
  assert.deepEqual(none, []);
  // 标签（中文/自定义 displayName）参与匹配
  const labeled = buildModelPickerOptions([{ label: '火花模型', value: 'muse-spark' }], endpoints, [], [], '火花', 'zh');
  assert.equal(labeled.find((o) => !o.group)?.value, 'deepseek\u0000muse-spark');
});

test('模型 Picker 分组：收藏/最近置顶并从其余分组剔除，最近去重且不含收藏', () => {
  const options = buildModelPickerOptions(
    entries,
    endpoints,
    ['deepseek/muse-spark'],
    ['openai/gpt-6-luna', 'deepseek/muse-spark', 'openai/gpt-6-luna', 'ghost/model'],
    '',
    'zh'
  );
  assert.deepEqual(options.map((o) => o.label), [
    '[收藏]',
    'muse-spark',
    '[最近]',
    'gpt-6-luna',
    '[deepseek]',
    'deepseek-v4',
    '[anthropic]',
    'claude-x',
  ]);
  // 收藏 model 仍保留 provider 分组中的 value 编码；其余分组不再重复 deepseek 模型
  assert.equal(options[1]?.value, 'deepseek\u0000muse-spark');
  assert.equal(options[1]?.right?.includes('★'), true);
  assert.equal(options[3]?.value, 'openai\u0000gpt-6-luna');
  const enOptions = buildModelPickerOptions(entries, endpoints, ['anthropic/claude-x'], ['openai/gpt-6-luna'], '', 'en');
  assert.deepEqual(enOptions.filter((o) => o.group).map((o) => o.label), ['[Favorites]', '[Recent]', '[deepseek]']);
});

test('模型偏好：键规范化、收藏切换、最近列表上限与去重', () => {
  assert.equal(modelPrefKey('wanmei\u0000gpt-6-luna'), 'wanmei/gpt-6-luna');
  assert.equal(modelPrefKey('plain'), 'plain');
  assert.deepEqual(toggleFavoriteModel([], 'a/b'), ['a/b']);
  assert.deepEqual(toggleFavoriteModel(['a/b', 'c/d'], 'c/d'), ['a/b']);
  assert.deepEqual(toggleFavoriteModel(['a/b'], 'c/d'), ['c/d', 'a/b']);
  assert.deepEqual(rememberRecentModel(['a'], 'b'), ['b', 'a']);
  assert.deepEqual(rememberRecentModel(['a', 'b', 'c'], 'b'), ['b', 'a', 'c']);
  const many = Array.from({ length: 12 }, (_, i) => `m${i}`);
  assert.deepEqual(rememberRecentModel(many, 'new', 10), ['new', ...many.slice(0, 9)]);
});
