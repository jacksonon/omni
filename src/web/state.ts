/**
 * omni web 本地后端的共享运行态（从 server.ts 抽出）：
 * 会话/监听器/审批/提问/运行句柄容器 + 审批提问登记处。
 *
 * 注意：这些是**模块级可变容器**（Map/Set 原地增删，从不整体重新赋值），
 * 因此其它模块可以安全 import 并直接读写——保持 server.ts 单进程单实例语义。
 */
import { createHash } from 'node:crypto';
import { closeSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ChatCompletionMessageParam } from 'openai/resources/chat/completions';
import { approvalSessionKey, type ApprovalRequest, type ApprovalResponse } from '../safety/index.js';
import { buildAskResult, legacyAskQuestions, type AskQuestion, type AskResult } from '../tools/ask.js';
import type { WebBroadcast } from './events.js';
import { PetState } from '../pet/state.js';
import { redactText } from '../agent/redact.js';
import { type PendingApproval, type PendingAsk } from './output.js';

/* ---------------- 会话存储与运行管理（1.0 P0-2 多会话并发）---------------- */
export interface WebSession {
  id: string;
  file: string | null;
  /** 会话级工作目录（Web 多会话/worktree 独立绑定；缺省当前工作区） */
  cwd: string;
  messages: ChatCompletionMessageParam[];
  /** 已持久化的可落盘消息数（增量追加起点；/clear 式压缩后重置为 0） */
  persisted: number;
  title: string;
  created: number;
  updated: number;
  config?: SessionConfig;
}

/** 只允许运行选项；端点、密钥、工作区等仍由服务端配置管理。 */
export interface SessionConfig {
  /** 创建会话时绑定的工作目录（缺省当前全局工作区；持久化到会话 meta.project） */
  cwd?: string;
  model?: string;
  maxSteps?: number;
  permission?: 'full' | 'safe' | 'ask' | 'read';
  reasoningEffort?: string;
  showThinking?: boolean;
  contextLimit?: number;
  planMode?: boolean;
  allowedTools?: string[];
  outputSchema?: Record<string, unknown>;
  ephemeral?: boolean;
  autoReview?: boolean;
  autoTitle?: boolean;
}

export interface RunningRun {
  sessionId: string;
  controller: AbortController;
  /** steer 打断槽（每运行独立——多会话并发下不再用共享变量） */
  interruptText: string | null;
}

export const sessions = new Map<string, WebSession>();
export const listeners = new Set<WebBroadcast>();
export const approvals = new Map<string, PendingApproval>();
export const asks = new Map<string, PendingAsk>();
/** 本会话记住的审批（Codex ApprovedForSession / OpenCode always）：sessionId → 键集合 */
export const sessionApprovalKeys = new Map<string, Set<string>>();
export function isSessionApprovalRemembered(sessionId: string, req: ApprovalRequest): boolean {
  return sessionApprovalKeys.get(sessionId)?.has(approvalSessionKey(req.tool, req.summary)) === true;
}
export function rememberSessionApproval(sessionId: string, req: ApprovalRequest): void {
  let set = sessionApprovalKeys.get(sessionId);
  if (!set) { set = new Set(); sessionApprovalKeys.set(sessionId, set); }
  set.add(approvalSessionKey(req.tool, req.summary));
}
export function clearSessionApprovals(sessionId?: string): void {
  if (sessionId === undefined) sessionApprovalKeys.clear();
  else sessionApprovalKeys.delete(sessionId);
}
/** 并发运行表：sessionId → 运行句柄（每会话限 1 个并发；全局上限 cfg.webConcurrency） */
export const runs = new Map<string, RunningRun>();
export const petState = new PetState();

/** /send 排队（第六节 P2 轻量多会话协调）：容量空闲时逐条执行（FIFO） */
export const queuedSends: { targetId: string; text: string }[] = [];

