/**
 * Automations（OpenCode Automation 对等，精简落地）：定时/周期性执行 prompt 或 shell 命令。
 *
 * 存储：`$XDG_CONFIG_HOME/omni/automations.json`（按 directory 归属项目；global 文件单实例），
 * 支持 trigger：`at`（绝对/相对时间）、`every`（间隔）、`cron`（5 段本地时间）；
 * action：`prompt`（交给运行平台投递到会话/默认会话）或 `shell`（固定命令在 directory 执行）。
 * 支持 expires、timeout、pause/resume、run now、delete、到期状态 done/expired、失败记录。
 *
 * 调度：`tickAutomations(executor)` 由守护进程（Web/共享 Server）定时调用；TUI/CLI 可手动
 * `/automations run` 或调用 `runAutomationNow`；调度器只对 active 且 nextDueAt <= now 的记录触发。
 */
import { compileCodeAction, scanCodeModeProgram } from './code-mode-scan.js';
import { createAutomationToolGate, type AutomationSafetyConfigLike, type AutomationToolGate } from '../safety/automation.js';
import type { ApprovalRequest, ApprovalResponse } from '../safety/index.js';
import type { Tool } from '../tools/types.js';
import { execFileSync } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { runCodeInIsolatedChild, runCodeInIsolatedChildAsync, type AutomationCodeToolInvoker } from './automation-code-sandbox.js';

export type AutomationStatus = 'active' | 'paused' | 'done';
export type AutomationOutcome = 'fired' | 'late' | 'skipped' | 'disabled' | 'failed' | 'expired';

export interface AutomationTriggerAt { type: 'at'; at: string; tz?: string }
export interface AutomationTriggerEvery { type: 'every'; every: string; tz?: string }
export interface AutomationTriggerCron { type: 'cron'; cron: string; tz?: string }
export interface AutomationTriggerEvent { type: 'event'; server: string; event: string; args?: Record<string, unknown>; tz?: string }
export type AutomationTrigger = AutomationTriggerAt | AutomationTriggerEvery | AutomationTriggerCron | AutomationTriggerEvent;

export interface AutomationTarget { session?: string; subagent?: string; model?: string }
export interface AutomationPromptAction { type: 'prompt'; prompt: string; to?: AutomationTarget }
export interface AutomationShellAction { type: 'shell'; command: string }
export interface AutomationCodeSend { prompt: string; to?: { subagent: string; model?: string } }
export interface AutomationCodeResult { state?: unknown; done?: boolean; send?: AutomationCodeSend }
/** code action 显式权限（对齐 OpenCode Code Mode / Automation 的创建期授权；缺省只读/写 automation 目录） */
export type AutomationCodePermission = 'webfetch' | 'execute';
export const AUTOMATION_CODE_PERMISSIONS: readonly AutomationCodePermission[] = ['webfetch', 'execute'];
export interface AutomationCodeAction {
  type: 'code';
  code: string;
  args?: unknown;
  /** 显式授权：webfetch 允许全局 fetch；execute 允许 tools.run_command（子进程/沙箱内无宿主逃逸） */
  permissions?: AutomationCodePermission[];
}
export type AutomationAction = AutomationPromptAction | AutomationShellAction | AutomationCodeAction;

export interface AutomationEventInput {
  server: string;
  event: string;
  args?: Record<string, unknown>;
  id?: string;
  timestamp?: number;
}

export interface AutomationRecord {
  id: string;
  name: string;
  directory: string;
  sessionId?: string;
  trigger: AutomationTrigger;
  tz: string;
  action: AutomationAction;
  expires?: number;
  timeoutMs?: number;
  status: AutomationStatus;
  nextDueAt?: number;
  runCount: number;
  lastRunAt?: number;
  lastOutcome?: AutomationOutcome;
  lastOutput?: string;
  state?: unknown;
  /** 最近一次匹配的事件 id（event 触发幂等跳过重复事件） */
  lastEventId?: string;
  createdAt: number;
  updatedAt: number;
}

export interface AutomationRequest {
  name: string;
  trigger: AutomationTrigger;
  action: AutomationAction;
  directory?: string;
  sessionId?: string;
  expires?: string;
  timeout?: string;
  state?: unknown;
}

export interface AutomationActionResult {
  output?: string;
  outcome?: AutomationOutcome;
  state?: unknown;
  done?: boolean;
  send?: AutomationCodeSend;
}

export interface AutomationExecutor {
  /** prompt action：投递到会话/默认会话；返回 output/outcome（缺省 outcome=fired） */
  prompt?: (
    action: AutomationPromptAction,
    record: AutomationRecord,
    event?: AutomationEventInput
  ) => Promise<AutomationActionResult | void> | AutomationActionResult | void;
  /** shell action：缺省使用内置 shell 执行（execFileSync） */
  shell?: (
    action: AutomationShellAction,
    record: AutomationRecord
  ) => Promise<AutomationActionResult | void> | AutomationActionResult | void;
  /** code action：缺省使用内置 vm 沙箱执行（无 model/fetch/require/process） */
  code?: (
    action: AutomationCodeAction,
    record: AutomationRecord,
    event?: AutomationEventInput
  ) => Promise<AutomationActionResult | void> | AutomationActionResult | void;
  /** code action 的 MCP 工具调用桥（显式白名单：仅传入的已发现 MCP 工具可被 code action 调用） */
  codeMcpTools?: AutomationCodeToolInvoker;
  /** code action 工具固定 Safety 闸门（测试/自定义；缺省按 codeGateConfig + codeApproval 构造） */
  codeToolGate?: AutomationToolGate;
  /** code action 安全配置读取（permission/auditLog/dangerousPatterns；Web/TUI/daemon 动态读取） */
  codeGateConfig?: () => AutomationSafetyConfigLike | null | undefined;
  /** code action 审批回调覆盖（传 record 供选择会话/审批上下文；未提供且需审批时拒绝） */
  codeApproval?: (req: ApprovalRequest, record?: AutomationRecord) => Promise<ApprovalResponse> | ApprovalResponse;
}

export interface AutomationOptions {
  file?: string;
  now?: number;
  /** 创建/更新时允许授权的 MCP 工具名（缺省只允许内置 5 个文件工具） */
  allowedMcpTools?: readonly string[];
}

export function automationsFile(): string {
  const configHome = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
  return path.join(configHome, 'omni', 'automations.json');
}

function automationFilePath(opts?: AutomationOptions): string {
  return opts?.file ?? automationsFile();
}

function readAutomations(file: string): AutomationRecord[] {
  if (!existsSync(file)) return [];
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8')) as { automations?: unknown };
    if (!raw || !Array.isArray(raw.automations)) return [];
    return raw.automations.filter((item): item is AutomationRecord =>
      !!item && typeof item === 'object' && typeof (item as AutomationRecord).id === 'string'
    );
  } catch {
    return [];
  }
}

