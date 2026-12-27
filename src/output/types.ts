import type { GenerationUsage } from './token-rate.js';
/**
 * Output：Agent 循环的输出目标抽象。
 *
 * 同一套 runAgent 循环可以对接不同渲染端：
 * - ConsoleOutput：现有命令行输出（彩色/流式/思考保留展示）
 * - TuiOutput：OpenTUI 全屏界面（滚动区 + 状态栏）
 *
 * 事件语义与循环一一对应，渲染端各自决定如何呈现。
 */
import type { ThinkingDisplay } from '../agent/types.js';
import type { OmniConfig } from '../config/index.js';
import type { HookEventName } from '../hooks/index.js';
import type { ApprovalRequest, ApprovalResponse } from '../safety/index.js';
import type { AskQuestion, AskResult } from '../tools/ask.js';
import type { EditDiff, WriteDiff } from './format.js';

/** 响应流式的实时生成进度（实时 tok/s 速率与用量） */
export interface StreamProgress {
  /** 当前请求已用时（now - requestStart，毫秒；字段名保留兼容） */
  liveGenMs: number;
  /** 当前流式响应已生成的累计 token 估算/实际数 */
  streamTokens: number;
  /** 当前流式客户端接收速率估算（tok/s） */
  tps: number;
  /** 流中由文本估算，不是模型 tokenizer 的精确计数。 */
  estimated?: boolean;
  /** 首 token 延迟（firstTokenAt - llmT0，毫秒） */
  firstTokenMs: number;
}

/** 单次响应的 token 用量（OpenAI usage 字段；TUI footer 展示会话累计值） */
export interface TokenUsage {
  prompt: number;
  completion: number;
  /** 与本次 completion 严格配对的请求计时（含首 token 等待），供各端统一计速。 */
  generation?: GenerationUsage;
  total: number;
  /** 缓存命中 token 数（prompt_tokens_details.cached_tokens / prompt_cache_hit_tokens；网关不支持时缺省） */
  cached?: number;
  /** 本轮单价明细（$/1M；与 costUsd 同源，Web 展开明细展示用） */
  prices?: { input: number; output: number; cacheRead: number };
  /** 单价来源（config/env/snapshot/default；Web 展示用） */
  priceSource?: string;
  /** 本次请求的成本估算（美元；loop 经 estimator 附带，缺省 = 未估算） */
  costUsd?: number;
}

/** 工具执行完成的展示补充数据（工具卡片 diff 展示用；缺省 undefined = 无补充） */
/** 网页搜索/抓取来源（DeepSeek chat-demo SourceCard / SearchPanel 对等） */
export interface ToolSource {
  title: string;
  url: string;
  snippet?: string;
}

export interface ToolResultDetail {
  /** write_file 写入前后对比（original=null = 本次会话新建文件） */
  diff?: WriteDiff | null;
  /** edit_file 局部替换 diff（仅替换区域；oldLines / newLines 来自 old_string / new_string） */
  edit?: import('./format.js').EditDiff | null;
  /** web_search / web_fetch 结构化来源（Web 搜索摘要与来源面板用） */
  sources?: ToolSource[];
}