/* ---------------- 服务端通知存储（Web 通知中心跨客户端同步，与前端 localStorage 合并） ---------------- */
export type WebNotificationCategory = 'permission' | 'question' | 'done' | 'error' | 'subagent' | 'info';
export interface WebNotification {
  id: number;
  category: WebNotificationCategory;
  sessionId: string | null;
  sessionTitle: string;
  text: string;
  ts: number;
  read: boolean;
  refId?: string;
  /** 幂等/去重键（同一事件/ref 在客户端与服务端只保留一条） */
  key?: string;
  /** 前端本地化 key/params（服务端文本为兜底） */
  notifKey?: string;
  notifParams?: Record<string, string>;
}
export const WEB_NOTIFICATIONS_MAX = 80;
export const webNotifications: WebNotification[] = [];
let webNotificationSeq = 0;
/** 本进程通知命名空间：事件通知 key 带 `event:<ns>:<seq>:<kind>`，避免共享 Server 不同
 *  工作区 worker / 重启后事件序号重置造成 key 碰撞（客户端从 /api/status.notifNamespace 取同值对齐）。 */
export const WEB_NOTIFICATION_NAMESPACE = `${process.pid.toString(36)}${Math.random().toString(36).slice(2, 7)}`;

/* ---------- 服务端通知持久化 + 跨进程（共享 Server 工作区 worker）同步 ----------
 * 存储：`$XDG_CONFIG_HOME/omni/notifications.json`（可用 OMNI_NOTIFICATIONS_FILE 覆盖）；
 * 写入采用「锁文件 + 读合并 + 临时文件原子 rename」，多个工作区 worker / 本地 Web
 * 共用同一份权威列表；各进程定时轮询文件变化并广播 notifications.updated（reason=sync）
 * 让其它工作区客户端/托盘实时合并。读取/磁盘损坏时降级为空列表，不阻塞对话。 */
const notificationDiskState: { hydrated: boolean; hash: string | null; seq: number } = { hydrated: false, hash: null, seq: 0 };
const notificationLockWait = new Int32Array(new SharedArrayBuffer(4));
let notificationsFileSyncTimer: ReturnType<typeof setInterval> | null = null;

export function webNotificationsFile(): string {
  const override = process.env.OMNI_NOTIFICATIONS_FILE?.trim();
  if (override) return override;
  const xdg = process.env.XDG_CONFIG_HOME?.trim() || path.join(os.homedir(), '.config');
  return path.join(xdg, 'omni', 'notifications.json');
}

function notificationsDisabled(): boolean {
  return process.env.OMNI_NOTIFICATIONS_DISABLE === '1';
}

function hashRaw(raw: string): string {
  return createHash('sha1').update(raw).digest('hex');
}

function cloneNotification(n: WebNotification): WebNotification {
  return { ...n, ...(n.notifParams ? { notifParams: { ...n.notifParams } } : {}) };
}