function writeAutomations(file: string, records: AutomationRecord[]): void {
  mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now().toString(36)}.tmp`;
  writeFileSync(tmp, JSON.stringify({ version: 1, automations: records }, null, 2) + '\n', 'utf8');
  renameSync(tmp, file);
}

/** 解析时长："90 seconds" / "5 minutes" / "2 hours" / "30s" / "5m" / "1h" / "1d" */
export function parseDurationMs(value: string): number | null {
  const m = /^\s*(\d+(?:\.\d+)?)\s*(ms|milliseconds?|s|secs?|seconds?|m|mins?|minutes?|h|hrs?|hours?|d|days?)\s*$/i.exec(String(value ?? ''));
  if (!m) return null;
  const n = Number(m[1]);
  if (!Number.isFinite(n) || n <= 0) return null;
  const unit = m[2]!.toLowerCase();
  let factor = 1000;
  if (unit === 'ms' || unit.startsWith('millisecond')) factor = 1;
  else if (unit.startsWith('m') && !unit.startsWith('ms')) factor = 60_000;
  else if (unit.startsWith('h')) factor = 3_600_000;
  else if (unit.startsWith('d')) factor = 86_400_000;
  return Math.round(n * factor);
}

/** 校验 IANA 时区名（不传/空 = 本地时区） */
export function isValidTimeZone(tz: string | undefined): boolean {
  if (!tz) return true;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

const zonedFormatters = new Map<string, Intl.DateTimeFormat>();
function zonedFormatter(tz: string): Intl.DateTimeFormat {
  let fmt = zonedFormatters.get(tz);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      weekday: 'short',
    });
    zonedFormatters.set(tz, fmt);
  }
  return fmt;
}

function zonedParts(ms: number, tz: string): { year: number; month: number; day: number; hour: number; minute: number; second: number } {
  const map: Record<string, string> = {};
  for (const part of zonedFormatter(tz).formatToParts(new Date(ms))) {
    if (part.type !== 'literal') map[part.type] = part.value;
  }
  return {
    year: Number(map.year),
    month: Number(map.month),
    day: Number(map.day),
    hour: Number(map.hour) % 24,
    minute: Number(map.minute),
    second: Number(map.second),
  };
}

/** 把 IANA 时区的墙钟时间换算为 UTC 毫秒；DST 跳过的无效墙钟返回 null */
function zonedWallToMs(
  year: number, month: number, day: number,
  hour: number, minute: number, second: number,
  tz: string
): number | null {
  if (!isValidTimeZone(tz)) return null;
  const target = Date.UTC(year, month - 1, day, hour, minute, second);
  const partsOf = (ms: number) => zonedParts(ms, tz);
  const offsetAt = (ms: number) => {
    const p = partsOf(ms);
    return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - ms;
  };
  let guess = target - offsetAt(target);
  const nextOffset = offsetAt(guess);
  guess = target - nextOffset;
  const p = partsOf(guess);
  if (p.year !== year || p.month !== month || p.day !== day || p.hour !== hour || p.minute !== minute || p.second !== second) {
    const finalOffset = offsetAt(guess);
    const alt = target - finalOffset;
    const ap = partsOf(alt);
    if (ap.year === year && ap.month === month && ap.day === day && ap.hour === hour && ap.minute === minute && ap.second === second) return alt;
    return null;
  }
  return guess;
}

/** 解析时间："in 10 minutes"、带偏移 RFC3339、指定时区墙钟 YYYY-MM-DD[T ]HH:mm[:ss]（缺省本地时区）、Date.parse 兜底 */
export function parseWhenMs(value: string, now = Date.now(), tz?: string): number | null {
  const text = String(value ?? '').trim();
  if (!text) return null;
  const rel = /^in\s+(.+)$/i.exec(text);
  if (rel) {
    const ms = parseDurationMs(rel[1]!);
    return ms === null ? null : now + ms;
  }
  const wall = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?$/.exec(text);
  if (wall) {
    const y = Number(wall[1]), mo = Number(wall[2]), d = Number(wall[3]);
    const h = Number(wall[4]), mi = Number(wall[5]), sec = Number(wall[6] ?? 0);
    if (tz) return zonedWallToMs(y, mo, d, h, mi, sec, tz);
    const dt = new Date(y, mo - 1, d, h, mi, sec, 0);
    const t = dt.getTime();
    return Number.isFinite(t) ? t : null;
  }
  const parsed = Date.parse(text);
  return Number.isFinite(parsed) ? parsed : null;
}

function parseCronField(field: string, min: number, max: number): Set<number> | null {
  const out = new Set<number>();
  for (const part of field.split(',')) {
    const piece = part.trim();
    if (!piece) return null;
    const [base, stepRaw] = piece.split('/');
    const step = stepRaw === undefined ? 1 : Number(stepRaw);
    if (!Number.isInteger(step) || step <= 0) return null;
    let start: number;
    let end: number;
    if (base === '*') {
      start = min;
      end = max;
    } else if (base.includes('-')) {
      const [a, b] = base.split('-').map(Number);
      if (!Number.isInteger(a) || !Number.isInteger(b)) return null;
      start = a;
      end = b;
    } else {
      const n = Number(base);
      if (!Number.isInteger(n)) return null;
      start = n;
      end = stepRaw === undefined ? n : max;
    }
    if (start < min || end > max || start > end) return null;
    for (let v = start; v <= end; v += step) out.add(v);
  }
  return out;
}

interface ParsedCron { minute: Set<number>; hour: Set<number>; dom: Set<number>; month: Set<number>; dow: Set<number>; domAny: boolean; dowAny: boolean }

function parseCron(expr: string): ParsedCron | null {
  const fields = String(expr ?? '').trim().split(/\s+/);
  if (fields.length !== 5) return null;
  const minute = parseCronField(fields[0]!, 0, 59);
  const hour = parseCronField(fields[1]!, 0, 23);
  const dom = parseCronField(fields[2]!, 1, 31);
  const month = parseCronField(fields[3]!, 1, 12);
  const dowRaw = fields[4]!;
  // 支持 7 作为周日：映射到 0
  const dow = new Set<number>();
  const parsedDow = parseCronField(dowRaw.replace(/\b7\b/g, '0'), 0, 6);
  if (!minute || !hour || !dom || !month || !parsedDow) return null;
  for (const d of parsedDow) dow.add(d);
  return { minute, hour, dom, month, dow, domAny: fields[2] === '*', dowAny: dowRaw === '*' };
}

function cronDayMatches(cron: ParsedCron, dom: number, dow: number): boolean {
  const domOk = cron.dom.has(dom);
  const dowOk = cron.dow.has(dow);
  return !cron.domAny && !cron.dowAny ? (domOk || dowOk) : (domOk && dowOk);
}

function nextCronMsLocal(cron: ParsedCron, fromMs: number): number | null {
  const d = new Date(fromMs);
  d.setSeconds(0, 0);
  d.setMinutes(d.getMinutes() + 1);
  const limit = fromMs + 370 * 86_400_000;
  for (;;) {
    const t = d.getTime();
    if (t > limit) return null;
    const month = d.getMonth() + 1;
    if (cron.month.has(month) && cronDayMatches(cron, d.getDate(), d.getDay())) {
      if (cron.hour.has(d.getHours())) {
        if (cron.minute.has(d.getMinutes())) return t;
        d.setMinutes(d.getMinutes() + 1);
        continue;
      }
      d.setHours(d.getHours() + 1, 0, 0, 0);
      continue;
    }
    d.setDate(d.getDate() + 1);
    d.setHours(0, 0, 0, 0);
  }
}

/** 计算 cron 下一次触发时间（默认本地时区；传入 IANA tz 时按该时区墙钟计算；最多向后搜索 370 天） */
export function nextCronMs(expr: string, fromMs: number, tz?: string): number | null {
  const cron = parseCron(expr);
  if (!cron) return null;
  if (!tz) return nextCronMsLocal(cron, fromMs);
  if (!isValidTimeZone(tz)) return null;
  const start = zonedParts(fromMs, tz);
  // 用 UTC Date 承载目标时区的墙钟日历，避免宿主机时区干扰
  const wall = new Date(Date.UTC(start.year, start.month - 1, start.day, start.hour, start.minute + 1, 0, 0));
  const limit = wall.getTime() + 370 * 86_400_000;
  while (wall.getTime() <= limit) {
    const month = wall.getUTCMonth() + 1;
    const dom = wall.getUTCDate();
    const dow = wall.getUTCDay();
    if (cron.month.has(month) && cronDayMatches(cron, dom, dow)) {
      const hour = wall.getUTCHours();
      if (cron.hour.has(hour)) {
        const minute = wall.getUTCMinutes();
        if (cron.minute.has(minute)) {
          const ts = zonedWallToMs(wall.getUTCFullYear(), month, dom, hour, minute, 0, tz);
          if (ts !== null && ts > fromMs) return ts;
        }
        wall.setUTCMinutes(wall.getUTCMinutes() + 1);
        continue;
      }
      wall.setUTCHours(wall.getUTCHours() + 1, 0, 0, 0);
      continue;
    }
    wall.setUTCDate(wall.getUTCDate() + 1);
    wall.setUTCHours(0, 0, 0, 0);
  }
  return null;
}

export function validateTrigger(trigger: AutomationTrigger, now = Date.now()): string | null {
  if (!trigger || typeof trigger !== 'object') return '缺少 trigger';
  if (trigger.tz && !isValidTimeZone(trigger.tz)) return `无效的时区：${trigger.tz}`;
  if (trigger.type === 'at') {
    const ms = parseWhenMs(trigger.at, now, trigger.tz);
    return ms === null ? `无效的 at 时间：${trigger.at}` : null;
  }
  if (trigger.type === 'every') {
    const ms = parseDurationMs(trigger.every);
    return ms === null ? `无效的 every 时长：${trigger.every}` : null;
  }
  if (trigger.type === 'cron') {
    return parseCron(trigger.cron) ? null : `无效的 cron 表达式：${trigger.cron}`;
  }
  if (trigger.type === 'event') {
    if (typeof trigger.server !== 'string' || !trigger.server.trim()) return 'event trigger 需要非空 server';
    if (typeof trigger.event !== 'string' || !trigger.event.trim()) return 'event trigger 需要非空 event';
    if (trigger.args !== undefined && (!trigger.args || typeof trigger.args !== 'object' || Array.isArray(trigger.args))) return 'event trigger args 必须为对象';
    return null;
  }
  return `未知 trigger 类型：${(trigger as { type?: string }).type ?? '?'}`;
}

/** 下一次到期时间：at=指定时刻；every=基准+间隔；cron=下一 cron 时刻 */
export function computeNextDue(trigger: AutomationTrigger, now: number, base?: number): number | undefined {
  if (trigger.type === 'at') {
    const ms = parseWhenMs(trigger.at, now, trigger.tz);
    return ms === null ? undefined : ms;
  }
  if (trigger.type === 'every') {
    const ms = parseDurationMs(trigger.every);
    if (ms === null) return undefined;
    return (base ?? now) + ms;
  }
  if (trigger.type === 'cron') {
    const next = nextCronMs(trigger.cron, base ?? now, trigger.tz);
    return next === null ? undefined : next;
  }
  return undefined;
}

/** Automation code action 文件类内置工具（限定在 automation.directory 内；创建时 AST 静态扫描授权） */
export const AUTOMATION_CODE_FILE_TOOL_NAMES = ['read_file', 'list_directory', 'search_code', 'write_file', 'edit_file'] as const;
/** 全部内置工具（run_command 需 action.permissions 显式包含 execute） */
export const AUTOMATION_CODE_TOOL_NAMES = [...AUTOMATION_CODE_FILE_TOOL_NAMES, 'run_command'] as const;
export type AutomationCodeToolName = (typeof AUTOMATION_CODE_TOOL_NAMES)[number];

/**
 * 静态扫描 code action 的 `tools.<path>(...)` 调用并授权（OpenCode Code Mode scan.ts 对等）：
 * - acorn 完整 JS AST + 作用域分析（支持点链/静态字符串下标、模板表达式、注释/字符串/正则内工具名不误判）；
 * - 仅允许静态调用（动态下标、可选链、`.call/.apply/.bind`、别名或传递 tools 对象拒绝）；
 * - 局部遮蔽的 tools 绑定忽略（函数参数/块级/循环/switch/static block）；
 * - 禁止 fetch / Bun 全局（Omni automation 无网络/运行时能力）；
 * - 禁止 import/require 加载 tools 与动态模块名；
 * - 解析结果缓存 16 条（只缓存静态扫描，不缓存权限决策）。
 */
/** MCP 工具名（server 前缀 + _ + tool，如 mockmcp_ping / slack_read_thread） */
export function isMcpCodeToolName(name: string): boolean {
  return /^[a-z][a-z0-9_]*_[a-z0-9_.-]+$/i.test(name) && name.length <= 128;
}

export function scanCodeToolPaths(
  code: string,
  opts: { allowedMcpTools?: readonly string[]; allowMcpPattern?: boolean; permissions?: readonly string[] } = {}
): { tools: string[]; error?: string; usesFetch?: boolean } {
  const permissions = new Set(opts.permissions ?? []);
  const scanned = scanCodeModeProgram(String(code ?? ''), { globals: ['fetch', 'Bun'] });
  if (scanned.error) return { tools: [], error: scanned.error };
  const usesFetch = scanned.globals.has('fetch');
  if (usesFetch && !permissions.has('webfetch')) {
    return { tools: [], error: 'code action 禁止使用 fetch（需在 action.permissions 中声明 "webfetch"）' };
  }
  if (scanned.globals.has('Bun')) {
    return { tools: [], error: 'code action 禁止使用 Bun 全局' };
  }
  const allowedMcp = new Set((opts.allowedMcpTools ?? []).filter(isMcpCodeToolName));
  const tools: string[] = [];
  for (const path of scanned.tools) {
    const builtin = (AUTOMATION_CODE_TOOL_NAMES as readonly string[]).includes(path);
    if (path === 'run_command' && !permissions.has('execute')) {
      return { tools: [], error: '工具 tools.run_command 需要 action.permissions 包含 "execute"' };
    }
    const mcpAllowed = opts.allowMcpPattern === true ? isMcpCodeToolName(path) : allowedMcp.has(path);
    if (!builtin && !mcpAllowed) {
      return { tools: [], error: `未知 code action 工具：tools.${path}（可用：${AUTOMATION_CODE_TOOL_NAMES.join('/')} 或已发现 MCP 工具）` };
    }
    tools.push(path);
  }
  return { tools, ...(usesFetch ? { usesFetch: true } : {}) };
}

function validateAction(action: AutomationAction, allowedMcpTools?: readonly string[]): string | null {
  if (!action || typeof action !== 'object') return '缺少 action';
  if (action.type === 'prompt') {
    return typeof action.prompt === 'string' && action.prompt.trim() ? null : 'prompt action 需要非空 prompt';
  }
  if (action.type === 'shell') {
    return typeof action.command === 'string' && action.command.trim() ? null : 'shell action 需要非空 command';
  }
  if (action.type === 'code') {
    if (typeof action.code !== 'string' || !action.code.trim()) return 'code action 需要非空 code';
    if (action.code.length > 32 * 1024) return 'code action 超过 32KB 上限';
    const permissions = action.permissions ?? [];
    for (const p of permissions) {
      if (!(AUTOMATION_CODE_PERMISSIONS as readonly string[]).includes(p)) {
        return `未知 code action 权限：${p}（可用：${AUTOMATION_CODE_PERMISSIONS.join('/')}）`;
      }
    }
    const compiled = compileCodeAction(action.code);
    if (!compiled.ok || compiled.code === undefined) return compiled.error ?? 'code action 语法错误';
    const scan = scanCodeToolPaths(action.code, {
      ...(allowedMcpTools ? { allowedMcpTools } : {}),
      permissions,
    });
    if (scan.error) return scan.error;
    try {
      new vm.Script(`(async function(input, tools){\n"use strict";\n${compiled.code}\n})`, { filename: 'omni-automation-validate.js' });
    } catch (err) {
      return `code action 语法错误：${err instanceof Error ? err.message : String(err)}`;
    }
    return null;
  }
  return `未知 action 类型：${(action as { type?: string }).type ?? '?'}`;
}

function normalizeTrigger(raw: unknown): AutomationTrigger | null {
  if (!raw || typeof raw !== 'object') return null;
  const t = raw as Record<string, unknown>;
  if (t.type === 'at' && typeof t.at === 'string') return { type: 'at', at: t.at, ...(typeof t.tz === 'string' ? { tz: t.tz } : {}) };
  if (t.type === 'every' && typeof t.every === 'string') return { type: 'every', every: t.every, ...(typeof t.tz === 'string' ? { tz: t.tz } : {}) };
  if (t.type === 'cron' && typeof t.cron === 'string') return { type: 'cron', cron: t.cron, ...(typeof t.tz === 'string' ? { tz: t.tz } : {}) };
  if (t.type === 'event' && typeof t.server === 'string' && typeof t.event === 'string') {
    return {
      type: 'event', server: t.server.trim(), event: t.event.trim(),
      ...(t.args && typeof t.args === 'object' && !Array.isArray(t.args) ? { args: t.args as Record<string, unknown> } : {}),
      ...(typeof t.tz === 'string' ? { tz: t.tz } : {}),
    };
  }
  return null;
}

function normalizeAction(raw: unknown): AutomationAction | null {
  if (!raw || typeof raw !== 'object') return null;
  const a = raw as Record<string, unknown>;
  if (a.type === 'prompt' && typeof a.prompt === 'string') {
    const toRaw = a.to && typeof a.to === 'object' && !Array.isArray(a.to) ? a.to as Record<string, unknown> : undefined;
    const to = toRaw ? {
      ...(typeof toRaw.session === 'string' ? { session: toRaw.session } : {}),
      ...(typeof toRaw.subagent === 'string' ? { subagent: toRaw.subagent } : {}),
      ...(typeof toRaw.model === 'string' ? { model: toRaw.model } : {}),
    } : undefined;
    return { type: 'prompt', prompt: a.prompt, ...(to && Object.keys(to).length > 0 ? { to } : {}) };
  }
  if (a.type === 'shell' && typeof a.command === 'string') return { type: 'shell', command: a.command };
  if (a.type === 'code' && typeof a.code === 'string') {
    let permissions: AutomationCodePermission[] | undefined;
    if (a.permissions !== undefined) {
      if (!Array.isArray(a.permissions) || a.permissions.some((p) => typeof p !== 'string')) return null;
      const unique = [...new Set(a.permissions as string[])];
      permissions = unique as AutomationCodePermission[];
    }
    return {
      type: 'code',
      code: a.code,
      ...(a.args !== undefined ? { args: a.args } : {}),
      ...(permissions && permissions.length > 0 ? { permissions } : {}),
    };
  }
  return null;
}

export function listAutomations(directory?: string, opts: AutomationOptions = {}): AutomationRecord[] {
  const records = readAutomations(automationFilePath(opts));
  const filter = directory ? path.resolve(directory) : null;
  const out = filter
    ? records.filter((r) => path.resolve(r.directory) === filter)
    : records;
  return out.sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
}

export function getAutomation(ref: string, opts: AutomationOptions = {}): AutomationRecord | undefined {
  const records = readAutomations(automationFilePath(opts));
  const needle = String(ref ?? '').trim();
  if (!needle) return undefined;
  return records.find((r) => r.id === needle)
    ?? records.find((r) => r.name === needle && r.status !== 'done')
    ?? records.find((r) => r.name === needle);
}

export function createAutomation(req: AutomationRequest, opts: AutomationOptions = {}): AutomationRecord {
  const now = opts.now ?? Date.now();
  const name = String(req.name ?? '').trim();
  if (!name) throw new Error('自动化名称不能为空');
  const rawTrigger = normalizeTrigger(req.trigger);
  if (!rawTrigger) throw new Error('缺少合法 trigger（at/every/cron/event）');
  const tz = rawTrigger.tz || Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  const trigger = { ...rawTrigger, tz } as AutomationTrigger;
  const triggerErr = validateTrigger(trigger, now);
  if (triggerErr) throw new Error(triggerErr);
  const action = normalizeAction(req.action);
  if (!action) throw new Error('缺少合法 action（prompt/shell/code）');
  const actionErr = validateAction(action, opts.allowedMcpTools);
  if (actionErr) throw new Error(actionErr);
  let expires: number | undefined;
  if (req.expires) {
    const ms = parseWhenMs(req.expires, now);
    if (ms === null) throw new Error(`无效的 expires：${req.expires}`);
    expires = ms;
  }
  let timeoutMs: number | undefined;
  if (req.timeout) {
    const ms = parseDurationMs(req.timeout);
    if (ms === null) throw new Error(`无效的 timeout：${req.timeout}`);
    timeoutMs = ms;
  }
  const directory = path.resolve(req.directory || process.cwd());
  const id = `aut_${now.toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  const record: AutomationRecord = {
    id,
    name,
    directory,
    ...(req.sessionId ? { sessionId: req.sessionId } : {}),
    trigger,
    tz,
    action,
    ...(expires !== undefined ? { expires } : {}),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    status: 'active',
    nextDueAt: computeNextDue(trigger, now),
    runCount: 0,
    ...(req.state !== undefined ? { state: req.state } : {}),
    createdAt: now,
    updatedAt: now,
  };
  const file = automationFilePath(opts);
  return withSyncAutomationLock(file, () => {
    const records = readAutomations(file);
    records.push(record);
    writeAutomations(file, records);
    return record;
  });
}