export interface Output {
  /** 服务端 Output 已持有宠物状态；独立终端广播不重复报告它。 */
  readonly petStateManaged?: boolean;
  /**
   * 渲染端自行处理 Ctrl+C（如 TUI 渲染器的 exitOnCtrlC）时为 true，
   * main 不再注册自己的 SIGINT 处理（避免打断 TUI 退出清理流程）。
   */
  readonly exitOnCtrlC?: boolean;
  /** 启动 banner（console 打印横幅；TUI 写入头部信息）。toolNames 为运行时工具链（含动态工具） */
  banner(cfg: OmniConfig, toolNames?: string[]): void;
  /** 思考展示（流式 write + finish；思考内容保留在屏幕上） */
  thinking: ThinkingDisplay;
  /** 新一轮开始（console 启动 spinner；TUI 更新状态栏） */
  onRound(step: number, maxSteps: number): void;
  /** 第一个流式 chunk 到达（spinner 停止时机） */
  onStreamStart(): void;
  /** 流式正文增量 */
  onAnswer(text: string): void;
  /** Anthropic 流引用增量（来源 URL/标题；Web 实时来源注册表用，须早于正文中的 [citation:N] 标记） */
  onCitation?(citation: { url: string; title?: string | null }): void;
  /** 正文结束（console 补换行，让后续内容从新行开始） */
  onAnswerEnd(): void;
  /** 流式生成实时进度（每次 chunk 到达且有实际内容/思考/工具调用时触发） */
  onStreamProgress?(progress: StreamProgress): void;
  /** 一轮流式响应结束时的 token 用量（TUI footer 右下角累计展示；console 忽略） */
  onUsage(usage: TokenUsage): void;
  /** 一次 Agent 回合开始（交互模式每轮用户提交 / 单次任务各 1 次；TUI footer 轮数统计用） */
  onTurnStart?(): void;
  /** 一次 LLM 流式请求完成（llmMs=请求墙钟毫秒；firstTokenMs=首 token 延迟，失败/无正文为 null；
   *  genMs=纯生成耗时毫秒（lastContentAt - firstTokenAt，排除首 token 等待；无内容为 undefined）） */
  onLlmLap?(llmMs: number, firstTokenMs: number | null, genMs?: number): void;
  /** 一轮的工具调用全部完成（toolsMs=该轮工具执行墙钟毫秒） */
  onToolsLap?(toolsMs: number): void;
  /** 模型请求失败 */
  onRequestFailed(err: unknown): void;
  /**
   * fallback 模型回退成功（第七节 P0）：主模型可重试失败后切换到备用端点。
   * TUI/meta 行提示「已回退到 X」；缺省 = 静默（回退仍生效，仅不提示）。
   */
  onFallback?(model: string): void;
  /** 思考内容落盘完成 */
  onThinkingSaved(len: number, file: string | null): void;
  /** 一次工具调用开始（argsPreview 为 formatToolCall 的人类可读摘要，非裸 JSON） */
  onToolStep(
    step: number,
    maxSteps: number,
    name: string,
    argsPreview: string,
    args?: Record<string, unknown>,
    /** 工具配对序号：同一次响应内并行工具结果可能乱序到达，前端按它把 start/result 配到同一张卡片 */
    toolSeq?: number
  ): void;
  /** 一次工具执行完成（ok=是否成功；preview 为输出前几行，可空；detail 为展示用补充数据） */
  onToolResult(
    ok: boolean,
    chars: number,
    preview?: string[],
    detail?: ToolResultDetail,
    /** 与 onToolStep 相同的工具配对序号（并行工具结果乱序时前端据此配对） */
    toolSeq?: number,
    /** 展示层可见行数（非空 + 非「退出码: 0」，与 preview 同口径、含被截掉的部分）：
     *  mini 用它渲染精确的 `+N lines (ctrl+t to expand)` 折叠提示；其余渲染端忽略 */
    totalLines?: number
  ): void;
  /** 工具最终输出原文（预览截断之前）；mini 用于展开完整单元格，其它端可忽略。 */
  onToolOutput?(text: string, toolSeq?: number): void;
  /**
   * 工具调用审批（安全护栏，权限分级需要确认时调用）：返回 true = 允许执行。
   * 实现方负责 UI——console 用 readline 询问、TUI 用审批卡片（y/n 或鼠标左右半区）；
   * 非交互（管道）自动拒绝（fail-safe）。可选：缺省时 loop 直接拒绝。
   * signal 取消表示该请求已失效：关闭对应交互并返回 false，不影响其它排队请求。
   */
  requestApproval?(req: ApprovalRequest, signal?: AbortSignal): Promise<ApprovalResponse>;
  /**
   * run_command 实时输出增量（live streaming）。每收到一行 stdout/stderr 推一次。
   * TUI 用 ANSI 原地刷新；Web 用流式追加；console 用 last-N 行滚动。
   * 可选：缺省时静默（仅依赖 onToolResult 的最终输出）。
   */
  onCommandOutput?(chunk: string, isError: boolean, toolSeq?: number): void;
  /**
   * 向用户提问（ask_user 工具）：返回用户选择（选项文本列表/自定义内容），null = 取消。
   * multiple = 是否允许多选（TUI 竖向勾选列表、console readline 序号输入）。
   * 实现方负责 UI——TUI 输入区上方勾选面板、console readline；非交互（管道）返回 null。
   * signal 取消时关闭对应问答并返回 null，恢复输入区及草稿。
   */
  askUser?(question: string, options: string[], multiple?: boolean, signal?: AbortSignal): Promise<AskResult | null>;
  /**
   * 多问题工作流（OpenCode question / Codex request_user_input 对等）：
   * 一次展示 1..N 题（逐题进度、单选/多选/自定义），返回 answers 矩阵；null = 取消。
   */
  askQuestions?(questions: AskQuestion[], signal?: AbortSignal): Promise<AskResult | null>;
  /** 达到最大步数 */
  onMaxSteps(max: number): void;
  /** 交互模式：回显用户输入的消息（TUI 白字灰底气泡；console 直接回显） */
  onUserMessage(text: string, mode?: 'queue' | 'steer'): void;
  /** 交互模式：一轮对话结束（TUI 插入分隔空行；console 补空行；可选 reason: 'completed' | 'aborted'） */
  onTurnEnd(reason?: 'completed' | 'aborted' | string): void;
  /** 交互模式：正在等待用户输入（TUI 更新状态栏；console 无操作） */
  onWaitForInput(): void;
  /** 清空滚动区（/clear 命令；console 无法可靠清屏，无操作） */
  clearScrollback(): void;
  /** 内联显示帮助（/help 命令；TUI 写入滚动区，console 打印帮助文本） */
  showHelp(): void;
  /**
   * Hooks 输出回显（生命周期自动化；TUI 写入对话流 meta 行 / console stderr）。
   * 可选：缺省时 hook 输出静默（仍按决策生效）。
   */
  onHookOutput?(event: HookEventName, lines: string[]): void;
  /**
   * AI 自动审批结果回显（2026-09 补课）：模型审阅器批准/拒绝一次需要审批的操作。
   * TUI/Web 显示信息行；console dim 行。可选：缺省 = 静默（decision 仍生效并记录审计）。
   */
  onAutoReview?(
    req: import('../safety/index.js').ApprovalRequest,
    verdict: { approve: boolean; reason: string }
  ): void;
  /**
   * 后台子代理完成（2026-09 FLT）：TUI/Web 展示元信息行（结果已注入对话上下文）。
   * 可选：缺省 = 静默。
   */
  onBackgroundSubagentDone?(r: {
    id: string;
    name: string;
    status: 'ok' | 'err';
    result: string;
    durationMs: number;
  }): void;
  /**
   * 子代理进度事件（第六节 P1 可视化）：delegate 委托的 start/step/end。
   * TUI 用它更新 delegate 卡片 live 状态（summary = 子代理名/步数，结果到达前
   * 可见进度）；console 打印 dim 进度行。可选：缺省 = 静默（子代理过程不可见）。
   */
  onSubagentEvent?(ev: import('../agent/types.js').SubagentEvent): void;
  /**
   * 恢复历史会话时回放一个已完成的思考块（TUI/console 用；供对话流与消息上下文一致）。
   * text = 思考内容；ms = 思考耗时毫秒（旧会话/缺失时 undefined = 显示无耗时）。
   * 可选：缺省 = 不恢复思考块（仅回放正文）。
   */
  onThinkingRestored?(text: string, ms?: number): void;
}
