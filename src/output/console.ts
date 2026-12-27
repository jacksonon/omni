/**
 * ConsoleOutput：命令行输出实现（Node / bun / 管道模式通用）。
 *
 * - 思考：浅灰实时流式 + 保留在屏幕（不折叠）
 * - 工具调用：画成圆角方框卡片（与 TUI 同款）——步骤时开框显示 ⏳ 执行中，
 *   结果到达后填入输出预览并收框；console 无点击交互，展开/收起不适用，
 *   采用「执行中开框 → 完成后输出直接进框」的静态展开形态
 * - 管道模式（非 TTY）：思考不内联，仅提示落盘路径；颜色自动禁用
 */
import readline from 'node:readline/promises';
import { emitAttention } from './terminal-notify.js';
import type { Interface as ReadlineInterface } from 'node:readline';
import { stdin as input, stderr as errOut } from 'node:process';
import { printBanner } from '../cli/banner.js';
import { printHelp } from '../cli/args.js';
import type { OmniConfig } from '../config/index.js';
import type { HookEventName } from '../hooks/index.js';
import type { ThinkingDisplay } from '../agent/types.js';
import { createThinkingDisplay } from '../agent/thinking.js';
import type { ApprovalRequest } from '../safety/index.js';
import { buildAskResult, type AskQuestion, type AskResult } from '../tools/ask.js';
import { bold, createSpinner, cyan, dim, green, isTTY, red, useColor, yellow, type Spinner } from '../ui.js';
import { inlineMathToText } from '../tui/markdown.js';
import { cardBottomLine, cardContentLine, cardSepLine, countDiffLines, editToUnifiedDiff, isExitCodeZeroLine, prefixLines, unifiedDiff, wrapText } from './format.js';
import type { Output, TokenUsage, ToolResultDetail } from './types.js';

export interface ConsoleOutputOptions {
  /** 是否展示思考过程（来自配置 showThinking） */
  showThinking: boolean;
  /** 是否流式输出正文与步骤（管道模式为 false 时保持输出可控） */
  stream: boolean;
}

interface ActiveTool {
  seq?: number;
  name: string;
  preview: string;
  args?: Record<string, unknown>;
  inner: number;
  boxOpen: boolean;
  boxOpenSeq?: number;
  liveOutCount: number;
}

export class ConsoleOutput implements Output {
  readonly thinking: ThinkingDisplay;
  /** 思考过程展示开关（/thinking 会话级切换；初始值来自配置 showThinking）。 */
  showThinking: boolean;
  private spinner: Spinner | null = null;
  private inTurn = false;
  /** 流式回答行缓冲（未等到 \n 的尾段暂存，防数学 span 被 chunk 切开）+ 围栏内状态 */
  private answerBuf = '';
  private answerInFence = false;

  constructor(private opts: ConsoleOutputOptions) {
    this.showThinking = opts.showThinking !== false;
    // createThinkingDisplay 本身是固定开关；这里用稳定代理读取运行时 showThinking，
    // 让 /thinking 在 mini/console 共用最小属性切换，不新增第二条思考流通道。
    const display = createThinkingDisplay(true);
    const self = this;
    this.thinking = {
      get shown() {
        return display.shown;
      },
      write(text: string) {
        if (self.showThinking) display.write(text);
      },
      finish() {
        display.finish();
      },
    };
  }

  banner(cfg: OmniConfig, toolNames?: string[]): void {
    printBanner(cfg, toolNames);
  }

  onTurnStart(): void {
    this.inTurn = true;
  }

  onRound(step: number, maxSteps: number): void {
    this.inTurn = true;
    this.spinner?.stop();
    this.spinner = createSpinner(`思考中…（第 ${step + 1} 轮）`);
  }

  onStreamStart(): void {
    this.spinner?.stop();
    this.spinner = null;
  }

  onAnswer(text: string): void {
    if (!this.opts.stream || !text) return;
    this.outSeq++;
    // 流式 LaTeX→Unicode（与 TUI/Web 对齐）：按行缓冲，只转换已完整的行——
    // chunk 可能把 `$\rightarrow$` 从中间切开，逐 chunk 直接转会漏（保持原文）。
    // 数学 span 不含 \n，行完整即 span 完整；围栏 ``` 按行判定，围栏内代码原样。
    this.answerBuf += text;
    let idx: number;
    while ((idx = this.answerBuf.indexOf('\n')) >= 0) {
      const line = this.answerBuf.slice(0, idx);
      this.answerBuf = this.answerBuf.slice(idx + 1);
      this.writeAnswerLine(line);
    }
  }