export function updateAutomation(
  ref: string,
  patch: Partial<Pick<AutomationRecord, 'name' | 'trigger' | 'action' | 'expires' | 'timeoutMs' | 'state'>>,
  opts: AutomationOptions = {}
): AutomationRecord {
  const now = opts.now ?? Date.now();
  const file = automationFilePath(opts);
  return withSyncAutomationLock(file, () => {
  const records = readAutomations(file);
  const rec = records.find((r) => r.id === ref) ?? records.find((r) => r.name === ref);
  if (!rec) throw new Error(`找不到自动化：${ref}`);
  if (patch.name !== undefined) {
    if (!String(patch.name).trim()) throw new Error('自动化名称不能为空');
    rec.name = String(patch.name).trim();
  }
  if (patch.trigger !== undefined) {
    const rawTrigger = normalizeTrigger(patch.trigger);
    if (!rawTrigger) throw new Error('无效 trigger');
    const trigger = { ...rawTrigger, tz: rawTrigger.tz || rec.tz } as AutomationTrigger;
    const err = validateTrigger(trigger, now);
    if (err) throw new Error(err);
    rec.trigger = trigger;
    rec.tz = trigger.tz || rec.tz;
    if (rec.status === 'active') rec.nextDueAt = computeNextDue(trigger, now);
  }
  if (patch.action !== undefined) {
    const action = normalizeAction(patch.action);
    if (!action) throw new Error('无效 action');
    const err = validateAction(action, opts.allowedMcpTools);
    if (err) throw new Error(err);
    rec.action = action;
  }
  if (patch.expires !== undefined) rec.expires = patch.expires;
  if (patch.timeoutMs !== undefined) rec.timeoutMs = patch.timeoutMs;
  if (patch.state !== undefined) rec.state = patch.state;
  rec.updatedAt = now;
  writeAutomations(file, records);
  return rec;
  });
}

