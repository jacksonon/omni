import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  KEYMAP_ACTIONS,
  DEFAULT_LEADER,
  actionLabel,
  keyEventToChord,
  keybindConfigValue,
  matchKeymap,
  parseKeySpec,
  resolveKeymap,
  validateKeybind,
  withKeybindOverride,
} from './keymap.js';
import { TUI_SHORTCUTS } from './shortcuts.js';
import type { TuiKey } from './render.js';

const k = (name: string, mods: Partial<Pick<TuiKey, 'ctrl' | 'meta' | 'shift' | 'super' | 'option'>> = {}, sequence = ''): TuiKey => ({
  name,
  sequence,
  ...mods,
  preventDefault() {},
  stopPropagation() {},
});

test('默认 keymap：保留 Omni Ctrl+X 前缀快捷键与 OpenCode Ctrl+P/leader 语义', () => {
  const km = resolveKeymap();
  assert.equal(km.leader, DEFAULT_LEADER);
  assert.equal(km.leaderTimeout, 2000);
  assert.equal(km.conflicts.length, 0);
  assert.equal(km.errors.length, 0);
  // 既有 TUI_SHORTCUTS 的每个键在 keymap 默认绑定中仍指向同一斜杠命令
  for (const [key, command] of Object.entries(TUI_SHORTCUTS)) {
    const entry = [...km.leaderBindings.entries()].find(([chord]) => chord === parseKeySpec(key));
    assert.ok(entry, `默认 keymap 缺 <leader>${key}`);
    assert.equal(entry![1].command, command);
    assert.equal(entry![1].actionId, KEYMAP_ACTIONS.find((d) => d.command === command && d.id !== 'session.new' && d.id !== 'app.exit')!.id);
  }
  assert.equal(km.singleBindings.get('ctrl+p')?.special, 'palette');
  assert.equal(km.singleBindings.get('ctrl+shift+p')?.special, 'palette');
  assert.equal(km.singleBindings.get('super+k')?.special, 'palette');
  assert.equal(km.actions.leader[0], 'ctrl+x');
});

test('按键规范化：修饰键别名 / 大小写 shift / 标点 / 控制字符 sequence', () => {
  assert.equal(parseKeySpec('ctrl+shift+p'), 'ctrl+shift+p');
  assert.equal(parseKeySpec('Shift+Ctrl+P'), 'ctrl+shift+p');
  assert.equal(parseKeySpec('alt+enter'), 'meta+return');
  assert.equal(parseKeySpec('option+up'), 'meta+up');
  assert.equal(parseKeySpec('cmd+k'), 'super+k');
  assert.equal(parseKeySpec('escape'), 'escape');
  assert.equal(parseKeySpec('esc'), 'escape');
  assert.equal(parseKeySpec('?'), '?');
  assert.equal(parseKeySpec('G'), 'shift+g');
  assert.equal(parseKeySpec(''), null);
  assert.equal(parseKeySpec('ctrl+shift'), null);

  assert.equal(keyEventToChord(k('p', { ctrl: true })), 'ctrl+p');
  assert.equal(keyEventToChord(k('', { ctrl: true }, '\x10')), 'ctrl+p');
  assert.equal(keyEventToChord(k('P', { ctrl: true, shift: true })), 'ctrl+shift+p');
  assert.equal(keyEventToChord(k('G', { shift: true })), 'shift+g');
  assert.equal(keyEventToChord(k('?', { shift: true })), '?');
  assert.equal(keyEventToChord(k('escape', { meta: true }, '\x1b')), 'escape');
  assert.equal(keyEventToChord(k('k', { super: true })), 'super+k');
  assert.equal(keyEventToChord(k('shift')), null);
  assert.equal(keyEventToChord(k('', {}, '')), null);
});

test('leader 前缀匹配：ctrl+x 进入前缀，t 触发 /settings theme，Esc/未知键取消，Ctrl+P 全局', () => {
  const km = resolveKeymap();
  assert.deepEqual(matchKeymap(km, k('x', { ctrl: true }), false), { kind: 'leader' });
  assert.deepEqual(matchKeymap(km, k('t'), true), { kind: 'action', actionId: 'command.theme', command: '/settings theme', special: undefined });
  assert.deepEqual(matchKeymap(km, k('y'), true), { kind: 'action', actionId: 'messages.copy', command: '/copy', special: undefined });
  assert.deepEqual(matchKeymap(km, k('?', { shift: true }), true), { kind: 'action', actionId: 'help.show', command: '/settings help', special: undefined });
  assert.deepEqual(matchKeymap(km, k('escape'), true), { kind: 'cancel-leader' });
  assert.deepEqual(matchKeymap(km, k('a'), true), { kind: 'cancel-leader' });
  assert.deepEqual(matchKeymap(km, k('p', { ctrl: true }), false), { kind: 'action', actionId: 'command.palette.show', command: undefined, special: 'palette' });
  assert.deepEqual(matchKeymap(km, k('k', { super: true }), false), { kind: 'action', actionId: 'command.palette.show', command: undefined, special: 'palette' });
  // 新增 OpenCode 风格默认动作
  assert.deepEqual(matchKeymap(km, k('n'), true), { kind: 'action', actionId: 'session.new', command: '/new', special: undefined });
  assert.deepEqual(matchKeymap(km, k('q'), true), { kind: 'action', actionId: 'app.exit', command: '/exit', special: undefined });
});