function parseNotificationsFile(raw: string): { notifications: WebNotification[]; seq: number } | null {
  try {
    const parsed = JSON.parse(raw) as unknown;
    const listRaw = Array.isArray(parsed) ? parsed : (parsed && typeof parsed === 'object' ? (parsed as { notifications?: unknown }).notifications : null);
    if (!Array.isArray(listRaw)) return null;
    let maxId = 0;
    const seenIds = new Set<number>();
    let nextId = 1;
    const list: WebNotification[] = [];
    const seenKeys = new Set<string>();
    for (const item of listRaw) {
      if (!item || typeof item !== 'object') continue;
      const rec = item as Record<string, unknown>;
      const category = normalizeNotificationCategory(rec.category);
      const text = typeof rec.text === 'string' ? rec.text.slice(0, 500) : '';
      const notifKey = typeof rec.notifKey === 'string' && rec.notifKey ? rec.notifKey.slice(0, 120) : undefined;
      if (!text && !notifKey) continue;
      let id = Number.isFinite(rec.id) ? Math.max(1, Math.floor(Number(rec.id))) : 0;
      if (!id || seenIds.has(id)) {
        while (seenIds.has(nextId)) nextId++;
        id = nextId;
      }
      seenIds.add(id);
      maxId = Math.max(maxId, id);
      const key = typeof rec.key === 'string' && rec.key.trim() ? rec.key.trim().slice(0, 240) : undefined;
      if (key) {
        if (seenKeys.has(key)) continue;
        seenKeys.add(key);
      }
      const notifParams = normalizeNotificationParams(rec.notifParams);
      const sessionId = typeof rec.sessionId === 'string' && rec.sessionId ? rec.sessionId : null;
      list.push({
        id,
        category,
        sessionId,
        sessionTitle: typeof rec.sessionTitle === 'string' ? rec.sessionTitle.slice(0, 120) : '',
        text: text || notifKey || category,
        ts: Number.isFinite(rec.ts) ? Number(rec.ts) : Date.now(),
        read: rec.read === true,
        ...(typeof rec.refId === 'string' && rec.refId ? { refId: rec.refId.slice(0, 120) } : {}),
        ...(key ? { key } : {}),
        ...(notifKey ? { notifKey } : {}),
        ...(notifParams ? { notifParams } : {}),
      });
      if (list.length >= WEB_NOTIFICATIONS_MAX) break;
    }
    const seqRaw = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? Number((parsed as { seq?: unknown }).seq) : 0;
    return { notifications: list, seq: Math.max(maxId, Number.isFinite(seqRaw) ? Math.floor(seqRaw) : 0) };
  } catch {
    return null;
  }
}

function readNotificationsDiskRaw(): string | null {
  if (notificationsDisabled()) return null;
  try {
    return readFileSync(webNotificationsFile(), 'utf8');
  } catch {
    return null;
  }
}

function replaceNotificationMemory(list: WebNotification[], seq?: number): void {
  webNotifications.splice(0, webNotifications.length, ...list.slice(0, WEB_NOTIFICATIONS_MAX).map(cloneNotification));
  let maxId = seq ?? 0;
  for (const n of webNotifications) maxId = Math.max(maxId, n.id);
  webNotificationSeq = Math.max(webNotificationSeq, maxId);
}

function refreshNotificationsFromDisk(): boolean {
  if (notificationsDisabled()) return false;
  const raw = readNotificationsDiskRaw();
  if (raw === null) {
    // 首次尚无文件：保持内存（启动时为空）；若此前有落盘文件被外部删除则清空
    if (notificationDiskState.hash !== null) {
      webNotifications.length = 0;
      notificationDiskState.hash = null;
      return true;
    }
    return false;
  }
  const hash = hashRaw(raw);
  if (hash === notificationDiskState.hash) return false;
  const parsed = parseNotificationsFile(raw);
  notificationDiskState.hash = hash;
  if (!parsed) return false;
  replaceNotificationMemory(parsed.notifications, parsed.seq);
  return true;
}

function ensureNotificationsHydrated(): void {
  if (notificationDiskState.hydrated) return;
  notificationDiskState.hydrated = true;
  refreshNotificationsFromDisk();
}

function writeNotificationsToDisk(): void {
  if (notificationsDisabled()) return;
  const file = webNotificationsFile();
  const payload = JSON.stringify({
    version: 1,
    seq: webNotificationSeq,
    updatedAt: Date.now(),
    notifications: webNotifications.map(cloneNotification),
  }, null, 2);
  try {
    mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, payload + '\n', { encoding: 'utf8', mode: 0o600 });
    renameSync(tmp, file);
    notificationDiskState.hash = hashRaw(payload + '\n');
    notificationDiskState.hydrated = true;
  } catch {
    /* 磁盘不可写：仅内存保留（不阻塞通知） */
  }
}