export function pauseAutomation(ref: string, opts: AutomationOptions = {}): AutomationRecord {
  const now = opts.now ?? Date.now();
  const file = automationFilePath(opts);
  return withSyncAutomationLock(file, () => {
    const records = readAutomations(file);
    const rec = records.find((r) => r.id === ref) ?? records.find((r) => r.name === ref);
    if (!rec) throw new Error(`找不到自动化：${ref}`);
    if (rec.status === 'active') {
      rec.status = 'paused';
      rec.updatedAt = now;
      writeAutomations(file, records);
    }
    return rec;
  });
}

export function resumeAutomation(ref: string, opts: AutomationOptions = {}): AutomationRecord {
  const now = opts.now ?? Date.now();
  const file = automationFilePath(opts);
  return withSyncAutomationLock(file, () => {
    const records = readAutomations(file);
    const rec = records.find((r) => r.id === ref) ?? records.find((r) => r.name === ref);
    if (!rec) throw new Error(`找不到自动化：${ref}`);
    if (rec.status === 'paused' || rec.status === 'done') {
      rec.status = 'active';
      rec.nextDueAt = computeNextDue(rec.trigger, now);
      rec.updatedAt = now;
      writeAutomations(file, records);
    }
    return rec;
  });
}

export function deleteAutomation(ref: string, opts: AutomationOptions = {}): boolean {
  const file = automationFilePath(opts);
  return withSyncAutomationLock(file, () => {
    const records = readAutomations(file);
    const idx = records.findIndex((r) => r.id === ref) ?? -1;
    const i = idx >= 0 ? idx : records.findIndex((r) => r.name === ref);
    if (i < 0) return false;
    records.splice(i, 1);
    writeAutomations(file, records);
    return true;
  });
}

