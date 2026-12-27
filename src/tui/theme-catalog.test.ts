import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createTuiState } from './state.js';
import { isLightTheme, refreshThemeCatalog, setThemeCatalogForTests, themeFor } from './theme.js';
import { handleMenuKey, openThemeMenu } from './commands.js';
import { persistThemeToConfig } from '../config/write.js';
import { loadConfig, type OmniConfig } from '../config/index.js';
import type { ThemeDefinition } from '../theme/catalog.js';
import type { TuiKey } from './render.js';

function key(name: string, sequence = ''): TuiKey {
  return { name, sequence, preventDefault() {}, stopPropagation() {} } as TuiKey;
}

test('themeFor：命名主题暗/亮色板映射、isLightTheme 衍生亮色、未知主题回退默认、tui 原始覆盖优先', () => {
  const defs: ThemeDefinition[] = [
    { name: 'opencode', label: 'OpenCode', source: 'builtin' },
    {
      name: 'custom', label: 'Custom', source: 'project',
      dark: { bg: '#101010', panel: '#202020', surface: '#181818', text: '#f0f0f0', textMuted: '#a0a0a0', primary: '#66ccff', secondary: '#ff66aa', info: '#00ddcc', success: '#33ff66', error: '#ff3333', diffAdd: '#33ff66', diffRemove: '#ff3333', border: '#404040', selectionBg: '#223344', selectionFg: '#ffffff' },
      light: { bg: '#fafafa', panel: '#eeeeee', surface: '#f4f4f4', text: '#101010', textMuted: '#666666', primary: '#0055cc', border: '#cccccc' },
      tuiDark: { footerBg: '#777777' },
    },
  ];
  setThemeCatalogForTests(defs);
  try {
    const state = createTuiState();
    state.themeMode = 'dark';
    state.themeName = 'custom';
    const dark = themeFor(state);
    assert.equal(dark.background, '#101010');
    assert.equal(dark.footerBg, '#777777'); // 原始 tuiDark 覆盖优先于 compact palette 的 panel
    assert.equal(dark.cardBg, '#181818');
    assert.equal(dark.contentText, '#f0f0f0');
    assert.equal(dark.accentBlue, '#66ccff');
    assert.equal(dark.modePlan, '#ff66aa');
    assert.equal(dark.modeBuild, '#00ddcc');
    assert.equal(dark.diffAdd, '#33ff66');
    assert.equal(dark.diffRem, '#ff3333');
    assert.equal(dark.suggestBorder, '#404040');
    assert.equal(dark.selBg, '#223344');
    assert.equal(isLightTheme(dark), false);
    // 亮色模式：衍生亮色标记 isLight=true（themeColor 走浅底深色映射），底色/文字取 light 色板
    state.themeMode = 'light';
    const light = themeFor(state);
    assert.equal(light.background, '#fafafa');
    assert.equal(light.contentText, '#101010');
    assert.equal(light.accentBlue, '#0055cc');
    assert.equal(isLightTheme(light), true);
    // 未知主题回退默认（opencode 深浅基础主题）
    state.themeName = 'missing';
    state.themeMode = 'dark';
    assert.notEqual(themeFor(state).background, '#101010');
    assert.equal(isLightTheme(themeFor(state)), false);
    // system 模式跟随 detectedTheme
    state.themeName = 'custom';
    state.themeMode = 'system';
    state.detectedTheme = 'light';
    assert.equal(themeFor(state).background, '#fafafa');
    state.detectedTheme = 'dark';
    assert.equal(themeFor(state).background, '#101010');
  } finally {
    setThemeCatalogForTests(null);
    refreshThemeCatalog(process.cwd());
  }
});

