/** TUI 模型 Picker variant 同选 + Provider 过滤 + pending 持久 inbox 渲染/恢复回归。 */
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
import { enqueuePendingDurable, restorePendingQueue } from '../src/tui/pending-inbox.js';
import { loadConfig } from '../src/config/index.js';
import type { RunOptions } from '../src/agent/types.js';
import type { ModelEndpoint } from '../src/client.js';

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
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'omni-tui-variant-'));
  const oldXdg = process.env.XDG_CONFIG_HOME;
  const oldCwd = process.cwd();
  process.env.XDG_CONFIG_HOME = tmpDir;
  process.chdir(tmpDir);
  const configFile = path.join(tmpDir, 'omni', 'omni.json');
  fs.mkdirSync(path.dirname(configFile), { recursive: true });
  fs.writeFileSync(configFile, JSON.stringify({
    model: 'p1-a',
    providers: {
      p1: { baseURL: 'http://127.0.0.1:1/v1', apiKey: 'sk-p1', models: { 'p1-a': {} } },
      p2: { baseURL: 'http://127.0.0.1:1/v1', apiKey: 'sk-p2', models: { 'p2-b': { variants: { fast: { description: 'quick', reasoningEffort: 'low' }, deep: {} }, reasoningEffortOptions: ['low', 'high'] } } },
    },
  }));
  const cfg = loadConfig();
  const endpoints: ModelEndpoint[] = [
    { name: 'p1-a', provider: 'p1', baseURL: 'http://127.0.0.1:1/v1', apiKey: 'sk-p1' },
    { name: 'p2-b', provider: 'p2', baseURL: 'http://127.0.0.1:1/v1', apiKey: 'sk-p2', variants: { fast: { description: 'quick', reasoningEffort: 'low' }, deep: {} }, reasoningEffortOptions: ['low', 'high'] },
  ];
  const test = await createTestRenderer({ width: 100, height: 32 });
  const state = createTuiState();
  state.language = 'zh';
  state.model = 'p1-a';
  pushLine(state, { kind: 'user', text: '你好' });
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
  const messages: ChatCompletionMessageParam[] = [{ role: 'user', content: '你好' }];
  const runOpts = {
    models: endpoints,
    tools: [],
    context: { autoMemory: false },
    cfg,
    sessionPath: path.join(tmpDir, 'session.jsonl'),
  } as unknown as RunOptions;
  try {
    const interaction = runTuiInteractive({} as never, 'p1-a', messages, runOpts, out, session, state);
    await waitFor(() => keyHandler !== null && exitHandler !== null, 'interactive 注册 handler');
    await pause(30);
    const sendKey = (k: TuiKey): void => { assert.ok(keyHandler); keyHandler!(k); };
    const submit = async (text: string): Promise<void> => {
      tree.input!.setText(text);
      tree.input!.submit();
      await pause(30);
      await paint();
    };

    // 1) /model 面板：Tab 切换 provider 过滤（全部 → p1 → p2），只剩 p2-b；Shift+Tab 反向
    await submit('/model');
    await waitFor(() => state.menu?.id === 'model', '打开模型面板');
    assert.equal(state.menu?.providerFilter, '');
    sendKey(key('tab'));
    await pause(10);
    assert.equal(state.menu?.providerFilter, 'p1');
    assert.equal(state.menu?.title, '模型 · p1');
    sendKey(key('tab'));
    await pause(10);
    assert.equal(state.menu?.providerFilter, 'p2');
    assert.ok(state.menu?.options.filter((o) => !o.group).every((o) => o.value.includes('p2-b')), JSON.stringify(state.menu?.options));
    sendKey(key('tab', '', { shift: true }));
    assert.equal(state.menu?.providerFilter, 'p1');
    sendKey(key('tab'));
    assert.equal(state.menu?.providerFilter, 'p2');

    // 2) Enter 选中 p2-b：模型即时切换（applyEndpoint 设默认）后自动弹出第二级 variant 选择面板
    sendKey(key('return'));
    await pause(30);
    assert.equal(state.model, 'p2-b');
    assert.equal(state.provider, 'p2');
    assert.equal(state.menu?.id, 'model-variant');
    assert.deepEqual(state.menu?.options.map((o) => o.value), ['__default__', 'low', 'high', 'variant:fast', 'variant:deep']);
    assert.equal(state.menu?.options.find((o) => o.value === 'variant:fast')?.label, 'fast · quick · low');
    await paint();
    const frame = test.captureCharFrame();
    assert.ok(frame.includes('选择变体'), '渲染帧应显示变体选择面板标题');
    assert.ok(frame.includes('fast · quick · low') && frame.includes('默认'), frame.slice(-400));

    // 3) 选择命名 variant fast：设置 activeVariant + 持久化到 providers.p2.models.p2-b.variant
    const fastIdx = state.menu!.options.findIndex((o) => o.value === 'variant:fast');
    for (let i = 0; i < fastIdx; i++) sendKey(key('down'));
    assert.equal(state.menu?.selectedIndex, fastIdx);
    sendKey(key('return'));
    await waitFor(() => state.menu === null && state.activeVariant === 'fast', '确认 variant fast');
    assert.deepEqual(state.variantsSave, 'variant:fast');
    await waitFor(() => {
      try {
        const saved = JSON.parse(fs.readFileSync(configFile, 'utf8'));
        return saved.providers?.p2?.models?.['p2-b']?.variant === 'fast';
      } catch { return false; }
    }, 'variant 持久化到配置');
    assert.equal(runOpts.activeVariant, 'fast');

    // 4) pending 持久 inbox（本地侧车）：入队 → 重启恢复 → 渲染排队/打断区
    const pState = createTuiState();
    pState.language = 'zh';
    pState.model = 'p1-a';
    const pOpts = { sessionPath: path.join(tmpDir, 'pending-session.jsonl') } as unknown as RunOptions;
    await enqueuePendingDurable(pState, pOpts, 'queue', '排队任务一');
    await enqueuePendingDurable(pState, pOpts, 'steer', '打断任务二', ['/tmp/clip.png']);
    const pState2 = createTuiState();
    pState2.language = 'zh';
    pState2.model = 'p1-a';
    await restorePendingQueue(pState2, pOpts);
    assert.deepEqual(pState2.pending.map((m) => [m.text, m.mode]), [['打断任务二', 'steer'], ['排队任务一', 'queue']]);
    assert.deepEqual(pState2.pending[0]!.images, ['/tmp/clip.png']);
    const pTest = await createTestRenderer({ width: 96, height: 24 });
    try {
      const pTree = mountTree(pTest.renderer, pState2, { withInput: true });
      repaintTree(pTest.renderer, pTree, pState2, { withInput: true });
      await pTest.renderOnce();
      const pFrame = pTest.captureCharFrame();
      assert.ok(pFrame.includes('打断任务二') && pFrame.includes('排队任务一'), 'pending 队列应渲染在输入区上方');
      assert.ok(pFrame.includes('排队') && pFrame.includes('打断'), 'pending 行应显示排队/打断徽标');
    } finally { pTest.renderer.destroy(); }

    exitHandler!();
    await Promise.race([interaction, pause(1000)]);
    console.log('TUI variant/pending: provider Tab filter, model→variant co-selection + persisted variant, durable pending sidecar restore/render passed');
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