function truncateOutput(text: string, max = 4000): string {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

/** 内置 shell action 执行：在 record.directory 运行 shell -c，输出/错误截断保存 */
export function runShellAutomationAction(
  action: AutomationShellAction,
  record: Pick<AutomationRecord, 'directory' | 'timeoutMs'>
): { output: string; outcome: AutomationOutcome } {
  const isWin = process.platform === 'win32';
  const shell = isWin ? (process.env.ComSpec || 'cmd') : (process.env.SHELL || '/bin/sh');
  const args = isWin ? ['/d', '/s', '/c', action.command] : ['-c', action.command];
  try {
    const stdout = execFileSync(shell, args, {
      cwd: existsSync(record.directory) ? record.directory : process.cwd(),
      encoding: 'utf8',
      timeout: record.timeoutMs ?? 60_000,
      stdio: ['ignore', 'pipe', 'pipe'],
      maxBuffer: 1024 * 1024,
    });
    return { output: truncateOutput(String(stdout).trim()), outcome: 'fired' };
  } catch (err) {
    const e = err as { stdout?: unknown; stderr?: unknown; message?: string; status?: number; signal?: string };
    const out = [e.stdout, e.stderr, e.message].filter(Boolean).map(String).join('\n').trim();
    const suffix = e.signal ? ` (signal ${e.signal})` : e.status ? ` (exit ${e.status})` : '';
    return { output: truncateOutput(`${out || 'shell action failed'}${suffix}`), outcome: 'failed' };
  }
}

function normalizeAutomationState(value: unknown): unknown {
  let text: string;
  try {
    text = JSON.stringify(value);
  } catch {
    throw new Error('code state 不是合法 JSON');
  }
  if (text === undefined) throw new Error('code state 不是合法 JSON');
  if (text.length > 64 * 1024) throw new Error('code state 超过 64KB 上限');
  return JSON.parse(text);
}

function normalizeCodeResult(value: unknown): AutomationCodeResult {
  if (value === null || value === undefined) return {};
  if (typeof value !== 'object' || Array.isArray(value)) throw new Error('code action 必须返回对象或空值');
  const obj = value as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (!['state', 'done', 'send'].includes(key)) throw new Error(`code action 返回未知字段：${key}`);
  }
  const out: AutomationCodeResult = {};
  if (obj.state !== undefined) out.state = normalizeAutomationState(obj.state);
  if (obj.done !== undefined) {
    if (typeof obj.done !== 'boolean') throw new Error('code done 必须为 boolean');
    out.done = obj.done;
  }
  if (obj.send !== undefined) {
    if (!obj.send || typeof obj.send !== 'object' || Array.isArray(obj.send)) throw new Error('code send 必须为对象');
    const sendRaw = obj.send as Record<string, unknown>;
    for (const key of Object.keys(sendRaw)) {
      if (!['prompt', 'to'].includes(key)) throw new Error(`code send 未知字段：${key}`);
    }
    if (typeof sendRaw.prompt !== 'string' || !sendRaw.prompt.trim()) throw new Error('code send.prompt 必须为非空字符串');
    let to: AutomationCodeSend['to'];
    if (sendRaw.to !== undefined) {
      if (!sendRaw.to || typeof sendRaw.to !== 'object' || Array.isArray(sendRaw.to)) throw new Error('code send.to 必须为对象');
      const toRaw = sendRaw.to as Record<string, unknown>;
      for (const key of Object.keys(toRaw)) {
        if (!['subagent', 'model'].includes(key)) throw new Error(`code send.to 未知字段：${key}`);
      }
      if (typeof toRaw.subagent !== 'string' || !toRaw.subagent.trim()) throw new Error('code send.to.subagent 必须为非空字符串');
      const model = typeof toRaw.model === 'string' && toRaw.model.trim() ? toRaw.model.trim() : undefined;
      if (model && !/^[^/#]+\/[^#]+(?:#[^#]+)?$/.test(model)) {
        throw new Error('code send.to.model 须为 provider/model 或 provider/model#variant');
      }
      to = { subagent: toRaw.subagent.trim(), ...(model ? { model } : {}) };
    }
    out.send = { prompt: sendRaw.prompt, ...(to ? { to } : {}) };
  }
  return out;
}

function formatCodeLogPart(part: unknown): string {
  if (typeof part === 'string') return part;
  if (part instanceof Error) return part.message;
  try {
    const json = JSON.stringify(part);
    if (json !== undefined) return json;
  } catch { /* fallthrough */ }
  return String(part);
}

function resolveAutomationToolPath(root: string, raw: unknown): string {
  const rel = typeof raw === 'string' && raw.trim() ? raw.trim() : '.';
  const resolved = path.resolve(root, rel);
  if (resolved !== root && !resolved.startsWith(root + path.sep)) {
    throw new Error(`路径超出 automation 目录：${rel}`);
  }
  // 防符号链接逃逸：存在时以 realpath 校验仍在根目录内
  if (existsSync(resolved)) {
    const real = realpathSync(resolved);
    const realRoot = realpathSync(root);
    if (real !== realRoot && !real.startsWith(realRoot + path.sep)) {
      throw new Error(`路径超出 automation 目录：${rel}`);
    }
  }
  return resolved;
}

/** run_command 宿主执行（仅在 action.permissions 含 execute 且经静态扫描授权后调用；cwd 固定 automation.directory） */
function runCommandHost(args: Record<string, unknown>, rootDir: string, timeoutMs = 5000): string {
  const command = typeof args.command === 'string' ? args.command.trim() : '';
  if (!command) return '错误：run_command 需要 command';
  const isWin = process.platform === 'win32';
  const shell = isWin ? (process.env.ComSpec || 'cmd') : (process.env.SHELL || '/bin/sh');
  const shellArgs = isWin ? ['/d', '/s', '/c', command] : ['-c', command];
  try {
    const stdout = execFileSync(shell, shellArgs, {
      cwd: rootDir,
      encoding: 'utf8',
      timeout: Math.max(50, Math.min(timeoutMs, 60_000)),
      stdio: ['ignore', 'pipe', 'pipe'],
      maxBuffer: 1024 * 1024,
    });
    const text = String(stdout).trim();
    return truncateOutput(text || '(无输出)');
  } catch (err) {
    const e = err as { stdout?: unknown; stderr?: unknown; message?: string; status?: number; signal?: string };
    const out = [e.stdout, e.stderr, e.message].filter(Boolean).map(String).join('\n').trim();
    const suffix = e.signal ? ` (signal ${e.signal})` : e.status ? ` (exit ${e.status})` : '';
    return truncateOutput(`错误：${out || 'run_command failed'}${suffix}`);
  }
}

/** 内置工具目录（静态授权；仅暴露扫描到的工具，文件工具限定在 record.directory 内） */
function buildAutomationCodeTools(
  names: readonly string[],
  rootDir: string,
  timeoutMs = 5000
): Record<string, (args?: Record<string, unknown>) => string> {
  const root = path.resolve(rootDir);
  const catalog: Record<AutomationCodeToolName, (args: Record<string, unknown>) => string> = {
    read_file: (args) => {
      const target = resolveAutomationToolPath(root, args.path);
      const st = statSync(target);
      if (st.isDirectory()) throw new Error('目标是目录，不能 read_file');
      const text = readFileSync(target, 'utf8');
      return text.length > 256 * 1024 ? text.slice(0, 256 * 1024) + '\n…（已截断）' : text;
    },
    list_directory: (args) => {
      const target = resolveAutomationToolPath(root, args.path);
      const entries = readdirSync(target, { withFileTypes: true })
        .map((d) => (d.isDirectory() ? `${d.name}/` : d.name))
        .sort()
        .slice(0, 200);
      return entries.join('\n');
    },
    search_code: (args) => {
      const pattern = typeof args.pattern === 'string' ? args.pattern : '';
      if (!pattern) throw new Error('search_code 需要 pattern');
      const target = resolveAutomationToolPath(root, args.path);
      let re: RegExp;
      try { re = new RegExp(pattern, 'i'); } catch { throw new Error(`search_code 正则非法：${pattern}`); }
      const lines: string[] = [];
      const skip = new Set(['node_modules', '.git', '.omni', 'dist']);
      const walk = (dir: string, depth: number): void => {
        if (lines.length >= 50 || depth > 6) return;
        let items;
        try { items = readdirSync(dir, { withFileTypes: true }); } catch { return; }
        for (const item of items) {
          if (lines.length >= 50) break;
          if (skip.has(item.name)) continue;
          const full = path.join(dir, item.name);
          if (item.isSymbolicLink()) continue;
          if (item.isDirectory()) { walk(full, depth + 1); continue; }
          if (!item.isFile()) continue;
          let st;
          try { st = statSync(full); } catch { continue; }
          if (st.size > 512 * 1024) continue;
          let text: string;
          try { text = readFileSync(full, 'utf8'); } catch { continue; }
          if (text.includes('\0')) continue;
          const rel = path.relative(root, full) || item.name;
          const fileLines = text.split('\n');
          for (let i = 0; i < fileLines.length && lines.length < 50; i++) {
            if (re.test(fileLines[i]!)) lines.push(`${rel}:${i + 1}: ${fileLines[i]!.trim().slice(0, 200)}`);
          }
        }
      };
      try {
        if (statSync(target).isDirectory()) walk(target, 0);
        else {
          const text = readFileSync(target, 'utf8');
          const rel = path.relative(root, target);
          text.split('\n').forEach((line, i) => { if (lines.length < 50 && re.test(line)) lines.push(`${rel}:${i + 1}: ${line.trim().slice(0, 200)}`); });
        }
      } catch (err) {
        if (err instanceof SyntaxError) throw new Error(`search_code 正则非法：${pattern}`);
        throw err;
      }
      return lines.join('\n');
    },
    write_file: (args) => {
      const target = resolveAutomationToolPath(root, args.path);
      const content = typeof args.content === 'string' ? args.content : String(args.content ?? '');
      if (content.length > 1024 * 1024) throw new Error('write_file 内容超过 1MB 上限');
      mkdirSync(path.dirname(target), { recursive: true });
      writeFileSync(target, content, 'utf8');
      return `已写入 ${path.relative(root, target) || '.'} (${Buffer.byteLength(content, 'utf8')} bytes)`;
    },
    edit_file: (args) => {
      const target = resolveAutomationToolPath(root, args.path);
      const oldText = typeof args.old_string === 'string' ? args.old_string : '';
      if (!oldText) throw new Error('edit_file 需要 old_string');
      const nextText = typeof args.new_string === 'string' ? args.new_string : String(args.new_string ?? '');
      const st = statSync(target);
      if (st.isDirectory()) throw new Error('目标是目录，不能 edit_file');
      const text = readFileSync(target, 'utf8');
      if (!text.includes(oldText)) throw new Error('edit_file 未找到 old_string');
      const out = args.replace_all === true ? text.split(oldText).join(nextText) : text.replace(oldText, nextText);
      if (out.length > 1024 * 1024) throw new Error('edit_file 结果超过 1MB 上限');
      writeFileSync(target, out, 'utf8');
      return `已编辑 ${path.relative(root, target) || '.'}`;
    },
    run_command: (args) => runCommandHost(args, root, timeoutMs),
  };
  const out: Record<string, (args?: Record<string, unknown>) => string> = Object.create(null);
  for (const name of names) {
    const fn = catalog[name as AutomationCodeToolName];
    if (!fn) continue;
    out[name] = (args?: Record<string, unknown>) => {
      try {
        return fn(args && typeof args === 'object' ? args : {});
      } catch (err) {
        return `错误：${err instanceof Error ? err.message : String(err)}`;
      }
    };
  }
  return Object.freeze(out);
}

function codeActionInput(
  action: AutomationCodeAction,
  record: Pick<AutomationRecord, 'state' | 'runCount'>,
  event?: AutomationEventInput
): Record<string, unknown> {
  const now = Date.now();
  return {
    state: record.state ?? null,
    now,
    runs: record.runCount,
    args: action.args ?? null,
    ...(event ? {
      event: {
        id: event.id ?? `evt-${now.toString(36)}`,
        timestamp: event.timestamp ?? now,
        data: event.args ?? {},
      },
    } : {}),
  };
}

function buildVmToolPrelude(names: readonly string[]): string {
  return `(function(){
  'use strict';
  const __sync = globalThis.__omniSyncBridge;
  delete globalThis.__omniSyncBridge;
  const __tools = Object.create(null);
  for (const __n of ${JSON.stringify(names)}) {
    __tools[__n] = function(rawArgs) {
      try { return __sync(__n, JSON.stringify(rawArgs && typeof rawArgs === 'object' ? rawArgs : {})); }
      catch (err) { return '错误：' + (err && err.message ? err.message : String(err)); }
    };
  }
  Object.freeze(__tools);
  globalThis.tools = __tools;
})();`;
}

function runInProcessCodeFallback(
  compiledCode: string,
  input: Record<string, unknown>,
  tools: Record<string, (args?: Record<string, unknown>) => string>,
  timeout: number,
  id: string
): { result?: AutomationCodeResult; output: string; error?: string } {
  const names = Object.keys(tools);
  const syncBridge = (name: unknown, argsJson: unknown): string => {
    const key = String(name ?? '');
    const fn = tools[key];
    if (typeof fn !== 'function') return `错误：工具不可用：${key}`;
    let args: Record<string, unknown> = {};
    try {
      const parsed = JSON.parse(String(argsJson ?? '{}')) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) args = parsed as Record<string, unknown>;
    } catch { /* ignore */ }
    try {
      return String(fn(args) ?? '');
    } catch (err) {
      return `错误：${err instanceof Error ? err.message : String(err)}`;
    }
  };
  const sandbox: Record<string, unknown> = {
    __omniJson: JSON.stringify(input),
    __omniSyncBridge: syncBridge,
  };
  const context = vm.createContext(sandbox, { codeGeneration: { strings: false, wasm: false } });
  // 工具以 vm 领域闭包包装暴露，宿主函数不直接进入用户代码（防 tools.x.constructor('return process') 逃逸）
  new vm.Script(buildVmToolPrelude(names), { filename: 'omni-automation-prelude.js' }).runInContext(context);
  const wrapper = `(function(__json){\n"use strict";\nconst input = JSON.parse(__json);\nconst __logs = [];\nconst __pushLog = (...parts) => { __logs.push(parts.map((p) => typeof p === "string" ? p : p instanceof Error ? p.message : (() => { try { const j = JSON.stringify(p); return j === undefined ? String(p) : j; } catch { return String(p); } })()).join(" ")); if (__logs.length > 200) __logs.splice(0, __logs.length - 200); };\nconst console = { log: __pushLog, info: __pushLog, warn: __pushLog, error: __pushLog };\nconst __value = (function(input){\n${compiledCode}\n})(input);\nreturn { result: __value, logs: __logs };\n})(__omniJson)`;
  const script = new vm.Script(wrapper, { filename: `omni-automation-${id}.js` });
  const value = script.runInContext(context, { timeout, displayErrors: true }) as { result?: unknown; logs?: unknown };
  const result = normalizeCodeResult(value?.result);
  const outLogs = Array.isArray(value?.logs) ? value.logs.filter((l): l is string => typeof l === 'string') : [];
  return { result, output: truncateOutput(outLogs.join('\n')) };
}

