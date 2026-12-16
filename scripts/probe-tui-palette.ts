/** TUI 全局命令面板（Ctrl+P）真实渲染与交互回归：无 API key、无真实网络/LLM。 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ChatCompletionMessageParam } from 'openai/resources/chat/completions';
import { createTestRenderer } from '@opentui/core/testing';
import { closeMenu, handleMenuKey, openPermissionMenu } from '../src/tui/commands-menus.js';
import { createCommandPalette, TUI_COMMANDS } from '../src/tui/commands.js';
import { createPalette, setPaletteQuery } from '../src/tui/palette.js';
import { runTuiInteractive } from '../src/tui/interactive.js';
import { TuiOutput } from '../src/tui/output.js';
import {
  handleTuiMouseEvent,
  mountTree,
  repaintTree,
  type TuiKey,
  type TuiSession,
  type TuiTree,
} from '../src/tui/render.js';
import { createTuiState, openCmdPanel, pushCmdLine, type TuiState } from '../src/tui/state.js';
import { visualWidth } from '../src/tui/width.js';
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
  const k = {
    name,
    sequence,
    ...mods,
    prevented: false,
    preventDefault() {
      this.prevented = true;
    },
    stopPropagation() {},
  } as ProbeKey;
  return k;
}

async function waitFor(predicate: () => boolean, label: string, timeoutMs = 1000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await pause(5);
  }
  assert.fail(`等待超时：${label}`);
}

/** TextRenderable.content 读回可能是 StyledText；统一提取纯文本用于断言。 */
function cellText(cell: { content?: unknown }): string {
  const content = cell.content as { chunks?: Array<{ text?: string }> } | string | undefined;
  if (content && typeof content === 'object' && Array.isArray(content.chunks)) {
    return content.chunks.map((chunk) => chunk.text ?? '').join('');
  }
  return typeof content === 'string' ? content : '';
}

interface DirectRenderOptions {
  width: number;
  height: number;
  theme: 'dark' | 'light';
}

