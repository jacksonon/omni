import { MiniInputBuffer, installMiniKeyNormalizer, type MiniInputKey } from './mini-input.js';
import { ConsoleOutput } from '../output/console.js';
/**
 * 交互模式：readline 循环，消息跨轮次保留（上下文连续）。
 * 支持 /exit、/clear、/settings help 等命令。
 */
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import readline from 'node:readline/promises';
import classicReadline from 'node:readline';
import { parseModelAddArgs, persistContextLimitToConfig, persistGlobalBoolToConfig, persistModelDefaultToConfig, persistModelToConfig, persistReasoningEffortToConfig, persistVariantToConfig } from '../config/write.js';
import { autoFillLimit, CONTEXT_K_TIERS, describeModelContextWindow, formatTokenCount, parseContextSetArg, refreshModelContextSnapshot, resolveContextLimit, resolveReasoningEffortOptions, snapshotInfo } from '../config/model-context.js';
import { describeModelIntelligence } from '../config/model-pricing.js';
import { stdin as input, stdout as output } from 'node:process';
import { createTerminalAttention, emitAttention, installTerminalFocusReporter, type TerminalAttentionEvent } from '../output/terminal-notify.js';
import type OpenAI from 'openai';
import type { ChatCompletionMessageParam } from 'openai/resources/chat/completions';
import { collectImageAttachments, estimateContextTokens, loadImageAttachment, MAX_IMAGE_FILES, prepareContext, recapConversation, userMessageWithImages, type ImageAttachment } from '../agent/context.js';
import {
  generateAgentsFile,
  generateGlobalAgentsFile,
  findProjectRoot,
  writeAgentsFile,
  writeGlobalAgentsFile,
} from '../agent/init.js';
import { runAgent } from '../agent/loop.js';
import { executeCustomCommand, loadCustomCommands } from '../agent/custom-commands.js';
import { maybeWriteGlobalMemory, maybeWriteProjectMemory } from '../agent/memory.js';
import { appendSessionMessages, finalizeSession, persistableMessages } from '../agent/session.js';
import { forkSession, sendSessionMessage } from '../agent/session-fork.js';
import { applyProjectMemoryPending } from '../agent/memory.js';
import type { PermissionTier } from '../safety/policy.js';
import { applyUndo } from '../tools/undo.js';
import {
  discoverSkills,
  loadSkillContent,
  parseSkillFindResults,
  refreshSkillInjections,
  runSkillsCli,
} from '../agent/skill.js';
import { summarizeContext } from '../agent/context.js';
import { EventRecorder, compactedSince } from '../agent/events.js';
import { buildTraceTextLines } from '../agent/trace.js';
import { captureCommand, collectDiff, detectCheckCommand, reviewCode } from '../agent/review.js';
import {
  detectScaffolds,
  doctorReport,
  exportSession,
  fullStatusReport,
  sumSessionUsage,
  usageReport,
  memoryFilesFromMessages,
  lastAssistantText,
  lastUserText,
} from '../agent/report.js';
import { sessionWarnings } from '../agent/warnings.js';
import { extractCopyTargets, type CopyTarget } from '../agent/copy-targets.js';
import { INPUT_HISTORY_MAX, loadInputHistory, saveInputHistory } from './history.js';
import { HOOK_EVENTS } from '../hooks/index.js';
import { findSessionCandidates, listSessions, loadSession, createSession, removeEmptySession, deleteSessionFile, sessionIdFromPath, updateSessionTitle, updateSessionMeta, resolveSessionTarget } from '../agent/session.js';
import { resolveCdArg } from '../agent/workspace.js';
import {
  autoGitCommit,
  buildRewindPreview,
  checkpointDiffStats,
  checkpointSummaryLine,
  createCheckpoint,
  executeRewind,
  loadCheckpoint,
  loadCheckpoints,
  parseRewindArgs,
  rewindModeLabel,
} from '../agent/rewind.js';
import { runGoal, runOrchestrate } from '../agent/orchestrate.js';
import { previewOutput, isExitCodeZeroLine } from '../output/format.js';
import { listAutomations } from '../agent/automations.js';
import { createLocalAutomationScheduler } from '../tui/local-automations.js';
import { runCommandTool } from '../tools/run-command.js';
import { MiniOutput, USER_SHELL_FLAG } from '../output/mini.js';
import { runRemoteCommand, remoteAttachments } from '../server/terminal.js';
import { syncRemoteRunOptions } from '../server/client.js';
import { closeMcpClients, discoverMcpServers, buildMcpTools } from '../tools/mcp.js';
import { createClient, discoverModels } from '../client.js';
import type { RunOptions } from '../agent/types.js';
import type { Output } from '../output/types.js';
import { execSync } from 'node:child_process';
import { bold, copyTextToClipboard, cyan, dim, green, red, setTerminalTitle, yellow } from '../ui.js';
import { VERSION } from '../version.js';
import { printHelp } from './args.js';
import { applyMentionInsert, commonPrefix, completeMiniLine, fuzzySlashMatch, formatModePrompt, isBangShellCommand, matchMention, pickFromList, installMentionSuggest, installSlashSuggest, stripBangPrefix, hasLineContinuation, stripLineContinuation, contPrompt, joinContinued, historySearchItems, formatModelPickLabel, isShortcutsHelpRequest, formatShortcutsHelp, PasteBurstTracker, ENABLE_BRACKETED_PASTE, DISABLE_BRACKETED_PASTE } from './picker.js';
import type { PickerItem, PickerOptions, SlashSuggestHandle } from './picker.js';
import type { MentionSuggestHandle } from './picker.js';

/** `/stop` 精确匹配（codex /stop：轮内前置拦截与空闲提示共用；`/stop xxx` 带参不认，避免误吞普通消息） */
export function isStopCommand(text: string): boolean {
  return text.trim() === '/stop';
}

/** /copy 选择器描述：字符数 + 单行预览（只用于展示，不改变复制原文）。 */
function copyTargetDescription(target: CopyTarget): string {
  const compact = Array.from(target.text.replace(/\s+/g, ' ').trim());
  const preview = compact.length > 54 ? `${compact.slice(0, 53).join('')}…` : compact.join('');
  return preview ? `${target.chars} 字符 · ${preview}` : `${target.chars} 字符 · （空）`;
}

