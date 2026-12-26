/**
 * 工具接口定义。
 * 独立成文件：工具实现文件只需从这里 import type，避免与注册表（index.ts）形成循环导入。
 */

/** per-tool 审批模式（MCP server 级 defaultToolsApprovalMode 烘焙到工具上；缺省跟随全局权限档位） */
export type ToolApprovalMode = 'auto' | 'prompt' | 'writes' | 'approve';

/**
 * 工具执行上下文（1.0 P0-6 worktree 隔离引入）：cwd = 本次调用的工作目录。
 * 主循环传 process.cwd()；worktree 子代理传其独立工作树路径——路径解析/命令执行
 * 都落在 worktree 里，与主工作区互不干扰。缺省 undefined = 进程 cwd（兼容旧调用/测试）。
 */
export interface ToolContext {
  cwd?: string;
  /**
   * run_command 实时输出回调（每凑到一行 stdout/stderr 触发一次；live streaming 用）。
   * 缺省 = 走 buffer 模式（与旧实现一致，命令结束后一次性返回）。
   * 仅 run_command 工具会读取，其它工具忽略。
   */
  onCommandOutput?: (line: string, isError: boolean) => void;
  /**
   * 本次调用的工具配对序号（loop 的 onToolStep toolSeq；与卡片精确配对）。
   * delegate 工具读取它并透传进子代理事件（SubagentEvent.seq）——子代理进度
   * 事件据此路由到正确的 delegate 卡片（并行多委托不再互相覆盖）。
   * 缺省 undefined = 非 loop 链路直驱（/orchestrate 等），事件按 id 归集。
   */
  toolSeq?: number;
  /**
   * 子代理实例 id（Team SendMessage 的 from 标识，2026-09 DYN）：主循环缺省
   * undefined（视为 'main'）；runSubagent 执行工具时传自己的 id。
   */
  agentId?: string;
  /**
   * 会话文件路径（多会话运行隔离标识）：Web 并发时空闲容量的后台子代理结果
   * 只注入所属会话；缺省 undefined = 无会话归属（单任务/同归属）。
   */
  sessionPath?: string;
  /** 本次工具调用所属的运行时（Web 多会话克隆需按会话隔离 delegate/子代理）。 */
  runOpts?: import('../agent/types.js').RunOptions;
}

export interface Tool {
  /** 工具名（模型调用时使用，小写下划线命名） */
  name: string;
  /** 给模型看的说明书：什么时候用、怎么用 */
  description: string;
  /** JSON Schema 格式的参数定义 */
  parameters: Record<string, unknown>;
  /** 实际执行逻辑，返回给模型的文本结果 */
  execute(args: Record<string, unknown>, ctx?: ToolContext): Promise<string>;
  /** per-tool 审批模式覆盖（MCP 工具标记；'auto' = 跟随全局 permission 档位） */
  approvalMode?: ToolApprovalMode;
  /** 只读标记（writes 审批模式判定用：true = 非写操作不询问；MCP 工具无法证明只读时视为可写） */
  readOnly?: boolean;
}
