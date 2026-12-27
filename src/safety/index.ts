/**
 * 安全护栏（safety/）：工具调用的统一闸门。
 *
 * 职责划分：
 *   · policy.ts —— 纯判定（权限分级 + 危险命令检测），无副作用
 *   · audit.ts  —— 审计日志落盘
 *   · index.ts  —— Safety 门卫：把 policy 判定 + 用户审批回调 + 审计组合成一次调用
 *
 * Agent 主循环（loop.ts）与子代理（subagent.ts）共用同一个 Safety 实例——
 * 子代理的工具调用与主代理同权限、同审批、同审计。
 */
import type { Tool } from '../tools/types.js';
import { withPetInteraction } from '../pet/presence.js';
import { writeAudit } from './audit.js';
import { gateTool, type PermissionTier } from './policy.js';

export type { PermissionTier } from './policy.js';

/** 审批请求（Output 层实现 UI：console readline / TUI 审批卡片） */
export interface ApprovalRequest {
  tool: string;
  /** 人类可读摘要（如 `$ rm -rf /`） */
  summary: string;
  /** 需要审批的原因 */
  reason: string;
}

/**
 * 审批拒绝并附带纠正说明（Codex「No, and tell Codex what to do differently」对等）：
 * 调用方返回对象形式时，Safety 把 feedback 拼进拒绝原因回传模型（tool result 的
 * 「已拦截：…」），模型据此调整方案；boolean 返回值保持兼容。
 */
export interface ApprovalRejection {
  allow: false;
  feedback?: string;
}
/** 允许本次或本会话记住（OpenCode permission once/always、Codex Approved/ApprovedForSession 对等） */
export interface ApprovalAllowance {
  allow: true;
  /** true = 本会话内同工具 + 同摘要自动放行（Codex "Allow for session" / OpenCode "always"） */
  remember?: boolean;
}
export type ApprovalResponse = boolean | ApprovalAllowance | ApprovalRejection;

/** 归一化审批结果：仅 true/allow:true 表示放行（fail-safe，任何异常/对象均视为拒绝）。 */
export function approvalAllowed(res: ApprovalResponse | null | undefined): boolean {
  if (res === true) return true;
  if (typeof res === 'object' && res !== null) return (res as { allow?: unknown }).allow === true;
  return false;
}

/** 提取拒绝时用户给出的纠正说明（无则空串）。 */
export function approvalFeedback(res: ApprovalResponse | null | undefined): string {
  if (!res || typeof res !== 'object') return '';
  const fb = (res as { feedback?: unknown }).feedback;
  return typeof fb === 'string' ? fb.trim() : '';
}

/** 是否请求本会话记住该审批（allow:true + remember:true） */
export function approvalRememberSession(res: ApprovalResponse | null | undefined): boolean {
  if (!res || typeof res !== 'object' || res === null) return false;
  if ((res as { allow?: unknown }).allow !== true) return false;
  return (res as { remember?: unknown }).remember === true;
}

/** 会话记住键：工具 + 精确摘要（与 MiniOutput 的 codex allow-for-session 同口径） */
export function approvalSessionKey(tool: string, summary: string): string {
  return `${tool}::${summary.trim()}`;
}

export interface SafetyOptions {
  /** 权限分级（default full = 直通，兼容无配置调用） */
  tier: PermissionTier;
  /** 是否写审计日志 */
  audit: boolean;
  /** 审批回调（返回 true = 允许执行；对象 = 拒绝并附纠正说明；缺省 = 拒绝，fail-safe） */
  requestApproval?: (req: ApprovalRequest) => Promise<ApprovalResponse> | ApprovalResponse;
  /** 参数人类可读摘要（传 formatToolCall 复用；缺省用工具名） */
  summarize?: (tool: string, args: Record<string, unknown>) => string;
  /** 用户/项目级危险命令扩展正则（config dangerousPatterns；缺省无） */
  dangerousPatterns?: string[];
  /**
   * 写操作 diff 确认（P2）：非空时 write_file 需要审批的场景把变更统计
   * （`+A −B 行` / 新增 N 行）附进审批 reason——审批扩展到「看到要写什么」，
   * 用户据此决定放行/拒绝。由入口层注入（loop 的 UndoStack 快照同源数据）。
   */
  writeDiffSummary?: (tool: string, args: Record<string, unknown>) => string | null;
  /**
   * Hooks 运行器（1.0 P1-1）：配置了 PermissionRequest hook 时在弹审批 UI 前
   * 先问 hook——返回 decision approve/deny 可短路人工审批（规则化自动放行/拒绝）。
   */
  hooks?: import('../hooks/index.js').HookRunner;
  /**
   * AI 自动审批（2026-09 补课，对标 Codex --approve-for-me）：在 hook 之后、人工审批
   * 之前做一次模型审阅。返回 null = 审阅失败 → 回退人工审批（绝不静默拒绝）。
   * 审阅不改变权限/沙箱边界，只决定是否打扰用户。
   */
  autoReview?: (
    req: ApprovalRequest
  ) => Promise<{ approve: boolean; reason: string } | null>;
}