function acquireNotificationsLock(): (() => void) | null {
  if (notificationsDisabled()) return null;
  const file = webNotificationsFile();
  const lock = `${file}.lock`;
  try {
    mkdirSync(path.dirname(file), { recursive: true });
  } catch {
    return null;
  }
  for (let attempt = 0; attempt < 200; attempt++) {
    try {
      const fd = openSync(lock, 'wx', 0o600);
      try {
        writeFileSync(fd, String(process.pid));
      } finally {
        closeSync(fd);
      }
      return () => {
        try {
          unlinkSync(lock);
        } catch {
          /* 已移除 */
        }
      };
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code !== 'EEXIST') return null;
      try {
        const st = statSync(lock);
        if (Date.now() - st.mtimeMs > 10_000) {
          try {
            unlinkSync(lock);
          } catch {
            /* 其它进程已清理 */
          }
          continue;
        }
      } catch {
        continue;
      }
      Atomics.wait(notificationLockWait, 0, 0, 5);
    }
  }
  return null; // 拿锁超时：尽力而为（原子 rename 仍避免半截文件）
}

/** 加锁读-改-写事务：合并其它进程写入后应用本次变更并落盘 */
function withNotificationsTx<T>(mutate: () => T): T {
  ensureNotificationsHydrated();
  if (notificationsDisabled()) return mutate();
  const release = acquireNotificationsLock();
  try {
    const raw = readNotificationsDiskRaw();
    if (raw !== null) {
      const parsed = parseNotificationsFile(raw);
      if (parsed) {
        notificationDiskState.hash = hashRaw(raw);
        replaceNotificationMemory(parsed.notifications, parsed.seq);
      }
    }
    const result = mutate();
    writeNotificationsToDisk();
    return result;
  } finally {
    release?.();
  }
}

/** 手动同步磁盘变化（GET /api/notifications 与后台轮询用）；返回是否发生变化 */
export function syncWebNotificationsFromDisk(): boolean {
  ensureNotificationsHydrated();
  return refreshNotificationsFromDisk();
}

/** 启动跨进程通知文件轮询：发现其它工作区 worker 写入/已读/清除后广播本地 SSE */
export function startWebNotificationsFileSync(intervalMs = 1500): () => void {
  ensureNotificationsHydrated();
  if (notificationsFileSyncTimer) clearInterval(notificationsFileSyncTimer);
  const tick = (): void => {
    try {
      if (syncWebNotificationsFromDisk()) {
        if (typeof emitEvent === 'function') {
          emitEvent('notifications.updated', { notifications: listWebNotifications(), reason: 'sync' });
        }
      }
    } catch {
      /* 轮询失败静默，下次重试 */
    }
  };
  notificationsFileSyncTimer = setInterval(tick, Math.max(200, intervalMs));
  notificationsFileSyncTimer.unref?.();
  return () => {
    if (notificationsFileSyncTimer) {
      clearInterval(notificationsFileSyncTimer);
      notificationsFileSyncTimer = null;
    }
  };
}

function normalizeNotificationCategory(raw: unknown): WebNotificationCategory {
  return raw === 'permission' || raw === 'question' || raw === 'done' || raw === 'error' || raw === 'subagent' || raw === 'info'
    ? raw
    : 'info';
}

function normalizeNotificationParams(raw: unknown): Record<string, string> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') out[k] = String(v).slice(0, 500);
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function notificationSessionTitle(sessionId: string | null): string {
  if (!sessionId) return '';
  const s = sessions.get(sessionId);
  if (!s) return '';
  if (s.title) return s.title;
  const m = s.messages.find((x) => x.role === 'user' && typeof x.content === 'string' && x.content.trim());
  return m && typeof m.content === 'string' ? m.content.replace(/\s+/g, ' ').trim().slice(0, 30) : '';
}

export function listWebNotifications(): WebNotification[] {
  ensureNotificationsHydrated();
  refreshNotificationsFromDisk();
  return webNotifications.map(cloneNotification);
}

export interface WebNotificationInput {
  category?: unknown;
  sessionId?: string | null;
  sessionTitle?: string;
  text?: string;
  ts?: number;
  read?: boolean;
  refId?: string;
  key?: string;
  notifKey?: string;
  notifParams?: unknown;
}