async function runDirectRenderCase(opts: DirectRenderOptions): Promise<void> {
  const test = await createTestRenderer({ width: opts.width, height: opts.height });
  try {
    const state = createTuiState();
    state.themeMode = opts.theme;
    state.model = 'mock';
    state.modelProvider = 'probe';
    state.language = 'zh';
    const tree = mountTree(test.renderer, state, { withInput: true });
    tree.input!.setText('草稿 /model 不应变化');
    tree.input!.focus();
    const executed: string[] = [];
    state.paletteExecute = (entry) => executed.push(entry.command);

    const paint = async (): Promise<void> => {
      repaintTree(test.renderer, tree, state, { withInput: true });
      await test.renderOnce();
    };
    await paint();
    assert.equal(tree.input!.focused, true, '初始输入框应聚焦');

    // 先打开多行菜单，再切到 palette：验证旧 menu cell 尾部被隐藏/清空，rowMap 来源切换。
    state.menu = {
      id: 'permission',
      title: '旧菜单',
      options: Array.from({ length: 20 }, (_, i) => ({ label: `旧项 ${i + 1}`, value: `v${i + 1}` })),
      selectedIndex: 0,
      currentValue: '',
      scrollTop: 0,
    };
    tree.sel = { aRow: 0, aCol: 0, fRow: 0, fCol: 2 };
    await paint();
    assert.equal(tree.menuRowMapKind, 'menu');
    const oldVisibleCells = tree.menuCells.filter((cell) => cell.visible).length;
    assert.ok(oldVisibleCells >= 5);

    state.menu = null;
    state.palette = createCommandPalette();
    setPaletteQuery(state.palette, 'permission');
    await paint();
    assert.equal(tree.menuOverlay!.visible, true, 'palette 必须复用 menuOverlay 渲染');
    assert.equal(tree.menuRowMapKind, 'palette');
    assert.equal(tree.menuRowMap.length, tree.menuCells.filter((cell) => cell.visible).length);
    assert.ok(tree.menuCells.filter((cell) => cell.visible).length < oldVisibleCells, '旧菜单尾部 cell 应被隐藏');
    for (const cell of tree.menuCells) {
      if (!cell.visible) assert.ok(!cellText(cell).includes('旧项'), '隐藏的旧 menu cell 不应保留旧内容');
    }
    assert.equal(tree.suggestBox!.visible, false, 'palette 打开期间必须抑制 / 联想');
    assert.equal(tree.input!.plainText, '草稿 /model 不应变化', '打开 palette 不得改主草稿');

    // 用鼠标滚轮/点击触发真实鼠标路径：陈旧选区清掉、滚轮不滚动正文、点击命中对应结果。
    const paletteForWheel = state.palette!;
    setPaletteQuery(paletteForWheel, '');
    await paint();
    tree.sel = { aRow: 0, aCol: 0, fRow: 0, fCol: 2 };
    const beforeSelected = state.palette!.selectedIndex;
    handleTuiMouseEvent(
      { type: 'scroll', scroll: { direction: 'down', delta: 1 } },
      tree,
      state,
      opts.width,
      paint,
    );
    assert.equal(tree.sel, null, 'palette 模态下鼠标事件必须清掉陈旧拖选');
    assert.ok(state.palette!.selectedIndex > beforeSelected, '鼠标滚轮应移动 palette 选择');
    assert.equal(state.scrollIntent, null, 'palette 滚轮不得穿透到正文滚动');
    await paint();

    const row = tree.menuRowMap.findIndex((idx) => idx >= 0);
    assert.ok(row >= 0, 'palette 当前窗口应有可点击结果行');
    const resultIdx = tree.menuRowMap[row]!;
    const expectedCommand = state.palette!.results[resultIdx]!.command;
    handleTuiMouseEvent(
      {
        type: 'down',
        button: 0,
        x: tree.menuOverlay!.screenX + 3,
        y: tree.menuOverlay!.screenY + row,
      },
      tree,
      state,
      opts.width,
      paint,
    );
    assert.equal(state.palette, null, '鼠标点击结果后 palette 应关闭');
    assert.equal(executed.at(-1), expectedCommand, '鼠标确认必须走 paletteExecute 执行回调');
    assert.equal(tree.menuOverlay!.visible, false);
    assert.equal(tree.menuRowMap.length, 0);
    assert.equal(tree.menuRowMapKind, 'none');
    assert.equal(tree.input!.plainText, '草稿 /model 不应变化');
    assert.equal(tree.input!.focused, true, '鼠标确认后主输入框必须恢复焦点');
    await paint();

    // 窄屏 + resize：复用 menuOverlay 贴住输入区，任何帧行都不超宽。
    state.palette = createCommandPalette();
    await paint();
    const narrowW = 40;
    const narrowH = 20;
    test.resize(narrowW, narrowH);
    repaintTree(test.renderer, tree, state, { withInput: true });
    await test.renderOnce();
    assert.equal(state.palette!.window > 0, true);
    assert.equal(tree.menuOverlay!.visible, true);
    assert.equal(tree.menuOverlay!.left, tree.footerBox!.screenX, '窄屏 palette 应与输入区同左');
    assert.equal(tree.menuOverlay!.width, tree.footerBox!.width, '窄屏 palette 应与输入区同宽');
    assert.equal(
      (tree.menuOverlay!.top as number) + (tree.menuOverlay!.height as number),
      tree.footerBox!.screenY,
      '窄屏 palette 底边必须贴住输入区',
    );
    const narrowFrame = test.captureCharFrame();
    for (const line of narrowFrame.split('\n')) {
      assert.ok(visualWidth(line) <= narrowW, '窄屏渲染行不得超过视口宽');
    }
    assert.ok(narrowFrame.includes('命令面板'));
    assert.ok(narrowFrame.includes('/clear') || narrowFrame.includes('/model'));

    // 空结果与英文主题渲染：仍留在同款浮层、无旧行 map。
    setPaletteQuery(state.palette!, 'no-such-command-xyz');
    state.language = 'en';
    await paint();
    assert.equal(state.palette!.window, 0);
    assert.ok(test.captureCharFrame().includes('No matching commands'));
    assert.ok(tree.menuRowMap.every((idx) => idx < 0));
  } finally {
    test.renderer.destroy();
  }
}

