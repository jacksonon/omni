/**
 * TUI 本地模式后台自动化调度（OpenCode Automation 本地 watch 对等）：
 * - 每 2s tick automations.json；shell/code 由 automations.ts 内置执行；
 * - prompt action 优先注入当前空闲输入循环（等价用户提交，保留草稿/模态时进入持久待发队列）；
 * - 目标会话非当前会话或 subagent target：写入该会话持久 inbox 侧车（下次打开/服务端唤醒执行）。
 * 共享 Server 模式不启动本地调度（由 Web/共享 Server 调度器统一 tick，避免双发；automations.json 另有跨进程锁）。
 */
import {
  enqueueAutomationPromptToSessionInbox,
  handleMcpAutomationNotification,
  startAutomationScheduler,
  type AutomationExecutor,
  type AutomationRecord,
  type AutomationSchedulerOptions,
} from '../agent/automations.js';
import { createMcpEventPoller } from '../agent/mcp-events.js';
import { createMcpCodeToolInvoker, type McpServerHandle } from '../tools/mcp.js';
import type { AutomationSafetyConfigLike } from '../safety/automation.js';
import type { ApprovalRequest, ApprovalResponse } from '../safety/index.js';

export interface LocalAutomationDeps {
  /** 当前 TUI 会话 id（/new /clear 后动态变化） */
  getCurrentSessionId: () => string | null;
  /** 当前不适宜直接注入（运行中、审批/提问/菜单/草稿等）→ 入待发队列 */
  isBusy: () => boolean;
  /** 把 prompt 放入当前会话待发持久队列 */
  enqueueCurrent: (text: string, record: AutomationRecord) => Promise<void> | void;
  /** 空闲时直接注入当前输入循环；未在等待输入（或无法注入）返回 false */
  injectIdle: (text: string, record: AutomationRecord) => boolean;
  /** 当前 MCP 句柄（提供时启用 MCP Events 扩展轮询；TUI 本地模式） */
  getMcpHandles?: () => McpServerHandle[];
  /** 当前安全配置（code action Safety 闸门） */
  getSafetyConfig?: () => AutomationSafetyConfigLike | null | undefined;
  /** 交互审批回调（TUI 审批卡：一次/本会话记住/拒绝并说明） */
  requestApproval?: (req: ApprovalRequest) => Promise<ApprovalResponse> | ApprovalResponse;
}

export function createLocalAutomationExecutor(deps: LocalAutomationDeps): AutomationExecutor {
  return {
    codeGateConfig: deps.getSafetyConfig ?? (() => undefined),
    ...(deps.requestApproval ? { codeApproval: (req) => deps.requestApproval!(req) } : {}),
    ...(deps.getMcpHandles ? { codeMcpTools: createMcpCodeToolInvoker(deps.getMcpHandles) } : {}),
    prompt: async (action, record) => {
      if (action.to?.subagent) {
        return { outcome: 'failed', output: '本地 TUI 后台调度不支持 subagent target（请使用 Web/共享 Server）' };
      }
      const target = action.to?.session ?? record.sessionId ?? null;
      const current = deps.getCurrentSessionId();
      if (!target || (current !== null && target === current)) {
        if (!deps.isBusy() && deps.injectIdle(action.prompt, record)) {
          return { output: `delivered to TUI session${current ? ` ${current}` : ''}` };
        }
        try {
          await deps.enqueueCurrent(action.prompt, record);
          return { output: 'queued to current TUI session' };
        } catch (err) {
          return { outcome: 'failed', output: `入队失败：${err instanceof Error ? err.message : String(err)}` };
        }
      }
      const ok = await enqueueAutomationPromptToSessionInbox(target, action.prompt, 'queue', 'automation');
      return ok ? { output: `queued to session ${target}` } : { outcome: 'failed', output: `目标会话不存在：${target}` };
    },
  };
}

export interface LocalAutomationSchedulerOptions extends AutomationSchedulerOptions {
  /** MCP 事件流缺口（active/truncated 或 poll truncated；通知中心/toast/时间线提示） */
  onGap?: (info: { server: string; event: string; cursor: string | null; truncated: boolean; initial: boolean; source?: 'poll' | 'push' }) => void;
}

export function createLocalAutomationScheduler(
  deps: LocalAutomationDeps,
  opts: LocalAutomationSchedulerOptions = {}
): {
  tick: () => Promise<AutomationRecord[]>;
  stop: () => void;
  emitMcpNotification: (server: string, method: string, params: Record<string, unknown>) => Promise<AutomationRecord[]>;
} {
  const executor = createLocalAutomationExecutor(deps);
  const scheduler = startAutomationScheduler(executor, {
    intervalMs: 2000,
    ...opts,
  });
  const mcpPoller = deps.getMcpHandles
    ? createMcpEventPoller(deps.getMcpHandles, executor, {
        onRun: opts.onRun,
        ...(opts.onGap ? { onActive: (info) => { if (info.truncated) opts.onGap!(info); } } : {}),
      })
    : null;
  const stopMcpPolling = mcpPoller?.start() ?? (() => {});
  return {
    ...scheduler,
    stop: () => { stopMcpPolling(); scheduler.stop(); },
    emitMcpNotification: async (server, method, params) => {
      const ran = await handleMcpAutomationNotification(server, method, params, executor);
      if (ran.length > 0) opts.onRun?.(ran);
      return ran;
    },
  };
}
