/** TUI 状态行面板 / 终端标题配置 / 模型 Picker 搜索收藏最近（OpenCode 对等）真实渲染交互回归。 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ChatCompletionMessageParam } from 'openai/resources/chat/completions';
import { createTestRenderer } from '@opentui/core/testing';
import { runTuiInteractive } from '../src/tui/interactive.js';
import { TuiOutput } from '../src/tui/output.js';
import { mountTree, repaintTree, type TuiKey, type TuiSession, type TuiTree } from '../src/tui/render.js';
import { createTuiState, pushLine } from '../src/tui/state.js';
import type { RunOptions } from '../src/agent/types.js';

const pause = (ms = 0): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

interface ProbeKey extends TuiKey { prevented: boolean }
function key(name: string, mods: Partial<Pick<TuiKey, 'ctrl' | 'meta' | 'shift' | 'super' | 'option'>> = {}, sequence = ''): ProbeKey {
  return {
    name,
    sequence,
    ...mods,
    prevented: false,
    preventDefault() { this.prevented = true; },
    stopPropagation() {},
  } as ProbeKey;
}
async function waitFor(predicate: () => boolean, label: string, timeoutMs = 1500): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await pause(5);
  }
  assert.fail(`等待超时：${label}`);
}

async function main(): Promise<void> {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'omni-tui-picker-'));
  const configFile = path.join(tmpDir, 'omni.json');
  fs.writeFileSync(configFile, '{}\n');
  const readConfig = (): Record<string, any> => JSON.parse(fs.readFileSync(configFile, 'utf8'));
  const endpoints = [
    { name: 'gpt-6-luna', provider: 'openai', reasoningEffort: 'high', baseURL: 'http://127.0.0.1:1/v1', apiKey: 'sk-probe' },
    { name: 'deepseek-v4', provider: 'deepseek', reasoningEffort: 'medium', baseURL: 'http://127.0.0.1:1/v1', apiKey: 'sk-probe' },
    { name: 'muse-spark', provider: 'deepseek', variant: 'fast', baseURL: 'http://127.0.0.1:1/v1', apiKey: 'sk-probe' },
    { name: 'claude-x', provider: 'anthropic', baseURL: 'http://127.0.0.1:1/v1', apiKey: 'sk-probe' },
  ];

  const test = await createTestRenderer({ width: 100, height: 32 });
  const state = createTuiState();
  state.themeMode = 'dark';
  state.language = 'zh';
  const tree: TuiTree = mountTree(test.renderer, state, { withInput: true });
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
    input: tree.input,
    paint,
    onKeyPress: (cb: (k: TuiKey) => void) => { keyHandler = cb; return () => {}; },
    onExit: (cb: () => void) => { exitHandler = cb; return () => {}; },
  } as unknown as TuiSession;
  const out = new TuiOutput(state, { showThinking: true }, session);
  const messages: ChatCompletionMessageParam[] = [
    { role: 'user', content: '你好' },
    { role: 'assistant', content: '你好' },
  ];
  const runOpts = {
    models: endpoints,
    tools: [],
    context: { autoMemory: false },
    cfg: { sources: [configFile], tui: { statusLine: ['io', 'model'] } },
  } as unknown as RunOptions;
  let interaction: Promise<void>;
  try {
    interaction = runTuiInteractive({} as never, 'gpt-6-luna', messages, runOpts, out, session, state);
    await waitFor(() => keyHandler !== null && exitHandler !== null, 'interactive 注册 handler');
    await pause(20);
    state.reasoningEffort = 'high';
    const sendKey = (k: TuiKey): void => {
      assert.ok(keyHandler, 'key handler 未注册');
      keyHandler!(k);
    };
    const submit = async (text: string): Promise<void> => {
      tree.input!.setText(text);
      tree.input!.submit();
      await pause(25);
      await paint();
    };

    // 1) tui.statusLine 初始化 + 自定义状态行渲染（仅 io/model 段，缺省目录段不显示）
    assert.deepEqual(state.statusLine, ['io', 'model']);
    pushLine(state, { kind: 'user', text: '你好' });
    state.tokens = { prompt: 1200, completion: 300, total: 1500 };
    state.model = 'gpt-6-luna';
    await paint();
    const customText = JSON.stringify(tree.metaCustom?.content ?? '');
    assert.ok(tree.metaCustom?.visible === true, '自定义状态行应可见');
    assert.ok(customText.includes('gpt-6-luna'), `状态行应含模型: ${customText}`);
    assert.ok(!customText.includes('/Users/'), '未启用 directory 段时不显示目录');

    // 2) /settings statusline 面板：空格开关 / ←→ 排序 / Enter 保存并持久化
    await submit('/settings statusline');
    await waitFor(() => state.menu?.id === 'statusline', '打开状态行面板');
    assert.deepEqual(state.statusLineDraft, ['io', 'model']);
    assert.equal(state.menu!.options.find((o) => o.value === 'io')?.right, '✓ 1');
    assert.equal(state.menu!.options.find((o) => o.value === 'model')?.right, '✓ 2');
    // selected 0 = directory；↓ 到 io 并空格关闭
    sendKey(key('down'));
    sendKey(key('space', {}, ' '));
    assert.deepEqual(state.statusLineDraft, ['model']);
    assert.equal(state.menu!.options.find((o) => o.value === 'io')?.right, '·');
    // ↓ 4 到 model? 当前 index1 io → model 在 index5：再按 4 次 down
    for (let i = 0; i < 4; i++) sendKey(key('down'));
    assert.equal(state.menu!.options[state.menu!.selectedIndex]?.value, 'model');
    // ↓ 到 effort 并空格启用
    sendKey(key('down'));
    assert.equal(state.menu!.options[state.menu!.selectedIndex]?.value, 'effort');
    sendKey(key('space', {}, ' '));
    assert.deepEqual(state.statusLineDraft, ['model', 'effort']);
    // ← 把 effort 排到 model 前面
    sendKey(key('left'));
    assert.deepEqual(state.statusLineDraft, ['effort', 'model']);
    // Enter 保存关闭并写回配置
    sendKey(key('return', {}, '\r'));
    await waitFor(() => state.menu === null, 'Enter 保存关闭状态行面板');
    assert.deepEqual(state.statusLine, ['effort', 'model']);
    await pause(80);
    assert.deepEqual(readConfig().tui?.statusLine, ['effort', 'model']);
    await paint();
    const afterCustom = JSON.stringify(tree.metaCustom?.content ?? '');
    assert.ok(afterCustom.includes('high') && afterCustom.includes('gpt-6-luna'), afterCustom);
    assert.ok(!afterCustom.includes('输入 1.2K'), '关闭 io 后不再显示 token 段');

    // Esc 取消：不保存草稿
    await submit('/settings statusline');
    await waitFor(() => state.menu?.id === 'statusline', '再次打开状态行面板');
    sendKey(key('down'));
    sendKey(key('space', {}, ' '));
    assert.deepEqual(state.statusLineDraft, ['effort', 'model', 'io']);
    sendKey(key('escape', {}, '\x1b'));
    await waitFor(() => state.menu === null, 'Esc 取消状态行面板');
    assert.deepEqual(state.statusLine, ['effort', 'model'], '取消不改变已保存配置');
    assert.equal(state.statusLineDraft, null);

    // 3) /model 面板：输入搜索、Ctrl+F 收藏、清空搜索、Esc 关闭持久化收藏
    await submit('/model');
    await waitFor(() => state.menu?.id === 'model', '打开模型面板');
    const allValues = state.menu!.options.filter((o) => !o.group).map((o) => o.value);
    assert.deepEqual(allValues, ['openai\u0000gpt-6-luna', 'deepseek\u0000deepseek-v4', 'deepseek\u0000muse-spark', 'anthropic\u0000claude-x']);
    assert.equal(state.menu!.options.find((o) => o.value === 'deepseek\u0000muse-spark')?.right, 'variant:fast');
    for (const ch of 'deep') sendKey(key(ch));
    assert.equal(state.menu!.query, 'deep');
    assert.deepEqual(state.menu!.options.filter((o) => !o.group).map((o) => o.value), ['deepseek\u0000deepseek-v4', 'deepseek\u0000muse-spark']);
    await paint();
    assert.ok(test.captureCharFrame().includes('/deep'), '模型面板标题应显示搜索词');
    // Ctrl+F 收藏高亮的 deepseek-v4
    sendKey(key('f', { ctrl: true }));
    assert.deepEqual(state.favoriteModels, ['deepseek/deepseek-v4']);
    assert.equal(state.modelPrefsSave, true);
    assert.ok(state.menu!.options.find((o) => o.value === 'deepseek\u0000deepseek-v4')?.right?.includes('★'));
    // 清空搜索（四次退格）→ 显示 [收藏] 分组
    for (let i = 0; i < 4; i++) sendKey(key('backspace'));
    assert.equal(state.menu!.query, '');
    const groupLabels = state.menu!.options.filter((o) => o.group).map((o) => o.label);
    assert.ok(groupLabels.includes('[收藏]'), JSON.stringify(groupLabels));
    assert.equal(state.menu!.options.filter((o) => !o.group)[0]?.value, 'deepseek\u0000deepseek-v4');
    // 搜索无匹配不崩溃并显示提示，再清空恢复
    for (const ch of 'zzz') sendKey(key(ch));
    assert.equal(state.menu!.options.length, 0);
    await paint();
    assert.ok(test.captureCharFrame().includes('没有匹配的模型'));
    for (let i = 0; i < 3; i++) sendKey(key('backspace'));
    assert.ok(state.menu!.options.some((o) => o.value === 'deepseek\u0000muse-spark'));
    // Esc 关闭菜单 → 持久化收藏
    sendKey(key('escape', {}, '\x1b'));
    await waitFor(() => state.menu === null, 'Esc 关闭模型面板');
    await pause(80);
    assert.deepEqual(readConfig().favoriteModels, ['deepseek/deepseek-v4']);

    // 4) 选择模型：最近使用更新并持久化 model/recentModels
    state.applyModelSwitch = () => {}; // 探针不建立真实网络客户端，仅验证菜单状态与持久化
    await submit('/model');
    await waitFor(() => state.menu?.id === 'model', '再次打开模型面板');
    for (const ch of 'muse') sendKey(key(ch));
    assert.deepEqual(state.menu!.options.filter((o) => !o.group).map((o) => o.value), ['deepseek\u0000muse-spark']);
    sendKey(key('return', {}, '\r'));
    await waitFor(() => state.menu === null, 'Enter 选择模型');
    assert.equal(state.model, 'muse-spark');
    assert.equal(state.modelProvider, 'deepseek');
    assert.equal(state.recentModels[0], 'deepseek/muse-spark');
    await pause(100);
    const cfgAfter = readConfig();
    assert.equal(cfgAfter.model, 'muse-spark');
    assert.deepEqual(cfgAfter.recentModels, ['deepseek/muse-spark']);
    assert.deepEqual(cfgAfter.favoriteModels, ['deepseek/deepseek-v4']);

    // 收尾
    assert.ok(exitHandler, 'exit handler 未注册');
    exitHandler!();
    await interaction;
    await paint();
    console.log('TUI picker extras: statusline panel/toggle/reorder/persist, model search/favorite/recent/no-match/persist passed');
  } finally {
    test.renderer.destroy();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