interface InteractiveHarness {
  test: Awaited<ReturnType<typeof createTestRenderer>>;
  state: TuiState;
  tree: TuiTree;
  out: TuiOutput;
  remoteCommands: string[];
  sendKey: (k: TuiKey) => void;
  paint: () => Promise<void>;
  exit: () => void;
  interaction: Promise<void>;
}

async function createInteractiveHarness(opts: { remote: boolean; draft: string }): Promise<InteractiveHarness> {
  const test = await createTestRenderer({ width: 80, height: 28 });
  const state = createTuiState();
  state.model = 'mock';
  state.language = 'zh';
  const tree = mountTree(test.renderer, state, { withInput: true });

  let paintChain: Promise<void> = Promise.resolve();
  const paint = (): Promise<void> => {
    paintChain = paintChain.then(async () => {
      repaintTree(test.renderer, tree, state, { withInput: true });
      await test.renderOnce();
    });
    return paintChain;
  };

  const outputSession = { paint } as TuiSession;
  const out = new TuiOutput(state, { showThinking: true }, outputSession);

  const remoteCommands: string[] = [];
  const remote = opts.remote
    ? ({
        id: 'remote-palette-probe',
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
        history: async () => [],
        client: { request: async () => ({}) },
      } as unknown as ServerSession)
    : undefined;

  const runOpts = {
    ...(remote ? { remote } : {}),
    models: [
      { name: 'mock', provider: 'probe' },
      { name: 'other', provider: 'probe' },
    ],
    tools: [],
    context: { autoMemory: false },
    cfg: {},
  } as unknown as RunOptions;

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

  const interaction = runTuiInteractive(
    {} as never,
    'mock',
    [] as ChatCompletionMessageParam[],
    runOpts,
    out,
    session,
    state,
  );
  await pause(10);
  tree.input!.setText(opts.draft);
  tree.input!.focus();
  await paint();
  return {
    test,
    state,
    tree,
    out,
    remoteCommands,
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

async function runLocalInteractiveCase(): Promise<void> {
  const draft = '保留草稿 ✨\n第二行';
  const h = await createInteractiveHarness({ remote: false, draft });
  try {
    const { state, tree } = h;
    const draftBefore = tree.input!.plainText;
    const cursorBefore = tree.input!.cursorOffset;
    assert.equal(draftBefore, draft);

    // 1) Ctrl+P 打开 + 输入过滤 + 全部按键由面板消费
    const open = key('p', '\x10', { ctrl: true });
    h.sendKey(open);
    assert.equal(open.prevented, true);
    assert.ok(state.palette, 'Ctrl+P 必须打开 palette');
    assert.equal(state.palette!.query, '');
    assert.equal(state.palette!.results.length, TUI_COMMANDS.length, 'palette 必须列出全部 TUI_COMMANDS');
    assert.equal(tree.input!.plainText, draftBefore);
    await h.paint();
    assert.equal(tree.menuOverlay!.visible, true);
    assert.equal(tree.menuRowMapKind, 'palette');
    assert.equal(tree.suggestBox!.visible, false);
    assert.ok(h.test.captureCharFrame().includes('命令面板'));

    for (const ch of 'mod') {
      const k = key(ch, ch);
      h.sendKey(k);
      assert.equal(k.prevented, true, `输入 ${ch} 必须被 palette 消费`);
      assert.equal(tree.input!.plainText, draftBefore, '可打印字符绝不能泄漏进主输入框');
    }
    assert.equal(state.palette!.query, 'mod');
    assert.equal(state.palette!.results[0]?.name, 'model');
    await h.paint();
    assert.ok(h.test.captureCharFrame().includes('/model'));

    for (const k of [
      key('up', '\x1b[A'),
      key('down', '\x1b[B'),
      key('left', '\x1b[D'),
      key('right', '\x1b[C'),
      key('pageup', '\x1b[5~'),
      key('pagedown', '\x1b[6~'),
      key('backspace', '\x7f'),
    ]) {
      h.sendKey(k);
      assert.equal(k.prevented, true, `${k.name} 必须被 palette 消费`);
      assert.equal(tree.input!.plainText, draftBefore, `${k.name} 不得修改主输入框`);
    }
    assert.equal(state.palette!.query, 'mo');

    const clearKey = key('u', '\x15', { ctrl: true });
    h.sendKey(clearKey);
    assert.equal(clearKey.prevented, true);
    assert.equal(state.palette!.query, '');
    assert.equal(tree.input!.plainText, draftBefore);

    const paste = key('', 'permission');
    h.sendKey(paste);
    assert.equal(paste.prevented, true);
    assert.equal(state.palette!.query, 'permission');
    assert.equal(state.palette!.results[0]?.name, 'permission');

    // 空结果 Enter 保持打开
    const noMatch = key('', 'zzzzzz');
    h.sendKey(noMatch);
    assert.equal(state.palette!.results.length, 0);
    const emptyEnter = key('return', '\r');
    h.sendKey(emptyEnter);
    assert.equal(emptyEnter.prevented, true);
    assert.ok(state.palette, '空结果 Enter 必须保持面板打开');
    assert.equal(tree.input!.plainText, draftBefore);

    // 2) Esc 关闭：草稿、光标、焦点原样恢复，palette cell/rowMap 清理
    setPaletteQuery(state.palette!, 'model');
    const esc = key('escape', '\x1b');
    h.sendKey(esc);
    assert.equal(esc.prevented, true);
    assert.equal(state.palette, null);
    assert.equal(tree.input!.plainText, draftBefore);
    assert.equal(tree.input!.cursorOffset, cursorBefore, '关闭 palette 后光标位置应保持');
    assert.equal(tree.input!.focused, true, 'Esc 关闭后主输入框必须恢复焦点');
    await h.paint();
    assert.equal(tree.menuOverlay!.visible, false);
    assert.equal(tree.menuRowMap.length, 0);
    assert.equal(tree.menuRowMapKind, 'none');

    // 3) 再次 Ctrl+P 打开、Ctrl+P 关闭
    h.sendKey(key('p', '\x10', { ctrl: true }));
    assert.ok(state.palette);
    const closeAgain = key('p', '\x10', { ctrl: true });
    h.sendKey(closeAgain);
    assert.equal(closeAgain.prevented, true);
    assert.equal(state.palette, null);
    assert.equal(tree.input!.plainText, draftBefore);
    assert.equal(tree.input!.focused, true);

    // 4) 键盘确认 /model：先关 palette，再走同一 runCommand 打开 model 菜单（不叠层）
    h.sendKey(key('p', '\x10', { ctrl: true }));
    h.sendKey(key('', 'model'));
    const enterModel = key('return', '\r');
    h.sendKey(enterModel);
    assert.equal(enterModel.prevented, true);
    assert.equal(state.palette, null, '选中后必须先关闭 palette');
    assert.equal(state.menu?.id, 'model', '/model 应走现有命令路径打开模型菜单');
    await h.paint();
    assert.equal(tree.menuOverlay!.visible, true);
    assert.equal(tree.menuRowMapKind, 'menu');
    const modelFrame = h.test.captureCharFrame();
    assert.ok(modelFrame.includes('mock') && modelFrame.includes('other'));
    assert.equal(tree.input!.plainText, draftBefore);
    // 关闭 model 菜单（不提交选择）
    assert.equal(handleMenuKey(key('escape', '\x1b'), state), true);
    assert.equal(state.menu, null);
    await pause();
    await h.paint();

    // 5) 鼠标确认：permission 菜单同样在 palette 关闭后打开，且执行回调生效
    h.sendKey(key('p', '\x10', { ctrl: true }));
    h.sendKey(key('', 'permission'));
    await h.paint();
    const pResultIdx = state.palette!.results.findIndex((entry) => entry.name === 'permission');
    const pRow = tree.menuRowMap.indexOf(pResultIdx);
    assert.ok(pRow >= 0, 'permission 结果应在当前可见窗口');
    handleTuiMouseEvent(
      {
        type: 'down',
        button: 0,
        x: tree.menuOverlay!.screenX + 3,
        y: tree.menuOverlay!.screenY + pRow,
      },
      tree,
      state,
      80,
      h.paint,
    );
    assert.equal(state.palette, null);
    assert.equal(state.menu?.id, 'permission', '鼠标确认必须走同一执行回调');
    await h.paint();
    assert.equal(tree.menuRowMapKind, 'menu');
    closeMenu(state);
    await h.paint();
    assert.equal(tree.input!.plainText, draftBefore);
    assert.equal(tree.input!.focused, true);

    // 6) 运行中 Esc 只关 palette，不取消当前回合
    let cancelled = 0;
    state.running = true;
    state.cancelRun = () => {
      cancelled += 1;
    };
    h.sendKey(key('p', '\x10', { ctrl: true }));
    const runEsc = key('escape', '\x1b');
    h.sendKey(runEsc);
    assert.equal(runEsc.prevented, true);
    assert.equal(state.palette, null);
    assert.equal(cancelled, 0, 'palette Esc 不得穿透为取消运行');
    state.running = false;
    state.cancelRun = null;

    // 7) Ctrl+P 选择 /exit 返回 exit 信号，交互循环优雅退出
    h.sendKey(key('p', '\x10', { ctrl: true }));
    h.sendKey(key('', 'exit'));
    const exitEnter = key('return', '\r');
    h.sendKey(exitEnter);
    assert.equal(exitEnter.prevented, true);
    await Promise.race([
      h.interaction,
      pause(1500).then(() => assert.fail('/exit 未使交互循环退出')),
    ]);
    assert.equal(state.palette, null);
    assert.equal(tree.input!.plainText, draftBefore);
  } finally {
    await h.out.flush().catch(() => {});
    await pause();
    h.test.renderer.destroy();
  }
}

async function runRemoteInteractiveCase(): Promise<void> {
  const draft = 'Remote draft 🧪 不应被 Ctrl+P 改动';
  const h = await createInteractiveHarness({ remote: true, draft });
  try {
    const { state, tree } = h;
    const draftBefore = tree.input!.plainText;

    // 1) 键盘确认走现有共享 Server 转发路径
    h.sendKey(key('p', '\x10', { ctrl: true }));
    h.sendKey(key('', 'plan'));
    const planEnter = key('return', '\r');
    h.sendKey(planEnter);
    assert.equal(planEnter.prevented, true);
    assert.equal(state.palette, null);
    await waitFor(() => h.remoteCommands.includes('/plan'), 'remote /plan 转发');
    assert.equal(tree.input!.plainText, draftBefore);
    assert.equal(tree.input!.focused, true);
    await h.paint();

    // 2) 鼠标确认：/auto 也经共享转发
    h.sendKey(key('p', '\x10', { ctrl: true }));
    h.sendKey(key('', 'auto'));
    await h.paint();
    const autoIdx = state.palette!.results.findIndex((entry) => entry.name === 'auto');
    const autoRow = tree.menuRowMap.indexOf(autoIdx);
    assert.ok(autoRow >= 0);
    handleTuiMouseEvent(
      {
        type: 'down',
        button: 0,
        x: tree.menuOverlay!.screenX + 3,
        y: tree.menuOverlay!.screenY + autoRow,
      },
      tree,
      state,
      80,
      h.paint,
    );
    await waitFor(() => h.remoteCommands.includes('/auto'), 'remote /auto 鼠标转发');
    assert.equal(state.palette, null);
    assert.equal(tree.input!.plainText, draftBefore);
    assert.equal(tree.input!.focused, true);

    // 3) 滚轮移动但不穿透正文滚动，且不触发任何远程命令
    h.sendKey(key('p', '\x10', { ctrl: true }));
    await h.paint();
    const beforeWheel = state.palette!.selectedIndex;
    const beforeCount = h.remoteCommands.length;
    handleTuiMouseEvent({ type: 'scroll', scroll: { direction: 'down', delta: 1 } }, tree, state, 80, h.paint);
    assert.ok(state.palette!.selectedIndex > beforeWheel);
    assert.equal(state.scrollIntent, null);
    assert.equal(h.remoteCommands.length, beforeCount);
    h.sendKey(key('escape', '\x1b'));

    // 4) 运行中延迟命令（/clear）沿用 pending queue，不绕过当前回合、不发远程
    h.sendKey(key('p', '\x10', { ctrl: true }));
    h.sendKey(key('', 'clear'));
    state.running = true;
    state.cancelRun = () => {};
    const clearEnter = key('return', '\r');
    h.sendKey(clearEnter);
    assert.equal(clearEnter.prevented, true);
    assert.equal(state.palette, null);
    assert.ok(state.pending.some((item) => item.mode === 'queue' && item.text === '/clear'));
    assert.ok(!h.remoteCommands.includes('/clear'), '运行中延迟命令不得绕过 pending 队列直接转发');
    state.running = false;
    state.cancelRun = null;
    state.pending.length = 0;
    await h.paint();

    // 5) 菜单打开时 Ctrl+P 不抢键
    openPermissionMenu(state);
    await h.paint();
    assert.equal(state.menu?.id, 'permission');
    assert.equal(tree.menuRowMapKind, 'menu');
    const whileMenu = key('p', '\x10', { ctrl: true });
    h.sendKey(whileMenu);
    assert.equal(whileMenu.prevented, true, 'Ctrl+P 应由现有菜单消费');
    assert.equal(state.palette, null, '菜单打开时不得打开 palette');
    assert.equal(state.menu?.id, 'permission', '菜单应保持打开');
    closeMenu(state);
    await h.paint();

    // 6) 命令输出面板打开时 Ctrl+P 不抢键（沿用现有“其它键关闭并放行”语义）
    openCmdPanel(state, '/status');
    pushCmdLine(state, 'status line', '/status');
    await h.paint();
    assert.equal(tree.cmdPanelOverlay!.visible, true);
    h.sendKey(key('p', '\x10', { ctrl: true }));
    assert.equal(state.palette, null, '命令输出面板打开时不得打开 palette');
    assert.equal(state.cmdPanel, null, '现有 cmdPanel 对非导航键的关闭语义保持不变');
    await h.paint();

    // 7) ask / approval 优先，不能在其上打开 palette
    state.ask = { question: '需要选择', options: ['A', 'B'], multiple: false, selected: new Set(), custom: '', cursor: 0 };
    h.sendKey(key('p', '\x10', { ctrl: true }));
    assert.equal(state.palette, null, 'ask 打开时 Ctrl+P 不得打开 palette');
    state.ask = null;

    state.approval = { tool: 'run_command', summary: 'rm -rf tmp', reason: '测试审批' };
    h.sendKey(key('p', '\x10', { ctrl: true }));
    assert.equal(state.palette, null, 'approval 打开时 Ctrl+P 不得打开 palette');
    state.approval = null;

    // 8) 全流程结束后主草稿从未改变
    assert.equal(tree.input!.plainText, draftBefore);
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
}

async function main(): Promise<void> {
  const prevXdg = process.env.XDG_CONFIG_HOME;
  const tmpXdg = fs.mkdtempSync(path.join(os.tmpdir(), 'omni-probe-tui-palette-'));
  process.env.XDG_CONFIG_HOME = tmpXdg;
  try {
    for (const theme of ['dark', 'light'] as const) {
      await runDirectRenderCase({ width: 96, height: 32, theme });
      await runDirectRenderCase({ width: 48, height: 20, theme });
    }
    await runLocalInteractiveCase();
    await runRemoteInteractiveCase();
    console.log(
      'TUI palette: open/filter, draft isolation, Esc/Ctrl+P restore, keyboard/mouse confirm, resize/theme, menu/cmdPanel/ask/approval priority, remote forwarding, pending queue and exit passed',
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