/** 内置 code action：进程级隔离（Node ≥20）优先 + 加固 vm 回退；返回 state/done/send（同步路径只支持内置文件工具） */
export function runCodeAutomationAction(
  action: AutomationCodeAction,
  record: Pick<AutomationRecord, 'id' | 'state' | 'runCount' | 'timeoutMs'> & { directory?: string },
  event?: AutomationEventInput
): { result?: AutomationCodeResult; output: string; error?: string } {
  try {
    const compiled = compileCodeAction(action.code);
    if (!compiled.ok || compiled.code === undefined) {
      const error = compiled.error ?? 'code action 语法错误';
      return { output: truncateOutput(`code action failed: ${error}`), error };
    }
    const permissions = action.permissions ?? [];
    const scan = scanCodeToolPaths(action.code, { allowMcpPattern: true, permissions });
    if (scan.error) {
      return { output: truncateOutput(`code action failed: ${scan.error}`), error: scan.error };
    }
    const mcpTools = scan.tools.filter((name) => !(AUTOMATION_CODE_TOOL_NAMES as readonly string[]).includes(name));
    const needsAsync = mcpTools.length > 0 || scan.tools.includes('run_command') || scan.usesFetch === true;
    if (needsAsync) {
      const names = [...mcpTools, ...(scan.tools.includes('run_command') ? ['run_command'] : []), ...(scan.usesFetch ? ['fetch'] : [])];
      const error = `该 code action 需要异步调度器执行：${names.join('/')}`;
      return { output: truncateOutput(`code action failed: ${error}`), error };
    }
    const toolRoot = record.directory ?? process.cwd();
    if (!existsSync(toolRoot)) throw new Error(`automation 目录不存在：${toolRoot}`);
    const timeout = Math.max(50, Math.min(record.timeoutMs ?? 5000, 60_000));
    const input = codeActionInput(action, record, event);
    const isolated = runCodeInIsolatedChild({
      id: record.id,
      code: compiled.code,
      input,
      toolNames: [...scan.tools],
      rootDir: toolRoot,
      timeoutMs: timeout,
      permissions,
    });
    if (isolated !== null) {
      if (isolated.error) {
        return { output: truncateOutput(isolated.output || `code action failed: ${isolated.error}`), error: isolated.error };
      }
      const result = normalizeCodeResult(isolated.result);
      return { result, output: truncateOutput(isolated.output) };
    }
    return runInProcessCodeFallback(compiled.code, input, buildAutomationCodeTools(scan.tools, toolRoot, timeout), timeout, record.id);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { output: truncateOutput(`code action failed: ${msg}`), error: msg };
  }
}

const AUTOMATION_FETCH_GATE_TOOL = {
  name: 'web_fetch',
  description: 'Code Mode fetch 能力（无人值守 Safety 闸门）',
  parameters: { type: 'object', properties: {} },
  approvalMode: 'auto',
  execute: async () => '',
} as Tool;
const AUTOMATION_RUN_GATE_TOOL = {
  name: 'run_command',
  description: 'Code Mode run_command 能力（无人值守 Safety 闸门）',
  parameters: { type: 'object', properties: { command: { type: 'string' } } },
  approvalMode: 'auto',
  execute: async () => '',
} as Tool;

/**
 * 异步内置 code action（executeAction 使用）：
 * - 支持 TS 类型擦除与 async/await（Node ≥20 子进程 async vm 包装）；
 * - 扫描到的 MCP 工具名只能经 executor.codeMcpTools 显式桥接（未提供→报错；子进程 JSON 行协议调用宿主）；
 * - 不可隔离环境回退同步 vm（仅内置文件工具，不支持 await/MCP）。
 */
export async function runCodeAutomationActionAsync(
  action: AutomationCodeAction,
  record: Pick<AutomationRecord, 'id' | 'state' | 'runCount' | 'timeoutMs'> & { directory?: string },
  event: AutomationEventInput | undefined,
  opts: { invokeTool?: AutomationCodeToolInvoker; gate?: AutomationToolGate } = {}
): Promise<{ result?: AutomationCodeResult; output: string; error?: string }> {
  try {
    const compiled = compileCodeAction(action.code);
    if (!compiled.ok || compiled.code === undefined) {
      const error = compiled.error ?? 'code action 语法错误';
      return { output: truncateOutput(`code action failed: ${error}`), error };
    }
    const permissions = action.permissions ?? [];
    const scan = scanCodeToolPaths(action.code, { allowMcpPattern: true, permissions });
    if (scan.error) {
      return { output: truncateOutput(`code action failed: ${scan.error}`), error: scan.error };
    }
    const mcpTools = scan.tools.filter((name) => !(AUTOMATION_CODE_TOOL_NAMES as readonly string[]).includes(name));
    const usesRunCommand = scan.tools.includes('run_command');
    const usesFetch = scan.usesFetch === true;
    if (mcpTools.length > 0 && !opts.invokeTool) {
      const error = `MCP 工具不可用：${mcpTools.join('/')}（当前运行环境未提供 MCP 工具桥）`;
      return { output: truncateOutput(`code action failed: ${error}`), error };
    }
    const toolRoot = record.directory ?? process.cwd();
    if (!existsSync(toolRoot)) throw new Error(`automation 目录不存在：${toolRoot}`);
    const timeout = Math.max(50, Math.min(record.timeoutMs ?? 5000, 60_000));
    const input = codeActionInput(action, record, event);
    // fetch/run_command 纳入无人值守 Safety 闸门（config permission/audit/dangerousPatterns + 审批上下文）
    if (usesFetch && opts.gate) {
      let verdict: { allow: boolean; reason?: string };
      try {
        verdict = await opts.gate(AUTOMATION_FETCH_GATE_TOOL, {});
      } catch (err) {
        verdict = { allow: false, reason: `审批闸门异常（${err instanceof Error ? err.message : String(err)}）` };
      }
      if (!verdict.allow) {
        const blocked = `已拦截：${verdict.reason ?? '权限拒绝'}`;
        return { output: truncateOutput(`code action failed: ${blocked}`), error: blocked };
      }
    }
    const bridgeNeeded = mcpTools.length > 0 || usesRunCommand;
    const invokeHost: AutomationCodeToolInvoker = async (name, args) => {
      if (name === 'run_command') {
        if (opts.gate) {
          let verdict: { allow: boolean; reason?: string };
          try {
            verdict = await opts.gate(AUTOMATION_RUN_GATE_TOOL, args);
          } catch (err) {
            verdict = { allow: false, reason: `审批闸门异常（${err instanceof Error ? err.message : String(err)}）` };
          }
          if (!verdict.allow) return `已拦截：${verdict.reason ?? '权限拒绝'}`;
        }
        return runCommandHost(args, toolRoot, timeout);
      }
      if (opts.invokeTool) return opts.invokeTool(name, args, opts.gate);
      return `错误：MCP 工具不可用：${name}`;
    };
    const isolated = await runCodeInIsolatedChildAsync({
      id: record.id,
      code: compiled.code,
      input,
      toolNames: [...scan.tools],
      rootDir: toolRoot,
      timeoutMs: timeout,
      permissions,
      ...(bridgeNeeded ? { bridge: true } : {}),
    }, bridgeNeeded ? invokeHost : undefined);
    if (isolated !== null) {
      if (isolated.error) {
        return { output: truncateOutput(isolated.output || `code action failed: ${isolated.error}`), error: isolated.error };
      }
      const result = normalizeCodeResult(isolated.result);
      return { result, output: truncateOutput(isolated.output) };
    }
    if (mcpTools.length > 0) {
      const error = 'MCP 工具需要 Node >=20 进程隔离沙箱（当前环境回退 vm 不支持工具桥）';
      return { output: truncateOutput(`code action failed: ${error}`), error };
    }
    if (usesFetch) {
      const error = 'fetch 需要 Node >=20 进程隔离沙箱（当前环境回退 vm 不支持网络权限包装）';
      return { output: truncateOutput(`code action failed: ${error}`), error };
    }
    return runInProcessCodeFallback(compiled.code, input, buildAutomationCodeTools(scan.tools, toolRoot, timeout), timeout, record.id);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { output: truncateOutput(`code action failed: ${msg}`), error: msg };
  }
}

