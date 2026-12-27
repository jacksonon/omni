/**
 * Automation 无人值守工具权限闸门（MCP code action 工具桥等）：
 * 复用主循环 Safety（policy 分级 + per-tool approvalMode + 审计），但无人值守时
 * 需要审批的调用默认拒绝并给出说明（不弹出交互 UI），对齐 OpenCode Automation
 * 的 unattended 权限边界：配置 deny/read 仍生效，scoped ask 仍需人工（自动化直接拒绝）。
 */
import { Safety, type ApprovalRequest, type ApprovalResponse, type PermissionTier } from './index.js';
import type { Tool } from '../tools/types.js';

export interface AutomationSafetyConfigLike {
  permission?: string;
  auditLog?: boolean;
  dangerousPatterns?: string[];
}

export function normalizeAutomationPermissionTier(value: unknown): PermissionTier {
  return value === 'full' || value === 'safe' || value === 'ask' || value === 'read' ? value : 'safe';
}

export type AutomationToolGate = (
  tool: Tool,
  args: Record<string, unknown>
) => Promise<{ allow: boolean; reason?: string }>;

/** 构造无人值守安全闸（每次调用按最新配置读取档位/审计/危险规则；
 *  缺省审批一律拒绝并附说明；可选 requestApproval 注入自定义审批上下文（远程/交互/测试） */
export function createAutomationToolGate(
  getConfig: () => AutomationSafetyConfigLike | null | undefined,
  opts: {
    requestApproval?: (req: ApprovalRequest) => Promise<ApprovalResponse> | ApprovalResponse;
    summarize?: (tool: string, args: Record<string, unknown>) => string;
  } = {}
): AutomationToolGate {
  const summarize = opts.summarize ?? ((tool: string, args: Record<string, unknown>) => {
    if (tool === 'run_command' && typeof args.command === 'string') return `$ ${args.command}`;
    return tool;
  });
  return async (tool: Tool, args: Record<string, unknown>) => {
    const cfg = getConfig() ?? {};
    const safety = new Safety({
      tier: normalizeAutomationPermissionTier(cfg.permission),
      audit: cfg.auditLog !== false,
      dangerousPatterns: cfg.dangerousPatterns ?? [],
      summarize: (toolName, toolArgs) => summarize(toolName, toolArgs),
      requestApproval: opts.requestApproval ?? (() => ({
        allow: false,
        feedback: '自动化无人值守运行不进行交互审批（请调整 permission 档位或工具的审批模式）',
      })),
    });
    return safety.gate(tool, args);
  };
}
