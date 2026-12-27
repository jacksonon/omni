/**
 * `omni automations` CLI：独立守护进程 / 手动触发 / event 注入 / 管理。
 *
 * 用法：
 *   omni automations list [--directory <dir>]
 *   omni automations run <id|name> [--web <url>]
 *   omni automations pause|resume|delete <id|name>
 *   omni automations emit <server> <event> [json-args] [--id <eventId>] [--web <url>]
 *   omni automations daemon [--interval <2s|2000>] [--web <url>] [--directory <dir>] [--once]
 *
 * prompt action 投递：配置 --web（或 OMNI_AUTOMATION_WEB_URL）时 POST /api/sessions/:id/messages；
 * 否则写入目标会话持久 inbox 侧车（下次 Web/TUI 加载会话时执行）。shell/code action 内置执行。
 */
import path from 'node:path';
import {
  deleteAutomation,
  emitAutomationEvent,
  enqueueAutomationPromptToSessionInbox,
  formatAutomationLine,
  getAutomation,
  handleMcpAutomationNotification,
  listAutomations,
  parseDurationMs,
  pauseAutomation,
  resumeAutomation,
  runAutomationNow,
  startAutomationScheduler,
  tickAutomations,
  type AutomationExecutor,
} from '../agent/automations.js';
import { createMcpEventPoller } from '../agent/mcp-events.js';
import { loadConfig } from '../config/index.js';
import { closeMcpClients, createMcpCodeToolInvoker, discoverMcpServers, type McpServerHandle } from '../tools/mcp.js';
import type { AutomationSafetyConfigLike } from '../safety/automation.js';
import { isTrustedWorkspace } from '../safety/trust.js';

export interface DaemonExecutorOptions {
  webUrl?: string;
  webToken?: string;
  /** 当前 MCP 句柄（提供时启用 code action MCP 工具桥） */
  getMcpHandles?: () => McpServerHandle[];
  /** 当前安全配置（MCP code action 无人值守 Safety 闸门；缺省 safe） */
  getSafetyConfig?: () => AutomationSafetyConfigLike | null | undefined;
}

/** 构造 daemon/CLI 执行器：prompt → Web API 或会话 inbox 侧车；shell/code 使用内置实现 */
export function createDaemonAutomationExecutor(opts: DaemonExecutorOptions = {}): AutomationExecutor {
  return {
    codeGateConfig: opts.getSafetyConfig ?? (() => undefined),
    ...(opts.getMcpHandles ? { codeMcpTools: createMcpCodeToolInvoker(opts.getMcpHandles) } : {}),
    prompt: async (action, record) => {
      if (action.to?.subagent) {
        return { outcome: 'failed', output: 'daemon 不支持 subagent target（请使用 Web/共享 Server 调度器）' };
      }
      const target = action.to?.session ?? record.sessionId;
      if (!target) {
        return { outcome: 'failed', output: 'prompt automation 缺少目标会话（创建时传 sessionId 或 action.to.session）' };
      }
      const webUrl = opts.webUrl?.trim();
      if (webUrl) {
        const base = webUrl.replace(/\/+$/, '');
        const headers: Record<string, string> = { 'content-type': 'application/json' };
        if (opts.webToken) headers.authorization = `Bearer ${opts.webToken}`;
        try {
          const resp = await fetch(`${base}/api/sessions/${encodeURIComponent(target)}/messages`, {
            method: 'POST', headers, body: JSON.stringify({ text: action.prompt }), signal: AbortSignal.timeout(15_000),
          });
          if (!resp.ok) {
            const body = await resp.text().catch(() => '');
            return { outcome: 'failed', output: `POST ${base} ${resp.status}${body ? `：${body.slice(0, 200)}` : ''}` };
          }
          return { output: `sent to ${target}` };
        } catch (err) {
          return { outcome: 'failed', output: `投递到 Web 失败：${err instanceof Error ? err.message : String(err)}` };
        }
      }
      const ok = await enqueueAutomationPromptToSessionInbox(target, action.prompt, 'queue', 'automation');
      return ok ? { output: `queued to inbox ${target}` } : { outcome: 'failed', output: `目标会话不存在：${target}（或用 --web <url> 投递到运行中的服务）` };
    },
  };
}

