/**
 * TUI 待发送队列的持久 inbox 后端（OpenCode `session/input_inbox` 对等）：
 * - 共享 Server 模式：队列镜像到 `/api/sessions/:id/inbox`（source='tui'），经
 *   `inbox.updated` 事件跨窗口同步；服务端自动出队跳过 source='tui'（由 TUI 客户端
 *   原子取走删除后发送），避免与 TUI 本地 pending 消费双发。
 * - 本地模式：保存在会话文件侧车 `<session>.jsonl.inbox.jsonl`（JSONL），重启后恢复。
 * pending 项的 `inboxId` 为持久 id（服务端条目 id 或本地 newInboxId）。
 */
import path from 'node:path';
import type { RunOptions } from '../agent/types.js';
import {
  newInboxId,
  readInboxFile,
  writeInboxFile,
  type InboxItem,
  type InboxMode,
} from '../agent/input-inbox.js';
import type { ServerEvent } from '../server/client.js';
import { enqueuePending } from './pending.js';
import type { PendingMessage, TuiState } from './state.js';

export function pendingInboxFile(runOpts: Pick<RunOptions, 'sessionPath'>): string | null {
  return runOpts.sessionPath ? `${runOpts.sessionPath}.inbox.jsonl` : null;
}

function clampSelection(state: TuiState): void {
  if (state.pending.length === 0) state.pendingSelected = -1;
  else if (state.pendingSelected >= state.pending.length) state.pendingSelected = state.pending.length - 1;
}

export function pendingItemsForInbox(
  state: Pick<TuiState, 'pending'>,
  sessionId: string
): InboxItem[] {
  const now = Date.now();
  return state.pending.map((m) => {
    m.inboxId ??= newInboxId();
    return {
      id: m.inboxId,
      sessionId,
      text: m.text,
      mode: m.mode,
      createdAt: now,
      source: 'tui',
      ...(m.images && m.images.length ? { images: [...m.images] } : {}),
    };
  });
}

/** 用 inbox 列表重建 state.pending（按 inboxId 复用本地数字 id；source 过滤避免 TUI 消费 Web 队列） */
export function applyInboxToPending(
  state: TuiState,
  items: readonly Pick<InboxItem, 'id' | 'text' | 'mode' | 'source' | 'images'>[],
  opts: { onlySource?: string } = {}
): void {
  const list = opts.onlySource ? items.filter((i) => i.source === opts.onlySource) : items;
  const prevById = new Map(state.pending.filter((m) => m.inboxId).map((m) => [m.inboxId!, m]));
  state.pending = list.map((it) => {
    const prev = prevById.get(it.id);
    return {
      id: prev?.id ?? ++state.pendingSeq,
      inboxId: it.id,
      mode: it.mode,
      text: it.text,
      ...(it.images && it.images.length ? { images: [...it.images] } : {}),
    };
  });
  clampSelection(state);
}

/** 启动/恢复会话时载入持久队列（服务端 inbox 或本地侧车 JSONL） */
export async function restorePendingQueue(state: TuiState, runOpts: RunOptions): Promise<void> {
  if (runOpts.remote) {
    try {
      const res = await runOpts.remote.client.request<{ items: InboxItem[] }>(
        `/api/sessions/${encodeURIComponent(runOpts.remote.id)}/inbox`
      );
      applyInboxToPending(state, res.items ?? [], { onlySource: 'tui' });
    } catch { /* 无队列/连接错误时保留空队列 */ }
    return;
  }
  const file = pendingInboxFile(runOpts);
  if (!file) return;
  const items = await readInboxFile(file);
  if (items.length > 0) applyInboxToPending(state, items.map((i) => ({ ...i, source: i.source ?? 'tui' })));
}

/** 本地模式持久化当前 pending 到会话侧车 JSONL */
export async function persistLocalPendingQueue(state: TuiState, runOpts: RunOptions): Promise<void> {
  const file = pendingInboxFile(runOpts);
  if (!file) return;
  const items = pendingItemsForInbox(state, runOpts.remote?.id ?? path.basename(file));
  await writeInboxFile(file, items).catch(() => {});
}

