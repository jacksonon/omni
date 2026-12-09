/** TUI 交互审计回归：实际渲染、命中范围、长提问窗口、跨类交互取消和共享状态。 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createTestRenderer } from '@opentui/core/testing';
import { handleMenuKey, openModelMenu } from '../src/tui/commands-menus.js';
import { computeRows, mountTree, repaintTree, handleTuiMouseEvent, onApprovalKeyPress, onAskKeyPress, type TuiKey, type TuiSession } from '../src/tui/render.js';
import { charIndexToDisplayOffset } from '../src/tui/layout.js';
import { t } from '../src/tui/i18n.js';
import { visualWidth } from '../src/tui/width.js';
import { createTuiState, pushLine } from '../src/tui/state.js';
import { TuiOutput } from '../src/tui/output.js';
import { syncRemoteTuiState } from '../src/tui/remote-state.js';
import { isLocalTuiCommand, runTuiInteractive } from '../src/tui/interactive.js';
import type { ServerSession } from '../src/server/client.js';
import type { RunOptions } from '../src/agent/types.js';

const key = (name: string, sequence = '') => ({ name, sequence, preventDefault: () => {} } as TuiKey);
const pause = () => new Promise<void>(resolve => setTimeout(resolve, 0));
const request = (name: string) => ({ tool: name, summary: name, reason: 'test' });

async function main(): Promise<void> {
  for (const mode of ['light', 'dark'] as const) {
    for (const height of [20, 24, 32]) {
      const test = await createTestRenderer({ width: 64, height });
      try {
        const state = createTuiState(); state.themeMode = mode;
        state.ask = { question: '请选择会话', options: Array.from({ length: 30 }, (_, i) => `会话 ${i + 1}`),
          multiple: true, selected: new Set(), custom: '', cursor: 0 };
        const tree = mountTree(test.renderer, state, { withInput: true });
        await test.renderOnce();
        const checkFrame = () => {
          const lines = test.captureCharFrame().split('\n');
          assert.ok(lines.some(line => line.includes('确认')) && lines.some(line => line.includes('自定义')));
          const confirm = [...tree.askRects].find(([, action]) => action.kind === 'confirm')![0];
          assert.ok(confirm >= 0 && confirm < height);
          assert.ok(lines[confirm]!.includes('确认'), '确认命中行须对应实际渲染位置');
          assert.ok(tree.footerBox!.screenY + tree.footerBox!.height <= height, '输入区须在视口内');
        };
        checkFrame();
        state.ask.cursor = 29;
        repaintTree(test.renderer, tree, state, { withInput: true }); await test.renderOnce();
        checkFrame();
        assert.ok(test.captureCharFrame().includes('会话 30'));
        const last = [...tree.askRects].find(([, action]) => action.idx === 29)![0];
        handleTuiMouseEvent({ type: 'down', button: 0, x: 0, y: last }, tree, state, 64, async () => {});
        assert.equal(state.ask.selected.size, 0, '面板外同一行点击不能勾选');
        handleTuiMouseEvent({ type: 'down', button: 0, x: 10, y: last }, tree, state, 64, async () => {});
        assert.ok(state.ask.selected.has(29));
        onAskKeyPress(key('', '中😀'), state, tree, () => {});
        assert.equal(state.ask.cursor, 30);
        onAskKeyPress(key('backspace'), state, tree, () => {});
        assert.equal(state.ask.custom, '中');
        onAskKeyPress(key('home', '\x1b[H'), state, tree, () => {});
        assert.equal(state.ask.custom, '中', '导航控制序列不能进入自定义文本');
        state.ask = null;
        state.model = 'a'; openModelMenu(state, ['a', 'b']);
        repaintTree(test.renderer, tree, state, { withInput: true }); await test.renderOnce();
        const menuRow = tree.menuRowMap.indexOf(1);
        handleTuiMouseEvent({ type: 'down', button: 0, x: 0, y: tree.menuOverlay!.screenY + menuRow }, tree, state, 64, async () => {});
        assert.ok(state.menu); assert.equal(state.model, 'a');
        assert.equal(handleMenuKey(key('x', 'x'), state), true, '模态菜单须消费未识别按键');
        state.menu = null; tree.input!.setText('/');
        repaintTree(test.renderer, tree, state, { withInput: true }); await test.renderOnce();
        const suggestY = tree.suggestRect!.top + tree.suggestRowMap.findIndex(index => index >= 0);
        handleTuiMouseEvent({ type: 'down', button: 0, x: 0, y: suggestY }, tree, state, 64, async () => {});
        assert.equal(tree.input!.plainText, '/', '联想面板外点击不能回填命令');
      } finally { test.renderer.destroy(); }
    }
  }
  const state = createTuiState();
  const test = await createTestRenderer({ width: 80, height: 32 });
  const tree = mountTree(test.renderer, state, { withInput: true });
  const out = new TuiOutput(state, { showThinking: true }, { paint: async () => {} } as TuiSession);
  try {
    out.onTurnStart();
    const current = new AbortController(); const queued = new AbortController();
    const approval = out.requestApproval(request('one'), current.signal);
    const ask = out.askUser('queued ask', ['a', 'b'], false, queued.signal);
    assert.ok(state.approval); assert.equal(state.ask, null, '审批与提问不能同时显示');
    queued.abort(); assert.equal(await ask, null); assert.equal(state.approval!.tool, 'one');
    let secondSettled = false;
    const nextAsk = out.askUser('next ask', ['a', 'b'], false).then(value => { secondSettled = true; return value; });
    const stale = state.approvalResolve!;
    state.approvalResolve!(true);
    onAskKeyPress(key('return'), state, tree, () => {}); // 同一 keypress 的第二个监听器。
    assert.equal(secondSettled, false); assert.equal(state.ask, null);
    assert.equal(await approval, true); await pause();
    assert.equal(state.ask!.question, 'next ask');
    stale(false); assert.equal(state.ask!.question, 'next ask', '迟到旧 resolver 不得关闭下一张卡片');
    const nextApproval = out.requestApproval(request('two'));
    const cancelledAsk = out.askUser('cancelled queued ask', ['a', 'b'], false, queued.signal);
    assert.equal(await cancelledAsk, null);
    out.onTurnEnd();
    assert.equal(await nextAsk, null); assert.equal(await nextApproval, false); await pause();
    assert.equal(state.ask, null); assert.equal(state.approval, null);
    assert.equal(await out.requestApproval(request('already aborted'), queued.signal), false);
    const abortActive = new AbortController();
    const active = out.askUser('active ask', ['a', 'b'], false, abortActive.signal);
    const pendingApproval = out.requestApproval(request('three'));
    abortActive.abort(); assert.equal(await active, null); await pause();
    assert.equal(state.approval!.tool, 'three'); assert.equal(state.ask, null);
    state.approvalResolve!(false); assert.equal(await pendingApproval, false);
    const replayApprovalController = new AbortController(); const replayAskController = new AbortController();
    let replayResolved = false;
    const replayApproval = out.requestApproval(request('restored pending'), replayApprovalController.signal).then(value => { replayResolved = true; return value; });
    const replayAsk = out.askUser('restored queued ask', ['a', 'b'], false, replayAskController.signal);
    out.onAnswer('Previously completed history'); out.onAnswerEnd(); out.onTurnEnd(); await pause();
    assert.equal(replayResolved, false, '历史回放收尾不能拒绝正在等待的恢复审批');
    assert.equal(state.approval!.tool, 'restored pending');
    replayApprovalController.abort(); replayAskController.abort();
    assert.equal(await replayApproval, false); assert.equal(await replayAsk, null);
    const runOpts = { models: [], cfg: {} } as unknown as RunOptions;
    const remote = { id: 'remote-test', status: { model: 'new-model', models: [{ name: 'new-model', provider: 'new-provider' }],
      permission: 'read', reasoningEffort: 'low', reasoningEffortOptions: ['low'], activeVariant: 'fast',
      contextLimit: 64000, cwd: '/new/workspace', language: 'en', showThinking: false } } as unknown as ServerSession;
    pushLine(state, { kind: 'thinking', text: 'old thinking' });
    state.provider = 'old-provider';
    syncRemoteTuiState(remote, runOpts, state, out);
    assert.equal(state.provider, 'new-provider'); assert.equal(state.activeVariant, 'fast');
    assert.equal(state.cwd, '/new/workspace'); assert.equal(state.language, 'en');
    assert.equal(state.thinkingShow, false); assert.equal(out.showThinking, false);
    assert.equal(runOpts.showThinking, false); assert.equal(state.contextLimit, 64000);
    repaintTree(test.renderer, tree, state, { withInput: true }); await test.renderOnce();
    assert.ok(!test.captureCharFrame().includes('old thinking'));
    remote.status = { model: 'unknown', models: [], showThinking: true };
    syncRemoteTuiState(remote, runOpts, state, out);
    assert.equal(state.provider, ''); assert.equal(state.activeVariant, null); assert.equal(state.contextLimit, 0);
    assert.equal(isLocalTuiCommand('/thinking'), true);
    assert.equal(isLocalTuiCommand('/settings theme'), true);
    assert.equal(isLocalTuiCommand('/vim on'), true);
    assert.equal(isLocalTuiCommand('/auto off'), false);
    assert.equal(isLocalTuiCommand('/clear'), false);
    assert.equal(isLocalTuiCommand('/plan'), false);

    // 回归 1：审批 Enter 默认拒绝、点击非提示行不误批、点击提示行 [n] 拒绝、多行 diff 不撑爆视口
    const diffApproval = out.requestApproval({
      tool: 'write_file',
      summary: 'write_file a.ts',
      reason: Array.from({ length: 18 }, (_, i) => `+ line ${i + 1}`).join('\n'),
    });
    repaintTree(test.renderer, tree, state, { withInput: true }); await test.renderOnce();
    assert.ok(tree.footerBox!.screenY + tree.footerBox!.height <= 32, '多行审批 diff 下输入区须在视口内');
    onApprovalKeyPress(key('return'), state, () => {});
    assert.equal(await diffApproval, false, '审批卡片按 Enter 必须安全拒绝');
    const clickApproval = out.requestApproval(request('click-reject'));
    repaintTree(test.renderer, tree, state, { withInput: true }); await test.renderOnce();
    assert.ok(tree.approvalRect && tree.approvalHintY !== null);
    let clickSettled = false;
    void clickApproval.then(() => { clickSettled = true; });
    handleTuiMouseEvent({ type: 'down', button: 0, x: 5, y: tree.approvalRect!.top }, tree, state, 80, async () => {});
    await pause();
    assert.equal(clickSettled, false, '点击审批卡片非提示行不得误触发批准/拒绝');
    const hintText = t(state.language, 'approval.hint');
    const nSplitX = 3 + visualWidth(hintText.slice(0, hintText.indexOf('[n]')));
    handleTuiMouseEvent({ type: 'down', button: 0, x: nSplitX + 1, y: tree.approvalHintY! }, tree, state, 80, async () => {});
    assert.equal(await clickApproval, false, '点击提示行 [n] 半区必须拒绝');

    // 回归 2 & 3：delegateCells > 48 行自动扩容不崩溃 + delegateRects / pendingRects 命中真实 screenY
    state.delegateRuns = Array.from({ length: 5 }, (_, i) => ({
      seq: i + 1,
      title: `子代理 #${i + 1}`,
      name: 'explorer',
      status: '运行中',
      stopped: false,
      stopRequested: false,
      ended: false,
      failed: false,
      expanded: true,
      steps: 2,
      durationMs: 100,
      items: Array.from({ length: 10 }, (__, j) => ({ kind: 'tool' as const, text: `tool-${j}` })),
      dropped: 1,
    }));
    state.pending = [{ id: 1, mode: 'queue', text: 'queued-msg-1' }];
    repaintTree(test.renderer, tree, state, { withInput: true }); await test.renderOnce();
    assert.ok(tree.delegateCells.length > 48, 'delegateCells 超 48 行须自动扩容');
    const [degY, degAct] = [...tree.delegateRects][0]!;
    assert.equal(degAct.kind, 'toggle');
    handleTuiMouseEvent({ type: 'down', button: 0, x: 10, y: degY }, tree, state, 80, async () => {});
    assert.equal(state.delegateRuns[0]!.expanded, false, 'delegateRects 点击标题行须收起子代理');
    const [pendY, pendIdx] = [...tree.pendingRects][0]!;
    assert.equal(pendIdx, 0);
    handleTuiMouseEvent({ type: 'down', button: 0, x: 10, y: pendY }, tree, state, 80, async () => {});
    assert.equal(tree.input!.plainText, 'queued-msg-1', 'pendingRects 点击须取回待发送消息到输入框');
    assert.equal(state.pending.length, 0);
    state.delegateRuns = [];
    tree.input!.setText('');

    // 回归 4（提及部分）：CJK 前缀下 cursorOffset（显示列）正确换算为字符下标触发 @ 提及
    state.cwd = process.cwd();
    tree.input!.setText('中文前缀 @package.json');
    tree.input!.cursorOffset = charIndexToDisplayOffset(tree.input!.plainText, tree.input!.plainText.length);
    repaintTree(test.renderer, tree, state, { withInput: true }); await test.renderOnce();
    assert.ok(state.mention && state.mention.items.some(it => it.includes('package.json')), 'CJK 前缀后 @ 提及须正常命中');
    tree.input!.setText('');
    state.mention = null;

    // 回归 5：切换主题同步更新 footerBox.borderColor
    state.themeMode = 'dark';
    repaintTree(test.renderer, tree, state, { withInput: true });
    const darkBorder = JSON.stringify(tree.footerBox!.borderColor);
    state.themeMode = 'light';
    repaintTree(test.renderer, tree, state, { withInput: true });
    const lightBorder = JSON.stringify(tree.footerBox!.borderColor);
    assert.notEqual(darkBorder, lightBorder, '切换主题后 footerBox.borderColor 须同步更新');
    state.themeMode = 'dark';

    // 回归 6：computeRows 在极矮视口（cap <= 1）下绝不返回 > cap 行
    state.lines = [];
    for (let i = 0; i < 10; i++) pushLine(state, { kind: 'answer', text: `line ${i}` });
    state.scrollTop = 2;
    const tinyRows = computeRows(state, { width: 64, height: 8 }, { withInput: true });
    assert.ok(tinyRows.length <= 1, `cap=1 时 computeRows 返回行数不得超过 1（实际 ${tinyRows.length}）`);

    // 回归 7：hero 模式下激活 Ctrl+X 前缀时状态栏可见
    state.lines = [];
    state.scrollTop = null;
    state.shortcutPrefix = false;
    repaintTree(test.renderer, tree, state, { withInput: true }); await test.renderOnce();
    assert.equal(tree.status.visible, false);
    state.shortcutPrefix = true;
    state.status = '快捷键提示行';
    repaintTree(test.renderer, tree, state, { withInput: true }); await test.renderOnce();
    assert.equal(tree.status.visible, true, 'hero 模式下 Ctrl+X 前缀激活时状态栏必须可见');
    assert.ok(test.captureCharFrame().includes('快捷键提示行'));
    state.shortcutPrefix = false;
    state.status = '';

    const prevXdg = process.env.XDG_CONFIG_HOME;
    const tmpXdg = fs.mkdtempSync(path.join(os.tmpdir(), 'omni-probe-tui-'));
    try {
      process.env.XDG_CONFIG_HOME = tmpXdg;
      const remoteCommands: string[] = [];
      const clientRequests: Array<{ route: string; body: unknown }> = [];
      const interactiveRemote = {
        id: 'remote-test-2',
        messages: [],
        status: { model: 'old', models: [{ name: 'old' }, { name: 'new', reasoningEffort: 'medium', variant: 'stale' }], showThinking: true, language: 'zh' },
        command: async (command: string) => {
          remoteCommands.push(command);
          if (command === '/clear') return ['已清空上下文，开始新一轮对话。'];
          if (command.startsWith('/auto')) return ['AI 自动审批：已开启（需要审批的操作先经模型审阅，失败回退人工）'];
          if (command === '/plan') return ['已进入计划模式（只读调研，不会修改文件；/plan 退出）。'];
          return [];
        },
        history: async () => [],
        client: { request: async (route: string, body: unknown) => { clientRequests.push({ route, body }); return {}; } },
      } as unknown as ServerSession;
      const remoteOptions = { remote: interactiveRemote, models: interactiveRemote.status.models, tools: [], context: { autoMemory: false }, cfg: {} } as unknown as RunOptions;
      let capturedKeyHandler: ((k: TuiKey) => void) | null = null;
      let capturedExitHandler: (() => void) | null = null;
      const session = {
        input: tree.input,
        paint: async () => {},
        onKeyPress: (cb: (k: TuiKey) => void) => { capturedKeyHandler = cb; return () => {}; },
        onExit: (cb: () => void) => { capturedExitHandler = cb; return () => {}; },
      } as unknown as TuiSession;
      const interaction = runTuiInteractive({} as never, 'old', [], remoteOptions, out, session, state);
      await pause();
      interactiveRemote.status = { ...interactiveRemote.status, model: 'new', reasoningEffort: 'low', activeVariant: 'fast', contextLimit: 64000 };
      syncRemoteTuiState(interactiveRemote, remoteOptions, state, out);
      state.applyModelSwitch!();
      assert.equal(state.reasoningEffort, 'low'); assert.equal(state.activeVariant, 'fast'); assert.equal(state.contextLimit, 64000);

      // 共享模式下 /thinking 与 /settings 走本地 TUI，不再回落 Web 提示，且成功切换无额外弹窗或 toast。
      state.cmdPanel = null; state.toast = null; state.thinkingShow = true; out.showThinking = true;
      tree.input!.setText('/thinking'); tree.input!.submit(); await pause();
      assert.equal(remoteCommands.length, 0, '共享模式下 /thinking 不应发送到服务端');
      assert.equal(state.thinkingShow, false); assert.equal(out.showThinking, false);
      assert.equal(interactiveRemote.status.showThinking, false);
      assert.equal(state.cmdPanel, null); assert.equal(state.toast, null);
      syncRemoteTuiState(interactiveRemote, remoteOptions, state, out);
      assert.equal(state.thinkingShow, false);

      tree.input!.setText('/settings tokens'); tree.input!.submit(); await pause();
      assert.equal(remoteCommands.length, 0);
      assert.equal(state.cmdPanel, null); assert.equal(state.toast, null);

      tree.input!.setText('/settings theme'); tree.input!.submit(); await pause();
      assert.equal(remoteCommands.length, 0);
      assert.equal(state.menu?.id, 'theme');
      state.menu = null;

      // 未消费的 languageSave 不会被旧服务端 status 覆盖；消费后同步 /api/settings。
      state.language = 'en'; state.languageSave = 'en';
      syncRemoteTuiState(interactiveRemote, remoteOptions, state, out);
      assert.equal(state.language, 'en');
      tree.input!.setText('/vim on'); tree.input!.submit(); await pause();
      assert.equal(state.vimMode, true);
      assert.equal(state.cmdPanel, null); assert.equal(state.toast, null);
      assert.equal(interactiveRemote.status.language, 'en');
      assert.ok(clientRequests.some(r => r.route === '/api/settings' && (r.body as { language?: string }).language === 'en'));

      // /clear /auto /plan 走服务端但成功确认被 TUI 静默。
      tree.input!.setText('/clear'); tree.input!.submit(); await pause();
      tree.input!.setText('/auto on'); tree.input!.submit(); await pause();
      tree.input!.setText('/plan'); tree.input!.submit(); await pause();
      assert.deepEqual(remoteCommands, ['/clear', '/auto on', '/plan']);
      assert.equal(state.cmdPanel, null); assert.equal(state.toast, null);

      // 回归 4（Vim 部分）：CJK 显示列偏移在 Vim normal l/x 下精确换算，未绑定单字符被拦截
      state.vimMode = true; state.vimInsert = false; state.vimPending = '';
      tree.input!.setText('你好世界');
      tree.input!.cursorOffset = 0;
      capturedKeyHandler!(key('l', 'l'));
      assert.equal(tree.input!.cursorOffset, 2, 'Vim l 跨过 1 个中文字符后显示列偏移应为 2');
      capturedKeyHandler!(key('x', 'x'));
      assert.equal(tree.input!.plainText, '你世界', 'Vim x 应删除光标所在第 2 个中文字符「好」');
      assert.equal(tree.input!.cursorOffset, 2);
      let unboundPrevented = false;
      capturedKeyHandler!({ name: 'z', sequence: 'z', preventDefault: () => { unboundPrevented = true; } } as TuiKey);
      assert.equal(unboundPrevented, true, 'Vim normal 模式下未绑定可打印字符必须 preventDefault');
      tree.input!.setText('');

      // 空输入 Ctrl+C（onExit 回调）优雅结束交互循环，不挂起
      capturedExitHandler!();
      await interaction;
    } finally {
      if (prevXdg === undefined) delete process.env.XDG_CONFIG_HOME;
      else process.env.XDG_CONFIG_HOME = prevXdg;
      fs.rmSync(tmpXdg, { recursive: true, force: true });
    }
  } finally { await out.flush(); await pause(); test.renderer.destroy(); }
  console.log('TUI interactions: long ask windows, pointer bounds, modal keys, Unicode, cancellable serial prompts and remote state passed');
}
main().catch(error => { console.error(error); process.exitCode = 1; });
