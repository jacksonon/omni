import test from 'node:test';
import assert from 'node:assert/strict';
import { applyTuiTerminalTitle, opencodeTerminalTitle, tuiTerminalTitle } from './terminal-title.js';

test('OpenCode 终端标题：无标题 Omni，有标题 Omni | 标题，>40 截断为 37+…', () => {
  assert.equal(opencodeTerminalTitle(null), 'Omni');
  assert.equal(opencodeTerminalTitle(undefined), 'Omni');
  assert.equal(opencodeTerminalTitle('   '), 'Omni');
  assert.equal(opencodeTerminalTitle('Fix bug'), 'Omni | Fix bug');
  assert.equal(opencodeTerminalTitle('  A   B  '), 'Omni | A B');
  const exact40 = 'x'.repeat(40);
  assert.equal(opencodeTerminalTitle(exact40), `Omni | ${exact40}`);
  const long41 = 'y'.repeat(41);
  const clipped = opencodeTerminalTitle(long41);
  assert.equal(clipped, `Omni | ${'y'.repeat(37)}…`);
  assert.equal(Array.from(clipped.slice('Omni | '.length)).length, 38);
});

test('TUI 终端标题配置：terminal.title=false 时返回 null 且不写入；clear 也受开关约束', () => {
  const enabled = { terminal: undefined } as never;
  assert.equal(tuiTerminalTitle('Session', enabled), 'Omni | Session');
  assert.equal(tuiTerminalTitle('Session', { terminal: { title: false } } as never), null);
  // 非 TTY 环境下 setTerminalTitle 是 no-op，断言返回值语义即可
  assert.equal(applyTuiTerminalTitle('Session', enabled), 'Omni | Session');
  assert.equal(applyTuiTerminalTitle('Session', enabled, { clear: true }), '');
  assert.equal(applyTuiTerminalTitle('Session', { terminal: { title: false } } as never), null);
  assert.equal(applyTuiTerminalTitle('Session', { terminal: { title: false } } as never, { clear: true }), null);
});
