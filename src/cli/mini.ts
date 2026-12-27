import { ENABLE_MINI_KEYBOARD, DISABLE_MINI_KEYBOARD, installMiniKeyNormalizer } from './mini-input.js';
import { installClipboardImagePaste } from './clipboard-image.js';
/**
 * omni mini：纯终端 CLI 模式（Codex CLI 形态）。
 *
 * 复用 runInteractive（全部斜杠命令 / 审批 / 会话持久化 / 撤销栈 / 命令面板）与
 * runAgent，只换渲染层（MiniOutput）+ 追加 Ctrl+T 快捷键——mini 的工具输出默认
 * 只显示前 3 行，`+N lines (ctrl+t to expand)` 指的就是这里：Ctrl+T 切换
 * 展开/收起工具单元格的完整输出，不向滚动历史重复追加内容。
 */
import type OpenAI from 'openai';
import type { ChatCompletionMessageParam } from 'openai/resources/chat/completions';
import { runAgent } from '../agent/loop.js';
import type { RunOptions } from '../agent/types.js';
import { MiniOutput } from '../output/mini.js';
import type { Output } from '../output/types.js';
import { bold, dim } from '../ui.js';
import { runInteractive } from './interactive.js';
import { detectMiniTheme } from './mini-theme.js';

/** stdin 的 keypress 事件类型（readline 接口激活后由解码器派发） */
type KeypressHandler = (str: string, key: { name?: string; ctrl?: boolean }) => void;

/** stdin 的最小接口（避免依赖 Node 类型里 keypress 重载的存在与否） */
interface KeypressStream {
  isTTY?: boolean;
  on(event: 'keypress', listener: KeypressHandler): void;
  off(event: 'keypress', listener: KeypressHandler): void;
}

/**
 * 安装 Ctrl+G 外部编辑器组稿（codex open_external_editor 对等；返回卸载函数）。
 * 只挂在 TTY 上；空闲提示符才开编辑器（轮内/审批中按了也只是响铃，不吞字）。
 */
function installExternalEditor(getOut: () => unknown): () => void {
  const stdin = process.stdin as unknown as KeypressStream;
  if (!stdin.isTTY) return () => {};
  const onKey: KeypressHandler = (_str, key) => {
    if (!key?.ctrl || key.name !== 'g') return;
    const out = getOut();
    if (!(out instanceof MiniOutput)) return;
    Object.assign(key, { miniHandled: true, miniBuffered: true });
    const st = out.openExternalEditor();
    if (st === 'no-editor') {
      out.print(dim('未配置外部编辑器：export VISUAL 或 EDITOR（如: export EDITOR="code --wait"），再按 Ctrl+G 组稿'));
      out.repaintInput();
    }
  };
  stdin.on('keypress', onKey);
  return () => stdin.off('keypress', onKey);
}

/**
 * 安装 Ctrl+T 展开/收起快捷键（返回卸载函数）。
 * 只挂在 TTY 上：readline.createInterface 会激活 keypress 解码器，这里只订阅。
 * 草稿与原屏幕保留，展开期间可回看完整工具输出。
 */
function installToolExpansion(getOut: () => unknown): () => void {
  const stdin = process.stdin as unknown as KeypressStream;
  if (!stdin.isTTY) return () => {};
  const onKey: KeypressHandler = (_str, key) => {
    if (!key?.ctrl || !['t', 'o'].includes(key.name ?? '')) return;
    const out = getOut();
    if (!(out instanceof MiniOutput)) return;
    // 阻止当前 keypress 的原生 readline 监听器再把 Ctrl+T 当作字符交换。
    Object.assign(key, { miniHandled: true, miniBuffered: true });
    if (key.name === 't') out.toggleExpansion();
    else out.dumpLastToolOutput();
  };
  stdin.on('keypress', onKey);
  return () => {
    const out = getOut();
    if (out instanceof MiniOutput) out.closeExpansion();
    stdin.off('keypress', onKey);
  };
}

