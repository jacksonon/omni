/** TUI 转录工具回归：OpenCode Find（<leader>f / super+f 增量查找 + 导航）与 Codex 选择模式/语义复制/原始输出。 */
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
import type { RunOptions } from '../src/agent/types.js';

const pause = (ms = 0): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
interface ProbeKey extends TuiKey { prevented: boolean }
function key(name: string, sequence = '', mods: Partial<Pick<TuiKey, 'ctrl' | 'meta' | 'shift' | 'super' | 'option'>> = {}): ProbeKey {
  return { name, sequence, ...mods, prevented: false, preventDefault() { this.prevented = true; }, stopPropagation() {} } as ProbeKey;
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
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'omni-tui-transcript-'));
  const prevXdg = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = tmpDir;
  const configFile = path.join(tmpDir, 'omni.json');
  fs.writeFileSync(configFile, '{}\n');
  const test = await createTestRenderer({ width: 100, height: 30 });
  const state = createTuiState();
  state.themeMode = 'dark';
  state.language = 'zh';
  state.model = 'mock';
  pushLine(state, { kind: 'user', text: '请找 Keyword 两次：keyword' });
  pushLine(state, { kind: 'answer', text: '## 标题\n\n**粗体** 与 `code`\n\n结束 KEYWORD' });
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
    { role: 'user', content: '请找 Keyword 两次：keyword' },
    { role: 'assistant', content: '## 标题\n\n**粗体** 与 `code`\n\n结束 KEYWORD' },
  ];
  const runOpts = {
    models: [{ name: 'mock', provider: 'probe' }],
    tools: [],
    context: { autoMemory: false },
    cfg: {
      sources: [configFile],
      tools: [],
      keybinds: { 'prompt.stash': 'f7', 'prompt.stash.pop': 'f8', 'prompt.stash.list': 'f9' },
    },
  } as unknown as RunOptions;
  const copied: string[] = [];
  state.copyText = (text) => { copied.push(text); };
  try {
    const interaction = runTuiInteractive({} as never, 'mock', messages, runOpts, out, session, state);
    await waitFor(() => keyHandler !== null && exitHandler !== null, 'interactive 注册 handler');
    await pause(20);
    const sendKey = (k: TuiKey): void => { assert.ok(keyHandler); keyHandler!(k); };
    const typeText = (s: string): void => {
      for (const ch of s) sendKey(key(ch, ch));
    };

    // 1) OpenCode <leader>f（Ctrl+X f）打开 Find；输入 keyword 增量匹配 3 处；状态栏显示 Find 计数；输入框草稿不动
    tree.input!.setText('草稿保留');
    sendKey(key('x', '\x18', { ctrl: true }));
    sendKey(key('f', 'f'));
    await pause(20);
    assert.ok(state.find, 'Ctrl+X f 应打开 Find');
    typeText('keyword');
    await pause(20);
    assert.equal(state.find?.query, 'keyword');
    assert.equal(state.find?.index, 0);
    await paint();
    const findFrame = test.captureCharFrame();
    assert.ok(findFrame.includes('1 / 3') && findFrame.includes('Find:'), `状态栏应显示 Find 计数: ${findFrame.slice(-240)}`);
    assert.equal(tree.input!.plainText, '草稿保留', 'Find 输入不得污染主输入框');
    // Enter 下一个、Shift+Enter 上一个、Esc 关闭
    sendKey(key('return'));
    assert.equal(state.find?.index, 1);
    sendKey(key('up'));
    assert.equal(state.find?.index, 0);
    sendKey(key('escape'));
    assert.equal(state.find, null);
    // 2) super+f 也打开 Find（OpenCode session.find 默认 super+f）
    sendKey(key('f', 'f', { super: true }));
    assert.ok(state.find, 'Super+F 应打开 Find');
    sendKey(key('escape'));
    assert.equal(state.find, null);

    // 3) F6 进入键盘选区（默认从最后一行开始）；↑/j 移动；y 复制 Markdown；h 复制 HTML
    sendKey(key('f6'));
    await pause(20);
    assert.ok(state.kbSelect, 'F6 应进入选区模式');
    assert.equal(state.kbSelect.focus, 1);
    sendKey(key('k'));
    assert.equal(state.kbSelect.focus, 0);
    sendKey(key('j'));
    assert.equal(state.kbSelect.focus, 1);
    await paint();
    const selectFrame = test.captureCharFrame();
    assert.ok(selectFrame.includes('Select · 行 2-2/2'), `选区状态栏: ${selectFrame.slice(-240)}`);
    sendKey(key('y', 'y'));
    await pause(20);
    assert.equal(state.kbSelect, null);
    assert.equal(copied.length, 1);
    assert.ok(copied[0]!.includes('## 标题') && copied[0]!.includes('**粗体**'), '语义复制应保留 Markdown 源文本');
    assert.ok(state.toast?.text.includes('Markdown'), state.toast?.text);
    // 再次 F6 → 选整段（k 到第一行）→ h 复制 HTML
    sendKey(key('f6'));
    sendKey(key('k'));
    sendKey(key('h', 'h'));
    await pause(20);
    assert.equal(copied.length, 2);
    assert.ok(copied[1]!.includes('<h2>标题</h2>') && copied[1]!.includes('<strong>粗体</strong>') && copied[1]!.includes('<p>请找 Keyword 两次：keyword</p>'), copied[1]);
    assert.ok(state.toast?.text.includes('HTML'), state.toast?.text);
    // Esc 取消选区
    sendKey(key('f6'));
    assert.ok(state.kbSelect);
    sendKey(key('escape'));
    assert.equal(state.kbSelect, null);

    // 4) Alt+R / Option+R 切换原始输出模式（Codex toggle_raw_output 对等）：状态栏 [RAW] 前缀 + toast
    sendKey(key('r', 'r', { meta: true }));
    await pause(20);
    assert.equal(state.rawMode, true);
    assert.ok(state.toast?.text.includes('原始输出模式：开'), state.toast?.text);
    state.status = '就绪';
    await paint();
    assert.ok(test.captureCharFrame().includes('[RAW] 就绪'), test.captureCharFrame().slice(-240));
    sendKey(key('r', 'r', { meta: true }));
    assert.equal(state.rawMode, false);
    assert.ok(state.toast?.text.includes('原始输出模式：关'));

    // 5) Prompt Stash（OpenCode prompt.stash 对等，默认未绑定；配置 F7/F8/F9）：
    //    F7 暂存当前输入并清空；F8 取出最近暂存（草稿先暂存不覆盖）；F9 列表命令面板
    const stashFile = path.join(tmpDir, 'omni', 'prompt-stash.jsonl');
    tree.input!.setText('暂存内容');
    sendKey(key('f7'));
    await waitFor(() => tree.input!.plainText === '', 'F7 暂存并清空输入');
    assert.ok(fs.existsSync(stashFile) && fs.readFileSync(stashFile, 'utf8').includes('暂存内容'));
    assert.ok(state.toast?.text.includes('已暂存'), state.toast?.text);
    tree.input!.setText('草稿保留');
    sendKey(key('f8'));
    await waitFor(() => tree.input!.plainText === '暂存内容', 'F8 取出暂存文本');
    assert.ok(state.toast?.text.includes('草稿已先暂存'), state.toast?.text);
    assert.ok(fs.readFileSync(stashFile, 'utf8').includes('草稿保留'), '当前草稿应先暂存而不是被覆盖');
    tree.input!.setText('');
    sendKey(key('f9'));
    await waitFor(() => state.cmdPanel?.title === '提示词暂存', 'F9 打开 stash 列表');
    assert.ok(state.cmdPanel?.lines.some((l) => l.includes('草稿保留')), JSON.stringify(state.cmdPanel?.lines));
    sendKey(key('escape'));
    await waitFor(() => state.cmdPanel === null, 'Esc 关闭列表');

    exitHandler!();
    await Promise.race([interaction, pause(1000)]);
    console.log('TUI transcript: session.find (<leader>f/super+f) incremental/find bar, F6 keyboard selection, semantic Markdown/HTML copy, Alt+R raw output, configurable Prompt Stash save/pop/list passed');
  } finally {
    if (prevXdg === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = prevXdg;
    fs.rmSync(tmpDir, { recursive: true, force: true });
    test.renderer.destroy?.();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