async function executeAction(
  record: AutomationRecord,
  executor: AutomationExecutor,
  event?: AutomationEventInput
): Promise<{ output: string; outcome: AutomationOutcome; state?: unknown; done?: boolean }> {
  if (record.action.type === 'shell') {
    const custom = executor.shell ? await executor.shell(record.action, record) : null;
    if (custom !== null && custom !== undefined) {
      return {
        output: truncateOutput(String(custom.output ?? '').trim()),
        outcome: custom.outcome ?? 'fired',
        ...(custom.state !== undefined ? { state: custom.state } : {}),
        ...(custom.done !== undefined ? { done: custom.done } : {}),
      };
    }
    return runShellAutomationAction(record.action, record);
  }
  if (record.action.type === 'code') {
    let codeResult: AutomationCodeResult = {};
    let logs = '';
    const codeGate = executor.codeToolGate
      ?? createAutomationToolGate(
        executor.codeGateConfig ?? (() => undefined),
        executor.codeApproval ? { requestApproval: (req) => executor.codeApproval!(req, record) } : {}
      );
    if (executor.code) {
      try {
        const custom = await executor.code(record.action, record, event);
        if (custom !== undefined && custom !== null) {
          logs = String(custom.output ?? '').trim();
          if (custom.state !== undefined) codeResult.state = normalizeAutomationState(custom.state);
          if (custom.done !== undefined) codeResult.done = custom.done === true;
          if (custom.send) codeResult.send = custom.send;
          if (custom.outcome === 'failed' || custom.outcome === 'skipped' || custom.outcome === 'disabled') {
            return { output: truncateOutput(logs), outcome: custom.outcome };
          }
        } else {
          const builtin = await runCodeAutomationActionAsync(record.action, record, event, {
            gate: codeGate,
            ...(executor.codeMcpTools ? { invokeTool: executor.codeMcpTools } : {}),
          });
          if (builtin.error) return { output: builtin.output, outcome: 'failed' };
          logs = builtin.output;
          codeResult = builtin.result ?? {};
        }
      } catch (err) {
        return { output: truncateOutput(err instanceof Error ? err.message : String(err)), outcome: 'failed' };
      }
    } else {
      const builtin = await runCodeAutomationActionAsync(record.action, record, event, {
        gate: codeGate,
        ...(executor.codeMcpTools ? { invokeTool: executor.codeMcpTools } : {}),
      });
      if (builtin.error) return { output: builtin.output, outcome: 'failed' };
      logs = builtin.output;
      codeResult = builtin.result ?? {};
    }
    if (codeResult.send) {
      if (!executor.prompt) {
        return { output: truncateOutput([logs, 'code send 需要 prompt executor（当前运行环境不支持）'].filter(Boolean).join('\n')), outcome: 'failed' };
      }
      try {
        const to = codeResult.send.to
          ? { ...codeResult.send.to }
          : (record.sessionId ? { session: record.sessionId } : undefined);
        const res = await executor.prompt({ type: 'prompt', prompt: codeResult.send.prompt, ...(to && Object.keys(to).length ? { to } : {}) }, record, event);
        if ((res?.outcome ?? 'fired') === 'failed') {
          return { output: truncateOutput([logs, String(res?.output ?? 'code send failed')].filter(Boolean).join('\n')), outcome: 'failed' };
        }
        const delivered = `sent: ${String(res?.output ?? 'ok').trim()}`;
        return {
          output: truncateOutput([logs, delivered].filter(Boolean).join('\n')),
          outcome: res?.outcome ?? 'fired',
          ...(codeResult.state !== undefined ? { state: codeResult.state } : {}),
          ...(codeResult.done !== undefined ? { done: codeResult.done } : {}),
        };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return { output: truncateOutput([logs, `code send failed: ${msg}`].filter(Boolean).join('\n')), outcome: 'failed' };
      }
    }
    return {
      output: truncateOutput(logs),
      outcome: 'fired',
      ...(codeResult.state !== undefined ? { state: codeResult.state } : {}),
      ...(codeResult.done !== undefined ? { done: codeResult.done } : {}),
    };
  }
  if (record.action.type !== 'prompt') return { output: '未知 action', outcome: 'failed' };
  if (!executor.prompt) {
    return { output: '当前运行环境不支持 prompt automation（需要 Web/共享 Server 调度器）', outcome: 'failed' };
  }
  try {
    const res = await executor.prompt(record.action, record, event);
    return {
      output: truncateOutput(String(res?.output ?? '').trim()),
      outcome: res?.outcome ?? 'fired',
      ...(res?.state !== undefined ? { state: res.state } : {}),
      ...(res?.done !== undefined ? { done: res.done } : {}),
    };
  } catch (err) {
    return { output: truncateOutput(err instanceof Error ? err.message : String(err)), outcome: 'failed' };
  }
}

function advanceRecord(
  record: AutomationRecord,
  now: number,
  result: { output: string; outcome: AutomationOutcome; state?: unknown; done?: boolean },
  opts: { scheduled?: boolean } = {}
): AutomationRecord {
  const previousDue = record.nextDueAt;
  const okResult = result.outcome !== 'failed' && result.outcome !== 'skipped' && result.outcome !== 'expired';
  record.runCount += 1;
  record.lastRunAt = now;
  record.lastOutcome = result.outcome;
  record.lastOutput = result.output || undefined;
  record.updatedAt = now;
  if (okResult && result.state !== undefined) record.state = result.state;
  if (result.outcome !== 'failed' && result.outcome !== 'skipped' && result.outcome !== 'expired') {
    // 超过 1 分钟才触发算 late（对齐 OpenCode LATE_AFTER）；手动 run 不标记迟到。
    if (opts.scheduled !== false && previousDue !== undefined && now - previousDue > 60_000) {
      record.lastOutcome = 'late';
    }
  }
  if (record.expires !== undefined && now >= record.expires) {
    record.status = 'done';
    record.nextDueAt = undefined;
    if (record.lastOutcome !== 'failed') record.lastOutcome = 'expired';
    return record;
  }
  if (record.trigger.type === 'at') {
    record.status = 'done';
    record.nextDueAt = undefined;
    return record;
  }
  if (record.trigger.type === 'event') {
    record.nextDueAt = undefined;
    if (okResult && result.done === true) record.status = 'done';
    return record;
  }
  if (okResult && result.done === true) {
    record.status = 'done';
    record.nextDueAt = undefined;
    return record;
  }
  if (record.status === 'active') {
    if (record.trigger.type === 'every') {
      // 保持上一个到期槽位的相位；停机错过的槽位一次跳过（不补跑一串）
      const every = parseDurationMs(record.trigger.every);
      const phase = previousDue ?? now;
      record.nextDueAt = every ? phase + (Math.floor((now - phase) / every) + 1) * every : undefined;
    } else if (record.trigger.type === 'cron') {
      record.nextDueAt = nextCronMs(record.trigger.cron, now, record.trigger.tz) ?? undefined;
    }
    if (record.expires !== undefined && record.nextDueAt !== undefined && record.nextDueAt > record.expires) {
      // 下一次触发已超过 expires：保留到期时刻，下一次 tick 标 expired
      record.nextDueAt = record.expires;
    }
  }
  return record;
}

/* ---------------- 跨进程调度锁（Web/TUI/daemon 共用 automations.json 时避免重复触发） ---------------- */
function tryAcquireAutomationLock(file: string, depth = 0): (() => void) | null {
  const lock = `${file}.lock`;
  try {
    mkdirSync(path.dirname(lock), { recursive: true });
    const fd = openSync(lock, 'wx');
    try {
      writeFileSync(fd, JSON.stringify({ pid: process.pid, at: Date.now() }), 'utf8');
    } finally {
      closeSync(fd);
    }
    return () => {
      try { unlinkSync(lock); } catch { /* ignore */ }
    };
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'EEXIST' || depth > 2) return null;
    try {
      const info = JSON.parse(readFileSync(lock, 'utf8')) as { pid?: number; at?: number };
      const stale = Date.now() - Number(info.at ?? 0) > 10 * 60_000;
      let alive = false;
      if (typeof info.pid === 'number' && info.pid > 0) {
        try { process.kill(info.pid, 0); alive = true; } catch { alive = false; }
      }
      if (stale || !alive) {
        try { unlinkSync(lock); } catch { return null; }
        return tryAcquireAutomationLock(file, depth + 1);
      }
    } catch {
      try {
        unlinkSync(lock);
        return tryAcquireAutomationLock(file, depth + 1);
      } catch {
        return null;
      }
    }
    return null;
  }
}