/** 写入/去重服务端通知（按 key 幂等；已存在时仅在传入 read=true 时补记已读） */
export function pushWebNotificationRecord(input: WebNotificationInput): {
  notification: WebNotification;
  created: boolean;
  changed: boolean;
} {
  const category = normalizeNotificationCategory(input.category);
  const key = typeof input.key === 'string' && input.key.trim() ? input.key.trim().slice(0, 240) : undefined;
  const text = typeof input.text === 'string' ? input.text.trim().slice(0, 500) : '';
  const notifKey = typeof input.notifKey === 'string' && input.notifKey.trim() ? input.notifKey.trim().slice(0, 120) : undefined;
  const notifParams = normalizeNotificationParams(input.notifParams);
  return withNotificationsTx(() => {
    if (key) {
      const existing = webNotifications.find((n) => n.key === key);
      if (existing) {
        let changed = false;
        if (input.read === true && !existing.read) {
          existing.read = true;
          changed = true;
        }
        if (typeof input.sessionTitle === 'string' && input.sessionTitle && !existing.sessionTitle) {
          existing.sessionTitle = input.sessionTitle.slice(0, 120);
          changed = true;
        }
        return { notification: cloneNotification(existing), created: false, changed };
      }
    }
    const sessionId = typeof input.sessionId === 'string' && input.sessionId ? input.sessionId : null;
    const item: WebNotification = {
      id: ++webNotificationSeq,
      category,
      sessionId,
      sessionTitle: typeof input.sessionTitle === 'string' && input.sessionTitle
        ? input.sessionTitle.slice(0, 120)
        : notificationSessionTitle(sessionId),
      text: text || notifKey || category,
      ts: typeof input.ts === 'number' && Number.isFinite(input.ts) ? input.ts : Date.now(),
      read: input.read === true,
      ...(typeof input.refId === 'string' && input.refId ? { refId: input.refId.slice(0, 120) } : {}),
      ...(key ? { key } : {}),
      ...(notifKey ? { notifKey } : {}),
      ...(notifParams ? { notifParams } : {}),
    };
    webNotifications.unshift(item);
    if (webNotifications.length > WEB_NOTIFICATIONS_MAX) webNotifications.length = WEB_NOTIFICATIONS_MAX;
    return { notification: cloneNotification(item), created: true, changed: false };
  });
}

export function markWebNotificationsRead(filter: {
  id?: number;
  key?: string;
  refId?: string;
  sessionId?: string;
  all?: boolean;
}): number {
  return withNotificationsTx(() => {
    let changed = 0;
    for (const n of webNotifications) {
      if (n.read) continue;
      const matched = filter.all === true
        || (filter.id !== undefined && n.id === filter.id)
        || (typeof filter.key === 'string' && filter.key !== '' && n.key === filter.key)
        || (typeof filter.refId === 'string' && filter.refId !== '' && n.refId === filter.refId)
        || (typeof filter.sessionId === 'string' && filter.sessionId !== '' && n.sessionId === filter.sessionId);
      if (matched) {
        n.read = true;
        changed += 1;
      }
    }
    return changed;
  });
}

export function clearReadWebNotifications(): number {
  return withNotificationsTx(() => {
    const before = webNotifications.length;
    for (let i = webNotifications.length - 1; i >= 0; i--) {
      if (webNotifications[i]!.read) webNotifications.splice(i, 1);
    }
    return before - webNotifications.length;
  });
}

/** 测试辅助：模拟进程重启（丢弃内存态后从落盘文件重新加载） */
export function reloadWebNotificationsFromDiskForTest(): void {
  webNotifications.length = 0;
  webNotificationSeq = 0;
  notificationDiskState.seq = 0;
  notificationDiskState.hydrated = false;
  notificationDiskState.hash = null;
  ensureNotificationsHydrated();
}

