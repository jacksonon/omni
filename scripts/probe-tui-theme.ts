/** TUI 跨端主题系统回归：命名主题目录/配置加载、搜索过滤、↑↓ 高亮即预览、Esc 还原、Enter 持久化到配置。 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ChatCompletionMessageParam } from 'openai/resources/chat/completions';
import { createTestRenderer } from '@opentui/core/testing';
import { runTuiInteractive } from '../src/tui/interactive.js';
import { TuiOutput } from '../src/tui/output.js';
import { mountTree, repaintTree, type TuiKey, type TuiSession } from '../src/tui/render.js';
import { createTuiState, pushLine } from '../src/tui/state.js';
import { themeFor } from '../src/tui/theme.js';
import { loadConfig } from '../src/config/index.js';
import type { RunOptions } from '../src/agent/types.js';

const pause = (ms = 0): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
interface ProbeKey extends TuiKey { prevented: boolean }
function key(name: string, sequence = '', mods: Partial<Pick<TuiKey, 'ctrl' | 'meta' | 'shift' | 'super' | 'option'>> = {}): ProbeKey {
  return { name, sequence, ...mods, prevented: false, preventDefault() { this.prevented = true; }, stopPropagation() {} } as ProbeKey;
}
async function waitFor(predicate: () => boolean, label: string, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await pause(5);
  }
  assert.fail(`等待超时：${label}`);
}

async function main(): Promise<void> {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'omni-tui-theme-'));
  const oldXdg = process.env.XDG_CONFIG_HOME;
  const oldCwd = process.cwd();
  process.env.XDG_CONFIG_HOME = tmpDir;
  process.chdir(tmpDir); // 隔离项目级 omni.json（避免持久化写入仓库本地配置）
  const configFile = path.join(tmpDir, 'omni', 'omni.json');
  fs.mkdirSync(path.dirname(configFile), { recursive: true });
  fs.writeFileSync(configFile, JSON.stringify({ model: 'mock', theme: { name: 'tokyonight', mode: 'dark' } }));
  fs.mkdirSync(path.join(tmpDir, 'omni', 'themes'), { recursive: true });
  fs.writeFileSync(path.join(tmpDir, 'omni', 'themes', 'forest.json'), JSON.stringify({
    name: 'Forest',
    dark: { bg: '#0b1e10', panel: '#16301c', text: '#e0ffe0', primary: '#44ff88' },
    light: { bg: '#f0fff4', panel: '#d8f0de', text: '#0b1e10', primary: '#1a7f4b' },
    tui: { dark: { footerBg: '#123456' } },
  }));

  const cfg = loadConfig();
  assert.equal(cfg.theme?.name, 'tokyonight');
  assert.equal(cfg.theme?.mode, 'dark');
  const test = await createTestRenderer({ width: 100, height: 32 });
  const state = createTuiState();
  state.language = 'zh';
  state.model = 'mock';
  pushLine(state, { kind: 'user', text: '你好' });
  pushLine(state, { kind: 'answer', text: '**主题** 测试' });
  const tree = mountTree(test.renderer, state, { withInput: true });
  let paintChain: Promise<void> = Promise.resolve();
  const paint = (): Promise<void> => {
    paintChain = paintChain.then(async () => {
      repaintTree(test.renderer, tree, state, { withInput: true });
      await test.renderOnce();
    });
    return paintChain;
  };
  let keyHandler: ((k: TuiKey) => void) | null = null;
  let exitHandler: (() => void) | null = null;
  const session = {
    input: tree.input, paint,
    onKeyPress: (cb: (k: TuiKey) => void) => { keyHandler = cb; return () => {}; },
    onExit: (cb: () => void) => { exitHandler = cb; return () => {}; },
  } as unknown as TuiSession;
  const out = new TuiOutput(state, { showThinking: true }, session);
  const messages: ChatCompletionMessageParam[] = [
    { role: 'user', content: '你好' }, { role: 'assistant', content: '**主题** 测试' },
  ];
  const runOpts = { models: [{ name: 'mock', provider: 'probe' }], tools: [], context: { autoMemory: false }, cfg } as unknown as RunOptions;
  try {
    const interaction = runTuiInteractive({} as never, 'mock', messages, runOpts, out, session, state);
    await waitFor(() => keyHandler !== null && exitHandler !== null, 'interactive 注册 handler');
    await pause(30);
    const sendKey = (k: TuiKey): void => { assert.ok(keyHandler); keyHandler!(k); };
    const typeText = (s: string): void => { for (const ch of s) sendKey(key(ch, ch)); };
    const submit = async (text: string): Promise<void> => {
      tree.input!.setText(text);
      tree.input!.submit();
      await pause(30);
      await paint();
    };

    // 1) 启动配置加载：config.theme.name/mode 生效 + 自定义主题目录发现（forest）
    assert.equal(state.themeName, 'tokyonight');
    assert.equal(state.themeMode, 'dark');
    const tok = themeFor(state);
    assert.equal(tok.background, '#1a1b26');
    assert.equal(tok.accentBlue, '#7aa2f7');
    assert.equal(tok.isLight, false);
    const cat = await import('../src/tui/theme.js').then((m) => m.getThemeCatalog());
    assert.ok(cat.some((d) => d.name === 'tokyonight' && d.source === 'builtin'));
    assert.ok(cat.some((d) => d.name === 'forest' && d.source === 'global' && d.label === 'Forest' && d.tuiDark?.footerBg === '#123456'));

    // 2) /settings theme 打开命名主题面板：搜索 'forest' 过滤 → 自动预览自定义主题（亮暗色板/原始 tui 覆盖生效）
    await submit('/settings theme');
    await waitFor(() => state.menu?.id === 'theme', '打开主题面板');
    assert.equal(state.menu?.selectedIndex, state.menu!.options.findIndex((o) => o.value === 'theme:tokyonight'));
    typeText('forest');
    await waitFor(() => state.menu?.query === 'forest', '主题搜索输入');
    assert.equal(state.themeName, 'forest');
    const forest = themeFor(state);
    assert.equal(forest.background, '#0b1e10');
    assert.equal(forest.footerBg, '#123456'); // tui.dark 原始覆盖优先于 compact panel
    assert.equal(forest.accentBlue, '#44ff88');
    assert.equal(forest.contentText, '#e0ffe0');
    await paint();
    const frame = test.captureCharFrame();
    assert.ok(frame.includes('主题') || frame.includes('Theme'), '渲染帧应包含主题面板标题');
    assert.ok(frame.includes('forest'), `渲染帧应显示过滤后的主题: ${frame.slice(-300)}`);
    assert.ok(frame.includes('/forest'), `标题应显示搜索查询: ${frame.slice(0, 500)}`);

    // Esc 预览不生效：还原启动时的 tokyonight/dark
    sendKey(key('escape'));
    await pause(20);
    assert.equal(state.menu, null);
    assert.equal(state.themeName, 'tokyonight');
    assert.equal(state.themeMode, 'dark');
    assert.equal(themeFor(state).background, '#1a1b26');

    // 3) 再开面板：↑ 高亮移动即预览（tokyonight 前一个命名主题）/ ↓ 返回; 再搜索 forest Enter 持久化
    await submit('/settings theme');
    await waitFor(() => state.menu?.id === 'theme', '再次打开主题面板');
    const beforeName = state.themeName;
    sendKey(key('up'));
    await pause(20);
    assert.notEqual(state.themeName, beforeName, '↑ 应移动并预览前一个命名主题');
    const previewName = state.themeName;
    assert.ok(state.menu && state.menu.options[state.menu.selectedIndex]?.value === `theme:${previewName}`);
    sendKey(key('escape'));
    await pause(20);
    assert.equal(state.themeName, 'tokyonight');

    await submit('/settings theme');
    await waitFor(() => state.menu?.id === 'theme', '第三次打开主题面板');
    typeText('forest');
    await waitFor(() => state.themeName === 'forest', '搜索预览 forest');
    sendKey(key('return'));
    await waitFor(() => state.menu === null, 'Enter 关闭主题面板');
    await waitFor(() => {
      try {
        const saved = JSON.parse(fs.readFileSync(configFile, 'utf8'));
        return saved?.theme?.name === 'forest' && saved?.theme?.mode === 'dark';
      } catch { return false; }
    }, 'theme 持久化到配置文件');
    const saved = JSON.parse(fs.readFileSync(configFile, 'utf8'));
    assert.equal(saved.model, 'mock', '持久化不得破坏其它配置字段');
    assert.deepEqual(saved.theme, { name: 'forest', mode: 'dark' });
    assert.equal(runOpts.cfg!.theme?.name, 'forest');

    // 4) 亮色模式 + 自定义主题亮色色板：配置加载后可切换模式（数字 2 = 亮色）并持久化 mode=light
    await submit('/settings theme');
    await waitFor(() => state.menu?.id === 'theme', '第四次打开主题面板');
    sendKey(key('2'));
    await waitFor(() => state.themeMode === 'light' && state.menu === null, '数字 2 切亮色');
    const forestLight = themeFor(state);
    assert.equal(forestLight.background, '#f0fff4');
    assert.equal(forestLight.contentText, '#0b1e10');
    assert.equal(forestLight.isLight, true);
    await waitFor(() => {
      try { return JSON.parse(fs.readFileSync(configFile, 'utf8'))?.theme?.mode === 'light'; } catch { return false; }
    }, 'mode=light 持久化');
    assert.deepEqual(JSON.parse(fs.readFileSync(configFile, 'utf8')).theme, { name: 'forest', mode: 'light' });

    exitHandler!();
    await Promise.race([interaction, pause(1000)]);
    console.log('TUI themes: catalog/config load, search/highlight-to-preview live palette, Esc restore, Enter persist theme.name/mode, custom theme dark/light + tui overrides passed');
  } finally {
    if (oldXdg === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = oldXdg;
    process.chdir(oldCwd);
    fs.rmSync(tmpDir, { recursive: true, force: true });
    test.renderer.destroy?.();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
