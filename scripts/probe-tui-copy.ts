/** TUI /copy 选择器真实渲染与交互回归：无 API key、不触碰系统剪贴板、不连接 broker。 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ChatCompletionMessageParam } from 'openai/resources/chat/completions';
import { createTestRenderer } from '@opentui/core/testing';
import { runCommand } from '../src/tui/commands.js';
import { closeMenu } from '../src/tui/commands-menus.js';
import { isLocalTuiCommand, runTuiInteractive } from '../src/tui/interactive.js';
import { TuiOutput } from '../src/tui/output.js';
import {
  handleTuiMouseEvent,
  mountTree,
  repaintTree,
  type TuiKey,
  type TuiSession,
  type TuiTree,
} from '../src/tui/render.js';
import { TUI_SHORTCUTS } from '../src/tui/shortcuts.js';
import { createTuiState, pushLine, type TuiState } from '../src/tui/state.js';
import type { RunOptions } from '../src/agent/types.js';
import type { ServerSession } from '../src/server/client.js';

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
    preventDefault() {
      this.prevented = true;
    },
    stopPropagation() {},
  } as ProbeKey;
}

async function waitFor(predicate: () => boolean, label: string, timeoutMs = 1000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await pause(5);
  }
  assert.fail(`等待超时：${label}`);
}

const REPLY = [
  '下面是结论：',
  '',
  '```typescript',
  'const answer = 42;',
  'console.log(answer);',
  '```',
  '',
  '> 这是引用第一行',
  '> 这是引用第二行',
].join('\n');
const EXPECTED_CODE = 'const answer = 42;\nconsole.log(answer);\n';
const EXPECTED_QUOTE = '这是引用第一行\n这是引用第二行';
const DRAFT = '保留中的草稿 ✨\n第二行不要被复制选择器改掉';

const charCount = (text: string): number => Array.from(text).length;

interface InteractiveHarness {
  test: Awaited<ReturnType<typeof createTestRenderer>>;
  state: TuiState;
  tree: TuiTree;
  out: TuiOutput;
  copied: string[];
  sendKey: (k: TuiKey) => void;
  paint: () => Promise<void>;
  exit: () => void;
  interaction: Promise<void>;
}

async function createInteractiveHarness(): Promise<InteractiveHarness> {
  const test = await createTestRenderer({ width: 96, height: 32 });
  const state = createTuiState();
  state.themeMode = 'dark';
  state.detectedTheme = 'dark';
  state.language = 'zh';
  state.model = 'mock';
  state.modelProvider = 'probe';

  const copied: string[] = [];
  state.copyText = (text) => {
    copied.push(text);
  };

  pushLine(state, { kind: 'user', text: '请给出代码片段和引用' });
  pushLine(state, { kind: 'answer', text: REPLY });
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
    onKeyPress: (cb: (k: TuiKey) => void) => {
      keyHandler = cb;
      return () => {};
    },
    onExit: (cb: () => void) => {
      exitHandler = cb;
      return () => {};
    },
  } as unknown as TuiSession;
  const out = new TuiOutput(state, { showThinking: true }, session);

  const messages: ChatCompletionMessageParam[] = [
    { role: 'user', content: '请给出代码片段和引用' },
    { role: 'assistant', content: REPLY },
  ];
  const runOpts = {
    models: [{ name: 'mock', provider: 'probe' }],
    tools: [],
    context: { autoMemory: false },
    cfg: {},
  } as unknown as RunOptions;

  const interaction = runTuiInteractive({} as never, 'mock', messages, runOpts, out, session, state);
  await waitFor(() => keyHandler !== null && exitHandler !== null, 'interactive 注册 key/exit handler');
  await pause(10);
  tree.input!.setText(DRAFT);
  tree.input!.focus();
  await paint();

  return {
    test,
    state,
    tree,
    out,
    copied,
    sendKey: (k: TuiKey) => {
      assert.ok(keyHandler, 'interactive key handler 未注册');
      keyHandler!(k);
    },
    paint,
    exit: () => {
      assert.ok(exitHandler, 'interactive exit handler 未注册');
      exitHandler!();
    },
    interaction,
  };
}

async function runRemoteBoundaryCase(): Promise<void> {
  // 共享 Server 模式：/copy 必须在当前终端本地执行，/stop 仍转发到远端会话。
  assert.equal(isLocalTuiCommand('/copy'), true, '/copy 必须是本地 TUI 命令');
  assert.equal(isLocalTuiCommand('/copy code 1'), true, '/copy <args> 必须是本地 TUI 命令');
  assert.equal(isLocalTuiCommand('/stop'), false, '/stop 在共享模式下必须继续远端转发');
  assert.equal(isLocalTuiCommand('/recap'), false, '/recap 在共享模式下必须继续远端转发');
  assert.equal(isLocalTuiCommand('/pwd'), false, '/pwd 在共享模式下应转发服务端工作区');
  assert.equal(isLocalTuiCommand('/warnings'), false, '/warnings 在共享模式下应转发服务端警告');
  assert.equal(isLocalTuiCommand('/rollout'), false, '/rollout 在共享模式下应转发服务端会话路径');

  const test = await createTestRenderer({ width: 80, height: 26 });
  const state = createTuiState();
  state.themeMode = 'dark';
  state.detectedTheme = 'dark';
  state.language = 'zh';
  const copied: string[] = [];
  state.copyText = (text) => { copied.push(text); };
  pushLine(state, { kind: 'user', text: '请给出代码片段和引用' });
  pushLine(state, { kind: 'answer', text: REPLY });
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
    onKeyPress: (cb: (k: TuiKey) => void) => {
      keyHandler = cb;
      return () => {};
    },
    onExit: (cb: () => void) => {
      exitHandler = cb;
      return () => {};
    },
  } as unknown as TuiSession;
  const out = new TuiOutput(state, { showThinking: true }, session);

  const remoteCommands: string[] = [];
  let remoteCancels = 0;
  const remote = {
    id: 'remote-copy-probe',
    messages: [],
    status: {
      model: 'mock',
      models: [{ name: 'mock', provider: 'probe' }],
      showThinking: true,
      language: 'zh',
      permission: 'safe',
      reasoningEffort: '',
      activeVariant: null,
      contextLimit: 128000,
    },
    command: async (command: string) => {
      remoteCommands.push(command);
      return [];
    },
    snapshot: async () => ({}),
    isRunning: () => true,
    cancel: async () => { remoteCancels += 1; },
    history: async () => [],
    client: { request: async () => ({}) },
  } as unknown as ServerSession;
  const runOpts = {
    remote,
    models: [{ name: 'mock', provider: 'probe' }],
    tools: [],
    context: { autoMemory: false },
    cfg: {},
  } as unknown as RunOptions;
  const messages: ChatCompletionMessageParam[] = [
    { role: 'user', content: '请给出代码片段和引用' },
    { role: 'assistant', content: REPLY },
  ];

  const interaction = runTuiInteractive({} as never, 'mock', messages, runOpts, out, session, state);
  try {
    await waitFor(() => keyHandler !== null && exitHandler !== null, 'remote interactive 注册 handler');
    await pause(10);
    tree.input!.setText('/copy');
    tree.input!.submit();
    await waitFor(() => state.menu?.id === 'copy', '共享模式 /copy 打开本地选择器');
    assert.equal(remoteCommands.length, 0, '共享模式 /copy 不得转发到 server');
    assert.equal(copied.length, 0, '仅打开选择器不得复制');
    await paint();
    assert.equal(tree.menuOverlay!.visible, true);

    const codeIndex = state.menu!.options.findIndex((option) => option.value === 'code-1');
    assert.ok(codeIndex >= 0);
    state.menu!.selectedIndex = codeIndex;
    const enter = key('return', '\r');
    keyHandler!(enter);
    assert.deepEqual(copied, [EXPECTED_CODE], '共享模式 /copy 必须在本地终端复制选中文本');
    assert.equal(remoteCommands.length, 0, '复制确认后仍不得转发到 server');
    await pause();
    await paint();

    // 关闭 /copy 反馈面板，再提交 /stop：必须走现有远端 /stop 转发而非本地 cancelRun。
    tree.input!.setText('');
    keyHandler!(key('escape', '\x1b'));
    assert.equal(state.cmdPanel, null, 'Esc 应关闭 /copy 反馈面板');
    await paint();

    let localCancels = 0;
    state.running = true;
    state.cancelRun = () => { localCancels += 1; };
    tree.input!.setText('/stop');
    tree.input!.submit();
    await waitFor(() => remoteCancels > 0, '共享模式 /stop 触发远端取消');
    assert.equal(remoteCancels, 1, '/stop 应调用远端 remote.cancel');
    assert.equal(localCancels, 0, '共享模式 /stop 不得调用本地 cancelRun');
    assert.ok(!remoteCommands.includes('/stop'), '/stop 应由 runRemoteCommand 的既有远端分支处理');
    state.running = false;
    state.cancelRun = null;
    await pause();
    await paint();

    // /recap 不属于本地命令：共享模式必须转给远端（本地不直接调用 recapConversation）。
    tree.input!.setText('/recap');
    tree.input!.submit();
    await waitFor(() => remoteCommands.includes('/recap'), '共享模式 /recap 转发');
    assert.equal(copied.length, 1, '转发 /recap 不应触碰本地剪贴板');
    await pause();
    await paint();

    assert.ok(exitHandler, 'remote exit handler 未注册');
    exitHandler!();
    await Promise.race([
      interaction,
      pause(1500).then(() => assert.fail('remote exit handler 未结束交互循环')),
    ]);
  } finally {
    await out.flush().catch(() => {});
    await pause();
    test.renderer.destroy();
  }
}

async function openCopyPickerByShortcut(h: InteractiveHarness): Promise<void> {
  assert.equal(h.state.cmdPanel, null, '打开 /copy 前命令输出面板应已关闭');
  assert.equal(h.state.menu, null);

  const prefix = key('x', '\x18', { ctrl: true });
  h.sendKey(prefix);
  assert.equal(prefix.prevented, true, 'Ctrl+X 前缀必须被 TUI 消费');
  assert.equal(h.state.shortcutPrefix, true, 'Ctrl+X 应进入快捷键前缀');

  const y = key('y', 'y');
  h.sendKey(y);
  assert.equal(y.prevented, true, 'Ctrl+X y 必须被 TUI 消费');
  assert.equal(h.state.shortcutPrefix, false, '触发快捷键后应退出前缀');

  await pause();
  await h.paint();
  assert.equal(h.state.menu?.id, 'copy', 'Ctrl+X y 必须走 /copy 打开复制选择器');
}

async function runCopyArgumentCase(): Promise<void> {
  const baseMessages: ChatCompletionMessageParam[] = [
    { role: 'user', content: '给我示例' },
    { role: 'assistant', content: REPLY },
  ];
  const run = async (command: string, messages = baseMessages) => {
    const state = createTuiState();
    const copied: string[] = [];
    state.copyText = (text) => { copied.push(text); };
    await runCommand({ state, out: {}, session: {}, input: {}, messages } as never, command);
    return { state, copied, lines: state.cmdPanel?.lines ?? [] };
  };

  assert.deepEqual((await run('/copy all')).copied, [REPLY], '/copy all 应直接复制整条回复');
  assert.deepEqual((await run('/copy code 1')).copied, [EXPECTED_CODE], '/copy code 1 应复制代码块原文');
  assert.deepEqual((await run('/copy quote 1')).copied, [EXPECTED_QUOTE], '/copy quote 1 应复制引用原文');
  const list = await run('/copy list');
  assert.equal(list.copied.length, 0, '/copy list 不得改剪贴板');
  assert.ok(list.lines.some((line) => line.includes('可复制目标（3 个）')), '/copy list 应列出目标数量');
  assert.ok(list.lines.some((line) => line.includes('typescript 代码 1') && line.includes(`${charCount(EXPECTED_CODE)} 字符`)), '/copy list 应含语言和字符数');
  const outOfRange = await run('/copy code 9');
  assert.equal(outOfRange.copied.length, 0);
  assert.ok(outOfRange.lines.some((line) => line.includes('超出范围')), '/copy code 越界应明确提示');
  const invalid = await run('/copy code 0');
  assert.equal(invalid.copied.length, 0);
  assert.ok(invalid.lines.some((line) => line.includes('序号无效')), '/copy code 非法序号应明确提示');
  const unknown = await run('/copy nope');
  assert.equal(unknown.copied.length, 0);
  assert.ok(unknown.lines.some((line) => line.includes('未知的 /copy 参数')), '未知参数应给出用法提示');
  const empty = await run('/copy', []);
  assert.equal(empty.copied.length, 0);
  assert.ok(empty.lines.some((line) => line.includes('没有可复制的模型回复')), '空回复应明确提示');
  const noQuote = await run('/copy quote', [{ role: 'assistant', content: '只有正文\n\n```js\nx();\n```' }]);
  assert.equal(noQuote.copied.length, 0);
  assert.ok(noQuote.lines.some((line) => line.includes('没有引用')), '/copy quote 无引用应明确提示');

  const twoCode = [
    '```js', 'one();', '```', '', '```ts', 'two();', '```',
  ].join('\n');
  const multi = await run('/copy code', [{ role: 'assistant', content: twoCode }]);
  assert.equal(multi.copied.length, 0, '/copy code 多代码块应打开选择器而非猜一个');
  assert.equal(multi.state.menu?.id, 'copy');
  assert.deepEqual(multi.state.menu?.options.map((option) => option.value), ['code-1', 'code-2']);
}

async function main(): Promise<void> {
  const prevXdg = process.env.XDG_CONFIG_HOME;
  const tmpXdg = fs.mkdtempSync(path.join(os.tmpdir(), 'omni-probe-tui-copy-'));
  process.env.XDG_CONFIG_HOME = tmpXdg;
  try {
    assert.equal(TUI_SHORTCUTS.y, '/copy', 'TUI_SHORTCUTS.y 必须绑定 /copy');

    await runRemoteBoundaryCase();
    await runCopyArgumentCase();

    const h = await createInteractiveHarness();
    try {
      const { test, state, tree, copied } = h;
      const draftBefore = tree.input!.plainText;
      const cursorBefore = tree.input!.cursorOffset;
      assert.equal(draftBefore, DRAFT);
      assert.equal(tree.input!.focused, true, '初始输入框应聚焦');
      assert.equal(copied.length, 0);

      // 1) 含 fenced code + blockquote 的回复：/copy 打开多目标选择器并真实渲染。
      await openCopyPickerByShortcut(h);
      assert.equal(copied.length, 0, '仅打开选择器不得写剪贴板');
      assert.equal(state.copyTargets?.length, 3, '回复 + 代码块 + 引用应产生 3 个目标');
      assert.deepEqual(
        state.menu!.options.map((option) => option.value),
        ['reply', 'code-1', 'quote-1'],
        'options[].value 必须是目标 id',
      );
      assert.deepEqual(
        state.menu!.options.map((option) => option.label),
        [
          `整条回复 · ${charCount(REPLY)} 字符`,
          `typescript 代码 1 · ${charCount(EXPECTED_CODE)} 字符`,
          `引用 1 · ${charCount(EXPECTED_QUOTE)} 字符`,
        ],
        '选择器 label 必须包含语言与字符数',
      );
      assert.equal(state.copyTargets![1]!.text, EXPECTED_CODE);
      assert.equal(state.copyTargets![2]!.text, EXPECTED_QUOTE);

      await h.paint();
      assert.equal(tree.menuOverlay!.visible, true, '复制选择器应真实显示');
      assert.equal(tree.menuRowMapKind, 'menu');
      const pickerFrame = test.captureCharFrame();
      assert.ok(pickerFrame.includes('复制到剪贴板'));
      assert.ok(pickerFrame.includes('typescript 代码 1'));
      assert.ok(pickerFrame.includes(`${charCount(EXPECTED_CODE)} 字符`));
      assert.ok(pickerFrame.includes('引用 1'));
      assert.ok(pickerFrame.includes(`${charCount(EXPECTED_QUOTE)} 字符`));
      assert.equal(tree.input!.plainText, draftBefore, '打开选择器不得改主草稿');
      assert.equal(tree.input!.focused, true);

      // 2) ↑↓ 移动真实选择，Enter 同步复制代码块；随后才刷新渲染。
      const down1 = key('down', '\x1b[B');
      h.sendKey(down1);
      assert.equal(down1.prevented, true);
      assert.equal(state.menu!.selectedIndex, 1);
      await h.paint();
      assert.ok(test.captureCharFrame().includes('› typescript 代码 1'), '↓ 后渲染帧应标出代码块选中项');

      const down2 = key('down', '\x1b[B');
      h.sendKey(down2);
      assert.equal(down2.prevented, true);
      assert.equal(state.menu!.selectedIndex, 2);

      const up1 = key('up', '\x1b[A');
      h.sendKey(up1);
      assert.equal(up1.prevented, true);
      assert.equal(state.menu!.selectedIndex, 1, '↑ 应回到代码块目标');

      const enter = key('return', '\r');
      h.sendKey(enter);
      assert.equal(enter.prevented, true);
      assert.deepEqual(copied, [EXPECTED_CODE], 'Enter 必须同步复制选中的代码块原文');
      assert.equal(state.menu, null, '确认后菜单必须立即关闭');
      assert.equal(state.copyTargets, null, '确认后必须立即清理 copyTargets');
      assert.equal(state.cmdPanel?.title, '/copy');
      assert.deepEqual(state.cmdPanel?.lines, [
        `已复制到剪贴板：typescript 代码 1（${charCount(EXPECTED_CODE)} 字符）`,
      ]);
      assert.equal(state.toast?.type, 'success', '确认后应同步写入成功 toast');
      assert.ok(state.toast?.text.includes('已复制'));
      assert.equal(tree.input!.plainText, draftBefore, '复制后主草稿必须保持');
      assert.equal(tree.input!.cursorOffset, cursorBefore, '复制后光标位置必须保持');
      assert.equal(tree.input!.focused, true, '复制后输入框必须保持聚焦');

      await h.paint();
      assert.equal(tree.menuOverlay!.visible, false, '确认后选择器浮层应消失');
      assert.equal(tree.menuRowMapKind, 'none');
      assert.equal(tree.cmdPanelOverlay!.visible, true, '确认反馈应显示在命令输出面板');
      assert.equal(tree.toastBox!.visible, true, '确认反馈应显示 toast');
      assert.ok(
        test.captureCharFrame().includes(`已复制到剪贴板：typescript 代码 1（${charCount(EXPECTED_CODE)} 字符）`),
      );

      // 关闭命令输出面板，准备验证鼠标点选。
      h.sendKey(key('escape', '\x1b'));
      assert.equal(state.cmdPanel, null);
      assert.deepEqual(copied, [EXPECTED_CODE]);
      await h.paint();

      // 3) 鼠标点击引用行：与键盘确认共用同步 confirmMenu 路径。
      await openCopyPickerByShortcut(h);
      assert.equal(state.copyTargets?.length, 3);
      assert.equal(copied.length, 1, '再次打开选择器不得重复复制');
      const quoteIndex = state.menu!.options.findIndex((option) => option.value === 'quote-1');
      assert.ok(quoteIndex >= 0);
      const quoteRow = tree.menuRowMap.indexOf(quoteIndex);
      assert.ok(quoteRow >= 0, '引用目标应在当前可见窗口内');
      handleTuiMouseEvent(
        {
          type: 'down',
          button: 0,
          x: tree.menuOverlay!.screenX + 3,
          y: tree.menuOverlay!.screenY + quoteRow,
        },
        tree,
        state,
        96,
        h.paint,
      );
      assert.deepEqual(copied, [EXPECTED_CODE, EXPECTED_QUOTE], '鼠标点击必须复制被点中的引用原文');
      assert.equal(state.menu, null, '鼠标确认后菜单必须立即关闭');
      assert.equal(state.copyTargets, null, '鼠标确认后必须立即清理 copyTargets');
      assert.equal(state.cmdPanel?.lines[0], `已复制到剪贴板：引用 1（${charCount(EXPECTED_QUOTE)} 字符）`);
      assert.equal(state.toast?.type, 'success');
      assert.equal(tree.input!.plainText, draftBefore);
      assert.equal(tree.input!.cursorOffset, cursorBefore);
      assert.equal(tree.input!.focused, true);

      await h.paint();
      assert.equal(tree.menuOverlay!.visible, false);
      assert.equal(tree.cmdPanelOverlay!.visible, true);
      assert.ok(
        test.captureCharFrame().includes(`已复制到剪贴板：引用 1（${charCount(EXPECTED_QUOTE)} 字符）`),
      );

      // 关闭命令输出面板，准备验证 Esc 必须只取消。
      h.sendKey(key('escape', '\x1b'));
      assert.equal(state.cmdPanel, null);
      assert.deepEqual(copied, [EXPECTED_CODE, EXPECTED_QUOTE]);
      state.toast = null;
      await h.paint();

      // 4) Esc 取消：不调用 copyText、不产生反馈，并清空 copyTargets。
      await openCopyPickerByShortcut(h);
      assert.equal(state.copyTargets?.length, 3);
      const esc = key('escape', '\x1b');
      h.sendKey(esc);
      assert.equal(esc.prevented, true);
      assert.equal(copied.length, 2, 'Esc 不得调用 copyText');
      assert.equal(state.menu, null);
      assert.equal(state.copyTargets, null, 'Esc 后必须清理 copyTargets');
      assert.equal(state.toast, null, 'Esc 不得写入复制 toast');
      assert.equal(state.cmdPanel, null, 'Esc 不得写入复制确认面板');
      assert.equal(tree.input!.plainText, draftBefore);
      assert.equal(tree.input!.focused, true);
      await h.paint();
      assert.equal(tree.menuOverlay!.visible, false);

      // 5) closeMenu 直接取消同样不复制并清理 copyTargets。
      await openCopyPickerByShortcut(h);
      assert.equal(state.copyTargets?.length, 3);
      closeMenu(state);
      assert.equal(copied.length, 2, 'closeMenu 不得调用 copyText');
      assert.equal(state.menu, null);
      assert.equal(state.copyTargets, null, 'closeMenu 后必须清理 copyTargets');
      assert.equal(state.toast, null);
      assert.equal(state.cmdPanel, null);
      assert.equal(tree.input!.plainText, draftBefore);
      assert.equal(tree.input!.focused, true);
      await h.paint();
      assert.equal(tree.menuOverlay!.visible, false);

      // 6) 真实提交字面 /copy 命令也进入同一选择器（这次不保留草稿，仅验证命令入口）。
      tree.input!.setText('/copy');
      tree.input!.submit();
      await waitFor(() => state.menu?.id === 'copy', '字面 /copy 打开选择器');
      await h.paint();
      assert.equal(tree.input!.plainText, '', '提交斜杠命令后输入框应清空');
      assert.deepEqual(
        state.menu!.options.map((option) => option.value),
        ['reply', 'code-1', 'quote-1'],
      );
      assert.equal(state.copyTargets?.length, 3);
      assert.equal(tree.menuOverlay!.visible, true);
      assert.equal(copied.length, 2, '提交 /copy 打开选择器不应复制');
      h.sendKey(key('escape', '\x1b'));
      assert.equal(state.copyTargets, null);
      assert.equal(copied.length, 2);

      h.exit();
      await Promise.race([
        h.interaction,
        pause(1500).then(() => assert.fail('exit handler 未结束交互循环')),
      ]);
    } finally {
      await h.out.flush().catch(() => {});
      await pause();
      h.test.renderer.destroy();
    }

    console.log(
      'TUI copy: shortcut, rendered picker labels, ↑↓+Enter, mouse click, immediate feedback, draft/focus retention, Esc/closeMenu cancel, copyTargets cleanup, literal /copy, argument forms, and shared-server local-copy/remote-stop/remote-recap forwarded',
    );
  } finally {
    if (prevXdg === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = prevXdg;
    fs.rmSync(tmpXdg, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
