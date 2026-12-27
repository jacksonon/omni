import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  BUILTIN_THEMES,
  DEFAULT_THEME_NAME,
  discoverCustomThemes,
  getAllThemeDefinitions,
  parseThemeDefinition,
  serializableThemeDefinition,
} from './catalog.js';

test('parseThemeDefinition：OpenCode V1（字符串与 {dark,light} 值）/ V2 desktop palette / 原生紧凑色板 / 损坏返回 null', () => {
  const v1 = parseThemeDefinition('custom-v1', {
    name: 'Custom V1',
    theme: {
      primary: '#112233',
      text: { dark: '#eeeeee', light: '#111111' },
      background: { dark: '#000000', light: '#ffffff' },
      backgroundPanel: '#222222',
      diffAdded: '#00ff00',
      diffRemoved: '#ff0000',
    },
  });
  assert.ok(v1);
  assert.equal(v1!.label, 'Custom V1');
  assert.equal(v1!.dark?.primary, '#112233');
  assert.equal(v1!.dark?.text, '#eeeeee');
  assert.equal(v1!.light?.text, '#111111');
  assert.equal(v1!.dark?.bg, '#000000');
  assert.equal(v1!.dark?.panel, '#222222');
  assert.equal(v1!.dark?.diffAdd, '#00ff00');
  assert.equal(v1!.dark?.diffRemove, '#ff0000');

  const v2 = parseThemeDefinition('desktop', {
    name: 'Tokyonight',
    light: { palette: { neutral: '#e1e2e7', ink: '#273153', primary: '#2e7de9', diffDelete: '#c94060' } },
    dark: { palette: { neutral: '#1a1b26', ink: '#c0caf5', primary: '#7aa2f7', diffDelete: '#f7768e', accent: '#ff9e64' } },
  });
  assert.equal(v2!.light?.bg, '#e1e2e7');
  assert.equal(v2!.dark?.bg, '#1a1b26');
  assert.equal(v2!.dark?.text, '#c0caf5');
  assert.equal(v2!.dark?.primary, '#7aa2f7');
  assert.equal(v2!.dark?.diffRemove, '#f7768e');
  assert.equal(v2!.dark?.accent, '#ff9e64');

  const native = parseThemeDefinition('native', {
    dark: { bg: '#101010', text: '#fafafa', primary: '#66ccff' },
    light: { bg: '#fafafa', text: '#101010' },
    tui: { dark: { footerBg: '#202020' }, light: { footerBg: '#dddddd' } },
  });
  assert.equal(native!.dark?.bg, '#101010');
  assert.equal(native!.tuiDark?.footerBg, '#202020');
  assert.equal(native!.tuiLight?.footerBg, '#dddddd');
  assert.equal(parseThemeDefinition('empty', { foo: 'bar' }), null);
  assert.equal(parseThemeDefinition('bad', null), null);
});

test('discoverCustomThemes / getAllThemeDefinitions：全局 opencode→omni、项目 .opencode→.omni 依次覆盖；内置列表与可序列化', () => {
  const oldXdg = process.env.XDG_CONFIG_HOME;
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'omni-theme-cat-'));
  try {
    const xdg = path.join(tmp, 'xdg');
    const cwd = path.join(tmp, 'proj');
    process.env.XDG_CONFIG_HOME = xdg;
    const writeTheme = (dir: string, file: string, raw: unknown) => {
      mkdirSync(dir, { recursive: true });
      writeFileSync(path.join(dir, file), typeof raw === 'string' ? raw : JSON.stringify(raw));
    };
    writeTheme(path.join(xdg, 'opencode', 'themes'), 'shared.json', { dark: { bg: '#111111' } });
    writeTheme(path.join(xdg, 'omni', 'themes'), 'shared.json', { dark: { bg: '#222222' } });
    writeTheme(path.join(xdg, 'omni', 'themes'), 'broken.json', '{bad json');
    writeTheme(path.join(cwd, '.opencode', 'themes'), 'shared.json', { dark: { bg: '#333333' } });
    writeTheme(path.join(cwd, '.omni', 'themes'), 'shared.json', { name: 'Shared Project', dark: { bg: '#444444' }, light: { bg: '#eeeeee' } });
    writeTheme(path.join(cwd, '.omni', 'themes'), 'mine.json', { dark: { primary: '#abcdef' } });
    // 内置同名主题可被自定义覆盖
    writeTheme(path.join(cwd, '.omni', 'themes'), 'nord.json', { dark: { bg: '#010203' } });

    const custom = discoverCustomThemes(cwd);
    const shared = custom.find((d) => d.name === 'shared');
    assert.equal(shared?.source, 'project');
    assert.equal(shared?.label, 'Shared Project');
    assert.equal(shared?.dark?.bg, '#444444');
    assert.equal(shared?.light?.bg, '#eeeeee');
    const mine = custom.find((d) => d.name === 'mine');
    assert.equal(mine?.dark?.primary, '#abcdef');
    const nord = custom.find((d) => d.name === 'nord');
    assert.equal(nord?.dark?.bg, '#010203');

    const defs = getAllThemeDefinitions(cwd);
    assert.equal(defs[0]!.name, DEFAULT_THEME_NAME);
    for (const name of ['tokyonight', 'gruvbox', 'catppuccin', 'nord', 'dracula']) {
      assert.ok(defs.some((d) => d.name === name), `内置主题缺 ${name}`);
      assert.ok(BUILTIN_THEMES.some((d) => d.name === name));
    }
    assert.equal(defs.find((d) => d.name === 'nord')?.source, 'project');
    assert.equal(defs.find((d) => d.name === 'shared')?.source, 'project');
    assert.ok(defs.some((d) => d.name === 'mine'));
    const ser = serializableThemeDefinition(defs[0]!);
    assert.equal('tuiDark' in ser, false);
    assert.equal(ser.name, 'opencode');
    // 恢复 XDG
    if (oldXdg === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = oldXdg;
  } finally {
    if (oldXdg === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = oldXdg;
    rmSync(tmp, { recursive: true, force: true });
  }
});
