import test from 'node:test';
import assert from 'node:assert/strict';
import { createTuiState } from './state.js';
import { buildModelVariantMenu, confirmMenu, openModelMenu } from './commands.js';
import { handleMenuKey } from './commands-menus.js';
import type { ModelEndpoint } from '../client.js';
import type { TuiKey } from './render.js';

function key(name: string, mods: Partial<Pick<TuiKey, 'shift' | 'ctrl'>> = {}): TuiKey {
  return { name, sequence: '', ...mods, preventDefault() {}, stopPropagation() {} } as TuiKey;
}

const endpoints: ModelEndpoint[] = [
  { name: 'alpha-1', provider: 'alpha', variants: { fast: { description: 'quick', reasoningEffort: 'low' }, deep: {} }, reasoningEffortOptions: ['low', 'high'] },
  { name: 'beta-1', provider: 'beta' },
  { name: 'alpha-2', provider: 'alpha' },
];

test('模型 Picker variant 同选（OpenCode DialogModel→DialogVariant）：命名 variants + 思考级别 + 默认项', () => {
  const state = createTuiState();
  state.modelEndpoints = endpoints;
  state.reasoningEffortOptions = ['low', 'high'];
  state.model = 'beta-1';
  state.reasoningEffort = 'high';
  // 切到有 variants 的模型且当前无有效变体 → 确认模型后打开二级变体面板
  let applied = 0;
  state.applyModelSwitch = () => {
    applied++;
    state.model = 'alpha-1';
    state.activeVariant = null;
    state.reasoningEffort = '';
    state.reasoningEffortOptions = ['low', 'high'];
  };
  openModelMenu(state, ['alpha-1', 'beta-1', 'alpha-2'], endpoints, 'beta-1');
  const idx = state.menu!.options.findIndex((o) => !o.group && o.value.includes('alpha-1'));
  state.menu!.selectedIndex = idx;
  confirmMenu(state);
  assert.equal(applied, 1);
  assert.equal(state.menu?.id, 'model-variant');
  assert.deepEqual(state.menu?.options.map((o) => o.value), ['__default__', 'low', 'high', 'variant:fast', 'variant:deep']);
  assert.equal(state.menu?.options[3]?.label, 'fast · quick · low');
  assert.equal(state.menu?.currentValue, '__default__');
  assert.equal(state.menu?.selectedIndex, 0);
  // 选命名 variant：设置 activeVariant + variantsSave 持久化意图
  state.menu!.selectedIndex = state.menu!.options.findIndex((o) => o.value === 'variant:deep');
  confirmMenu(state);
  assert.equal(state.menu, null);
  assert.equal(state.activeVariant, 'deep');
  assert.deepEqual(state.variantsSave, 'variant:deep');
  // 当前 variant 已有效：buildModelVariantMenu 返回 null（OpenCode cur && list.includes(cur) 直接关闭）
  assert.equal(buildModelVariantMenu(state, 'alpha', 'alpha-1'), null);
  // 选思考级别：清 activeVariant，记录 reasoningEffort + variantsSave
  state.activeVariant = null;
  state.reasoningEffort = '';
  const menu2 = buildModelVariantMenu(state, 'alpha', 'alpha-1')!;
  assert.ok(menu2);
  state.menu = menu2;
  state.menu.selectedIndex = state.menu.options.findIndex((o) => o.value === 'high');
  confirmMenu(state);
  assert.equal(state.activeVariant, null);
  assert.equal(state.reasoningEffort, 'high');
  assert.equal(state.variantsSave, 'high');
  assert.equal(buildModelVariantMenu(state, 'alpha', 'alpha-1'), null);
  // 默认项：清 activeVariant 并回到模型默认思考级别，不写 variantsSave
  state.activeVariant = 'deep';
  state.reasoningEffort = '';
  state.variantsSave = 'variant:deep';
  state.modelEndpoints = [{ ...endpoints[0]!, reasoningEffort: 'low' } as ModelEndpoint];
  const menu3 = buildModelVariantMenu(state, 'alpha', 'alpha-1')!;
  state.menu = menu3;
  // 当前 variant 已不在 named? deep 存在所以不会开面板；强制测试默认确认
  state.menu = {
    id: 'model-variant', title: '选择变体', currentValue: '__default__', selectedIndex: 0, scrollTop: 0,
    options: [{ label: '默认', value: '__default__' }, { label: 'deep', value: 'variant:deep' }],
  };
  confirmMenu(state);
  assert.equal(state.activeVariant, null);
  assert.equal(state.reasoningEffort, 'low');
  assert.equal(state.variantsSave, null);
});

test('模型 Picker Provider 切换：Tab/Shift+Tab 循环 全部 → provider 分组过滤', () => {
  const state = createTuiState();
  state.modelEndpoints = endpoints;
  state.model = 'beta-1';
  openModelMenu(state, ['alpha-1', 'beta-1', 'alpha-2'], endpoints, 'beta-1');
  assert.equal(state.menu?.providerFilter, '');
  handleMenuKey(key('tab'), state);
  assert.equal(state.menu?.providerFilter, 'alpha');
  assert.equal(state.menu?.title, '模型 · alpha');
  let values = state.menu!.options.filter((o) => !o.group).map((o) => o.value);
  assert.ok(values.length === 2 && values.every((v) => v.includes('alpha')), JSON.stringify(values));
  handleMenuKey(key('tab'), state);
  assert.equal(state.menu?.providerFilter, 'beta');
  values = state.menu!.options.filter((o) => !o.group).map((o) => o.value.split('\u0000').pop() ?? '');
  assert.deepEqual(values, ['beta-1']);
  handleMenuKey(key('tab'), state);
  assert.equal(state.menu?.providerFilter, '');
  assert.equal(state.menu?.title, '模型');
  values = state.menu!.options.filter((o) => !o.group).map((o) => o.value);
  assert.equal(values.length, 3);
  handleMenuKey(key('tab', { shift: true }), state);
  assert.equal(state.menu?.providerFilter, 'beta');
  assert.deepEqual(state.menu!.options.filter((o) => !o.group).map((o) => o.value.split('\u0000').pop()), ['beta-1']);
});