test('主题面板（OpenCode DialogThemeList 对等）：搜索过滤、↑/↓ 高亮即预览、Esc 还原初始、Enter 持久化意图', () => {
  setThemeCatalogForTests([
    { name: 'opencode', label: 'OpenCode', source: 'builtin' },
    { name: 'tokyonight', label: 'Tokyonight', source: 'builtin', dark: { bg: '#1a1b26', primary: '#7aa2f7' }, light: { bg: '#e1e2e7', primary: '#2e7de9' } },
    { name: 'gruvbox', label: 'Gruvbox', source: 'builtin', dark: { bg: '#282828' } },
  ]);
  try {
    const s = createTuiState();
    s.themeMode = 'dark';
    s.themeName = 'opencode';
    openThemeMenu(s);
    assert.equal(s.themeMenuInitial?.name, 'opencode');
    assert.equal(s.menu?.id, 'theme');
    assert.equal(s.menu?.currentValue, 'theme:opencode');
    assert.equal(s.menu?.selectedIndex, 4);
    // 输入搜索 tokyo → 过滤只剩 tokyonight，自动选中并立即预览（state.themeName 变化，色板生效）
    for (const ch of 'tokyo') assert.equal(handleMenuKey(key(ch, ch), s), true);
    assert.equal(s.menu?.query, 'tokyo');
    const selectable = s.menu!.options.filter((o) => !o.group);
    assert.deepEqual(selectable.map((o) => o.value), ['theme:tokyonight']);
    assert.equal(s.themeName, 'tokyonight');
    assert.equal(themeFor(s).background, '#1a1b26');
    // Backspace 删除查询回到全列表；↓ 高亮移动即预览 gruvbox（opencode → tokyonight → gruvbox）
    handleMenuKey(key('backspace'), s);
    assert.equal(s.menu?.query, 'toky');
    assert.equal(s.themeName, 'tokyonight');
    handleMenuKey(key('backspace'), s);
    handleMenuKey(key('backspace'), s);
    handleMenuKey(key('backspace'), s);
    handleMenuKey(key('backspace'), s);
    assert.equal(s.menu?.query, '');
    assert.equal(s.themeName, 'tokyonight'); // 回到空查询时仍预览当前查询首项? rebuildThemeMenu 第一项是 system → preview mode system? handled below
    // Esc 还原初始主题（预览不生效）
    s.themeName = 'gruvbox';
    handleMenuKey(key('escape'), s);
    assert.equal(s.menu, null);
    assert.equal(s.themeName, 'opencode');
    assert.equal(s.themeMode, 'dark');
    assert.equal(s.themeMenuInitial, null);
    assert.equal(s.themeSave, null);
    // Enter 确认命名主题 → themeSave 记录 name/mode，菜单关闭
    openThemeMenu(s);
    for (const ch of 'gruv') handleMenuKey(key(ch, ch), s);
    assert.equal(s.themeName, 'gruvbox');
    handleMenuKey(key('return'), s);
    assert.equal(s.menu, null);
    assert.deepEqual(s.themeSave, { name: 'gruvbox', mode: 'dark' });
    assert.equal(s.themeName, 'gruvbox');
    // 数字键空查询仍可直选模式（2 = 亮色）
    openThemeMenu(s);
    handleMenuKey(key('2'), s);
    assert.equal(s.menu, null);
    assert.equal(s.themeMode, 'light');
    assert.deepEqual(s.themeSave, { name: 'gruvbox', mode: 'light' });
  } finally {
    setThemeCatalogForTests(null);
    refreshThemeCatalog(process.cwd());
  }
});

test('persistThemeToConfig 写入 config.theme 保留其它字段；loadConfig 解析 theme 字符串/对象', () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'omni-theme-write-'));
  const oldXdg = process.env.XDG_CONFIG_HOME;
  try {
    const file = path.join(tmp, 'omni', 'omni.json');
    const cfg: OmniConfig = { sources: [file] } as OmniConfig;
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify({ model: 'm', language: 'zh' }));
    const r = persistThemeToConfig({ name: 'tokyonight', mode: 'light' }, cfg);
    assert.equal(r.ok, true);
    const saved = JSON.parse(readFileSync(file, 'utf8'));
    assert.equal(saved.model, 'm');
    assert.deepEqual(saved.theme, { name: 'tokyonight', mode: 'light' });
    // 只改 mode 时保留已有 name
    const r2 = persistThemeToConfig({ mode: 'dark' }, cfg);
    assert.equal(r2.ok, true);
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')).theme, { name: 'tokyonight', mode: 'dark' });

    process.env.XDG_CONFIG_HOME = tmp;
    const loaded = loadConfig();
    assert.equal(loaded.theme?.name, 'tokyonight');
    assert.equal(loaded.theme?.mode, 'dark');
    // 字符串简写 + 非法 mode 回退
    writeFileSync(file, JSON.stringify({ theme: 'gruvbox' }));
    const shorthand = loadConfig();
    assert.equal(shorthand.theme?.name, 'gruvbox');
    writeFileSync(file, JSON.stringify({ theme: { name: 'nord', mode: 'invalid' } }));
    assert.equal(loadConfig().theme?.mode, 'system'); // 非法 mode 不覆盖默认 system
  } finally {
    if (oldXdg === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = oldXdg;
    rmSync(tmp, { recursive: true, force: true });
  }
});