/** daemon 连接配置中的 MCP 服务器（受信任目录；onNotify 推送桥接 + 返回句柄供 events/poll 轮询） */
async function connectDaemonMcp(
  directory: string | undefined,
  executor: AutomationExecutor,
  onRun: (ran: import('../agent/automations.js').AutomationRecord[]) => void
): Promise<McpServerHandle[]> {
  const cwd = directory ?? process.cwd();
  if (!isTrustedWorkspace(cwd)) return [];
  try {
    const cfg = loadConfig({}, cwd);
    if (!cfg.mcpServers || Object.keys(cfg.mcpServers).length === 0) return [];
    return await discoverMcpServers(cfg.mcpServers, {
      onNotify: (server, method, params) => {
        void handleMcpAutomationNotification(server, method, params, executor, directory ? { directory } : {})
          .then((ran) => { if (ran.length > 0) onRun(ran); })
          .catch(() => {});
      },
    });
  } catch (err) {
    console.error(`daemon MCP 连接失败：${err instanceof Error ? err.message : String(err)}`);
    return [];
  }
}

function usage(): void {
  console.log(`用法：
  omni automations list [--directory <目录>]          列出自动化（时间/状态/最后结果）
  omni automations run <id|名称> [--web <url>]        立即执行一次（prompt 可投递到 Web 或会话 inbox）
  omni automations pause|resume|delete <id|名称>      暂停/恢复/删除
  omni automations emit <server> <event> [json参数] [--id <事件id>] [--web <url>]
                                                      触发匹配的 event 自动化
  omni automations daemon [--interval <2s|2000>] [--web <url>] [--directory <目录>] [--once]
                                                      独立守护进程：定时 tick 所有 active 自动化（Ctrl+C 退出）
  说明：--web 缺省读 OMNI_AUTOMATION_WEB_URL；令牌读 OMNI_AUTOMATION_WEB_TOKEN / OMNI_WEB_TOKEN / OMNI_SERVER_TOKEN。
        prompt 无 --web 时写入目标会话持久 inbox 侧车 <session>.jsonl.inbox.jsonl。`);
}

interface ParsedCli {
  flags: Record<string, string | boolean>;
  pos: string[];
}
function parseFlags(rest: string[]): ParsedCli {
  const flags: Record<string, string | boolean> = {};
  const pos: string[] = [];
  const valueFlags = new Set(['web', 'interval', 'id', 'directory']);
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]!;
    if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      if (eq >= 0) flags[a.slice(2, eq)] = a.slice(eq + 1);
      else if (valueFlags.has(a.slice(2)) && rest[i + 1] !== undefined && !rest[i + 1]!.startsWith('--')) flags[a.slice(2)] = rest[++i]!;
      else flags[a.slice(2)] = true;
    } else {
      pos.push(a);
    }
  }
  return { flags, pos };
}

function executorFrom(
  flags: Record<string, string | boolean>,
  getMcpHandles?: () => McpServerHandle[],
  getSafetyConfig?: () => AutomationSafetyConfigLike | null | undefined
): AutomationExecutor {
  const webUrl = typeof flags.web === 'string' && flags.web.trim()
    ? flags.web.trim()
    : (process.env.OMNI_AUTOMATION_WEB_URL || '').trim() || undefined;
  const webToken = (process.env.OMNI_AUTOMATION_WEB_TOKEN || process.env.OMNI_WEB_TOKEN || process.env.OMNI_SERVER_TOKEN || '').trim() || undefined;
  return createDaemonAutomationExecutor({
    webUrl,
    webToken,
    ...(getMcpHandles ? { getMcpHandles } : {}),
    ...(getSafetyConfig ? { getSafetyConfig } : {}),
  });
}