export class Safety {
  constructor(private opts: SafetyOptions) {}

  /**
   * 动态修改权限档位（/permission 命令运行时切换）：主循环每轮按 runOpts.permission
   * 新建实例所以天然生效；这里让共用实例（delegate 子代理的 gate）同步切换。
   */
  setTier(tier: PermissionTier): void {
    this.opts.tier = tier;
  }

  /**
   * 工具调用过闸：判定 → （需要时）审批 → 审计。返回 { allow, reason? }。
   * 拒绝时 reason 说明原因（由 loop 作为工具结果回传模型，触发自我纠错）。
   * write_file 且配置了 writeDiffSummary 时：需要审批的写操作把变更统计附进
   * reason（diff 确认审批 P2——用户在卡片上看到「要写什么、改多少行」再决定）。
   */
  async gate(tool: Tool, args: Record<string, unknown>): Promise<{ allow: boolean; reason?: string }> {
    const summary = this.opts.summarize?.(tool.name, args) ?? tool.name;
    const g = gateTool(this.opts.tier, tool, args, this.opts.dangerousPatterns);
    // 联合类型收窄：GateResult = {allow:true} | {allow:false;reason} | {needApproval:true;reason}
    if ('allow' in g && g.allow) {
      this.record(tool.name, summary, 'allow');
      return { allow: true };
    }
    if ('allow' in g) {
      // 直接拒绝（读模式）
      this.record(tool.name, summary, `deny:${g.reason}`);
      return { allow: false, reason: g.reason };
    }
    // 需要审批：write_file 附变更统计（diff 确认）；其余原样
    let reason = g.reason;
    if (tool.name === 'write_file' && this.opts.writeDiffSummary) {
      const diffLine = this.opts.writeDiffSummary(tool.name, args);
      if (diffLine) reason = `${reason}\n${diffLine}`;
    }
    // PermissionRequest hook（1.0 P1-1）：审批前介入——decision approve/deny 可
    // 短路人工 UI；default / 无 hook / hook 失败 → 走正常审批回调
    if (this.opts.hooks?.has('PermissionRequest')) {
      const pr = await this.opts.hooks.permissionRequest(tool.name, args, reason);
      if (pr.decision === 'approve') {
        this.record(tool.name, summary, 'approved:hook');
        return { allow: true };
      }
      if (pr.decision === 'deny') {
        this.record(tool.name, summary, `deny:${pr.reason ?? 'PermissionRequest hook'}`);
        return { allow: false, reason: pr.reason ?? '已拒绝（PermissionRequest hook）' };
      }
    }
    // AI 自动审批（2026-09 补课）：hook 之后、人工 UI 之前。null = 审阅不可用 → 人工
    if (this.opts.autoReview) {
      const verdict = await this.opts.autoReview({ tool: tool.name, summary, reason });
      if (verdict) {
        if (verdict.approve) {
          this.record(tool.name, summary, `approved:auto${verdict.reason ? `:${verdict.reason}` : ''}`);
          return { allow: true };
        }
        this.record(tool.name, summary, `denied:auto${verdict.reason ? `:${verdict.reason}` : ''}`);
        return { allow: false, reason: `自动审阅拒绝：${verdict.reason || '判定为高风险操作'}` };
      }
    }
    // 需要审批：交给 Output 层的回调（console readline / TUI 审批卡片 / mini 菜单）
    const res = await this.requestApproval({ tool: tool.name, summary, reason });
    const allowed = approvalAllowed(res);
    const feedback = approvalFeedback(res);
    this.record(tool.name, summary, allowed ? 'approved' : feedback ? 'rejected:feedback' : 'rejected');
    if (allowed) return { allow: true };
    return {
      allow: false,
      reason: feedback ? `用户拒绝了该操作，并说明：${feedback}` : '用户拒绝了该操作',
    };
  }

  private async requestApproval(req: ApprovalRequest): Promise<ApprovalResponse> {
    try {
      return await withPetInteraction('approval', () => (this.opts.requestApproval ?? (() => false))(req));
    } catch {
      return false; // 审批流程异常 → fail-safe 拒绝
    }
  }

  private record(tool: string, summary: string, decision: string): void {
    if (!this.opts.audit) return;
    void writeAudit({ tool, summary, decision }); // fire-and-forget
  }
}