test('配置覆盖：leader / 动作改键 / 解绑 none·false / 数组 / 非法项回退', () => {
  const km = resolveKeymap({
    leader: 'ctrl+space',
    'command.theme': '<leader>g',
    'messages.copy': false,
    'session.new': ['ctrl+n', 'alt+n'],
    'help.show': 'none',
    'variant.list': 'not-a-valid-key+extra',
  });
  assert.equal(km.leader, 'ctrl+space');
  assert.equal(km.actions['command.theme'].includes('<leader>g'), true);
  assert.equal(km.actions['messages.copy'].length, 0);
  assert.deepEqual(km.actions['session.new'], ['ctrl+n', 'meta+n']);
  assert.equal(km.actions['help.show'].length, 0);
  assert.ok(km.errors.some((e) => e.includes('not-a-valid-key')));
  // 原 <leader>t 不再绑定 theme（未被其他动作占用）
  assert.equal(km.leaderBindings.get('t'), undefined);
  assert.equal(km.leaderBindings.get('g')?.command, '/settings theme');
  assert.equal(km.singleBindings.get('meta+n')?.command, '/new');
  assert.equal(matchKeymap(km, k(' ', { ctrl: true }), false).kind, 'leader');
  assert.deepEqual(matchKeymap(km, k('t'), true), { kind: 'cancel-leader' });
});

test('冲突校验：配置覆盖优先于默认并记录 conflict；同优先级先到先得', () => {
  const override = resolveKeymap({ 'session.new': '<leader>y' });
  assert.equal(override.leaderBindings.get('y')?.actionId, 'session.new');
  assert.equal(override.actions['messages.copy'].length, 0);
  assert.ok(override.conflicts.some((c) => c.reason === 'override' && c.kept === 'session.new' && c.dropped === 'messages.copy'));

  const bothConfig = resolveKeymap({ 'session.new': 'ctrl+g', 'app.exit': 'ctrl+g' });
  assert.equal(bothConfig.singleBindings.get('ctrl+g')?.actionId, 'session.new');
  assert.equal(bothConfig.singleBindings.get('ctrl+g')?.command, '/new');
  assert.ok(bothConfig.conflicts.some((c) => c.reason === 'conflict' && c.kept === 'session.new' && c.dropped === 'app.exit'));
});

test('validateKeybind：撞键拒绝、同动作重绑允许、解绑允许、leader 不可解绑/不可占用已有键', () => {
  const km = resolveKeymap();
  const conflict = validateKeybind(km, 'session.new', 'ctrl+p');
  assert.equal(conflict.ok, false);
  if (!conflict.ok) assert.ok(conflict.error.includes('打开命令面板') && conflict.error.includes('ctrl+p'));
  const dup = validateKeybind(km, 'command.theme', 'ctrl+p');
  assert.equal(dup.ok, false);
  const same = validateKeybind(km, 'command.theme', 'shift+ctrl+x');
  assert.equal(same.ok, true);
  if (same.ok) assert.equal(same.binding, 'ctrl+shift+x');
  const unbind = validateKeybind(km, 'messages.copy', false);
  assert.deepEqual(unbind, { ok: true, binding: null });
  const leaderUnbind = validateKeybind(km, 'leader', false);
  assert.equal(leaderUnbind.ok, false);
  const leaderConflict = validateKeybind(km, 'leader', 'ctrl+p');
  assert.equal(leaderConflict.ok, false);
  const leaderOk = validateKeybind(km, 'leader', 'ctrl+a');
  assert.deepEqual(leaderOk, { ok: true, binding: 'ctrl+a' });
  const leaderSeq = validateKeybind(km, 'session.new', '<leader>g');
  assert.deepEqual(leaderSeq, { ok: true, binding: '<leader>g' });
  const invalid = validateKeybind(km, 'session.new', 'ctrl+');
  assert.equal(invalid.ok, false);
  const unknown = validateKeybind(km, 'no.such.action', 'ctrl+u');
  assert.equal(unknown.ok, false);
});

test('withKeybindOverride / keybindConfigValue / actionLabel', () => {
  const km = resolveKeymap();
  const next = withKeybindOverride(km, 'session.new', null);
  assert.equal(next['session.new'], false);
  assert.equal(km.overrides['session.new'], undefined, '不得修改原配置对象');
  assert.equal(keybindConfigValue('ctrl+n'), 'ctrl+n');
  assert.equal(keybindConfigValue(null), false);
  assert.equal(actionLabel('command.palette.show', 'zh'), '打开命令面板');
  assert.equal(actionLabel('command.palette.show', 'en'), 'Open command palette');
  assert.equal(actionLabel('unknown', 'zh'), 'unknown');
});