  /** 围栏行判定（与 markdown.ts 同规则：行首 ``` / ~~~） */
  private isFenceLine(line: string): boolean {
    return /^(```+|~~~+)\s*(\S*)/.test(line.trimStart());
  }

  private writeAnswerLine(line: string): void {
    if (this.isFenceLine(line)) {
      process.stdout.write(line + '\n');
      this.answerInFence = !this.answerInFence;
      return;
    }
    // 围栏内代码原样（\command 是源码）；围栏外转数学 + 裸命令（inlineMathToText 保留行内代码）
    process.stdout.write((this.answerInFence ? line : inlineMathToText(line)) + '\n');
  }

  onAnswerEnd(): void {
    if (!this.opts.stream) return;
    if (this.answerBuf.length > 0) {
      const line = this.answerBuf;
      this.answerBuf = '';
      this.writeAnswerLine(line);
      this.outSeq++;
    }
    this.answerInFence = false;
  }

  /** 本轮 token/成本累计（onUsage 累加；onTurnEnd 打印后清零） */
  private turnPrompt = 0;
  private turnCompletion = 0;
  private turnCost = 0;

  onUsage(usage: TokenUsage): void {
    this.turnPrompt += Math.max(0, usage.prompt ?? 0);
    this.turnCompletion += Math.max(0, usage.completion ?? 0);
    const c = usage.costUsd ?? 0;
    if (typeof c === 'number' && Number.isFinite(c) && c > 0) this.turnCost += c;
  }

  onRequestFailed(err: unknown): void {
    this.spinner?.stop(red('✗ 请求失败'));
    this.spinner = null;
    // 打印实际错误（401/网络/端点等），用户才能知道修什么（发消息闪退的排查线索）
    const msg = String((err as Error)?.message ?? err);
    console.log(red(`✗ ${msg}`));
    emitAttention(this, { kind: 'error', message: `请求失败：${msg}` });
  }

  /** fallback 回退成功（P0）：dim 行提示（回退已生效，仅告知） */
  onFallback(model: string): void {
    console.log(dim(`↩ 已回退到备用模型 ${model}`));
  }

  onThinkingSaved(len: number, file: string | null): void {
    // 管道模式（非 TTY）下思考不内联显示，提示已落盘便于回溯
    if (this.showThinking && !isTTY && this.opts.stream) {
      console.log(dim(`💭 思考过程（${len} 字符）→ ${file ?? '.omni/last-thinking.md'}`));
    }
  }

  /** 并行/串行工具调用记录（按 toolSeq 精确配对，无序号时 FIFO 兜底） */
  private activeTools = new Map<number, ActiveTool>();
  private fallbackTools: ActiveTool[] = [];
  /** 输出单调计数：防止并行输出打乱后误用 \x1b[1A 回删他人行 */
  private outSeq = 0;

  /** 终端可见列数（管道模式无 columns → 80 兜底） */
  private termInner(): number {
    const cols = (process.stdout as { columns?: number }).columns ?? 80;
    return Math.max(2, cols - 6); // 左缩进 2 + 两侧边框 2×2
  }

  private popActiveTool(toolSeq?: number): ActiveTool | null {
    if (toolSeq !== undefined) {
      const hit = this.activeTools.get(toolSeq);
      if (hit) {
        this.activeTools.delete(toolSeq);
        return hit;
      }
    }
    return this.fallbackTools.shift() ?? null;
  }

  private findLiveCommandTool(toolSeq?: number): ActiveTool | undefined {
    if (toolSeq !== undefined) {
      const hit = this.activeTools.get(toolSeq);
      if (hit) return hit;
    }
    for (let i = this.fallbackTools.length - 1; i >= 0; i--) {
      if (this.fallbackTools[i]?.name === 'run_command') return this.fallbackTools[i];
    }
    let lastCmd: ActiveTool | undefined;
    for (const t of this.activeTools.values()) {
      if (t.name === 'run_command') lastCmd = t;
    }
    return lastCmd;
  }

  onToolStep(step: number, maxSteps: number, name: string, argsPreview: string, args?: Record<string, unknown>, toolSeq?: number): void {
    if (!this.opts.stream) return;
    this.spinner?.stop();
    this.spinner = null;
    const inner = this.termInner();
    const entry: ActiveTool = {
      seq: toolSeq,
      name,
      preview: argsPreview,
      args,
      inner,
      boxOpen: false,
      liveOutCount: 0,
    };
    if (toolSeq !== undefined) this.activeTools.set(toolSeq, entry);
    else this.fallbackTools.push(entry);

    if (name === 'read_file') {
      console.log(`\n  ${dim('→ Explored — 1 read')}`);
      this.outSeq++;
      return;
    }

    if (name === 'search_code' || name === 'list_directory') {
      console.log(`\n  ${dim('→ Explored — 1 search')}`);
      this.outSeq++;
      return;
    }

    if (name === 'web_fetch') {
      console.log(`\n  ${dim('→ Explored — 1 fetch')}`);
      this.outSeq++;
      return;
    }

    if (name === 'write_file' || name === 'edit_file') {
      console.log(`\n  ${bold(argsPreview)}\n`);
      this.outSeq++;
      return;
    }

    if (name === 'run_command') {
      const cmdPart = argsPreview.replace(/^●\s*Bash\s*/, '').trim();
      console.log(`\n  ${green('●')} ${bold('Bash')}${cmdPart ? ` ${dim(cmdPart)}` : ''}`);
      this.outSeq++;
      return;
    }

    // 常规工具延迟到 onToolResult 一次画完整卡片：并行工具/审批/提问会在 start 与
    // result 之间插入其它输出，提前画的「⏳ 执行中…」占位框无法安全原位擦除，会残留。
    this.outSeq++;
  }

  onToolResult(ok: boolean, chars: number, preview?: string[], detail?: ToolResultDetail, toolSeq?: number): void {
    if (!this.opts.stream) return;
    const tool = this.popActiveTool(toolSeq);
    const errPreview = (preview ?? []).filter((l) => l.trim() && !isExitCodeZeroLine(l));

    if (tool?.name === 'read_file') {
      if (!ok) {
        console.log(`  ${red('✗')} ${dim(errPreview[0] ?? `${tool.preview} 失败`)}`);
      } else {
        console.log(`  ${dim(tool.preview)}`);
      }
      this.outSeq++;
      return;
    }

    if (tool?.name === 'search_code') {
      if (!ok) {
        console.log(`  ${red('✗')} ${dim(errPreview[0] ?? `${tool.preview} 失败`)}`);
        this.outSeq++;
        return;
      }
      // 图 1 风格：输出 * Grep "..." in ... (N matches)
      let matches = 0;
      if (preview && preview.length) {
        const first = preview[0] ?? '';
        const m = first.match(/(\d+)\s*处/);
        if (m) matches = parseInt(m[1], 10);
        else matches = preview.filter((l) => l.trim() && !l.startsWith('…') && !l.includes('匹配结果')).length;
      }
      const matchSuffix = matches > 0 ? ` (${matches} match${matches > 1 ? 'es' : ''})` : ' (0 matches)';
      console.log(`  ${dim(tool.preview + matchSuffix)}`);
      this.outSeq++;
      return;
    }

    if (tool?.name === 'list_directory') {
      if (!ok) {
        console.log(`  ${red('✗')} ${dim(errPreview[0] ?? `${tool.preview} 失败`)}`);
        this.outSeq++;
        return;
      }
      // 图 1 风格：输出 path (N items)
      let count = 0;
      if (preview && preview.length) {
        const first = preview[0] ?? '';
        const m = first.match(/(\d+)\s*个/);
        if (m) count = parseInt(m[1], 10);
        else count = preview.filter((l) => l.trim() && !l.startsWith('…')).length;
      }
      const countSuffix = count > 0 ? ` (${count} item${count > 1 ? 's' : ''})` : '';
      console.log(`  ${dim(tool.preview + countSuffix)}`);
      this.outSeq++;
      return;
    }

    if (tool?.name === 'web_fetch') {
      if (!ok) {
        console.log(`  ${red('✗')} ${dim(errPreview[0] ?? `${tool.preview} 失败`)}`);
      } else {
        console.log(`  ${dim(`${tool.preview} (${chars} chars)`)}`);
      }
      this.outSeq++;
      return;
    }

    if (tool?.name === 'write_file' || tool?.name === 'edit_file') {
      if (!ok) {
        console.log(`  ${red('✗')} ${dim(errPreview[0] ?? `${tool.preview} 失败`)}`);
        for (const l of errPreview.slice(1, 4)) console.log(`  ${dim(l)}`);
        this.outSeq++;
        return;
      }
      // 图 2 风格：输出带行号和红绿背景的高亮 unified diff
      const diffData = detail?.diff
        ? unifiedDiff(detail.diff.original, detail.diff.content)
        : detail?.edit
          ? editToUnifiedDiff(detail.edit.oldLines, detail.edit.newLines)
          : null;

      if (diffData && diffData.lines.length > 0) {
        const maxNo = diffData.lines.reduce((m, l) => Math.max(m, l.oldNo ?? 0, l.newNo ?? 0), 0);
        const digits = Math.max(3, String(maxNo).length);
        for (const dl of diffData.lines) {
          const noStr = dl.kind === 'rem' ? (dl.oldNo != null ? String(dl.oldNo) : '') : (dl.newNo != null ? String(dl.newNo) : dl.oldNo != null ? String(dl.oldNo) : '');
          const padNo = noStr.padStart(digits, ' ');
          if (dl.kind === 'rem') {
            const line = `  ${padNo} -  ${dl.text}`;
            console.log(useColor ? `\x1b[48;5;52m\x1b[38;5;203m${line}\x1b[0m` : line);
          } else if (dl.kind === 'add') {
            const line = `  ${padNo} +  ${dl.text}`;
            console.log(useColor ? `\x1b[48;5;22m\x1b[38;5;120m${line}\x1b[0m` : line);
          } else {
            const line = `  ${dim(padNo)}     ${dl.text}`;
            console.log(line);
          }
        }
        if (diffData.truncated) {
          console.log(`  ${dim('…（diff 超长，已截断）')}`);
        }
        this.outSeq++;
      }
      return;
    }

    if (tool?.name === 'run_command') {
      if (tool.liveOutCount === 0) {
        for (const line of errPreview) console.log(`  ${dim('│ ' + line)}`);
      }
      if (ok) {
        console.log(`  ${green('✓')} ${dim(`执行成功 · ${chars} 字符`)}`);
      } else {
        console.log(`  ${red('✗')} ${red('执行失败')}${chars > 0 ? dim(` · ${chars} 字符`) : ''}`);
      }
      this.outSeq++;
      return;
    }

    const inner = tool?.inner ?? this.termInner();
    const canCloseInPlace = isTTY && !!tool?.boxOpen && tool.boxOpenSeq === this.outSeq;
    if (canCloseInPlace) {
      // 原位收口：光标上移 1 行 + 清行，把「⏳ 执行中…」替换为结果块（框原地长高）
      process.stdout.write('\x1b[1A\x1b[K');
    } else {
      // 管道模式或已有其它并行输出：完整补开框（顶边 + 命令）
      console.log(`\n  ${`╭${'─'.repeat(inner)}╮`}`);
      for (const seg of wrapText(tool?.preview ?? '(tool)', inner - 1)) console.log(`  ${cardContentLine(seg, inner)}`);
    }
    console.log(`  ${dim(cardContentLine(ok ? `✓ 执行成功 · ${chars} 字符` : '✗ 执行失败', inner))}`);
    console.log(`  ${dim(cardSepLine(inner))}`);
    // 展示层过滤「退出码: 0」行（成功已由 ✓ 传达，用户要求不显示；完整结果仍回传模型）
    for (const line of errPreview) {
      for (const seg of wrapText(line, inner - 1)) console.log(`  ${dim(cardContentLine(seg, inner))}`);
    }
    console.log(`  ${cardBottomLine(inner)}`);
    this.outSeq++;
  }

  onMaxSteps(max: number): void {
    console.log(`\n${yellow('⚠️ 已达到最大步数')}（${max}），任务可能未完成。可增大 OMNI_MAX_STEPS 重试。`);
    this.outSeq++;
  }

  /**
   * run_command 实时输出：dim 行写到 stderr（不污染 stdout 管道结果）。
   * 不在卡片上原地刷新（console 终端控制能力有限），改用"持续 dim 行追加"——
   * 用户感受是命令在持续输出（远比"卡半天不出"好）；最终结果由 onToolResult 收尾。
   */
  onCommandOutput(chunk: string, isError: boolean, toolSeq?: number): void {
    if (!this.opts.stream || !isTTY) return; // 管道模式：忽略实时（最终结果仍回传）
    const cmdTool = this.findLiveCommandTool(toolSeq);
    // chunk 已经是单行（run_command 内部按 \n 拆好）；按 \n 再切一次防御
    for (const line of chunk.split('\n')) {
      if (!line) continue;
      if (cmdTool) cmdTool.liveOutCount++;
      this.outSeq++;
      // 写到 stderr：dim 灰，前缀 `│` 与命令头呼应
      process.stderr.write(`  ${dim('│ ' + line)}\n`);
    }
  }

  onUserMessage(text: string): void {
    console.log(text);
  }

  onTurnEnd(): void {
    this.inTurn = false;
    this.spinner?.stop();
    this.spinner = null;
    this.activeTools.clear();
    this.fallbackTools = [];
    // 流异常可能跳过 onAnswerEnd：清空半截回答缓冲与围栏状态，避免污染下一轮。
    if (this.answerBuf.length > 0) {
      try { process.stdout.write(this.answerInFence ? this.answerBuf : inlineMathToText(this.answerBuf)); } catch { /* ignore */ }
      this.answerBuf = '';
    }
    this.answerInFence = false;
    // 本轮用量 dim 行（无用量不打印；成本 >0 才附带，避免未知单价时误导性 $0）
    if (this.turnPrompt > 0 || this.turnCompletion > 0) {
      const costSeg = this.turnCost > 0 ? ` · 预估成本 $${this.turnCost.toFixed(6)}` : '';
      console.log(dim(`本轮 token：输入 ${this.turnPrompt} · 输出 ${this.turnCompletion}${costSeg}`));
    }
    this.turnPrompt = 0;
    this.turnCompletion = 0;
    this.turnCost = 0;
    console.log('');
  }

  onWaitForInput(): void {
    // readline 提示符即等待输入，无需额外提示
  }

  clearScrollback(): void {
    // console 交互模式不清屏，仅清上下文
  }

  showHelp(): void {
    printHelp('en', 'interactive');
  }

  /** hooks 输出回显（生命周期自动化）：dim 行打印到 stdout（不改写流程，仅提示） */
  onHookOutput(event: HookEventName, lines: string[]): void {
    if (!this.opts.stream) return;
    for (const l of lines) console.log(dim(`hook[${event}] ${l}`));
  }

  /** AI 自动审批结果（2026-09 补课）：dim 提示行（批准/拒绝 + 理由） */
  onAutoReview(req: ApprovalRequest, verdict: { approve: boolean; reason: string }): void {
    if (!this.opts.stream) return;
    const mark = verdict.approve ? '✓ 自动批准' : '✗ 自动拒绝';
    console.log(dim(`auto-review ${mark} ${req.tool}${verdict.reason ? ` · ${verdict.reason}` : ''}`));
  }

  /** 后台子代理完成（2026-09 FLT）：dim 提示行（结果已注入上下文） */
  onBackgroundSubagentDone(r: { id: string; name: string; status: 'ok' | 'err'; result: string; durationMs: number }): void {
    if (!this.opts.stream) return;
    const ok = r.status === 'ok';
    console.log(dim(`${ok ? '✓' : '✗'} 后台子代理「${r.name}」${ok ? '完成' : '失败'} · ${(r.durationMs / 1000).toFixed(1)}s（结果已注入对话）`));
  }

  /** 子代理进度事件（第六节 P1 可视化）：dim 行打印到 stderr（不污染 stdout 结果/管道）。
   *  think/toolStart/toolEnd 明细只在 TUI/Web 卡片展开展示；console 无展开 UI，跳过。 */
  onSubagentEvent(ev: import('../agent/types.js').SubagentEvent): void {
    if (!this.opts.stream) return;
    const indent = '  '.repeat(ev.depth);
    if (ev.type === 'start') {
      console.log(dim(`${indent}⠙ 子代理 ${ev.name} 开始：${(ev.task ?? '').split('\n')[0]}`));
    } else if (ev.type === 'step') {
      // step 事件带当前动作（工具名，执行前补发）：`子代理 X · ⠙ run_command 3/10`
      console.log(dim(`${indent}⠙ 子代理 ${ev.name} · ${ev.tool ?? '思考中'} ${ev.step}/${ev.maxSteps}`));
    } else if (ev.type === 'stopped') {
      console.log(dim(`${indent}⏹ 子代理 ${ev.name} 已停止`));
    } else if (ev.type === 'end') {
      console.log(
        dim(`${indent}${ev.status === 'ok' ? '✓' : '✗'} 子代理 ${ev.name} 完成 · ${ev.steps} 步 · ${((ev.durationMs ?? 0) / 1000).toFixed(1)}s`)
      );
    }
  }

  /**
   * 工具调用审批（安全护栏）：TTY 下用 readline 在 stderr 询问（不污染 stdout 管道），
   * y/回车 = 允许，其余 = 拒绝；非 TTY（管道）自动拒绝（fail-safe）。
   * 并行工具调用的多个审批通过 promise 链串行（readline 接口不并发）。
   */
  private primaryInput: (ReadlineInterface & { closed?: boolean }) | null = null;
  attachInput(rl: ReadlineInterface): void {
    this.primaryInput = rl;
  }

  /** 临时问答独占按键；关闭后恢复主草稿、raw 模式和提示符。 */
  private async question(prompt: string, signal?: AbortSignal): Promise<string> {
    const raw = input.isRaw;
    const saved = input.listeners('keypress') as ((...args: any[]) => void)[];
    for (const listener of saved) input.off('keypress', listener);
    const rl = readline.createInterface({ input, output: errOut });
    try {
      return await rl.question(prompt, { signal });
    } finally {
      rl.close();
      if (this.primaryInput && !this.primaryInput.closed) {
        if (input.isTTY) input.setRawMode(raw);
        for (const listener of saved) input.on('keypress', listener);
        input.resume();
        if (!this.inTurn && this.activeTools.size === 0 && this.fallbackTools.length === 0) {
          this.primaryInput.prompt(true);
        }
      }
    }
  }

  /** 审批与提问共用 stdin，同一时间只展示一个交互。 */
  private interactionTail: Promise<void> = Promise.resolve();
  requestApproval(req: ApprovalRequest, signal?: AbortSignal): Promise<boolean> {
    if (signal?.aborted) return Promise.resolve(false);
    emitAttention(this, { kind: 'permission', message: `需要审批：${req.tool} · ${req.summary}` });
    let resolveMe!: (b: boolean) => void;
    const p = new Promise<boolean>((r) => (resolveMe = r));
    const cancel = () => resolveMe(false);
    signal?.addEventListener('abort', cancel, { once: true });
    this.interactionTail = this.interactionTail.then(async () => {
      try {
        resolveMe(signal?.aborted ? false : await this.promptApproval(req, signal));
      } catch {
        resolveMe(false); // 审批异常 → fail-safe 拒绝
      } finally {
        signal?.removeEventListener('abort', cancel);
      }
    });
    return p;
  }

  private async promptApproval(req: ApprovalRequest, signal?: AbortSignal): Promise<boolean> {
    if (signal?.aborted || !isTTY || !input.isTTY) return false; // 管道模式自动拒绝（无法交互）
    this.spinner?.stop();
    this.spinner = null;
    this.outSeq++;
    const ans = await this.question(
      `\n${yellow('⚠️ 需要审批')} ${req.tool}\n  ${req.summary}\n${dim(prefixLines(req.reason, '  '))}\n  批准执行？[y/N] `,
      signal
    );
    if (signal?.aborted) return false;
    return /^y/i.test(ans.trim());
  }

  /**
   * 向用户提问（ask_user 工具）：TTY 下用 readline 打印问题 + 竖向选项列表，
   * 输入选项序号（单选 1 个 / 多选逗号分隔）或自定义文本，Enter 确认；空 = 取消；
   * 非 TTY（管道）返回 null（无法交互）。串行队列与审批一致（readline 不并发）。
   */
  askUser(question: string, options: string[], multiple: boolean, signal?: AbortSignal): Promise<AskResult | null> {
    if (signal?.aborted) return Promise.resolve(null);
    emitAttention(this, { kind: 'question', message: `需要回答：${question}` });
    let resolveMe!: (r: AskResult | null) => void;
    const p = new Promise<AskResult | null>((r) => (resolveMe = r));
    const cancel = () => resolveMe(null);
    signal?.addEventListener('abort', cancel, { once: true });
    this.interactionTail = this.interactionTail.then(async () => {
      try {
        resolveMe(signal?.aborted ? null : await this.promptAskUser(question, options, multiple, signal));
      } catch {
        resolveMe(null); // 提问异常 → 视为取消（不阻塞任务）
      } finally {
        signal?.removeEventListener('abort', cancel);
      }
    });
    return p;
  }

  /** 多问题批量提问（OpenCode question / Codex request_user_input 对等）：逐题 readline，进度 1/N */
  askQuestions(questions: AskQuestion[], signal?: AbortSignal): Promise<AskResult | null> {
    if (signal?.aborted) return Promise.resolve(null);
    emitAttention(this, { kind: 'question', message: `需要回答：${questions[0]?.question ?? ''}` });
    let resolveMe!: (r: AskResult | null) => void;
    const p = new Promise<AskResult | null>((r) => (resolveMe = r));
    const cancel = () => resolveMe(null);
    signal?.addEventListener('abort', cancel, { once: true });
    this.interactionTail = this.interactionTail.then(async () => {
      try {
        if (signal?.aborted) { resolveMe(null); return; }
        const answers: string[][] = [];
        for (let i = 0; i < questions.length; i++) {
          const q = questions[i]!;
          const title = questions.length > 1
            ? `[${i + 1}/${questions.length}${q.header ? ` · ${q.header}` : ''}] ${q.question}`
            : q.question;
          const r = await this.promptAskUser(
            title, q.options.map((o) => o.label), q.multiple, signal,
            q.options.map((o) => o.description)
          );
          if (!r) { resolveMe(null); return; }
          answers.push(Array.isArray(r.choices) ? r.choices.slice() : (r.choice ? [r.choice] : []));
        }
        resolveMe(buildAskResult(questions, answers));
      } catch {
        resolveMe(null);
      } finally {
        signal?.removeEventListener('abort', cancel);
      }
    });
    return p;
  }

  private async promptAskUser(
    question: string, options: string[], multiple: boolean, signal?: AbortSignal,
    descriptions?: (string | undefined)[]
  ): Promise<AskResult | null> {
    if (signal?.aborted || !isTTY || !input.isTTY) return null; // 管道模式无法交互
    this.spinner?.stop();
    this.spinner = null;
    this.outSeq++;
    const lines = options.map((o, i) => `  ${i + 1}. ${o}${descriptions?.[i] ? ` — ${descriptions[i]}` : ''}`);
    const ans = await this.question(
      `\n${cyan('?')} ${question}（${multiple ? '多选' : '单选'}）\n${lines.join('\n')}\n  ${dim('自定义：直接输入内容')}\n  输入选项序号${multiple ? '（逗号分隔可多选）' : ''}或自定义文本，回车确认；空输入取消：`,
      signal
    );
    if (signal?.aborted) return null;
    const t = ans.trim();
    if (!t) return null; // 空输入 = 取消
    // 纯数字/逗号 = 选项序号（多选逗号分隔）；其它 = 自定义输入
    if (/^[\d,，\s]+$/.test(t)) {
      const idxs = [...new Set(t.split(/[,，\s]+/).map((s) => parseInt(s, 10)).filter((n) => n >= 1 && n <= options.length))];
      if (idxs.length === 0) return { choice: t, custom: true, choices: [t] };
      const picked = idxs.map((i) => options[i - 1]!);
      return { choice: picked.join('、'), custom: false, choices: picked };
    }
    return { choice: t, custom: true, choices: [t] };
  }
}