/** 测试/探针辅助：清空内存与落盘服务端通知（真实 API 未暴露清空全部） */
export function resetWebNotificationsForTest(): void {
  webNotifications.length = 0;
  webNotificationSeq = 0;
  notificationDiskState.seq = 0;
  notificationDiskState.hydrated = true;
  if (!notificationsDisabled()) {
    try {
      const file = webNotificationsFile();
      mkdirSync(path.dirname(file), { recursive: true });
      const raw = JSON.stringify({ version: 1, seq: 0, updatedAt: Date.now(), notifications: [] }) + '\n';
      writeFileSync(file, raw, { encoding: 'utf8', mode: 0o600 });
      notificationDiskState.hash = hashRaw(raw);
      return;
    } catch {
      /* 落盘失败：仅清内存 */
    }
  }
  notificationDiskState.hash = null;
}

/** 由服务端事件自动生成/更新通知（与客户端事件源一致；写事件 key 供去重） */
function applyNotificationEvent(type: Parameters<WebBroadcast>[0], data: Record<string, unknown>, seq: number): { changed: boolean; id?: number } {
  if (type === 'notifications.updated') return { changed: false };
  if (type === 'approval.resolved' || type === 'ask.resolved') {
    const refId = String(type === 'approval.resolved' ? (data.approvalId ?? '') : (data.askId ?? ''));
    if (!refId) return { changed: false };
    const changed = markWebNotificationsRead({ refId }) > 0;
    return { changed };
  }
  const sid = typeof data.sessionId === 'string' && data.sessionId ? data.sessionId : null;
  if (!sid) return { changed: false };
  let input: WebNotificationInput | null = null;
  if (type === 'run.end' && data.reason === 'completed') {
    input = {
      category: 'done', sessionId: sid, text: 'turn completed', notifKey: 'notif.doneText',
      key: `event:${WEB_NOTIFICATION_NAMESPACE}:${seq}:done`,
      ...(typeof data.ts === 'number' ? { ts: data.ts } : {}),
    };
  } else if (type === 'error') {
    const msg = String(data.message ?? '').slice(0, 180);
    if (msg) input = {
      category: 'error', sessionId: sid, text: `error: ${msg}`, notifKey: 'notif.errorText', notifParams: { msg },
      key: `event:${WEB_NOTIFICATION_NAMESPACE}:${seq}:error`,
      ...(typeof data.ts === 'number' ? { ts: data.ts } : {}),
    };
  } else if (type === 'approval.request') {
    const approvalId = String(data.approvalId ?? '');
    const summary = String(data.summary ?? data.reason ?? '').split('\n')[0].slice(0, 140);
    const tool = String(data.tool ?? 'tool');
    input = {
      category: 'permission', sessionId: sid, refId: approvalId || undefined,
      text: `${tool}: ${summary}`, notifKey: 'notif.permissionText', notifParams: { tool, summary },
      ...(approvalId ? { key: `ref:approval:${approvalId}` } : { key: `event:${WEB_NOTIFICATION_NAMESPACE}:${seq}:permission` }),
      ...(typeof data.ts === 'number' ? { ts: data.ts } : {}),
    };
  } else if (type === 'ask.request') {
    const askId = String(data.askId ?? '');
    const questions = Array.isArray(data.questions) ? data.questions : [];
    const firstQ = questions[0] && typeof questions[0] === 'object' ? (questions[0] as Record<string, unknown>).question : undefined;
    const question = String(firstQ ?? data.question ?? '').slice(0, 140);
    input = {
      category: 'question', sessionId: sid, refId: askId || undefined,
      text: question, notifKey: 'notif.questionText', notifParams: { question },
      ...(askId ? { key: `ref:ask:${askId}` } : { key: `event:${WEB_NOTIFICATION_NAMESPACE}:${seq}:question` }),
      ...(typeof data.ts === 'number' ? { ts: data.ts } : {}),
    };
  } else if (type === 'subagent.background') {
    const ok = data.status === 'ok';
    const name = String(data.name || 'delegate');
    input = {
      category: ok ? 'subagent' : 'error', sessionId: sid,
      text: name, notifKey: ok ? 'notif.subagentDone' : 'notif.subagentFailed', notifParams: { name },
      key: `event:${WEB_NOTIFICATION_NAMESPACE}:${seq}:subagent`,
      ...(typeof data.ts === 'number' ? { ts: data.ts } : {}),
    };
  }
  if (!input) return { changed: false };
  const res = pushWebNotificationRecord(input);
  return { changed: res.created || res.changed, id: res.notification.id };
}

