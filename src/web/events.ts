/**
 * Web 服务事件协议（SSE 事件名统一在这层声明，server / output 共用）。
 *
 * 客户端（web/app.js）按这些事件名渲染消息流：
 *   ready            —— SSE 刚连上时的初始快照
 *   status           —— 服务器状态快照（模型/权限/运行中…）
 *   session.created  —— 会话创建（{ id, title }）
 *   user.message     —— 用户消息（{ sessionId, text }）
 *   thinking.start   —— 思考块开始（预建，等待 reasoning chunk）
 *   thinking.chunk   —— 思考增量（{ sessionId, text }）
 *   thinking.end     —— 思考结束（{ sessionId }）
 *   tool.start       —— 工具调用开始（{ sessionId, step, name, argsPreview, args }）
 *   tool.result      —— 工具调用完成（{ sessionId, ok, chars, preview, detail }）
 *   answer.chunk     —— 最终回答增量（{ sessionId, text }）
 *   answer.end       —— 最终回答结束
 *   turn.step        —— 本轮第 N 步（{ sessionId, step, maxSteps }）
 *   lap              —— LLM 请求墙钟 / 首 token / 生成耗时（{ sessionId, llmMs, firstTokenMs, genMs }）
 *   toolsLap         —— 该轮工具执行墙钟（{ sessionId, toolsMs }）
 *   usage            —— token 用量（{ sessionId } + TokenUsage 全字段透传，含未来可选扩展）
 *   subagent         —— 子代理进度事件（{ sessionId, ev: SubagentEvent }）
 *   hook.output      —— Hooks 输出回显（{ sessionId, event, lines }）
 *   error            —— 请求失败（{ sessionId, message }）
 *   run.end          —— 一轮运行结束（{ sessionId, reason }）
 *   meta.add         —— 附加元信息行（{ sessionId, text }）
 *   approval.request —— 需要审批（{ sessionId, approvalId, tool, summary, reason }）
 *   approval.resolved—— 审批已处理（{ sessionId, approvalId, allow }）
 *   ask.request      —— 向用户提问（{ sessionId, askId, question, options, multiple }）
 *   ask.resolved     —— 提问已处理（{ sessionId, askId, choices | null }）
 *   title            —— 会话标题已生成（{ sessionId, title }）
 *   clear            —— 清空当前会话视图（{ sessionId }）
 *   workspace.changed—— 工作目录已切换（{ cwd }）
 *   worktrees.updated—— 托管 worktree 列表变更（{ root }）
 *   session.deleted  —— 会话已删除（1.0 P0-2，{ sessionId }）
 */
export type WebEventName =
  | 'pet.changed' // 宠物状态已变化，客户端读取权威 /api/pet 快照
  | 'ready'
  | 'status'
  | 'session.created'
  | 'user.message'
  | 'thinking.start'
  | 'thinking.chunk'
  | 'thinking.end'
  | 'tool.start'
  | 'tool.result'
  | 'tool.output' // run_command 实时输出（{ sessionId, seq, chunk, isError }）
  | 'tool.full' // 完整工具原文，供终端 Ctrl+T 展开（与 tool.result 同 seq）
  | 'trajectory' // EventRecorder 原始事件，保持 exec stream-json 冻结协议
  | 'answer.chunk'
  | 'answer.end'
  | 'citation' // Anthropic 流引用来源登记（{ sessionId, url, title }；早于正文 citation 标记）
  | 'continue.start' // 继续生成：替换最后回答块并预填前缀（{ sessionId, messageIndex, prefix }）
  | 'branch.changed' // 消息版本切换：当前分支路径已重建（{ sessionId }）
  | 'inbox.updated' // 服务端持久队列变更（{ sessionId, items }；双端同步/消费一次）
  | 'stream.progress'
  | 'turn.step'
  | 'lap'
  | 'toolsLap'
  | 'usage'
  | 'subagent'
  | 'subagent.background' // 后台子代理完成（{ sessionId, id, name, status, durationMs, resultPreview }）
  | 'tasks.changed' // 子代理任务中心变更（{ sessionId }）——前端刷新「子代理」面板
  | 'hook.output'
  | 'auto.review' // AI 自动审批结果（{ sessionId, tool, summary, approve, reason }）
  | 'error'
  | 'run.end'
  | 'meta.add'
  | 'approval.request'
  | 'approval.resolved'
  | 'ask.request'
  | 'ask.resolved'
  | 'title'
  | 'clear'
  | 'workspace.changed'
  | 'worktrees.updated' // 托管 worktree 列表变更（{ root }）
  | 'automations.updated' // Automation 创建/变更/执行（{ id?, ran? }）
  | 'notifications.updated' // 服务端通知列表/已读状态变化（{ notifications, id?, reason? }）
  | 'session.workspace' // 会话级 cwd/worktree 绑定变更（{ sessionId, cwd }）
  | 'mcp.gap' // MCP 事件流缺口（truncated：服务器跳过事件；{ server, event, cursor, source }）
  | 'session.deleted';

/** 广播函数：把（事件名, 数据）发给所有已连接客户端 */
export type WebBroadcast = (type: WebEventName, data: Record<string, unknown>, seq?: number) => void;
