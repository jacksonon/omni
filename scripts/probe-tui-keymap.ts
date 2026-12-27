/** TUI 可配置 keymap（OpenCode keybinds/leader 对等）真实渲染与交互回归：无 API key、临时配置文件。 */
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

interface ProbeKey extends TuiKey {
  prevented: boolean;
}
function key(
  name: string,
  sequence = '',
  mods: Partial<Pick<TuiKey, 'ctrl' | 'meta' | 'shift' | 'super' | 'option'>> = {},
): ProbeKey {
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
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'omni-tui-keymap-'));
  const configFile = path.join(tmpDir, 'omni.json');
  fs.writeFileSync(configFile, '{}\n');
  const readConfig = (): Record<string, any> => JSON.parse(fs.readFileSync(configFile, 'utf8'));

  const test = await createTestRenderer({ width: 96, height: 30 });
  const state = createTuiState();
  state.themeMode = 'dark';
  state.language = 'zh';
  state.model = 'mock';
  pushLine(state, { kind: 'user', text: '你好' });
  pushLine(state, { kind: 'answer', text: '你好，有什么可以帮你？' });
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
    input: tree.input,
    paint,
    onKeyPress: (cb: (k: TuiKey) => void) => { keyHandler = cb; return () => {}; },
    onExit: (cb: () => void) => { exitHandler = cb; return () => {}; },
  } as unknown as TuiSession;
  const out = new TuiOutput(state, { showThinking: true }, session);
  const messages: ChatCompletionMessageParam[] = [
    { role: 'user', content: '你好' },
    { role: 'assistant', content: '你好，有什么可以帮你？' },
  ];
  const runOpts = {
    models: [{ name: 'mock', provider: 'probe' }],
    tools: [],
    context: { autoMemory: false },
    cfg: { sources: [configFile], leader: { timeout: 200 }, tools: [] },
  } as unknown as RunOptions;
  let interaction: Promise<void>;
  try {
    interaction = runTuiInteractive({} as never, 'mock', messages, runOpts, out, session, state);
    await waitFor(() => keyHandler !== null && exitHandler !== null, 'interactive 注册 handler');
    await pause(20);
    const sendKey = (k: TuiKey): void => {
      assert.ok(keyHandler, 'key handler 未注册');
      keyHandler!(k);
    };
    const submit = async (text: string): Promise<void> => {
      tree.input!.setText(text);
      tree.input!.submit();
      await pause(20);
      await paint();
    };

    // 1) 默认 keymap：Ctrl+X leader → 状态栏提示 → t 打开主题面板（保留既有 Ctrl+X 快捷键）
    assert.equal(state.keymap.leader, 'ctrl+x');
    sendKey(key('x', '\x18', { ctrl: true }));
    assert.equal(state.shortcutPrefix, true, 'Ctrl+X 应进入 leader 前缀');
    assert.ok(state.status.includes('Ctrl-X') && state.status.includes('t 主题'), `前缀提示应含 Ctrl-X: ${state.status}`);
    sendKey(key('t', 't'));
    await waitFor(() => state.menu?.id === 'theme', 'leader t 打开主题面板');
    assert.equal(state.shortcutPrefix, false, '命中绑定后应退出前缀');
    assert.equal(state.status, '', '命中后状态栏提示应清空');
    await paint();
    sendKey(key('escape', '\x1b'));
    await waitFor(() => state.menu === null, 'Esc 关闭主题面板');

    // 2) 默认 Ctrl+P 命令面板（含控制字符 sequence 形态）
    sendKey(key('', '\x10', { ctrl: true }));
    assert.ok(state.palette, 'Ctrl+P（控制字符 sequence）应打开命令面板');
    await paint();
    sendKey(key('escape', '\x1b'));
    await waitFor(() => state.palette === null, 'Esc 关闭命令面板');

    // 3) leader 超时自动取消（OpenCode timed leader）
    sendKey(key('x', '\x18', { ctrl: true }));
    assert.equal(state.shortcutPrefix, true);
    await pause(280);
    assert.equal(state.shortcutPrefix, false, 'leader 超时后应自动取消前缀');
    assert.equal(state.status, '', 'leader 超时后应清空状态栏提示');

    // 4) /keymap 面板：列出 leader / 动作 / 当前绑定；选择动作进入捕获态
    await submit('/keymap');
    await waitFor(() => state.menu?.id === 'keymap', '/keymap 打开快捷键面板');
    const kmMenu = state.menu!;
    assert.equal(kmMenu.options[0]?.value, 'leader');
    assert.equal(kmMenu.options[0]?.right, 'ctrl+x');
    const paletteOpt = kmMenu.options.find((o) => o.value === 'command.palette.show');
    assert.ok(paletteOpt?.right?.includes('ctrl+p') && paletteOpt?.right?.includes('super+k'));
    const newIdx = kmMenu.options.findIndex((o) => o.value === 'session.new');
    assert.ok(newIdx > 0);
    assert.equal(kmMenu.options[newIdx]?.right, '<leader>n');
    kmMenu.selectedIndex = newIdx;
    sendKey(key('return', '\r'));
    await waitFor(() => state.keymapCapture === 'session.new', '选中动作进入按键捕获态');
    assert.ok(state.toast?.text.includes('新建会话'), `捕获提示应含动作名: ${state.toast?.text}`);

    // 5) 捕获冲突键 Ctrl+P → 拒绝并保持捕获态（不覆盖命令面板绑定）
    sendKey(key('p', '\x10', { ctrl: true }));
    await pause(10);
    assert.equal(state.keymapCapture, 'session.new', '冲突后保持捕获态');
    assert.equal(state.toast?.type, 'error');
    assert.ok(state.toast?.text.includes('打开命令面板'), `冲突提示应含占用动作: ${state.toast?.text}`);
    assert.deepEqual(state.keymap.actions['session.new'], ['<leader>n']);
    assert.equal(state.keymap.singleBindings.get('ctrl+p')?.special, 'palette');

    // 6) 捕获 Ctrl+N → 保存到 state.keymap 与配置文件
    sendKey(key('n', '\x0e', { ctrl: true }));
    await waitFor(() => state.keymapCapture === null, '合法按键完成捕获');
    assert.equal(state.keymap.singleBindings.get('ctrl+n')?.actionId, 'session.new');
    assert.equal(state.keymap.singleBindings.get('ctrl+n')?.command, '/new');
    assert.equal(readConfig().keybinds?.['session.new'], 'ctrl+n', '应写入临时配置 keybinds.session.new');
    assert.equal(state.toast?.type, 'success');
    assert.ok(state.toast?.text.includes('已保存快捷键') && state.toast?.text.includes('ctrl+n'));

    // 7) 改绑 command.theme → Ctrl+G，并用新键触发主题面板
    await submit('/keymap');
    await waitFor(() => state.menu?.id === 'keymap', '/keymap 再次打开');
    const themeIdx = state.menu!.options.findIndex((o) => o.value === 'command.theme');
    state.menu!.selectedIndex = themeIdx;
    sendKey(key('return', '\r'));
    await waitFor(() => state.keymapCapture === 'command.theme', '进入主题快捷键捕获');
    sendKey(key('g', '\x07', { ctrl: true }));
    await waitFor(() => state.keymapCapture === null, '主题快捷键捕获完成');
    assert.equal(state.keymap.singleBindings.get('ctrl+g')?.command, '/settings theme');
    assert.equal(readConfig().keybinds?.['command.theme'], 'ctrl+g');
    sendKey(key('g', '\x07', { ctrl: true }));
    await waitFor(() => state.menu?.id === 'theme', '新绑定 Ctrl+G 触发主题面板');
    await paint();
    sendKey(key('escape', '\x1b'));
    await waitFor(() => state.menu === null, '关闭主题面板');

    // 8) Backspace 解绑 messages.copy → 配置写 false；leader y 不再触发 /copy
    await submit('/keymap');
    await waitFor(() => state.menu?.id === 'keymap', '/keymap 第三次打开');
    const copyIdx = state.menu!.options.findIndex((o) => o.value === 'messages.copy');
    state.menu!.selectedIndex = copyIdx;
    sendKey(key('return', '\r'));
    await waitFor(() => state.keymapCapture === 'messages.copy', '进入复制快捷键捕获');
    sendKey(key('backspace', '\x7f'));
    await waitFor(() => state.keymapCapture === null, 'Backspace 解绑完成');
    assert.deepEqual(state.keymap.actions['messages.copy'], []);
    assert.equal(readConfig().keybinds?.['messages.copy'], false);
    assert.ok(state.toast?.text.includes('已解绑'));
    sendKey(key('x', '\x18', { ctrl: true }));
    assert.equal(state.shortcutPrefix, true);
    sendKey(key('y', 'y'));
    await pause(20);
    assert.equal(state.menu?.id === 'copy', false, '解绑后 leader y 不应打开 /copy');
    assert.equal(state.shortcutPrefix, false);

    // 9) 捕获 leader 改为 Ctrl+Space：旧 Ctrl+X 失效，新 leader + s 打开设置菜单
    await submit('/keymap');
    await waitFor(() => state.menu?.id === 'keymap', '/keymap 第四次打开');
    const leaderIdx = state.menu!.options.findIndex((o) => o.value === 'leader');
    assert.equal(leaderIdx, 0);
    state.menu!.selectedIndex = leaderIdx;
    sendKey(key('return', '\r'));
    await waitFor(() => state.keymapCapture === 'leader', '进入 leader 捕获');
    sendKey(key(' ', ' ', { ctrl: true }));
    await waitFor(() => state.keymapCapture === null, 'leader 捕获完成');
    assert.equal(state.keymap.leader, 'ctrl+space');
    assert.equal(readConfig().keybinds?.leader, 'ctrl+space');
    sendKey(key('x', '\x18', { ctrl: true }));
    assert.equal(state.shortcutPrefix, false, '旧 leader Ctrl+X 应失效');
    sendKey(key(' ', ' ', { ctrl: true }));
    assert.equal(state.shortcutPrefix, true, '新 leader Ctrl+Space 应激活前缀');
    assert.ok(state.status.includes('Ctrl-Space'), `前缀提示应显示新 leader: ${state.status}`);
    sendKey(key('s', 's'));
    await waitFor(() => state.menu?.id === 'settings', '新 leader + s 打开设置菜单');
    await paint();
    sendKey(key('escape', '\x1b'));
    await waitFor(() => state.menu === null, '关闭设置菜单');

    // 10) 捕获态 Esc 取消：绑定保持不变
    await submit('/keymap');
    await waitFor(() => state.menu?.id === 'keymap', '/keymap 第五次打开');
    const cancelIdx = state.menu!.options.findIndex((o) => o.value === 'app.exit');
    state.menu!.selectedIndex = cancelIdx;
    sendKey(key('return', '\r'));
    await waitFor(() => state.keymapCapture === 'app.exit', '进入退出快捷键捕获');
    sendKey(key('escape', '\x1b'));
    await waitFor(() => state.keymapCapture === null, 'Esc 取消捕获');
    assert.ok(state.toast?.text.includes('已取消'));
    assert.deepEqual(state.keymap.actions['app.exit'], ['<leader>q']);

    // 收尾
    assert.ok(exitHandler, 'exit handler 未注册');
    exitHandler!();
    await interaction;
    await paint();
    console.log('TUI keymap: defaults/Ctrl+P/leader timeout, /keymap panel, capture/conflict/unbind/leader override, persistence passed');
  } finally {
    test.renderer.destroy();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