export const pendingRegistry = {
  addApproval(sessionId: string, req: ApprovalRequest, opts?: { timeoutMs?: number }): Promise<ApprovalResponse> {
    // 本会话已记住同工具+同摘要：直接放行，不再打扰用户（Codex allow-for-session）
    if (isSessionApprovalRemembered(sessionId, req)) return Promise.resolve(true);
    const id = `ap-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    return new Promise<ApprovalResponse>((resolve) => {
      let timer: ReturnType<typeof setTimeout> | null = null;
      const settle = (value: ApprovalResponse): void => {
        if (timer) { clearTimeout(timer); timer = null; }
        resolve(value);
      };
      approvals.set(id, { sessionId, request: req, resolve: settle });
      const timeoutMs = typeof opts?.timeoutMs === 'number' && Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0
        ? Math.min(opts.timeoutMs, 24 * 60 * 60 * 1000)
        : 0;
      if (timeoutMs > 0) {
        timer = setTimeout(() => {
          if (!approvals.has(id)) return;
          approvals.delete(id);
          const feedback = `审批等待超时（${Math.round(timeoutMs / 100) / 10}s 未响应）`;
          emitEvent('approval.resolved', { sessionId, approvalId: id, allow: false, timeout: true, feedback });
          settle({ allow: false, feedback });
        }, timeoutMs);
        timer.unref?.();
      }
      emitEvent('approval.request', {
        sessionId,
        approvalId: id,
        tool: req.tool,
        summary: req.summary,
        reason: req.reason,
      });
    });
  },
  addAsk(
    sessionId: string,
    question: string,
    options: string[],
    multiple: boolean
  ): Promise<AskResult | null> {
    const questions = legacyAskQuestions(question, options, multiple);
    const id = `ask-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    return new Promise<AskResult | null>((resolve) => {
      asks.set(id, { sessionId, question, options, multiple, questions, resolve });
      emitEvent('ask.request', { sessionId, askId: id, question, options, multiple, questions });
    });
  },
  addAskQuestions(sessionId: string, questions: AskQuestion[]): Promise<AskResult | null> {
    const first = questions[0]!;
    const question = first.question;
    const options = first.options.map((o) => o.label);
    const multiple = first.multiple;
    const id = `ask-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    return new Promise<AskResult | null>((resolve) => {
      asks.set(id, { sessionId, question, options, multiple, questions, resolve });
      emitEvent('ask.request', { sessionId, askId: id, question, options, multiple, questions });
    });
  },
};
/* ---------------- 事件缓冲（SSE 受限时的长轮询回退） ---------------- */
/**
 * Cloudflare Quick Tunnel 等代理会缓冲 text/event-stream，导致浏览器收不到
 * ready/answer 等事件。这里保留最近 N 条广播，供 /api/events/poll 按 seq 拉取；
 * 长轮询请求在事件到达或超时后结束，能穿过这类缓冲代理。
 */
export interface BufferedEvent {
  seq: number;
  type: Parameters<WebBroadcast>[0];
  data: Record<string, unknown>;
  at: number;
}
const MAX_BUFFERED_EVENTS = 1000;
const eventBuffer: BufferedEvent[] = [];
let lastEventSeq = 0;
const activeStreams = new Map<string, { sessionId: string; thinking: string; answer: string; tools: Map<number, Record<string, unknown>> }>();

export function activeSnapshot(): Record<string, unknown>[] {
  return [...activeStreams.values()].map((s) => ({ ...s, tools: [...s.tools.values()] }));
}

/** 广播事件：写入环形缓冲 + 推送给所有 SSE 客户端 */
export function emitEvent(type: Parameters<WebBroadcast>[0], data: Record<string, unknown>): void {
  const petChanged = petState.apply(type, typeof data.text === 'string' || typeof data.title === 'string'
    ? { ...data, ...(typeof data.text === 'string' ? { text: redactText(data.text) } : {}), ...(typeof data.title === 'string' ? { title: redactText(data.title) } : {}) } : data);
  const sid = typeof data.sessionId === 'string' ? data.sessionId : '';
  if (sid) {
    if (type === 'user.message') activeStreams.set(sid, { sessionId: sid, thinking: '', answer: '', tools: new Map() });
    const live = activeStreams.get(sid);
    if (live) {
      if (type === 'thinking.start') live.thinking = '';
      if (type === 'thinking.chunk') live.thinking = (live.thinking + String(data.text ?? '')).slice(-500_000);
      if (type === 'answer.chunk') { live.thinking = ''; live.answer = (live.answer + String(data.text ?? '')).slice(-500_000); }
      if (type === 'answer.end') live.answer = '';
      if (type === 'tool.start') live.tools.set(Number(data.seq ?? 0), { ...data });
      if (type === 'tool.result') live.tools.delete(Number(data.seq ?? 0));
      if (type === 'run.end') activeStreams.delete(sid);
    }
  }
  lastEventSeq += 1;
  eventBuffer.push({ seq: lastEventSeq, type, data, at: Date.now() });
  if (eventBuffer.length > MAX_BUFFERED_EVENTS) {
    eventBuffer.splice(0, eventBuffer.length - MAX_BUFFERED_EVENTS);
  }
  for (const l of listeners) {
    try {
      l(type, data, lastEventSeq);
    } catch {
      // 单个客户端异常不影响其它
    }
  }
  if (type !== 'notifications.updated') {
    const notification = applyNotificationEvent(type, data, lastEventSeq);
    if (notification.changed) {
      emitEvent('notifications.updated', {
        notifications: listWebNotifications(),
        ...(notification.id !== undefined ? { id: notification.id } : {}),
        reason: type,
      });
    }
  }
  if (petChanged) emitEvent('pet.changed', {});
}

/** 当前事件序号（新客户端从这里开始拉取，避免重放历史） */
export function currentEventSeq(): number {
  return lastEventSeq;
}

/** 按 seq 取事件；返回最新 seq 供下一次轮询 */
export function eventsSince(since: number): { seq: number; events: BufferedEvent[]; reset?: boolean } {
  const reset = since > lastEventSeq || (eventBuffer.length > 0 && since < eventBuffer[0]!.seq - 1);
  // 需要 reset 时客户端会走快照恢复；不再回放缓冲中残留事件（避免巨大响应与快照重复）。
  const events = reset ? [] : eventBuffer.filter((e) => e.seq > since);
  return { seq: lastEventSeq, events, ...(reset ? { reset: true } : {}) };
}

/** 重连时返回尚未解决的交互；不序列化 resolve 闭包。 */
export function pendingSnapshot(): { approvals: Record<string, unknown>[]; asks: Record<string, unknown>[] } {
  return {
    approvals: [...approvals].map(([approvalId, a]) => ({ approvalId, sessionId: a.sessionId, ...a.request })),
    asks: [...asks].map(([askId, a]) => ({
      askId, sessionId: a.sessionId, question: a.question, options: a.options, multiple: a.multiple,
      ...(a.questions ? { questions: a.questions } : {}),
    })),
  };
}

/** 取消时释放所有挂起 Promise，防止任务永远等待一个已经消失的交互。 */
export function cancelPending(sessionId: string): void {
  for (const [id, a] of approvals) if (a.sessionId === sessionId) {
    approvals.delete(id);
    a.resolve(false);
    emitEvent('approval.resolved', { sessionId, approvalId: id, allow: false });
  }
  for (const [id, a] of asks) if (a.sessionId === sessionId) {
    asks.delete(id);
    a.resolve(null);
    emitEvent('ask.resolved', { sessionId, askId: id, choices: null, answers: null });
  }
}