export async function runInteractive(
  client: OpenAI,
  model: string,
  messages: ChatCompletionMessageParam[],
  runOpts: RunOptions,
  out: Output,
  /** 入口定制（omni mini）：intro 控制是否打印内置开场提示，prompt 覆盖输入提示符，
   *  onRl 把 readline 句柄交给调用方（mini 在一轮进行中接管 stdin 用） */
  opts: {
    intro?: boolean;
    prompt?: string;
    onRl?: (rl: { pause(): void; resume(): void; write(data: string | null, key?: { ctrl?: boolean; name?: string }): void; line: string; prompt(preserveCursor?: boolean): void }) => void;
  } = {}
): Promise<void> {
  const fallbackPrint = console.log;
  const suggestPrint = (out as unknown as { print?: (s: string) => void }).print?.bind(out) ?? ((s: string) => fallbackPrint(s));
  const pickMenu = (stdin: NodeJS.ReadStream, items: PickerItem[], options: PickerOptions): Promise<number> => {
    if (out instanceof MiniOutput) return out.pickMenu(stdin, items, options);
    return pickFromList(stdin, items, { ...options, placement: 'screen' });
  };
  const confirmAction = async (title: string): Promise<boolean> => {
    if (out instanceof MiniOutput) {
      return await pickMenu(input, [
        { label: '取消', value: 'cancel' },
        { label: '确认', value: 'confirm' },
      ], { title, selected: 0 }) === 1;
    }
    const answer = (await rl.question(dim(`${title} [y/N] `))).trim().toLowerCase();
    return answer === 'y' || answer === 'yes';
  };
  // Tab 补全（readline 原生 completer，只读行缓冲不提交）：`/mo`→命令名、
  // `/model <片>`→模型名、`/variants <片>`→级别/命名 id。只在 TTY 挂载，
  // 管道保持原行为；数据源经 runOpts 实时读（/model add 后即时可补）。
  //
  // 命令词（第一词）的候选 UI 由联想面板负责：completer 只做「行内补公共前缀」，
  // 绝不把多候选交给 readline 原生哑巴列表——原生列表会把输入行重画到列表下方，
  // 面板和原生列表会争抢输入光标，导致取消上跳、候选残留。
  // 无补全进展时由临时面板展开清单（listAll；通常只列前 8 条）。
  // 第二词（模型名/目录/子命令）面板不参与，原生列表照旧。
  let suggestRef: SlashSuggestHandle | null = null;
  const completer = (line: string): [string[], string] => {
    // @ 提及 Tab 由专职拦截器处理（模态选择/同步插入；readline 补全异步落行，
    // 被动面板看不到同一 tick 的结果）——这里对 @ 行一律 no-op，避免双 UI 打架
    const modelName = runOpts.modelRuntime?.model ?? model;
    const ep = (runOpts.models ?? []).find((m) => m.name === modelName);
    // 第二词补全（data-driven）+ /cd 目录候选（同步 readdir，失败兜底 []）
    let dirs: string[] | undefined;
    const trimmedHead = line.trimStart();
    if (trimmedHead === '/cd' || trimmedHead.startsWith('/cd ')) {
      try {
        const m = trimmedHead.match(/^\/cd\s+(\S*)$/);
        const rawArg = m?.[1] ?? '';
        const home = os.homedir?.() ?? '';
        const expandTilde = (p: string): string =>
          p === '~' ? home : p.startsWith('~/') ? path.join(home, p.slice(2)) : p;
        const slashIdx = rawArg.lastIndexOf('/');
        if (slashIdx >= 0) {
          // 带路径：按其目录列出（~ 展开），候选带前缀以便与 arg 前缀匹配
          const dirPart = rawArg.slice(0, slashIdx + 1);
          const base = dirPart.startsWith('~/') || dirPart === '~/'
            ? expandTilde(dirPart)
            : dirPart.startsWith('/')
              ? dirPart
              : path.join(process.cwd(), dirPart);
          const entries = fs.readdirSync(base);
          dirs = entries.filter((n) => {
            try { return fs.statSync(path.join(base, n)).isDirectory(); } catch { return false; }
          }).map((n) => `${dirPart}${n}/`);
        } else {
          const base = process.cwd();
          const entries = fs.readdirSync(base);
          dirs = entries.filter((n) => {
            try { return fs.statSync(path.join(base, n)).isDirectory(); } catch { return false; }
          }).map((n) => `${n}/`);
        }
      } catch {
        dirs = [];
      }
    }
    const [hits, word] = completeMiniLine(line, {
      modelNames: (runOpts.models ?? []).map((m) => m.name),
      modelName,
      effortOptions: runOpts.reasoningEffortOptions ?? [],
      variantIds: Object.keys(ep?.variants ?? {}),
    }, {
      secondWords: {
        '/copy': ['all', 'code', 'quote', 'list'],
        '/thinking': ['on', 'off'],
        '/mcp': ['reconnect', 'resources', 'prompts', 'verbose', 'login', 'logout', 'add', 'remove'],
        '/skill': ['find', 'add', 'show', 'create', 'delete'],
        '/skills': ['find', 'add', 'show', 'create', 'delete'],
        '/permission': ['只读', '请求批准', '帮我批准', '完全访问', 'read', 'safe', 'ask', 'full'],
        '/plugin': ['install', 'list', 'enable', 'disable', 'remove'],
        '/plugins': ['install', 'list', 'enable', 'disable', 'remove'],
        '/diff': ['--stat', '--full'],
      },
      dirs,
    });
    // 第二词（含 `/` 后有空格）：面板不参与，候选照旧交 readline 原生列表
    if (!/^\/[a-z-]*$/.test(trimmedHead)) {
      if (out instanceof MiniOutput && out.hasComposer()) {
        const uniqSecond = [...new Set(hits)];
        if (uniqSecond.length <= 1) return [uniqSecond, word];
        const pref = commonPrefix(uniqSecond);
        return pref.length > word.length ? [[pref], word] : [[], line];
      }
      return [hits, word];
    }
    const uniq = [...new Set(hits)];
    if (uniq.length === 0) return [[], word];
    const prefix = commonPrefix(uniq);
    // 有进展就补公共前缀（含唯一命中与整命令补尾空格）；无进展 → 面板 listAll
    if (prefix.length > word.length) return [[prefix], word];
    suggestRef?.listAll();
    return [[], word];
  };
  // keypress 发射前置 + /stop 轮内拦截 + 括号粘贴/Shift+Enter 前置拦截：
  // Node readline 把回车 keypress 只发给接口创建前挂载的监听器（后挂的在 readline 提交清空之后才收到），
  // 因此 /stop、paste-start..paste-end 内的换行、console 模式的 Shift+Enter/Alt+Enter 均在接口创建前拦截。
  let stopHook: {
    isActive: () => boolean;
    line: () => string;
    swallow: () => void;
    abort: () => void;
  } | null = null;
  let preKeyHook: ((key?: MiniInputKey) => boolean) | null = null;
  // CSI-u / modifyOtherKeys 规范化（console 与 mini 共用；mini 入口已装时幂等跳过）：
  // 先于一切 keypress 监听器重组被 Node 拆开的分片并解码，Shift+字母等组合键不再漏字符进输入框。
  let uninstallKeyNormalizer: () => void = () => {};
  // 终端 attention 通知（mini/console）：失焦通知（DECSET 1004 焦点上报）或 always；默认关闭
  let terminalFocused = true;
  const terminalAttention = createTerminalAttention({ config: runOpts.cfg, isFocused: () => terminalFocused });
  const attentionSink = out as unknown as { onAttention?: (event: TerminalAttentionEvent) => void };
  attentionSink.onAttention = (event) => { terminalAttention.notify({ ...event, title: event.title || 'Omni' }); };
  let uninstallFocusReporter: () => void = () => {};
  if (input.isTTY) {
    uninstallKeyNormalizer = installMiniKeyNormalizer(input);
    const pre = input as unknown as { __omniKeypressOn?: boolean };
    if (!pre.__omniKeypressOn) {
      classicReadline.emitKeypressEvents(input);
      pre.__omniKeypressOn = true;
    }
    input.on('keypress', ((_ch: unknown, key?: MiniInputKey) => {
      try {
        if (key?.miniBuffered || key?.miniHandled) return;
        if (preKeyHook?.(key)) return;
        if (!stopHook || !stopHook.isActive()) return;
        if (key?.name !== 'return' && key?.name !== 'enter') return;
        if (!isStopCommand(stopHook.line())) return;
        stopHook.swallow();
        stopHook.abort();
      } catch {
        /* 拦截器永不打断输入 */
      }
    }) as (...args: unknown[]) => void);
  }
  if (input.isTTY && output.isTTY && runOpts.cfg?.attention?.notifications === true) {
    uninstallFocusReporter = installTerminalFocusReporter({
      input: input as unknown as Parameters<typeof installTerminalFocusReporter>[0]['input'],
      output,
      onChange: (focused) => { terminalFocused = focused; },
    });
  }
  const rl = readline.createInterface({
    input,
    output,
    prompt: opts.prompt ?? cyan('omni> '),
    completer: input.isTTY ? completer : undefined,
    historySize: INPUT_HISTORY_MAX,
  });
  if (input.isTTY) {
    // 输入历史跨会话（codex composer history 对等）：落盘 oldest→newest，
    // rl.history newest-first——反转 unshift 到行首预置；管道模式不碰
    try {
      const prev = loadInputHistory();
      if (prev.length > 0) {
        (rl as unknown as { history: string[] }).history.unshift(...prev.slice().reverse());
      }
    } catch {
      /* 历史预置失败忽略（本轮照常用） */
    }
  }
  opts.onRl?.(rl);
  if (out instanceof ConsoleOutput) out.attachInput(rl);
  if (out instanceof MiniOutput) {
    out.setMultilineHandler((lines: string[]) => {
      if (lines.length === 0) return;
      const lead = lines.slice(0, -1);
      const tail = lines[lines.length - 1]!;
      contBuf.push(...lead.map((l) => (hasLineContinuation(l) ? l : `${l}\\`)));
      (rl as unknown as { line: string }).line = tail;
      (rl as unknown as { cursor: number }).cursor = tail.length;
      (rl as unknown as { setPrompt(s: string): void }).setPrompt(contPrompt());
      suggestPrint(dim(`  已载入 ${lines.length} 行组稿（回车发送 · \\ 续行 · Ctrl+C 放弃）`));
      rl.prompt(true);
    });
  }
  // 空闲提示符下的打 / 联想面板（纯显示被动监听；轮内 inTurn 一律不渲染不擦除）
  let inTurn = false;
  const miniBuffer = out instanceof MiniOutput ? new MiniInputBuffer() : undefined;
  // `!` shell 模式提示符态（codex composer bash mode）：函数作用域——TTY 监听器与主循环共用
  let bangPrompt = false;
  const basePrompt = opts.prompt ?? cyan('omni> ');
  /** 反斜杠续行累积（codex 多行 composer 的行式终端版：行尾 `\` 把后续行拼进同一条消息） */
  let contBuf: string[] = [];
  /** 当前提示符：bang > plan > normal（codex footer 模式指示；planMode 在下方声明，闭包运行时已就绪） */
  const applyPrompt = (): void => {
    const mode = bangPrompt ? 'bang' : planMode ? 'plan' : 'normal';
    (rl as unknown as { setPrompt(s: string): void }).setPrompt(formatModePrompt(mode, basePrompt));
  };
  // Esc 中断当前回合（codex `esc to interrupt`）：每轮独立 AbortController，
  // runAgent 经 runOpts.abortSignal 感知取消（loop 内首 chunk/工具边界检查）；
  // rearmAbort 由 loop 在 abort 消费后调用换新信号（与 TUI cancelRun 同机制）。
  let turnAbort: AbortController | null = null;
  const rearmTurnAbort = (): void => {
    turnAbort = new AbortController();
    runOpts.abortSignal = turnAbort.signal;
  };
  runOpts.rearmAbort = () => {
    rearmTurnAbort();
    if (miniBuffer?.hasInterrupt()) queueMicrotask(() => turnAbort?.abort());
  };
  rearmTurnAbort();
  if (miniBuffer && out instanceof MiniOutput) {
    runOpts.interruptPending = () => miniBuffer.hasInterrupt();
    runOpts.takeInterrupt = () => miniBuffer.takeInterrupt()?.text ?? null;
    out.setInputActions({
      busy: () => inTurn,
      pending: () => miniBuffer.pending(),
      continuedLines: () => contBuf.map(stripLineContinuation),
      submit: (text, mode) => {
        if (hasLineContinuation(text)) {
          contBuf.push(text);
          rl.setPrompt(contPrompt());
          return true;
        }
        const message = joinContinued([...contBuf, text], false).trim();
        contBuf = [];
        applyPrompt();
        if (!message) return true;
        miniBuffer.enqueue(message, mode);
        const history = (rl as unknown as { history: string[] }).history;
        if (history[0] !== message) history.unshift(message);
        try { saveInputHistory(history); } catch { /* 输入历史失败不丢待发送消息 */ }
        if (mode === 'steer') turnAbort?.abort();
        return true;
      },
      editLastQueued: () => miniBuffer.editLastQueued(),
      continueLine: text => {
        contBuf.push(hasLineContinuation(text) ? text : `${text}\\`);
        rl.setPrompt(contPrompt());
      },
    });
  }
  // /stop 拦截器接线（rl/contBuf 就绪后；触发时清续行累积防旧文本混入空行提交）
  stopHook = {
    isActive: () => inTurn && !!turnAbort && !turnAbort.signal.aborted,
    line: () => rl.line ?? '',
    swallow: () => {
      contBuf.length = 0;
      (rl as unknown as { line: string }).line = '';
      (rl as unknown as { cursor: number }).cursor = 0;
    },
    abort: () => {
      turnAbort?.abort();
    },
  };
  let inBracketedPaste = false;
  let pasteSawReturn = false;
  const pasteBuf: string[] = [];
  preKeyHook = (key?: MiniInputKey): boolean => {
    if (!key) return false;
    if (key.name === 'paste-start') {
      inBracketedPaste = true;
      pasteSawReturn = false;
      pasteBuf.length = 0;
      return false;
    }
    if (key.name === 'paste-end') {
      inBracketedPaste = false;
      pasteSawReturn = false;
      if (pasteBuf.length > 0) {
        if (out instanceof MiniOutput && out.hasComposer()) out.clearComposer();
        const cur = rl.line ?? '';
        contBuf.push(...pasteBuf.map((l) => (hasLineContinuation(l) ? l : `${l}\\`)));
        (rl as unknown as { setPrompt(s: string): void }).setPrompt(contPrompt());
        suggestPrint(dim(`  （已接收粘贴 ${pasteBuf.length + (cur ? 1 : 0)} 行，回车发送 · Ctrl+C 放弃）`));
        rl.prompt(true);
        pasteBuf.length = 0;
      }
      return false;
    }
    if (inBracketedPaste) {
      if (key.name === 'return' || key.name === 'enter') {
        if (key.name === 'enter' && pasteSawReturn) {
          pasteSawReturn = false;
          Object.assign(key, { name: 'escape', ctrl: false, meta: false, shift: false, miniHandled: true, miniBuffered: true });
          return true;
        }
        pasteSawReturn = key.name === 'return';
        pasteBuf.push(rl.line ?? '');
        (rl as unknown as { line: string }).line = '';
        (rl as unknown as { cursor: number }).cursor = 0;
        Object.assign(key, { name: 'escape', ctrl: false, meta: false, shift: false, miniHandled: true, miniBuffered: true });
        return true;
      }
      pasteSawReturn = false;
      return false;
    }
    // Shift+Enter / Alt+Enter 行内续行（现代终端多行编辑；console 模式需在 readline 提交前拦截）
    const isAltEnter = (key.meta && (key.name === 'return' || key.name === 'enter')) || key.sequence === '\x1b\r' || key.sequence === '\x1b\n';
    const isShiftEnter = (key.shift && (key.name === 'return' || key.name === 'enter')) || key.sequence === '\x1b[13;2u' || key.sequence === '\x1b[27;2;13~';
    if ((isAltEnter || isShiftEnter) && !inTurn && !(out instanceof MiniOutput && out.hasComposer())) {
      const cur = rl.line ?? '';
      contBuf.push(hasLineContinuation(cur) ? cur : `${cur}\\`);
      (rl as unknown as { line: string }).line = '';
      (rl as unknown as { cursor: number }).cursor = 0;
      (rl as unknown as { setPrompt(s: string): void }).setPrompt(contPrompt());
      Object.assign(key, { name: 'escape', ctrl: false, meta: false, shift: false, miniHandled: true, miniBuffered: true });
      rl.prompt();
      return true;
    }
    return false;
  };
  if (input.isTTY) {
    process.stdout.write(ENABLE_BRACKETED_PASTE);
    const flagged = input as unknown as { __omniKeypressOn?: boolean };
    if (!flagged.__omniKeypressOn) {
      classicReadline.emitKeypressEvents(input);
      flagged.__omniKeypressOn = true;
    }
    input.on('keypress', (_ch: unknown, key?: MiniInputKey) => {
      try {
        if (key?.miniBuffered || key?.miniHandled) return;
        if (!inTurn || !turnAbort || turnAbort.signal.aborted) return;
        // Esc 中断（codex status 行 `esc to interrupt`）；Ctrl+C 同样中断而非退出
        if (key?.name === 'escape' || (key?.ctrl && key?.name === 'c')) {
          miniBuffer?.deferInterrupts();
          turnAbort.abort();
        }
      } catch {
        /* 中断失败忽略，本轮自然结束 */
      }
    });
    // Ctrl+C 在 readline 行：轮内 abort（中断任务）；空闲清掉当前输入行
    // （codex clear_for_ctrl_c：清 draft 不退出；退出走 /exit 或 Ctrl+D；空行双击提供退出快捷）。
    // Shell 模式（`!` 开头）提示符同步回正常（下方的 bang 监听器平时维护，SIGINT 后补一次）。
    let lastEmptySigintTime = 0;
    let exiting = false;
    (rl as unknown as { on(e: string, h: () => void): void }).on('SIGINT', () => {
      try {
        if (exiting) return;
        if (inTurn) {
          turnAbort?.abort();
        } else {
          const cur = rl.line ?? '';
          if (cur === '' && contBuf.length === 0) {
            const now = Date.now();
            if (now - lastEmptySigintTime < 2000) {
              exiting = true;
              if (out instanceof MiniOutput && out.hasComposer()) out.clearComposer();
              suggestPrint(dim('  正在保存会话并退出…'));
              rl.close();
              return;
            }
            lastEmptySigintTime = now;
            if (out instanceof MiniOutput && out.hasComposer()) {
              out.clearComposer();
              suggestPrint(dim('（再次按 Ctrl+C 或按 Ctrl+D 退出）'));
            } else {
              process.stdout.write(`\n${dim('（再次按 Ctrl+C 或按 Ctrl+D 退出）')}\n`);
            }
            rl.prompt(true);
            return;
          }
          lastEmptySigintTime = 0;
          (rl as unknown as { line: string }).line = '';
          (rl as unknown as { cursor: number }).cursor = 0;
          bangPrompt = false;
          contBuf = [];
          pasteBuf.length = 0;
          applyPrompt();
          redrawBangPrompt();
        }
      } catch {
        /* 忽略 */
      }
    });
    // `!` shell 模式提示符（codex composer bash mode：`!` light_red bold 替代 `›`）：
    // 空闲时随行首 `!` 切换 prompt（状态翻转才重画，避免与联想面板打架）；轮内不动。
    // 空闲 Esc + 裸 `!`（无命令体）→ 退出 shell 模式（codex Esc 清空 bash mode）。
    const redrawBangPrompt = (): void => {
      try {
        rl.prompt(true);
      } catch {
        /* 接口已关闭，忽略 */
      }
    };
    input.on('keypress', (_ch: unknown, key?: MiniInputKey) => {
      try {
        if (key?.miniBuffered || key?.miniHandled) return;
        if (inTurn || !input.isTTY) return;
        const cur = rl.line ?? '';
        if (key?.name === 'escape' && isBangShellCommand(cur) && stripBangPrefix(cur) === '') {
          (rl as unknown as { line: string }).line = '';
          (rl as unknown as { cursor: number }).cursor = 0;
          bangPrompt = false;
          applyPrompt();
          redrawBangPrompt();
          return;
        }
        // 空行 Esc 取回上一条输入继续改（codex Esc edit-previous 对等；轮内不触发，
        // 续行累积中不动，模态选择器/审批提问期间本监听器被摘掉不会误触）。
        // 行缓冲单行：多行消息换行压空格（重排版由用户回车前完成）。
        if (key?.name === 'escape' && cur === '' && contBuf.length === 0) {
          const prev = lastUserText(messages);
          if (prev) {
            const flat = prev.replace(/\r?\n/g, ' ').trim();
            if (flat) setRlText(flat, flat.length);
            redrawInput();
          }
          return;
        }
        const want = isBangShellCommand(cur);
        // 续行积累中不动提示符（`… ` 指示优先；提交或空行后按键自然恢复）
        if (want !== bangPrompt && contBuf.length === 0) {
          bangPrompt = want;
          applyPrompt();
          if (key?.name !== 'return' && key?.name !== 'enter') redrawBangPrompt();
        }
        // Ctrl+R 历史搜索（codex history-search）：modal 选一条回填到输入行（不提交）；
        // Tab @ 选择同款 pickFromList；空历史直接放行
        if (key?.ctrl && key?.name === 'r') {
          const items = historySearchItems((rl as unknown as { history?: readonly string[] }).history ?? [], 50);
          if (items.length > 0) {
            void (async () => {
              try {
                const idx = await pickMenu(input, items, {
                  selected: 0,
                  hint: '↑↓ 导航 · 输入过滤 · Enter 回填 · Esc 取消',
                  filterable: true,
                });
                if (idx >= 0) {
                  const v = items[idx]!.value;
                  const parts = v.replace(/\r\n/g, '\n').split('\n');
                  if (parts.length > 1) {
                    contBuf = parts.slice(0, -1).map((l) => (hasLineContinuation(l) ? l : `${l}\\`));
                    (rl as unknown as { setPrompt(s: string): void }).setPrompt(contPrompt());
                    const tail = parts[parts.length - 1]!;
                    setRlText(tail, tail.length);
                  } else {
                    contBuf = [];
                    applyPrompt();
                    setRlText(v, v.length);
                  }
                }
              } catch {
                /* 选择器异常：保留原行 */
              }
              mentionPanel?.close();
              redrawInput();
            })();
          }
        }
      } catch {
        /* 提示符维护永不打断输入 */
      }
    });
  }
  const suggestPosition = (): { rows: number; cols: number; endRows: number; endCols: number } => {
    const pos = rl.getCursorPos();
    const editable = rl as unknown as { cursor: number };
    const cursor = editable.cursor;
    try {
      editable.cursor = rl.line.length;
      const end = rl.getCursorPos();
      return { ...pos, endRows: end.rows, endCols: end.cols };
    } finally {
      editable.cursor = cursor;
    }
  };
  const suggest = out instanceof MiniOutput && out.hasComposer() ? null : installSlashSuggest({
    stdin: input,
    getLine: () => rl.line,
    isActive: () => !inTurn,
    print: (s) => suggestPrint(s),
    getPosition: suggestPosition,
    replaceLine: (line) => {
      setRlText(line, line.length);
    },
    redraw: () => {
      try {
        rl.prompt(true);
      } catch {
        /* 接口已关闭，忽略 */
      }
    },
  });
  suggestRef = suggest; // completer（Tab）无进展时在临时面板展开清单
  // readline 行缓冲读写（Tab 提及插入用；promises 接口的 line/cursor 是可写属性）
  const rlCursor = (): number => (rl as unknown as { cursor?: number }).cursor ?? rl.line.length;
  const setRlText = (text: string, cursor: number): void => {
    (rl as unknown as { line: string }).line = text;
    (rl as unknown as { cursor: number }).cursor = cursor;
  };
  const redrawInput = (): void => {
    try {
      rl.prompt(true);
    } catch {
      /* 接口已关闭，忽略 */
    }
  };
  let mentionPanel: MentionSuggestHandle | null = null;
  // @ 提及联想面板：mini 复合输入栏自绘内联 @ 文件菜单，避免 stdout 直接输出破坏底部灰底输入区
  if (!(out instanceof MiniOutput && out.hasComposer())) {
    mentionPanel = installMentionSuggest({
      stdin: input,
      getLine: () => rl.line,
      getCursor: () => rlCursor(),
      getCwd: () => process.cwd(),
      isActive: () => !inTurn,
      print: (s) => suggestPrint(s),
      redraw: () => {
        redrawInput();
      },
    });
  }
  // stdin 流结束（EOF）时接口会自动关闭，之后不能再调 prompt，这里做安全守卫
  // 粘贴突发跟踪（独立监听，不看 inTurn——突发横跨多轮提交；只计数不消费按键）
  const pasteTracker = new PasteBurstTracker();
  if (input.isTTY) {
    input.on('keypress', (_ch: unknown, key?: MiniInputKey) => {
      try {
        if (key?.miniBuffered || key?.miniHandled) return;
        pasteTracker.key(key?.name);
      } catch {
        /* 计数永不打断输入 */
      }
    });
  }
  const safePrompt = () => {
    try {
      // 粘贴多行刚被按行提交过：在空闲提示符处提示一次（轮内不打断流式输出）
      const pasted = pasteTracker.takePending();
      if (pasted > 0) suggestPrint(dim(`（检测到粘贴 ${pasted} 行被分成多次提交；多行单消息请用 \\ 续行）`));
      // mini 轮末停放：输入行已有回填文字，用 prompt(true) 把光标留在末尾
      //（无参 prompt 会把光标重置为 0，退格删不掉；takeParked 消费一次，
      // console 等渲染层没有该方法，可选链回退 false，原行为不变）
      const preserve = (out as unknown as { takeParked?: () => boolean }).takeParked?.() ?? false;
      rl.prompt(preserve);
    } catch {
      /* 接口已关闭，忽略 */
    }
  };
  // Tab 拦截器（@ 提及选择；只观察 Tab，其余按键直接放行——readline 原生编辑零影响）。
  // 背景：readline 的 Tab 补全异步落行，被动面板在同一 tick 只能看到旧行；
  // 且多候选时原生 completer 只能哑巴列表、选不中。所以 @ 行的 Tab 在这里拥有：
  // 0 候选 → 放行（readline 哔一声）；1 候选 → 同步插入 + 同步擦面板；
  // 多候选 → 模态选择器（↑↓/Enter/Esc/数字，pickFromList 已验证组件）。
  // completer 对 @ 行一律 no-op（防双 UI 打架）；非 @ 的 Tab 全放行（/ 命令补全不受影响）。
  if (input.isTTY) {
    input.on('keypress', ((ss: unknown, key?: MiniInputKey) => {
      try {
        if (key?.miniBuffered || key?.miniHandled) return;
        if (key?.name === 'tab' && !key?.ctrl && !inTurn) {
          const cur = rl.line ?? '';
          if (!cur.trimStart().startsWith('/')) {
            const m = matchMention(cur, process.cwd(), rlCursor());
            if (m) {
              if (m.cands.length === 1) {
                const ins = applyMentionInsert(cur, m.atIndex, m.query.length, m.cands[0]!);
                setRlText(ins.text, ins.cursor);
                mentionPanel?.close();
                redrawInput();
              } else if (m.cands.length > 1) {
                void (async () => {
                  try {
                    const items = m.cands.slice(0, 15).map((c) => ({ label: `@${c}`, value: c }));
                    const idx = await pickMenu(input, items, {
                      selected: 0,
                      hint: `↑↓ 选择 · Enter 插入 · Esc 取消${m.cands.length > 15 ? '（仅列前 15，继续打字过滤）' : ''}`,
                    });
                    if (idx >= 0) {
                      const now = rl.line ?? '';
                      const m2 = matchMention(now, process.cwd(), rlCursor());
                      // 提及仍在同一位置才插入（选择期间行被改过则放弃，防错位）
                      if (m2 && m2.atIndex === m.atIndex) {
                        const ins = applyMentionInsert(now, m2.atIndex, m2.query.length, items[idx]!.value);
                        setRlText(ins.text, ins.cursor);
                      }
                    }
                  } catch {
                    /* 选择器异常：保留原行 */
                  }
                  mentionPanel?.close();
                  redrawInput();
                })();
              }
            }
          }
        }
      } catch {
        /* 拦截器永不打断输入 */
      }
    }) as (...args: unknown[]) => void);
  }
  // 计划模式（/plan 切换，会话级）：每轮同步进 runOpts.planMode（loop 只暴露只读工具 + 系统提示）
  let planMode = false;
  // 思考过程显示（/thinking 会话级切换；mini/console 的 Output 暴露同名属性，默认跟随配置）
  let showThinking = out instanceof MiniOutput || out instanceof ConsoleOutput
    ? out.showThinking
    : runOpts.showThinking !== false;
  // 安全权限档位（/permission 切换，会话级）：低=read / 中=safe / 高=ask / 全量=full。
  // 初始取入口配置（runOpts.permission = cfg.permission）；每轮同步 runOpts + 共用闸门 setTier
  let permission: PermissionTier = runOpts.permission ?? 'safe';
  // 当前模型运行时（/model 切换，会话级）：切换时重建 client 并更新共享引用（子代理同步）
  let currentClient: OpenAI = client;
  let currentModel = runOpts.modelRuntime?.model ?? model;
  // 会话标题（Codex thread-title / thread-name 项）与 git 分支（状态行/标题 git-branch 项）
  let currentSessionTitle: string | null = null;
  let cachedGitBranch: string | null | undefined;
  const getGitBranch = (): string | null => {
    if (cachedGitBranch !== undefined) return cachedGitBranch;
    try {
      cachedGitBranch = execSync('git rev-parse --abbrev-ref HEAD', {
        cwd: process.cwd(), encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 1000,
      }).trim() || null;
    } catch {
      cachedGitBranch = null;
    }
    return cachedGitBranch;
  };
  const applySessionTitle = (title: string | null): void => {
    currentSessionTitle = title;
    if (out instanceof MiniOutput) out.refreshTerminalTitle();
    else if (title) setTerminalTitle(title);
    else setTerminalTitle('');
  };
  const taskProgressText = (): string | undefined => {
    const list = runOpts.todoList;
    if (!list || list.length === 0) return undefined;
    const done = list.filter((x) => x.status === 'completed').length;
    return `Tasks ${done}/${list.length}`;
  };
  if (out instanceof MiniOutput) {
    const miniStatusBase = () => {
      const endpoint = (runOpts.models ?? []).find(m => m.name === currentModel);
      const window = describeModelContextWindow(
        resolveContextLimit(runOpts.cfg?.contextLimit, endpoint?.limit?.context), currentModel, endpoint?.apiModel
      );
      const contextUsed = out.lastPromptTokens ?? estimateContextTokens(messages);
      return { endpoint, window, contextUsed };
    };
    out.setComposerStatus(() => {
      const { window, contextUsed } = miniStatusBase();
      return {
        model: currentModel,
        effort: runOpts.reasoningEffort,
        contextLimit: window.source === 'fallback' ? undefined : window.value,
        contextUsed,
        estimated: out.lastPromptTokens === undefined,
        plan: runOpts.planMode ?? false,
        cwd: process.cwd(),
        gitBranch: getGitBranch(),
        permission,
        version: VERSION,
        inputTokens: out.totalPromptTokens,
        outputTokens: out.totalCompletionTokens,
        costUsd: out.totalCostUsd,
        sessionId: runOpts.sessionPath ? sessionIdFromPath(runOpts.sessionPath) : undefined,
        taskProgress: taskProgressText(),
        statusLineItems: runOpts.cfg?.mini?.statusLine,
      };
    });
    out.setTerminalTitleProvider(() => {
      const { window, contextUsed } = miniStatusBase();
      const cwd = process.cwd();
      return {
        items: runOpts.cfg?.mini?.terminalTitle,
        data: {
          appName: 'Omni',
          cwd,
          projectName: cwd.split('/').filter(Boolean).pop() ?? '/',
          gitBranch: getGitBranch(),
          threadName: currentSessionTitle ?? undefined,
          threadTitle: currentSessionTitle ?? undefined,
          sessionId: runOpts.sessionPath ? sessionIdFromPath(runOpts.sessionPath) : undefined,
          model: currentModel,
          modelWithReasoning: `${currentModel}${runOpts.reasoningEffort ? ` ${runOpts.reasoningEffort}` : ''}`,
          reasoning: runOpts.reasoningEffort,
          contextLimit: window.source === 'fallback' ? undefined : window.value,
          contextUsed,
          estimated: out.lastPromptTokens === undefined,
          version: VERSION,
          usedTokens: out.totalPromptTokens + out.totalCompletionTokens,
          inputTokens: out.totalPromptTokens,
          outputTokens: out.totalCompletionTokens,
          estimatedThreadCost: out.totalCostUsd,
          permission,
          taskProgress: taskProgressText(),
        },
      };
    });
  }
  const switchModel = (name: string): string | null => {
    // 从 runOpts.models 找目标端点（baseURL/apiKey/userAgent 已按配置展开），重建 client
    // 并更新 runOpts.modelRuntime——主循环与 delegate 子代理（闭包持有引用）同步生效
    const endpoint = (runOpts.models ?? []).find((m) => m.name === name);
    if (!endpoint) return `未知模型「${name}」——可用：${(runOpts.models ?? []).map((m) => m.name).join(' / ')}`;
    if (name === currentModel) return null; // 已是当前模型，无需切换
    currentClient = createClient(endpoint, endpoint.apiKey ?? '');
    currentModel = name;
    if (out instanceof MiniOutput) out.lastPromptTokens = undefined;
    if (runOpts.modelRuntime) {
      runOpts.modelRuntime.client = currentClient;
      runOpts.modelRuntime.model = name;
    }
    // per-model variants 联动：切换后思考级别/选项跟随该模型配置（端点展开时已回退全局缺省）
    runOpts.reasoningEffort = endpoint.reasoningEffort;
    runOpts.reasoningEffortOptions = endpoint.reasoningEffortOptions ?? runOpts.reasoningEffortOptions;
    // 压缩预算跟随新模型：手动覆盖（/context <档位>）> 模型配置 > 数据源自动识别（端点展开时已查表补缺）；未知模型清空（不误压）
    if (runOpts.context) runOpts.context.contextLimit = resolveContextLimit(runOpts.cfg?.contextLimit, endpoint.limit?.context);
    return null;
  };
  // 会话持久化：增量追加每轮新增消息。
  // savedCount 统计**可落盘**消息数（脚手架 system 消息不落盘，见 persistableMessages）：
  // · --continue/-r 恢复时历史已在文件里 → 从可落盘数起步，避免整段重复追加（review 抓到的 bug）；
  // · prepareContext 每轮可能 unshift 全局/项目记忆/预载 system 消息（不落盘）——按可落盘数
  //   切片不受下标偏移影响（否则恢复会话会把上轮回答重复写盘，实测抓到）
  // 会话文件路径取 runOpts.sessionPath（可变）：/resume、/session 恢复后会替换它，
  // 之后的持久化必须落到**新**文件（否则继续的对话会写进旧的空占位会话，e2e 抓到）
  let savedCount = persistableMessages(messages).length;
  const persistTurn = async (): Promise<void> => {
    if (!runOpts.sessionPath) return;
    const persistable = persistableMessages(messages);
    if (savedCount > persistable.length) savedCount = 0; // /clear 后上下文重置
    if (persistable.length <= savedCount) return;
    await appendSessionMessages(runOpts.sessionPath, persistable.slice(savedCount)).catch(() => {});
    savedCount = persistable.length;
    // 轨迹事件批量落盘（`{"t":"ev"}` 行与消息共存；失败静默不打扰对话）
    await runOpts.events?.flush().catch(() => {});
  };
  // 单候选继续整套（/session </id> 与 /resume </id> 及二者无参 picker 共用）：
  // loadSession/替换 messages/sessionPath/savedCount/重开 events/删空占位/标题。文案由 verb 区分（恢复/继续）。
    // 会话头重打（codex e8fdbf1：resume/fork/clear 等流程统一新鲜 compact 头；
    // mini 滚动终端只重打标题行，不带问候语/帮助——console 等非 mini 渲染层不动）。
    const reprintHeader = (): void => {
      const cfg = runOpts.cfg;
      if (cfg && out instanceof MiniOutput) out.reprintHeader(cfg, runOpts.permission);
    };
  const continueSessionFile = async (file: string, verb: string, label: string): Promise<void> => {
    const loaded = await loadSession(file);
    if (!loaded) {
      suggestPrint(red(`会话「${label}」加载失败`));
      return;
    }
    const prevPath = runOpts.sessionPath;
    messages.length = 0;
    messages.push(...loaded.messages);
    // 恢复/切换到另一个会话：上一会话「本会话记住」的审批不可继续生效。
    if (out instanceof MiniOutput) out.clearSessionApprovals();
    runOpts.sessionPath = file; // 继续追加到同一会话文件
    savedCount = persistableMessages(messages).length;
    // 轨迹记录器同步重开到新会话文件（读回其历史事件续 seq/turn；失败保留原内存事件）
    const oldEv = runOpts.events;
    runOpts.events = await EventRecorder.open(file).catch(() => oldEv);
    // 被替换的是本次交互刚创建的空占位会话（0 条消息）→ 删除，避免残留孤儿会话
    if (prevPath && prevPath !== file) await removeEmptySession(prevPath).catch(() => {});
    suggestPrint(green(`已${verb}会话 ${loaded.meta.id}（${loaded.messages.length} 条消息 · 模型 ${loaded.meta.model}${loaded.meta.title ? ` · 标题「${loaded.meta.title}」` : ''}）`));
    reprintHeader();
    applySessionTitle(loaded.meta.title ?? null);
  };
  if (opts.intro !== false) suggestPrint('输入任务开始；/exit 退出，/settings help 查看帮助。');
  safePrompt();
  // 会话收尾（/exit 与 EOF/Ctrl+D 共用：偏好落盘 + 事件 flush + 会话定稿 + 空占位清理）；
  // 幂等：EOF 紧跟 /exit 等重复路径只做一次
  let finished = false;
  const finishSession = async (): Promise<void> => {
    if (finished) return;
    finished = true;
    if (out instanceof MiniOutput) out.clearTerminalTitle();
    else setTerminalTitle('');
    if (input.isTTY) process.stdout.write(DISABLE_BRACKETED_PASTE);
    // 会话结束：把本轮新表达的偏好自动追加进全局记忆（autoMemory 开关；静默失败）
    if (runOpts.context?.autoMemory !== false && messages.some((m) => m.role === 'user')) {
      // 退出预算：死端点/慢网关不能拖住退出（失败会话实测两段提取串行拖几十秒）；
      // 正常端点几秒内完成，15s 只裁异常尾巴；超时后底层的 fetch 孤儿 resolve 也无副作用
      let budget: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          (async () => {
            await maybeWriteGlobalMemory(currentClient, currentModel, messages, {
              cwd: process.cwd(), sessionPath: runOpts.sessionPath,
            }).catch(() => {});
            // P0 项目级自动写入：提取项目持久事实 → 生成待提交片段（.omni/memory-pending.md，不直接改 AGENTS.md）
            await maybeWriteProjectMemory(currentClient, currentModel, messages).catch(() => {});
          })(),
          new Promise<void>((resolve) => {
            budget = setTimeout(resolve, 15_000);
          }),
        ]);
      } finally {
        if (budget !== undefined) clearTimeout(budget);
      }
    }
    // 轨迹事件最终落盘（persistTurn 已逐轮 flush，这里兜底退出边界）
    await runOpts.events?.flush().catch(() => {});
    if (runOpts.sessionPath) {
      await finalizeSession(runOpts.sessionPath).catch(() => {}); // 刷新会话更新时间
      // 仅命令（无真实对话）的会话文件是空占位 → 退出时删除，避免污染会话列表
      await removeEmptySession(runOpts.sessionPath).catch(() => {});
    }
  };
  // 本地模式后台自动化调度（mini/console 与 TUI 本地模式对等；共享 Server 模式由服务端调度避免双发）。
  // 仅当存在 active 自动化时启动，避免普通对话被无谓的后台轮询/真实用户自动化配置干扰。
  let localMiniAutomationScheduler: { stop: () => void; emitMcpNotification?: (server: string, method: string, params: Record<string, unknown>) => Promise<unknown> } | null = null;
  const pendingConsoleAutomationPrompts: string[] = [];
  const flushConsoleAutomationPrompt = (): void => {
    if (inTurn) { setTimeout(flushConsoleAutomationPrompt, 200); return; }
    const text = pendingConsoleAutomationPrompts.shift();
    if (!text) return;
    try { safePrompt(); rl.write(`${text}\n`); } catch { /* ignore */ }
  };
  if (!runOpts.remote) {
    try {
      if (listAutomations().some((r) => r.status === 'active')) {
        localMiniAutomationScheduler = createLocalAutomationScheduler({
          getCurrentSessionId: () => (runOpts.sessionPath ? sessionIdFromPath(runOpts.sessionPath) : null),
          isBusy: () => inTurn || contBuf.length > 0,
          enqueueCurrent: async (text) => {
            if (miniBuffer) miniBuffer.enqueue(text, 'queue');
            else {
              pendingConsoleAutomationPrompts.push(text);
              setTimeout(flushConsoleAutomationPrompt, 50);
            }
          },
          injectIdle: (text) => {
            if (inTurn || contBuf.length > 0) return false;
            try { safePrompt(); rl.write(`${text}\n`); return true; } catch { return false; }
          },
          getMcpHandles: () => runOpts.mcpHandles ?? [],
          getSafetyConfig: () => ({ ...(runOpts.cfg ?? {}), permission }),
          ...(out.requestApproval ? { requestApproval: (req) => out.requestApproval!(req) } : {}),
        }, {
          intervalMs: 2000,
          onRun: (ran) => {
            for (const rec of ran) {
              suggestPrint(dim(`自动化「${rec.name}」${rec.lastOutcome ?? 'fired'}${rec.lastOutput ? ` · ${rec.lastOutput.slice(0, 160)}` : ''}`));
            }
          },
          onGap: (info) => {
            const text = `MCP 事件流出现缺口：${info.server}/${info.event}（可能丢失事件${info.cursor ? ` · cursor=${info.cursor}` : ''}）`;
            suggestPrint(yellow(`⚠ ${text}`));
            emitAttention(out, { kind: 'error', message: text, title: 'Omni' });
          },
        });
        runOpts.onMcpNotify = (serverName, method, params) => {
          void localMiniAutomationScheduler?.emitMcpNotification?.(serverName, method, params).catch(() => {});
        };
      }
    } catch {
      /* 自动化调度初始化失败不影响交互会话 */
    }
  }
  const lineIterator = rl[Symbol.asyncIterator]();
  for (;;) {
    const queuedSubmission = miniBuffer?.shift();
    const next = queuedSubmission ? { done: false, value: queuedSubmission.text } : await lineIterator.next();
    if (next.done) break;
    const line = next.value;
    if (inBracketedPaste) {
      pasteBuf.push(line);
      continue;
    }
    // `/exit` 永远是退出：续行积累中也不被吞成消息正文（先清累积再走正常流程）
    if (line.trim() === '/exit') contBuf = [];
    // 问答消费行吞没（审批/提问的答案字节会同时进主 rl 行缓冲；命中渲染层记录即跳过，
    // 否则下一轮被当成用户消息误发给模型——双 readline 实锤教训）
    if ((out as unknown as { swallowQaLine?: (l: string) => boolean }).swallowQaLine?.(line)) {
      safePrompt();
      continue;
    }
    // 排队的完整消息是独立一条：不要与其后/此前残留的续行缓冲拼接（否则排队消息被改写）；
    // 残留续行保留给下一次手动输入。
    const fromQueue = queuedSubmission !== undefined;
    // 反斜杠续行（codex 多行 composer 的行式终端版）：行尾 `\` 累积去斜杠行，
    // 提示符切 `… `；完整块拼成一条消息一次提交（`!`/`/` 判定走拼好后的全文）
    if (!fromQueue && hasLineContinuation(line)) {
      contBuf.push(line);
      if (input.isTTY) (rl as unknown as { setPrompt(s: string): void }).setPrompt(contPrompt());
      safePrompt();
      continue;
    }
    const wasCont = !fromQueue && contBuf.length > 0;
    const rawParts = wasCont ? [...contBuf, line] : [line];
    if (!fromQueue) contBuf = [];
    if (wasCont && input.isTTY) applyPrompt();
    // bang（`!`）保留反斜杠交 sh 原生续行；其余去标记拼接（见 joinContinued）
    const full = joinContinued(rawParts, isBangShellCommand(rawParts.join('\n')));
    const cmd = full.trim();
    let customPrompt: string | null = null;
    if (cmd.startsWith('/') && out instanceof MiniOutput) out.clearCommandInput();
    // 回车后光标已在输入下一行；输出之前清掉下方的临时联想面板，不向上擦除回显。
    suggestRef?.confirmSubmit(cmd);
    if (input.isTTY && cmd !== '') {
      // 提交即落盘（crash/强杀不丢；空行不收；readline 本轮 history 由原生维护）
      saveInputHistory((rl as unknown as { history?: readonly string[] }).history ?? []);
    }
    if (isShortcutsHelpRequest(cmd)) {
      // 单行 `?`：快捷键帮助（codex `?` 覆盖层；问句照常进模型，不建检查点不调 LLM）
      for (const l of formatShortcutsHelp(out instanceof MiniOutput)) suggestPrint(dim(`  ${l}`));
      safePrompt();
      continue;
    }
    if (cmd === '/exit' || cmd === '/quit') {
      await finishSession();
      break;
    }
    // /copy 与 /thinking 是终端本地能力：共享 Server 模式下也不能把剪贴板/显示开关
    // 转给服务端；放在 remote 分支前，本地与远端会话使用同一套行为。
    if (cmd === '/copy' || cmd.startsWith('/copy ')) {
      const rawArgs = cmd.slice('/copy'.length).trim();
      const reply = lastAssistantText(messages);
      if (!reply.trim()) {
        suggestPrint(red('没有可复制的模型回复'));
        safePrompt();
        continue;
      }

      const targets = extractCopyTargets(reply);
      const replyTarget = targets.find((target) => target.kind === 'reply')!;
      const interactiveTty = Boolean(input.isTTY && output.isTTY);
      const usage = '用法：/copy [all | code [N] | quote [N] | list]';
      const fail = (message: string): void => suggestPrint(red(message));
      const targetName = (target: CopyTarget): string =>
        target.kind === 'reply' ? '上一条回复' : target.label;
      const copySelected = (target: CopyTarget): void => {
        const name = targetName(target);
        if (target.text.length === 0) {
          fail(`${name}为空，未修改剪贴板`);
          return;
        }
        copyTextToClipboard(target.text);
        suggestPrint(green(`已复制到剪贴板：${name}（${target.chars} 字符）`));
      };
      const pickCopyTarget = async (candidates: CopyTarget[]): Promise<CopyTarget | null> => {
        const items: PickerItem[] = candidates.map((target) => ({
          label: target.label,
          description: copyTargetDescription(target),
          value: target.id,
        }));
        try {
          const idx = await pickMenu(input, items, {
            selected: 0,
            title: '复制到剪贴板',
            hint: '↑↓ 选择 · Enter 复制 · Esc 取消',
          });
          // Esc / Ctrl+C 返回 -1：绝不触碰剪贴板。
          return idx >= 0 ? candidates[idx] ?? null : null;
        } catch (err) {
          fail(`复制选择器失败：${err instanceof Error ? err.message : String(err)}`);
          return null;
        }
      };

      const args = rawArgs ? rawArgs.split(/\s+/) : [];
      const action = args[0]?.toLowerCase() ?? '';

      if (!action) {
        if (interactiveTty && targets.length > 1) {
          const chosen = await pickCopyTarget(targets);
          if (chosen) copySelected(chosen);
        } else {
          // 非 TTY（脚本/管道）或回复只有整条回复一个目标：保持 /copy 直接复制整条回复。
          copySelected(replyTarget);
        }
        safePrompt();
        continue;
      }

      if (action === 'all' && args.length === 1) {
        copySelected(replyTarget);
        safePrompt();
        continue;
      }

      if (action === 'list' && args.length === 1) {
        suggestPrint(`可复制目标（${targets.length} 个）：`);
        targets.forEach((target, i) => {
          suggestPrint(dim(`  ${i + 1}. ${target.label}（${target.chars} 字符）`));
        });
        safePrompt();
        continue;
      }

      if (action === 'code' || action === 'quote') {
        const noun = action === 'code' ? '代码块' : '引用';
        if (args.length > 2) {
          fail(`参数过多。${usage}`);
          safePrompt();
          continue;
        }
        const kindTargets = targets.filter((target) => target.kind === action);
        if (args.length === 2) {
          const rawIndex = args[1]!;
          if (!/^[1-9]\d*$/.test(rawIndex) || !Number.isSafeInteger(Number(rawIndex))) {
            fail(`「/copy ${action} ${rawIndex}」的序号无效：请使用从 1 开始的正整数。${usage}`);
            safePrompt();
            continue;
          }
          const target = kindTargets[Number(rawIndex) - 1];
          if (!target) {
            fail(kindTargets.length === 0
              ? `上一条回复中没有${noun}（/copy list 查看）`
              : `/copy ${action} ${rawIndex} 超出范围：上一条回复共有 ${kindTargets.length} 个${noun}（/copy list 查看）`);
            safePrompt();
            continue;
          }
          copySelected(target);
          safePrompt();
          continue;
        }
        // 参数未指定 N：唯一目标直接复制；TTY 多个目标用过滤后的选择器；
        // 非 TTY 给出确定错误要求显式 N，避免脚本随机挑一个。
        if (kindTargets.length === 0) {
          fail(`上一条回复中没有${noun}（/copy list 查看）`);
        } else if (kindTargets.length === 1) {
          copySelected(kindTargets[0]!);
        } else if (interactiveTty) {
          const chosen = await pickCopyTarget(kindTargets);
          if (chosen) copySelected(chosen);
        } else {
          fail(`上一条回复有 ${kindTargets.length} 个${noun}，请用 /copy ${action} <1-${kindTargets.length}> 指定（/copy list 查看）`);
        }
        safePrompt();
        continue;
      }

      fail(`未知的 /copy 参数「${rawArgs}」。${usage}`);
      safePrompt();
      continue;
    }
    if (cmd === '/thinking' || cmd.startsWith('/thinking ')) {
      const arg = cmd.slice('/thinking'.length).trim().toLowerCase();
      if (arg && arg !== 'on' && arg !== 'off') {
        suggestPrint(red('用法：/thinking [on|off]'));
        safePrompt();
        continue;
      }
      const next = arg === 'on' ? true : arg === 'off' ? false : !showThinking;
      showThinking = next;
      runOpts.showThinking = next;
      if (out instanceof MiniOutput || out instanceof ConsoleOutput) out.showThinking = next;
      if (runOpts.remote?.status) runOpts.remote.status.showThinking = next;
      suggestPrint(dim(
        `思考过程显示：${next
          ? '已展开（后续请求显示，仍写入 .omni/last-thinking.md）'
          : '已收起（后续请求隐藏，仍写入 .omni/last-thinking.md）'}`
      ));
      safePrompt();
      continue;
    }
    // 共享服务模式只在本地维护编辑区；命令、上下文与会话副作用均交给 server。
    if (runOpts.remote) {
      if (!cmd) { safePrompt(); continue; }
      const remote = runOpts.remote;
      try {
        if (cmd.startsWith('/')) {
          const head = cmd.split(/\s+/)[0] ?? cmd;
          const PERM_LABEL: Record<string, string> = {
            read: '只读',
            ask: '请求批准',
            safe: '帮我批准',
            full: '完全访问',
          };
          const lines = await runRemoteCommand(remote, cmd, out, async (title, values, current, cmdHead) => {
            if (!input.isTTY) return null;
            const remoteModels = (remote.status.models ?? []) as Array<{
              name: string;
              displayName?: string;
              apiModel?: string;
              provider?: string;
              baseURL?: string;
              reasoningEffort?: string;
              limit?: { context?: number; output?: number };
            }>;
            const items: PickerItem[] = values.map((value) => {
              if (cmdHead === '/model') {
                const ep = remoteModels.find((m) => m.name === value);
                if (ep) {
                  return {
                    label: `${ep.displayName ?? ep.name}${ep.name === current ? ' (current)' : ''}`,
                    description: formatModelPickLabel(
                      { ...ep, intelligence: describeModelIntelligence(ep.name) ?? describeModelIntelligence(ep.apiModel) },
                      false
                    ).split(' · ').slice(1).join(' · '),
                    value,
                  };
                }
              }
              if (cmdHead === '/permission') {
                return { label: `${PERM_LABEL[value] ?? value}${value === current ? ' ✓' : ''}`, value };
              }
              return { label: `${value}${value === current ? ' ✓' : ''}`, value };
            });
            const selected = await pickMenu(input, items, {
              title, selected: Math.max(0, values.indexOf(current ?? '')), hint: 'enter select · esc back · ↑↓ navigate',
            });
            return selected >= 0 ? values[selected]! : null;
          });
          const remotePrompt = remote.lastCommandPrompt;
          remote.lastCommandPrompt = undefined;
          for (const text of lines) suggestPrint(text);
          if (remotePrompt) {
            // 共享 Server 自定义命令展开的 prompt：按普通用户消息发送（复用同一 remote.run 链路）
            inTurn = true;
            rearmTurnAbort();
            out.onUserMessage(cmd);
            const attachments = await remoteAttachments(remotePrompt, runOpts.initialImages);
            runOpts.initialImages = undefined;
            const reason = await remote.run(remotePrompt, { runOpts, attachments, echoed: true });
            messages.splice(0, messages.length, ...remote.messages);
            out.onTurnEnd(reason);
          } else {
            syncRemoteRunOptions(remote, runOpts);
            currentModel = remote.status.model ?? currentModel;
            permission = runOpts.permission ?? 'safe';
            planMode = runOpts.planMode ?? false;
            if (input.isTTY && !bangPrompt) applyPrompt();
            if (out instanceof MiniOutput && ['/new', '/clear', '/model', '/compact', '/resume', '/session', '/cd'].includes(head)) {
              out.lastPromptTokens = undefined;
              if (runOpts.cfg && ['/new', '/clear', '/cd'].includes(head)) {
                out.reprintHeader(runOpts.cfg, runOpts.permission);
              }
            }
            messages.splice(0, messages.length, ...remote.messages);
          }
        } else {
          const shell = isBangShellCommand(cmd);
          if (shell && !stripBangPrefix(cmd)) {
            safePrompt();
            continue;
          }
          inTurn = true;
          rearmTurnAbort();
          out.onUserMessage(cmd, queuedSubmission?.mode);
          const attachments = await remoteAttachments(cmd, runOpts.initialImages);
          runOpts.initialImages = undefined;
          const reason = await remote.run(shell ? stripBangPrefix(cmd) : cmd, { runOpts, attachments, echoed: true, shell });
          messages.splice(0, messages.length, ...remote.messages);
          out.onTurnEnd(reason);
        }
      } catch (error) {
        suggestPrint(red(`运行出错：${(error as Error).message}`));
        if (inTurn) out.onTurnEnd('error');
      } finally {
        inTurn = false;
        miniBuffer?.deferInterrupts();
        safePrompt();
      }
      continue;
    }
    if (isStopCommand(cmd)) {
      // /stop：空闲时没有正在执行的任务（轮内提交走前置拦截 abort，不会落到这里）
      suggestPrint(dim('（当前没有正在执行的任务）'));
      safePrompt();
      continue;
    }
    // 开新会话（/new 与 /clear 共用；codex 对等：两者都是 start_fresh_session——
    // 旧文件定稿保留 + 新文件 + 上下文/事件/撤销/审批记住全重置）。
    // /clear 复用同一套：同文件清空会在 resume 时复活已清内容（实锤 bug），必须换文件。
    const rotateFreshSession = async (): Promise<boolean> => {
      if (runOpts.sessionPath) {
        await finalizeSession(runOpts.sessionPath).catch(() => {});
        await removeEmptySession(runOpts.sessionPath).catch(() => {});
      }
      const file = await createSession({ project: process.cwd(), model: currentModel }).catch(() => null);
      if (!file) {
        suggestPrint(dim('（创建会话失败，无法写入会话目录）'));
        return false;
      }
      messages.length = 0;
      contBuf.length = 0;
      runOpts.sessionPath = file;
      savedCount = 0;
      const oldEvents = runOpts.events;
      runOpts.events = await EventRecorder.open(file).catch(() => oldEvents);
      runOpts.sessionHookNote = undefined;
      runOpts.hooks?.resetSessionStart();
      runOpts.undoStack?.clear();
      // 会话记住的审批跟会话文件走（codex allow-for-session 是会话级）：换文件即清掉
      if (out instanceof MiniOutput) out.clearSessionApprovals();
      return true;
    };
    if (cmd === '/clear') {
      // 清空即开新会话文件（codex ClearUi → start_fresh_session 对等；旧文件保留可找回）
      if (!(await rotateFreshSession())) {
        safePrompt();
        continue;
      }
      suggestPrint(dim('（已清空上下文，开始新一轮对话）'));
      reprintHeader();
      safePrompt();
      continue;
    }
    if (cmd === '/pwd') {
      // /pwd：显示当前工作目录（codex 同款；配合 /cd 使用）
      suggestPrint(process.cwd());
      safePrompt();
      continue;
    }
    if (cmd === '/new') {
      // 新建会话并回到初始状态（旧会话文件保留，可 --continue/-r 找回）
      if (!(await rotateFreshSession())) {
        safePrompt();
        continue;
      }
      suggestPrint(dim('（已新建会话，回到初始状态）'));
      reprintHeader();
      safePrompt();
      continue;
    }
    if (cmd === '/plan') {
      // 计划模式开关：只读调研（read_file/list_directory/search_code），不修改文件
      planMode = !planMode;
      runOpts.planMode = planMode;
      if (input.isTTY && !bangPrompt) applyPrompt();
      suggestPrint(
        planMode
          ? dim('已进入计划模式（只读调研，不会修改文件；/plan 退出）')
          : dim('已退出计划模式（可正常修改文件/执行命令）')
      );
      safePrompt();
      continue;
    }
    if (cmd === '/permission' || cmd.startsWith('/permission ')) {
      // /permission：显示当前档位；/permission 只读|请求批准|帮我批准|完全访问（或 read|safe|ask|full，兼容旧别名 低|中|高|全量）切换
      const want = cmd.slice('/permission'.length).trim();
      const PERMS: Record<string, PermissionTier> = {
        只读: 'read', 请求批准: 'ask', 帮我批准: 'safe', 完全访问: 'full',
        低: 'read', 中: 'safe', 高: 'ask', 全量: 'full',
        read: 'read', safe: 'safe', ask: 'ask', full: 'full',
      };
      const PERM_LABEL: Record<PermissionTier, string> = {
        read: '只读', safe: '帮我批准', ask: '请求批准', full: '完全访问',
      };
      // 切换整套（含未知校验/未信任锁定/切换打印；带参直调与 picker 确认共用）
      const applyPermissionChoice = (choice: string): void => {
        const next = PERMS[choice];
        if (!next) {
          suggestPrint(red(`未知权限「${choice}」——可选：只读 / 请求批准 / 帮我批准 / 完全访问`));
        } else if (runOpts.trusted === false && next !== 'read') {
          // 未信任目录：强制只读，禁止提升（工作区信任的硬约束，/permission 不能绕过）
          suggestPrint(red('当前目录未受信任——权限锁定为只读（read），无法提升（首次进入时批准信任即可提升）'));
        } else {
          permission = next;
          runOpts.permission = next;
          runOpts.safetyGate?.setTier(next); // 共用闸门（子代理）同步
          suggestPrint(out instanceof MiniOutput ? dim(`• Permissions changed to ${next}`) : green(`已切换安全权限 → ${PERM_LABEL[next]}`));
        }
      };
      if (!want) {
        if (input.isTTY) {
          // TTY 箭头选择器：四档（顺序 只读/read → 请求批准/ask → 帮我批准/safe → 完全访问/full，当前✓）
          const tiers: PermissionTier[] = ['read', 'ask', 'safe', 'full'];
          const items = tiers.map((t) => ({
            label: `${PERM_LABEL[t]}${permission === t ? ' ✓' : ''}`,
            value: t,
          }));
          const idx = await pickMenu(input, items, { selected: Math.max(0, tiers.indexOf(permission)), title: 'Select Permissions', hint: 'enter select · esc back · ↑↓ navigate' });
          if (idx < 0) {
            safePrompt();
            continue;
          }
          applyPermissionChoice(items[idx].value);
        } else {
          suggestPrint(dim(`当前安全权限：${PERM_LABEL[permission]}（/permission 只读|请求批准|帮我批准|完全访问 切换）`));
        }
      } else {
        applyPermissionChoice(want);
      }
      safePrompt();
      continue;
    }
    if (cmd === '/undo' || cmd.startsWith('/undo ')) {
      // /undo：撤销最近一次 write_file 修改（/undo all = 全部撤销，回到会话前状态）
      const stack = runOpts.undoStack;
      if (!stack || stack.size === 0) {
        suggestPrint(dim('没有可撤销的写操作（本次会话尚未修改文件）'));
        safePrompt();
        continue;
      }
      const all = /(?:^|\s)all(?=\s|$)/.test(cmd.slice(5));
      if (all) {
        // popAllForUndo：逆序 pop（新→旧）并逐个捕获 redo 候选（/redo all 可恢复）
        const entries = await stack.popAllForUndo();
        const results: string[] = [];
        for (const e of entries) results.push(await applyUndo(e).catch(() => `撤销失败：${e.path}`));
        suggestPrint(green(`已撤销全部 ${results.length} 个写操作`));
        for (const r of results) suggestPrint(dim(`· ${r}`));
        messages.push({ role: 'system', content: `[已执行 /undo all] 本次会话 ${results.length} 个文件修改已全部回滚，请勿再基于旧结果操作。` });
      } else {
        // popForUndo：pop 时捕获「撤销前」状态进 redo 栈（/redo 恢复）
        const entry = await stack.popForUndo();
        if (!entry) continue;
        const msg = await applyUndo(entry).catch(() => `撤销失败：${entry.path}`);
        suggestPrint(green(stack.size > 0 ? `${msg}（还有 ${stack.size} 个可撤销，/undo all 全部撤销）` : `${msg}（无更多可撤销）`));
        messages.push({ role: 'system', content: `[已执行 /undo] ${msg}。该文件的写操作已回滚，请勿再基于旧内容操作。` });
      }
      safePrompt();
      continue;
    }
    if (cmd === '/spec' || cmd.startsWith('/spec ')) {
      // /spec <特性>（1.0 P1-7）：生成规格三件套 .omni/specs/<slug>/（tasks 同步 todoList）
      const feature = cmd.slice('/spec'.length).trim();
      if (!feature) { suggestPrint(dim('用法：/spec <功能特性>')); safePrompt(); continue; }
      const { generateSpec } = await import('../agent/spec.js');
      const r = await generateSpec(currentClient, currentModel, feature, process.cwd(), runOpts.todoList);
      suggestPrint(r.ok ? green(r.message) : red(r.message));
      safePrompt();
      continue;
    }
    if (cmd === '/preset' || cmd.startsWith('/preset ')) {
      // /preset browser（1.0 P1-6）：一键安装浏览器自动化双雄 MCP（写全局配置）
      const { runPreset } = await import('../agent/preset.js');
      const r = await runPreset(cmd.slice('/preset'.length).trim());
      for (const l of r.lines) suggestPrint(l);
      safePrompt();
      continue;
    }
    if (cmd === '/import') {
      // /import：从 Claude Code 迁移配置（codex Import 对等；与顶层 omni import 同报告）
      const { importFromClaudeCode, reportImportResult } = await import('./import-claude.js');
      reportImportResult(importFromClaudeCode(process.cwd()));
      safePrompt();
      continue;
    }
    if (cmd === '/skill' || cmd === '/skills' || cmd.startsWith('/skill ') || cmd.startsWith('/skills ')) {
      // /skill（复数 /skills 对等上游）：列出已发现技能（SKILL.md）；find <词> 网络检索；add 安装（本会话即时生效）；show 查看内容
      const used = cmd.startsWith('/skills') ? '/skills' : '/skill';
      const args = cmd.slice(used.length).trim();
      // 查看整套（/skill show <name> 与无参 picker 确认共用）
      const showSkillByName = async (name: string): Promise<void> => {
        const content = await loadSkillContent(name);
        if (!content) {
          suggestPrint(red(`未找到技能「${name}」（/skill 查看已发现列表）`));
        } else {
          suggestPrint(dim(`技能「${name}」内容：`));
          suggestPrint(content);
        }
      };
      if (!args) {
        const skills = await discoverSkills();
        if (skills.length === 0) {
          suggestPrint(dim('未发现技能（.opencode/.claude/.agents/skills 下无 SKILL.md）。用 /skill find <关键词> 网络检索，或 /skill add <owner/repo> --skill <名称> 安装。'));
        } else if (input.isTTY) {
          // TTY 箭头选择器：label 沿用文本列表 tags 拼法，选中走 show 整套
          const items = skills.map((s) => {
            const tags: string[] = [];
            if (s.global) tags.push('全局');
            if (s.disableModelInvocation) tags.push('仅手动');
            if (s.context === 'fork') tags.push('子代理');
            if (s.source) tags.push(s.source);
            const tag = tags.length > 0 ? `（${tags.join(' · ')}）` : '';
            return { label: `${s.name} — ${s.description}${tag}`, value: s.name };
          });
          const idx = await pickMenu(input, items, { selected: 0 });
          if (idx < 0) {
            safePrompt();
            continue;
          }
          await showSkillByName(items[idx].value);
        } else {
          suggestPrint(dim(`已发现 ${skills.length} 个技能（模型可用 skill 工具按 name 加载；/skill find 网络检索更多）：`));
          for (const s of skills) {
            const tags: string[] = [];
            if (s.global) tags.push('全局');
            if (s.disableModelInvocation) tags.push('仅手动');
            if (s.context === 'fork') tags.push('子代理');
            if (s.source) tags.push(s.source);
            const tag = tags.length > 0 ? `（${tags.join(' · ')}）` : '';
            suggestPrint(dim(`· ${s.name} — ${s.description}${tag}`));
          }
        }
        safePrompt();
        continue;
      }
      const findM = args.match(/^find\s+(.+)$/);
      if (findM) {
        const query = findM[1].trim();
        suggestPrint(dim(`正在网络检索技能（npx skills find ${query}）…`));
        const { ok, output } = await runSkillsCli(['find', query]);
        if (!ok) {
          suggestPrint(red(`检索失败：${output.slice(0, 300) || 'npx skills 不可用'}`));
        } else {
          const results = parseSkillFindResults(output);
          if (results.length === 0) {
            suggestPrint(red(`没有匹配「${query}」的技能。`));
          } else {
            suggestPrint(dim(`找到 ${results.length} 个技能（安装：/skill add <owner/repo> --skill <技能名>）：`));
            for (const r of results.slice(0, 20)) suggestPrint(dim(`· ${r}`));
            if (results.length > 20) suggestPrint(dim(`… 还有 ${results.length - 20} 个（npx skills find ${query} 查看全部）`));
          }
        }
        safePrompt();
        continue;
      }
      const addTokens = args.split(/\s+/).filter(Boolean);
      if (addTokens[0] === 'add' && addTokens[1]) {
        const source = addTokens[1];
        const skillNameI = addTokens.indexOf('--skill');
        const skillName = skillNameI >= 0 ? addTokens[skillNameI + 1] : undefined;
        const isGlobal = addTokens.includes('--global');
        suggestPrint(dim(`正在安装 ${source}${skillName ? ` 的 ${skillName}` : '（仓库全部技能）'}…（npx skills add，可能需要下载）`));
        const cliArgs = ['add', source, ...(skillName ? ['--skill', skillName] : []), '-y'];
        const { ok, output } = await runSkillsCli(cliArgs, 180_000);
        if (!ok) {
          suggestPrint(red(`安装失败：${output.slice(0, 300) || 'npx skills 不可用'}`));
          for (const line of output.split('\n').slice(0, 10)) { if (line.trim()) suggestPrint(dim(`· ${line}`)); }
          safePrompt();
          continue;
        }
        // 安装成功：本会话即时生效——重新 discover + 刷新注入清单
        const oldSkills = await discoverSkills();
        if (isGlobal) {
          suggestPrint(dim('npx skills 暂不支持 --global 参数，已安装到项目目录。如需全局安装，请用 /skill add 不带 --global 后手动复制到 ~/.config/omni/skills/'));
        }
        const newSkills = await discoverSkills();
        const newNames = newSkills.filter((s) => !oldSkills.find((o) => o.name === s.name)).map((s) => s.name);
        if (messages && Array.isArray(messages)) {
          refreshSkillInjections(messages, newSkills);
        }
        suggestPrint(green(`安装完成！已安装：${(skillName ? [skillName] : newNames).join('、') || source}（本会话已生效，模型现在可用 skill 工具加载）`));
        if (newNames.length > 0) suggestPrint(dim(`新技能：${newNames.join('、')}（/skill show <名称> 查看内容）`));
        safePrompt();
        continue;
      }
      const showM = args.match(/^show\s+(\S+)$/);
      if (showM) {
        await showSkillByName(showM[1]);
        safePrompt();
        continue;
      }
      suggestPrint(red('用法：/skill（列出已发现）· /skill find <关键词>（网络检索）· /skill add <owner/repo> [--skill <名称>] [--global]（安装，本会话即时生效）· /skill show <名称>（查看内容）'));
      safePrompt();
      continue;
    }
    if (cmd === '/compact') {
      // /compact：手动触发长对话摘要压缩（与自动压缩同一实现）
      const before = messages.length;
      await summarizeContext(currentClient, currentModel, messages, { summarizeAt: 1, summarizeWindow: 8 }, runOpts.events);
      const after = messages.length;
      if (out instanceof MiniOutput && after < before) out.lastPromptTokens = undefined;
      if (after >= before) {
        suggestPrint(dim('上下文还很短或无可压缩内容（/compact 在长对话中才有明显效果）'));
      } else {
        suggestPrint(green(`已压缩 ${before - after} 条旧消息为摘要（保留最近 8 条原文）`));
      }
      safePrompt();
      continue;
    }
    if (cmd === '/recap') {
      // /recap：按需总结当前对话（codex Recap 对等；只读打印，不压缩、不改历史）
      suggestPrint(dim('正在生成会话摘要…'));
      const summary = await recapConversation(currentClient, currentModel, messages).catch(() => null);
      if (!summary) {
        suggestPrint(dim('（暂无可总结的对话内容）'));
      } else {
        // 走正文单元格（`• ` + Markdown 渲染，与 /review 同理）
        out.onAnswer(summary);
        out.onAnswerEnd();
      }
      safePrompt();
      continue;
    }
    if (cmd === '/agents') {
      // /agents：展示子代理（delegate）配置 + 已定义子代理 + 嵌套深度 + 模型路由（只读查看）
      // 可选参数：`/agents <name>` 展开查看某个已定义子代理的角色全文
      const showName = cmd.slice('/agents'.length).trim();
      if (showName) {
        const defs = runOpts.subagents ?? [];
        const def = defs.find((d) => d.name === showName);
        if (!def) {
          const avail = defs.map((d) => d.name).join('、');
          suggestPrint(red(`未找到子代理定义「${showName}」${avail ? `。可用：${avail}` : '（.agents/subagents/ 下未定义任何子代理）'}`));
        } else {
          suggestPrint(dim(`子代理定义：${def.name} — ${def.description}`));
          suggestPrint(dim(`· 模型：${def.model ?? '（继承主代理）'}`));
          suggestPrint(dim(`· 权限：${def.permission ?? '（继承主代理）'}`));
          suggestPrint(dim(`· 工具白名单：${def.tools?.length ? def.tools.join('、') : '（全部默认工具）'}`));
          suggestPrint(dim(`· 技能预载：${def.skills?.length ? def.skills.join('、') : '（无）'}`));
          suggestPrint(dim(`· 步数上限：${def.maxSteps ?? '（继承主代理）'}`));
          suggestPrint(dim(`· 定义文件：${def.path}`));
          suggestPrint(dim('· 角色指令：'));
          for (const l of def.instructions.split('\n')) suggestPrint(dim(`  ${l}`));
        }
        safePrompt();
        continue;
      }
      const tools = runOpts.tools ?? [];
      const hasDelegate = tools.some((t) => t.name === 'delegate');
      const subTools = tools.filter((t) => t.name !== 'delegate');
      suggestPrint(dim(`子代理配置（delegate）：${hasDelegate ? '已启用' : '未启用（allowSubagents=false）'}`));
      suggestPrint(dim(`· 当前模型：${currentModel}`));
      suggestPrint(dim(`· 模型路由：${runOpts.architectModel || runOpts.editorModel ? `architect=${runOpts.architectModel ?? currentModel}（/plan）· editor=${runOpts.editorModel ?? currentModel}（执行）` : '未配置（全部用当前模型）'}`));
      suggestPrint(dim(`· 最大循环步数：${runOpts.maxSubagentSteps ?? '（默认 10）'}`));
      suggestPrint(dim(`· 最大嵌套深度：${runOpts.maxSubagentDepth ?? '（默认 5）'}`));
      suggestPrint(dim(`· 子代理可用工具（${subTools.length}）：${subTools.map((t) => t.name).join('、')}`));
      const defs = runOpts.subagents ?? [];
      if (defs.length > 0) {
        suggestPrint(dim(`· 已定义子代理（${defs.length}，.agents/subagents/*.md；delegate agent= 或 /orchestrate --agents 选用）：`));
        for (const d of defs) {
          suggestPrint(dim(`  · ${d.name} — ${d.description}${d.model ? `（模型 ${d.model}）` : ''}${d.permission ? `（权限 ${d.permission}）` : ''}${d.tools ? `（工具 ${d.tools.join(',')}）` : ''}${d.skills ? `（技能 ${d.skills.join(',')}）` : ''}${d.maxSteps ? `（步数 ${d.maxSteps}）` : ''}`));
        }
      } else {
        suggestPrint(dim('· 已定义子代理：无（.agents/subagents/ 下可放 <name>.md 声明命名子代理）'));
      }
      suggestPrint(dim('说明：模型可用 delegate 工具把独立子任务委托给子代理（隔离上下文，可嵌套）；子代理共用安全闸门。/orchestrate 并行编排、/goal 目标机制。'));
      safePrompt();
      continue;
    }
    if (cmd === '/orchestrate' || cmd.startsWith('/orchestrate ')) {
      // /orchestrate：fan-out 并行 delegate → 汇总 → 对抗审查（第六节 P2 轻量版）。
      // 独立于 messages 历史（编排是一次性输出，不污染对话上下文）。
      if (!runOpts.safetyGate) {
        suggestPrint(red('/orchestrate 需要安全闸（当前环境异常）'));
      } else {
        try {
          const { combined, review } = await runOrchestrate(cmd.slice('/orchestrate'.length).trim(), runOpts.subagents, {
            client: currentClient,
            model: currentModel,
            runOpts,
            log: (t) => suggestPrint(dim(t)),
            onSubagentEvent: (ev) => out.onSubagentEvent?.(ev),
          });
          suggestPrint('');
          suggestPrint(green('═══ 综合结果 ═══'));
          suggestPrint(combined);
          suggestPrint(green('═══ 对抗审查 ═══'));
          suggestPrint(review);
        } catch (err) {
          suggestPrint(red(String((err as Error)?.message ?? err)));
        }
      }
      safePrompt();
      continue;
    }
    const goalCmd = cmd === '/goal' || cmd.startsWith('/goal ') || cmd === '/loop' || cmd.startsWith('/loop ');
    if (goalCmd) {
      // /goal（别名 /loop）：目标机制——自动推导验收标准并循环执行直至达标（--accept 显式标准，--max 上限）
      if (!runOpts.safetyGate) {
        suggestPrint(red('/goal 需要安全闸（当前环境异常）'));
      } else {
        try {
          const raw = (cmd.startsWith('/goal') ? cmd.slice('/goal'.length) : cmd.slice('/loop'.length)).trim();
          // 流式输出：推导/验收判定逐字打印（dim 内联，段结束换行）——无树形框线
          const stream = (() => {
            let opened = false;
            return {
              start(prefix: string) {
                opened = true;
                process.stdout.write(dim(prefix));
              },
              chunk(text: string) {
                if (opened) process.stdout.write(dim(text));
              },
              end() {
                if (opened) {
                  opened = false;
                  process.stdout.write('\n');
                }
              },
            };
          })();
          const result = await runGoal(raw, {
            client: currentClient,
            model: currentModel,
            runOpts,
            log: (t) => suggestPrint(dim(t)),
            onStream: () => stream,
            onSubagentEvent: (ev) => out.onSubagentEvent?.(ev),
          });
          suggestPrint('');
          suggestPrint(result);
        } catch (err) {
          suggestPrint(red(String((err as Error)?.message ?? err)));
        }
      }
      safePrompt();
      continue;
    }
    if (cmd === '/review') {
      // /review：typecheck + git diff → LLM 审查（独立请求，不进历史）
      suggestPrint(dim('正在收集改动并运行 typecheck…'));
      const checkCmd = detectCheckCommand();
      const check: { command: string | null; output: string } = checkCmd
        ? { command: checkCmd, output: (await captureCommand(checkCmd, 120_000)).output }
        : { command: null, output: '（无脚本）' };
      const diff = await collectDiff();
      if (!diff.ok) {
        suggestPrint(red(`无法获取 git diff：${diff.output.slice(0, 200)}`));
      } else if (diff.output === '（无改动）') {
        suggestPrint(red('工作区没有改动可审查（git diff 为空）'));
      } else {
        suggestPrint(dim(`typecheck：${check.output === '（无输出）' ? '通过（无输出）' : check.output.split('\n').slice(0, 3).join(' · ')}`));
        const review = await reviewCode(currentClient, currentModel, diff.output, { command: check.command, output: check.output });
        if (!review) {
          suggestPrint(red('审查失败（网络 / API 问题），请重试'));
        } else {
          suggestPrint(green(`审查结果（${diff.output.length} 字符改动）：`));
          // 走正文单元格（`• ` + Markdown 渲染，各渲染端一致；裸 console.log 会丢版式）
          out.onAnswer(review);
          out.onAnswerEnd();
        }
      }
      safePrompt();
      continue;
    }
    if (cmd === '/btw' || cmd.startsWith('/btw ')) {
      // /btw：旁问——不打断任务的侧问（只读工具循环 + 答案不进对话历史；--keep 留下）
      const { parseBtwArgs, askBtw, formatBtwNote } = await import('../agent/btw.js');
      const { keep, question } = parseBtwArgs(cmd.slice('/btw'.length));
      if (!question) {
        suggestPrint(dim('用法：/btw [--keep] <问题> —— 不打断任务的旁问（只读工具查证，答案不进对话历史；--keep 留在上下文）'));
      } else {
        suggestPrint(dim('旁问中（只读工具）…'));
        const r = await askBtw(currentClient, currentModel, messages, question, {
          cwd: process.cwd(),
          onTool: (name) => suggestPrint(dim(`  · ${name}`)),
        });
        if (!r.ok) {
          suggestPrint(red(`旁问失败：${r.error ?? '未知错误'}`));
        } else {
          if (r.answer) {
            // 走正文单元格（`• ` + Markdown 渲染，与 /review 同理）
            out.onAnswer(r.answer);
            out.onAnswerEnd();
          } else {
            suggestPrint('（没有回答）');
          }
          suggestPrint(dim(`—— 旁问结束（${r.toolCalls} 次只读工具调用，未进入对话历史${keep ? '' : '；加 --keep 可留在上下文'}）`));
          if (keep && r.answer) {
            messages.push({ role: 'system', content: formatBtwNote(question, r.answer) });
            suggestPrint(green('已留在对话上下文（--keep）'));
          }
        }
      }
      safePrompt();
      continue;
    }
    if (cmd === '/variants' || cmd.startsWith('/variants ')) {
      // /variants：显示当前思考级别/命名变体；<级别> 切字符串级别；<id> 命中当前模型
      // 的命名 variants 表时切换叠加层（1.0 P0-3，未知报错列可用项）
      const opts = runOpts.reasoningEffortOptions ?? [];
      const ep = (runOpts.models ?? []).find((m) => m.name === currentModel);
      const namedIds = Object.keys(ep?.variants ?? {});
      const want = cmd.slice('/variants'.length).trim();
      // 三分支赋值 + 持久化（带参直调 / picker 确认后复用同一套）
      const applyVariant = (name: string): void => {
        if (!opts.includes(name) && !namedIds.includes(name)) {
          suggestPrint(red(`未知思考级别「${name}」——可选：${[...opts, ...namedIds.map((id) => `${id}(命名)`)].join(' / ')}`));
        } else if (namedIds.includes(name) && !opts.includes(name)) {
          runOpts.activeVariant = name;
          suggestPrint(out instanceof MiniOutput ? dim(`• Variant changed to ${name}`) : green(`已切换命名变体 → ${name}`));
          const cfg = runOpts.cfg;
          if (cfg) {
            const res = persistVariantToConfig(name, cfg, currentModel);
            if (!(out instanceof MiniOutput) || !res.ok) suggestPrint(res.ok ? dim(res.message) : yellow(res.message));
          }
        } else if (!namedIds.includes(name) && runOpts.activeVariant && !ep?.variants?.[runOpts.activeVariant]?.reasoningEffort) {
          // 字符串级别 + 当前叠加层无自带 effort → 切级别同时清除命名叠加（避免语义打架）
          runOpts.reasoningEffort = name;
          runOpts.activeVariant = undefined;
          suggestPrint(out instanceof MiniOutput ? dim(`• Reasoning effort changed to ${name}`) : green(`已切换思考级别 → ${name}（已退出命名变体）`));
          const cfg = runOpts.cfg;
          if (cfg) {
            const res = persistReasoningEffortToConfig(name, cfg, currentModel);
            if (!(out instanceof MiniOutput) || !res.ok) suggestPrint(res.ok ? dim(res.message) : yellow(res.message));
          }
        } else {
          runOpts.reasoningEffort = name;
          suggestPrint(out instanceof MiniOutput ? dim(`• Reasoning effort changed to ${name}`) : green(`已切换思考级别 → ${name}`));
          const cfg = runOpts.cfg;
          if (cfg) {
            const res = persistReasoningEffortToConfig(name, cfg, currentModel);
            if (!(out instanceof MiniOutput) || !res.ok) suggestPrint(res.ok ? dim(res.message) : yellow(res.message));
          }
        }
      };
      if (!want) {
        if (opts.length === 0 && namedIds.length === 0) {
          suggestPrint(dim('当前模型没有可切换的思考级别。'));
          safePrompt();
          continue;
        }
        if (input.isTTY) {
          // TTY 箭头选择器：effort 原样 + 命名 variant（value 加 variant: 前缀分流）
          const items = [
            ...opts.map((o) => ({
              label: `${o}${!runOpts.activeVariant && runOpts.reasoningEffort === o ? ' ✓' : ''}`,
              value: o,
            })),
            ...namedIds.map((id) => {
              const v = ep?.variants?.[id];
              const extra = [v?.description, v?.reasoningEffort].filter(Boolean).join(' · ');
              return {
                label: `${id}（命名${extra ? ` · ${extra}` : ''}）${runOpts.activeVariant === id ? ' ✓' : ''}`,
                value: `variant:${id}`,
              };
            }),
          ];
          const curValue = runOpts.activeVariant ? `variant:${runOpts.activeVariant}` : (runOpts.reasoningEffort ?? '');
          const curIdx = items.findIndex((it) => it.value === curValue);
          const idx = await pickMenu(input, items, { selected: curIdx >= 0 ? curIdx : 0, title: 'Select Reasoning Effort / Variant', hint: 'enter select · esc back · ↑↓ navigate' });
          if (idx < 0) {
            safePrompt();
            continue;
          }
          const picked = items[idx].value;
          applyVariant(picked.startsWith('variant:') ? picked.slice('variant:'.length) : picked);
        } else {
          const cur = runOpts.activeVariant
            ? `命名变体 ${runOpts.activeVariant}`
            : (runOpts.reasoningEffort ?? '（未设置，用模型默认）');
          suggestPrint(dim(`当前：${cur}（级别：${opts.join('|')}${namedIds.length ? ` · 命名：${namedIds.join('|')}` : ''}）`));
        }
      } else {
        applyVariant(want);
      }
      safePrompt();
      continue;
    }
    if (cmd === '/settings' || cmd.startsWith('/settings ')) {
      // /settings：子设置分发（help 帮助 · models 模型能力快照；其余 TUI 专属面板只在全屏模式可用）。
      // 配置文件 statusline 字段对所有模式生效（TUI 渲染时读取）。
      const sub = cmd.slice('/settings'.length).trim();
      const subCmd = sub.split(/\s+/)[0] ?? '';
      const subArg = sub.slice(subCmd.length).trim();
      if (subCmd === 'help' || subCmd === '') {
        if (subCmd === '') {
          suggestPrint(dim('/settings 子设置：help 帮助 · models [refresh] 模型能力快照 · language 界面语言（TUI 面板） · theme 主题（TUI 面板） · tokens 当次 token 统计（TUI） · doctor 环境诊断（TUI） · statusline 见下'));
        } else {
          printHelp(runOpts.cfg?.language ?? 'zh', 'interactive');
        }
        safePrompt();
        continue;
      }
      if (subCmd === 'models') {
        if (!subArg) {
          const info = snapshotInfo();
          suggestPrint(dim(`模型能力快照：${info.source === 'user' ? '用户更新' : '内置快照'} · ${info.count} 模型 · 生成于 ${info.generatedAt.slice(0, 10)}（${info.ageDays} 天前）`));
          suggestPrint(dim('/settings models refresh 在线更新（models.dev → 用户配置目录，当前会话立即生效；默认不自动更新）'));
        } else if (subArg === 'refresh') {
          suggestPrint(dim('正在拉取 models.dev 并重建快照…（无需 API Key）'));
          const res = await refreshModelContextSnapshot();
          if (res.ok) {
            suggestPrint(green(`✅ 快照已更新：${res.info.count} 模型 · 生成于 ${res.info.generatedAt.slice(0, 10)} · 当前会话立即生效`));
            suggestPrint(dim(`已写入 ${res.file}（下次启动自动覆盖内置；删除该文件恢复内置快照）`));
          } else {
            suggestPrint(red(`✗ 快照更新失败：${res.error}（保留旧快照，可稍后重试）`));
          }
        } else {
          suggestPrint(red(`未知子命令「${subArg}」——可用：/settings models（状态）· /settings models refresh（在线更新）`));
        }
        safePrompt();
        continue;
      }
      // TUI 专属设置（底部状态行 statusline 的可视化配置面板只在 TUI 有——
      // CLI 模式无该界面）。配置文件 statusline 字段对所有模式生效（TUI 渲染时读取）。
      suggestPrint(dim('/settings 是 TUI（全屏）模式命令：/settings statusline 用面板配置底部状态行（空格勾选 · ←/→ 排序 · Enter 保存生效）· /settings language 切换界面语言 · /settings theme 切换主题 · /settings tokens 显示/隐藏当次 token 统计 · /settings doctor 环境诊断。'));
      suggestPrint(dim('CLI 模式可直接编辑配置文件 statusline 字段（段：speed/cache/tokens/context；对齐：statuslineAlign = left/center/right，空数组 = 不显示），TUI 渲染时读取。'));
      safePrompt();
      continue;
    }
    if (cmd === '/model' || cmd.startsWith('/model ')) {
      // /model：显示当前模型 + 可用列表；/model <名称> 切换；/model add <名称> [--base-url] [--api-key] [--user-agent] 添加并持久化
      const want = cmd.slice('/model'.length).trim();
      const models = runOpts.models ?? [];
      // 按名切换整套逻辑（带参直调 / picker 确认后复用同一套，文案与持久化原样）
      const switchToModel = (name: string): void => {
        const ep = models.find((m) => m.name === name);
        if (!ep) {
          suggestPrint(red(`未知模型「${name}」——可用：${models.map((m) => m.name).join(' / ')}（/model add <名称> [--base-url] [--api-key] 添加，config models 可配不同端点）`));
          return;
        }
        const changed = name !== currentModel;
        if (changed) switchModel(name);
        const cfg = runOpts.cfg;
        if (out instanceof MiniOutput) {
          const effort = runOpts.reasoningEffort ?? ep.reasoningEffort ?? cfg?.reasoningEffort;
          suggestPrint(dim(`• Model ${changed ? 'changed' : 'set'} to ${name}${effort ? ` ${effort}` : ''}`));
        } else {
          suggestPrint(changed
            ? green(`已切换模型 → ${name}${ep.baseURL ? `（${ep.baseURL}）` : ''}${ep.reasoningEffort ? `（思考级别 ${ep.reasoningEffort}）` : ''}`)
            : dim(`已是当前模型 ${name}`));
        }
        if (changed && cfg) {
          const res = persistModelDefaultToConfig(name, cfg);
          if (!(out instanceof MiniOutput) || !res.ok) suggestPrint(res.ok ? dim(res.message) : yellow(res.message));
        }
      };
      if (!want) {
        if (input.isTTY && models.length > 0) {
          // TTY 箭头选择器（文案见 formatModelPickLabel：名称 · provider · 上下文k/输出k · 思考级别 · 智能指数 · 当前✓）
          const items = models.map((m) => ({
            label: `${m.displayName ?? m.name}${m.name === currentModel ? ' (current)' : ''}`,
            description: formatModelPickLabel({ ...m, intelligence: describeModelIntelligence(m.name) ?? describeModelIntelligence(m.apiModel) }, false).split(' · ').slice(1).join(' · '),
            value: m.name,
          }));
          const curIdx = models.findIndex((m) => m.name === currentModel);
          const idx = await pickMenu(input, items, { selected: curIdx >= 0 ? curIdx : 0, title: 'Select Model', hint: 'enter select · esc back · ↑↓ navigate' });
          if (idx < 0) {
            safePrompt();
            continue;
          }
          switchToModel(items[idx].value);
        } else {
          suggestPrint(dim(`当前模型：${currentModel}（可用：${models.length > 0 ? models.map((m) => m.name).join(' / ') : currentModel}；/model <名称> 切换 · /model add <名称> [--base-url] [--api-key] 添加 · /model fetch 拉取网关模型列表 · config models/providers 可配多端点）`));
        }
      } else if (want === 'fetch' || want.startsWith('fetch ')) {
        // /model fetch [名称]（1.0 P1）：GET {baseURL}/models 自动补全——OpenAI 兼容协议
        // 通用能力（Ollama/LM Studio/vLLM/各类网关）。列出本地未登记的远端 id。
        const target = want.slice('fetch'.length).trim();
        const ep = target ? models.find((m) => m.name === target) : models.find((m) => m.name === currentModel);
        if (!ep?.baseURL) {
          suggestPrint(red(`/model fetch${target ? ` ${target}` : ''}：未找到带 baseURL 的端点`));
        } else {
          try {
            const ids = await discoverModels(ep);
            const known = new Set(models.flatMap((m) => [m.name, m.apiModel ?? '']));
            const fresh = ids.filter((id) => !known.has(id));
            suggestPrint(green(`远端共 ${ids.length} 个模型，未在本地列表的 ${fresh.length} 个：`));
            for (const id of fresh.slice(0, 30)) suggestPrint(`  · ${id}`);
            if (fresh.length > 30) suggestPrint(dim(`  … 还有 ${fresh.length - 30} 个`));
            suggestPrint(dim('添加：/model add <名> --base-url <端点> --api-key <key>；或编辑 config providers/models'));
          } catch (err) {
            suggestPrint(red(`模型发现失败：${err instanceof Error ? err.message : err}`));
          }
        }
      } else if (want.startsWith('add')) {
        // /model add <名称> [--base-url <url>] [--api-key <key>] [--user-agent <ua>]：
        // 解析 → 运行时注册（缺省字段回退顶层配置）→ 切换 → 持久化到配置文件
        const parsed = parseModelAddArgs(want.slice(3));
        if (!parsed.ok) {
          suggestPrint(red(parsed.error));
          safePrompt();
          continue;
        }
        const cfg = runOpts.cfg;
        const endpoint = {
          name: parsed.name,
          baseURL: parsed.baseURL ?? cfg?.baseURL,
          apiKey: parsed.apiKey ?? cfg?.apiKey,
          userAgent: parsed.userAgent ?? cfg?.userAgent,
          // per-model variants：用户显式配了顶层选项 → 继承；未配 → 按模型名从数据源查表推导
          //（cfg.reasoningEffortOptions 默认 [] 是「未配置」语义——传 undefined 才走查表）
          reasoningEffortOptions: resolveReasoningEffortOptions(
            cfg?.reasoningEffortOptions?.length ? cfg.reasoningEffortOptions : undefined,
            parsed.name
          ),
          reasoningEffort: cfg?.reasoningEffort,
          // context 上限立即查表补缺（footer/status 当次会话即可见，不必等重启）
          limit: autoFillLimit(undefined, parsed.name),
        };
        // 注册进运行时模型表（同名覆盖）：子代理/主循环经 modelRuntime 用新端点
        const existing = models.find((m) => m.name === parsed.name);
        if (existing) Object.assign(existing, endpoint);
        else runOpts.models = [...models, endpoint];
        switchModel(parsed.name); // 重建 client + 更新 modelRuntime（子代理同步）
        suggestPrint(green(`已添加并切换模型 → ${parsed.name}${endpoint.baseURL ? `（${endpoint.baseURL}）` : ''}`));
        // 持久化：只写用户**显式给出**的字段（缺省字段运行时回退顶层即可，
        // 不要烘焙进配置文件——否则顶层改 UA 后模型条目还留着旧值）；
        // 纯 JSON 配置文件自动追加；JSONC 提示手动添加（不破坏注释）
        if (cfg) {
          const res = persistModelToConfig(
            parsed.name,
            { baseURL: parsed.baseURL, apiKey: parsed.apiKey, userAgent: parsed.userAgent },
            cfg
          );
          suggestPrint(res.ok ? dim(res.message) : yellow(res.message));
        }
      } else {
        switchToModel(want);
      }
      safePrompt();
      continue;
    }
    if (cmd === '/status') {
      // /status：会话状态汇总（含上下文用量，原 /context 已并入）
      const cfg = runOpts.cfg;
      const curEp = (runOpts.models ?? []).find((m) => m.name === currentModel);
      const contextWindow = describeModelContextWindow(
        resolveContextLimit(cfg?.contextLimit, curEp?.limit?.context),
        currentModel,
        curEp?.apiModel
      );
      for (const line of fullStatusReport({
        model: currentModel,
        permission: runOpts.permission ?? permission,
        tokens: sumSessionUsage(messages),
        planMode: runOpts.planMode ?? false,
        reasoningEffort: runOpts.reasoningEffort,
        sessionPath: runOpts.sessionPath,
        scaffolds: detectScaffolds(messages),
        sandbox: runOpts.sandbox,
        trusted: runOpts.trusted,
        memoryFiles: memoryFilesFromMessages(messages),
        globalMemory: messages.some((m) => typeof m.content === 'string' && m.content.startsWith('[全局记忆')),
        contextWindow,
        intelligence: describeModelIntelligence(currentModel) ?? describeModelIntelligence(curEp?.apiModel),
      }, {
        messages,
        summarizeAt: runOpts.cfg?.summarizeAt ?? 40,
        compressRatio: runOpts.cfg?.contextCompressRatio,
      })) suggestPrint(dim(line));
      safePrompt();
      continue;
    }
    if (cmd === '/usage') {
      // /usage：会话 token 用量与成本估算
      const curEp = (runOpts.models ?? []).find((m) => m.name === currentModel);
      for (const line of usageReport(messages, currentModel, {
        endpointPrice: curEp?.price,
        apiModel: curEp?.apiModel,
      })) suggestPrint(dim(line));
      safePrompt();
      continue;
    }
    if (cmd === '/warnings') {
      // /warnings：查看本会话 retained 警告（codex /warnings + F2 对等）——
      // MCP 建连失败/未信任降级/代理失败等只打印一次，滚走后在此回看
      const kept = sessionWarnings();
      if (kept.length === 0) {
        suggestPrint(dim('（本会话暂无警告：MCP/信任/网络降级会保留在这里）'));
      } else {
        suggestPrint(dim(`会话警告（${kept.length} 条）：`));
        for (const w of kept) suggestPrint(dim(`· [${w.source}] ${w.message}`));
      }
      safePrompt();
      continue;
    }
    if (cmd === '/context' || cmd.startsWith('/context ')) {
      // /context：调整上下文窗口（/context 256|400|512|750|1000 手动覆盖，单位 K；
      // /context 默认 清除覆盖跟随模型自动；无参查看当前生效值）。覆盖驱动压缩触发
      // 预算与用量显示分母，并持久化到配置文件。
      const parsed = parseContextSetArg(cmd.slice('/context'.length));
      const curEp = (runOpts.models ?? []).find((m) => m.name === currentModel);
      if (parsed.kind === 'error') {
        suggestPrint(red(parsed.message));
      } else if (parsed.kind === 'clear') {
        if (runOpts.cfg) delete runOpts.cfg.contextLimit;
        if (runOpts.context) runOpts.context.contextLimit = curEp?.limit?.context;
        suggestPrint(dim('已清除手动覆盖（跟随模型自动识别）'));
        if (runOpts.cfg) {
          const res = persistContextLimitToConfig(null, runOpts.cfg);
          suggestPrint(res.ok ? dim(res.message) : yellow(res.message));
        }
      } else if (parsed.kind === 'set') {
        if (runOpts.cfg) runOpts.cfg.contextLimit = parsed.tokens;
        if (runOpts.context) runOpts.context.contextLimit = parsed.tokens;
        suggestPrint(green(`已覆盖上下文窗口 → ${parsed.k}K（${formatTokenCount(parsed.tokens)} tokens；压缩预算与用量分母即时生效）`));
        if (runOpts.cfg) {
          const res = persistContextLimitToConfig(parsed.tokens, runOpts.cfg);
          suggestPrint(res.ok ? dim(res.message) : yellow(res.message));
        }
      } else {
        const info = describeModelContextWindow(
          resolveContextLimit(runOpts.cfg?.contextLimit, curEp?.limit?.context), currentModel, curEp?.apiModel
        );
        const src = runOpts.cfg?.contextLimit ? '手动覆盖（/context 默认 清除）' : info.label;
        suggestPrint(dim(`上下文窗口：${formatTokenCount(info.value)} tokens（${src}）`));
        suggestPrint(dim(`可选档位：${CONTEXT_K_TIERS.join(' / ')}（K）· 默认（跟随模型自动）——用法：/context <档位>|默认`));
      }
      safePrompt();
      continue;
    }
    if (cmd === '/export') {
      // /export：会话导出为 Markdown（.omni/ 目录）
      const file = exportSession(messages, process.cwd());
      suggestPrint(file ? green(`已导出会话 → ${file}（${messages.length} 条消息）`) : red('导出失败（无法写入 .omni/ 目录）'));
      safePrompt();
      continue;
    }
    if (cmd === '/mcp' || cmd.startsWith('/mcp ')) {
      // /mcp：列出 MCP 服务器/工具/资源/提示词；reconnect / add / remove / login
      const servers = runOpts.mcpServers ?? {};
      const names = Object.keys(servers);
      const handles = runOpts.mcpHandles ?? [];
      const arg = cmd.slice(4).trim(); // 去掉 '/mcp '
      const sub = arg.split(/\s+/)[0] ?? '';
      // 未信任目录：MCP/hooks/技能/子代理整体跳过（attachRuntime 的信任闸门）
      if (runOpts.trusted === false) {
        suggestPrint(yellow('当前目录未受信任：MCP 服务器已跳过（hooks/技能/子代理定义同样不加载）——信任该目录后恢复'));
      }
      if (sub === 'reconnect') {
        suggestPrint(dim('正在重连 MCP 服务器…'));
        closeMcpClients();
        const newHandles = await discoverMcpServers(runOpts.mcpServers, runOpts.mcpHandlers);
        runOpts.mcpHandles = newHandles;
        runOpts.tools = [...(runOpts.baseTools ?? []), ...buildMcpTools(newHandles)];
        suggestPrint(green(`已重连（工具链已更新，当前 ${runOpts.tools.length} 个工具）`));
        safePrompt();
        continue;
      }
      if (sub === 'verbose') {
        // /mcp verbose：逐服务器状态详情（codex /mcp verbose 对等）——
        // 连接状态（已连接 N 工具 / 启动失败 / 未信任跳过）+ 认证态 + 资源/提示词。
        // 无参；带参按上游口径报用法。
        if (arg.split(/\s+/).filter(Boolean).length > 1) {
          suggestPrint(red('用法：/mcp [verbose]'));
          safePrompt(); continue;
        }
        if (names.length === 0) {
          suggestPrint(red('未配置 MCP 服务器（配置文件 mcpServers 字段；/mcp add 添加）'));
          safePrompt(); continue;
        }
        const { loadMcpToken } = await import('../tools/mcp-oauth.js');
        suggestPrint(dim(`MCP 服务器（${names.length} 个）：`));
        for (const n of names) {
          const cfg = servers[n]!;
          const h = handles.find((x) => x.name === n);
          const transport = cfg.command ? `stdio: ${cfg.command}` : cfg.url ? `http: ${cfg.url}` : '（未配置传输）';
          let status: string;
          if (h) {
            status = `已连接（${h.tools.length} 工具）`;
          } else if (runOpts.trusted === false) {
            status = '未信任跳过';
          } else {
            status = '启动失败（/warnings 看详情）';
          }
          let auth: string;
          if (cfg.command) {
            auth = '本地命令（无需登录）';
          } else if (cfg.headers?.Authorization) {
            auth = 'Bearer 已配置';
          } else if (cfg.url && (await loadMcpToken(cfg.url).catch(() => null))) {
            auth = 'OAuth 已登录';
          } else {
            auth = `未登录（/mcp login ${n}）`;
          }
          const bits = [`认证：${auth}`];
          if (h) {
            if (h.tools.length > 0) bits.push(`工具：${h.tools.map((t) => t.name).join('、')}`);
            if (h.resources.length > 0) bits.push(`资源 ${h.resources.length} 个`);
            if (h.prompts.length > 0) bits.push(`提示词 ${h.prompts.length} 个`);
            if (h.instructions) bits.push('instructions ✓');
          }
          suggestPrint(dim(`· ${n} — ${status} · ${transport}`));
          for (const b of bits) suggestPrint(dim(`    · ${b}`));
        }
        safePrompt(); continue;
      }
      if (sub === 'resources') {
        if (names.length === 0) { suggestPrint(red('未配置 MCP 服务器')); safePrompt(); continue; }
        const target = arg.split(/\s+/)[1] ?? '';
        const hs = handles.filter((h) => !target || h.name === target);
        if (hs.length === 0) { suggestPrint(red(target ? `服务器「${target}」未连接` : '服务器均未连接')); safePrompt(); continue; }
        for (const h of hs) {
          if (h.resources.length === 0) { suggestPrint(dim(`${h.name}：无资源`)); continue; }
          suggestPrint(dim(`${h.name} 资源（${h.resources.length}）：`));
          for (const r of h.resources) suggestPrint(dim(`  ${r.uri}  ${r.name}${r.description ? ` — ${r.description}` : ''}`));
        }
        safePrompt(); continue;
      }
      if (sub === 'prompts') {
        if (names.length === 0) { suggestPrint(red('未配置 MCP 服务器')); safePrompt(); continue; }
        const target = arg.split(/\s+/)[1] ?? '';
        const hs = handles.filter((h) => !target || h.name === target);
        for (const h of hs) {
          if (h.prompts.length === 0) { suggestPrint(dim(`${h.name}：无提示词模板`)); continue; }
          suggestPrint(dim(`${h.name} 提示词模板（${h.prompts.length}）：`));
          for (const p of h.prompts) {
            const argsDesc = p.arguments && p.arguments.length > 0 ? `（参数：${p.arguments.map((a) => `${a.name}${a.required ? '*' : ''}`).join(', ')})` : '';
            suggestPrint(dim(`  ${p.name}${argsDesc}${p.description ? ` — ${p.description}` : ''}`));
          }
        }
        safePrompt(); continue;
      }
      if (sub === 'add' || sub === 'remove' || sub === 'login' || sub === 'logout') {
        // 变更类透传顶层同实现（codex mcp 对等；空闲态串行，无读写竞态）
        const { runMcpCommand } = await import('./mcp.js');
        await runMcpCommand([sub, ...arg.split(/\s+/).slice(1).filter(Boolean)], {}, { fromInteractive: true });
        safePrompt(); continue;
      }
      if (names.length === 0) {
        suggestPrint(red('未配置 MCP 服务器（配置文件 mcpServers 字段；/mcp add 添加）'));
      } else {
        const mcpToolNames = (runOpts.tools ?? []).filter((t) =>
          names.some((n) => t.name.startsWith(n.replace(/[^a-z0-9_]/gi, '_').toLowerCase() + '_'))
        );
        suggestPrint(dim(`已配置 ${names.length} 个 MCP 服务器：${names.join('、')}`));
        suggestPrint(dim(mcpToolNames.length > 0 ? `已发现工具（${mcpToolNames.length}）：${mcpToolNames.map((t) => t.name).join('、')}` : '（尚未发现工具——服务器连接失败或未提供工具）'));
        for (const h of handles) {
          const bits: string[] = [];
          if (h.resources.length > 0) bits.push(`资源 ${h.resources.length} 个`);
          if (h.prompts.length > 0) bits.push(`提示词 ${h.prompts.length} 个`);
          if (h.instructions) bits.push('instructions ✓');
          if (bits.length > 0) suggestPrint(dim(`  ${h.name}：${bits.join(' · ')}`));
        }
      }
      safePrompt();
      continue;
    }
    if (cmd === '/diff' || cmd.startsWith('/diff ')) {
      // /diff：查看未提交改动；--stat 只看统计摘要、--full 不截断（缺省前 60 行）
      const arg = cmd.slice('/diff'.length).trim();
      const stat = /(?:^|\s)--stat(?=\s|$)/.test(arg);
      const full = /(?:^|\s)--full(?=\s|$)/.test(arg);
      suggestPrint(dim('正在收集 git diff…'));
      const d = await collectDiff({ stat, full, includeUntracked: true });
      if (!d.ok) {
        suggestPrint(red(`无法获取 git diff：${d.output.slice(0, 200)}`));
      } else if (d.output === '（无改动）') {
        suggestPrint(dim('工作区没有未提交的改动'));
      } else if (stat) {
        suggestPrint(d.output); // 统计摘要全量输出（本身就短）
      } else {
        const lines = d.output.split('\n');
        const shown = full ? lines : lines.slice(0, 60);
        suggestPrint(dim(full ? `git diff（${lines.length} 行）：` : `git diff（${lines.length} 行，前 60 行）：`));
        for (const l of shown) suggestPrint(l);
        if (!full && lines.length > 60) suggestPrint(dim(`… 还有 ${lines.length - 60} 行（/diff --full 查看全部）`));
      }
      safePrompt();
      continue;
    }
    if (cmd === '/rewind' || cmd.startsWith('/rewind ')) {
      // /rewind：会话检查点三模式——无参列出；<N> 预览；<N> --code|--chat|--both [--yes] 执行。
      // code = 只回滚文件（默认，兼容旧行为）；chat = 只截断对话；both = 双向。
      const arg = cmd.slice('/rewind'.length).trim();
      const cps = await loadCheckpoints(runOpts.sessionPath);
      if (!arg) {
        if (cps.length === 0) {
          suggestPrint(dim('暂无检查点——对话轮次会自动打点（每轮用户消息提交时快照工作区修改文件）'));
        } else {
          suggestPrint(dim(`会话检查点（${cps.length} 个，/rewind <序号> 预览，/rewind <序号> --code|--chat|--both [--yes] 执行）：`));
          for (const c of cps) {
            const st = await checkpointDiffStats(c).catch(() => ({ add: 0, rem: 0, files: [] as string[] }));
            const delta = st.add === 0 && st.rem === 0 ? '· 与当前一致' : `· Δ +${st.add} −${st.rem} 行`;
            suggestPrint(dim(`· ${checkpointSummaryLine(c)} ${delta}${typeof c.msgCount === 'number' ? '' : '（旧检查点，仅 --code）'}`));
          }
        }
        safePrompt();
        continue;
      }
      const parsed = parseRewindArgs(arg);
      if (!parsed.ok) {
        suggestPrint(red(parsed.error?.startsWith('未知参数') ? parsed.error : `/rewind <序号>：序号须为已有检查点（${cps.map((c) => c.index).join('、') || '无'}）`));
        safePrompt();
        continue;
      }
      if (!cps.some((c) => c.index === parsed.index)) {
        suggestPrint(red(`/rewind <序号>：序号须为已有检查点（${cps.map((c) => c.index).join('、') || '无'}）`));
        safePrompt();
        continue;
      }
      const target = await loadCheckpoint(runOpts.sessionPath, parsed.index);
      if (!target) continue;
      if ((parsed.mode === 'chat' || parsed.mode === 'both') && typeof target.msgCount !== 'number') {
        suggestPrint(red(`检查点 #${parsed.index} 无对话快照（旧版打点），仅支持 --code 回滚文件`));
        safePrompt();
        continue;
      }
      // 预览（恢复前 diff 面板）：文件 Δ + 对话截断数
      const diff = await checkpointDiffStats(target).catch(() => ({ add: 0, rem: 0, files: [] as string[] }));
      const curPersist = persistableMessages(messages).length;
      for (const l of buildRewindPreview(target, diff, curPersist, parsed.mode)) suggestPrint(dim(l));
      if (!parsed.yes) {
        // 非 --yes：readline 确认（管道/非 TTY 自动取消，防误触）
        if (!process.stdin.isTTY) {
          suggestPrint(dim(`非交互环境已取消（加 --yes 执行：/rewind ${parsed.index} --${parsed.mode} --yes）`));
          safePrompt();
          continue;
        }
        const confirmed = await confirmAction(`确认回滚到 #${parsed.index}（${rewindModeLabel(parsed.mode)}）？`);
        if (!confirmed) {
          if (!(out instanceof MiniOutput)) suggestPrint(dim('已取消'));
          safePrompt();
          continue;
        }
      }
      const { fileResults, dropped } = await executeRewind(runOpts.sessionPath, messages, target, parsed.mode);
      if (parsed.mode === 'code' || parsed.mode === 'both') {
        suggestPrint(green(`已回滚到检查点 #${parsed.index}（${fileResults.length} 个文件处理）：`));
        for (const r of fileResults) suggestPrint(dim(`· ${r}`));
      }
      if (parsed.mode === 'chat' || parsed.mode === 'both') {
        suggestPrint(green(`对话已截断到检查点 #${parsed.index}（丢弃 ${dropped} 条）`));
        savedCount = persistableMessages(messages).length;
      }
      messages.push({ role: 'system', content: `[已执行 /rewind] 已回滚到检查点 #${parsed.index}（${rewindModeLabel(parsed.mode)}；用户消息「${target.userMessage.slice(0, 80)}」提交时的状态）。请勿再基于回滚前的文件内容操作。` });
      safePrompt();
      continue;
    }
    if (cmd === '/rename' || cmd.startsWith('/rename ')) {
      // /rename <标题>：改会话标题（终端窗口标题 + 会话 meta 落盘）
      const title = cmd.slice('/rename'.length).trim();
      if (!title) {
        suggestPrint(dim('用法：/rename <标题>（当前：会话标题未设置）'));
      } else {
        applySessionTitle(title);
        if (runOpts.sessionPath) await updateSessionTitle(runOpts.sessionPath, title);
        suggestPrint(green(`会话标题已改为「${title}」（终端窗口标题）`));
      }
      safePrompt();
      continue;
    }
    if (cmd === '/memory-apply' || cmd.startsWith('/memory-apply ')) {
      // /memory-apply：应用待提交的项目记忆片段（.omni/memory-pending.md → 项目根 AGENTS.md）
      const res = await applyProjectMemoryPending(process.cwd());
      suggestPrint(res.ok ? green(res.message) : red(res.message));
      safePrompt();
      continue;
    }
    if (cmd === '/fork' || cmd.startsWith('/fork ')) {
      // /fork：从当前会话分叉出新会话（原会话保留）；/fork <N> 保留前 N 条消息
      const arg = cmd.slice('/fork'.length).trim();
      const persistable = persistableMessages(messages);
      if (!arg) {
        if (persistable.length === 0) {
          suggestPrint(red('当前会话还没有可 fork 的消息（先聊几轮再 /fork）'));
        } else {
          suggestPrint(dim(`当前会话 ${persistable.length} 条可保留消息。/fork <N> 保留前 N 条（1..${persistable.length}）：`));
          for (let i = 0; i < persistable.length; i++) {
            const m = persistable[i];
            const who = m.role === 'user' ? '用户' : m.role === 'assistant' ? '助手' : m.role;
            const txt = typeof m.content === 'string' ? m.content : JSON.stringify(m.content ?? '').slice(0, 60);
            suggestPrint(dim(`  ${i + 1}. [${who}] ${txt.slice(0, 60)}`));
          }
        }
        safePrompt();
        continue;
      }
      const n = Number(arg);
      if (!Number.isInteger(n) || n < 1 || n > persistable.length) {
        suggestPrint(red(`/fork <N>：N 须为 1..${persistable.length} 的整数（当前 ${persistable.length} 条可保留消息）`));
        safePrompt();
        continue;
      }
      if (!runOpts.sessionPath) {
        suggestPrint(red('当前会话未落盘（无法 fork——先产生至少一轮对话）'));
        safePrompt();
        continue;
      }
      const forkFile = await forkSession(runOpts.sessionPath, n, process.cwd(), currentModel);
      if (!forkFile) {
        suggestPrint(red('fork 失败（读会话或写文件出错）'));
        safePrompt();
        continue;
      }
      const loaded = await loadSession(forkFile);
      if (!loaded) {
        suggestPrint(red('fork 失败（新会话不可读）'));
        safePrompt();
        continue;
      }
      const prevResumePath = runOpts.sessionPath;
      messages.length = 0;
      messages.push(...loaded.messages);
      runOpts.sessionPath = forkFile;
      savedCount = persistableMessages(messages).length;
      const oldEvents = runOpts.events;
      runOpts.events = await EventRecorder.open(forkFile).catch(() => oldEvents);
      if (prevResumePath && prevResumePath !== forkFile) await removeEmptySession(prevResumePath).catch(() => {});
      suggestPrint(green(`已分叉新会话 ${loaded.meta.id}（${loaded.messages.length} 条消息 · 原会话保留）`));
      reprintHeader();
      applySessionTitle(loaded.meta.title ?? null);
      safePrompt();
      continue;
    }
    if (cmd === '/send' || cmd.startsWith('/send ')) {
      // /send <会话id> <消息>：向指定会话发消息并取回结果（串行跨会话）
      const arg = cmd.slice('/send'.length).trim();
      const m = arg.match(/^(\S+)\s+([\s\S]+)$/);
      if (!m) {
        suggestPrint(red('用法：/send <会话id> <消息>（目标会话在后台跑一轮，结果回传当前会话）'));
        safePrompt();
        continue;
      }
      const targetId = m[1];
      const text = m[2].trim();
      const currentResumeId = runOpts.sessionPath ? sessionIdFromPath(runOpts.sessionPath) : '';
      const cands = (await findSessionCandidates(targetId)).filter((c) => c.id !== currentResumeId);
      if (cands.length === 0) {
        suggestPrint(red(`会话「${targetId}」不存在（/session all 查看）`));
        safePrompt();
        continue;
      }
      if (cands.length > 1) {
        suggestPrint(red(`「${targetId}」匹配 ${cands.length} 个会话，请用完整 id：`));
        for (const c of cands.slice(0, 9)) suggestPrint(dim(`· ${c.id} — ${c.title || '（无标题）'}`));
        safePrompt();
        continue;
      }
      const target = cands[0];
      suggestPrint(dim(`正在向会话 ${target.id} 发送消息并等待结果…`));
      const result = await sendSessionMessage(
        target.id, text, currentClient, currentModel, runOpts, out, messages
      );
      if (result === null) {
        suggestPrint(red(`发送失败（会话 ${target.id} 不存在或运行出错）`));
        safePrompt();
        continue;
      }
      messages.push({ role: 'system', content: `[跨会话响应：会话 ${target.id}]\n${result.slice(0, 2000)}` });
      suggestPrint(green(`✓ 会话 ${target.id} 已回复（结果已注入当前上下文）：`));
      const lines = result.split('\n');
      for (const l of lines.slice(0, 10)) suggestPrint(dim(`  ${l.slice(0, 90)}`));
      if (lines.length > 10) suggestPrint(dim(`  … 共 ${lines.length} 行`));
      safePrompt();
      continue;
    }
    if (cmd === '/resume' || cmd.startsWith('/resume ')) {
      // /resume：无参列出会话；/resume <id> 恢复（替换当前上下文）
      const id = cmd.slice('/resume'.length).trim();
      if (!id) {
        const list = await listSessions();
        if (list.length === 0) {
          suggestPrint(dim('没有已保存的会话（交互模式退出时自动落盘；/resume <id> 恢复）'));
        } else if (input.isTTY) {
          // TTY 箭头选择器（数据源是全部会话列表；选中走单候选继续整套）
          const currentId = runOpts.sessionPath ? sessionIdFromPath(runOpts.sessionPath) : '';
          const filtered = list.filter((s) => s.id !== currentId);
          if (filtered.length === 0) {
            suggestPrint(dim('没有已保存的会话（交互模式退出时自动落盘；/resume <id> 恢复）'));
          } else {
            const items = filtered.map((s) => ({
              label: `${s.pinned ? '★ ' : ''}${s.title || '（无标题）'}（${s.messages} 条）`,
              value: s.id,
            }));
            const idx = await pickMenu(input, items, { selected: 0 });
            if (idx < 0) {
              safePrompt();
              continue;
            }
            const picked = filtered[idx];
            await continueSessionFile(picked.path, '恢复', picked.id);
          }
        } else {
          suggestPrint(dim(`已保存 ${list.length} 个会话（/resume <id> 恢复）：`));
          for (const s of list.slice(0, 15)) suggestPrint(dim(`· ${s.id} — ${s.title || '（无标题）'}（${s.messages} 条消息）`));
          if (list.length > 15) suggestPrint(dim(`… 还有 ${list.length - 15} 个`));
        }
        safePrompt();
        continue;
      }
      // 支持 id 前缀匹配；多个命中时列出候选不静默选（避免继续到错误的会话）；
      // 排除当前正在进行的会话（它的占位文件会污染前缀匹配，e2e 抓到）
      const currentResumeId = runOpts.sessionPath ? sessionIdFromPath(runOpts.sessionPath) : '';
      const cands = (await findSessionCandidates(id)).filter((c) => c.id !== currentResumeId);
      if (cands.length === 0) {
        suggestPrint(red(`会话「${id}」不存在（/resume 查看列表）`));
        safePrompt();
        continue;
      }
      if (cands.length > 1) {
        suggestPrint(red(`「${id}」匹配 ${cands.length} 个会话，请用完整 id 恢复：`));
        for (const c of cands.slice(0, 9)) suggestPrint(dim(`· ${c.id} — ${c.title || '（无标题）'}（${c.messages} 条消息）`));
        safePrompt();
        continue;
      }
      const file = cands[0].path;
      await continueSessionFile(file, '恢复', id);
      safePrompt();
      continue;
    }
    if (cmd === '/cd' || cmd.startsWith('/cd ')) {
      // /cd [路径]：运行中切换工作目录（无参显示当前；~ 展开；相对路径基于当前 cwd）
      const arg = cmd.slice('/cd'.length).trim();
      const resolved = resolveCdArg(arg, process.cwd());
      if (resolved.kind === 'error') {
        suggestPrint(red(resolved.error));
      } else if (resolved.kind === 'show') {
        suggestPrint(dim(`当前工作目录：${resolved.dir}`));
      } else {
        try {
          process.chdir(resolved.dir);
          suggestPrint(green(`工作目录已切换：${resolved.dir}`));
        } catch (err) {
          suggestPrint(red(`切换失败：${err instanceof Error ? err.message : String(err)}`));
        }
      }
      safePrompt();
      continue;
    }
    if (cmd === '/pin' || cmd.startsWith('/pin ')) {
      // /pin [会话id]：置顶/取消置顶（无参 = 当前会话）
      const target = await resolveSessionTarget(cmd.slice('/pin'.length).trim(), runOpts.sessionPath);
      if (!target.ok) {
        suggestPrint(red(target.error));
        for (const c of target.candidates ?? []) suggestPrint(dim(`· ${c.id} — ${c.title || '（无标题）'}`));
      } else {
        const loaded = await loadSession(target.file);
        const next = !(loaded?.meta.pinned ?? false);
        await updateSessionMeta(target.file, { pinned: next });
        suggestPrint(green(`${next ? '已置顶' : '已取消置顶'}会话 ${loaded?.meta.id ?? target.file}`));
      }
      safePrompt();
      continue;
    }
    if (cmd === '/archive' || cmd.startsWith('/archive ')) {
      // /archive [会话id]：归档（默认从会话列表隐藏；/session archived 查看）
      const target = await resolveSessionTarget(cmd.slice('/archive'.length).trim(), runOpts.sessionPath);
      if (!target.ok) {
        suggestPrint(red(target.error));
        for (const c of target.candidates ?? []) suggestPrint(dim(`· ${c.id} — ${c.title || '（无标题）'}`));
      } else {
        const loaded = await loadSession(target.file);
        await updateSessionMeta(target.file, { archived: true });
        suggestPrint(green(`已归档会话 ${loaded?.meta.id ?? target.file}（/unarchive 取消归档）`));
      }
      safePrompt();
      continue;
    }
    if (cmd === '/unarchive' || cmd.startsWith('/unarchive ')) {
      // /unarchive [会话id]：取消归档
      const target = await resolveSessionTarget(cmd.slice('/unarchive'.length).trim(), runOpts.sessionPath);
      if (!target.ok) {
        suggestPrint(red(target.error));
        for (const c of target.candidates ?? []) suggestPrint(dim(`· ${c.id} — ${c.title || '（无标题）'}`));
      } else {
        const loaded = await loadSession(target.file);
        await updateSessionMeta(target.file, { archived: false });
        suggestPrint(green(`已取消归档会话 ${loaded?.meta.id ?? target.file}`));
      }
      safePrompt();
      continue;
    }
    if (cmd === '/delete' || cmd.startsWith('/delete ')) {
      // /delete [会话id]：永久删除会话文件（codex 同款；不可恢复，需输入 y 确认；
      // 当前会话拒绝删除——先 /new 或切换后再删；非 TTY 一律拒绝）
      const target = await resolveSessionTarget(cmd.slice('/delete'.length).trim(), runOpts.sessionPath);
      if (!target.ok) {
        suggestPrint(red(target.error));
        for (const c of target.candidates ?? []) suggestPrint(dim(`· ${c.id} — ${c.title || '（无标题）'}`));
      } else if (runOpts.sessionPath && path.resolve(target.file) === path.resolve(runOpts.sessionPath)) {
        suggestPrint(red('不能删除当前会话（先 /new 或切换会话后再删）'));
      } else if (!input.isTTY) {
        suggestPrint(red('非交互模式拒绝删除会话（防误触）'));
      } else {
        const loaded = await loadSession(target.file);
        const confirmed = await confirmAction(`永久删除会话 ${loaded?.meta.id ?? target.file}？不可恢复。`);
        if (!confirmed) {
          if (!(out instanceof MiniOutput)) suggestPrint(dim('已取消'));
        } else {
          const r = await deleteSessionFile(target.file);
          suggestPrint(r.ok ? green(`已删除会话 ${r.id}`) : red(r.error));
        }
      }
      safePrompt();
      continue;
    }
    if (cmd === '/auto' || cmd.startsWith('/auto ')) {
      // /auto [on|off]：AI 自动审批开关（需要审批的操作先经模型审阅；审阅失败回退人工）
      const cfg = runOpts.cfg;
      const arg = cmd.slice('/auto'.length).trim().toLowerCase();
      const next = arg === 'on' ? true : arg === 'off' ? false : !(cfg?.autoReview === true);
      if (cfg) cfg.autoReview = next;
      const res = persistGlobalBoolToConfig('autoReview', next, '自动审批开关');
      suggestPrint(dim(res.message));
      suggestPrint(dim(`AI 自动审批：${next ? '已开启（审阅不改变权限/沙箱边界）' : '已关闭（恢复人工审批）'}`));
      safePrompt();
      continue;
    }
    if (cmd === '/vim' || cmd.startsWith('/vim ')) {
      // /vim [on|off]：Vim 键位开关（TUI 输入框；CLI 仅持久化配置供 TUI 使用）
      const cfg = runOpts.cfg;
      const arg = cmd.slice('/vim'.length).trim().toLowerCase();
      const next = arg === 'on' ? true : arg === 'off' ? false : !(cfg?.vimMode === true);
      if (cfg) cfg.vimMode = next;
      const res = persistGlobalBoolToConfig('vimMode', next, 'Vim 键位开关');
      suggestPrint(dim(res.message));
      suggestPrint(dim(`Vim 键位：${next ? '已开启（TUI 输入框 Esc 进 normal / i 回 insert）' : '已关闭'}`));
      if (out instanceof MiniOutput && next) {
        suggestPrint(dim('注：Vim Normal/Insert 键位在全屏 TUI 模式（omni）生效；mini 模式遵循标准终端/Emacs 键位（支持 Esc 取回上一条、Ctrl+G 外部编辑器组稿）'));
      }
      safePrompt();
      continue;
    }
    if (cmd === '/team' || cmd.startsWith('/team ')) {
      // Team 任务看板（2026-09 DYN）：共享任务列表 + 未投递消息
      const board = runOpts.team;
      if (!board || board.tasks.length === 0) {
        suggestPrint(dim('任务看板为空（多代理协作时由主代理建任务；/orchestrate <任务> 走动态工作流）'));
      } else {
        const done = board.tasks.filter((x) => x.status === 'completed').length;
        suggestPrint(dim(`任务看板（${done}/${board.tasks.length} 完成）：`));
        for (const line of board.summaryLines()) suggestPrint(dim(`· ${line}`));
      }
      const pending = board?.pendingCount('main') ?? 0;
      if (pending > 0) suggestPrint(dim(`未投递消息：${pending} 条（主循环下一步注入）`));
      safePrompt();
      continue;
    }
    if (cmd === '/session' || cmd.startsWith('/session ')) {
      // /session：会话管理——无参列出当前目录（同目录）的历史会话；
      // /session all|list 列出全部；/session <id> 加载历史会话并继续（支持 id 前缀匹配）
      const arg = cmd.slice('/session'.length).trim();
      const isAll = arg === 'all' || arg === 'list';
      if (arg === 'archived') {
        // /session archived：查看已归档会话（/unarchive <id> 取消归档）
        const currentId = runOpts.sessionPath ? sessionIdFromPath(runOpts.sessionPath) : '';
        const list = (await listSessions(undefined, { includeArchived: true }))
          .filter((s) => s.archived && s.id !== currentId);
        if (list.length === 0) {
          suggestPrint(dim('没有已归档的会话（/archive 归档）'));
        } else {
          suggestPrint(dim(`已归档 ${list.length} 个会话（/unarchive <id> 取消归档）：`));
          for (const s of list.slice(0, 15)) suggestPrint(dim(`· ${s.id} — ${s.title || '（无标题）'}（${s.messages} 条消息）`));
        }
        safePrompt();
        continue;
      }
      if (!arg || isAll) {
        // 历史会话列表排除当前正在进行的会话（它的历史就是当前对话，继续它无意义）；
        // 默认隐藏归档会话（/session archived 查看）
        const currentId = runOpts.sessionPath ? sessionIdFromPath(runOpts.sessionPath) : '';
        const list = (await listSessions(isAll ? undefined : process.cwd(), { includeArchived: false })).filter((s) => s.id !== currentId);
        if (list.length === 0) {
          suggestPrint(dim(isAll ? '没有已保存的会话（交互模式退出时自动落盘；/session 查看当前目录）' : '当前目录没有历史会话（交互模式退出时自动落盘；/session all 查看全部）'));
        } else if (!isAll && !arg && input.isTTY) {
          // /session 无参 TTY 箭头选择器（保持“当前目录”过滤列表；选中走单候选继续整套）
          const items = list.map((s) => ({
            label: `${s.pinned ? '★ ' : ''}${s.title || '（无标题）'}（${s.messages} 条）`,
            value: s.id,
          }));
          const idx = await pickMenu(input, items, { selected: 0 });
          if (idx < 0) {
            safePrompt();
            continue;
          }
          const picked = list[idx];
          await continueSessionFile(picked.path, '继续', picked.id);
        } else {
          suggestPrint(dim(isAll ? `已保存 ${list.length} 个会话（/session <id> 继续）：` : `当前目录 ${list.length} 个历史会话（/session <id> 继续 · /session all 查看全部）：`));
          for (const s of list.slice(0, 15)) suggestPrint(dim(`· ${s.pinned ? '★ ' : ''}${s.id} — ${s.title || '（无标题）'}（${s.messages} 条消息）`));
          if (list.length > 15) suggestPrint(dim(`… 还有 ${list.length - 15} 个`));
        }
        safePrompt();
        continue;
      }
      // 支持 id 前缀匹配；多个命中时列出候选不静默选（避免继续到错误的会话）；
      // 排除当前正在进行的会话（它的占位文件会污染前缀匹配，e2e 抓到）
      const currentSessionId = runOpts.sessionPath ? sessionIdFromPath(runOpts.sessionPath) : '';
      const cands = (await findSessionCandidates(arg)).filter((c) => c.id !== currentSessionId);
      if (cands.length === 0) {
        suggestPrint(red(`会话「${arg}」不存在（/session 查看当前目录的历史会话）`));
        safePrompt();
        continue;
      }
      if (cands.length > 1) {
        suggestPrint(red(`「${arg}」匹配 ${cands.length} 个会话，请用完整 id 继续：`));
        for (const c of cands.slice(0, 9)) suggestPrint(dim(`· ${c.id} — ${c.title || '（无标题）'}（${c.messages} 条消息）`));
        safePrompt();
        continue;
      }
      const file = cands[0].path;
      await continueSessionFile(file, '继续', arg);
      safePrompt();
      continue;
    }
    if (cmd === '/redo' || cmd.startsWith('/redo ')) {
      // /redo：重做上次撤销（all = 全部重做）
      const stack = runOpts.undoStack;
      if (!stack || stack.redoSize === 0) {
        suggestPrint(dim('没有可重做的操作（/undo 撤销后才有；新写入会清空 redo 历史）'));
        safePrompt();
        continue;
      }
      const all = /(?:^|\s)all(?=\s|$)/.test(cmd.slice(5));
      if (all) {
        const entries = stack.redoAll();
        const results: string[] = [];
        for (const e of entries) results.push(await applyUndo(e).catch(() => `重做失败：${e.path}`));
        suggestPrint(green(`已重做全部 ${results.length} 个操作`));
        for (const r of results) suggestPrint(dim(`· ${r}`));
        messages.push({ role: 'system', content: `[已执行 /redo all] 已恢复 ${results.length} 个被撤销的写操作。` });
      } else {
        const entry = stack.redo();
        if (!entry) continue;
        const msg = await applyUndo(entry).catch(() => `重做失败：${entry.path}`);
        suggestPrint(green(stack.redoSize > 0 ? `${msg}（还有 ${stack.redoSize} 个可重做，/redo all 全部重做）` : `${msg}（无更多可重做）`));
        messages.push({ role: 'system', content: `[已执行 /redo] ${msg}。` });
      }
      safePrompt();
      continue;
    }
    if (cmd === '/doctor') {
      // /doctor：环境诊断（Node/Bun/API 连通性/配置健康检查）
      if (!runOpts.cfg) {
        suggestPrint(red('配置信息不可用'));
      } else {
        suggestPrint(dim('正在诊断环境…'));
        for (const line of await doctorReport(runOpts.cfg)) suggestPrint(dim(line));
      }
      safePrompt();
      continue;
    }
    if (cmd === '/tasks' || cmd.startsWith('/tasks ')) {
      // /tasks：子代理任务中心（Agent View，1.0 完整版）——列出本次会话全部子代理
      // （运行中 + 已完成），支持钻取 transcript、对已完成子代理追问续跑、停止运行中。
      const { formatSubagentLine, subagentStatusLabel, hydrateRegistryFromSession } = await import('../agent/subagent-registry.js');
      await hydrateRegistryFromSession(runOpts);
      const registry = runOpts.subagentRegistry;
      const arg = cmd.slice('/tasks'.length).trim();
      const [sub, idArg, ...rest] = arg ? arg.split(/\s+/) : [];
      const records = registry?.records() ?? [];
      const resolve = (key: string) =>
        records.find((r) => r.id === key) ?? records.filter((r) => r.id.startsWith(key));
      const clip = (s: string, n: number) => (s.length > n ? s.slice(0, n) + '…' : s);
      if (!arg) {
        if (records.length === 0) {
          suggestPrint(dim('（本次会话还没有子代理记录）— delegate / /orchestrate 之后这里会列出可钻取/追问的子代理'));
        } else if (input.isTTY) {
          const items = records.map((r) => ({
            label: formatSubagentLine(r),
            value: r.id,
          }));
          const idx = await pickMenu(input, items, {
            selected: 0,
            hint: '↑↓ 选择 · Enter 查看明细 · Esc 仅列出',
          });
          if (idx >= 0) {
            const hit = records[idx]!;
            suggestPrint(dim(`子代理 ${hit.id} · ${hit.name}${hit.model ? ` · ${hit.model}` : ''}${hit.effort ? ` · ${hit.effort}` : ''} · ${subagentStatusLabel(hit.status)} · ${hit.steps}/${hit.maxSteps} 步`));
            if (hit.task) suggestPrint(dim(`任务：${clip(hit.task, 300)}`));
            if (hit.dropped > 0) suggestPrint(dim(`… 更早 ${hit.dropped} 条明细已省略`));
            for (const it of hit.items) {
              const mark = it.kind === 'think' ? '💭' : it.kind === 'tool' ? (it.ok === false ? '✗' : '→') : '≡';
              suggestPrint(dim(`${mark} ${it.name ? `${it.name}: ` : ''}${clip(it.text, 400)}`));
            }
            if (hit.result) suggestPrint(dim(`结果：${clip(hit.result, 1500)}`));
          } else {
            const running = records.filter((r) => r.status === 'running').length;
            suggestPrint(dim(`子代理任务中心（${records.length} 个${running ? ` · ${running} 运行中` : ''}；/tasks show <id> 查看 · /tasks resume <id> <追问> · /tasks stop <id>）：`));
            for (const r of records) suggestPrint(dim(formatSubagentLine(r)));
          }
        } else {
          const running = records.filter((r) => r.status === 'running').length;
          suggestPrint(dim(`子代理任务中心（${records.length} 个${running ? ` · ${running} 运行中` : ''}；/tasks show <id> 查看 · /tasks resume <id> <追问> · /tasks stop <id>）：`));
          for (const r of records) suggestPrint(dim(formatSubagentLine(r)));
        }
        safePrompt();
        continue;
      }
      if (sub === 'show' || sub === 'detail') {
        const hit = idArg ? resolve(idArg) : undefined;
        if (!hit || Array.isArray(hit)) {
          suggestPrint(red(idArg ? `未找到子代理「${idArg}」${Array.isArray(hit) ? '（前缀匹配多个，请用完整 id）' : ''}` : '用法：/tasks show <id>'));
          safePrompt();
          continue;
        }
        suggestPrint(dim(`子代理 ${hit.id} · ${hit.name}${hit.model ? ` · ${hit.model}` : ''}${hit.effort ? ` · ${hit.effort}` : ''} · ${subagentStatusLabel(hit.status)} · ${hit.steps}/${hit.maxSteps} 步`));
        if (hit.task) suggestPrint(dim(`任务：${clip(hit.task, 300)}`));
        if (hit.dropped > 0) suggestPrint(dim(`… 更早 ${hit.dropped} 条明细已省略`));
        for (const it of hit.items) {
          const mark = it.kind === 'think' ? '💭' : it.kind === 'tool' ? (it.ok === false ? '✗' : '→') : '≡';
          suggestPrint(dim(`${mark} ${it.name ? `${it.name}: ` : ''}${clip(it.text, 400)}`));
        }
        if (hit.result) suggestPrint(dim(`结果：${clip(hit.result, 1500)}`));
        safePrompt();
        continue;
      }
      if (sub === 'resume' || sub === 'ask') {
        const followUp = rest.join(' ').trim();
        const hit = idArg ? resolve(idArg) : undefined;
        if (!hit || Array.isArray(hit) || !followUp) {
          suggestPrint(red('用法：/tasks resume <id> <追问内容>（对已完成的子代理带原上下文继续）'));
          safePrompt();
          continue;
        }
        suggestPrint(dim(`续跑子代理 ${hit.id}（${hit.name}）…`));
        const answer = await registry!.resume(hit.id, followUp);
        suggestPrint(answer == null ? red('该子代理不支持续跑（记录缺少运行上下文）') : green(`子代理追问结果：\n${answer}`));
        safePrompt();
        continue;
      }
      if (sub === 'stop') {
        let target = idArg ? resolve(idArg) : undefined;
        if (!target && idArg && /^\d+$/.test(idArg)) {
          const seq = Number(idArg);
          target = records.find((r) => r.seq === seq && r.status === 'running');
        }
        if (!target || Array.isArray(target)) {
          suggestPrint(red('用法：/tasks stop <id|seq>（id 见 /tasks 列表）'));
          safePrompt();
          continue;
        }
        const ok = registry?.stop(target.id) ?? false;
        suggestPrint(dim(ok ? `已请求停止子代理 ${target.id}` : `子代理 ${target.id} 不在运行中`));
        safePrompt();
        continue;
      }
      suggestPrint(red(`未知子命令「${sub}」——/tasks [show <id> | resume <id> <追问> | stop <id|seq>]`));
      safePrompt();
      continue;
    }
    if (cmd === '/plugin' || cmd === '/plugins' || cmd.startsWith('/plugin ') || cmd.startsWith('/plugins ')) {
      // /plugin（复数 /plugins 对等上游）：插件管理透传（codex Plugins 对等；install/list/enable/disable/remove 走顶层同实现）
      const { runPluginCommand } = await import('./plugin.js');
      const pused = cmd.startsWith('/plugins') ? '/plugins' : '/plugin';
      await runPluginCommand(cmd.slice(pused.length).trim().split(/\s+/).filter(Boolean));
      safePrompt();
      continue;
    }
    if (cmd === '/hooks') {
      // /hooks：查看生效中的 lifecycle hooks（codex Hooks 对等；用户配置 + 插件合并视图，只读）。
      // 管理走配置文件 hooks 字段（改后重启会话生效）；未信任目录 runner 不存在即整体跳过。
      const defs = runOpts.hooks?.list?.() ?? {};
      const events = HOOK_EVENTS.filter((e) => (defs[e] ?? []).length > 0);
      if (events.length === 0) {
        suggestPrint(dim('未配置 hooks（配置文件 hooks 字段按事件配 command，见 omni.example.jsonc；改后重启会话生效）'));
      } else {
        suggestPrint(dim(`hooks（${events.length} 个事件有配置，改配置文件后重启会话生效）：`));
        for (const e of events) {
          const list = defs[e] ?? [];
          suggestPrint(dim(`· ${e}（${list.length}）：`));
          for (const d of list.slice(0, 8)) {
            const what = d.command ?? d.url ?? '（空定义）';
            suggestPrint(dim(`  · ${d.matcher ? `[${d.matcher}] ` : ''}${what}${d.timeoutMs ? `（${d.timeoutMs}ms）` : ''}`));
          }
          if (list.length > 8) suggestPrint(dim(`  · …还有 ${list.length - 8} 条`));
        }
      }
      safePrompt();
      continue;
    }
    if (cmd === '/rollout') {
      // /rollout：打印当前会话文件路径（codex rollout 对等；调试/外挂分析用）
      suggestPrint(
        runOpts.sessionPath
          ? dim(`当前会话文件：${runOpts.sessionPath}`)
          : dim('当前无会话文件（ephemeral 或尚未落盘）')
      );
      safePrompt();
      continue;
    }
    if (cmd === '/trace') {
      // /trace：本次会话的轨迹账本（每轮请求/工具/消息/压缩的事件序列折叠投影）。
      // 数据源 = 事件记录器内存全量事件；console 端文本账本，TUI 端右侧面板。
      const events = runOpts.events?.events ?? [];
      if (events.length === 0) {
        suggestPrint(dim('暂无轨迹——开始对话后这里会记录每一轮请求/工具/消息'));
      } else {
        suggestPrint(dim(`轨迹账本（${events.length} 条事件 · 当前会话，含恢复的历史）：`));
        for (const line of buildTraceTextLines(events, { full: true })) suggestPrint(dim(line));
      }
      safePrompt();
      continue;
    }
    if (cmd === '/init' || cmd.startsWith('/init ')) {
      // /init：扫描项目结构 → LLM 生成 AGENTS.md（项目记忆；已存在不覆盖）
      // /init --global：生成 ~/.config/omni/AGENTS.md（跨项目用户偏好）
      const isGlobal = /(?:^|\s)--global(?=\s|$)/.test(cmd);
      if (isGlobal) {
        suggestPrint(dim('正在扫描用户环境并生成全局记忆 AGENTS.md…'));
        const content = await generateGlobalAgentsFile(currentClient, currentModel);
        if (!content) {
          suggestPrint(red('全局记忆生成失败（网络 / API 问题），请重试'));
        } else {
          const res = await writeGlobalAgentsFile(content);
          suggestPrint(
            res.ok
              ? green(`已生成全局记忆 ${res.path}（所有项目会话自动加载）`)
              : red(`已存在 ${res.path}，/init --global 不覆盖（如需重新生成请先删除或重命名）`)
          );
        }
      } else {
        const subDirArg = cmd.replace('/init', '').replace(/\s*--global\s*/, '').trim();
        const root = subDirArg
          ? path.resolve(process.cwd(), subDirArg)
          : findProjectRoot(process.cwd());
        suggestPrint(dim(`正在扫描并生成 AGENTS.md（目标：${root}）…`));
        const content = await generateAgentsFile(currentClient, currentModel, root);
        if (!content) {
          suggestPrint(red('AGENTS.md 生成失败（网络 / API 问题），请重试'));
        } else {
          const res = await writeAgentsFile(root, content);
          suggestPrint(
            res.ok
              ? green(`已生成 ${res.path}（下次会话自动加载为项目记忆${subDirArg ? '；子目录层级优先于外层' : ''}）`)
              : red(`已存在 ${res.path}，/init 不覆盖（如需重新生成请先删除或重命名）`)
          );
        }
      }
      safePrompt();
      continue;
    }
    if (!cmd) {
      // 空行提交：shell 模式提示符可能还停在 `!` 态，回到正常（行已空，不可能是 bang）
      if (bangPrompt) {
        bangPrompt = false;
        if (input.isTTY) applyPrompt();
      }
      safePrompt();
      continue;
    }
    if (cmd.startsWith('/')) {
      // 自定义命令（OpenCode ConfigCommand / Codex reusable prompts 对等）：Markdown/config/可执行插件
      // 命中则执行：prompt 模板展开后作为本轮用户消息发送（不送 / 命令本身）；output 直接打印。
      const rawSlash = cmd.slice(1).trim();
      const customName = rawSlash.split(/\s+/, 1)[0] ?? '';
      const customArgs = rawSlash.slice(customName.length).trim();
      if (customName) {
        const loaded = await loadCustomCommands(process.cwd(), runOpts.cfg);
        const custom = loaded.commands.find((c) => c.name === customName);
        if (custom) {
          const res = await executeCustomCommand(custom, customArgs, {
            cwd: process.cwd(),
            sessionId: runOpts.sessionPath ? sessionIdFromPath(runOpts.sessionPath) : undefined,
            allowShell: runOpts.trusted !== false,
          });
          if (res.error) {
            suggestPrint(red(`自定义命令 /${customName} 失败：${res.error}`));
            safePrompt();
            continue;
          }
          if (res.output) suggestPrint(res.output);
          if (res.prompt) {
            customPrompt = res.prompt;
          } else {
            if (!res.output) suggestPrint(dim(`已执行自定义命令 /${customName}`));
            safePrompt();
            continue;
          }
        }
      }
      if (!customPrompt) {
        // 未命中任何斜杠命令：报错而非送模型烧一轮（codex unknown command 对等；
        // 位置在全部命令分支之后、消息提交之前——续行拼好后的全文同样受检）。
        // 附模糊推荐（与联想面板同算法；无命中才提示 Tab 列表）
        const head = cmd.split(/\s/)[0] ?? cmd;
        const guesses = fuzzySlashMatch(head.startsWith('/') ? head.slice(1) : head).slice(0, 3);
        suggestPrint(
          red(
            guesses.length > 0
              ? `未知命令「${head}」（是不是想输入：${guesses.join(' / ')}？）`
              : `未知命令「${head}」（输入 / 后 Tab 查看可用命令）`
          )
        );
        safePrompt();
        continue;
      }
    }
    if (isBangShellCommand(cmd)) {
      // `!` shell 模式（codex bash mode：`!` 开头直跑 shell，不进 LLM）。
      // 用户亲手键入 = 显式授权，直接执行（只读/未信任档位仍拒绝）；
      // 渲染 `• You ran`（codex is_user_shell_command → "You ran"）。
      const shellCmd = stripBangPrefix(cmd);
      if (!shellCmd) {
        safePrompt();
        continue;
      } // 裸 `!`：仅提示符态，不执行
      if (permission === 'read' || runOpts.trusted === false) {
        suggestPrint(red('当前为只读权限——`!` shell 命令被拒绝（/permission 提升后可用）'));
        safePrompt();
        continue;
      }
      const dispArgs: Record<string, unknown> = { command: shellCmd, [USER_SHELL_FLAG]: true };
      // 轨迹账本：`!` 直跑同样落 turn/user/tool-call/tool-result（Ctrl+T 与会话 JSONL 可见）
      const bangTurn = runOpts.events?.turnStart() ?? 0;
      const bangCallId = `bang-${Date.now().toString(36)}`;
      runOpts.events?.user(cmd);
      runOpts.events?.toolCall(bangTurn, bangCallId, 'run_command', JSON.stringify({ command: shellCmd }));
      inTurn = true;
      rearmTurnAbort();
      const activeAbort = runOpts.abortSignal;
      out.onTurnStart?.();
      out.onToolStep(0, 1, 'run_command', `$ ${shellCmd}`, dispArgs);
      let shellResult: string;
      try {
        const execPromise = runCommandTool.execute({ command: shellCmd }, {
          cwd: process.cwd(),
          abortSignal: activeAbort,
          onCommandOutput: (line, isErr) => out.onCommandOutput?.(line, isErr),
        } as Parameters<typeof runCommandTool.execute>[1] & { abortSignal?: AbortSignal });
        shellResult = activeAbort
          ? await Promise.race([
              execPromise,
              new Promise<string>((resolve) => {
                if (activeAbort.aborted) { resolve('执行失败\n已中断'); return; }
                activeAbort.addEventListener('abort', () => resolve('执行失败\n已中断'), { once: true });
              }),
            ])
          : await execPromise;
      } catch (err) {
        shellResult = `执行失败\n${(err as Error)?.message ?? String(err)}`;
      } finally {
        inTurn = false;
        miniBuffer?.deferInterrupts();
      }
      const shellAborted = activeAbort?.aborted === true;
      const shellOk = !shellAborted && !/^(错误|执行失败|已拦截)/.test(shellResult);
      let shellLines = 0;
      for (const l of shellResult.split('\n')) {
        if (l.trim() !== '' && !isExitCodeZeroLine(l)) shellLines++;
      }
      out.onToolOutput?.(shellResult);
      out.onToolResult(shellOk, shellResult.length, previewOutput(shellResult), undefined, undefined, shellLines);
      runOpts.events?.toolResult(bangCallId, shellOk, shellResult.length);
      runOpts.events?.turnEnd(shellAborted ? 'aborted' : 'completed');
      out.onTurnEnd(shellAborted ? 'aborted' : 'completed');
      safePrompt();
      continue;
    }
    inTurn = true;
    rearmTurnAbort();
    try {
      // Hooks：UserPromptSubmit——hook 返回 updatedPrompt 可改写 prompt（补上下文/策略）
      let userText = customPrompt ?? cmd;
      if (runOpts.hooks?.has('UserPromptSubmit')) {
        userText = (await runOpts.hooks.userPromptSubmit(cmd)).prompt;
      }
      // 图片提及（codex composer 图片附件）：`@图.png` 转 vision parts 随本轮发出
      //（无 vision 模型由 loop modalities 校验明确报错；文本 @引用 照常回显）
      const images: ImageAttachment[] = await collectImageAttachments(userText, process.cwd()).catch(() => []);
      // 全局 -i/--image 初始附件：首个用户回合合并（@提及合并去重；消费即清，不污染后续轮）
      const initial = runOpts.initialImages;
      runOpts.initialImages = undefined;
      if (initial?.length) {
        const seen = new Set(images.map((a) => path.resolve(process.cwd(), a.path)));
        for (const f of initial) {
          if (images.length >= MAX_IMAGE_FILES) break;
          const abs = path.resolve(process.cwd(), f);
          if (seen.has(abs)) continue;
          seen.add(abs);
          const att = await loadImageAttachment(abs, f).catch(() => null);
          if (att) images.push(att);
        }
      }
      if (images.length > 0) {
        suggestPrint(dim(`（已附加 ${images.length} 张图片：${images.map((i) => i.path).join('、')}）`));
      }
      messages.push(userMessageWithImages(userText, images));
      out.onUserMessage(cmd, queuedSubmission?.mode); // 回显用户原文（改写不替换 UI 回显，hook 输出已回显）
      runOpts.events?.user(userText); // 轨迹：用户消息（记录模型实际看到的 prompt，source=user）
      // 会话检查点（/rewind 数据源）：每轮用户消息提交后快照工作区修改文件（存盘，
      // 恢复会话后仍可 /rewind；附带 msgCount 供 chat/both 对话回滚）；失败静默不打扰对话
      await createCheckpoint(runOpts.sessionPath, userText, process.cwd(), persistableMessages(messages).length).catch(() => null);
      // 上下文管理：首轮预载相关文件 + 长对话摘要压缩（选项由入口注入 runOpts.context；
      // recorder 传下去——压缩成功时记 compact 轨迹事件）。
      // 自动压缩可见反馈（codex compact 单元格对等；与手动 /compact 文案同口径）：
      // 以本轮新增 compact 事件为准（prepareContext 本身不返回值）。
      const evCount = runOpts.events?.events.length ?? 0;
      await prepareContext(currentClient, currentModel, messages, runOpts.context ?? {}, runOpts.events);
      const autoCompacted = compactedSince(runOpts.events?.events ?? [], evCount);
      if (autoCompacted > 0) suggestPrint(dim(`（上下文已自动压缩：${autoCompacted} 条旧消息收拢为摘要）`));
      runOpts.planMode = planMode; // 每轮同步计划模式（/plan 切换即时生效）
      runOpts.permission = permission; // 每轮同步权限档位（/permission 切换即时生效）
      runOpts.safetyGate?.setTier(permission); // 共用闸门（子代理）同步，与 TUI 路径一致
      // 请求失败（网络/401/端点错误）时 runAgent 已提示并正常返回；这里再兜底捕获意外异常，
      // 只在控制台提示、不把交互循环打崩
      await runAgent(currentClient, currentModel, messages, runOpts, out);
    } catch (err) {
      const message = red(`运行出错：${(err as Error)?.message ?? String(err)}（可修正配置后重发）`);
      suggestPrint(message);
    } finally {
      inTurn = false;
      miniBuffer?.deferInterrupts();
    }
    await persistTurn(); // 本轮消息（用户 + 助手 + 工具结果）追加进会话文件
    // 自动 git commit（config autoCommit，Aider 原子提交）：有改动则提交（消息 = 本轮用户消息）
    if (runOpts.cfg?.autoCommit) {
      const committed = await autoGitCommit(cmd).catch(() => null);
      if (committed) suggestPrint(dim(`✓ ${committed}`));
    }
    const turnReason = runOpts.abortSignal?.aborted ? 'aborted' : 'completed';
    out.onTurnEnd(turnReason);
    emitAttention(out, {
      kind: 'done',
      message: turnReason === 'aborted'
        ? (runOpts.cfg?.language === 'en' ? 'Turn aborted' : '回合已取消')
        : (runOpts.cfg?.language === 'en' ? 'Turn completed' : '回合完成'),
    });
    safePrompt();
  }
  localMiniAutomationScheduler?.stop();
  localMiniAutomationScheduler = null;
  uninstallFocusReporter();
  attentionSink.onAttention = undefined;
  if (input.isTTY) process.stdout.write(DISABLE_BRACKETED_PASTE);
  uninstallKeyNormalizer();
  await finishSession(); // EOF（Ctrl+D）同样收尾（与 /exit 同一流程，幂等）
  suggest?.dispose();
  mentionPanel?.dispose();
  rl.close();
}
