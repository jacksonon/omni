/** TUI 剪贴板图片粘贴（Ctrl+V）与图片附件发送/预览回归：注入剪贴板读取器 + 临时文件，无真实 API。 */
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
import { setClipboardImageReaderForTests } from '../src/tui/images.js';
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

function fakePng(width: number, height: number): Buffer {
  const buf = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0);
  buf.writeUInt32BE(13, 8);
  buf.write('IHDR', 12, 'ascii');
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  return buf;
}

async function main(): Promise<void> {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'omni-tui-clip-'));
  const pngPath = path.join(tmpDir, 'probe.png');
  fs.writeFileSync(pngPath, fakePng(320, 200));
  const configFile = path.join(tmpDir, 'omni.json');
  fs.writeFileSync(configFile, '{}\n');
  setClipboardImageReaderForTests(async () => ({ ok: true, path: pngPath, bytes: 33 }));

  const test = await createTestRenderer({ width: 96, height: 30 });
  const state = createTuiState();
  state.themeMode = 'dark';
  state.language = 'zh';
  state.model = 'mock';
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
  const messages: ChatCompletionMessageParam[] = [
    { role: 'user', content: '你好' },
    { role: 'assistant', content: '你好' },
  ];
  const runOpts = {
    models: [{ name: 'mock', provider: 'probe' }],
    tools: [],
    context: { autoMemory: false },
    cfg: { sources: [configFile], tools: [] },
    sessionPath: path.join(tmpDir, 'session.jsonl'),
  } as unknown as RunOptions;
  try {
    const interaction = runTuiInteractive({} as never, 'mock', messages, runOpts, out, session, state);
    await waitFor(() => keyHandler !== null && exitHandler !== null, 'interactive 注册 handler');
    await pause(20);
    const sendKey = (k: TuiKey): void => { assert.ok(keyHandler); keyHandler!(k); };

    // 1) Ctrl+V 被消费并附加剪贴板图片 + toast 提示
    const pasteKey = key('v', '\x16', { ctrl: true });
    sendKey(pasteKey);
    await waitFor(() => (runOpts.initialImages?.length ?? 0) === 1, 'Ctrl+V 附加图片');
    assert.equal(pasteKey.prevented, true, 'Ctrl+V 应 preventDefault');
    assert.equal(runOpts.initialImages![0], pngPath);
    assert.ok(state.toast?.text.includes('已附加剪贴板图片 #1') && state.toast.text.includes('probe.png'), state.toast?.text);

    // 2) 上限 4 张后提示错误且不再追加
    for (let i = 0; i < 3; i++) {
      sendKey(key('v', '\x16', { ctrl: true }));
      await waitFor(() => (runOpts.initialImages?.length ?? 0) === i + 2, `第 ${i + 2} 张`);
    }
    sendKey(key('v', '\x16', { ctrl: true }));
    await waitFor(() => !!state.toast?.text.includes('最多 4 张图片'), '超限提示');
    assert.equal(runOpts.initialImages!.length, 4);
    assert.equal(state.toast?.type, 'error');

    // 3) 提交消息：合并去重后仅 1 张（重复路径），消息 content 为 vision 数组，转录流出现 `[图片]` 摘要
    tree.input!.setText('看图');
    tree.input!.submit();
    await waitFor(() => messages.some((m) => m.role === 'user' && Array.isArray(m.content)), '用户消息带图片');
    const userMsg = messages[messages.length - 1] as unknown as { role: string; content: Array<{ type: string; image_url?: { url: string } }> };
    assert.equal(userMsg.role, 'user');
    assert.equal(userMsg.content.filter((p) => p.type === 'image_url').length, 1);
    assert.ok(userMsg.content.some((p) => p.type === 'image_url' && p.image_url?.url.startsWith('data:image/png;base64,')));
    assert.ok(state.lines.some((l) => l.kind === 'meta' && l.text === '[图片] #1 probe.png 320×200'), JSON.stringify(state.lines.filter((l) => l.kind === 'meta')));
    assert.equal(runOpts.initialImages, undefined, '图片消费后清空');

    // 4) 运行中排队：粘贴图片后 Enter 排队，图片随该条 pending 保存（不丢附件）
    await waitFor(() => state.running, '进入运行态');
    sendKey(key('v', '\x16', { ctrl: true }));
    await waitFor(() => (runOpts.initialImages?.length ?? 0) === 1, '运行中粘贴');
    // 模拟 input.onSubmit（交互运行中注册）
    const inputSubmit = (tree.input as unknown as { onSubmit?: () => void }).onSubmit;
    assert.equal(typeof inputSubmit, 'function');
    tree.input!.setText('排队看图');
    inputSubmit!();
    await pause(30);
    assert.equal(state.pending.length, 1);
    assert.equal(state.pending[0]!.text, '排队看图');
    assert.equal(state.pending[0]!.images?.length, 1);
    assert.equal(runOpts.initialImages, undefined);

    // 结束交互（/exit 方式：经 keyHandler 触发 Ctrl+C 不易，直接调用 exit handler 后等退出）
    exitHandler!();
    await Promise.race([interaction, pause(1000)]);
    console.log('TUI clipboard: Ctrl+V paste/limit/toast, vision message + dedupe, transcript [图片] preview, pending queue keeps images passed');
  } finally {
    setClipboardImageReaderForTests(null);
    fs.rmSync(tmpDir, { recursive: true, force: true });
    test.renderer.destroy?.();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