/** 运行中入队（durable）：共享模式 POST 服务端 inbox（source=tui），本地模式落盘侧车 */
export async function enqueuePendingDurable(
  state: TuiState,
  runOpts: RunOptions,
  mode: InboxMode,
  text: string,
  images?: string[]
): Promise<PendingMessage | null> {
  if (runOpts.remote) {
    const remote = runOpts.remote;
    const res = await remote.client.request<{ item: InboxItem; items: InboxItem[] }>(
      `/api/sessions/${encodeURIComponent(remote.id)}/inbox`,
      { text, mode, source: 'tui', ...(images && images.length ? { images: [...images] } : {}) }
    );
    applyInboxToPending(state, res.items ?? (res.item ? [res.item] : []), { onlySource: 'tui' });
    return state.pending.find((m) => m.inboxId === res.item?.id) ?? state.pending[state.pending.length - 1] ?? null;
  }
  const msg = enqueuePending(state, mode, text, images);
  msg.inboxId = newInboxId();
  await persistLocalPendingQueue(state, runOpts);
  return msg;
}

/** pending 列表被本地修改后同步：远端 diff 删除/编辑/排序，本地重写侧车 */
export async function syncPendingMutation(
  state: TuiState,
  runOpts: RunOptions,
  before: readonly PendingMessage[]
): Promise<void> {
  if (!runOpts.remote) {
    await persistLocalPendingQueue(state, runOpts);
    return;
  }
  const remote = runOpts.remote;
  const base = `/api/sessions/${encodeURIComponent(remote.id)}/inbox`;
  const afterById = new Map(state.pending.filter((m) => m.inboxId).map((m) => [m.inboxId!, m]));
  for (const b of before) {
    if (b.inboxId && !afterById.has(b.inboxId)) {
      await remote.client.request(`${base}/${encodeURIComponent(b.inboxId)}`, undefined, undefined, 'DELETE').catch(() => {});
    }
  }
  for (const a of state.pending) {
    if (!a.inboxId) continue;
    const prev = before.find((b) => b.inboxId === a.inboxId);
    if (prev && prev.text !== a.text) {
      await remote.client.request(`${base}/${encodeURIComponent(a.inboxId)}`, { text: a.text }, undefined, 'PATCH').catch(() => {});
    }
  }
  const afterIds = state.pending.filter((m) => m.inboxId).map((m) => m.inboxId!);
  const beforeKept = before.filter((m) => m.inboxId && afterIds.includes(m.inboxId!)).map((m) => m.inboxId!);
  if (afterIds.length > 0 && afterIds.join('\u0000') !== beforeKept.join('\u0000')) {
    await remote.client.request(`${base}/reorder`, { ids: afterIds }).catch(() => {});
  }
}

/** 消费 pending 队头：先原子移除持久条目（远端 DELETE / 本地落盘），调用方随后发送 */
export async function consumePendingHead(
  state: TuiState,
  runOpts: RunOptions,
  msg: PendingMessage
): Promise<void> {
  if (runOpts.remote) {
    if (!msg.inboxId) return;
    await runOpts.remote.client.request(
      `/api/sessions/${encodeURIComponent(runOpts.remote.id)}/inbox/${encodeURIComponent(msg.inboxId)}`,
      undefined,
      undefined,
      'DELETE'
    ).catch(() => {});
    return;
  }
  await persistLocalPendingQueue(state, runOpts);
}

/** 订阅远端 inbox.updated（仅同步 source=tui 条目；返回退订函数） */
export function subscribePendingInbox(state: TuiState, runOpts: RunOptions): () => void {
  const remote = runOpts.remote;
  if (!remote?.onEvent) return () => {};
  return remote.onEvent((event: ServerEvent) => {
    if (event.type !== 'inbox.updated' || event.data?.sessionId !== remote.id) return;
    const items = Array.isArray(event.data.items) ? event.data.items as InboxItem[] : [];
    applyInboxToPending(state, items, { onlySource: 'tui' });
    state.schedulePaint?.();
  });
}