async function acquireAutomationLock(file: string, timeoutMs = 1500): Promise<(() => void) | null> {
  const deadline = Date.now() + Math.max(0, timeoutMs);
  for (;;) {
    const release = tryAcquireAutomationLock(file);
    if (release) return release;
    if (Date.now() >= deadline) return null;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

const automationLockWait = new Int32Array(new SharedArrayBuffer(4));

/** 同步 CRUD 写锁（与 tick/run/emit 共用 automations.json.lock；等锁用 Atomics.wait 短暂自旋） */
function withSyncAutomationLock<T>(file: string, fn: () => T, timeoutMs = 1000): T {
  const deadline = Date.now() + Math.max(0, timeoutMs);
  for (;;) {
    const release = tryAcquireAutomationLock(file);
    if (release) {
      try {
        return fn();
      } finally {
        release();
      }
    }
    if (Date.now() >= deadline) throw new Error('自动化正在被其它进程修改，请稍后重试');
    Atomics.wait(automationLockWait, 0, 0, 5);
  }
}

/** 立即执行一次（手动 /automations run）：不改变 every/cron 的既有排期；at 触发后完成 */
export async function runAutomationNow(
  ref: string,
  executor: AutomationExecutor,
  opts: AutomationOptions = {}
): Promise<AutomationRecord> {
  const now = opts.now ?? Date.now();
  const file = automationFilePath(opts);
  const release = await acquireAutomationLock(file, 1500);
  if (!release) throw new Error('自动化正在被其它进程执行，请稍后重试');
  try {
    const records = readAutomations(file);
    const rec = records.find((r) => r.id === ref) ?? records.find((r) => r.name === ref);
    if (!rec) throw new Error(`找不到自动化：${ref}`);
    if (rec.status === 'done') throw new Error(`自动化已结束：${rec.name}`);
    if (rec.status === 'paused') throw new Error(`自动化已暂停：${rec.name}`);
    const result = await executeAction(rec, executor);
    // 手动运行：保持 nextDueAt 不变（仅更新 last*），at 型结束后 done
    const nextDue = rec.nextDueAt;
    advanceRecord(rec, now, result, { scheduled: false });
    if (rec.trigger.type !== 'at' && rec.status === 'active' && nextDue !== undefined) {
      rec.nextDueAt = nextDue;
    }
    writeAutomations(file, records);
    return rec;
  } finally {
    release();
  }
}

/** 调度器 tick：执行所有 active 且 nextDueAt <= now 的记录；返回本次执行的记录 */
export async function tickAutomations(
  executor: AutomationExecutor,
  opts: AutomationOptions & { directory?: string } = {}
): Promise<AutomationRecord[]> {
  const now = opts.now ?? Date.now();
  const file = automationFilePath(opts);
  const release = await acquireAutomationLock(file, 250);
  if (!release) return [];
  try {
    const records = readAutomations(file);
    const filter = opts.directory ? path.resolve(opts.directory) : null;
    const ran: AutomationRecord[] = [];
    let changed = false;
    for (const rec of records) {
      if (rec.status !== 'active') continue;
      if (rec.trigger.type === 'event') continue;
      if (filter && path.resolve(rec.directory) !== filter) continue;
      if (rec.nextDueAt === undefined || rec.nextDueAt > now) continue;
      if (rec.expires !== undefined && now > rec.expires) {
        rec.status = 'done';
        rec.lastOutcome = 'expired';
        rec.lastOutput = 'expired';
        rec.nextDueAt = undefined;
        rec.updatedAt = now;
        changed = true;
        ran.push(rec);
        continue;
      }
      const result = await executeAction(rec, executor);
      advanceRecord(rec, now, result, { scheduled: true });
      changed = true;
      ran.push(rec);
    }
    if (changed) writeAutomations(file, records);
    return ran;
  } finally {
    release();
  }
}

/** 触发 event trigger 自动化（MCP/server 事件桥接；按 lastEventId 幂等跳过重复事件 id） */
export async function emitAutomationEvent(
  event: AutomationEventInput,
  executor: AutomationExecutor,
  opts: AutomationOptions & { directory?: string } = {}
): Promise<AutomationRecord[]> {
  const server = String(event.server ?? '').trim();
  const eventName = String(event.event ?? '').trim();
  if (!server || !eventName) throw new Error('缺少 event.server 或 event.event');
  const now = opts.now ?? event.timestamp ?? Date.now();
  const file = automationFilePath(opts);
  const release = await acquireAutomationLock(file, 1500);
  if (!release) return [];
  try {
    const records = readAutomations(file);
    const filter = opts.directory ? path.resolve(opts.directory) : null;
    const normalized: AutomationEventInput = {
      server, event: eventName,
      ...(event.args && typeof event.args === 'object' && !Array.isArray(event.args) ? { args: event.args } : {}),
      ...(typeof event.id === 'string' && event.id ? { id: event.id } : {}),
      timestamp: event.timestamp ?? now,
    };
    const ran: AutomationRecord[] = [];
    let changed = false;
    for (const rec of records) {
      if (rec.status !== 'active' || rec.trigger.type !== 'event') continue;
      if (rec.trigger.server !== server || rec.trigger.event !== eventName) continue;
      if (filter && path.resolve(rec.directory) !== filter) continue;
      if (normalized.id && rec.lastEventId === normalized.id) continue;
      if (rec.expires !== undefined && now > rec.expires) {
        rec.status = 'done';
        rec.lastOutcome = 'expired';
        rec.lastOutput = 'expired';
        rec.nextDueAt = undefined;
        rec.updatedAt = now;
        changed = true;
        ran.push(rec);
        continue;
      }
      if (normalized.id) rec.lastEventId = normalized.id;
      const result = await executeAction(rec, executor, normalized);
      advanceRecord(rec, now, result, { scheduled: false });
      changed = true;
      ran.push(rec);
    }
    if (changed) writeAutomations(file, records);
    return ran;
  } finally {
    release();
  }
}

/** MCP 通知 → AutomationEventInput（server=连接名, event=notifications/<method>, args=params；id/timestamp 取 params 可选字段） */
export function automationEventFromMcpNotification(
  server: string,
  method: string,
  params: Record<string, unknown> = {}
): AutomationEventInput {
  // MCP Events 扩展推送（notifications/events/event）：{ eventId, name, timestamp(ISO), data, cursor? }
  if (method === 'notifications/events/event' && typeof params.name === 'string' && params.name) {
    const tsRaw = typeof params.timestamp === 'string' ? Date.parse(params.timestamp) : typeof params.timestamp === 'number' ? params.timestamp : NaN;
    const data = params.data && typeof params.data === 'object' && !Array.isArray(params.data) ? params.data as Record<string, unknown> : {};
    return {
      server,
      event: params.name,
      args: data,
      ...(typeof params.eventId === 'string' && params.eventId ? { id: params.eventId } : {}),
      ...(Number.isFinite(tsRaw) ? { timestamp: tsRaw } : {}),
    };
  }
  const id = typeof params.id === 'string' && params.id
    ? params.id
    : typeof params.eventId === 'string' && params.eventId
      ? params.eventId
      : undefined;
  const timestamp = typeof params.timestamp === 'number' && Number.isFinite(params.timestamp) ? params.timestamp : undefined;
  return {
    server,
    event: method,
    args: params,
    ...(id ? { id } : {}),
    ...(timestamp ? { timestamp } : {}),
  };
}

/** MCP 服务器通知桥接：自动把 notifications/* 转为 event 自动化触发（Web/TUI 本地模式共用） */
export async function handleMcpAutomationNotification(
  server: string,
  method: string,
  params: Record<string, unknown>,
  executor: AutomationExecutor,
  opts: AutomationOptions & { directory?: string } = {}
): Promise<AutomationRecord[]> {
  if (!server || !method) return [];
  try {
    return await emitAutomationEvent(automationEventFromMcpNotification(server, method, params ?? {}), executor, opts);
  } catch {
    return [];
  }
}

/** 把 prompt 自动化投递到目标会话持久 inbox（daemon/TUI 无 Web 服务时；Web/TUI 下次加载会话即唤醒执行） */
export async function enqueueAutomationPromptToSessionInbox(
  sessionId: string,
  prompt: string,
  mode: 'queue' | 'steer' = 'queue',
  source = 'automation'
): Promise<boolean> {
  try {
    const { findSessionById } = await import('./session.js');
    const { newInboxId, readInboxFile, writeInboxFile } = await import('./input-inbox.js');
    const file = await findSessionById(sessionId);
    if (!file) return false;
    const inboxFile = `${file}.inbox.jsonl`;
    const items = await readInboxFile(inboxFile);
    items.push({ id: newInboxId(), sessionId, text: prompt, mode, createdAt: Date.now(), source });
    await writeInboxFile(inboxFile, items);
    return true;
  } catch {
    return false;
  }
}

export interface AutomationSchedulerOptions extends Omit<AutomationOptions, 'now'> {
  intervalMs?: number;
  directory?: string;
  onRun?: (ran: AutomationRecord[]) => void;
  runInitially?: boolean;
  now?: () => number;
}

/** 通用调度器：定时 tickAutomations（Web/TUI/daemon 共用；返回 stop() 与手动 tick()） */
export function startAutomationScheduler(
  executor: AutomationExecutor,
  opts: AutomationSchedulerOptions = {}
): { tick: () => Promise<AutomationRecord[]>; stop: () => void } {
  const intervalMs = Math.max(10, opts.intervalMs ?? 2000);
  let stopped = false;
  let ticking = false;
  const tick = async (): Promise<AutomationRecord[]> => {
    if (stopped || ticking) return [];
    ticking = true;
    try {
      const now = opts.now ? opts.now() : undefined;
      const ran = await tickAutomations(executor, {
        ...(opts.file ? { file: opts.file } : {}),
        ...(opts.directory ? { directory: opts.directory } : {}),
        ...(now !== undefined ? { now } : {}),
      });
      if (ran.length > 0) opts.onRun?.(ran);
      return ran;
    } finally {
      ticking = false;
    }
  };
  const timer = setInterval(() => { void tick().catch(() => {}); }, intervalMs);
  timer.unref?.();
  if (opts.runInitially) void tick().catch(() => {});
  return {
    tick,
    stop() {
      stopped = true;
      clearInterval(timer);
    },
  };
}

/** 摘要单行（/automations 面板与 Web 列表共用） */
export function formatAutomationLine(rec: AutomationRecord, now = Date.now()): string {
  const trigger = rec.trigger.type === 'at'
    ? `at ${rec.trigger.at}`
    : rec.trigger.type === 'every'
      ? `every ${rec.trigger.every}`
      : rec.trigger.type === 'cron'
        ? `cron ${rec.trigger.cron}`
        : `event ${rec.trigger.server}/${rec.trigger.event}`;
  const due = rec.nextDueAt !== undefined
    ? new Date(rec.nextDueAt).toLocaleString()
    : rec.status === 'done' ? '—' : '—';
  const last = rec.lastRunAt !== undefined
    ? `${new Date(rec.lastRunAt).toLocaleString()} ${rec.lastOutcome ?? ''}`
    : 'never';
  return `${rec.id} · ${rec.name} · ${rec.status} · ${trigger} · next ${due} · last ${last} · runs ${rec.runCount}`;
}

export { normalizeTrigger as normalizeAutomationTrigger, normalizeAction as normalizeAutomationAction };
