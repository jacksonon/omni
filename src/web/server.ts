/**
 * omni web 本地后端服务（REST + SSE，零外部依赖）。
 *
 * 架构：
 *   · 服务端复用现有 Agent 栈（prepareRun + attachRuntime + runAgent），
 *     进程内持有一组会话（messages[] + 落盘 JSONL），每会话只运行一个回合，
 *     不同会话按 webConcurrency 并发；共享服务把不同工作区放在独立子进程，
 *     会话配置、工具与审批由服务端持有。
 *   · SSE（GET /api/events）向所有已连接客户端推送运行事件（thinking / tool /
 *     answer / approval / ask / usage…），Web UI 按事件名渲染；
 *   · REST：会话创建/列表/历史、发送消息、取消运行、审批/提问应答、设置。
 *
 * 审批 / 提问：Output 的回调经 PendingRegistry 注册，SSE 发出 request 事件，
 * 客户端按钮 → POST /api/.../approval|ask → registry resolve → loop 继续。
 *
 * 静态页面：优先读 web/ 目录（开发热更新），失败回退到内嵌 assets.ts
 * （bundle 单文件发布时无需外部文件）。
 */
import http from 'node:http';
import net from 'node:net';
import { randomUUID } from 'node:crypto';
import { RequestLedger } from './requests.js';
import { handlePetRequest, petSnapshot } from './pet.js';
import { Safety } from '../safety/index.js';
import { formatToolCall, previewOutput, isExitCodeZeroLine } from '../output/format.js';
import { execSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import os from 'node:os';
import { mkdir, readdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type OpenAI from 'openai';
import type { ChatCompletionContentPart, ChatCompletionMessageParam } from 'openai/resources/chat/completions';

import { createClient } from '../client.js';
import { prepareContext, recapConversation, stripContextScaffold, summarizeContext } from '../agent/context.js';
import { runAgent } from '../agent/loop.js';
import { EventRecorder } from '../agent/events.js';
import { generateSessionTitle } from '../agent/title.js';
import { buildTraceTextLines } from '../agent/trace.js';
import { formatSubagentLine, hydrateRegistryFromSession, subagentStatusLabel, type SubagentRecord, type SubagentRegistry } from '../agent/subagent-registry.js';
import {
  appendSessionMessages,
  createSession,
  finalizeSession,
  findSessionById,
  findSessionCandidates,
  isPersistable,
  listSessions,
  loadSession,
  loadWriteDiffs,
  persistableMessages,
  removeEmptySession,
  replaceSessionMessages,
  sessionIdFromPath,
  sessionsDir,
  truncateSessionFile,
  updateSessionTitle,
  updateSessionMeta,
  type SessionMeta,
} from '../agent/session.js';
import { forkSession } from '../agent/session-fork.js';
import { executeCustomCommand, loadCustomCommands } from '../agent/custom-commands.js';
import { createAutomation, deleteAutomation, emitAutomationEvent, handleMcpAutomationNotification, listAutomations, pauseAutomation, resumeAutomation, runAutomationNow, runShellAutomationAction, tickAutomations, type AutomationExecutor, type AutomationTrigger, type AutomationAction } from '../agent/automations.js';
import { createMcpEventPoller } from '../agent/mcp-events.js';
import { createManagedWorktree, listManagedWorktrees, ManagedWorktreeDirtyError, removeManagedWorktree, resolveManagedWorktree } from '../agent/worktree.js';
import { applyProjectMemoryPending } from '../agent/memory.js';
import {
  captureCommand,
  collectDiff,
  detectCheckCommand,
  reviewCode,
} from '../agent/review.js';
import {
  detectScaffolds,
  doctorReport,
  exportSession,
  fullStatusReport,
  memoryFilesFromMessages,
  sumSessionUsage,
  usageReport,
} from '../agent/report.js';
import { runGoal, runOrchestrate } from '../agent/orchestrate.js';
import {
  discoverSkills,
  loadSkillContent,
  parseSkillFindResults,
  runSkillsCli,
} from '../agent/skill.js';
import {
  findProjectRoot,
  generateAgentsFile,
  generateGlobalAgentsFile,
  writeAgentsFile,
  writeGlobalAgentsFile,
} from '../agent/init.js';
import { applyUndo, UndoStack, withUndoSnapshot } from '../tools/undo.js';
import {
  buildRewindPreview,
  checkpointDiffStats,
  checkpointSummaryLine,
  createCheckpoint,
  executeRewind,
  loadCheckpoint,
  loadCheckpoints,
  parseRewindArgs,
  removeCheckpoints,
  rewindModeLabel,
} from '../agent/rewind.js';
import { closeMcpClients, createMcpCodeToolInvoker, discoverMcpServers, buildMcpTools, createMcpHandlers, listMcpCodeToolNames } from '../tools/mcp.js';
import type { RunContext } from '../main.js';
import type { RunOptions } from '../agent/types.js';
import type { Output } from '../output/types.js';
import { attachRuntime, prepareRun } from '../main.js';
import { isTrustedWorkspace } from '../safety/trust.js';
import type { ConfigOverrides, OmniConfig } from '../config/index.js';
import { autoFillLimit, CONTEXT_K_TIERS, describeModelContextWindow, formatTokenCount, parseContextSetArg, refreshModelContextSnapshot, resolveContextLimit, resolveModelCapabilities, resolveReasoningEffortOptions, snapshotInfo } from '../config/model-context.js';
import { describeModelIntelligence } from '../config/model-pricing.js';
import { maybeWriteGlobalMemory } from '../agent/memory.js';
import {
  parseModelAddArgs,
  persistContextLimitToConfig,
  persistLanguageToConfig,
  persistModelDefaultToConfig,
  persistModelToConfig,
  persistModelDefaultToGlobal,
  persistProviderConfigToGlobal,
  persistProviderModelToGlobal,
  persistProviderCatalogToGlobal,
  parseHeadersInput,
  removeProviderFromGlobal,
  removeProviderModelFromGlobal,
  persistReasoningEffortToConfig,
  persistStatuslineToConfig,
  persistThemeToConfig,
  persistVariantToConfig,
  persistWebWorkspaceToConfig,
  persistWebThemeToConfig,
  persistWebConcurrencyToConfig,
  removeWebWorkspaceFromConfig,
} from '../config/write.js';
import {
  DEFAULT_THEME_NAME,
  getAllThemeDefinitions,
  serializableThemeDefinition,
} from '../theme/catalog.js';
import type { PermissionTier } from '../safety/policy.js';
import type { McpServerConfig } from '../tools/mcp.js';
import { buildAskResult, legacyAskQuestions, type AskResult } from '../tools/ask.js';
import { VERSION } from '../version.js';
import type { WebBroadcast } from './events.js';
import { WebOutput } from './output.js';
import { STATUSLINE_DEFAULT } from '../tui/layout.js';
import { getAsset, getIconPng, json, MIME, readBody, readRawBody } from './http-util.js';
import { exportHistoryArchive, importHistoryArchive, sessionJsonl } from './archive.js';
import { buildSessionExport, userPromptTextOf, type ExportFormat, type ExportLocation } from './session-export.js';
import {
  activeLastTurn,
  activePath,
  annotateBranchMessages,
  appendTurn,
  buildBranchTree,
  createEditedTurn,
  finalizeReply,
  locateTurnByMessageIndex,
  parseBranchTree,
  replaceSelectedReply,
  selectBranchVersion,
  type BranchTree,
} from './branches.js';
import {
  writeInboxFile,
  readInboxFile,
  newInboxId,
  type InboxAttachment,
  type InboxItem,
  type InboxMode,
} from '../agent/input-inbox.js';
import {
  popPromptStash,
  pushPromptStash,
  readPromptStash,
  removePromptStash,
  promptStashPath,
  type PromptStashEntry,
} from '../agent/prompt-stash.js';
import { approvals, asks, currentEventSeq, emitEvent, eventsSince, listeners, pendingRegistry, queuedSends, runs, sessions, pendingSnapshot, activeSnapshot, cancelPending, rememberSessionApproval, clearSessionApprovals, listWebNotifications, pushWebNotificationRecord, markWebNotificationsRead, clearReadWebNotifications, syncWebNotificationsFromDisk, startWebNotificationsFileSync, type SessionConfig, type RunningRun, type WebSession } from './state.js';
import { applySuggestedTitle, buildStatus, lastRunReason, maybeAutoTitle } from './status.js';
import { routingOutput, withCurrentOutput } from './routing-output.js';
import { LoginRateLimiter, WebAuth, normalizePairCode } from './auth.js';

// 抽出模块的对外导出保持路径不变（web/index.ts 仍按 './server.js' 引用 routingOutput）
export { routingOutput } from './routing-output.js';


/* ---------------- 认证小工具 ---------------- */

const SESSION_COOKIE = 'omni_session';

function readCookie(req: http.IncomingMessage, name: string): string {
  const raw = new RegExp('(?:^|;\\s*)' + name + '=([^;]*)').exec(req.headers.cookie ?? '')?.[1] ?? '';
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

/** 请求是否经 HTTPS（Cloudflare 隧道会带 x-forwarded-proto） */
function isSecureRequest(req: http.IncomingMessage): boolean {
  const proto = String(req.headers['x-forwarded-proto'] ?? '').split(',')[0]?.trim().toLowerCase();
  if (proto) return proto === 'https';
  return Boolean((req.socket as { encrypted?: boolean }).encrypted);
}

/** 来源 IP（仅本机 cloudflared 等回环代理可采信 cf-connecting-ip；否则用 socket 地址防伪造） */
function clientIp(req: http.IncomingMessage): string {
  const remote = req.socket.remoteAddress ?? '';
  const loopback = remote === '127.0.0.1' || remote === '::1' || remote === '::ffff:127.0.0.1';
  const cf = String(req.headers['cf-connecting-ip'] ?? '').trim();
  if (cf && loopback) return cf;
  return remote || 'unknown';
}

/** 跨站请求判定（Cookie 认证的写操作必须同源；Bearer/小程序无 Origin 不受影响） */
function crossOrigin(req: http.IncomingMessage): boolean {
  if (String(req.headers['sec-fetch-site'] ?? '').toLowerCase() === 'cross-site') return true;
  const origin = req.headers.origin;
  if (!origin) return false;
  try {
    return new URL(origin).host.toLowerCase() !== String(req.headers.host ?? '').toLowerCase();
  } catch {
    return true;
  }
}

function sessionCookie(token: string, maxAgeSec: number, secure: boolean): string {
  return `${SESSION_COOKIE}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${Math.max(0, Math.floor(maxAgeSec))}${secure ? '; Secure' : ''}`;
}

/** 登录页（自包含，无外部资源；深/浅色跟随系统） */
function loginPageHtml(): string {
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="theme-color" content="#0b0b0c">
<title>登录 · Omni</title>
<link rel="icon" type="image/png" href="/icon.png">
<style>
  :root { color-scheme: light dark; --bg:#f6f6f7; --card:#fff; --fg:#17171a; --muted:#6b6b73; --line:#e4e4e8; --accent:#2f6bff; --err:#c62828; }
  @media (prefers-color-scheme: dark) { :root { --bg:#0b0b0c; --card:#151518; --fg:#f2f2f5; --muted:#9a9aa4; --line:#2a2a30; --accent:#6f9bff; --err:#ff6b6b; } }
  * { box-sizing: border-box; }
  html, body { height: 100%; margin: 0; }
  body { background: var(--bg); color: var(--fg); font: 15px/1.5 -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif; display: grid; place-items: center; padding: 24px; }
  .card { width: 100%; max-width: 360px; background: var(--card); border: 1px solid var(--line); border-radius: 18px; padding: 30px 26px 24px; box-shadow: 0 12px 40px rgb(0 0 0 / 8%); }
  .brand { display: flex; align-items: center; gap: 10px; margin-bottom: 22px; }
  .brand img { width: 34px; height: 34px; border-radius: 9px; }
  .brand b { font-size: 18px; letter-spacing: .2px; }
  .brand span { color: var(--muted); font-size: 12px; margin-left: auto; }
  h1 { font-size: 17px; margin: 0 0 4px; font-weight: 600; }
  p.sub { margin: 0 0 20px; color: var(--muted); font-size: 13px; }
  label { display: block; font-size: 12px; color: var(--muted); margin: 14px 0 6px; }
  input { width: 100%; padding: 11px 12px; border: 1px solid var(--line); border-radius: 10px; background: transparent; color: var(--fg); font-size: 16px; outline: none; }
  input:focus { border-color: var(--accent); box-shadow: 0 0 0 3px color-mix(in srgb, var(--accent) 18%, transparent); }
  button { width: 100%; margin-top: 20px; padding: 12px; border: 0; border-radius: 10px; background: var(--accent); color: #fff; font-size: 15px; font-weight: 600; cursor: pointer; }
  button:disabled { opacity: .6; cursor: default; }
  .err { min-height: 20px; margin-top: 12px; color: var(--err); font-size: 13px; }
  .foot { margin-top: 18px; color: var(--muted); font-size: 11.5px; text-align: center; }
</style>
</head>
<body>
<form class="card" id="f">
  <div class="brand"><img src="/icon.png" alt=""><b>omni</b><span>本地 Agent</span></div>
  <h1>登录</h1>
  <p class="sub">输入在电脑上设置的账号密码</p>
  <label for="u">用户名</label>
  <input id="u" name="username" autocomplete="username" autocapitalize="none" spellcheck="false" required autofocus>
  <label for="p">密码</label>
  <input id="p" name="password" type="password" autocomplete="current-password" required>
  <button id="b" type="submit">进入</button>
  <div class="err" id="e"></div>
  <div class="foot">omni web · 账号密码由 <code>omni web auth set</code> 设置</div>
</form>
<script>
  var f = document.getElementById('f'), e = document.getElementById('e'), b = document.getElementById('b');
  var pq = new URLSearchParams(location.search).get('pair');
  if (pq) {
    b.disabled = true;
    e.textContent = '正在配对…';
    fetch('/api/auth/pair/redeem', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code: pq })
    }).then(function (r) {
      return r.json().catch(function () { return {}; }).then(function (j) {
        if (r.ok) { location.replace('/'); return; }
        e.textContent = j.error || '配对失败，请重新生成二维码';
        b.disabled = false;
      });
    }).catch(function () {
      e.textContent = '无法连接服务，请检查网络';
      b.disabled = false;
    });
  }
  f.addEventListener('submit', function (ev) {
    ev.preventDefault();
    e.textContent = '';
    b.disabled = true;
    fetch('/api/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: document.getElementById('u').value, password: document.getElementById('p').value })
    }).then(function (r) {
      return r.json().catch(function () { return {}; }).then(function (j) {
        if (r.ok) { location.replace('/'); return; }
        e.textContent = j.error || ('登录失败（' + r.status + '）');
        b.disabled = false;
      });
    }).catch(function () {
      e.textContent = '无法连接服务，请检查网络';
      b.disabled = false;
    });
  });
</script>
</body>
</html>`;
}

/* ---------------- 服务 ---------------- */
export interface WebServiceOptions {
  ctx: RunContext;
  host?: string;
  port?: number;
  /** 默认端口被占用时自动换用 OS 分配的空闲端口（仅未显式指定 --port 时启用） */
  fallbackPortWhenBusy?: boolean;
  overrides?: ConfigOverrides;
  /** 远程接入令牌（--token / OMNI_WEB_TOKEN）；非回环地址必填 */
  token?: string;
  /** 账号密码认证（webAuth 配置）；配置后所有 /api 请求需登录 */
  auth?: import('../config/index.js').WebAuthConfig;
  /** 即使监听回环也要求存在认证方式（--auth / --tunnel 使用） */
  requireAuth?: boolean;
  /** 一次性配对码（omni pair 生成）：扫码后免密换取会话；单次使用、限时有效 */
  pair?: { code: string; expiresAt: number };
  /** 远程认证前端：认证通过后只代理共享服务，不另外执行 Agent。 */
  sharedProxy?: import('../server/proxy.js').SharedProxyConnection;
}

export async function startWebService(opts: WebServiceOptions): Promise<http.Server> {
  const { ctx } = opts;
  // 共享 Server 工作区 worker（OMNI_INTERNAL_WORKER=1）：保持后端工作区隔离，
  // 只允许该工作区根及其子目录（含 .omni/worktrees）内的会话；本地 web/Electron 不限制。
  const internalWorkspace = process.env.OMNI_INTERNAL_WORKER === '1' && process.env.OMNI_WEB_WORKSPACE
    ? path.resolve(process.env.OMNI_WEB_WORKSPACE)
    : null;
  function assertSessionWorkspace(project: string): void {
    if (!internalWorkspace) return;
    const resolved = path.resolve(project);
    if (resolved === internalWorkspace || resolved.startsWith(internalWorkspace + path.sep)) return;
    throw new Error('该会话属于其它工作区，请先切换工作区');
  }
  let cfg = ctx.cfg;
  const runOpts = ctx.runOpts;
  const overrides = opts.overrides ?? {};
  const host = opts.host ?? '127.0.0.1';
  const port = opts.port ?? 3080;
  // 远程接入（2026-09 FLT）：非回环监听必须有认证方式（fail-closed，防未授权访问 Agent）
  const token = opts.token?.trim() ?? '';
  const loopback = host === '127.0.0.1' || host === 'localhost' || host === '::1';
  const webAuth = opts.auth?.username && opts.auth.passwordHash ? new WebAuth(opts.auth) : null;
  const loginLimiter = new LoginRateLimiter();
  const pairLimiter = new LoginRateLimiter();
  const pair = opts.pair && webAuth
    ? { code: normalizePairCode(opts.pair.code), expiresAt: opts.pair.expiresAt, used: false }
    : null;
  if ((!loopback || opts.requireAuth) && !token && !webAuth) {
    throw new Error(
      '当前监听方式要求认证：先运行 \`omni web auth set\` 设置账号密码，或使用 --token <令牌>（/ OMNI_WEB_TOKEN）'
    );
  }

  /**
   * 会话级运行时（1.0 P0-2 多会话并发）：以共享 runOpts 为原型做 **Object.create
   * 原型链克隆**——未遮蔽的字段（工具链/闸门/模型/配置）实时跟随共享对象（/model、
   * /permission 运行时切换对所有会话生效），每会话独有字段（sessionPath/events/
   * abortSignal/undoStack/interrupt 三件套/showThinking 视图）在克隆上遮蔽隔离。
   * undoStack 需要真实独立实例：对 baseTools 重新包一层 withUndoSnapshot。
   */
  const branchTrees = new Map<string, BranchTree>();
  /** 分支树侧车文件：与会话 JSONL 同目录同名 `.branches.json`（不改变 JSONL 格式） */
  function branchTreeFile(s: WebSession): string | null {
    return s.file ? `${s.file}.branches.json` : null;
  }
  function loadBranchTree(s: WebSession): BranchTree | null {
    const cached = branchTrees.get(s.id);
    if (cached) return cached;
    const p = branchTreeFile(s);
    if (p && existsSync(p)) {
      const parsed = parseBranchTree(readFileSync(p, 'utf8'));
      if (parsed) {
        branchTrees.set(s.id, parsed);
        return parsed;
      }
    }
    return null;
  }
  function ensureBranchTree(s: WebSession): BranchTree {
    const existing = loadBranchTree(s);
    if (existing) return existing;
    const tree = buildBranchTree(persistableMessages(s.messages));
    branchTrees.set(s.id, tree);
    return tree;
  }
  async function saveBranchTree(s: WebSession, tree: BranchTree): Promise<void> {
    branchTrees.set(s.id, tree);
    const p = branchTreeFile(s);
    if (!p) return;
    await writeFile(p, JSON.stringify(tree), 'utf8').catch(() => null);
  }
  async function resetBranchTree(s: WebSession): Promise<void> {
    branchTrees.delete(s.id);
    const p = branchTreeFile(s);
    if (p) await rm(p, { force: true }).catch(() => {});
  }
  /** 切换版本/恢复分支：把当前选中路径写回内存与 JSONL（会话文件保持线性可读）。 */
  async function applyTreeToSession(s: WebSession, tree: BranchTree): Promise<void> {
    const { messages } = activePath(tree);
    s.messages.splice(0, s.messages.length, ...messages);
    if (s.file) await replaceSessionMessages(s.file, s.messages).catch(() => false);
    s.persisted = persistableMessages(s.messages).length;
    s.updated = Date.now();
  }

  /* ---------------- 服务端持久输入队列（OpenCode session/input_inbox 对等） ---------------- */
  const sessionInboxes = new Map<string, InboxItem[]>();
  function inboxFileOf(s: WebSession): string | null {
    return s.file ? `${s.file}.inbox.jsonl` : null;
  }
  function loadInbox(s: WebSession): InboxItem[] {
    const cached = sessionInboxes.get(s.id);
    if (cached) return cached;
    return [];
  }
  async function hydrateInbox(s: WebSession): Promise<InboxItem[]> {
    const cached = sessionInboxes.get(s.id);
    if (cached) return cached;
    const file = inboxFileOf(s);
    const items = file ? await readInboxFile(file) : [];
    sessionInboxes.set(s.id, items);
    return items;
  }
  async function saveInbox(s: WebSession, items: InboxItem[]): Promise<void> {
    sessionInboxes.set(s.id, items);
    const file = inboxFileOf(s);
    if (file) await writeInboxFile(file, items).catch(() => {});
  }
  function inboxOf(s: WebSession): InboxItem[] {
    return loadInbox(s);
  }
  function emitInbox(sid: string, items: InboxItem[]): void {
    emitEvent('inbox.updated', { sessionId: sid, items: items.map(({ sessionId: _sid, ...rest }) => rest) });
  }
  const publicInboxItems = (items: InboxItem[]): Array<Record<string, unknown>> =>
    items.map(({ sessionId: _sid, ...rest }) => rest as Record<string, unknown>);

  let drainingInbox = false;
  /** 消费队列头：原子移除并落盘 → 广播 → 以普通消息启动下一轮（仅完成轮后/空闲时触发）。 */
  async function drainInbox(sid: string): Promise<void> {
    if (drainingInbox) return;
    if (runs.has(sid)) return;
    if (capacityError(sid)) return;
    const s = await ensureSession(sid).catch(() => null);
    if (!s) return;
    const items = await hydrateInbox(s);
    if (items.length === 0) return;
    // TUI 来源（source='tui'）条目由 TUI 客户端自己原子取走后再发送（避免服务端自动出队与
    // TUI 本地 pending 消费双发）；Web/跨会话 /send 条目仍由服务端自动出队。
    const headIdx = items.findIndex((i) => i.source !== 'tui');
    if (headIdx < 0) return;
    drainingInbox = true;
    try {
      const [item] = items.splice(headIdx, 1);
      await saveInbox(s, items);
      emitInbox(sid, items);
      const res = await sendMessage(sid, item.text, {
        quiet: item.source === 'send',
        ...(item.attachments ? { attachments: item.attachments as WebAttachment[] } : {}),
      });
      if (res.error) {
        const cur = inboxOf(s);
        cur.unshift(item);
        await saveInbox(s, cur);
        emitInbox(sid, cur);
        if (item.source === 'send') {
          emitEvent('meta.add', { sessionId: sid, text: `[跨会话消息投递失败] ${res.error}：${item.text.slice(0, 50)}` });
        }
        return;
      }
      if (item.source === 'send') {
        emitEvent('meta.add', { sessionId: sid, text: `[跨会话消息已处理] ${item.text.slice(0, 50)}` });
      }
    } finally {
      drainingInbox = false;
    }
  }

  const sessionRuntimes = new Map<string, RunOptions>();
  const workspaceBaseRuntimes = new Map<string, Promise<RunOptions>>();
  const invalidateSessionRuntimes = (): void => {
    sessionRuntimes.clear(); // 工具链重建（/mcp reconnect）或换工作区后调用
    workspaceBaseRuntimes.clear();
  };
  const configuredRuntimes = new Map<string, Promise<RunOptions>>();
  /** 非当前全局 workspace 会话的基础运行时（按 cwd 缓存；配置/信任/工具链均基于该 cwd） */
  async function workspaceBaseRuntime(cwd: string): Promise<RunOptions> {
    const resolved = path.resolve(cwd);
    if (resolved === path.resolve(process.cwd())) return runOpts;
    let pending = workspaceBaseRuntimes.get(resolved);
    if (!pending) {
      pending = (async () => {
        const baseCtx = prepareRun({ ...overrides }, { allowMissingKey: true, cwd: resolved });
        await attachRuntime(baseCtx, routingOutput as unknown as import('../output/types.js').Output, {
          trust: isTrustedWorkspace(resolved),
          cwd: resolved,
        });
        baseCtx.runOpts.cwd = resolved;
        if (baseCtx.runOpts.context) baseCtx.runOpts.context.cwd = resolved;
        baseCtx.runOpts.onMcpNotify = runOpts.onMcpNotify;
        return baseCtx.runOpts;
      })();
      workspaceBaseRuntimes.set(resolved, pending);
      void pending.catch(() => { workspaceBaseRuntimes.delete(resolved); });
    }
    return pending;
  }
  /** 把会话绑定到指定目录/worktree（持久化到会话 meta.project；运行中拒绝由调用方 guard） */
  async function bindSessionWorkspace(s: WebSession, dir: string): Promise<string> {
    const resolved = path.resolve(dir);
    if (!existsSync(resolved) || !statSync(resolved).isDirectory()) throw new Error('目录不存在或不是文件夹');
    assertSessionWorkspace(resolved);
    s.cwd = resolved;
    // 清除旧 cwd 注入的项目记忆/预载/repo map/技能等脚手架，下一轮按新 cwd 重新注入
    s.messages = stripContextScaffold(s.messages);
    if (s.file) await updateSessionMeta(s.file, { project: resolved });
    sessionRuntimes.delete(s.id);
    configuredRuntimes.delete(s.id);
    return resolved;
  }
  async function runtimeFor(s: WebSession): Promise<RunOptions> {
    const sessionCwd = path.resolve(s.cwd || process.cwd());
    let ro = sessionRuntimes.get(s.id);
    if (ro && path.resolve(ro.cwd ?? process.cwd()) === sessionCwd) return ro;
    if (ro) { sessionRuntimes.delete(s.id); configuredRuntimes.delete(s.id); }
    if (s.config && Object.keys(s.config).length) {
      const existing = configuredRuntimes.get(s.id);
      if (existing) return existing;
      const pending = (async () => {
        const { cwd: _cfgCwd, ...sessionOverrides } = s.config!;
        const sessionCtx = prepareRun({ ...overrides, ...sessionOverrides }, { allowMissingKey: true, cwd: sessionCwd });
        // ConfigOverrides 是 CLI 参数形状，permission 等运行选项不能靠 loadConfig 展开。
        const sessionConfig = s.config!;
        for (const key of ['maxSteps', 'permission', 'reasoningEffort', 'showThinking', 'contextLimit', 'autoReview'] as const) {
          if (sessionConfig[key] !== undefined) Object.assign(sessionCtx.cfg, { [key]: sessionConfig[key] });
        }
        sessionCtx.runOpts.maxSteps = sessionCtx.cfg.maxSteps;
        sessionCtx.runOpts.showThinking = sessionCtx.cfg.showThinking;
        const out = new WebOutput(s.id, broadcast, pendingRegistry, () => sessionCtx.runOpts.showThinking ?? true, s.config?.model);
        await attachRuntime(sessionCtx, out, { trust: isTrustedWorkspace(sessionCwd), cwd: sessionCwd });
        sessionCtx.runOpts.cwd = sessionCwd;
        if (sessionCtx.runOpts.context) sessionCtx.runOpts.context.cwd = sessionCwd;
        sessionCtx.runOpts.onMcpNotify = runOpts.onMcpNotify;
        sessionCtx.runOpts.sessionPath = s.file ?? undefined;
        sessionCtx.runOpts.planMode = s.config?.planMode ?? false;
        if (s.config?.allowedTools) { const allowed = new Set(s.config.allowedTools); sessionCtx.runOpts.tools = sessionCtx.runOpts.tools.filter((t) => allowed.has(t.name)); }
        if (s.config?.outputSchema) sessionCtx.runOpts.systemNote = `\n[输出要求] 请以单个 JSON 对象回答，严格符合如下 JSON Schema：\n${JSON.stringify(s.config.outputSchema)}`;
        if (s.config?.contextLimit && sessionCtx.runOpts.context) sessionCtx.runOpts.context.contextLimit = s.config.contextLimit;
        sessionRuntimes.set(s.id, sessionCtx.runOpts);
        return sessionCtx.runOpts;
      })();
      configuredRuntimes.set(s.id, pending);
      try { return await pending; } finally { configuredRuntimes.delete(s.id); }
    }
    const baseOpts = await workspaceBaseRuntime(sessionCwd);
    const undo = new UndoStack();
    // 基础工具（静态 + delegate + ask/todo/webfetch/diagnose/skill）重包撤销快照；
    // MCP 工具无文件副作用，直接复用当前句柄构建
    const baseWrapped = (baseOpts.baseTools ?? []).map((t) => withUndoSnapshot(t, undo));
    const mcpTools = buildMcpTools(baseOpts.mcpHandles ?? []);
    ro = Object.assign(Object.create(baseOpts), {
      cwd: sessionCwd,
      undoStack: undo,
      tools: [...baseWrapped, ...mcpTools],
      sessionPath: s.file ?? undefined,
      // 子代理状态必须每会话独立：不能继承共享 base 的注册表/停止表/后台结果队列。
      subagentStops: new Map(),
      subagentRegistry: undefined,
      backgroundResults: [],
      ...(baseOpts.context ? { context: { ...baseOpts.context, cwd: sessionCwd } } : {}),
    }) as RunOptions;
    // 每会话独立安全闸：/permission 只切换该会话 clone 的 tier，不能改共享 base 闸门
    // 影响其它会话的子代理/任务（delegate 从 ToolContext.runOpts.safetyGate 读取）。
    ro.safetyGate = new Safety({
      tier: ro.permission ?? 'safe',
      audit: ro.auditLog ?? true,
      requestApproval: (req) => ro.requestApproval?.(req) ?? false,
      summarize: formatToolCall,
      dangerousPatterns: (baseOpts.cfg ?? cfg).dangerousPatterns,
      hooks: ro.hooks,
      autoReview: ro.autoReview,
    });
    sessionRuntimes.set(s.id, ro);
    return ro;
  }

  const messageRequests = new RequestLedger<{ error?: string }>();
  function sanitizeSessionConfig(raw: unknown): SessionConfig | undefined {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
    const value = raw as Record<string, unknown>;
    const out: SessionConfig = {};
    if (typeof value.model === 'string') {
      if (!(runOpts.models ?? []).some((m) => m.name === value.model)) throw new Error('模型未在服务端配置中注册');
      out.model = value.model;
    }
    if (Number.isInteger(value.maxSteps) && Number(value.maxSteps) > 0 && Number(value.maxSteps) <= 10000) out.maxSteps = Number(value.maxSteps);
    if (['full', 'safe', 'ask', 'read'].includes(String(value.permission))) out.permission = runOpts.trusted === false ? 'read' : value.permission as SessionConfig['permission'];
    if (typeof value.reasoningEffort === 'string' && value.reasoningEffort.length <= 64) out.reasoningEffort = value.reasoningEffort;
    if (typeof value.showThinking === 'boolean') out.showThinking = value.showThinking;
    if (typeof value.planMode === 'boolean') out.planMode = value.planMode;
    if (typeof value.ephemeral === 'boolean') out.ephemeral = value.ephemeral;
    if (typeof value.autoReview === 'boolean') out.autoReview = value.autoReview;
    if (typeof value.autoTitle === 'boolean') out.autoTitle = value.autoTitle;
    if (Array.isArray(value.allowedTools) && value.allowedTools.length <= 256 && value.allowedTools.every((v) => typeof v === 'string' && v.length < 200)) out.allowedTools = value.allowedTools;
    if (value.outputSchema && typeof value.outputSchema === 'object' && !Array.isArray(value.outputSchema) && JSON.stringify(value.outputSchema).length <= 100000) out.outputSchema = value.outputSchema as Record<string, unknown>;
    if (Number.isSafeInteger(value.contextLimit) && Number(value.contextLimit) > 0) out.contextLimit = Number(value.contextLimit);
    if (typeof value.cwd === 'string' && value.cwd.trim()) {
      const resolved = path.resolve(value.cwd.trim());
      if (!existsSync(resolved) || !statSync(resolved).isDirectory()) throw new Error('工作目录不存在或不是文件夹');
      out.cwd = resolved;
    }
    return out;
  }

  /**
   * MCP 发现（含 elicitation/sampling 反向请求处理器，2026-07-28）：
   * /mcp add|remove|reconnect 与 registry 安装路径共用；sampling 用当前模型运行时。
   */
  const discoverMcpWithHandlers = (servers?: Record<string, McpServerConfig>) =>
    discoverMcpServers(
      servers,
      createMcpHandlers({
        client: runOpts.modelRuntime?.client ?? ctx.client,
        model: runOpts.modelRuntime?.model ?? ctx.cfg.model,
        askUser: runOpts.askUser,
        onNotify: (serverName, method, params) => { runOpts.onMcpNotify?.(serverName, method, params); },
      })
    );

  /** 容量判定：全局并发上限（cfg.webConcurrency，默认 3）+ 每会话 1 个 */
  function capacityError(sessionId: string): string | null {    if (runs.has(sessionId)) return '当前会话正在运行，可点击「取消」';
    const max = Math.max(1, cfg.webConcurrency ?? 3);
    if (runs.size >= max) return `已达并发上限（${max} 个会话同时运行）——等待任一完成后再试`;
    return null;
  }

  /**
   * 消费排队的跨会话消息（第六节 P2 轻量多会话协调）：容量空闲时逐条执行
   * （目标会话载入 → 追加消息 → runAgent → 本轮新增落盘）。结果广播 meta 提示。
   */
  let drainingSends = false;
  const drainQueuedSends = async (): Promise<void> => {
    if (drainingSends) return;
    drainingSends = true;
    try {
      while (queuedSends.length > 0) {
        const job = queuedSends[0]!;
        if (runs.has(job.targetId)) break; // 目标会话正忙：等下一轮 drain
        if (capacityError(job.targetId)) break; // 无空位：等
        queuedSends.shift();
        try {
          const loaded = await ensureSession(job.targetId).catch(() => null);
          if (!loaded) {
            emitEvent('meta.add', { sessionId: job.targetId, text: `[跨会话消息投递失败] 会话不存在：${job.text.slice(0, 50)}` });
            continue;
          }
          const res = await sendMessage(job.targetId, job.text, { quiet: true });
          if (res.error) {
            emitEvent('meta.add', { sessionId: job.targetId, text: `[跨会话消息投递失败] ${res.error}：${job.text.slice(0, 50)}` });
          } else {
            emitEvent('meta.add', { sessionId: job.targetId, text: `[跨会话消息已处理] ${job.text.slice(0, 50)}` });
          }
        } catch (err) {
          emitEvent('meta.add', { sessionId: job.targetId, text: `[跨会话消息投递失败] ${err instanceof Error ? err.message : String(err)}` });
        }
        // sendMessage 同步启动后台 run；给 drains 下一轮容量判断留出状态。
        if (runs.size > 0 && queuedSends.length > 0) {
          // 后续同目标/容量满时下轮循环会 break；由 run.end 再触发 drain。
          if (capacityError(queuedSends[0]!.targetId)) break;
        }
      }
    } finally {
      drainingSends = false;
    }
  };

  const broadcast: WebBroadcast = (type, data) => emitEvent(type, data);

  /** 子代理记录 → JSON（REST /api/tasks 序列化；transcript 不下发——明细 items 足够展示） */
  const serializeTask = (r: SubagentRecord, reg?: SubagentRegistry): Record<string, unknown> => ({
    id: r.id,
    parentId: r.parentId,
    depth: r.depth,
    name: r.name,
    agent: r.agent ?? null,
    model: r.model ?? null,
    effort: r.effort ?? null,
    task: r.task,
    status: r.status,
    steps: r.steps,
    maxSteps: r.maxSteps,
    startedAt: r.startedAt,
    endedAt: r.endedAt ?? null,
    durationMs: (r.endedAt ?? Date.now()) - r.startedAt,
    seq: r.seq ?? null,
    cwd: r.cwd ?? null,
    worktreeBranch: r.worktreeBranch ?? null,
    dropped: r.dropped,
    resumed: r.resumed === true,
    result: r.result ?? null,
    resumable: !!(reg?.get(r.id)?.resume),
    items: r.items,
  });

  /** 前端 `+` 文件/图片选择器提交的附件（D11：扩展 POST /api/sessions/:id/messages 的 body） */
  type WebAttachment = {
    kind: 'image' | 'text' | 'path';
    name?: string;
    dataUrl?: string; // image：data:image/… base64
    content?: string; // text：读取后的内容（前端已截断 30KB）
    path?: string; // path：占位文件名
  };

  /** 校验附件：非法项静默丢弃（dataUrl 必须以 data:image/ 开头且 ≤8MB 防超长 body） */
  function sanitizeAttachments(atts: WebAttachment[] | undefined): WebAttachment[] {
    if (!Array.isArray(atts)) return [];
    return atts.filter((a) => {
      if (!a || typeof a !== 'object') return false;
      if (a.kind === 'image') {
        return typeof a.dataUrl === 'string' && a.dataUrl.startsWith('data:image/') && a.dataUrl.length <= 8 * 1024 * 1024;
      }
      if (a.kind === 'text') return typeof a.content === 'string' && a.content.length > 0;
      if (a.kind === 'path') return true;
      return false;
    });
  }

  /** 组装用户消息 content：无附件 → 原字符串（完全向后兼容）；有附件 → content 数组。
   *  UserPromptSubmit hook 改写的仍是文本部分（prompt），附件 part 原样保留（hook 后追加）。 */
  function buildUserContent(prompt: string, atts: WebAttachment[]): string | ChatCompletionContentPart[] {
    if (!atts.length) return prompt;
    const parts: ChatCompletionContentPart[] = [];
    for (const a of atts) {
      const name = a.name || '附件';
      if (a.kind === 'image') {
        parts.push({ type: 'image_url', image_url: { url: a.dataUrl! } });
      } else if (a.kind === 'text') {
        parts.push({ type: 'text', text: `【附件：${name}】\n${a.content}` });
      } else {
        parts.push({ type: 'text', text: `[附件：${name}（二进制/不支持，路径已提供，可用 read_file 读取）]` });
      }
    }
    if (prompt.trim()) parts.push({ type: 'text', text: prompt });
    return parts;
  }

  /** 从已持久化的用户 content 恢复附件（编辑/重新生成时保留原附件；主文本由编辑框单独提交） */
  function attachmentsFromUserContent(content: ChatCompletionMessageParam['content']): WebAttachment[] {
    if (!Array.isArray(content)) return [];
    const out: WebAttachment[] = [];
    for (const part of content as ChatCompletionContentPart[]) {
      if (part.type === 'image_url' && part.image_url?.url?.startsWith('data:image/')) {
        out.push({ kind: 'image', dataUrl: part.image_url.url });
      } else if (part.type === 'text' && typeof part.text === 'string') {
        const textPart = part.text;
        const attach = /^【附件：([^\n】]+)】\n([\s\S]*)$/.exec(textPart);
        if (attach) {
          out.push({ kind: 'text', name: attach[1], content: attach[2] });
          continue;
        }
        const binary = /^\[附件：(.+?)（二进制\/不支持，路径已提供，可用 read_file 读取）\]$/.exec(textPart);
        if (binary) out.push({ kind: 'path', name: binary[1] });
      }
    }
    return out;
  }

  /** 发送消息 → 启动一轮 Agent 运行（后台执行，事件经 SSE 推送）。
   *  1.0 P0-2：并发安全——每会话一个运行句柄 + 原型链克隆的会话级 runOpts。 */
  async function sendMessage(
    sessionId: string,
    text: string,
    o: {
      quiet?: boolean;
      attachments?: WebAttachment[];
      shell?: boolean;
      existingUser?: boolean;
      /** 继续生成（DeepSeek chat-demo continueReply 对等）：前缀已在调用方从会话移除并截断 JSONL，
       *  这里带前缀重发，loop 新流只产出续写并把前缀拼回同一条 assistant。 */
      continueFrom?: { prefix: string; index: number; previous: ChatCompletionMessageParam };
      /** 消息版本分支（DeepSeek chat-demo branches 对等）：edit=新建同级用户 Turn，
       *  regenerate=为当前 Turn 新增回复版本并选中。调用方已把会话截断到对应前缀。 */
      branch?: { type: 'edit'; targetTurnId: string } | { type: 'regenerate'; turnId: string };
    } = {}
  ): Promise<{ error?: string }> {
    // /send 等跨会话排队目标可能尚未在内存（服务重启后）；按需从磁盘载入。
    const s = sessions.get(sessionId) ?? await ensureSession(sessionId).catch(() => null);
    if (!s) return { error: '会话不存在' };
    const capErr = capacityError(sessionId);
    if (capErr) return { error: capErr };
    const atts = sanitizeAttachments(o.attachments);
    if (!o.existingUser && !o.continueFrom && !text.trim() && !atts.length) return { error: '消息为空' };

    const controller = new AbortController();
    const run: RunningRun = { sessionId, controller, interruptText: null };
    runs.set(sessionId, run);
    let ro: RunOptions;
    try { ro = await runtimeFor(s); } catch (err) { runs.delete(sessionId); throw err; }
    s.updated = Date.now();

    // 会话私有字段落在本运行的克隆上（共享 runOpts 不被污染）
    ro.sessionPath = s.file ?? undefined;
    ro.events = await EventRecorder.open(s.file ?? null, (event) => broadcast('trajectory', { sessionId, event }));
    ro.abortSignal = controller.signal;
    ro.takeInterrupt = () => {
      const t = run.interruptText;
      run.interruptText = null;
      return t;
    };
    ro.interruptPending = () => run.interruptText !== null;
    ro.rearmAbort = () => {
      const newController = new AbortController();
      run.controller = newController;
      ro.abortSignal = newController.signal;
    };
    // 子代理独立停止（1.0 可视化）：delegate.execute 把 per-subagent abort 注册在
    // **共享** runOpts.subagentStops（key = 工具配对 seq）；这里把触发接到 REST 路由——
    // 只停指定子代理，不影响整轮运行/其它并行卡片
    ro.stopSubagent = (seq: number) => {
      const stop = ro.subagentStops?.get(seq) ?? runOpts.subagentStops?.get(seq);
      if (stop) {
        stop();
        ro.subagentStops?.delete(seq);
        runOpts.subagentStops?.delete(seq);
      }
    };

    // 消息版本分支（仅当该会话已启用分支树/正在做分支操作时维护；普通旧会话按需在首次编辑时迁移）
    const branchTree = loadBranchTree(s);
    let pendingBranch: { type: 'new' | 'edit' | 'regenerate' | 'continue'; turnId: string; replyStart: number } | null = null;
    let branchChanged = false;

    const output = new WebOutput(sessionId, broadcast, pendingRegistry, () => ro.showThinking ?? true, ro.modelRuntime?.model);
    ro.onBackgroundResult = (r) => output.onBackgroundSubagentDone?.(r);
    ro.requestApproval = output.requestApproval.bind(output);
    ro.askUser = output.askUser.bind(output);
    ro.askQuestions = output.askQuestions.bind(output);

    // 继续生成（DeepSeek chat-demo 对等）：prefix 作为末尾 assistant 发给模型（loop 负责），
    // 续写只输出增量；服务端累计增量，异常/取消且 loop 未落消息时把「前缀+已输出」恢复为一条回复。
    let continuedText = '';
    const continueBaseCount = o.continueFrom ? persistableMessages(s.messages).length : -1;
    if (o.continueFrom) {
      ro.continuePrefix = o.continueFrom.prefix;
      ro.tools = []; // 续写为纯文本继续，不进入工具调用（chat-demo 含工具块的回复不允许续写）
      const emitAnswer = output.onAnswer.bind(output);
      output.onAnswer = (delta: string) => {
        continuedText += delta;
        emitAnswer(delta);
      };
    }

    // 广播运行状态（客户端据此按会话显示取消按钮 / 其它会话可继续发送）
    void broadcast('status', { ...(await buildStatus(ro)), sessionId });
    if (o.continueFrom) {
      broadcast('continue.start', {
        sessionId,
        messageIndex: o.continueFrom.index,
        prefix: o.continueFrom.prefix,
      });
    }

    // Hooks：UserPromptSubmit——hook 返回 updatedPrompt 可改写 prompt（重新生成沿用原问题，不重复触发）
    let prompt = text;
    if (!o.existingUser && !o.continueFrom && ro.hooks?.has('UserPromptSubmit')) {
      try {
        prompt = (await withCurrentOutput(output, () => ro.hooks!.userPromptSubmit(text))).prompt;
      } catch {
        prompt = text;
      }
    }

    if (!o.existingUser && !o.continueFrom) {
      s.messages.push({ role: 'user', content: buildUserContent(o.shell ? `!${prompt}` : prompt, atts) });
      if (!o.quiet) output.onUserMessage(o.shell ? `!${prompt}` : prompt); // 排队跨会话消息不在当前对话流回显
      // 会话检查点（/rewind 数据源）：每轮用户消息提交后快照工作区修改文件（存盘，
      // 附带 msgCount 供 chat/both 对话回滚）；失败静默不打扰对话
      await createCheckpoint(s.file ?? undefined, prompt, s.cwd, persistableMessages(s.messages).length).catch(() => null);
    }

    // 分支树挂载：记录本轮 Turn / 编辑新版本 / 重新生成目标（回复版本在运行结束 finalize 注册）
    if (branchTree && !o.shell) {
      if (o.continueFrom) {
        const lastTurn = activeLastTurn(branchTree);
        const lastEntry = lastTurn ? activePath(branchTree).entries.find((e) => e.turn.id === lastTurn.id) : undefined;
        if (lastTurn) {
          // 续写保留该轮回复中层工具消息（user 之后全部消息），仅替换末尾 assistant 前缀
          pendingBranch = {
            type: 'continue',
            turnId: lastTurn.id,
            replyStart: lastEntry ? lastEntry.userIndex + 1 : persistableMessages(s.messages).length,
          };
        }
      } else if (o.branch?.type === 'edit') {
        const userMsg = s.messages[s.messages.length - 1]!;
        const newTurnId = createEditedTurn(branchTree, o.branch.targetTurnId, userMsg);
        if (newTurnId) {
          pendingBranch = { type: 'edit', turnId: newTurnId, replyStart: persistableMessages(s.messages).length };
          await saveBranchTree(s, branchTree);
        }
      } else if (o.branch?.type === 'regenerate') {
        pendingBranch = { type: 'regenerate', turnId: o.branch.turnId, replyStart: persistableMessages(s.messages).length };
      } else if (!o.existingUser) {
        const userMsg = s.messages[s.messages.length - 1]!;
        const newTurnId = appendTurn(branchTree, userMsg);
        pendingBranch = { type: 'new', turnId: newTurnId, replyStart: persistableMessages(s.messages).length };
        await saveBranchTree(s, branchTree);
      }
    }

    // 后台运行：事件流经 broadcast 推给客户端，REST 路由立即返回 202
    // 模型流内建议标题（DeepSeek message_delta.title）：首轮空标题会话直接落盘并广播
    if (!o.shell) ro.onSuggestedTitle = (title) => { applySuggestedTitle(s, title); };
    void withCurrentOutput(output, async () => {
      const client = ro.modelRuntime!.client;
      const model = ro.modelRuntime!.model;
      let failureReason: string | undefined;
      try {
        if (o.shell) {
          await runShell(s, prompt, ro, output);
        } else {
        await prepareContext(client, model, s.messages, ro.context ?? {}, ro.events);
        await runAgent(client, model, s.messages, ro, output);
        }
      } catch (err) {
        failureReason = 'error';
        output.onRequestFailed(err);
      } finally {
        // 继续生成异常/取消且 loop 未追加 assistant（半截不入上下文）：恢复原回复；
        // 已流出部分续写则把「前缀+续写」作为一条 assistant 回复保留（与 DeepSeek 行为一致）
        if (o.continueFrom && persistableMessages(s.messages).length === continueBaseCount) {
          const previous = o.continueFrom.previous as unknown as Record<string, unknown>;
          const restored = continuedText
            ? { ...previous, content: o.continueFrom.prefix + continuedText }
            : previous;
          s.messages.push(restored as unknown as ChatCompletionMessageParam);
        }
        // 持久化本轮新增消息（可落盘过滤脚手架 system；摘要压缩后头部被替换 → 重置增量起点）
        const persistable = persistableMessages(s.messages);
        if (s.persisted > persistable.length) s.persisted = 0;
        if (s.file && persistable.length > s.persisted) {
          await appendSessionMessages(s.file, persistable.slice(s.persisted)).catch(() => {});
        }
        s.persisted = persistable.length;
        // 分支树收尾：新回复注册为版本并选中；继续生成替换当前版本内容；
        // 重新生成失败/取消且无新回复时沿旧选中版本恢复会话（旧回答不丢）。
        if (pendingBranch && branchTree) {
          const allPersist = persistableMessages(s.messages);
          if (pendingBranch.type === 'continue') {
            replaceSelectedReply(branchTree, pendingBranch.turnId, allPersist.slice(pendingBranch.replyStart));
          } else {
            const replyMsgs = allPersist.slice(pendingBranch.replyStart);
            if (pendingBranch.type === 'regenerate' && replyMsgs.length === 0) {
              await applyTreeToSession(s, branchTree);
            } else if (replyMsgs.length > 0) {
              finalizeReply(branchTree, pendingBranch.turnId, replyMsgs);
            }
          }
          await saveBranchTree(s, branchTree);
          branchChanged = true;
        }
        if (ro.events) await ro.events.flush().catch(() => {});
        if (s.file) await finalizeSession(s.file).catch(() => {});

        // 运行结束后自动生成标题（首轮）
        if (!o.shell && s.config?.autoTitle !== false) maybeAutoTitle(s, ro.modelRuntime!.client, ro.modelRuntime!.model, cfg.language);

        const reason = failureReason ?? (run.controller.signal.aborted ? 'aborted' : lastRunReason(ro.events));
        runs.delete(sessionId);
        cancelPending(sessionId);
        broadcast('run.end', { sessionId, reason });
        if (branchChanged) broadcast('branch.changed', { sessionId });
        void broadcast('status', { ...(await buildStatus(ro)), sessionId });
        // 空闲容量：消费排队跨会话消息 / 收件箱任务
        void drainQueuedSends();
        if (reason === 'completed') queueMicrotask(() => { void drainInbox(sessionId); });
      }
    });

    return {};
  }

  async function runShell(s: WebSession, command: string, ro: RunOptions, output: WebOutput): Promise<void> {
    const tool = ro.tools.find((t) => t.name === 'run_command');
    if (!tool) throw new Error('当前工具白名单不允许 run_command');
    const turn = ro.events?.turnStart() ?? 0;
    const callId = `shell-${randomUUID()}`;
    const args = { command, __userShell: true };
    ro.events?.user(`!${command}`);
    ro.events?.toolCall(turn, callId, tool.name, JSON.stringify({ command }));
    output.onToolStep(0, 1, tool.name, `$ ${command}`, args, 0);
    let input: Record<string, unknown> = { command };
    const before = await ro.hooks?.preToolUse(tool.name, input);
    if (before?.updatedInput) input = { ...input, ...before.updatedInput };
    const gate = new Safety({ tier: ro.permission ?? 'safe', audit: ro.auditLog ?? true,
      requestApproval: ro.requestApproval, dangerousPatterns: ro.cfg?.dangerousPatterns,
      hooks: ro.hooks, autoReview: ro.autoReview, summarize: formatToolCall });
    const decision = before && !before.allow ? { allow: false, reason: before.reason } : await gate.gate(tool, input);
    let result: string;
    if (ro.abortSignal?.aborted) result = '已取消';
    else if (!decision.allow) result = `已拦截：${decision.reason ?? '权限限制'}`;
    else result = await tool.execute(input, { cwd: s.cwd, sessionPath: s.file ?? undefined, toolSeq: 0,
      onCommandOutput: (line, isError) => { if (!ro.abortSignal?.aborted) output.onCommandOutput(line, isError, 0); } });
    const ok = !/^(错误|执行失败|已拦截|已取消)/.test(result);
    s.messages.push({ role: 'assistant', content: null, tool_calls: [{ id: callId, type: 'function', function: { name: tool.name, arguments: JSON.stringify(input) } }] }, { role: 'tool', tool_call_id: callId, content: result });
    output.onToolOutput(result, 0);
    const totalLines = result.split('\n').filter((line) => line.trim() && !isExitCodeZeroLine(line)).length;
    output.onToolResult(ok, result.length, previewOutput(result), undefined, 0, totalLines);
    ro.events?.toolResult(callId, ok, result.length);
    ro.events?.turnEnd(ro.abortSignal?.aborted ? 'aborted' : ok ? 'completed' : 'error');
    if (ro.hooks?.has('PostToolUse')) await ro.hooks.postToolUse(tool.name, input, result);
  }

  /** /model 切换：按端点重建客户端并更新共享 modelRuntime（主循环/子代理同步） */
  async function switchModel(name: string, target?: RunOptions): Promise<boolean> {
    const active = target ?? runOpts;
    const config = active.cfg ?? cfg;
    const ep = (active.models ?? []).find((m) => m.name === name);
    if (!ep) return false;
    try {
      const client = createClient(ep, ep.apiKey ?? config.apiKey ?? '');
      active.modelRuntime = { client, model: name };
      active.reasoningEffort = ep.reasoningEffort ?? config.reasoningEffort;
      active.reasoningEffortOptions = ep.reasoningEffortOptions ?? config.reasoningEffortOptions;
      active.activeVariant = ep.variant; // 命名 variant 随端点带出（1.0 P0-3）
      // 压缩预算跟随新模型（手动覆盖（/context <档位>）优先；数据源自动档：未知模型清空不误压）
      if (active.context) active.context.contextLimit = resolveContextLimit(config.contextLimit, ep.limit?.context);
    } catch {
      return false;
    }
    void broadcast('status', await buildStatus(active));
    return true;
  }

  /** 按模型名重建当前运行时客户端（端点字段变化时）；失败保持现状 */
  function rebuildRuntimeFor(modelName: string): void {
    const ep = (runOpts.models ?? []).find((m) => m.name === modelName);
    if (!ep) return;
    try {
      const client = createClient(
        {
          name: modelName,
          baseURL: ep.baseURL ?? cfg.baseURL,
          apiKey: ep.apiKey ?? cfg.apiKey,
          userAgent: ep.userAgent ?? cfg.userAgent,
          headers: ep.headers,
        },
        ep.apiKey ?? cfg.apiKey ?? ''
      );
      runOpts.modelRuntime = { client, model: modelName };
    } catch {
      // 失败保持现状
    }
  }

  /* ---------------- providers 运行时同步（设置 → 模型配置：一个端点配置多个模型） ---------------- */

  /** 同步 provider 级字段到所有属于该 provider 的扁平模型；当前模型端点变化 → 重建 client */
  function syncProviderFields(
    provider: string,
    fields: { baseURL?: string; apiKey?: string; userAgent?: string; headers?: Record<string, string> | null }
  ): void {
    if (!runOpts.models) return;
    let needRebuild = false;
    runOpts.models.forEach((m, i) => {
      if (m.provider !== provider) return;
      const next: Record<string, unknown> = { ...runOpts.models![i] };
      if (fields.baseURL !== undefined) next.baseURL = fields.baseURL;
      if (fields.apiKey !== undefined) next.apiKey = fields.apiKey;
      if (fields.userAgent !== undefined) next.userAgent = fields.userAgent;
      // headers：对象 = 替换（含占位符原样保留）；null/空 = 清除
      if (fields.headers !== undefined) {
        if (fields.headers && Object.keys(fields.headers).length > 0) next.headers = fields.headers;
        else delete next.headers;
      }
      runOpts.models![i] = next as never;
      if (fields.baseURL !== undefined || fields.apiKey !== undefined || fields.userAgent !== undefined || fields.headers !== undefined) {
        needRebuild = true;
      }
    });
    if (needRebuild) {
      const cur = runOpts.modelRuntime?.model ?? '';
      if (runOpts.models.some((m) => m.name === cur && m.provider === provider)) rebuildRuntimeFor(cur);
    }
  }

  /** 把一个 provider 模型条目加入运行时扁平表（按 config 同款 key 策略：冲突 → provider/name） */
  function addProviderModelToRunOpts(provider: string, modelName: string, entry: Record<string, unknown>): string {
    if (!runOpts.models) return '';
    const collides = runOpts.models.some((m) => m.name === modelName && !m.provider);
    const key = collides ? `${provider}/${modelName}` : modelName;
    const idx = runOpts.models.findIndex((m) => m.name === key);
    if (idx >= 0) runOpts.models[idx] = { ...runOpts.models[idx], ...entry, name: key } as never;
    else runOpts.models.push({ name: key, ...entry } as never);
    return key;
  }

  /** 删除运行时扁平表中属于某 provider 的全部条目（或单个模型）；当前模型被删 → 回退剩余首个 */
  function removeProviderFromRunOpts(provider: string, modelName?: string): void {
    if (!runOpts.models) return;
    const targets = modelName
      ? runOpts.models.filter((m) => m.provider === provider && (m.name === modelName || m.name === `${provider}/${modelName}`))
      : runOpts.models.filter((m) => m.provider === provider);
    const cur = runOpts.modelRuntime?.model ?? '';
    const removingCurrent = targets.some((m) => m.name === cur);
    runOpts.models = runOpts.models.filter((m) => !targets.includes(m));
    if (removingCurrent && runOpts.models.length > 0) {
      void switchModel(runOpts.models[0].name);
    }
  }

  /** 镜像 provider 改动到 runOpts.cfg.providers（buildStatus 数据源；mutate 返回 null = 删除该 provider） */
  function syncCfgProvider(
    provider: string,
    mutate: (p: Record<string, unknown> | undefined) => Record<string, unknown> | null
  ): void {
    const provs = ((runOpts.cfg?.providers ?? {}) as Record<string, Record<string, unknown>>);
    const next = { ...provs };
    const res = mutate(next[provider]);
    if (res) next[provider] = res;
    else delete next[provider];
    if (runOpts.cfg) (runOpts.cfg as { providers?: unknown }).providers = next;
  }

  /** 切换工作目录（chdir + 重建 ctx/runOpts），失败回滚并抛出。
   *  供 /api/workspace、/api/git/worktree 与 /api/workspace/remove 共用。 */
  async function switchWorkspaceInternal(dir: string): Promise<void> {
    const prev = process.cwd();
    try {
      process.chdir(dir);
      const newCtx = prepareRun(overrides);
      const oldMcp = (runOpts as { mcpServers?: unknown }).mcpServers;
      if (oldMcp && typeof oldMcp === 'object' && Object.keys(oldMcp).length > 0) {
        await import('../tools/mcp.js').then((m) => m.closeMcpClients()).catch(() => {});
      }
      await attachRuntime(newCtx, routingOutput as unknown as import('../output/types.js').Output, {
        trust: isTrustedWorkspace(dir),
      });
      ctx.cfg = newCtx.cfg;
      Object.assign(runOpts, newCtx.runOpts);
      cfg = newCtx.cfg;
      invalidateSessionRuntimes(); // 换工作区后所有会话级运行时（工具链/撤销栈）重建
    } catch (e) {
      try {
        if (prev) process.chdir(prev);
      } catch {
        // 回滚失败（极少）——保持现状
      }
      throw e;
    }
  }

  /** 执行 / 命令（复用 CLI 全部命令逻辑），返回输出行数组。
   *  s = null 表示无会话上下文（/status /model 等仍可用）。 */
  async function runSlashCommand(
    cmd: string,
    s: WebSession | null,
  ): Promise<{ lines: string[]; prompt?: string }> {
    const commandOptions = s ? await runtimeFor(s) : runOpts;
    const lines: string[] = [];
    const client = commandOptions.modelRuntime?.client;
    const model = commandOptions.modelRuntime?.model ?? cfg.model;
    const messages = s?.messages ?? [];
    const commandCwd = s ? path.resolve(s.cwd) : process.cwd();

    const add = (t: string) => lines.push(t);

    // -- 不需要 LLM 的命令 --

    if (cmd === '/help' || cmd.startsWith('/help ')) {
      // 顶层 /help 已移入 /settings help：保留迁移提示
      add('帮助已移入 /settings help（设置 → 帮助页同理可用）');
      return { lines };
    }

    if (cmd === '/clear') {
      if (!s) { add('（无当前会话）'); return { lines }; }
      // 磁盘同步重写为仅 meta：否则重启或其它终端读文件会“复活”已清上下文/旧轨迹。
      if (s.file) await replaceSessionMessages(s.file, []).catch(() => false);
      await resetBranchTree(s);
      await saveInbox(s, []).catch(() => {});
      s.messages.length = 0;
      s.persisted = 0;
      commandOptions.hooks?.resetSessionStart();
      // 广播 clear 事件 → 前端清空消息流
      emitEvent('clear', { sessionId: s.id });
      add('已清空上下文，开始新一轮对话。');
      return { lines };
    }

    if (cmd === '/plan') {
      commandOptions.planMode = !commandOptions.planMode;
      add(commandOptions.planMode ? '已进入计划模式（只读调研，不会修改文件；/plan 退出）。' : '已退出计划模式（可正常修改文件/执行命令）。');
      return { lines };
    }

    if (cmd === '/team' || cmd.startsWith('/team ')) {
      // Team 任务看板（2026-09 DYN）：共享任务列表 + 未投递消息 + 后台子代理
      const board = commandOptions.team;
      if (!board || board.tasks.length === 0) {
        add('任务看板为空（多代理协作时主代理会建任务；/orchestrate <任务> 走动态工作流）。');
      } else {
        const done = board.tasks.filter((x) => x.status === 'completed').length;
        add(`任务看板（${done}/${board.tasks.length} 完成）：`);
        for (const line of board.summaryLines()) add(line);
      }
      const pending = board?.pendingCount('main') ?? 0;
      if (pending > 0) add(`未投递消息：${pending} 条（主循环下一步注入）`);
      return { lines };
    }

    if (cmd === '/tasks' || cmd.startsWith('/tasks ')) {
      // 子代理任务中心（Agent View，1.0 完整版）：列出本次会话全部子代理（含编排 worker），
      // 支持 show/resume/stop；Web 原生面板走 /api/tasks（前端优先）。
      const ro = s ? await runtimeFor(s) : commandOptions;
      await hydrateRegistryFromSession(ro);
      const records = ro.subagentRegistry?.records() ?? [];
      const arg = cmd.slice('/tasks'.length).trim();
      const [sub, idArg, ...rest] = arg ? arg.split(/\s+/) : [];
      const resolve = (key: string) =>
        records.find((r) => r.id === key) ?? records.filter((r) => r.id.startsWith(key));
      if (!arg) {
        if (records.length === 0) add('本次会话还没有子代理记录（delegate / /orchestrate 之后可在「子代理」面板钻取/追问）。');
        else for (const r of records) add(formatSubagentLine(r));
        return { lines };
      }
      if (sub === 'show' || sub === 'detail') {
        const hit = idArg ? resolve(idArg) : undefined;
        if (!hit || Array.isArray(hit)) { add('用法：/tasks show <id>'); return { lines }; }
        add(`${hit.id} · ${hit.name}${hit.model ? ` · ${hit.model}` : ''}${hit.effort ? ` · ${hit.effort}` : ''} · ${subagentStatusLabel(hit.status)} · ${hit.steps}/${hit.maxSteps} 步`);
        if (hit.task) add(`任务：${hit.task.slice(0, 200)}`);
        for (const it of hit.items) add(`${it.name ? `${it.name}: ` : ''}${it.text.slice(0, 300)}`);
        if (hit.result) add(`结果：${hit.result.slice(0, 800)}`);
        return { lines };
      }
      if (sub === 'resume' || sub === 'ask') {
        const followUp = rest.join(' ').trim();
        const hit = idArg ? resolve(idArg) : undefined;
        if (!hit || Array.isArray(hit) || !followUp) { add('用法：/tasks resume <id> <追问内容>'); return { lines }; }
        const answer = await ro.subagentRegistry!.resume(hit.id, followUp).catch((e) => `续跑失败：${e instanceof Error ? e.message : String(e)}`);
        add(answer ?? '该子代理不支持续跑（记录缺少运行上下文）');
        return { lines };
      }
      if (sub === 'stop') {
        let target = idArg ? resolve(idArg) : undefined;
        if (!target && idArg && /^\d+$/.test(idArg)) target = records.find((r) => r.seq === Number(idArg) && r.status === 'running');
        if (!target || Array.isArray(target)) { add('用法：/tasks stop <id|seq>'); return { lines }; }
        const ok = ro.subagentRegistry?.stop(target.id) ?? false;
        add(ok ? `已请求停止子代理 ${target.id}` : `子代理 ${target.id} 不在运行中`);
        return { lines };
      }
      add(`未知子命令「${sub}」——/tasks [show <id> | resume <id> <追问> | stop <id|seq>]`);
      return { lines };
    }

    if (cmd === '/pin' || cmd.startsWith('/pin ')) {
      // 置顶/取消置顶（2026-09）：当前会话（Web 侧栏置顶排序）
      if (!s) { add('当前没有会话上下文——请先选择一个会话。'); return { lines }; }
      const loaded = s.file ? await loadSession(s.file).catch(() => null) : null;
      const next = !(loaded?.meta.pinned ?? false);
      if (s.file) await updateSessionMeta(s.file, { pinned: next });
      add(`${next ? '已置顶' : '已取消置顶'}会话 ${s.id}`);
      return { lines };
    }
    if (cmd === '/archive' || cmd === '/unarchive') {
      if (!s) { add('当前没有会话上下文——请先选择一个会话。'); return { lines }; }
      const archived = cmd === '/archive';
      if (s.file) await updateSessionMeta(s.file, { archived });
      add(archived ? `已归档会话 ${s.id}（侧栏「已归档」组中可见）` : `已取消归档会话 ${s.id}`);
      return { lines };
    }
    if (cmd === '/cd' || cmd.startsWith('/cd ')) {
      add('Web 端请用「设置 → 通用 → 工作区」或侧栏工作区分组切换目录（等价于 /cd）。');
      return { lines };
    }
    if (cmd === '/auto' || cmd.startsWith('/auto ')) {
      const arg = cmd.slice('/auto'.length).trim().toLowerCase();
      const next = arg === 'on' ? true : arg === 'off' ? false : !(cfg.autoReview === true);
      cfg.autoReview = next;
      if (commandOptions.cfg) commandOptions.cfg.autoReview = next;
      const { persistGlobalBoolToConfig } = await import('../config/write.js');
      const res = persistGlobalBoolToConfig('autoReview', next, '自动审批开关');
      add(`AI 自动审批：${next ? '已开启（需要审批的操作先经模型审阅，失败回退人工）' : '已关闭'}`);
      if (!res.ok) add(res.message);
      return { lines };
    }
    if (cmd === '/plugin' || cmd.startsWith('/plugin ')) {
      const arg = cmd.slice('/plugin'.length).trim();
      const { listInstalledPlugins, enabledPluginNames, describePlugin } = await import('../agent/plugins.js');
      if (!arg || arg === 'list') {
        const installed = listInstalledPlugins();
        if (installed.length === 0) add('没有已安装插件（Web 请在「设置 → 插件」页安装/管理）。');
        else {
          const enabled = new Set(enabledPluginNames());
          add(`已安装 ${installed.length} 个插件（★ = 已启用；管理请到「设置 → 插件」页）：`);
          for (const p of installed) add(`${enabled.has(p.manifest.name) ? '★' : '·'} ${describePlugin(p)}`);
        }
      } else {
        add('Web 端请在「设置 → 插件」页执行安装/启停/删除；CLI 可用 omni plugin …。');
      }
      return { lines };
    }
    if (cmd === '/vim' || cmd.startsWith('/vim ')) {
      add('Vim 键位仅 TUI 输入框生效（/vim on|off 持久化，TUI 重启生效）。');
      return { lines };
    }

    if (cmd === '/thinking') {
      // /thinking：前端切换展开/收起（纯 UI 行为），后端不改变事件广播。
      add('请在输入框中使用 /thinking 展开或收起全部思考过程。');
      return { lines };
    }

    if (cmd === '/permission' || cmd.startsWith('/permission ')) {
      const want = cmd.slice('/permission'.length).trim();
      const PERMS: Record<string, PermissionTier> = { 只读: 'read', 请求批准: 'ask', 帮我批准: 'safe', 完全访问: 'full', 低: 'read', 中: 'safe', 高: 'ask', 全量: 'full', read: 'read', safe: 'safe', ask: 'ask', full: 'full' };
      const LABEL: Record<string, string> = { read: '只读', safe: '帮我批准', ask: '请求批准', full: '完全访问' };
      if (!want) {
        add(`当前安全权限：${LABEL[commandOptions.permission ?? 'safe']}（/permission 只读|请求批准|帮我批准|完全访问 切换）`);
      } else {
        const next = PERMS[want];
        if (!next) { add(`未知权限「${want}」——可选：只读 / 请求批准 / 帮我批准 / 完全访问`); }
        else if (commandOptions.trusted === false && next !== 'read') { add('未信任工作区只能使用只读权限'); }
        else { commandOptions.permission = next; commandOptions.safetyGate?.setTier(next); add(`已切换安全权限 → ${LABEL[next]}`); }
      }
      return { lines };
    }

    if (cmd === '/undo' || cmd.startsWith('/undo ')) {
      // 无会话上下文（s=null）时 undoStack 仍在但 messages 注入无意义——如实提示，
      // 不静默「成功」（修复：此前 messages ?? [] 把 system 提示推进了临时数组，用户看不到）
      if (!s) { add('当前没有会话上下文——/undo 需要先选择一个会话。'); return { lines }; }
      const stack = (await runtimeFor(s)).undoStack;
      if (!stack || stack.size === 0) { add('没有可撤销的写操作。'); return { lines }; }
      const all = /(?:^|\s)all(?=\s|$)/.test(cmd.slice(5));
      if (all) {
        const entries = await stack.popAllForUndo();
        const results: string[] = [];
        for (const e of entries) results.push(await applyUndo(e).catch(() => `撤销失败：${e.path}`));
        add(`已撤销全部 ${results.length} 个写操作`);
        for (const r of results) add(`· ${r}`);
        messages.push({ role: 'system', content: `[已执行 /undo all] 本次会话 ${results.length} 个文件修改已全部回滚。` });
      } else {
        const entry = await stack.popForUndo();
        if (!entry) return { lines };
        const msg = await applyUndo(entry).catch(() => `撤销失败：${entry.path}`);
        add(stack.size > 0 ? `${msg}（还有 ${stack.size} 个可撤销，/undo all 全部撤销）` : `${msg}（无更多可撤销）`);
        messages.push({ role: 'system', content: `[已执行 /undo] ${msg}。` });
      }
      return { lines };
    }

    if (cmd === '/redo' || cmd.startsWith('/redo ')) {
      // 同 /undo：无会话上下文时如实提示（messages ?? [] 临时数组 bug 修复）
      if (!s) { add('当前没有会话上下文——/redo 需要先选择一个会话。'); return { lines }; }
      const stack = (await runtimeFor(s)).undoStack;
      if (!stack || stack.redoSize === 0) { add('没有可重做的操作。'); return { lines }; }
      const all = /(?:^|\s)all(?=\s|$)/.test(cmd.slice(5));
      if (all) {
        const entries = stack.redoAll();
        const results: string[] = [];
        for (const e of entries) results.push(await applyUndo(e).catch(() => `重做失败：${e.path}`));
        add(`已重做全部 ${results.length} 个操作`);
        for (const r of results) add(`· ${r}`);
        messages.push({ role: 'system', content: `[已执行 /redo all] 已恢复 ${results.length} 个被撤销的写操作。` });
      } else {
        const entry = stack.redo();
        if (!entry) return { lines };
        const msg = await applyUndo(entry).catch(() => `重做失败：${entry.path}`);
        add(stack.redoSize > 0 ? `${msg}（还有 ${stack.redoSize} 个可重做）` : `${msg}（无更多可重做）`);
        messages.push({ role: 'system', content: `[已执行 /redo] ${msg}。` });
      }
      return { lines };
    }

    if (cmd === '/status') {
      const curEp = (commandOptions.models ?? []).find((m) => m.name === model);
      const contextWindow = describeModelContextWindow(
        resolveContextLimit(cfg.contextLimit, curEp?.limit?.context), model, curEp?.apiModel
      );
      for (const l of fullStatusReport({
        model, permission: commandOptions.permission ?? 'safe',
        planMode: commandOptions.planMode ?? false, reasoningEffort: commandOptions.reasoningEffort,
        sessionPath: commandOptions.sessionPath, scaffolds: detectScaffolds(messages),
        sandbox: commandOptions.sandbox, trusted: commandOptions.trusted,
        memoryFiles: memoryFilesFromMessages(messages),
        globalMemory: messages.some((m) => typeof m.content === 'string' && m.content.startsWith('[全局记忆')),
        contextWindow,
        intelligence: describeModelIntelligence(model) ?? describeModelIntelligence(curEp?.apiModel),
      }, {
        messages,
        summarizeAt: cfg.summarizeAt ?? 40,
        compressRatio: cfg.contextCompressRatio,
      })) add(l);
      return { lines };
    }

    if (cmd === '/usage') {
      const curEp = (commandOptions.models ?? []).find((m) => m.name === model);
      for (const l of usageReport(messages, model, {
        endpointPrice: curEp?.price,
        apiModel: curEp?.apiModel,
      })) add(l);
      return { lines };
    }

    if (cmd === '/context' || cmd.startsWith('/context ')) {
      // /context：调整上下文窗口（档位 K 手动覆盖 / 默认清除跟随模型自动；无参查看）
      const parsed = parseContextSetArg(cmd.slice('/context'.length));
      const curEp = (commandOptions.models ?? []).find((m) => m.name === model);
      if (parsed.kind === 'error') {
        add(parsed.message);
        return { lines };
      }
      if (parsed.kind === 'clear') {
        delete cfg.contextLimit;
        if (commandOptions.context) commandOptions.context.contextLimit = curEp?.limit?.context;
        add('已清除手动覆盖（跟随模型自动识别）');
        const res = persistContextLimitToConfig(null, cfg);
        add(res.message);
        return { lines };
      }
      if (parsed.kind === 'set') {
        cfg.contextLimit = parsed.tokens;
        if (commandOptions.context) commandOptions.context.contextLimit = parsed.tokens;
        add(`已覆盖上下文窗口 → ${parsed.k}K（${formatTokenCount(parsed.tokens)} tokens；压缩预算与用量分母即时生效）`);
        const res = persistContextLimitToConfig(parsed.tokens, cfg);
        add(res.message);
        return { lines };
      }
      const info = describeModelContextWindow(
        resolveContextLimit(cfg.contextLimit, curEp?.limit?.context), model, curEp?.apiModel
      );
      const src = cfg.contextLimit ? '手动覆盖（/context 默认 清除）' : info.label;
      add(`上下文窗口：${formatTokenCount(info.value)} tokens（${src}）`);
      add(`可选档位：${CONTEXT_K_TIERS.join(' / ')}（K）· 默认（跟随模型自动）——用法：/context <档位>|默认`);
      return { lines };
    }
    if (cmd === '/export') {
      const file = exportSession(messages, commandCwd);
      add(file ? `已导出会话 → ${file}（${messages.length} 条消息）` : '导出失败（无法写入 .omni/ 目录）');
      return { lines };
    }

    if (cmd === '/diff' || cmd.startsWith('/diff ')) {
      // /diff：查看未提交改动；--stat 只看统计摘要、--full 不截断（缺省前 60 行）
      const arg = cmd.slice('/diff'.length).trim();
      const stat = /(?:^|\s)--stat(?=\s|$)/.test(arg);
      const full = /(?:^|\s)--full(?=\s|$)/.test(arg);
      add('正在收集 git diff…');
      const d = await collectDiff({ stat, full, includeUntracked: true, cwd: commandCwd });
      if (!d.ok) add(`无法获取 git diff：${d.output.slice(0, 200)}`);
      else if (d.output === '（无改动）') add('工作区没有未提交的改动');
      else if (stat) {
        for (const l of d.output.split('\n')) add(l);
      } else {
        const dlines = d.output.split('\n');
        const shown = full ? dlines : dlines.slice(0, 60);
        add(full ? `git diff（${dlines.length} 行）：` : `git diff（${dlines.length} 行，前 60 行）：`);
        for (const l of shown) add(l);
        if (!full && dlines.length > 60) add(`… 还有 ${dlines.length - 60} 行（/diff --full 查看全部）`);
      }
      return { lines };
    }

    if (cmd === '/rewind' || cmd.startsWith('/rewind ')) {
      // /rewind 三模式：无参列出；<N> 预览；<N> --code|--chat|--both [--yes] 执行
      const arg = cmd.slice('/rewind'.length).trim();
      const sessionFile = s?.file ?? undefined;
      const cps = await loadCheckpoints(sessionFile, commandCwd);
      if (!arg) {
        if (cps.length === 0) {
          add('暂无检查点——对话轮次会自动打点（每轮用户消息提交时快照工作区修改文件）');
          return { lines };
        }
        add(`会话检查点（${cps.length} 个，/rewind <序号> 预览，/rewind <序号> --code|--chat|--both [--yes] 执行）：`);
        for (const c of cps) {
          const st = await checkpointDiffStats(c).catch(() => ({ add: 0, rem: 0, files: [] as string[] }));
          const delta = st.add === 0 && st.rem === 0 ? '· 与当前一致' : `· Δ +${st.add} −${st.rem} 行`;
          add(`· ${checkpointSummaryLine(c)} ${delta}${typeof c.msgCount === 'number' ? '' : '（旧，仅 --code）'}`);
        }
        return { lines };
      }
      const parsed = parseRewindArgs(arg);
      if (!parsed.ok) {
        add(parsed.error?.startsWith('未知参数') ? parsed.error : `/rewind <序号>：序号须为已有检查点（${cps.map((c) => c.index).join('、') || '无'}）`);
        return { lines };
      }
      if (!cps.some((c) => c.index === parsed.index)) {
        add(`/rewind <序号>：序号须为已有检查点（${cps.map((c) => c.index).join('、') || '无'}）`);
        return { lines };
      }
      const target = await loadCheckpoint(sessionFile, parsed.index, commandCwd);
      if (!target) return { lines };
      if ((parsed.mode === 'chat' || parsed.mode === 'both') && typeof target.msgCount !== 'number') {
        add(`检查点 #${parsed.index} 无对话快照（旧版打点），仅支持 --code 回滚文件`);
        return { lines };
      }
      const diff = await checkpointDiffStats(target).catch(() => ({ add: 0, rem: 0, files: [] as string[] }));
      const curPersist = s ? persistableMessages(s.messages).length : 0;
      for (const l of buildRewindPreview(target, diff, curPersist, parsed.mode)) add(l);
      if (!parsed.yes) {
        add(`执行：/rewind ${parsed.index} --${parsed.mode} --yes（对话截断不可恢复，请确认）`);
        return { lines };
      }
      const { fileResults, dropped } = await executeRewind(sessionFile, s ? s.messages : [], target, parsed.mode).catch(() => ({ fileResults: ['恢复失败'] as string[], dropped: 0 }));
      if (s && (parsed.mode === 'chat' || parsed.mode === 'both')) {
        // 会话文件已在 executeRewind 内截断；同步内存 persisted 指针防重复追加
        s.persisted = persistableMessages(s.messages).length;
      }
      if (parsed.mode === 'code' || parsed.mode === 'both') {
        add(`已回滚到检查点 #${parsed.index}（${rewindModeLabel(parsed.mode)}，${fileResults.length} 个文件处理）：`);
        for (const r of fileResults) add(`· ${r}`);
      }
      if (parsed.mode === 'chat' || parsed.mode === 'both') add(`对话已截断到检查点 #${parsed.index}（丢弃 ${dropped} 条）`);
      if (s) {
        s.messages.push({ role: 'system', content: `[已执行 /rewind] 已回滚到检查点 #${parsed.index}（${rewindModeLabel(parsed.mode)}）。请勿再基于回滚前的文件内容操作。` });
        if (s.file) await appendSessionMessages(s.file, s.messages.slice(-1)).catch(() => {});
        s.persisted = persistableMessages(s.messages).length;
      }
      return { lines };
    }

    if (cmd === '/doctor') {
      add('正在诊断环境…');
      for (const l of await doctorReport(cfg)) add(l);
      return { lines };
    }

    if (cmd === '/trace') {
      const events = commandOptions.events?.events ?? [];
      if (events.length === 0) {
        add('暂无轨迹——开始对话后这里会记录每一轮请求/工具/消息');
      } else {
        add(`轨迹账本（${events.length} 条事件）：`);
        for (const l of buildTraceTextLines(events, { full: true })) add(l);
      }
      return { lines };
    }

    if (cmd === '/agents' || cmd.startsWith('/agents ')) {
      const showName = cmd.slice('/agents'.length).trim();
      if (showName) {
        const defs = commandOptions.subagents ?? [];
        const def = defs.find((d) => d.name === showName);
        if (!def) { add(`未找到子代理定义「${showName}」`); return { lines }; }
        add(`子代理：${def.name} — ${def.description}`);
        add(`· 模型：${def.model ?? '（继承）'} · 权限：${def.permission ?? '（继承）'}`);
        add(`· 工具：${def.tools?.join('、') || '（全部默认）'} · 技能：${def.skills?.join('、') || '（无）'}`);
        add(`· 步数上限：${def.maxSteps ?? '（继承）'} · 定义文件：${def.path}`);
        for (const l of def.instructions.split('\n')) add(`  ${l}`);
      } else {
        const tools = commandOptions.tools ?? [];
        const hasDelegate = tools.some((t) => t.name === 'delegate');
        add(`子代理：${hasDelegate ? '已启用' : '未启用'} · 模型：${model}`);
        add(`· 最大步数：${commandOptions.maxSubagentSteps ?? 10} · 最大嵌套深度：${commandOptions.maxSubagentDepth ?? 5}`);
        const defs = commandOptions.subagents ?? [];
        if (defs.length > 0) { add(`· 已定义子代理（${defs.length}）：`); for (const d of defs) add(`  · ${d.name} — ${d.description}`); }
        else add('· 已定义子代理：无');
      }
      return { lines };
    }

    if (cmd === '/mcp' || cmd.startsWith('/mcp ')) {
      const servers = commandOptions.mcpServers ?? {};
      const names = Object.keys(servers);
      const handles = commandOptions.mcpHandles ?? [];
      const arg = cmd.slice(4).trim();
      const sub = arg.split(/\s+/)[0] ?? '';
      // 增删/OAuth 走与 /api/mcp REST 完全相同的底层逻辑（persist + 运行时重建工具链）
      if (sub === 'add') {
        const { parseMcpAddArgs, persistMcpServerToConfig } = await import('../config/write.js');
        const parsed = parseMcpAddArgs(arg.slice('add'.length).trim());
        if (!parsed.ok) { add(parsed.error); return { lines }; }
        if (parsed.name in servers) { add(`服务器「${parsed.name}」已存在（用 /mcp remove ${parsed.name} 先移除）`); return { lines }; }
        add(`正在连接 MCP 服务器「${parsed.name}」…`);
        const pr = persistMcpServerToConfig(parsed.name, parsed.cfg, cfg);
        commandOptions.mcpServers = { ...(commandOptions.mcpServers ?? {}), [parsed.name]: parsed.cfg };
        closeMcpClients();
        const newHandles = await discoverMcpWithHandlers(commandOptions.mcpServers);
        commandOptions.mcpHandles = newHandles;
        commandOptions.tools = [...(commandOptions.baseTools ?? []), ...buildMcpTools(newHandles)];
        invalidateSessionRuntimes();
        add(`已添加并连接 MCP 服务器「${parsed.name}」（工具已对模型可见）`);
        add(pr.message);
        return { lines };
      }
      if (sub === 'remove') {
        const serverName = arg.split(/\s+/)[1] ?? '';
        if (!serverName) { add('用法：/mcp remove <名称>'); return { lines }; }
        if (!(serverName in servers)) { add(`未配置 MCP 服务器「${serverName}」（/mcp 查看列表）`); return { lines }; }
        const { removeMcpServerFromConfig } = await import('../config/write.js');
        const pr = removeMcpServerFromConfig(serverName, cfg);
        delete commandOptions.mcpServers?.[serverName];
        closeMcpClients();
        const newHandles = await discoverMcpWithHandlers(commandOptions.mcpServers);
        commandOptions.mcpHandles = newHandles;
        commandOptions.tools = [...(commandOptions.baseTools ?? []), ...buildMcpTools(newHandles)];
        invalidateSessionRuntimes();
        add(`已移除 MCP 服务器「${serverName}」（工具链已更新）`);
        if (!pr.ok) add(pr.message);
        return { lines };
      }
      if (sub === 'login') {
        const serverName = arg.split(/\s+/)[1] ?? '';
        if (!serverName) { add('用法：/mcp login <名称>'); return { lines }; }
        const srv = servers[serverName];
        if (!srv) { add(`未配置 MCP 服务器「${serverName}」（/mcp 查看列表）`); return { lines }; }
        if (!srv.url) { add(`「${serverName}」是 stdio 服务器（不需要 OAuth 登录；HTTP 服务器才用 /mcp login）`); return { lines }; }
        add(`正在打开浏览器完成 OAuth 授权…（60s 内未完成将取消）`);
        const { oauthLogin } = await import('../tools/mcp-oauth.js');
        try {
          // token 按完整 server URL 索引（与 McpClient 读取/顶层 login-logout 一致；
          // 用 origin 会导致客户端读不到，登录成功也始终未认证）
          const token = await oauthLogin(srv.url, 'mcp', {
            ...(srv.clientId ? { clientId: srv.clientId } : {}),
            ...(srv.oauthResource ? { resource: srv.oauthResource } : {}),
            ...(srv.oauthClientRegistration ? { clientRegistration: srv.oauthClientRegistration } : {}),
            clientName: `omni (${serverName})`,
          });
          add(token ? `已登录「${serverName}」（token 已保存，之后请求自动携带）` : '登录未完成（取消或超时）');
        } catch (err) {
          add(`登录失败：${err instanceof Error ? err.message : err}`);
        }
        return { lines };
      }
      if (sub === 'resources') {
        if (names.length === 0) { add('未配置 MCP 服务器'); return { lines }; }
        const target = arg.split(/\s+/)[1] ?? '';
        const hs = handles.filter((h) => !target || h.name === target);
        for (const h of hs) {
          if (h.resources.length === 0) { add(`${h.name}：无资源`); continue; }
          add(`${h.name} 资源（${h.resources.length}）：`);
          for (const r of h.resources) add(`  ${r.uri}  ${r.name}`);
        }
        return { lines };
      }
      if (sub === 'prompts') {
        if (names.length === 0) { add('未配置 MCP 服务器'); return { lines }; }
        const target = arg.split(/\s+/)[1] ?? '';
        const hs = handles.filter((h) => !target || h.name === target);
        for (const h of hs) {
          if (h.prompts.length === 0) { add(`${h.name}：无提示词模板`); continue; }
          add(`${h.name} 提示词模板（${h.prompts.length}）：`);
          for (const p of h.prompts) add(`  ${p.name}${p.description ? ` — ${p.description}` : ''}`);
        }
        return { lines };
      }
      if (sub === 'reconnect') {
        if (names.length === 0) { add('未配置 MCP 服务器（/mcp add 添加）'); return { lines }; }
        add('正在重连 MCP…');
        closeMcpClients();
        const newHandles = await discoverMcpWithHandlers(commandOptions.mcpServers);
        commandOptions.mcpHandles = newHandles;
        commandOptions.tools = [...(commandOptions.baseTools ?? []), ...buildMcpTools(newHandles)];
        invalidateSessionRuntimes(); // 工具链变化 → 会话级克隆重建
        add(`已重连（当前 ${commandOptions.tools.length} 个工具）`);
        return { lines };
      }
      // 无子命令：概览列表（含 0 服务器时的引导）
      if (!sub) {
        if (names.length === 0) { add('未配置 MCP 服务器（/mcp add <名称> <command|--url> 添加）'); return { lines }; }
        const mcpToolNames = (commandOptions.tools ?? []).filter((t) => names.some((n) => t.name.startsWith(n.replace(/[^a-z0-9_]/gi, '_').toLowerCase() + '_')));
        add(`已配置 ${names.length} 个服务器：${names.join('、')} · 工具：${mcpToolNames.length > 0 ? mcpToolNames.map((t) => t.name).join('、') : '（无）'}`);
        for (const h of handles) {
          const bits: string[] = [];
          if (h.resources.length > 0) bits.push(`资源 ${h.resources.length} 个`);
          if (h.prompts.length > 0) bits.push(`提示词 ${h.prompts.length} 个`);
          if (h.instructions) bits.push('instructions ✓');
          if (bits.length > 0) add(`  ${h.name}：${bits.join(' · ')}`);
        }
        add('子命令：add / remove <名> / login <名> / reconnect / resources / prompts');
        return { lines };
      }
      add(`未知子命令 /mcp ${sub}（可用：add / remove / login / reconnect / resources / prompts）`);
      return { lines };
    }

    if (cmd === '/rename' || cmd.startsWith('/rename ')) {
      const title = cmd.slice('/rename'.length).trim();
      if (!title) { add('用法：/rename <标题>'); return { lines }; }
      if (s) {
        s.title = title;
        if (s.file) await updateSessionTitle(s.file, title).catch(() => {});
        // 与 REST 重命名端点对齐：广播 title，前端侧栏/标题即时更新（不再只靠刷新）
        emitEvent('title', { sessionId: s.id, title });
      }
      add(`会话标题已改为「${title}」`);
      return { lines };
    }

    if (cmd === '/session' || cmd.startsWith('/session ')) {
      const arg = cmd.slice('/session'.length).trim();
      const isAll = arg === 'all' || arg === 'list';
      if (!arg || isAll) {
        const list = await listSessions(isAll ? undefined : commandCwd);
        if (list.length === 0) { add(isAll ? '没有已保存的会话' : '当前目录没有历史会话'); }
        else { add(isAll ? `已保存 ${list.length} 个会话：` : `当前目录 ${list.length} 个会话：`); for (const x of list.slice(0, 20)) add(`· ${x.id} — ${x.title || '（无标题）'}（${x.messages} 条）`); }
      } else {
        const cands = await findSessionCandidates(arg);
        if (cands.length === 0) { add(`会话「${arg}」不存在`); }
        else if (cands.length > 1) { add(`「${arg}」匹配 ${cands.length} 个会话，请用完整 id`); for (const c of cands.slice(0, 9)) add(`· ${c.id}`); }
        else { add(`已找到会话 ${cands[0].id}（${cands[0].messages} 条消息）——侧栏点击恢复。`); }
      }
      return { lines };
    }

    if (cmd === '/fork' || cmd.startsWith('/fork ')) {
      // /fork：从当前会话分叉出新会话（web 端做文件级 fork，不切换会话——侧栏刷新可见）
      const arg = cmd.slice('/fork'.length).trim();
      const persistable = persistableMessages(messages ?? []);
      if (!arg) {
        add(`当前会话 ${persistable.length} 条可保留消息。/fork <N> 保留前 N 条（1..${persistable.length}）：`);
        for (let i = 0; i < persistable.length && i < 15; i++) {
          const m = persistable[i];
          const who = m.role === 'user' ? '用户' : m.role === 'assistant' ? '助手' : m.role;
          const txt = typeof m.content === 'string' ? m.content : JSON.stringify(m.content ?? '').slice(0, 60);
          add(`  ${i + 1}. [${who}] ${txt.slice(0, 60)}`);
        }
        return { lines };
      }
      const n = Number(arg);
      if (!Number.isInteger(n) || n < 1 || n > persistable.length) {
        add(`/fork <N>：N 须为 1..${persistable.length} 的整数`);
        return { lines };
      }
      // 会话文件优先取当前 Web 会话（s.file），回退全局 commandOptions.sessionPath（CLI 兼容）
      const srcFile = s?.file ?? commandOptions.sessionPath;
      if (!srcFile) { add('当前会话未落盘（无法 fork）'); return { lines }; }
      const forkFile = await forkSession(srcFile, n, commandCwd, model);
      if (forkFile) {
        // 与 REST fork 端点对齐：广播 session.created，侧栏即时出现新会话
        const newId = sessionIdFromPath(forkFile);
        emitEvent('session.created', { id: newId, title: `${s?.title || '会话'}（分叉）` });
        add(`已分叉新会话（${newId} · ${n} 条消息 · 原会话保留，侧栏刷新可见）`);
      } else {
        add('fork 失败');
      }
      return { lines };
    }

    if (cmd === '/send' || cmd.startsWith('/send ')) {
      // /send（第六节 P2 轻量多会话协调）：web 端把目标会话消息**排队为后台任务**——
      // 目标会话在当前运行结束后自动执行（复用全局单运行的串行闸门，不并发交错）；
      // 结果落盘到目标会话文件（侧栏刷新可见），不注入 web 当前对话流。
      const arg = cmd.slice('/send'.length).trim();
      const m2 = arg.match(/^(\S+)\s+([\s\S]+)$/);
      if (!m2) { add('用法：/send <会话id> <消息>'); return { lines }; }
      const cands = await findSessionCandidates(m2[1]);
      const currentId = s ? s.id : '';
      const target = cands.find((c) => c.id !== currentId);
      if (!target) { add(`会话「${m2[1]}」不存在（或即当前会话）`); return { lines }; }
      // 持久队列（OpenCode input_inbox 对等）：/send 写入目标会话 inbox 侧车，重启不丢；
      // 目标会话空闲时立即出队启动，运行中则在当前轮完成后自动投递。
      let targetSession: WebSession;
      try { targetSession = await ensureSession(target.id); } catch { add(`会话「${target.id}」无法载入`); return { lines }; }
      const box = await hydrateInbox(targetSession);
      box.push({ id: newInboxId(), sessionId: target.id, text: m2[2].trim(), mode: 'queue', createdAt: Date.now(), source: 'send' });
      await saveInbox(targetSession, box);
      emitInbox(target.id, box);
      add(`已排队：向会话 ${target.id} 发送「${m2[2].trim().slice(0, 50)}」（持久队列，空闲/当前任务结束后自动执行，结果写入目标会话）。`);
      if (!runs.has(target.id)) queueMicrotask(() => { void drainInbox(target.id); });
      return { lines };
    }

    if (cmd === '/memory-apply' || cmd.startsWith('/memory-apply ')) {
      // /memory-apply：应用待提交的项目记忆片段（.omni/memory-pending.md → 项目根 AGENTS.md）
      const res = await applyProjectMemoryPending(commandCwd);
      add(res.message);
      return { lines };
    }

    if (cmd === '/resume' || cmd.startsWith('/resume ')) {
      const arg = cmd.slice('/resume'.length).trim();
      if (!arg) { const list = await listSessions(); add(`已保存 ${list.length} 个会话（/resume <id> 恢复）：`); for (const x of list.slice(0, 15)) add(`· ${x.id} — ${x.title || '（无标题）'}（${x.messages} 条）`); }
      else { const cands = await findSessionCandidates(arg); if (cands.length === 0) add(`会话「${arg}」不存在`); else add(`已找到会话 ${cands[0].id}——侧栏点击恢复。`); }
      return { lines };
    }

    if (cmd === '/variants' || cmd.startsWith('/variants ')) {
      // /variants：字符串级别 + 命名 variants（1.0 P0-3）——<id> 命中当前模型的
      // variants 表时切叠加层并持久化 models."<模型>".variant；未知报错列可用项。
      const opts = commandOptions.reasoningEffortOptions ?? ['low', 'medium', 'high', 'xhigh', 'max'];
      const ep = (commandOptions.models ?? []).find((m) => m.name === model);
      const namedIds = Object.keys(ep?.variants ?? {});
      const want = cmd.slice('/variants'.length).trim();
      if (!want) {
        add(
          commandOptions.activeVariant
            ? `当前：命名变体 ${commandOptions.activeVariant}（级别 ${commandOptions.reasoningEffort ?? '默认'}）`
            : `当前思考级别：${commandOptions.reasoningEffort ?? '（未设置）'}`
        );
        add(`可选：${[...opts, ...namedIds.map((id) => `${id}(命名)`)].join(' / ')}`);
      } else if (namedIds.includes(want) && !opts.includes(want)) {
        commandOptions.activeVariant = want;
        add(`已切换命名变体 → ${want}`);
        const res = persistVariantToConfig(want, cfg, model);
        add(res.message);
      } else if (!opts.includes(want)) {
        add(`未知思考级别「${want}」——可选：${[...opts, ...namedIds.map((id) => `${id}(命名)`)].join(' / ')}`);
      } else {
        commandOptions.reasoningEffort = want;
        commandOptions.activeVariant = undefined; // 普通级别清除命名叠加
        add(`已切换思考级别 → ${want}`);
        const res = persistReasoningEffortToConfig(want, cfg, model);
        add(res.message);
      }
      return { lines };
    }

    if (cmd === '/model fetch' || cmd.startsWith('/model fetch ')) {
      // /model fetch [名称]（1.0 P1）：GET {baseURL}/models 自动补全远端模型清单
      const target = cmd.slice('/model fetch'.length).trim();
      const eps = commandOptions.models ?? [];
      const ep = target ? eps.find((m) => m.name === target) : eps.find((m) => m.name === model);
      if (!ep?.baseURL) { add(`/model fetch${target ? ` ${target}` : ''}：未找到带 baseURL 的端点`); return { lines }; }
      add(`正在拉取 ${ep.baseURL}/models …`);
      try {
        const { discoverModels } = await import('../client.js');
        const ids = await discoverModels(ep);
        const known = new Set(eps.flatMap((m) => [m.name, m.apiModel ?? '']));
        const fresh = ids.filter((id) => !known.has(id));
        add(`远端共 ${ids.length} 个模型，未在本地列表的 ${fresh.length} 个：`);
        for (const id of fresh.slice(0, 30)) add(`· ${id}`);
        if (fresh.length > 30) add(`… 还有 ${fresh.length - 30} 个`);
        add('添加：/model add <名> --base-url <端点> --api-key <key>；或编辑 config providers/models');
      } catch (err) {
        add(`模型发现失败：${err instanceof Error ? err.message : err}`);
      }
      return { lines };
    }

    if (cmd === '/model' || cmd.startsWith('/model ')) {
      const want = cmd.slice('/model'.length).trim();
      const models = commandOptions.models ?? [];
      if (!want) {
        add(`当前模型：${model}（可用：${models.map((m) => m.name).join(' / ')}）`);
      } else if (want.startsWith('add')) {
        const parsed = parseModelAddArgs(want.slice(3));
        if (!parsed.ok) { add(parsed.error); return { lines }; }
        const endpoint = {
          name: parsed.name, baseURL: parsed.baseURL ?? cfg.baseURL,
          apiKey: parsed.apiKey ?? cfg.apiKey, userAgent: parsed.userAgent ?? cfg.userAgent,
          // 数据源自动档：顶层显式配置优先，未配则按模型名查表推导
          reasoningEffortOptions: resolveReasoningEffortOptions(cfg.reasoningEffortOptions?.length ? cfg.reasoningEffortOptions : undefined, parsed.name),
          reasoningEffort: cfg.reasoningEffort,
          limit: autoFillLimit(undefined, parsed.name),
        };
        const existing = models.find((m) => m.name === parsed.name);
        if (existing) Object.assign(existing, endpoint);
        else commandOptions.models = [...models, endpoint];
        if (await switchModel(parsed.name, commandOptions)) add(`已添加并切换模型 → ${parsed.name}`);
        else add(`切换失败：${parsed.name}`);
        const res = persistModelToConfig(parsed.name, { baseURL: parsed.baseURL, apiKey: parsed.apiKey, userAgent: parsed.userAgent }, cfg);
        add(res.message);
      } else {
        const ep = models.find((m) => m.name === want);
        if (!ep) { add(`未知模型「${want}」`); }
        else if (want === model) { add(`已是当前模型 ${want}`); }
        else {
          if (await switchModel(want, commandOptions)) {
            add(`已切换模型 → ${want}`);
            const res = persistModelDefaultToConfig(want, cfg);
            add(res.message);
          } else { add(`切换失败：${want}`); }
        }
      }
      return { lines };
    }

    if (cmd === '/recap') {
      // /recap：只读摘要当前对话（不压缩、不改历史，仅把摘要按行返回给前端）
      if (!client) {
        add('当前未配置可用的模型客户端，无法生成对话摘要。');
        return { lines };
      }
      const hasContent = messages.some((m) => {
        if (m.role !== 'user' && m.role !== 'assistant') return false;
        const text = typeof m.content === 'string' ? m.content : JSON.stringify(m.content ?? '');
        return text.trim().length > 0;
      });
      if (!hasContent) {
        add('当前对话没有可总结的内容。');
        return { lines };
      }
      let summary: string | null = null;
      try {
        summary = await recapConversation(client, model, messages);
      } catch {
        summary = null;
      }
      if (!summary) {
        add('生成对话摘要失败，请稍后重试或检查模型配置。');
        return { lines };
      }
      for (const line of summary.split(/\r?\n/)) add(line);
      return { lines };
    }

    // -- 需要 LLM 的命令（无 client 时提示）--

    if (!client) {
      add('此命令需要可用的模型客户端（当前未配置模型端点）。');
      return { lines };
    }

    if (cmd === '/compact') {
      const before = messages.length;
      await summarizeContext(client, model, messages, { summarizeAt: 1, summarizeWindow: 8 }, commandOptions.events);
      if (messages.length < before) {
        // 压缩结果落盘，否则重启后旧消息全部复活且可能与新消息重复。
        if (s?.file) await replaceSessionMessages(s.file, messages).catch(() => false);
        if (s) { s.persisted = persistableMessages(messages).length; await resetBranchTree(s); }
        add(`已压缩 ${before - messages.length} 条旧消息为摘要。`);
      } else {
        add('上下文还很短，无需压缩。');
      }
      return { lines };
    }

    if (cmd === '/btw' || cmd.startsWith('/btw ')) {
      // /btw：旁问——不打断任务的侧问（只读工具循环 + 答案不进对话历史；--keep 留下）
      const { parseBtwArgs, askBtw, formatBtwNote } = await import('../agent/btw.js');
      const { keep, question } = parseBtwArgs(cmd.slice('/btw'.length));
      if (!question) {
        add('用法：/btw [--keep] <问题> —— 不打断任务的旁问（只读工具查证，答案不进对话历史；--keep 留在上下文）');
        return { lines };
      }
      add('旁问中（只读工具）…');
      const r = await askBtw(client, model, messages, question, {
        onTool: (name) => add(`  · ${name}`),
      });
      if (!r.ok) { add(`旁问失败：${r.error ?? '未知错误'}`); return { lines }; }
      for (const l of (r.answer || '（没有回答）').split('\n')) add(l);
      add(`旁问结束（${r.toolCalls} 次只读工具调用，未进入对话历史${keep ? '' : '；--keep 可留在上下文'}）`);
      if (keep && s) {
        const note: ChatCompletionMessageParam = { role: 'system', content: formatBtwNote(question, r.answer) };
        messages.push(note);
        add('已留在对话上下文（--keep）');
        if (s.file) {
          await appendSessionMessages(s.file, [note]).catch(() => {});
          s.persisted = persistableMessages(s.messages).length;
        }
      }
      return { lines };
    }

    if (cmd === '/review') {
      add('正在收集改动并运行 typecheck…');
      const checkCmd = detectCheckCommand(commandCwd);
      const check = checkCmd ? { command: checkCmd, output: (await captureCommand(checkCmd, 120_000, commandCwd)).output } : { command: null, output: '（无脚本）' };
      const diff = await collectDiff({ cwd: commandCwd });
      if (!diff.ok) { add(`无法获取 git diff：${diff.output.slice(0, 200)}`); return { lines }; }
      if (diff.output === '（无改动）') { add('工作区没有改动可审查。'); return { lines }; }
      add(`typecheck：${check.output === '（无输出）' ? '通过' : check.output.split('\n').slice(0, 3).join(' · ')}`);
      const review = await reviewCode(client, model, diff.output, { command: check.command, output: check.output });
      if (!review) { add('审查失败（网络/API 问题），请重试。'); }
      else { add(`审查结果（${diff.output.length} 字符改动）：`); for (const l of review.split('\n')) add(l); }
      return { lines };
    }

    if (cmd === '/init' || cmd.startsWith('/init ')) {
      const isGlobal = /(?:^|\s)--global(?=\s|$)/.test(cmd);
      if (isGlobal) {
        add('正在扫描用户环境并生成全局记忆 AGENTS.md…');
        const content = await generateGlobalAgentsFile(client, model);
        if (!content) { add('生成失败（网络/API 问题），请重试。'); return { lines }; }
        const res = await writeGlobalAgentsFile(content);
        add(res.ok ? `已生成全局记忆 ${res.path}` : `已存在 ${res.path}，/init --global 不覆盖。`);
      } else {
        const root = findProjectRoot(commandCwd);
        add(`正在扫描项目并生成 AGENTS.md（项目根：${root}）…`);
        const content = await generateAgentsFile(client, model, root);
        if (!content) { add('生成失败（网络/API 问题），请重试。'); return { lines }; }
        const res = await writeAgentsFile(root, content);
        add(res.ok ? `已生成 ${res.path}` : `已存在 ${res.path}，/init 不覆盖。`);
      }
      return { lines };
    }

    if (cmd === '/orchestrate' || cmd.startsWith('/orchestrate ')) {
      if (!commandOptions.safetyGate) { add('需要安全闸（当前环境异常）'); return { lines }; }
      try {
        const { combined, review } = await runOrchestrate(cmd.slice('/orchestrate'.length).trim(), commandOptions.subagents, {
          client, model, runOpts: commandOptions,
          log: (t) => add(t),
          onSubagentEvent: (ev) => { /* 静默，不阻塞 */ },
        });
        add('═══ 综合结果 ═══'); for (const l of combined.split('\n')) add(l);
        add('═══ 对抗审查 ═══'); for (const l of review.split('\n')) add(l);
      } catch (err) { add(String((err as Error)?.message ?? err)); }
      return { lines };
    }

    const goalCmd = cmd === '/goal' || cmd.startsWith('/goal ') || cmd === '/loop' || cmd.startsWith('/loop ');
    if (goalCmd) {
      if (!commandOptions.safetyGate) { add('需要安全闸（当前环境异常）'); return { lines }; }
      try {
        const raw = (cmd.startsWith('/goal') ? cmd.slice('/goal'.length) : cmd.slice('/loop'.length)).trim();
        const result = await runGoal(raw, {
          client, model, runOpts: commandOptions,
          log: (t) => add(t),
          onStream: () => ({
            start(prefix: string) { add(prefix); },
            chunk() { /* 流式逐字暂不实现，整行输出 */ },
            end() {},
          }),
          onSubagentEvent: () => {},
        });
        add(result);
      } catch (err) { add(String((err as Error)?.message ?? err)); }
      return { lines };
    }

    if (cmd === '/spec' || cmd.startsWith('/spec ')) {
      // /spec <特性>（1.0 P1-7）：生成 .omni/specs/<slug>/{requirements,design,tasks}.md
      const feature = cmd.slice('/spec'.length).trim();
      if (!feature) { add('用法：/spec <功能特性>'); return { lines }; }
      const { generateSpec } = await import('../agent/spec.js');
      const r = await generateSpec(client, model, feature, commandCwd, commandOptions.todoList);
      add(r.message);
      return { lines };
    }

    if (cmd === '/preset' || cmd.startsWith('/preset ')) {
      // /preset browser（1.0 P1-6）：一键安装浏览器自动化双雄 MCP（写全局配置）
      const { runPreset } = await import('../agent/preset.js');
      const r = await runPreset(cmd.slice('/preset'.length).trim());
      for (const l of r.lines) add(l);
      return { lines };
    }

    if (cmd === '/skill' || cmd.startsWith('/skill ')) {
      const args = cmd.slice('/skill'.length).trim();
      if (!args) {
        const skills = await discoverSkills();
        if (skills.length === 0) {
          add('未发现技能。用 /skill find <关键词> 网络检索，或 /skill add <owner/repo> 安装。');
        } else {
          add(`已发现 ${skills.length} 个技能：`);
          for (const sk of skills) add(`· ${sk.name} — ${sk.description}${sk.global ? '（全局）' : ''}`);
        }
        return { lines };
      }
      const findM = args.match(/^find\s+(.+)$/);
      if (findM) {
        add(`正在网络检索（npx skills find ${findM[1]}）…`);
        const { ok, output } = await runSkillsCli(['find', findM[1]]);
        if (!ok) { add(`检索失败：${output.slice(0, 300) || 'npx skills 不可用'}`); }
        else {
          const results = parseSkillFindResults(output);
          if (results.length === 0) { add(`没有匹配「${findM[1]}」的技能。`); }
          else { add(`找到 ${results.length} 个技能：`); for (const r of results.slice(0, 20)) add(`· ${r}`); }
        }
        return { lines };
      }
      const addM = args.match(/^add\s+(\S+)(?:\s+--skill\s+(.+))?$/);
      if (addM) {
        add(`正在安装 ${addM[1]}…`);
        const { ok, output } = await runSkillsCli(['add', addM[1], ...(addM[2] ? ['--skill', addM[2]] : []), '-y'], 180_000);
        add(ok ? '安装完成（已装入 .agents/skills 等目录，下次会话自动发现）。' : `安装失败：${output.slice(0, 300)}`);
        return { lines };
      }
      const showM = args.match(/^show\s+(\S+)$/);
      if (showM) {
        const content = await loadSkillContent(showM[1]);
        if (!content) { add(`未找到技能「${showM[1]}」`); }
        else { add(`技能「${showM[1]}」内容：`); for (const l of content.split('\n')) add(l); }
        return { lines };
      }
      add('用法：/skill（列出）· /skill find <词>（检索）· /skill add <repo>（安装）· /skill show <名>（查看）');
      return { lines };
    }

    if (cmd === '/settings' || cmd.startsWith('/settings ')) {
      // /settings 子设置：help 帮助 · models [refresh] 模型能力快照（原顶层命令已移入）；
      // 其余面板名走前端设置面板（见 app.js runSlashCommand 联动），后端保留兜底提示。
      const arg = cmd.slice('/settings'.length).trim();
      const sub = arg.split(/\s+/)[0] ?? '';
      const subArg = arg.slice(sub.length).trim();
      if (sub === 'help') {
        add('可用命令：/status（含上下文用量）/context <档位>|默认 /export /diff [--stat|--full] /rewind /doctor /trace /agents');
        add('/model [名称|add] /variants [级别] /permission [档位] /plan /clear /undo /redo /warnings /rollout /hooks');
        add('/skill (/skills) [find|add|show|create|delete] /compact /recap /review /btw /rename /session /resume /mcp [verbose] /init');
        add('/orchestrate /goal /loop /spec /preset /send /memory-apply /fork /compact /plugins list');
        add('/settings help（本帮助）· /settings models [refresh]（模型能力快照）· /settings <面板名>（打开设置面板）');
        return { lines };
      }
      if (sub === 'models') {
        if (!subArg) {
          const info = snapshotInfo();
          add(`模型能力快照：${info.source === 'user' ? '用户更新' : '内置快照'} · ${info.count} 模型 · 生成于 ${info.generatedAt.slice(0, 10)}（${info.ageDays} 天前）`);
          add('/settings models refresh 在线更新（models.dev → 用户配置目录，当前会话立即生效；默认不自动更新）');
        } else if (subArg === 'refresh') {
          add('正在拉取 models.dev 并重建快照…（无需 API Key）');
          const res = await refreshModelContextSnapshot();
          if (res.ok) {
            add(`✅ 快照已更新：${res.info.count} 模型 · 生成于 ${res.info.generatedAt.slice(0, 10)} · 当前会话立即生效`);
            add(`已写入 ${res.info.userFile}（下次启动自动覆盖内置；删除该文件恢复内置快照）`);
          } else {
            add(`✗ 快照更新失败：${res.error}（保留旧快照，可稍后重试）`);
          }
        } else {
          add(`未知子命令「${subArg}」——可用：/settings models（状态）· /settings models refresh（在线更新）`);
        }
        return { lines };
      }
      const panes = ['general（通用）', 'theme（主题）', 'pet（宠物）', 'apikey（模型配置）', 'mcp（MCP 服务）', 'skills（技能）', 'shortcuts（快捷键）', 'about（关于）'];
      if (!arg) {
        add('Web 设置面板已在前端打开（通用 / 主题 / 宠物 / 模型配置 / MCP 服务 / 技能 / 快捷键 / 关于）。');
        add(`可用面板：${panes.join(' / ')}（用法：/settings <面板名>，如 /settings theme；/settings help 查看命令帮助）`);
      } else {
        add(`Web 设置面板已在前端打开（请求面板：${arg}）。`);
        add(`可用面板：${panes.join(' / ')}`);
      }
      return { lines };
    }

    if (cmd === '/warnings') {
      // /warnings： retained 会话警告回看（与交互端同源 sessionWarnings）
      const { sessionWarnings } = await import('../agent/warnings.js');
      const kept = sessionWarnings();
      if (kept.length === 0) add('本会话暂无警告（MCP/信任/网络降级会保留在这里）。');
      else {
        add(`会话警告（${kept.length} 条）：`);
        for (const w of kept) add(`· [${w.source}] ${w.message}`);
      }
      return { lines };
    }
    if (cmd === '/rollout') {
      // /rollout：当前会话文件路径（交互端对等；Web 会话取自 s.file）
      const sp = s?.file ?? commandOptions.sessionPath;
      add(sp ? `当前会话文件：${sp}` : '当前无会话文件。');
      return { lines };
    }
    if (cmd === '/hooks') {
      // /hooks：生效中的 lifecycle hooks 只读视图（交互端对等）
      const { HOOK_EVENTS } = await import('../hooks/index.js');
      const defs = commandOptions.hooks?.list?.() ?? {};
      const events = HOOK_EVENTS.filter((e) => (defs[e] ?? []).length > 0);
      if (events.length === 0) add('未配置 hooks（配置文件 hooks 字段按事件配 command，改后重启生效）。');
      else {
        add(`hooks（${events.length} 个事件有配置）：`);
        for (const e of events) {
          const list = defs[e] ?? [];
          add(`· ${e}（${list.length}）：`);
          for (const d of list.slice(0, 8)) {
            add(`  · ${d.matcher ? `[${d.matcher}] ` : ''}${d.command ?? d.url ?? '（空定义）'}`);
          }
        }
      }
      return { lines };
    }
    if (cmd === '/skills' || cmd.startsWith('/skills ')) {
      // /skills：/skill 复数别名（交互端对等）
      return runSlashCommand(cmd.replace(/^\/skills/, '/skill'), s);
    }
    if (cmd === '/plugins' || cmd.startsWith('/plugins ')) {
      // /plugins：插件 list 只读（交互端透传顶层同实现；安装等写操作走设置页）
      const { runPluginCommand } = await import('../cli/plugin.js');
      const args = cmd.slice('/plugins'.length).trim().split(/\s+/).filter(Boolean);
      const sub = args[0] ?? 'list';
      if (sub !== 'list' && sub !== 'ls' && sub !== 'get') {
        add('Web 端仅支持查看：/plugins list（安装/启停走 omni plugin CLI 或设置页）。');
        return { lines };
      }
      const out: string[] = [];
      const origLog = console.log;
      const origErr = console.error;
      console.log = (...a: unknown[]) => { out.push(a.map(String).join(' ')); };
      console.error = (...a: unknown[]) => { out.push(a.map(String).join(' ')); };
      try {
        await runPluginCommand([sub, ...args.slice(1)]);
      } finally {
        console.log = origLog;
        console.error = origErr;
      }
      for (const l of out) add(l);
      return { lines };
    }
    if (cmd === '/models' || cmd.startsWith('/models ')) {
      // 顶层 /models 已移入 /settings models：保留迁移提示
      add('模型能力快照已移入 /settings models（/settings models refresh 在线更新）');
      return { lines };
    }

    // 自定义命令（OpenCode ConfigCommand / Codex reusable prompts）：Markdown / config / 可执行插件
    {
      const raw = cmd.slice(1).trim();
      const name = raw.split(/\s+/, 1)[0] ?? '';
      const rawArgs = raw.slice(name.length).trim();
      if (name) {
        const customCfg = commandOptions.cfg ?? cfg;
        const customTrusted = commandOptions.trusted !== false;
        const loaded = await loadCustomCommands(commandCwd, customCfg, { plugins: customTrusted ? (customCfg.plugins ?? []) : [] });
        const custom = loaded.commands.find((c) => c.name === name);
        if (custom) {
          const res = await executeCustomCommand(custom, rawArgs, { cwd: commandCwd, sessionId: s?.id, allowShell: customTrusted });
          if (res.error) {
            add(`自定义命令 /${name} 失败：${res.error}`);
            return { lines };
          }
          if (res.output) add(res.output);
          if (res.prompt) {
            if (!s) {
              add(`自定义命令 /${name} 需要活动会话才能发送 prompt（请先新建/选择会话）`);
              return { lines };
            }
            return { lines, prompt: res.prompt };
          }
          if (!res.output) add(`已执行自定义命令 /${name}`);
          return { lines };
        }
      }
    }
    add(`未知命令「${cmd}」。/settings help 查看可用命令。`);
    return { lines };
  }

  // Automation code action Safety 配置/审批上下文：权限档位读取运行时 runOpts.permission（/permission 切换即时生效）；
  // 需要审批时经 pendingRegistry 推送 Web 审批卡（支持允许/本会话记住/拒绝并说明，SSE + 轮询恢复）
  const automationCodeConfig = () => ({
    ...(runOpts.cfg ?? {}),
    permission: runOpts.permission ?? runOpts.cfg?.permission,
    auditLog: runOpts.cfg?.auditLog,
    dangerousPatterns: runOpts.cfg?.dangerousPatterns,
  });
  // Automation code action 审批等待超时（防止无客户端响应时挂死；OMNI_AUTOMATION_APPROVAL_TIMEOUT_MS 可覆盖）
  const automationApprovalTimeoutMs = (): number => {
    const raw = Number(process.env.OMNI_AUTOMATION_APPROVAL_TIMEOUT_MS ?? '');
    return Number.isFinite(raw) && raw > 0 ? Math.min(raw, 24 * 60 * 60 * 1000) : 120_000;
  };
  /** Automation 执行器：prompt 投递到目标/创建会话（运行中入持久队列，空闲直接启动）；shell 在 directory 执行 */
  const automationExecutor: AutomationExecutor = {
    prompt: async (action, record) => {
      const targetSid = action.to?.session || record.sessionId;
      if (!targetSid) return { outcome: 'failed', output: 'prompt automation 没有目标会话（创建时请带 sessionId 或 action.to.session）' };
      const target = sessions.get(targetSid) ?? await ensureSession(targetSid).catch(() => null);
      if (!target) return { outcome: 'failed', output: `目标会话不存在：${targetSid}` };
      if (runs.has(targetSid)) {
        const box = await hydrateInbox(target);
        box.push({ id: newInboxId(), sessionId: targetSid, text: action.prompt, mode: 'queue', createdAt: Date.now(), source: 'automation' });
        await saveInbox(target, box);
        emitInbox(targetSid, box);
        return { outcome: 'fired', output: `queued to ${targetSid}` };
      }
      const res = await sendMessage(targetSid, action.prompt, {});
      return res.error ? { outcome: 'failed', output: res.error } : { outcome: 'fired', output: `sent to ${targetSid}` };
    },
    shell: (action, record) => runShellAutomationAction(action, record),
    codeGateConfig: automationCodeConfig,
    codeApproval: (req, record) => pendingRegistry.addApproval(
      record?.sessionId || `automation:${record?.id ?? 'run'}`,
      req,
      { timeoutMs: automationApprovalTimeoutMs() }
    ),
    codeMcpTools: createMcpCodeToolInvoker(() => runOpts.mcpHandles ?? []),
  };
  // MCP 通知 → automations event trigger 自动订阅（attachRuntime 的 onNotify 闭包动态读取本钩子）
  runOpts.onMcpNotify = (serverName, method, params) => {
    void handleMcpAutomationNotification(serverName, method, params, automationExecutor)
      .then((ran) => { if (ran.length > 0) broadcast('automations.updated', { ran: ran.map((r) => r.id) }); })
      .catch(() => {});
  };
  // MCP Events（SEP-3415）轮询桥接：active event 自动化按游标拉取 mock/MCP 服务器事件（3s 下限）
  const announceMcpGap = (info: { server: string; event: string; cursor: string | null; source?: 'poll' | 'push' }): void => {
    const text = `MCP 事件流出现缺口：${info.server}/${info.event}（可能丢失事件）`;
    const key = `mcp-gap:${info.server}:${info.event}:${info.cursor ?? '-'}`;
    const res = pushWebNotificationRecord({
      category: 'info',
      text,
      notifKey: 'notif.mcpGap',
      notifParams: { server: info.server, event: info.event },
      key,
    });
    if (res.created) {
      emitEvent('notifications.updated', {
        notifications: listWebNotifications(),
        id: res.notification.id,
        reason: 'mcp.gap',
      });
    }
    emitEvent('mcp.gap', {
      server: info.server,
      event: info.event,
      cursor: info.cursor,
      source: info.source ?? 'poll',
      truncated: true,
      text,
    });
  };
  const mcpEventPoller = createMcpEventPoller(() => runOpts.mcpHandles ?? [], automationExecutor, {
    onRun: (ran) => { if (ran.length > 0) broadcast('automations.updated', { ran: ran.map((r) => r.id) }); },
    onActive: (info) => { if (info.truncated) announceMcpGap(info); },
  });
  const stopMcpEventPoller = mcpEventPoller.start();
  // 调度器：每 2s 检查到期 automation（unref 不阻止进程退出；handleExit 清理）
  const automationTimer = setInterval(() => {
    void tickAutomations(automationExecutor)
      .then((ran) => { if (ran.length > 0) broadcast('automations.updated', { ran: ran.map((r) => r.id) }); })
      .catch(() => {});
  }, 2000);
  automationTimer.unref?.();

  async function createWebSession(resumeId?: string, config?: SessionConfig): Promise<WebSession> {
    if (resumeId) {
      const file = await findSessionById(resumeId);
      if (!file) throw new Error('会话不存在');
      const loaded = await loadSession(file);
      if (!loaded) throw new Error('会话文件损坏，无法恢复');
      const restoredCwd = path.resolve(loaded.meta.project || process.cwd());
      assertSessionWorkspace(restoredCwd);
      if (config?.cwd) assertSessionWorkspace(config.cwd);
      const existing = sessions.get(loaded.meta.id);
      if (existing) {
        if (config && !runs.has(existing.id)) { existing.config = config; sessionRuntimes.delete(existing.id); }
        if (config?.cwd) await bindSessionWorkspace(existing, config.cwd);
        return existing;
      }
      const ws: WebSession = {
        id: loaded.meta.id,
        config,
        file,
        cwd: restoredCwd,
        messages: [...loaded.messages],
        persisted: persistableMessages(loaded.messages).length,
        title: loaded.meta.title ?? '',
        created: loaded.meta.created,
        updated: loaded.meta.updated,
      };
      sessions.set(ws.id, ws);
      if (config?.cwd) await bindSessionWorkspace(ws, config.cwd);
      broadcast('session.created', { id: ws.id, title: ws.title });
      return ws;
    }
    const cwd = path.resolve(config?.cwd ?? process.cwd());
    assertSessionWorkspace(cwd);
    const file = config?.ephemeral ? null : await createSession({ project: cwd, model: config?.model ?? runOpts.modelRuntime?.model ?? cfg.model });
    if (!file && !config?.ephemeral) throw new Error('创建会话失败（无法写入会话目录）');
    const id = file ? sessionIdFromPath(file) : `ephemeral-${randomUUID()}`;
    const now = Date.now();
    const ws: WebSession = { id, file, config, cwd, messages: [], persisted: 0, title: '', created: now, updated: now };
    sessions.set(id, ws);
    broadcast('session.created', { id, title: '', cwd });
    return ws;
  }

  /** 无标题会话的展示兜底：取首条用户消息前 30 字符作缩略标题（不落盘） */
  function firstUserSnippet(messages: ChatCompletionMessageParam[], max = 30): string {
    const m = messages.find((x) => x.role === 'user' && typeof x.content === 'string' && x.content.trim());
    const text = m ? (m.content as string).replace(/\s+/g, ' ').trim() : '';
    if (!text) return '';
    return text.length > max ? `${text.slice(0, max)}…` : text;
  }

  async function listWebSessions(): Promise<
    Array<{ id: string; title: string; messages: number; created: number; updated: number; project?: string; pinned?: boolean; archived?: boolean }>
  > {
    // 返回**全部**会话（含 project 字段与 pinned/archived 标记）——侧栏按工作区分组展示，
    // 置顶由前端排序（置顶分组），归档默认折叠；不按 cwd 过滤。
    // 自动标题生成失败的会话（网关不支持辅助请求等）用首条用户消息缩略兜底，
    // 避免列表里全是「新会话」无法分辨。
    const persisted = await listSessions();
    const out = [];
    for (const s of persisted) {
      const live = sessions.get(s.id);
      let title = s.title ?? '';
      if (!title) {
        const fromMemory = live ? firstUserSnippet(live.messages) : '';
        title = fromMemory;
        if (!fromMemory && s.path) {
          const loaded = await loadSession(s.path).catch(() => null);
          title = loaded ? firstUserSnippet(loaded.messages) : '';
        }
      }
      out.push({
        id: s.id,
        title,
        messages: live ? live.messages.length : s.messages,
        created: s.created,
        updated: live ? live.updated : s.updated,
        project: live?.cwd ?? s.project,
        ...(s.pinned ? { pinned: true } : {}),
        ...(s.archived ? { archived: true } : {}),
      });
    }
    // 内存中尚未落盘会话（防御性兜底——创建即落盘，正常不会出现）
    for (const s of sessions.values()) {
      if (s.config?.ephemeral) continue;
      if (!out.some((o) => o.id === s.id)) {
        out.push({ id: s.id, title: s.title, messages: s.messages.length, created: s.created, updated: s.updated, project: s.cwd });
      }
    }
    return out.sort((a, b) => {
      const ap = a.pinned ? 1 : 0;
      const bp = b.pinned ? 1 : 0;
      if (ap !== bp) return bp - ap;
      return b.updated - a.updated;
    });
  }

  /** 按需取会话（内存没有时从磁盘加载——服务重启后历史会话只在磁盘上；会话按 meta.project 独立绑定 cwd） */
  async function ensureSession(sessionId: string): Promise<WebSession> {
    const existing = sessions.get(sessionId);
    if (existing) return existing;
    const file = await findSessionById(sessionId);
    if (!file) throw new NotFoundError(`会话不存在：${sessionId}`);
    const loaded = await loadSession(file);
    if (!loaded) throw new NotFoundError('会话文件损坏，无法读取');
    const restoredCwd = path.resolve(loaded.meta.project || process.cwd());
    assertSessionWorkspace(restoredCwd);
    const ws: WebSession = {
      id: loaded.meta.id,
      file,
      cwd: restoredCwd,
      messages: [...loaded.messages],
      persisted: persistableMessages(loaded.messages).length,
      title: loaded.meta.title ?? '',
      created: loaded.meta.created,
      updated: loaded.meta.updated,
    };
    sessions.set(ws.id, ws);
    // 重启后唤醒持久 inbox（OpenCode wake_on_restart 对等）：加载侧车，若有待投递且会话空闲则自动出队
    void hydrateInbox(ws).then((items) => {
      if (items.length > 0) queueMicrotask(() => { void drainInbox(ws.id); });
    });
    return ws;
  }

  /** 取会话消息（过滤脚手架 system；供客户端刷历史/重连恢复） */
  async function sessionMessages(
    sessionId: string
  ): Promise<{ meta: { title: string | null; cwd?: string } | null; messages: ChatCompletionMessageParam[]; writeDiffs: Record<string, { path: string; original: string | null }> }> {
    const s = await ensureSession(sessionId);
    // write_file 改前落盘（历史 diff 左半按 callId 挂接；读失败降级为空）
    const writeDiffs = s.file ? await loadWriteDiffs(s.file).catch(() => ({})) : {};
    const filtered = s.messages.filter(isPersistable);
    const tree = loadBranchTree(s);
    let messages: ChatCompletionMessageParam[] = filtered;
    if (tree) {
      const annotations = annotateBranchMessages(tree);
      if (annotations.size > 0 && activePath(tree).messages.length === filtered.length) {
        messages = filtered.map((m, i) => {
          const info = annotations.get(i);
          return info ? ({ ...m, _branch: info } as unknown as ChatCompletionMessageParam) : m;
        });
      }
    }
    return { meta: { title: s.title || null, cwd: s.cwd }, messages, writeDiffs };
  }

  /** 404 语义错误（路由 catch 区分 404 与 400） */
  class NotFoundError extends Error {}

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);
    const p = opts.sharedProxy ? url.pathname.replace(/^\/w\/[a-f0-9]{24}(?=\/|$)/, '') || '/' : url.pathname;
    const parts = p.split('/').filter(Boolean);

    // 接入凭据：--token（Bearer / ?token= / Cookie）或账号登录会话（HttpOnly Cookie / Bearer）
    const authHeader = req.headers.authorization ?? '';
    const bearer = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : '';
    const qToken = url.searchParams.get('token') ?? '';
    if (token && qToken === token) {
      res.setHeader('Set-Cookie', `omni_web_token=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Strict${isSecureRequest(req) ? '; Secure' : ''}`);
    }
    const tokenCookie = readCookie(req, 'omni_web_token');
    const tokenValid = !!token && (bearer === token || qToken === token || tokenCookie === token);
    // Bearer 优先（小程序/脚本），浏览器走 Cookie
    const sessionToken = bearer || readCookie(req, SESSION_COOKIE);
    const sessionValid = !!webAuth && webAuth.verifyToken(sessionToken);
    const authed = tokenValid || sessionValid;
    // Cookie 认证（token-only 或账号会话）的写操作统一做同源校验，防跨站简单请求驱动 Agent。
    const usingBearer = !!bearer && ((!!token && bearer === token) || sessionValid);
    const usingCookie = !usingBearer && ((!!token && qToken !== token && tokenCookie === token) || sessionValid);
    if (usingCookie && req.method !== 'GET' && req.method !== 'HEAD' && crossOrigin(req)) {
      json(res, 403, { error: '跨站请求被拒绝' });
      return;
    }
    // 静态资源公开（登录页自身需要图标/样式；不含 index.html 与 API）
    const publicStatic =
      req.method === 'GET' &&
      ['/style.css', '/app.js', '/vendor.js', '/markdown-renderer.js', '/omni-mark.js', '/manifest.webmanifest', '/sw.js', '/icon.png', '/favicon.ico'].includes(p);

    if (webAuth) {
      // ---- 一次性配对码兑换（扫码免密登录；必须在门禁之前）----
      if (pair && p === '/api/auth/pair/redeem' && req.method === 'POST') {
        if (crossOrigin(req)) {
          json(res, 403, { error: '跨站请求被拒绝' });
          return;
        }
        const ip = clientIp(req);
        const wait = pairLimiter.lockedFor(ip);
        if (wait > 0) {
          json(res, 429, { error: `尝试过多，请 ${wait} 秒后再试` });
          return;
        }
        let body: Record<string, any>;
        try {
          body = await readBody(req, 64 * 1024);
        } catch {
          json(res, 400, { error: '请求格式错误' });
          return;
        }
        const code = normalizePairCode(typeof body.code === 'string' ? body.code : '');
        if (pair.used) {
          json(res, 401, { error: '配对码已使用，请在电脑上重新运行 omni pair' });
          return;
        }
        if (Date.now() > pair.expiresAt) {
          json(res, 401, { error: '配对码已过期，请在电脑上重新运行 omni pair' });
          return;
        }
        if (!code || code !== pair.code) {
          const lock = pairLimiter.fail(ip);
          json(res, 401, { error: lock > 0 ? `配对码不正确；已锁定 ${lock} 秒` : '配对码不正确' });
          return;
        }
        pair.used = true;
        pairLimiter.reset(ip);
        const issued = webAuth.issue();
        res.setHeader('Set-Cookie', sessionCookie(issued.token, webAuth.sessionDays * 86_400, isSecureRequest(req)));
        json(res, 200, { ok: true, user: webAuth.user, token: issued.token, expiresAt: issued.expiresAt });
        return;
      }

      // ---- 登录 / 登出（必须在门禁之前）----
      if (p === '/api/auth/login' && req.method === 'POST') {
        if (crossOrigin(req)) {
          json(res, 403, { error: '跨站请求被拒绝' });
          return;
        }
        const ip = clientIp(req);
        const wait = loginLimiter.lockedFor(ip);
        if (wait > 0) {
          json(res, 429, { error: `尝试过多，请 ${wait} 秒后再试` });
          return;
        }
        let body: Record<string, any>;
        try {
          body = await readBody(req, 64 * 1024);
        } catch {
          json(res, 400, { error: '请求格式错误' });
          return;
        }
        loginLimiter.prune();
        const username = typeof body.username === 'string' ? body.username : '';
        const password = typeof body.password === 'string' ? body.password : '';
        if (!username || !password || !webAuth.verifyCredentials(username, password)) {
          const lock = loginLimiter.fail(ip);
          json(res, 401, { error: lock > 0 ? `用户名或密码错误；已锁定 ${lock} 秒` : '用户名或密码错误' });
          return;
        }
        loginLimiter.reset(ip);
        const issued = webAuth.issue();
        res.setHeader('Set-Cookie', sessionCookie(issued.token, webAuth.sessionDays * 86_400, isSecureRequest(req)));
        json(res, 200, { ok: true, user: webAuth.user, token: issued.token, expiresAt: issued.expiresAt });
        return;
      }
      if (p === '/api/auth/logout' && req.method === 'POST') {
        webAuth.revoke(sessionToken);
        res.setHeader('Set-Cookie', [
          `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`,
          'omni_web_token=; Path=/; SameSite=Lax; Max-Age=0',
        ]);
        json(res, 200, { ok: true });
        return;
      }
      if (!authed && !publicStatic) {
        if (p.startsWith('/api')) {
          json(res, 401, { error: '未登录：请先登录', code: 'unauthorized' });
          return;
        }
        if (req.method === 'GET') {
          res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
          res.end(loginPageHtml());
          return;
        }
        json(res, 401, { error: '未登录：请先登录', code: 'unauthorized' });
        return;
      }
      // Cookie 会话的写操作做同源校验（Bearer / 小程序无 Origin，不受影响）
      if (!tokenValid && !bearer && req.method !== 'GET' && crossOrigin(req)) {
        json(res, 403, { error: '跨站请求被拒绝' });
        return;
      }
      if (p === '/login' && req.method === 'GET') {
        res.writeHead(302, { location: '/' });
        res.end();
        return;
      }
      if (p === '/api/auth/me' && req.method === 'GET') {
        json(res, 200, { user: webAuth.user, method: tokenValid ? 'token' : 'password' });
        return;
      }
    } else if (token && p.startsWith('/api') && !tokenValid) {
      json(res, 401, { error: '未授权：需要 Authorization: Bearer <令牌> 或 ?token=<令牌>' });
      return;
    }

    try {
      if (opts.sharedProxy) {
        const { proxySharedRequest } = await import('../server/proxy.js');
        proxySharedRequest(req, res, opts.sharedProxy);
        return;
      }
      // ---------- 首页（账号密码认证通过后才返回 SPA）----------
      if (req.method === 'GET' && (p === '/' || p === '/index.html')) {
        const asset = getAsset('index.html');
        if (asset === null) {
          res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' });
          res.end('资源缺失：web/index.html 不存在（npm run web:sync 重新生成）');
          return;
        }
        res.writeHead(200, { 'content-type': MIME['.html'], 'cache-control': 'no-cache' });
        res.end(asset);
        return;
      }

      // ---------- 事件长轮询（SSE 被 Cloudflare Quick Tunnel 等代理缓冲时的回退）----------
      if (p === '/api/events/poll' && req.method === 'GET') {
        const sinceRaw = url.searchParams.get('since');
        // 首次不带 since：只返回当前游标，避免重放历史事件
        if (sinceRaw === null) {
          json(res, 200, { seq: currentEventSeq(), events: [] });
          return;
        }
        const since = Number(sinceRaw);
        if (!Number.isFinite(since) || since < 0) {
          json(res, 400, { error: 'since 无效' });
          return;
        }
        const waitSec = Math.min(25, Math.max(0, Number(url.searchParams.get('timeout') ?? '20') || 0));
        let aborted = false;
        req.on('close', () => {
          aborted = true;
        });
        const deadline = Date.now() + waitSec * 1000;
        for (;;) {
          const batch = eventsSince(since);
          if (batch.events.length > 0 || batch.reset) {
            // 短批聚合：流式 token 不把长轮询打成每 chunk 一次请求；高并发命令 burst
            // 时也不会积压成超大 JSON 阻塞客户端事件循环。reset 直接返回（无需聚合）。
            if (!batch.reset) await new Promise((r) => setTimeout(r, 40));
            if (aborted) return;
            json(res, 200, eventsSince(since));
            return;
          }
          if (Date.now() >= deadline) {
            if (!aborted) json(res, 200, batch);
            return;
          }
          await new Promise((r) => setTimeout(r, 200));
        }
      }

      // ---------- SSE ----------
      if (p === '/api/events' && req.method === 'GET') {
        const sinceRaw = req.headers['last-event-id'] ?? url.searchParams.get('since');
        const since = sinceRaw == null ? currentEventSeq() : Number(sinceRaw);
        if (!Number.isSafeInteger(since) || since < 0) { json(res, 400, { error: '事件游标无效' }); return; }
        const replay = eventsSince(since);
        res.writeHead(200, {
          'content-type': 'text/event-stream',
          'cache-control': 'no-store',
          'x-accel-buffering': 'no',
          connection: 'keep-alive',
        });
        res.write(`event: ready\ndata: ${JSON.stringify({ version: VERSION, cwd: process.cwd(), seq: replay.seq, reset: replay.reset === true })}\n\n`);
        const l: WebBroadcast = (type, data, seq) => {
          res.write(`id: ${seq}\nevent: ${type}\ndata: ${JSON.stringify(data)}\n\n`);
        };
        for (const event of replay.events) l(event.type, event.data, event.seq);
        listeners.add(l);
        const hb = setInterval(() => res.write(': ping\n\n'), 15000);
        req.on('close', () => {
          clearInterval(hb);
          listeners.delete(l);
        });
        return;
      }

      // ---------- 静态页面 ----------
      if (req.method === 'GET' && (['/pet.html', '/pet.js', '/pet.css'].includes(p) || p === '/style.css' || p === '/app.js' || p === '/vendor.js' || p === '/markdown-renderer.js' || p === '/omni-mark.js' || p === '/manifest.webmanifest' || p === '/sw.js')) {
        const name = p.replace(/^\//, '');
        const asset = getAsset(name);
        if (asset === null) {
          res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' });
          res.end(`资源缺失：web/${name} 不存在（npm run web:sync 重新生成）`);
          return;
        }
        const ext = path.extname(name);
        // 静态页面不加缓存头（浏览器可能启发式缓存旧版 app.js/style.css，导致新功能
        // 看不到——如右上角通知系统；强制 no-cache，每次刷新都拿最新）
        res.writeHead(200, { 'content-type': MIME[ext] ?? 'text/plain; charset=utf-8', 'cache-control': 'no-cache' });
        res.end(asset);
        return;
      }
      if (req.method === 'GET' && p === '/icon.png') {
        const buf = getIconPng();
        if (!buf) {
          res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
          res.end('icon.png 缺失（npm run web:sync 重新生成）');
          return;
        }
        res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'no-store' });
        res.end(buf);
        return;
      }
      if (req.method === 'GET' && p === '/favicon.ico') {
        res.writeHead(204);
        res.end();
        return;
      }

      // ---------- REST API ----------
      if (await handlePetRequest(req, res, p)) return;
      if (parts[0] !== 'api') {
        json(res, 404, { error: 'Not Found' });
        return;
      }

      if ((p === '/api/snapshot' || p === '/api/pending') && req.method === 'GET') {
        const sessionId = url.searchParams.get('sessionId');
        const options = sessionId ? await runtimeFor(await ensureSession(sessionId)) : runOpts;
        const status = await buildStatus(options);
        json(res, 200, { status, seq: currentEventSeq(), ...pendingSnapshot(), active: activeSnapshot(), pet: await petSnapshot() });
        return;
      }

      if (p === '/api/status' && req.method === 'GET') {
        const statusSid = url.searchParams.get('sessionId');
        const statusOpts = statusSid ? await runtimeFor(await ensureSession(statusSid)) : runOpts;
        json(res, 200, await buildStatus(statusOpts));
        return;
      }

      // @ 提及文件：列出工作区下的文件/目录
      if (p === '/api/files' && req.method === 'GET') {
        const url = new URL(req.url || '', 'http://localhost');
        const query = url.searchParams.get('q') || '';
        const sidQ = url.searchParams.get('sessionId');
        const sQ = sidQ ? await ensureSession(sidQ).catch(() => null) : null;
        const cwd = sQ?.cwd ?? process.cwd();
        const NOISE_DIRS = new Set(['node_modules', '.git', 'dist', '__pycache__', '.next', '.cache', 'build', '.turbo', 'coverage']);
        const isHidden = (n: string) => n.startsWith('.') && !query.startsWith('.');
        const results: { name: string; path: string; isDir: boolean }[] = [];
        const dirPart = query.includes('/') ? query.slice(0, query.lastIndexOf('/') + 1) : '';
        const filePart = query.includes('/') ? query.slice(query.lastIndexOf('/') + 1) : query;
        const baseDir = dirPart ? cwd + '/' + dirPart : cwd;
        const collect = (dir: string, depth: number) => {
          if (depth > 3 || results.length >= 50) return;
          let entries: import('node:fs').Dirent[];
          try { entries = readdirSync(dir, { withFileTypes: true }); }
          catch { return; }
          if (!filePart) {
            for (const ent of entries) {
              if (NOISE_DIRS.has(ent.name) || isHidden(ent.name)) continue;
              const full = path.join(dir, ent.name);
              const rel = path.relative(cwd, full);
              results.push({ name: ent.name, path: rel, isDir: ent.isDirectory() });
              if (results.length >= 50) break;
            }
          } else {
            for (const ent of entries) {
              if (NOISE_DIRS.has(ent.name)) continue;
              const full = path.join(dir, ent.name);
              const rel = path.relative(cwd, full);
              const lower = ent.name.toLowerCase();
              if (lower.startsWith(filePart.toLowerCase()) || lower.includes(filePart.toLowerCase())) {
                if (!isHidden(ent.name)) results.push({ name: ent.name, path: rel, isDir: ent.isDirectory() });
              }
              if (results.length >= 50) return;
              if (ent.isDirectory()) collect(full, depth + 1);
            }
          }
        };
        try { collect(baseDir, 0); } catch {}
        results.sort((a, b) => {
          if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
          return a.name.localeCompare(b.name);
        });
        json(res, 200, results);
        return;
      }

      // 历史 ZIP 导出（DeepSeek chat-demo exportHistory 对等：全部会话 → 兼容格式 v3 ZIP）
      if (p === '/api/history/export' && req.method === 'GET') {
        const infos = await listSessions();
        const data: Array<{ meta: SessionMeta; messages: ChatCompletionMessageParam[]; branches?: unknown }> = [];
        for (const info of infos) {
          const loaded = await loadSession(info.path);
          if (!loaded) continue;
          let branches: unknown;
          const treeFile = `${info.path}.branches.json`;
          if (existsSync(treeFile)) {
            try {
              const parsed = parseBranchTree(readFileSync(treeFile, 'utf8'));
              if (parsed) branches = parsed;
            } catch { /* 损坏侧车忽略 */ }
          }
          data.push({ meta: loaded.meta, messages: persistableMessages(loaded.messages), ...(branches !== undefined ? { branches } : {}) });
        }
        const zip = exportHistoryArchive(data);
        const day = new Date().toISOString().slice(0, 10);
        res.writeHead(200, {
          'content-type': 'application/zip',
          'content-disposition': `attachment; filename="omni_data-${day}.zip"`,
          'content-length': String(zip.length),
          'cache-control': 'no-store',
        });
        res.end(zip);
        return;
      }
      // 历史 ZIP 导入（DeepSeek chat-demo importHistory 对等）：先完整解析校验，成功才替换全部会话；
      // 运行中拒绝导入，避免覆盖正在写入的会话文件。
      if (p === '/api/history/import' && req.method === 'POST') {
        if (runs.size > 0) {
          json(res, 409, { error: '有会话正在运行，请等待完成或取消后再导入' });
          return;
        }
        const raw = await readRawBody(req);
        const imported = importHistoryArchive(raw, {
          project: process.cwd(),
          model: runOpts.modelRuntime?.model ?? cfg.model ?? 'unknown',
        });
        const dir = sessionsDir();
        await mkdir(dir, { recursive: true });
        const before = await listSessions();
        const writes = imported.map((s) => ({
          meta: s.meta,
          file: path.join(dir, `${s.meta.id}.jsonl`),
          content: sessionJsonl(s.meta, s.messages),
          branches: s.branches,
        }));
        const existingFiles = (await readdir(dir)).filter((f) => f.endsWith('.jsonl') || f.endsWith('.jsonl.branches.json') || f.endsWith('.jsonl.inbox.jsonl'));
        for (const f of existingFiles) await rm(path.join(dir, f), { force: true });
        for (const w of writes) {
          await writeFile(w.file, w.content, 'utf8');
          if (w.branches !== undefined) await writeFile(`${w.file}.branches.json`, JSON.stringify(w.branches), 'utf8').catch(() => {});
        }
        for (const old of before) broadcast('session.deleted', { sessionId: old.id });
        sessions.clear();
        sessionRuntimes.clear();
        branchTrees.clear();
        sessionInboxes.clear();
        for (const w of writes) broadcast('session.created', { id: w.meta.id, title: w.meta.title ?? '' });
        json(res, 200, { ok: true, imported: writes.length });
        return;
      }

      // Service重启后未打开过的会话：/send 排队投递需要 ensureSession 唤醒持久 inbox（OpenCode wake on restart 对等）
      if (p === '/api/sessions' && req.method === 'GET') {
        json(res, 200, await listWebSessions());
        return;
      }

      /* ---------------- 服务端通知存储（通知中心跨客户端同步） ---------------- */
      if (p === '/api/notifications' && req.method === 'GET') {
        // 先同步其它工作区 worker 写入的落盘通知（无变化为无操作）
        if (syncWebNotificationsFromDisk()) {
          broadcast('notifications.updated', { notifications: listWebNotifications(), reason: 'sync' });
        }
        json(res, 200, { notifications: listWebNotifications() });
        return;
      }
      if (p === '/api/notifications' && req.method === 'POST') {
        const body = await readBody(req);
        const text = typeof body.text === 'string' ? body.text.trim() : '';
        if (!text) { json(res, 400, { error: '通知内容不能为空' }); return; }
        const result = pushWebNotificationRecord({
          category: body.category,
          sessionId: typeof body.sessionId === 'string' ? body.sessionId : null,
          sessionTitle: typeof body.sessionTitle === 'string' ? body.sessionTitle : undefined,
          text,
          ts: typeof body.ts === 'number' && Number.isFinite(body.ts) ? body.ts : undefined,
          read: body.read === true,
          refId: typeof body.refId === 'string' ? body.refId : undefined,
          key: typeof body.key === 'string' ? body.key : undefined,
          notifKey: typeof body.notifKey === 'string' ? body.notifKey : undefined,
          notifParams: body.notifParams,
        });
        if (result.created || result.changed) {
          broadcast('notifications.updated', { notifications: listWebNotifications(), id: result.notification.id, reason: 'push' });
        }
        json(res, result.created ? 201 : 200, {
          ok: true, created: result.created, changed: result.changed,
          notification: result.notification, notifications: listWebNotifications(),
        });
        return;
      }
      if (p === '/api/notifications/read' && req.method === 'POST') {
        const body = await readBody(req);
        const filter = {
          ...(Number.isFinite(body.id) ? { id: Number(body.id) } : {}),
          ...(typeof body.key === 'string' && body.key ? { key: body.key } : {}),
          ...(typeof body.refId === 'string' && body.refId ? { refId: body.refId } : {}),
          ...(typeof body.sessionId === 'string' && body.sessionId ? { sessionId: body.sessionId } : {}),
          ...(body.all === true ? { all: true } : {}),
        };
        if (Object.keys(filter).length === 0) { json(res, 400, { error: '缺少 id/key/refId/sessionId/all' }); return; }
        const changed = markWebNotificationsRead(filter);
        if (changed > 0) broadcast('notifications.updated', { notifications: listWebNotifications(), reason: 'read' });
        json(res, 200, { ok: true, changed, notifications: listWebNotifications() });
        return;
      }
      if (p === '/api/notifications/clear-read' && req.method === 'POST') {
        const removed = clearReadWebNotifications();
        if (removed > 0) broadcast('notifications.updated', { notifications: listWebNotifications(), reason: 'clear-read' });
        json(res, 200, { ok: true, removed, notifications: listWebNotifications() });
        return;
      }

      /* ---------------- Prompt Stash（OpenCode prompt/stash.tsx 对等） ---------------- */
      if (p === '/api/stash' && req.method === 'GET') {
        const entries = await readPromptStash(promptStashPath());
        json(res, 200, { items: entries.slice().reverse() });
        return;
      }
      if (p === '/api/stash' && req.method === 'POST') {
        const body = await readBody(req);
        const text = typeof body.text === 'string' ? body.text : '';
        if (!text.trim()) { json(res, 400, { error: '暂存内容为空' }); return; }
        const r = await pushPromptStash(text, { source: typeof body.source === 'string' ? body.source : undefined });
        json(res, 201, { entry: r.entry, items: r.entries.slice().reverse() });
        return;
      }
      if (p === '/api/stash/pop' && req.method === 'POST') {
        const r = await popPromptStash(promptStashPath());
        json(res, 200, { item: r.entry, items: r.entries.slice().reverse() });
        return;
      }
      const stashIdMatch = /^\/api\/stash\/([^/]+)$/.exec(p);
      if (stashIdMatch && req.method === 'DELETE') {
        const r = await removePromptStash(decodeURIComponent(stashIdMatch[1]!), promptStashPath());
        if (!r.entry) { json(res, 404, { error: 'Stash 项不存在' }); return; }
        json(res, 200, { item: r.entry, items: r.entries.slice().reverse() });
        return;
      }

      /* ---------------- 服务端持久输入队列（OpenCode session/input_inbox 对等） ---------------- */
      const inboxMatch = /^\/api\/sessions\/([^/]+)\/inbox(?:\/([^/]+))?(?:\/(take))?$/.exec(p);
      if (inboxMatch) {
        const boxSid = decodeURIComponent(inboxMatch[1]!);
        const sub = inboxMatch[2] !== undefined ? decodeURIComponent(inboxMatch[2]) : null;
        const isTake = inboxMatch[3] === 'take';
        const boxSession = await ensureSession(boxSid);
        const box = await hydrateInbox(boxSession);
        if (!sub && req.method === 'GET') {
          json(res, 200, { items: publicInboxItems(box) });
          return;
        }
        if (!sub && req.method === 'POST') {
          const body = await readBody(req);
          const text = typeof body.text === 'string' ? body.text : '';
          const attachments = Array.isArray(body.attachments) ? body.attachments as InboxAttachment[] : undefined;
          if (!text.trim() && !(attachments && attachments.length)) { json(res, 400, { error: '消息为空' }); return; }
          const mode: InboxMode = body.mode === 'steer' ? 'steer' : 'queue';
          const images = Array.isArray(body.images) ? body.images.filter((x: unknown): x is string => typeof x === 'string') : [];
          const item: InboxItem = {
            id: newInboxId(),
            sessionId: boxSid,
            text,
            mode,
            createdAt: Date.now(),
            ...(typeof body.source === 'string' && body.source ? { source: body.source } : {}),
            ...(attachments && attachments.length ? { attachments } : {}),
            ...(images.length ? { images } : {}),
          };
          const next = [...box, item];
          await saveInbox(boxSession, next);
          emitInbox(boxSid, next);
          json(res, 201, { item: publicInboxItems([item])[0], items: publicInboxItems(next) });
          if (!runs.has(boxSid)) queueMicrotask(() => { void drainInbox(boxSid); });
          return;
        }
        if (sub === 'reorder' && !isTake && req.method === 'POST') {
          const body = await readBody(req);
          const ids = Array.isArray(body.ids) ? body.ids.filter((x: unknown): x is string => typeof x === 'string') : [];
          const byId = new Map(box.map((i) => [i.id, i]));
          const ordered: InboxItem[] = [];
          for (const id of ids) { const it = byId.get(id); if (it) { ordered.push(it); byId.delete(id); } }
          for (const it of box) if (byId.has(it.id)) ordered.push(it);
          await saveInbox(boxSession, ordered);
          emitInbox(boxSid, ordered);
          json(res, 200, { ok: true, items: publicInboxItems(ordered) });
          return;
        }
        if (sub && isTake && req.method === 'POST') {
          const idx = box.findIndex((i) => i.id === sub);
          if (idx < 0) { json(res, 404, { error: '队列项不存在或已被消费' }); return; }
          const [item] = box.splice(idx, 1);
          await saveInbox(boxSession, box);
          emitInbox(boxSid, box);
          json(res, 200, { ok: true, item: publicInboxItems([item!])[0], items: publicInboxItems(box) });
          return;
        }
        if (sub && !isTake && req.method === 'PATCH') {
          const idx = box.findIndex((i) => i.id === sub);
          if (idx < 0) { json(res, 404, { error: '队列项不存在或已被消费' }); return; }
          const body = await readBody(req);
          const item = box[idx]!;
          if (typeof body.text === 'string' && body.text.trim()) item.text = body.text;
          if (body.mode === 'queue' || body.mode === 'steer') item.mode = body.mode;
          await saveInbox(boxSession, box);
          emitInbox(boxSid, box);
          json(res, 200, { ok: true, item: publicInboxItems([item])[0], items: publicInboxItems(box) });
          return;
        }
        if (sub && !isTake && req.method === 'DELETE') {
          const idx = box.findIndex((i) => i.id === sub);
          if (idx < 0) { json(res, 404, { error: '队列项不存在或已被消费' }); return; }
          const [item] = box.splice(idx, 1);
          await saveInbox(boxSession, box);
          emitInbox(boxSid, box);
          json(res, 200, { ok: true, item: publicInboxItems([item!])[0], items: publicInboxItems(box) });
          return;
        }
        json(res, 405, { error: 'Method Not Allowed' });
        return;
      }

      if (p === '/api/sessions' && req.method === 'POST') {
        const body = await readBody(req);
        let config = sanitizeSessionConfig(body.config);
        const rawCwd = typeof body.cwd === 'string' ? body.cwd.trim() : typeof body.directory === 'string' ? body.directory.trim() : '';
        if (rawCwd) {
          const resolved = path.resolve(rawCwd);
          if (!existsSync(resolved) || !statSync(resolved).isDirectory()) {
            json(res, 400, { error: '工作目录不存在或不是文件夹' });
            return;
          }
          config = { ...(config ?? {}), cwd: resolved };
        }
        const ws = await createWebSession(typeof body.resume === 'string' ? body.resume : undefined, config);
        json(res, 201, { id: ws.id, title: ws.title, cwd: ws.cwd });
        return;
      }

      const sid = parts[2]; // /api/sessions/:id/... → parts = ['api','sessions',id,action]
      const sessionPath = (action: string): string => `/api/sessions/${sid}/${action}`;
      if (sid) {
        if (p === sessionPath('messages') && req.method === 'GET') {
          json(res, 200, await sessionMessages(sid));
          return;
        }
        if (p === sessionPath('workspace') && req.method === 'POST') {
          const body = await readBody(req);
          const dir = typeof body.dir === 'string' ? body.dir.trim() : typeof body.cwd === 'string' ? body.cwd.trim() : '';
          if (!dir) { json(res, 400, { error: '缺少 dir' }); return; }
          const session = await ensureSession(sid);
          if (runs.has(sid)) { json(res, 409, { error: '会话正在运行，请先取消后再切换工作目录' }); return; }
          try {
            const resolved = await bindSessionWorkspace(session, dir);
            broadcast('session.workspace', { sessionId: session.id, cwd: resolved });
            json(res, 200, { ok: true, cwd: resolved });
          } catch (e) {
            json(res, 400, { error: e instanceof Error ? e.message : String(e) });
          }
          return;
        }
        if ((p === sessionPath('messages') || p === sessionPath('shell')) && req.method === 'POST') {
          const body = await readBody(req);
          const session = await ensureSession(sid);
          const send = async (): Promise<{ error?: string }> => {
            if (runs.has(sid)) return { error: '当前会话正在运行，可点击「取消」' };
            const config = sanitizeSessionConfig(body.config);
            if (config) {
              session.config = { ...session.config, ...config };
              sessionRuntimes.delete(sid);
            }
            const messageRoute = p === sessionPath('messages');
            // 消息版本切换（DeepSeek chat-demo selectMessageVersion 对等）：targetId 为 Turn id（用户版本）
            // 或 Reply id（助手版本）；重建当前选中路径并回写 JSONL + 广播刷新其它客户端。
            if (messageRoute && typeof body.selectBranch === 'string') {
              const tree = ensureBranchTree(session);
              if (!selectBranchVersion(tree, body.selectBranch)) {
                return { error: 'selectBranch 非法：版本不存在' };
              }
              await applyTreeToSession(session, tree);
              await saveBranchTree(session, tree);
              broadcast('branch.changed', { sessionId: sid });
              return {};
            }
            // 继续生成（DeepSeek chat-demo continueReply 对等）：仅允许继续「最后一条可落盘消息」且
            // 它是有正文、无工具调用的助手回答；移除旧回复并截断 JSONL 后带前缀重跑，新流续写
            // 拼回同一条 assistant（loop continuePrefix），旧回复在失败/取消时恢复。
            if (messageRoute && body.continueIndex !== undefined) {
              const visibleIdx = session.messages
                .map((m, i) => (isPersistable(m) ? i : -1))
                .filter((i) => i >= 0);
              const vi = body.continueIndex === true || body.continueIndex === 'last'
                ? visibleIdx.length - 1
                : Number(body.continueIndex);
              const actual = Number.isInteger(vi) ? visibleIdx[vi] : undefined;
              if (actual === undefined || vi !== visibleIdx.length - 1) {
                return { error: 'continueIndex 非法：只能继续最后一条回答' };
              }
              const target = session.messages[actual];
              const targetContent = target?.role === 'assistant' && typeof target.content === 'string' ? target.content : '';
              const hasTools = target?.role === 'assistant' && Array.isArray(target.tool_calls) && target.tool_calls.length > 0;
              if (!target || target.role !== 'assistant' || !targetContent.trim() || hasTools) {
                return { error: 'continueIndex 非法：回答为空或包含工具调用，不能继续生成' };
              }
              session.messages.splice(actual, 1);
              const keep = persistableMessages(session.messages).length;
              if (session.file) await truncateSessionFile(session.file, keep).catch(() => null);
              session.persisted = keep;
              session.updated = Date.now();
              return sendMessage(sid, '', {
                continueFrom: { prefix: targetContent, index: vi, previous: target },
              });
            }
            // 编辑提问 / 重新生成（DeepSeek Web 消息级操作对等）：先截断内存与 JSONL 会话文件，
            // 再以编辑后的文本或原用户消息重跑本轮。索引基于客户端可见的可落盘消息列表。
            if (messageRoute && (typeof body.editIndex === 'number' || typeof body.regenerate === 'number' || body.regenerate === true)) {
              const visibleIdx = session.messages
                .map((m, i) => (isPersistable(m) ? i : -1))
                .filter((i) => i >= 0);
              let keepBase = -1;
              let existingUser = false;
              let editText = typeof body.text === 'string' ? body.text : '';
              let editAtts: WebAttachment[] | undefined = Array.isArray(body.attachments) ? body.attachments : undefined;
              let branchAction: { type: 'edit'; targetTurnId: string } | { type: 'regenerate'; turnId: string } | undefined;
              const branchTreeForOp = ensureBranchTree(session);
              if (body.editIndex !== undefined) {
                const vi = Number(body.editIndex);
                const actual = Number.isInteger(vi) ? visibleIdx[vi] : undefined;
                const target = actual !== undefined ? session.messages[actual] : undefined;
                if (!target || target.role !== 'user' || actual === undefined) return { error: 'editIndex 非法：必须指向一条用户消息' };
                if (editAtts === undefined) editAtts = attachmentsFromUserContent(target.content);
                const atts = sanitizeAttachments(editAtts);
                if (!editText.trim() && !atts.length) return { error: '消息为空' };
                keepBase = actual;
                const loc = locateTurnByMessageIndex(branchTreeForOp, vi);
                if (loc?.kind === 'user') branchAction = { type: 'edit', targetTurnId: loc.turnId };
              } else {
                const visible = visibleIdx.map((i) => session.messages[i]!);
                let vi = -1;
                if (typeof body.regenerate === 'number' && Number.isInteger(body.regenerate)) {
                  vi = body.regenerate;
                } else {
                  for (let i = visible.length - 1; i >= 0; i--) {
                    if (visible[i]?.role === 'assistant') { vi = i; break; }
                  }
                }
                if (vi < 0 || vi >= visible.length || visible[vi]?.role !== 'assistant') {
                  return { error: 'regenerate 非法：未找到可重新生成的助手回答' };
                }
                const actualAssistant = visibleIdx[vi]!;
                let userActual = -1;
                for (let i = actualAssistant - 1; i >= 0; i--) {
                  if (session.messages[i]?.role === 'user') { userActual = i; break; }
                }
                if (userActual < 0) return { error: '找不到该回答对应的用户消息' };
                keepBase = userActual + 1; // 保留用户消息本身，只丢弃其后的回答与后续轮次
                existingUser = true;
                const loc = locateTurnByMessageIndex(branchTreeForOp, vi);
                if (loc && loc.kind !== 'user') branchAction = { type: 'regenerate', turnId: loc.turnId };
              }
              session.messages.splice(keepBase);
              const keep = persistableMessages(session.messages).length;
              if (session.file) await truncateSessionFile(session.file, keep).catch(() => null);
              session.persisted = keep;
              session.updated = Date.now();
              if (existingUser) return sendMessage(sid, '', { existingUser: true, ...(branchAction ? { branch: branchAction } : {}) });
              return sendMessage(sid, editText, { attachments: editAtts, ...(branchAction ? { branch: branchAction } : {}) });
            }
            return sendMessage(sid, p === sessionPath('shell') ? String(body.command ?? '') : typeof body.text === 'string' ? body.text : '', {
              shell: p === sessionPath('shell'),
              attachments: Array.isArray(body.attachments) ? body.attachments : undefined,
            });
          };
          const requestId = body.requestId;
          if (requestId !== undefined && (typeof requestId !== 'string' || !/^[\w.-]{1,128}$/.test(requestId))) {
            json(res, 400, { error: 'requestId 无效' }); return;
          }
          const err = requestId ? await messageRequests.run(`${sid}:${requestId}`, { text: body.text, command: body.command, shell: p.endsWith('/shell'), attachments: body.attachments, config: body.config }, send) : await send();
          if (err.error) {
            json(res, 409, err);
            return;
          }
          json(res, 202, { ok: true });
          return;
        }
        if (p === sessionPath('cancel') && req.method === 'POST') {
          runs.get(sid)?.controller.abort();
          cancelPending(sid);
          json(res, 200, { ok: true });
          return;
        }
        // 会话置顶/归档（2026-09 补课）：pin 切换，archive/unarchive 设置
        if ((p === sessionPath('pin') || p === sessionPath('archive') || p === sessionPath('unarchive')) && req.method === 'POST') {
          const file = await findSessionById(sid);
          if (!file) {
            json(res, 404, { error: `会话不存在：${sid}` });
            return;
          }
          if (p.endsWith('/pin')) {
            const loaded = await loadSession(file).catch(() => null);
            const next = !(loaded?.meta.pinned ?? false);
            await updateSessionMeta(file, { pinned: next });
            json(res, 200, { ok: true, pinned: next });
          } else {
            const archived = p.endsWith('/archive');
            await updateSessionMeta(file, { archived });
            json(res, 200, { ok: true, archived });
          }
          return;
        }
        // 子代理独立停止：body = { seq }（工具配对序号）→ 只停那一张 delegate 卡片
        if (p === sessionPath('subagents/stop') && req.method === 'POST') {
          const body = await readBody(req);
          const seq = Number(body.seq);
          if (!Number.isFinite(seq)) {
            json(res, 400, { error: 'seq 非法' });
            return;
          }
          const ro = runs.get(sid) ? await runtimeFor(sessions.get(sid)!) : null;
          if (!ro?.stopSubagent) {
            json(res, 409, { error: '当前会话未在运行或子代理已结束' });
            return;
          }
          ro.stopSubagent(seq);
          json(res, 200, { ok: true });
          return;
        }
        if (p === sessionPath('steer') && req.method === 'POST') {
          // steer 打断：写入 interruptText + abort → loop 在流中断后取走消息插入同一轮
          const run0 = runs.get(sid);
          if (!run0) {
            json(res, 409, { error: '当前会话未在运行' });
            return;
          }
          const body = await readBody(req);
          const text = typeof body.text === 'string' ? body.text.trim() : '';
          if (!text) { json(res, 400, { error: '消息为空' }); return; }
          // 直接写入本运行的中断槽 + abort（runOpts.interruptPending 是只读探测，不能传参）
          // 注意：这里**不**广播 user.message——loop 处理中断时会经 output.onUserMessage
          // 广播一次（唯一来源）；若在此处再广播，前端会收到两条 user.message（一条 steer、
          // 一条 loop 的），对话流出现**重复的两条打断消息**（用户反馈「Cmd+Enter 一次发出两个」）。
          run0.interruptText = text;
          run0.controller.abort();
          json(res, 202, { ok: true });
          return;
        }
        if (p === sessionPath('approval') && req.method === 'POST') {
          const body = await readBody(req);
          const id = typeof body.approvalId === 'string' ? body.approvalId : '';
          const entry = approvals.get(id);
          if (!entry || entry.sessionId !== sid) {
            json(res, 404, { error: '审批请求不存在或已过期' });
            return;
          }
          approvals.delete(id);
          const allow = body.allow === true;
          const remember = allow && body.remember === true;
          const feedback = typeof body.feedback === 'string' ? body.feedback.trim().slice(0, 2000) : '';
          if (remember) rememberSessionApproval(entry.sessionId, entry.request);
          entry.resolve(allow ? (remember ? { allow: true, remember: true } : true) : feedback ? { allow: false, feedback } : false);
          broadcast('approval.resolved', {
            sessionId: entry.sessionId,
            approvalId: id,
            allow,
            ...(remember ? { remember: true } : {}),
            ...(feedback ? { feedback } : {}),
          });
          json(res, 200, { ok: true });
          return;
        }
        if (p === sessionPath('ask') && req.method === 'POST') {
          const body = await readBody(req);
          const id = typeof body.askId === 'string' ? body.askId : '';
          const entry = asks.get(id);
          if (!entry || entry.sessionId !== sid) {
            json(res, 404, { error: '提问请求不存在或已过期' });
            return;
          }
          asks.delete(id);
          const questions = entry.questions ?? legacyAskQuestions(entry.question, entry.options, entry.multiple);
          let result: AskResult | null = null;
          if (Array.isArray(body.answers)) {
            // 多问题工作流：answers = 每题答案数组（允许空数组 = Unanswered）
            const answers = body.answers.slice(0, questions.length).map((row: unknown) =>
              Array.isArray(row) ? row.map(String).filter(Boolean) : []
            );
            while (answers.length < questions.length) answers.push([]);
            result = buildAskResult(questions, answers);
          } else {
            const raw = Array.isArray(body.choices) ? body.choices.map(String).filter(Boolean) : null;
            if (raw && raw.length > 0) {
              if (questions.length > 1) {
                result = buildAskResult(questions, questions.map((_, i) => (i === 0 ? raw : [])));
              } else {
                const custom = raw.some((c) => !entry.options.includes(c));
                result = {
                  choice: raw.join(entry.multiple ? '、' : ''),
                  custom,
                  choices: raw,
                  answers: [raw],
                };
              }
            }
          }
          entry.resolve(result);
          broadcast('ask.resolved', {
            sessionId: entry.sessionId,
            askId: id,
            choices: result ? result.choices : null,
            ...(result?.answers ? { answers: result.answers } : {}),
          });
          json(res, 200, { ok: true });
          return;
        }
        if (p === sessionPath('rename') && req.method === 'POST') {
          // 重命名会话（⋯ 菜单）：更新内存 + 会话文件 meta + 广播
          const body = await readBody(req);
          const title = typeof body.title === 'string' ? body.title.trim().slice(0, 60) : '';
          if (!title) {
            json(res, 400, { error: '标题不能为空' });
            return;
          }
          const s = await ensureSession(sid);
          s.title = title;
          if (s.file) await updateSessionTitle(s.file, title).catch(() => {});
          broadcast('title', { sessionId: sid, title });
          json(res, 200, { ok: true, title });
          return;
        }
        if (p === sessionPath('delete') && req.method === 'DELETE') {
          // 服务重启后未打开过的会话只在磁盘上：先 ensureSession 载入再删。
          const s = sessions.get(sid) ?? await ensureSession(sid).catch(() => null);
          if (!s) throw new NotFoundError(`会话不存在：${sid}`);
          if (runs.has(sid)) {
            json(res, 409, { error: '会话正在运行，请先取消' });
            return;
          }
          if (s.file) {
            await rm(`${s.file}.branches.json`, { force: true }).catch(() => {});
            await rm(`${s.file}.inbox.jsonl`, { force: true }).catch(() => {});
            await rm(s.file, { force: true }).catch(() => {});
            await removeCheckpoints(s.file).catch(() => {});
          }
          branchTrees.delete(sid);
          sessionInboxes.delete(sid);
          clearSessionApprovals(sid);
          sessions.delete(sid);
          sessionRuntimes.delete(sid);
          configuredRuntimes.delete(sid);
          broadcast('session.deleted', { sessionId: sid });
          json(res, 200, { ok: true });
          return;
        }
      }

      // 跨端主题目录（OpenCode discoverThemes 对等）：内置 + 全局/项目 themes/*.json
      if (p === '/api/themes' && req.method === 'GET') {
        const themes = getAllThemeDefinitions(process.cwd()).map(serializableThemeDefinition);
        json(res, 200, { themes, active: runOpts.cfg?.theme?.name ?? DEFAULT_THEME_NAME });
        return;
      }
      if (p === '/api/settings/model-capabilities' && req.method === 'GET') {
        // 模型能力表查询（models.dev 快照）：设置面板「模型配置」编辑表单自动补缺用
        const name = url.searchParams.get('name') ?? '';
        json(res, 200, resolveModelCapabilities(name));
        return;
      }

      if (p === '/api/settings' && req.method === 'POST') {
        const body = await readBody(req);
        // API Key（可选）：覆盖当前模型端点（仅本次运行，不写配置文件）
        if (typeof body.apiKey === 'string' && body.apiKey.trim()) {
          cfg.apiKey = body.apiKey.trim();
          const ep = runOpts.models?.find((m) => m.name === runOpts.modelRuntime?.model) ?? null;
          const client = createClient(
            {
              name: runOpts.modelRuntime?.model ?? cfg.model,
              baseURL: ep?.baseURL ?? cfg.baseURL,
              apiKey: cfg.apiKey,
              userAgent: ep?.userAgent ?? cfg.userAgent,
              headers: ep?.headers,
            },
            cfg.apiKey
          );
          runOpts.modelRuntime = { client, model: runOpts.modelRuntime?.model ?? cfg.model };
        }
        if (typeof body.model === 'string' && body.model) {
          if (!(await switchModel(body.model))) {
            json(res, 400, { error: `未知模型：${body.model}` });
            return;
          }
        }
        if (typeof body.permission === 'string' && ['read', 'safe', 'ask', 'full'].includes(body.permission)) {
          runOpts.permission = body.permission as RunContext['runOpts']['permission'];
          runOpts.safetyGate?.setTier(body.permission as never);
        }
        if (typeof body.reasoningEffort === 'string' && body.reasoningEffort) {
          runOpts.reasoningEffort = body.reasoningEffort;
        }
        // 上下文窗口手动覆盖（模型面板滑条；null = 清除回跟随模型自动）
        if (body.contextLimit === null || (typeof body.contextLimit === 'number' && Number.isFinite(body.contextLimit))) {
          if (body.contextLimit === null) {
            delete cfg.contextLimit;
            if (runOpts.cfg) delete runOpts.cfg.contextLimit;
            if (runOpts.context) {
              const ep = (runOpts.models ?? []).find((m) => m.name === runOpts.modelRuntime?.model);
              runOpts.context.contextLimit = ep?.limit?.context;
            }
          } else if (body.contextLimit > 0) {
            const v = Math.floor(body.contextLimit);
            cfg.contextLimit = v;
            if (runOpts.cfg) runOpts.cfg.contextLimit = v;
            if (runOpts.context) runOpts.context.contextLimit = v;
          } else {
            json(res, 400, { error: 'contextLimit 非法（正整数 token 数，或 null 清除）' });
            return;
          }
          const pr = persistContextLimitToConfig(body.contextLimit === null ? null : Math.floor(body.contextLimit), cfg);
          if (!pr.ok) {
            json(res, 400, { error: pr.message });
            return;
          }
        }
        if (typeof body.planMode === 'boolean') {
          runOpts.planMode = body.planMode;
        }
        // 智能搜索开关（DeepSeek Web「智能搜索」对等）：工具可见性 + 持久化 + 同步各会话运行时
        if (typeof body.webSearch === 'boolean') {
          runOpts.webSearch = body.webSearch;
          if (runOpts.cfg) runOpts.cfg.webSearch = body.webSearch;
          cfg.webSearch = body.webSearch;
          for (const ro of sessionRuntimes.values()) ro.webSearch = body.webSearch;
          const { persistGlobalBoolToConfig } = await import('../config/write.js');
          persistGlobalBoolToConfig('webSearch', body.webSearch, '智能搜索开关');
        }
        if (body.webTheme === 'light' || body.webTheme === 'dark' || body.webTheme === 'system') {
          // 设置面板「主题」tab：运行时应用（buildStatus 下发）+ 持久化到配置文件
          if (runOpts.cfg) runOpts.cfg.webTheme = body.webTheme;
          persistWebThemeToConfig(body.webTheme, cfg);
        }
        if (typeof body.themeName === 'string' && body.themeName.trim()) {
          // 命名主题（与 TUI /settings theme 共享 config.theme.name 与同一主题目录）
          const name = body.themeName.trim();
          const known = getAllThemeDefinitions(process.cwd()).some((d) => d.name === name);
          if (!known) { json(res, 400, { error: `未知主题：${name}` }); return; }
          if (runOpts.cfg) runOpts.cfg.theme = { ...(runOpts.cfg.theme ?? {}), name };
          cfg.theme = { ...(cfg.theme ?? {}), name };
          persistThemeToConfig({ name }, cfg);
        }
        if (body.language === 'zh' || body.language === 'en') {
          // 设置面板「通用 → 语言」：运行时应用 + 持久化（与 CLI 的 /settings 语言一致）
          if (runOpts.cfg) runOpts.cfg.language = body.language;
          persistLanguageToConfig(body.language, cfg);
        }
        if (typeof body.webConcurrency === 'number' && Number.isFinite(body.webConcurrency) && body.webConcurrency >= 1 && body.webConcurrency <= 16) {
          const val = Math.floor(body.webConcurrency);
          if (runOpts.cfg) runOpts.cfg.webConcurrency = val;
          cfg.webConcurrency = val;
          persistWebConcurrencyToConfig(val, cfg);
        }
        // AI 自动审批开关（2026-09 补课）：运行时 + 持久化（审阅器实时读 cfg.autoReview）
        if (typeof body.autoReview === 'boolean') {
          if (runOpts.cfg) runOpts.cfg.autoReview = body.autoReview;
          cfg.autoReview = body.autoReview;
          const { persistGlobalBoolToConfig } = await import('../config/write.js');
          persistGlobalBoolToConfig('autoReview', body.autoReview, '自动审批开关');
        }
        // 成本展示开关：Web 状态行/回合统计是否显示价格（默认开；只隐藏显示，不停累计）
        if (typeof body.showCost === 'boolean') {
          if (runOpts.cfg) runOpts.cfg.showCost = body.showCost;
          cfg.showCost = body.showCost;
          const { persistGlobalBoolToConfig } = await import('../config/write.js');
          persistGlobalBoolToConfig('showCost', body.showCost, '成本展示开关');
        }
        // 设置面板「状态栏」tab：哪些统计段显示在输入区下方（勾选开关 → statusline 数组）
        if (Array.isArray(body.statusline)) {
          const known = new Set(STATUSLINE_DEFAULT);
          const next = (body.statusline as unknown[]).map(String).filter((x) => known.has(x));
          if (runOpts.cfg) runOpts.cfg.statusline = next;
          cfg.statusline = next;
          persistStatuslineToConfig(next, cfg);
        }
        // —— providers 分组动作（Doc/specs/settings-providers-spec.md）：一个端点配置多个模型 ——
        // provider 级新建/更新（共享 baseURL/apiKey/userAgent/headers）
        if (body.providerConfig && typeof body.providerConfig === 'object') {
          const pc = body.providerConfig as Record<string, unknown>;
          const provider = typeof pc.provider === 'string' ? pc.provider.trim() : '';
          if (!provider) { json(res, 400, { error: '缺少 provider 名称' }); return; }
          const baseURL = typeof pc.baseURL === 'string' && pc.baseURL.trim() ? pc.baseURL.trim() : undefined;
          const apiKey = typeof pc.apiKey === 'string' && pc.apiKey.trim() ? pc.apiKey.trim() : undefined;
          const userAgent = typeof pc.userAgent === 'string' && pc.userAgent.trim() ? pc.userAgent.trim() : undefined;
          // 自定义请求头：对象或多行文本（每行「名称: 值」）；空 = 清除；未提供 = 保留
          const headers = parseHeadersInput(pc.headers);
          const pr = persistProviderConfigToGlobal({ provider, baseURL, apiKey, userAgent, headers }, cfg);
          if (!pr.ok) { json(res, 400, { error: pr.message }); return; }
          syncProviderFields(provider, { baseURL, apiKey, userAgent, headers });
          syncCfgProvider(provider, (p) => {
            const next = { ...(p ?? {}) } as Record<string, unknown>;
            if (baseURL) next.baseURL = baseURL;
            if (apiKey) next.apiKey = apiKey;
            if (userAgent) next.userAgent = userAgent;
            if (headers !== undefined) {
              if (headers) next.headers = headers;
              else delete next.headers;
            }
            return next;
          });
        }
        // 组内模型新增/更新（含继承/覆盖开关、元数据）
        if (body.providerModel && typeof body.providerModel === 'object') {
          const pm = body.providerModel as Record<string, unknown>;
          const provider = typeof pm.provider === 'string' ? pm.provider.trim() : '';
          const modelName = typeof pm.modelName === 'string' ? pm.modelName.trim() : '';
          if (!provider || !modelName) { json(res, 400, { error: '缺少 provider 或模型名' }); return; }
          const apiModel = typeof pm.apiModel === 'string' && pm.apiModel.trim() ? pm.apiModel.trim() : undefined;
          const displayName = typeof pm.displayName === 'string' && pm.displayName.trim() ? pm.displayName.trim() : undefined;
          const efforts = Array.isArray(pm.reasoningEffortOptions)
            ? (pm.reasoningEffortOptions as unknown[]).map(String).filter((x) => x.trim())
            : undefined;
          const effort = typeof pm.reasoningEffort === 'string' && pm.reasoningEffort.trim() ? pm.reasoningEffort.trim() : undefined;
          const ctxLimit = typeof pm.contextLimit === 'number' && pm.contextLimit > 0 ? Math.floor(pm.contextLimit) : undefined;
          const overrideBaseURL = typeof pm.overrideBaseURL === 'string' && pm.overrideBaseURL.trim() ? pm.overrideBaseURL.trim() : undefined;
          const overrideApiKey = typeof pm.overrideApiKey === 'string' && pm.overrideApiKey.trim() ? pm.overrideApiKey.trim() : undefined;
          const pr = persistProviderModelToGlobal(
            { provider, modelName, apiModel, displayName, reasoningEffortOptions: efforts, reasoningEffort: effort, contextLimit: ctxLimit, overrideBaseURL, overrideApiKey },
            cfg
          );
          if (!pr.ok) { json(res, 400, { error: pr.message }); return; }
          // 运行时：加入扁平表（继承端点 → 从 provider 取；覆盖 → 用模型级）
          const p = runOpts.cfg?.providers?.[provider];
          const entry: Record<string, unknown> = {
            provider,
            ...(overrideBaseURL ? { baseURL: overrideBaseURL } : p?.baseURL ? { baseURL: p.baseURL } : {}),
            ...(overrideApiKey ? { apiKey: overrideApiKey } : p?.apiKey ? { apiKey: p.apiKey } : {}),
            ...(p?.userAgent ? { userAgent: p.userAgent } : {}),
            ...(p?.headers ? { headers: p.headers } : {}),
            ...(apiModel ? { apiModel } : {}),
            ...(displayName ? { displayName } : {}),
            ...(efforts ? { reasoningEffortOptions: efforts } : {}),
            ...(effort ? { reasoningEffort: effort } : {}),
            ...(ctxLimit ? { limit: { context: ctxLimit } } : {}),
          };
          const key = addProviderModelToRunOpts(provider, modelName, entry);
          if ((runOpts.modelRuntime?.model ?? '') === key && (overrideBaseURL !== undefined || overrideApiKey !== undefined)) {
            rebuildRuntimeFor(key);
          }
          // 镜像到 runOpts.cfg.providers（buildStatus 数据源）
          syncCfgProvider(provider, (p) => {
            const cur = { ...(p ?? {}) } as Record<string, unknown>;
            const models = (cur.models && typeof cur.models === 'object' && !Array.isArray(cur.models)
              ? { ...(cur.models as Record<string, unknown>) } : {}) as Record<string, unknown>;
            const me = (models[modelName] && typeof models[modelName] === 'object' && !Array.isArray(models[modelName])
              ? { ...(models[modelName] as Record<string, unknown>) } : {}) as Record<string, unknown>;
            if (apiModel !== undefined) me.apiModel = apiModel;
            if (displayName !== undefined) me.displayName = displayName;
            if (efforts !== undefined) me.reasoningEffortOptions = efforts;
            if (effort !== undefined) me.reasoningEffort = effort;
            if (ctxLimit !== undefined) me.limit = { context: ctxLimit };
            if (overrideBaseURL !== undefined) me.baseURL = overrideBaseURL;
            else delete me.baseURL;
            if (overrideApiKey !== undefined) me.apiKey = overrideApiKey;
            else delete me.apiKey;
            models[modelName] = me;
            cur.models = models;
            return cur;
          });
        }
        // 删除 provider（无 modelName）或组内模型
        if (body.providerRemove && typeof body.providerRemove === 'object') {
          const pr = body.providerRemove as Record<string, unknown>;
          const provider = typeof pr.provider === 'string' ? pr.provider.trim() : '';
          if (!provider) { json(res, 400, { error: '缺少 provider 名称' }); return; }
          const modelName = typeof pr.modelName === 'string' && pr.modelName.trim() ? pr.modelName.trim() : undefined;
          const rem = modelName
            ? removeProviderModelFromGlobal(provider, modelName, cfg)
            : removeProviderFromGlobal(provider, cfg);
          if (!rem.ok) { json(res, 400, { error: rem.message }); return; }
          removeProviderFromRunOpts(provider, modelName);
          syncCfgProvider(provider, (p) => {
            if (!p) return p ?? null;
            if (modelName) {
              const models = { ...((p.models ?? {}) as Record<string, unknown>) } as Record<string, unknown>;
              delete models[modelName];
              p.models = models;
              return p;
            }
            return null; // 删整个 provider
          });
        }
        // 设为默认模型（D7）：写顶层 model + 运行时切换
        if (body.setDefaultModel && typeof body.setDefaultModel === 'object') {
          const sdm = body.setDefaultModel as Record<string, unknown>;
          const model = typeof sdm.model === 'string' && sdm.model.trim() ? sdm.model.trim() : '';
          if (!model) { json(res, 400, { error: '缺少模型名' }); return; }
          if (!(runOpts.models ?? []).some((m) => m.name === model)) { json(res, 400, { error: `未知模型：${model}` }); return; }
          persistModelDefaultToGlobal(model);
          if (!(await switchModel(model))) { json(res, 400, { error: `切换失败：${model}` }); return; }
        }
        // 获取远端可用模型列表（GET {baseURL}/models；配置完 baseURL+key 后点「获取模型列表」）——
        // 每个模型附带 models.dev 能力表（context/思考级别档位），前端勾选添加时直接预填。
        // provider 已存在时把目录**持久化缓存**到 config（providers.<name>.modelCatalog）——
        // 之后打开设置始终展示缓存列表；点「刷新」重新拉取覆盖缓存（首次配置流程也走这里）。
        if (body.providerDiscover && typeof body.providerDiscover === 'object') {
          const pd = body.providerDiscover as Record<string, unknown>;
          const baseURL = typeof pd.baseURL === 'string' && pd.baseURL.trim() ? pd.baseURL.trim() : undefined;
          const apiKey = typeof pd.apiKey === 'string' && pd.apiKey.trim() ? pd.apiKey.trim() : undefined;
          const provider = typeof pd.provider === 'string' && pd.provider.trim() ? pd.provider.trim() : undefined;
          const userAgent = typeof pd.userAgent === 'string' && pd.userAgent.trim() ? pd.userAgent.trim() : undefined;
          const headers = parseHeadersInput(pd.headers) ?? undefined;
          if (!baseURL) { json(res, 400, { error: '缺少 baseURL' }); return; }
          try {
            const { discoverModels } = await import('../client.js');
            const ids = await discoverModels({ baseURL, apiKey, userAgent, headers });
            const catalog = ids.map((id) => {
              const cap = resolveModelCapabilities(id);
              return { id, ...(cap.context ? { context: cap.context } : {}), ...(cap.effortOptions?.length ? { effortOptions: cap.effortOptions } : {}) };
            });
            // provider 已保存 → 目录落盘缓存；未保存（新建流程）→ 只返回，前端先建 provider 再添加
            if (provider && (runOpts.cfg?.providers?.[provider])) {
              const pr = persistProviderCatalogToGlobal(provider, catalog, cfg);
              if (pr.ok) syncCfgProvider(provider, (p) => ({ ...(p ?? {}), modelCatalog: catalog }));
            }
            json(res, 200, { models: catalog });
            return;
          } catch (err) {
            json(res, 400, { error: `获取模型列表失败：${(err as Error)?.message ?? err}` });
            return;
          }
        }
        void broadcast('status', await buildStatus(runOpts));
        json(res, 200, await buildStatus(runOpts));
        return;
      }

      if (p === '/api/workspace' && req.method === 'POST') {
        const body = await readBody(req);
        const dir = typeof body.dir === 'string' ? body.dir.trim() : '';
        if (runs.size > 0) {
          json(res, 409, { error: '有会话正在运行（多会话并发下切换工作区会影响所有运行），请先取消全部任务' });
          return;
        }
        if (!dir || !existsSync(dir) || !statSync(dir).isDirectory()) {
          json(res, 400, { error: '目录不存在或不是文件夹' });
          return;
        }
        // 切换工作目录（chdir + 重建 ctx/runOpts），失败回滚并报错
        try {
          await switchWorkspaceInternal(dir);
        } catch (e) {
          json(res, 400, { error: `切换工作目录失败：${e instanceof Error ? e.message : String(e)}` });
          return;
        }
        broadcast('workspace.changed', { cwd: process.cwd() });
        void broadcast('status', await buildStatus(runOpts));
        // 持久化到全局配置（webWorkspace 字段）——下次启动 web/Electron 自动应用
        const persistRes = persistWebWorkspaceToConfig(dir);
        json(res, 200, { cwd: process.cwd(), persisted: persistRes.ok, persistMessage: persistRes.message });
        return;
      }

      if (p === '/api/workspace/remove' && req.method === 'POST') {
        // 移除工作区：从持久化清单去掉 + 删除该工作区的全部会话记录；
        // **绝不删除用户的项目目录本身**。若移除的是当前工作区，回退 home 并重建运行时。
        const body = await readBody(req);
        const dir = typeof body.dir === 'string' ? body.dir.trim() : '';
        if (runs.size > 0) {
          json(res, 409, { error: '有会话正在运行，请先取消' });
          return;
        }
        if (!dir) {
          json(res, 400, { error: '缺少 dir' });
          return;
        }
        const target = path.resolve(dir);
        const persistRes = removeWebWorkspaceFromConfig(target);
        cfg.webWorkspaces = persistRes.workspaces;
        // 删除该工作区的全部会话文件 + 内存映射
        const deletedIds = new Set<string>();
        try {
          const sdir = sessionsDir();
          if (existsSync(sdir)) {
            for (const f of readdirSync(sdir)) {
              if (!f.endsWith('.jsonl')) continue;
              const fp = path.join(sdir, f);
              const loaded = await loadSession(fp).catch(() => null);
              if (!loaded) continue;
              if (path.resolve(loaded.meta.project || '') !== target) continue;
              await rm(fp, { force: true }).catch(() => {});
              deletedIds.add(sessionIdFromPath(fp));
            }
          }
        } catch {
          // 尽力而为
        }
        for (const id of deletedIds) sessions.delete(id);
        // 移除的是当前工作区 → 回退 home 并重建运行时（复用 workspace 切换流程）
        let switched = false;
        if (path.resolve(process.cwd()) === target) {
          try {
            await switchWorkspaceInternal(os.homedir());
            switched = true;
          } catch (e) {
            json(res, 400, { error: `已从清单移除，但回退默认工作区失败：${e instanceof Error ? e.message : String(e)}` });
            return;
          }
        }
        broadcast('workspace.changed', { cwd: process.cwd() });
        void broadcast('status', await buildStatus(runOpts));
        json(res, 200, { ok: true, removedSessions: deletedIds.size, switched, cwd: process.cwd(), workspaces: cfg.webWorkspaces ?? [] });
        return;
      }

      if (p === '/api/fs/dirs' && req.method === 'GET') {
        // 列出目录下的子目录（供页面内文件夹浏览器使用；本机单用户服务，
        // Agent 本身已有全盘读写能力，列目录不构成额外风险）
        const q = url.searchParams.get('path') || process.cwd();
        const target = path.resolve(q);
        if (!existsSync(target) || !statSync(target).isDirectory()) {
          json(res, 400, { error: '目录不存在或不是文件夹' });
          return;
        }
        let dirs: string[] = [];
        try {
          for (const e of readdirSync(target, { withFileTypes: true })) {
            // 隐藏目录默认不显示（减少噪音；需要时仍可手动输入路径）
            if (e.isDirectory() && !e.name.startsWith('.')) dirs.push(e.name);
          }
        } catch {
          // 无权限等——返回空列表，「上级/选择此目录」仍可用
        }
        dirs.sort((a, b) => a.localeCompare(b));
        json(res, 200, { current: target, parent: path.dirname(target), dirs: dirs.slice(0, 500) });
        return;
      }

      if (p === '/api/git/checkout' && req.method === 'POST') {
        const body = await readBody(req);
        const branch = typeof body.branch === 'string' ? body.branch.trim() : '';
        const create = body.create === true;
        if (!branch || !/^[A-Za-z0-9._\-\/]+$/.test(branch)) {
          json(res, 400, { error: '分支名不合法' });
          return;
        }
        try {
          const cwd = process.cwd();
          if (create) execSync(`git checkout -b ${JSON.stringify(branch)}`, { cwd, encoding: 'utf8', timeout: 5000 });
          else execSync(`git checkout ${JSON.stringify(branch)}`, { cwd, encoding: 'utf8', timeout: 5000 });
          void broadcast('status', await buildStatus(runOpts));
          json(res, 200, { ok: true, branch });
        } catch (e) {
          json(res, 400, { error: `切换分支失败：${e instanceof Error ? e.message : String(e)}` });
        }
        return;
      }

      /* ---------------- 托管 worktree（Codex managed worktree / OpenCode worktree 对等） ---------------- */
      if (p === '/api/worktrees' && req.method === 'GET') {
        json(res, 200, listManagedWorktrees(process.cwd()));
        return;
      }
      if (p === '/api/worktrees' && req.method === 'POST') {
        const body = await readBody(req);
        const name = typeof body.name === 'string' ? body.name.trim() : '';
        if (!name) { json(res, 400, { error: '缺少 worktree 名称' }); return; }
        try {
          const wt = createManagedWorktree(process.cwd(), name, typeof body.branch === 'string' && body.branch.trim() ? { branch: body.branch.trim() } : {});
          const list = listManagedWorktrees(process.cwd());
          broadcast('worktrees.updated', { root: list.root });
          json(res, 200, { ok: true, worktree: wt, ...list });
        } catch (e) {
          json(res, 400, { error: e instanceof Error ? e.message : String(e) });
        }
        return;
      }
      if (p === '/api/worktrees/switch' && req.method === 'POST') {
        const body = await readBody(req);
        const ref = typeof body.name === 'string' ? body.name.trim() : typeof body.path === 'string' ? body.path.trim() : '';
        if (!ref) { json(res, 400, { error: '缺少 worktree 名称或路径' }); return; }
        const targetSessionId = typeof body.sessionId === 'string' && body.sessionId.trim() ? body.sessionId.trim() : null;
        if (targetSessionId) {
          // 会话级 worktree 绑定：只切换目标会话 cwd，不改全局工作区，其它会话可继续并行
          const session = await ensureSession(targetSessionId);
          if (runs.has(targetSessionId)) { json(res, 409, { error: '会话正在运行，请先取消后再切换 worktree' }); return; }
          try {
            const wt = resolveManagedWorktree(session.cwd, ref);
            const resolved = await bindSessionWorkspace(session, wt.path);
            const list = listManagedWorktrees(wt.root);
            broadcast('session.workspace', { sessionId: session.id, cwd: resolved });
            broadcast('worktrees.updated', { root: list.root });
            json(res, 200, { ok: true, sessionId: session.id, worktree: list.worktrees.find((w) => w.name === wt.name) ?? wt, cwd: resolved, ...list });
          } catch (e) {
            json(res, 400, { error: `切换 worktree 失败：${e instanceof Error ? e.message : String(e)}` });
          }
          return;
        }
        if (runs.size > 0) { json(res, 409, { error: '有会话正在运行，请先取消全部任务再切换 worktree' }); return; }
        try {
          const wt = resolveManagedWorktree(process.cwd(), ref);
          await switchWorkspaceInternal(wt.path);
          const list = listManagedWorktrees(process.cwd());
          broadcast('workspace.changed', { cwd: process.cwd() });
          broadcast('worktrees.updated', { root: list.root });
          void broadcast('status', await buildStatus(runOpts));
          json(res, 200, { ok: true, worktree: list.worktrees.find((w) => w.name === wt.name) ?? wt, cwd: process.cwd(), ...list });
        } catch (e) {
          json(res, 400, { error: `切换 worktree 失败：${e instanceof Error ? e.message : String(e)}` });
        }
        return;
      }
      if (p === '/api/worktrees/remove' && req.method === 'POST') {
        if (runs.size > 0) { json(res, 409, { error: '有会话正在运行，请先取消全部任务再删除 worktree' }); return; }
        const body = await readBody(req);
        const ref = typeof body.name === 'string' ? body.name.trim() : typeof body.path === 'string' ? body.path.trim() : '';
        const force = body.force === true;
        if (!ref) { json(res, 400, { error: '缺少 worktree 名称或路径' }); return; }
        let wt;
        try {
          wt = resolveManagedWorktree(process.cwd(), ref);
        } catch (e) {
          json(res, 400, { error: e instanceof Error ? e.message : String(e) });
          return;
        }
        // 会话级 worktree 绑定保护：有会话绑定到该 worktree 时禁止删除（即使 force），避免悬空 cwd/会话
        {
          const wtPathResolved = path.resolve(wt.path);
          const insideWt = (dir: string): boolean => {
            const resolved = path.resolve(dir);
            return resolved === wtPathResolved || resolved.startsWith(wtPathResolved + path.sep);
          };
          const boundIds = new Set<string>();
          for (const liveSession of sessions.values()) {
            if (insideWt(liveSession.cwd)) boundIds.add(liveSession.id);
          }
          try {
            for (const persistedSession of await listSessions()) {
              if (persistedSession.project && insideWt(persistedSession.project)) boundIds.add(persistedSession.id);
            }
          } catch { /* 列表读取失败不阻止保护逻辑（至少覆盖内存会话） */ }
          if (boundIds.size > 0) {
            json(res, 409, {
              error: `有 ${boundIds.size} 个会话绑定到 worktree「${wt.name}」，请先切换会话工作目录再删除`,
              boundSessions: [...boundIds],
              dirty: wt.dirty,
            });
            return;
          }
        }
        if (wt.dirty && !force) {
          json(res, 409, { error: `worktree「${wt.name}」有未提交改动，需强制删除`, dirty: true, requiresForce: true });
          return;
        }
        let switched = false;
        try {
          const cwdNow = path.resolve(process.cwd());
          if (cwdNow === path.resolve(wt.path) || cwdNow.startsWith(path.resolve(wt.path) + path.sep)) {
            await switchWorkspaceInternal(wt.root);
            switched = true;
          }
          const result = removeManagedWorktree(wt.root, wt.name, { force });
          const list = listManagedWorktrees(process.cwd());
          if (switched) broadcast('workspace.changed', { cwd: process.cwd() });
          broadcast('worktrees.updated', { root: list.root });
          void broadcast('status', await buildStatus(runOpts));
          json(res, 200, { ok: true, removed: result.worktree, branchRemoved: result.branchRemoved, switched, ...list });
        } catch (e) {
          if (e instanceof ManagedWorktreeDirtyError) {
            json(res, 409, { error: e.message, dirty: true, requiresForce: true });
          } else {
            json(res, 400, { error: `删除 worktree 失败：${e instanceof Error ? e.message : String(e)}` });
          }
        }
        return;
      }

      if (p === '/api/git/worktree' && req.method === 'POST') {
        const body = await readBody(req);
        const branch = typeof body.branch === 'string' ? body.branch.trim() : '';
        const worktreePath = typeof body.path === 'string' ? body.path.trim() : '';
        if (!branch || !/^[A-Za-z0-9._\-\/]+$/.test(branch)) {
          json(res, 400, { error: '分支名不合法' });
          return;
        }
        try {
          const cwd = process.cwd();
          // 在项目根目录的父目录下创建 worktree（如 omni-feat）
          const projectName = path.basename(cwd);
          const defaultPath = path.resolve(cwd, '..', `${projectName}-${branch.replace(/\//g, '-')}`);
          const targetPath = worktreePath || defaultPath;
          if (existsSync(targetPath)) {
            json(res, 400, { error: `目标路径已存在：${targetPath}` });
            return;
          }
          execSync(`git worktree add ${JSON.stringify(targetPath)} -b ${JSON.stringify(branch)}`, {
            cwd, encoding: 'utf8', timeout: 15000,
          });
          // 自动切换工作区到新 worktree（复用 workspace 切换流程）
          await switchWorkspaceInternal(targetPath);
          void broadcast('status', await buildStatus(runOpts));
          broadcast('workspace.changed', { cwd: process.cwd() });
          json(res, 200, { ok: true, branch, path: targetPath });
        } catch (e) {
          json(res, 400, { error: `创建工作树失败：${e instanceof Error ? e.message : String(e)}` });
        }
        return;
      }

      if (p === '/api/finalize' && req.method === 'POST') {
        // 退出时自动写入偏好到全局记忆（autoMemory）
        const body = await readBody(req).catch(() => ({}) as Record<string, any>);
        const sid = typeof body.sessionId === 'string' ? body.sessionId : null;
        const s = runs.size > 0 ? null : (sid ? sessions.get(sid) ?? null : null);
        try {
          if (s && s.messages.some((m) => m.role === 'user') && runOpts.context?.autoMemory !== false) {
            const client = runOpts.modelRuntime?.client;
            const model = runOpts.modelRuntime?.model ?? cfg.model;
            if (client) await maybeWriteGlobalMemory(client, model, s.messages, {
              cwd: s.cwd, sessionPath: s.file ?? undefined,
            }).catch(() => {});
          }
          json(res, 200, { ok: true });
        } catch (e) {
          json(res, 400, { error: String(e) });
        }
        return;
      }

      /* ---------------- Automations（OpenCode Automation 对等） ---------------- */
      if (p === '/api/automations' && req.method === 'GET') {
        const dir = url.searchParams.get('directory') || undefined;
        json(res, 200, { automations: listAutomations(dir) });
        return;
      }
      if (p === '/api/automations' && req.method === 'POST') {
        const body = await readBody(req);
        try {
          const trigger = body.trigger as AutomationTrigger;
          const action = body.action as AutomationAction;
          const rec = createAutomation({
            name: typeof body.name === 'string' ? body.name : '',
            directory: typeof body.directory === 'string' && body.directory.trim() ? body.directory.trim() : process.cwd(),
            sessionId: typeof body.sessionId === 'string' && body.sessionId ? body.sessionId : undefined,
            trigger,
            action,
            expires: typeof body.expires === 'string' && body.expires.trim() ? body.expires.trim() : undefined,
            timeout: typeof body.timeout === 'string' && body.timeout.trim() ? body.timeout.trim() : undefined,
            state: body.state,
          }, { allowedMcpTools: listMcpCodeToolNames(runOpts.mcpHandles ?? []) });
          broadcast('automations.updated', { id: rec.id });
          json(res, 201, { ok: true, automation: rec, automations: listAutomations() });
        } catch (e) {
          json(res, 400, { error: e instanceof Error ? e.message : String(e) });
        }
        return;
      }
      if (p === '/api/automations/events' && req.method === 'POST') {
        const body = await readBody(req);
        const server = typeof body.server === 'string' ? body.server.trim() : '';
        const event = typeof body.event === 'string' ? body.event.trim() : '';
        if (!server || !event) { json(res, 400, { error: '缺少 server 或 event' }); return; }
        try {
          const fired = await emitAutomationEvent({
            server, event,
            ...(body.args && typeof body.args === 'object' && !Array.isArray(body.args) ? { args: body.args as Record<string, unknown> } : {}),
            ...(typeof body.id === 'string' && body.id ? { id: body.id } : {}),
            ...(typeof body.timestamp === 'number' && Number.isFinite(body.timestamp) ? { timestamp: body.timestamp } : {}),
          }, automationExecutor);
          if (fired.length > 0) broadcast('automations.updated', { ran: fired.map((r) => r.id) });
          json(res, 200, { ok: true, fired, automations: listAutomations() });
        } catch (e) {
          json(res, 400, { error: e instanceof Error ? e.message : String(e) });
        }
        return;
      }
      const autoMatch = p.match(/^\/api\/automations\/([^/]+)(?:\/(pause|resume|run|delete))?$/);
      if (autoMatch && (req.method === 'POST' || req.method === 'DELETE')) {
        const id = decodeURIComponent(autoMatch[1]!);
        const actionName = autoMatch[2] ?? (req.method === 'DELETE' ? 'delete' : '');
        if (!actionName) { json(res, 400, { error: '缺少操作（pause/resume/run/delete）' }); return; }
        try {
          let automation: unknown;
          if (actionName === 'pause') automation = pauseAutomation(id);
          else if (actionName === 'resume') automation = resumeAutomation(id);
          else if (actionName === 'run') automation = await runAutomationNow(id, automationExecutor);
          else if (actionName === 'delete') {
            const ok = deleteAutomation(id);
            if (!ok) { json(res, 404, { error: `找不到自动化：${id}` }); return; }
          } else {
            json(res, 400, { error: `未知操作：${actionName}` });
            return;
          }
          broadcast('automations.updated', { id });
          json(res, 200, { ok: true, automation, automations: listAutomations() });
        } catch (e) {
          json(res, 400, { error: e instanceof Error ? e.message : String(e) });
        }
        return;
      }

      if (p === '/api/commands' && req.method === 'GET') {
        const sidQ = url.searchParams.get('sessionId');
        const sq = sidQ ? await ensureSession(sidQ).catch(() => null) : null;
        const roQ = sq ? await runtimeFor(sq).catch(() => null) : null;
        const cwdQ = sq?.cwd ?? process.cwd();
        const cfgQ = roQ?.cfg ?? cfg;
        const trustedQ = (roQ ?? runOpts).trusted !== false;
        const loaded = await loadCustomCommands(cwdQ, cfgQ, { plugins: trustedQ ? (cfgQ.plugins ?? []) : [] });
        json(res, 200, {
          commands: loaded.commands.map((c) => ({
            name: c.name,
            ...(c.description ? { description: c.description } : {}),
            source: c.source,
            ...(c.agent ? { agent: c.agent } : {}),
            ...(c.model ? { model: c.model } : {}),
            ...(c.subagent ? { subagent: true } : {}),
          })),
          errors: loaded.errors,
        });
        return;
      }
      if (p === '/api/command' && req.method === 'POST') {
        const body = await readBody(req);
        const cmd = typeof body.command === 'string' ? body.command.trim() : '';
        if (!cmd || !cmd.startsWith('/')) {
          json(res, 400, { error: '命令必须以 / 开头' });
          return;
        }
        if (runs.size > 0) {
          const tokens = cmd.split(/\s+/).filter(Boolean);
          const head = tokens[0] ?? '';
          const arg = tokens[1] ?? '';
          // 运行中只放行真正只读的命令；/clear /compact /undo /model 等会改写会话/工具链。
          const readOnly = new Set(['/status', '/pwd', '/usage', '/help', '/warnings', '/diff', '/trace']);
          const allowed = readOnly.has(head)
            || (head === '/context' && tokens.length === 1)
            || (head === '/tasks' && (tokens.length === 1 || arg === 'show'))
            || (['/mcp', '/skill', '/hooks', '/plugins'].includes(head) && (tokens.length === 1 || arg === 'list'))
            || (head === '/settings' && (tokens.length === 1 || arg === 'help'));
          if (!body.background || !allowed) {
            json(res, 409, { error: '有会话正在运行——运行中仅允许只读命令（其它命令请等待完成）' });
            return;
          }
        }
        // 命令可带 sessionId（恢复/undo 等需要会话上下文的命令）；无则 null
        const sid = typeof body.sessionId === 'string' ? body.sessionId : null;
        const s = sid ? await ensureSession(sid) : null;
        try {
          const result = await runSlashCommand(cmd, s);
          // 命令可能修改了会话 clone 的运行时状态（/model /permission /plan）→ 广播该会话状态
          const statusOpts = s ? await runtimeFor(s) : runOpts;
          const status = await buildStatus(statusOpts);
          void broadcast('status', s ? { ...status, sessionId: s.id } : status);
          json(res, 200, { ok: true, lines: result.lines, ...(result.prompt ? { prompt: result.prompt } : {}), status });
        } catch (err) {
          json(res, 400, { error: err instanceof Error ? err.message : String(err) });
        }
        return;
      }

      /* ---------------- 检查点 / fork / 导出（按钮对齐 REST 面）---------------- */
      const cpMatch = sid ? p.match(new RegExp(`^/api/sessions/${sid}/checkpoints$`)) : null;
      if (cpMatch && req.method === 'GET') {
        const s0 = await ensureSession(sid!);
        const cps = await loadCheckpoints(s0.file ?? undefined, s0.cwd);
        const out = [];
        for (const c of cps) {
          const diff = await checkpointDiffStats(c).catch(() => ({ add: 0, rem: 0, files: [] }));
          out.push({ index: c.index, time: c.time, userMessage: c.userMessage, files: c.files.length, diff, msgCount: c.msgCount ?? null });
        }
        json(res, 200, out);
        return;
      }
      const rwMatch = sid ? p.match(new RegExp(`^/api/sessions/${sid}/rewind$`)) : null;
      if (rwMatch && req.method === 'POST') {
        if (runs.has(sid!)) {
          json(res, 409, { error: '会话正在运行，请先取消后再回滚' });
          return;
        }
        const body = await readBody(req);
        const n = Number(body.index);
        const mode = body.mode === 'chat' || body.mode === 'both' ? body.mode : 'code';
        const previewOnly = body.preview === true;
        const s0 = await ensureSession(sid!);
        const cps = await loadCheckpoints(s0.file ?? undefined, s0.cwd);
        const target = cps.find((c) => c.index === n);
        if (!target) {
          json(res, 400, { error: `检查点 #${body.index} 不存在` });
          return;
        }
        if ((mode === 'chat' || mode === 'both') && typeof target.msgCount !== 'number') {
          json(res, 400, { error: `检查点 #${n} 无对话快照（旧版打点），仅支持 code 模式` });
          return;
        }
        const diff = await checkpointDiffStats(target).catch(() => ({ add: 0, rem: 0, files: [] as string[] }));
        const curPersist = persistableMessages(s0.messages).length;
        const preview = buildRewindPreview(target, diff, curPersist, mode);
        if (previewOnly) {
          json(res, 200, { ok: true, preview, diff, msgCount: target.msgCount ?? null, curPersist });
          return;
        }
        const { fileResults, dropped } = await executeRewind(s0.file ?? undefined, s0.messages, target, mode).catch(() => ({ fileResults: ['恢复失败'] as string[], dropped: 0 }));
        if (mode === 'chat' || mode === 'both') {
          s0.persisted = persistableMessages(s0.messages).length;
          await resetBranchTree(s0);
        }
        s0.messages.push({ role: 'system', content: `[已执行 /rewind] 已回滚到检查点 #${n}（${rewindModeLabel(mode)}）。请勿再基于回滚前的文件内容操作。` });
        if (s0.file) await appendSessionMessages(s0.file, s0.messages.slice(-1)).catch(() => {});
        s0.persisted = persistableMessages(s0.messages).length;
        emitEvent('meta.add', { sessionId: sid!, text: `已回滚到检查点 #${n}（${rewindModeLabel(mode)}，${fileResults.length} 个文件处理${mode === 'code' ? '' : `，对话截断 ${dropped} 条`}）` });
        json(res, 200, { ok: true, results: fileResults, dropped, mode, preview });
        return;
      }
      const fkMatch = sid ? p.match(new RegExp(`^/api/sessions/${sid}/fork$`)) : null;
      if (fkMatch && req.method === 'POST') {
        if (runs.has(sid!)) {
          json(res, 409, { error: '会话正在运行，请先取消后再分叉' });
          return;
        }
        const body = await readBody(req);
        const s0 = await ensureSession(sid!);
        if (!runOpts.sessionPath && !s0.file) {
          json(res, 400, { error: '当前会话未落盘，无法 fork' });
          return;
        }
        const srcFile = s0.file ?? runOpts.sessionPath!;
        const model = runOpts.modelRuntime?.model ?? cfg.model;
        let n: number;
        let prompt: { text: string; attachments: WebAttachment[] } | undefined;
        if (body.beforeIndex !== undefined) {
          // 消息级 fork（OpenCode DialogFork 对等：before 指定用户消息）：保留该用户消息之前的历史，
          // 并把该条提问（文本+附件）返回给前端恢复到新会话输入框。
          const vi = Number(body.beforeIndex);
          const visible = s0.messages.filter(isPersistable);
          if (!Number.isInteger(vi) || vi < 0 || vi >= visible.length || visible[vi]!.role !== 'user') {
            json(res, 400, { error: 'fork 非法：beforeIndex 必须指向一条用户消息' });
            return;
          }
          const target = visible[vi]!;
          n = vi;
          prompt = { text: userPromptTextOf(target.content), attachments: attachmentsFromUserContent(target.content) };
        } else {
          n = Number(body.n);
        }
        let file: string | null;
        if (n === 0) {
          // 在首条用户消息之前分叉：新建空会话（保留分叉标题），仍把首问恢复到输入框
          file = await createSession({ project: s0.cwd, model });
          if (file) await updateSessionTitle(file, `${s0.title || '会话'}（分叉）`).catch(() => {});
        } else {
          file = await forkSession(srcFile, n, s0.cwd, model);
        }
        if (!file) {
          json(res, 400, { error: 'fork 失败（序号越界或会话文件不可读）' });
          return;
        }
        const newId = sessionIdFromPath(file);
        broadcast('session.created', { id: newId, title: `${s0.title || '会话'}（分叉）` });
        json(res, 200, { ok: true, id: newId, ...(prompt ? { prompt } : {}) });
        return;
      }
      const exMatch = sid ? p.match(new RegExp(`^/api/sessions/${sid}/export$`)) : null;
      if (exMatch && req.method === 'GET') {
        const s0 = await ensureSession(sid!);
        const format: ExportFormat = url.searchParams.get('format') === 'json' ? 'json' : 'markdown';
        const flags = (k: string, def = true): boolean => {
          const v = url.searchParams.get(k);
          return v === null ? def : v !== '0' && v !== 'false';
        };
        const opts = { thinking: flags('thinking'), tools: flags('tools'), sanitize: flags('sanitize', false) };
        const meta = {
          id: s0.id, title: s0.title || s0.id, model: runOpts.modelRuntime?.model ?? cfg.model,
          created: s0.created, updated: s0.updated, project: s0.cwd,
        };
        const rawLocation = url.searchParams.get('location');
        if (rawLocation !== null) {
          // OpenCode dialog-export-options Location（project/temp）+ dialog-export-result：
          // 写入 session-<uuid>.<md|json>，返回保存路径供结果弹窗展示/复制。
          if (rawLocation !== 'project' && rawLocation !== 'temp') {
            json(res, 400, { error: 'location 须为 project 或 temp' });
            return;
          }
          const location = rawLocation as ExportLocation;
          const body = buildSessionExport(s0.messages, meta, format, opts);
          const dir = location === 'temp' ? os.tmpdir() : s0.cwd;
          const filePath = path.join(dir, `session-${randomUUID()}.${format === 'json' ? 'json' : 'md'}`);
          await writeFile(filePath, body, 'utf8');
          json(res, 200, { ok: true, path: filePath, format, location });
          return;
        }
        const body = buildSessionExport(s0.messages, meta, format, opts);
        res.writeHead(200, {
          'content-type': format === 'json' ? 'application/json; charset=utf-8' : 'text/markdown; charset=utf-8',
          'content-disposition': `attachment; filename="omni-${sid}.${format === 'json' ? 'json' : 'md'}"`,
        });
        res.end(body);
        return;
      }

      /* ---------------- 子代理任务中心（Agent View，1.0 完整版）---------------- */
      // 列表：本次会话全部子代理（运行中 + 已完成；含编排 worker）——前端「子代理」面板数据源
      if (p === '/api/tasks' && req.method === 'GET') {
        const sid0 = url.searchParams.get('sessionId');
        const s0 = sid0 ? sessions.get(sid0) ?? null : null;
        const ro0 = s0 ? await runtimeFor(s0) : runOpts;
        await hydrateRegistryFromSession(ro0);
        const reg0 = ro0.subagentRegistry;
        json(res, 200, { tasks: (reg0?.records() ?? []).map((r) => serializeTask(r, reg0)) });
        return;
      }
      // 明细：单条子代理记录（含 items 明细 / result / resumable）
      const taskDetailMatch = p.match(/^\/api\/tasks\/([^/]+)$/);
      if (taskDetailMatch && req.method === 'GET') {
        const id = decodeURIComponent(taskDetailMatch[1]);
        const sid0 = url.searchParams.get('sessionId');
        const s0 = sid0 ? sessions.get(sid0) ?? null : null;
        const ro0 = s0 ? await runtimeFor(s0) : runOpts;
        await hydrateRegistryFromSession(ro0);
        const entry = ro0.subagentRegistry?.get(id);
        if (!entry) { json(res, 404, { error: '子代理记录不存在' }); return; }
        json(res, 200, { task: serializeTask(entry.record, ro0.subagentRegistry), resumable: !!entry.resume });
        return;
      }
      // 续跑：body = { sessionId?, message } → 带原 transcript + 追问继续跑，返回结果文本
      const taskResumeMatch = p.match(/^\/api\/tasks\/([^/]+)\/resume$/);
      if (taskResumeMatch && req.method === 'POST') {
        const id = decodeURIComponent(taskResumeMatch[1]);
        const body = await readBody(req);
        const message = typeof body.message === 'string' ? body.message.trim() : '';
        if (!message) { json(res, 400, { error: '追问内容为空' }); return; }
        const sid0 = typeof body.sessionId === 'string' ? body.sessionId : url.searchParams.get('sessionId');
        const s0 = sid0 ? sessions.get(sid0) ?? null : null;
        const ro0 = s0 ? await runtimeFor(s0) : runOpts;
        const entry = ro0.subagentRegistry?.get(id);
        if (!entry?.resume) { json(res, 404, { error: '该子代理不支持续跑' }); return; }
        try {
          const answer = await entry.resume(message);
          broadcast('tasks.changed', { sessionId: sid0 ?? null });
          json(res, 200, { ok: true, result: answer });
        } catch (err) {
          json(res, 500, { error: err instanceof Error ? err.message : String(err) });
        }
        return;
      }
      // 停止：只停这一条子代理（不影响主循环/其它并行子代理）
      const taskStopMatch = p.match(/^\/api\/tasks\/([^/]+)\/stop$/);
      if (taskStopMatch && req.method === 'POST') {
        const id = decodeURIComponent(taskStopMatch[1]);
        const body = await readBody(req);
        const sid0 = typeof body.sessionId === 'string' ? body.sessionId : url.searchParams.get('sessionId');
        const s0 = sid0 ? sessions.get(sid0) ?? null : null;
        const ro0 = s0 ? await runtimeFor(s0) : runOpts;
        const ok = ro0.subagentRegistry?.stop(id) ?? false;
        broadcast('tasks.changed', { sessionId: sid0 ?? null });
        json(res, 200, { ok });
        return;
      }

      /* ---------------- MCP 管理（1.0 P1-5 + web 对齐 add/remove/login/install）---------------- */
      // 列表（设置 → MCP 页数据源）：配置 + 实时连接状态（工具/资源/提示词/instructions）
      if (p === '/api/mcp' && req.method === 'GET') {
        const servers = runOpts.mcpServers ?? {};
        const byName = new Map((runOpts.mcpHandles ?? []).map((h) => [h.name, h]));
        const out = Object.entries(servers).map(([name, c]) => {
          const h = byName.get(name);
          return {
            name,
            type: c.url ? 'http' : 'stdio',
            command: c.command ?? null,
            args: c.args ?? [],
            url: c.url ?? null,
            connected: !!h,
            tools: h ? h.tools.map((t) => t.name) : [],
            resources: h ? h.resources.map((r) => ({ uri: r.uri, name: r.name })) : [],
            prompts: h ? h.prompts.map((x) => ({ name: x.name, description: x.description ?? '' })) : [],
            hasInstructions: !!h?.instructions,
          };
        });
        json(res, 200, { servers: out });
        return;
      }
      if (p === '/api/mcp' && req.method === 'POST') {
        const body = await readBody(req);
        const action = typeof body.action === 'string' ? body.action : '';
        try {
          if (action === 'reconnect') {
            closeMcpClients();
            const handles = await discoverMcpWithHandlers(runOpts.mcpServers);
            runOpts.mcpHandles = handles;
            runOpts.tools = [...(runOpts.baseTools ?? []), ...buildMcpTools(handles)];
            invalidateSessionRuntimes();
            json(res, 200, { ok: true, tools: runOpts.tools.length });
            return;
          }
          if (action === 'add') {
            const name2 = String(body.name ?? '').trim();
            if (!name2 || !/^[a-z][\w-]*$/i.test(name2)) throw new Error('服务器名不合法');
            let cfgNew: McpServerConfig | undefined;
            if (typeof body.text === 'string' && body.text.trim()) {
              // 设置页单行表单：复用 /mcp add 文本语法（<command> [args] | --url <url> [--approval …]）
              const { parseMcpAddArgs } = await import('../config/write.js');
              const parsed = parseMcpAddArgs(`${name2} ${body.text.trim()}`);
              if (!parsed.ok) throw new Error(parsed.error);
              cfgNew = parsed.cfg;
            }
            else if (typeof body.url === 'string' && body.url.trim()) cfgNew = { url: body.url.trim() };
            else if (typeof body.command === 'string' && body.command.trim())
              cfgNew = { command: body.command.trim(), args: Array.isArray(body.args) ? body.args.map(String) : undefined };
            if (!cfgNew) throw new Error('需要 url 或 command 字段');
            // 高级选项（设置页添加表单；同 /mcp add --approval/--enabled-tools/--disabled-tools）
            if (typeof body.approval === 'string' && ['auto', 'prompt', 'writes', 'approve'].includes(body.approval)) {
              cfgNew.defaultToolsApprovalMode = body.approval as McpServerConfig['defaultToolsApprovalMode'];
            }
            const toList = (v: unknown): string[] | undefined => {
              const arr = Array.isArray(v) ? v.map(String) : typeof v === 'string' ? v.split(',') : [];
              const out = arr.map((x) => x.trim()).filter(Boolean);
              return out.length > 0 ? out : undefined;
            };
            const enabled = toList(body.enabledTools);
            if (enabled) cfgNew.enabledTools = enabled;
            const disabled = toList(body.disabledTools);
            if (disabled) cfgNew.disabledTools = disabled;
            const { persistMcpServerToConfig } = await import('../config/write.js');
            const pr = persistMcpServerToConfig(name2, cfgNew, cfg);
            runOpts.mcpServers = { ...(runOpts.mcpServers ?? {}), [name2]: cfgNew };
            closeMcpClients();
            const handles = await discoverMcpWithHandlers(runOpts.mcpServers);
            runOpts.mcpHandles = handles;
            runOpts.tools = [...(runOpts.baseTools ?? []), ...buildMcpTools(handles)];
            invalidateSessionRuntimes();
            json(res, 200, { ok: true, persistMessage: pr.message });
            return;
          }
          if (action === 'remove') {
            const name2 = String(body.name ?? '').trim();
            if (!name2) throw new Error('缺少 name');
            const { removeMcpServerFromConfig } = await import('../config/write.js');
            const pr = removeMcpServerFromConfig(name2, cfg);
            delete runOpts.mcpServers?.[name2];
            closeMcpClients();
            const handles = await discoverMcpWithHandlers(runOpts.mcpServers);
            runOpts.mcpHandles = handles;
            runOpts.tools = [...(runOpts.baseTools ?? []), ...buildMcpTools(handles)];
            invalidateSessionRuntimes();
            json(res, 200, { ok: true, persistMessage: pr.message });
            return;
          }
          if (action === 'install') {
            const id = String(body.id ?? '').trim();
            if (!id) throw new Error('缺少 registry id');
            const { installFromRegistry } = await import('../tools/mcp.js');
            const ir = await installFromRegistry(id);
            if (!ir.ok || !ir.config) {
              json(res, 400, { error: ir.message });
              return;
            }
            const name2 = String(body.name ?? id.split('/').pop() ?? id).replace(/[^\w.-]/g, '-').slice(0, 40) || 'mcp-server';
            const { persistMcpServerToConfig } = await import('../config/write.js');
            const pr = persistMcpServerToConfig(name2, ir.config, cfg);
            runOpts.mcpServers = { ...(runOpts.mcpServers ?? {}), [name2]: ir.config };
            closeMcpClients();
            const handles = await discoverMcpWithHandlers(runOpts.mcpServers);
            runOpts.mcpHandles = handles;
            runOpts.tools = [...(runOpts.baseTools ?? []), ...buildMcpTools(handles)];
            invalidateSessionRuntimes();
            json(res, 200, { ok: true, name: name2, message: ir.message, persistMessage: pr.message });
            return;
          }
          if (action === 'login') {
            const name2 = String(body.name ?? '').trim();
            const srv = runOpts.mcpServers?.[name2];
            if (!srv?.url) throw new Error('该服务器不是 HTTP 端点或不存在');
            const { oauthLogin } = await import('../tools/mcp-oauth.js');
            const token = await oauthLogin(new URL(srv.url).origin, 'mcp', {
              ...(srv.clientId ? { clientId: srv.clientId } : {}),
            });
            json(res, 200, { ok: !!token, message: token ? 'OAuth 登录成功（token 已持久化）' : '登录未完成' });
            return;
          }
          json(res, 400, { error: `未知 action「${action}」（可选 reconnect/add/remove/install/login）` });
        } catch (err) {
          json(res, 400, { error: err instanceof Error ? err.message : String(err) });
        }
        return;
      }
      // 读取 MCP 资源内容（POST /api/mcp/resource {name, uri}；截断前 40 行对齐 TUI）
      if (p === '/api/mcp/resource' && req.method === 'POST') {
        const body = await readBody(req);
        const name = String(body.name ?? '');
        const uri = String(body.uri ?? '');
        const h = (runOpts.mcpHandles ?? []).find((x) => x.name === name);
        if (!h) {
          json(res, 404, { error: `服务器「${name}」未连接` });
          return;
        }
        try {
          const r = await h.client.readResource(uri);
          if (!r) {
            json(res, 404, { error: `资源「${uri}」不存在或不可读` });
            return;
          }
          const lines = (r.text ?? '').split('\n');
          json(res, 200, { ok: true, uri: r.uri, mimeType: r.mimeType ?? null, text: lines.slice(0, 40).join('\n'), truncated: lines.length > 40 });
        } catch (e) {
          const msg = e instanceof Error ? e.message : String(e);
          json(res, msg.includes('不存在') ? 404 : 400, { error: `读取失败：${msg}` });
        }
        return;
      }
      // 获取 MCP 提示词模板内容（POST /api/mcp/prompt {name, prompt}；无参调用）
      if (p === '/api/mcp/prompt' && req.method === 'POST') {
        const body = await readBody(req);
        const name = String(body.name ?? '');
        const prompt = String(body.prompt ?? '');
        const h = (runOpts.mcpHandles ?? []).find((x) => x.name === name);
        if (!h) {
          json(res, 404, { error: `服务器「${name}」未连接` });
          return;
        }
        if (!prompt) {
          json(res, 400, { error: '缺少 prompt 模板名' });
          return;
        }
        try {
          const r = await h.client.getPrompt(prompt, {});
          if (!r) {
            json(res, 404, { error: `提示词模板「${prompt}」不存在` });
            return;
          }
          json(res, 200, {
            ok: true,
            name: prompt,
            description: r.description ?? '',
            messages: r.messages.map((m) => ({ role: m.role, text: (m.text ?? '').slice(0, 2000) })),
          });
        } catch (e) {
          const msg = e instanceof Error ? e.message : String(e);
          json(res, msg.includes('不存在') ? 404 : 400, { error: `获取失败：${msg}` });
        }
        return;
      }

      // 列表（设置 → 技能页数据源）：已发现技能（名称/描述/来源/标签）
      if (p === '/api/skills' && req.method === 'GET') {
        const skills = await discoverSkills();
        json(res, 200, {
          skills: skills.map((s) => ({
            name: s.name,
            description: s.description,
            global: s.global,
            manual: !!s.disableModelInvocation,
            subagent: s.context === 'fork',
          })),
        });
        return;
      }
      if (p === '/api/skills/create' && req.method === 'POST') {
        const body = await readBody(req);
        const name = typeof body.name === 'string' ? body.name.trim() : '';
        const desc = typeof body.description === 'string' ? body.description.trim() : '';
        const { createSkill } = await import('../agent/skill.js');
        const r = createSkill(name, desc);
        if (!r.ok) {
          json(res, r.message.includes('已存在') ? 409 : 400, { error: r.message });
          return;
        }
        json(res, 201, { ok: true, name, path: r.path });
        return;
      }
      // 删除技能（DELETE /api/skills/<name>；只删 discover 到的技能目录）
      const skillDelMatch = p.match(/^\/api\/skills\/([^/]+)$/);
      if (skillDelMatch && req.method === 'DELETE') {
        const { removeSkill } = await import('../agent/skill.js');
        const r = await removeSkill(decodeURIComponent(skillDelMatch[1] ?? ''));
        if (!r.ok) {
          json(res, 400, { error: r.message });
          return;
        }
        json(res, 200, { ok: true, message: r.message });
        return;
      }
      // 检索 registry（POST /api/skills/find {q}；npx skills find，失败返回错误文本）
      if (p === '/api/skills/find' && req.method === 'POST') {
        const body = await readBody(req);
        const q = typeof body.q === 'string' ? body.q.trim() : '';
        if (!q) {
          json(res, 400, { error: '缺少检索关键词' });
          return;
        }
        const { runSkillsCli, parseSkillFindResults } = await import('../agent/skill.js');
        const { ok, output } = await runSkillsCli(['find', q]);
        if (!ok) {
          json(res, 400, { error: output.slice(0, 300) || 'npx skills 不可用' });
          return;
        }
        json(res, 200, { ok: true, results: parseSkillFindResults(output).slice(0, 20) });
        return;
      }
      // 从 registry 安装（POST /api/skills/install {repo, skill?}；npx skills add -y）
      if (p === '/api/skills/install' && req.method === 'POST') {
        const body = await readBody(req);
        const repo = typeof body.repo === 'string' ? body.repo.trim() : '';
        const skill = typeof body.skill === 'string' && body.skill.trim() ? body.skill.trim() : undefined;
        if (!repo) {
          json(res, 400, { error: '缺少 repo（如 owner/repo）' });
          return;
        }
        const { runSkillsCli } = await import('../agent/skill.js');
        const { ok, output } = await runSkillsCli(['add', repo, ...(skill ? ['--skill', skill] : []), '-y'], 180_000);
        if (!ok) {
          json(res, 400, { error: output.slice(0, 300) || '安装失败' });
          return;
        }
        json(res, 200, { ok: true, message: '安装完成（已装入 .agents/skills 等目录，刷新后可见）' });
        return;
      }

      // 插件（设置 → 插件页，2026-09 PLG）：GET 列表 / POST install|remove|enable|disable
      if (p === '/api/plugins' && req.method === 'GET') {
        const { listInstalledPlugins, enabledPluginNames, describePlugin } = await import('../agent/plugins.js');
        const enabled = new Set(enabledPluginNames());
        json(res, 200, {
          plugins: listInstalledPlugins().map((x) => ({
            name: x.manifest.name,
            version: x.manifest.version ?? '',
            description: x.manifest.description ?? '',
            summary: describePlugin(x),
            enabled: enabled.has(x.manifest.name),
            hooks: Object.keys(x.manifest.hooks ?? {}),
            mcpServers: Object.keys(x.manifest.mcpServers ?? {}),
          })),
        });
        return;
      }
      if (p === '/api/plugins' && req.method === 'POST') {
        const body = await readBody(req);
        const action = String(body.action ?? '');
        const { listInstalledPlugins, enabledPluginNames, installPlugin, removePlugin, setEnabledPlugins } = await import('../agent/plugins.js');
        const { persistPluginListToGlobal } = await import('../config/write.js');
        const refreshMcp = async (): Promise<void> => {
          const { pluginMcpServers } = await import('../agent/plugins.js');
          closeMcpClients();
          runOpts.mcpServers = { ...pluginMcpServers(), ...(cfg.mcpServers ?? {}) };
          const newHandles = await discoverMcpWithHandlers(runOpts.mcpServers);
          runOpts.mcpHandles = newHandles;
          runOpts.tools = [...(runOpts.baseTools ?? []), ...buildMcpTools(newHandles)];
          invalidateSessionRuntimes();
        };
        if (action === 'install') {
          const source = typeof body.source === 'string' ? body.source.trim() : '';
          if (!source) { json(res, 400, { error: '缺少安装源（本地路径或 git URL）' }); return; }
          const r = installPlugin(source, { force: body.force === true });
          if (!r.ok) { json(res, 400, { error: r.message }); return; }
          const names = enabledPluginNames();
          if (r.name && !names.includes(r.name)) names.push(r.name);
          const pr = persistPluginListToGlobal(names);
          setEnabledPlugins(names);
          await refreshMcp();
          json(res, 200, { ok: true, name: r.name, message: `${r.message}${pr.ok ? ' · 已启用' : ` · ${pr.message}`}` });
          return;
        }
        if (action === 'remove') {
          const name = String(body.name ?? '');
          const r = removePlugin(name);
          if (!r.ok) { json(res, 400, { error: r.message }); return; }
          const names = enabledPluginNames().filter((n) => n !== name);
          const pr = persistPluginListToGlobal(names);
          setEnabledPlugins(names);
          await refreshMcp();
          json(res, 200, { ok: true, message: `${r.message}${pr.ok ? ' · 已从启用清单移除' : ` · ${pr.message}`}` });
          return;
        }
        if (action === 'enable' || action === 'disable') {
          const name = String(body.name ?? '');
          if (!listInstalledPlugins().some((x) => x.manifest.name === name)) {
            json(res, 400, { error: `插件未安装：${name}` });
            return;
          }
          const names = enabledPluginNames();
          const next = action === 'enable' ? [...new Set([...names, name])] : names.filter((n) => n !== name);
          const pr = persistPluginListToGlobal(next);
          setEnabledPlugins(next);
          await refreshMcp();
          json(res, pr.ok ? 200 : 400, pr.ok ? { ok: true, message: `已${action === 'enable' ? '启用' : '停用'}「${name}」` } : { error: pr.message });
          return;
        }
        json(res, 400, { error: `未知 action：${action}` });
        return;
      }

      json(res, 404, { error: 'Not Found' });
    } catch (err) {
      const code = err instanceof NotFoundError ? 404 : 400;
      json(res, code, { error: err instanceof Error ? err.message : String(err) });
    }
  });

  // 跨进程（共享 Server 工作区 worker）通知文件轮询：其它 worker 的通知变化广播到本工作区 SSE
  const stopNotificationsFileSync = startWebNotificationsFileSync();
  server.once('close', stopNotificationsFileSync);
  server.once('close', stopMcpEventPoller);

  // 启动时清理历史空会话（仅 meta 行、0 条消息）：「新会话」懒创建上线前的
  // 遗留 + 各种中断残留——否则会话列表被空会话淹没。清理失败不阻塞启动。
  // 注意：0 字节文件 loadSession 解析不出 meta 返回 null，removeEmptySession
  // 不会删——这里对空白文件单独处理。
  try {
    const dir = sessionsDir();
    if (!opts.sharedProxy && !process.env.OMNI_INTERNAL_WORKER && existsSync(dir)) {
      for (const f of readdirSync(dir)) {
        if (!f.endsWith('.jsonl')) continue;
        const fp = path.join(dir, f);
        try {
          if (statSync(fp).size === 0) {
            await rm(fp, { force: true });
            continue;
          }
        } catch {
          // stat 失败按原路径走
        }
        await removeEmptySession(fp);
      }
    }
  } catch {
    // 静默——清理是尽力而为
  }

  // 优雅退出：关连接、清 MCP 客户端
  const handleExit = (): void => {
    clearInterval(automationTimer);
    listeners.clear();
    server.close();
    const mcp = (runOpts as { mcpServers?: unknown }).mcpServers;
    if (mcp && typeof mcp === 'object' && Object.keys(mcp).length > 0) {
      void import('../tools/mcp.js').then((m) => m.closeMcpClients());
    }
  };
  process.once('SIGINT', () => {
    handleExit();
    process.exit(0);
  });
  process.once('SIGTERM', () => {
    handleExit();
    process.exit(0);
  });

  server.keepAliveTimeout = 65_000;
  server.headersTimeout = 66_000;
  let listenPort = port;
  let fallbackOffset = 0;
  let triedEphemeral = false;
  for (;;) {
    try {
      await new Promise<void>((resolve, reject) => {
        const onError = (err: Error): void => { server.off('listening', onListening); reject(err); };
        const onListening = (): void => { server.off('error', onError); resolve(); };
        server.once('error', onError);
        server.once('listening', onListening);
        server.listen(listenPort, host);
      });
      break;
    } catch (err) {
      if (opts.fallbackPortWhenBusy && !triedEphemeral && port !== 0
          && (err as NodeJS.ErrnoException).code === 'EADDRINUSE') {
        // 先顺序尝试默认端口之后的 20 个端口（URL 可预期，如 3081），
        // 仍被占用时再交给 OS 分配临时端口。
        fallbackOffset += 1;
        if (fallbackOffset <= 20 && port + fallbackOffset <= 65535) {
          listenPort = port + fallbackOffset;
          continue;
        }
        triedEphemeral = true;
        listenPort = await new Promise<number>((resolve, reject) => {
          const probe = net.createServer();
          probe.once('error', reject);
          probe.listen(0, host, () => {
            const free = (probe.address() as net.AddressInfo).port;
            probe.close(() => resolve(free));
          });
        });
        continue;
      }
      throw err;
    }
  }
  return server;
}