/** 交互模式主循环（`omni mini`；渲染层为 MiniOutput） */
export async function runMiniInteractive(
  client: OpenAI,
  model: string,
  messages: ChatCompletionMessageParam[],
  runOpts: RunOptions,
  out: Output
): Promise<void> {
  await detectMiniTheme();
  const uninstallKeys = installMiniKeyNormalizer(process.stdin);
  let keyboardEnabled = !!(process.stdin.isTTY && process.stdout.isTTY);
  const restoreKeyboard = () => {
    if (keyboardEnabled) { keyboardEnabled = false; process.stdout.write(DISABLE_MINI_KEYBOARD); }
  };
  if (keyboardEnabled) process.stdout.write(ENABLE_MINI_KEYBOARD);
  process.once('exit', restoreKeyboard);
  const uninstall = installToolExpansion(() => out);
  const uninstallEditor = installExternalEditor(() => out);
  const uninstallPaste = installClipboardImagePaste(process.stdin as unknown as NodeJS.EventEmitter & { isTTY?: boolean }, () => out, runOpts);
  // 交互模式：渲染层据此擦掉 readline 回显的输入行（避免输入显示两遍）
  if (out instanceof MiniOutput) out.markInteractive();
  try {
    // intro 由 mini 自己接管（banner 的 Tip 行），内置「输入任务开始…」提示跳过
    await runInteractive(client, model, messages, runOpts, out, {
      intro: false,
      prompt: bold('› '),
      // 把 readline 句柄交给渲染层：轮内输出经它重画 › 输入行（见 MiniOutput 输出协作）
      onRl: (rl) => {
        if (out instanceof MiniOutput) out.attachInput(rl);
      },
    });
  } finally {
    uninstall();
    uninstallEditor();
    uninstallPaste();
    restoreKeyboard();
    uninstallKeys();
    process.off('exit', restoreKeyboard);
  }
}

/**
 * mini 单次任务 flags 解析（codex exec 对等子集）：`-o/--output-last-message <文件>`
 * 落盘最终回答（codex 同款）；`-i/--image <图片>` 可重复显式附件（codex exec -i
 * 对等，与 @图.png 提及合并）；其余原样当任务文本。`--flag=value` 与 `--flag value`
 * 两形态；缺值忽略（不吞下一词之外的东西）。
 */
export function splitMiniOneShotFlags(args: string[]): {
  taskArgs: string[];
  task: string;
  outputLastMessage: string | null;
  approveForMe: boolean;
  images: string[];
} {
  const rest: string[] = [];
  let outputLastMessage: string | null = null;
  let approveForMe = false;
  const images: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === '-o' || a === '--output-last-message') {
      const v = args[++i];
      if (v !== undefined) outputLastMessage = v;
    } else if (a.startsWith('--output-last-message=')) {
      const v = a.slice('--output-last-message='.length);
      if (v) outputLastMessage = v;
    } else if (a === '--approve-for-me') {
      // AI 自动审批（codex exec 同款；审阅失败回退人工，不改变权限/沙箱边界）
      approveForMe = true;
    } else if (a === '-i' || a === '--image') {
      const v = args[++i];
      if (v !== undefined) images.push(v);
    } else if (a.startsWith('--image=')) {
      const v = a.slice('--image='.length);
      if (v) images.push(v);
    } else {
      rest.push(a);
    }
  }
  return { taskArgs: rest, task: rest.join(' ').trim(), outputLastMessage, approveForMe, images };
}

/** 单次任务（`omni mini "<任务>"`）：回显输入 + 同一渲染层 + 回合耗时线，跑完即退出 */
export async function runMiniOneShot(
  client: OpenAI,
  model: string,
  messages: ChatCompletionMessageParam[],
  runOpts: RunOptions,
  out: Output,
  prompt: string
): Promise<void> {
  await detectMiniTheme();
  out.onUserMessage(prompt);
  await runAgent(client, model, messages, runOpts, out);
  out.onTurnEnd();
}