export async function runAutomationCommand(args: string[]): Promise<number> {
  const sub = args[0] ?? 'list';
  if (sub === '--help' || sub === '-h' || sub === 'help') {
    usage();
    return 0;
  }
  const { flags, pos } = parseFlags(args.slice(1));

  if (sub === 'list' || sub === 'ls') {
    const dir = typeof flags.directory === 'string' && flags.directory.trim() ? path.resolve(flags.directory.trim()) : undefined;
    const list = listAutomations(dir);
    if (list.length === 0) {
      console.log('暂无自动化（Web/TUI `/automations add ...` 或 API 创建）');
      return 0;
    }
    console.log(`自动化（${list.length} 个${dir ? ` · ${dir}` : ''}）：`);
    for (const rec of list) console.log(`  ${formatAutomationLine(rec)}`);
    return 0;
  }

  if (sub === 'run') {
    const ref = pos.join(' ').trim();
    if (!ref) { console.error('用法：omni automations run <id|名称> [--web <url>]'); return 1; }
    try {
      const rec = await runAutomationNow(ref, executorFrom(flags));
      console.log(`${rec.id} · ${rec.name} · ${rec.status} · ${rec.lastOutcome ?? 'fired'}${rec.lastOutput ? ` · ${rec.lastOutput}` : ''}`);
      return rec.lastOutcome === 'failed' ? 1 : 0;
    } catch (err) {
      console.error(err instanceof Error ? err.message : String(err));
      return 1;
    }
  }

  if (sub === 'pause' || sub === 'resume') {
    const ref = pos.join(' ').trim();
    if (!ref) { console.error(`用法：omni automations ${sub} <id|名称>`); return 1; }
    try {
      const rec = sub === 'pause' ? pauseAutomation(ref) : resumeAutomation(ref);
      console.log(`已${sub === 'pause' ? '暂停' : '恢复'}自动化 ${rec.name}（${rec.id}）· ${rec.status}`);
      return 0;
    } catch (err) {
      console.error(err instanceof Error ? err.message : String(err));
      return 1;
    }
  }

  if (sub === 'delete' || sub === 'rm') {
    const ref = pos.join(' ').trim();
    if (!ref) { console.error('用法：omni automations delete <id|名称>'); return 1; }
    const target = getAutomation(ref);
    if (!target || !deleteAutomation(target.id)) { console.error(`找不到自动化：${ref}`); return 1; }
    console.log(`已删除自动化 ${target.name}（${target.id}）`);
    return 0;
  }

  if (sub === 'emit') {
    const [server = '', event = '', argsRaw] = pos;
    if (!server || !event) { console.error('用法：omni automations emit <server> <event> [json参数] [--id <事件id>]'); return 1; }
    let eventArgs: Record<string, unknown> | undefined;
    if (argsRaw !== undefined) {
      try {
        const parsed = JSON.parse(argsRaw) as unknown;
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('参数须为 JSON 对象');
        eventArgs = parsed as Record<string, unknown>;
      } catch (err) {
        console.error(`事件参数不是合法 JSON 对象：${err instanceof Error ? err.message : String(err)}`);
        return 1;
      }
    }
    try {
      const fired = await emitAutomationEvent({
        server, event,
        ...(eventArgs ? { args: eventArgs } : {}),
        ...(typeof flags.id === 'string' && flags.id ? { id: flags.id } : {}),
      }, executorFrom(flags));
      if (fired.length === 0) { console.log(`未匹配到 event 自动化：${server}/${event}`); return 0; }
      console.log(`已触发 ${fired.length} 个自动化：`);
      for (const rec of fired) console.log(`  ${formatAutomationLine(rec)}${rec.lastOutput ? ` · ${rec.lastOutput}` : ''}`);
      return fired.every((r) => r.lastOutcome !== 'failed') ? 0 : 1;
    } catch (err) {
      console.error(err instanceof Error ? err.message : String(err));
      return 1;
    }
  }

  if (sub === 'daemon') {
    let intervalMs = 2000;
    if (typeof flags.interval === 'string') {
      const parsed = /^\d+$/.test(flags.interval) ? Number(flags.interval) : parseDurationMs(flags.interval);
      if (!parsed || parsed <= 0) { console.error(`无效的 --interval：${flags.interval}`); return 1; }
      intervalMs = Math.max(10, parsed);
    }
    const directory = typeof flags.directory === 'string' && flags.directory.trim() ? path.resolve(flags.directory.trim()) : undefined;
    let daemonHandles: McpServerHandle[] = [];
    const executor = executorFrom(flags, () => daemonHandles, () => loadConfig({}, directory ?? process.cwd()));
    const logRan = (ran: import('../agent/automations.js').AutomationRecord[]) => {
      for (const rec of ran) {
        console.log(`[${new Date().toISOString()}] ${formatAutomationLine(rec)}${rec.lastOutput ? ` · ${rec.lastOutput.slice(0, 200)}` : ''}`);
      }
    };
    const logGap = (info: { server: string; event: string; cursor: string | null; source?: 'poll' | 'push' }) => {
      console.warn(`[mcp-events] 事件流出现缺口：${info.server}/${info.event}（可能丢失事件${info.cursor ? ` · cursor=${info.cursor}` : ''}${info.source ? ` · ${info.source}` : ''}）`);
    };
    if (flags.once === true) {
      const handles = await connectDaemonMcp(directory, executor, logRan);
      daemonHandles = handles;
      try {
        const poller = createMcpEventPoller(() => handles, executor, {
          directory,
          onRun: logRan,
          onActive: (info) => { if (info.truncated) logGap(info); },
        });
        const eventRan = await poller.pollOnce();
        const ran = await tickAutomations(executor, directory ? { directory } : {});
        console.log(`daemon tick 完成：执行 ${ran.length + eventRan.length} 个自动化`);
        for (const rec of [...eventRan, ...ran]) console.log(`  ${formatAutomationLine(rec)}${rec.lastOutput ? ` · ${rec.lastOutput}` : ''}`);
      } finally {
        if (handles.length > 0) closeMcpClients();
      }
      return 0;
    }
    const handles = await connectDaemonMcp(directory, executor, logRan);
    daemonHandles = handles;
    const webUrl = typeof flags.web === 'string' && flags.web.trim() ? flags.web.trim() : (process.env.OMNI_AUTOMATION_WEB_URL || '').trim();
    console.log(`Omni automations daemon 已启动 · interval ${intervalMs}ms${directory ? ` · ${directory}` : ''}${webUrl ? ` · web ${webUrl}` : ' · inbox fallback'}${handles.length ? ` · mcp ${handles.map((h) => h.name).join(',')}` : ''}`);
    const scheduler = startAutomationScheduler(executor, {
      intervalMs,
      ...(directory ? { directory } : {}),
      onRun: logRan,
    });
    const mcpPoller = createMcpEventPoller(() => handles, executor, {
      directory,
      onRun: logRan,
      onActive: (info) => { if (info.truncated) logGap(info); },
    });
    const stopMcpPolling = mcpPoller.start();
    const keepAlive = setInterval(() => {}, 60_000); // scheduler timer unref；daemon 前台保活
    await new Promise<void>((resolve) => {
      const stop = () => { stopMcpPolling(); scheduler.stop(); clearInterval(keepAlive); if (handles.length > 0) closeMcpClients(); resolve(); };
      process.once('SIGINT', stop);
      process.once('SIGTERM', stop);
    });
    return 0;
  }

  console.error(`未知子命令：automations ${sub}`);
  usage();
  return 1;
}
