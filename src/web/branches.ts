/**
 * Web 消息版本分支（DeepSeek chat-demo `services/chat/branches.ts` 对等）。
 *
 * Omni 的会话消息保持 OpenAI 线性数组；分支树作为会话的版本视图独立保存：
 *   - 一级节点 `BranchTurn`：一条用户消息 + 该轮的全部回复版本（replies）；
 *   - 每个回复版本是一组 assistant/tool 消息（工具调用多步合并为一组）；
 *   - 编辑用户消息 = 在父回复下新建同级 Turn（旧分支保留）；
 *   - 重新生成回答 = 在当前 Turn 下新增回复版本（旧回答及其后续子分支保留）；
 *   - 当前路径由 `rootSelectedId` + 每条回复的 `selectedChildTurnId` + `turn.selectedReplyId`
 *     决定，切换版本时重建线性 messages 并回写会话 JSONL。
 */
import { randomUUID } from 'node:crypto';
import type { ChatCompletionMessageParam } from 'openai/resources/chat/completions';

export interface BranchReply {
  id: string;
  createdAt: number;
  messages: ChatCompletionMessageParam[];
  /** 选中该回复后，下一轮用户消息选择哪个子 Turn */
  selectedChildTurnId?: string | null;
}

export interface BranchTurn {
  id: string;
  createdAt: number;
  /** null = 根级（第一问的多个编辑版本共用 parentReplyId=null） */
  parentReplyId: string | null;
  user: ChatCompletionMessageParam;
  replies: BranchReply[];
  selectedReplyId: string | null;
}

export interface BranchTree {
  version: 1;
  rootSelectedId: string | null;
  turns: Record<string, BranchTurn>;
}

export interface BranchInfo {
  id: string;
  kind: 'user' | 'assistant';
  index: number;
  count: number;
  /** 同组全部版本 id（顺序即版本 1..N） */
  siblings: string[];
}

export interface ActiveTurnEntry {
  turn: BranchTurn;
  reply: BranchReply | null;
  userIndex: number;
  replyStartIndex: number | null;
  replyEndIndex: number | null;
}

function newId(prefix: 't' | 'r'): string {
  return `${prefix}-${randomUUID().slice(0, 8)}`;
}

function nextCreatedAt(tree: BranchTree): number {
  let max = 0;
  for (const t of Object.values(tree.turns)) {
    if (t.createdAt > max) max = t.createdAt;
    for (const r of t.replies) if (r.createdAt > max) max = r.createdAt;
  }
  return max + 1;
}

function sortedRoots(tree: BranchTree): BranchTurn[] {
  return Object.values(tree.turns)
    .filter((t) => t.parentReplyId === null)
    .sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
}

function childTurns(tree: BranchTree, parentReplyId: string): BranchTurn[] {
  return Object.values(tree.turns)
    .filter((t) => t.parentReplyId === parentReplyId)
    .sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
}

/** 从线性会话消息构造单分支树（旧会话首次编辑/重新生成时迁移）。 */
export function buildBranchTree(messages: ChatCompletionMessageParam[]): BranchTree {
  const tree: BranchTree = { version: 1, rootSelectedId: null, turns: {} };
  let lastTurn: BranchTurn | null = null;
  let lastReply: BranchReply | null = null;
  let counter = 0;
  for (const raw of messages) {
    const msg = { ...raw } as ChatCompletionMessageParam;
    if (msg.role === 'user') {
      const now = ++counter;
      const turn: BranchTurn = {
        id: `t${now}`,
        createdAt: now,
        parentReplyId: lastReply ? lastReply.id : null,
        user: msg,
        replies: [],
        selectedReplyId: null,
      };
      tree.turns[turn.id] = turn;
      if (lastReply) lastReply.selectedChildTurnId = turn.id;
      else tree.rootSelectedId = turn.id;
      lastTurn = turn;
      lastReply = null;
    } else {
      if (!lastTurn) {
        // 历史异常（助手消息开头）：建一个空用户占位，保证树可编辑
        const now = ++counter;
        const turn: BranchTurn = {
          id: `t${now}`,
          createdAt: now,
          parentReplyId: null,
          user: { role: 'user', content: '' },
          replies: [],
          selectedReplyId: null,
        };
        tree.turns[turn.id] = turn;
        if (tree.rootSelectedId === null) tree.rootSelectedId = turn.id;
        lastTurn = turn;
        lastReply = null;
      }
      if (!lastReply) {
        const now = ++counter;
        lastReply = { id: `r${now}`, createdAt: now, messages: [], selectedChildTurnId: null };
        lastTurn.replies.push(lastReply);
        lastTurn.selectedReplyId = lastReply.id;
      }
      lastReply.messages.push(msg);
    }
  }
  return tree;
}

/** 计算当前选中分支（用户消息 + 选中回复消息的线性展开）。 */
export function activePath(tree: BranchTree): { entries: ActiveTurnEntry[]; messages: ChatCompletionMessageParam[] } {
  const entries: ActiveTurnEntry[] = [];
  const messages: ChatCompletionMessageParam[] = [];
  const seen = new Set<string>();
  const roots = sortedRoots(tree);
  let turnId = tree.rootSelectedId && tree.turns[tree.rootSelectedId] ? tree.rootSelectedId : roots[0]?.id ?? null;
  while (turnId) {
    const turn = tree.turns[turnId];
    if (!turn || seen.has(turn.id)) break;
    seen.add(turn.id);
    const userIndex = messages.length;
    messages.push(turn.user);
    const reply = turn.replies.find((r) => r.id === turn.selectedReplyId) ?? null;
    let replyStartIndex: number | null = null;
    let replyEndIndex: number | null = null;
    if (reply) {
      replyStartIndex = messages.length;
      messages.push(...reply.messages);
      replyEndIndex = messages.length - 1;
    }
    entries.push({ turn, reply, userIndex, replyStartIndex, replyEndIndex });
    if (!reply) break;
    const children = childTurns(tree, reply.id);
    turnId = reply.selectedChildTurnId && tree.turns[reply.selectedChildTurnId] && tree.turns[reply.selectedChildTurnId]!.parentReplyId === reply.id
      ? reply.selectedChildTurnId
      : children[0]?.id ?? null;
  }
  return { entries, messages };
}

/** 标注当前路径上的消息版本信息（用户消息 + 每轮选中回复的最后一条 assistant 消息）。 */
export function annotateBranchMessages(tree: BranchTree): Map<number, BranchInfo> {
  const out = new Map<number, BranchInfo>();
  const { entries } = activePath(tree);
  for (const entry of entries) {
    const siblings = entry.turn.parentReplyId === null
      ? sortedRoots(tree)
      : childTurns(tree, entry.turn.parentReplyId);
    const sibIds = siblings.map((t) => t.id);
    out.set(entry.userIndex, {
      id: entry.turn.id,
      kind: 'user',
      index: Math.max(0, sibIds.indexOf(entry.turn.id)),
      count: sibIds.length,
      siblings: sibIds,
    });
    if (entry.reply && entry.replyEndIndex !== null) {
      const replySiblings = entry.turn.replies.slice().sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
      const rIds = replySiblings.map((r) => r.id);
      // 找到该组里最后一条 assistant 消息作为版本切换锚点
      for (let i = entry.replyEndIndex; i >= entry.replyStartIndex!; i--) {
        const m = activePathLastAssistant(entry.reply.messages, i - entry.replyStartIndex!);
        if (m) {
          out.set(i, {
            id: entry.reply.id,
            kind: 'assistant',
            index: Math.max(0, rIds.indexOf(entry.reply.id)),
            count: rIds.length,
            siblings: rIds,
          });
          break;
        }
      }
    }
  }
  return out;
}

function activePathLastAssistant(messages: ChatCompletionMessageParam[], relativeIndex: number): boolean {
  if (relativeIndex < 0 || relativeIndex >= messages.length) return false;
  if (messages[relativeIndex]?.role !== 'assistant') return false;
  for (let i = relativeIndex + 1; i < messages.length; i++) {
    if (messages[i]?.role === 'assistant') return false;
  }
  return true;
}

/** 从可见消息下标定位所在 Turn（user 消息或该轮回复内任一消息）。 */
export function locateTurnByMessageIndex(tree: BranchTree, messageIndex: number): { turnId: string; kind: 'user' | 'assistant' | 'other' } | null {
  const { entries } = activePath(tree);
  for (const entry of entries) {
    if (entry.userIndex === messageIndex) return { turnId: entry.turn.id, kind: 'user' };
    if (entry.replyStartIndex !== null && entry.replyEndIndex !== null && messageIndex >= entry.replyStartIndex && messageIndex <= entry.replyEndIndex) {
      const role = (() => {
        const { messages } = activePath(tree);
        return messages[messageIndex]?.role;
      })();
      return { turnId: entry.turn.id, kind: role === 'assistant' ? 'assistant' : 'other' };
    }
  }
  return null;
}

/** 返回指定 Turn 之前的前缀消息（编辑用户消息时保留到父回复；重新生成保留到该轮用户消息）。 */
export function prefixMessagesFor(tree: BranchTree, turnId: string, includeUser: boolean): ChatCompletionMessageParam[] {
  const { entries, messages } = activePath(tree);
  const entry = entries.find((e) => e.turn.id === turnId);
  if (!entry) return messages;
  if (includeUser) return messages.slice(0, entry.userIndex + 1);
  return messages.slice(0, entry.userIndex);
}

/** 在当前分支末尾追加新 Turn（父 = 当前最后一条选中回复；空树则成为根）。 */
export function appendTurn(tree: BranchTree, user: ChatCompletionMessageParam): string {
  const { entries } = activePath(tree);
  const last = entries[entries.length - 1];
  // 若当前路径末尾的 Turn 尚无回复（失败/未完成），避免在同一用户消息下叠新 Turn 导致错乱：
  // 新 Turn 挂到最后一个有回复的父回复下；若无回复则作为根的新版本。
  let parentReply: BranchReply | null = null;
  const lastWithReply = [...entries].reverse().find((e) => e.reply);
  if (lastWithReply?.reply) parentReply = lastWithReply.reply;
  else if (last?.reply) parentReply = last.reply;
  const id = newId('t');
  const turn: BranchTurn = {
    id,
    createdAt: nextCreatedAt(tree),
    parentReplyId: parentReply ? parentReply.id : null,
    user: { ...user } as ChatCompletionMessageParam,
    replies: [],
    selectedReplyId: null,
  };
  tree.turns[id] = turn;
  if (parentReply) parentReply.selectedChildTurnId = id;
  else tree.rootSelectedId = id;
  return id;
}

/** 编辑用户消息：在目标 Turn 的父节点下创建同级新 Turn（旧分支保留）并选中。 */
export function createEditedTurn(tree: BranchTree, targetTurnId: string, user: ChatCompletionMessageParam): string | null {
  const target = tree.turns[targetTurnId];
  if (!target) return null;
  const id = newId('t');
  const turn: BranchTurn = {
    id,
    createdAt: nextCreatedAt(tree),
    parentReplyId: target.parentReplyId,
    user: { ...user } as ChatCompletionMessageParam,
    replies: [],
    selectedReplyId: null,
  };
  tree.turns[id] = turn;
  if (target.parentReplyId === null) {
    tree.rootSelectedId = id;
  } else {
    const parent = findTurnByReplyId(tree, target.parentReplyId);
    const reply = parent?.replies.find((r) => r.id === target.parentReplyId);
    if (reply) reply.selectedChildTurnId = id;
    else tree.rootSelectedId = id;
  }
  return id;
}

export function findTurnByReplyId(tree: BranchTree, replyId: string): BranchTurn | null {
  for (const turn of Object.values(tree.turns)) {
    if (turn.replies.some((r) => r.id === replyId)) return turn;
  }
  return null;
}

/** 切换版本：targetId 可以是 Turn id（用户消息版本）或 Reply id（助手回答版本）。 */
export function selectBranchVersion(tree: BranchTree, targetId: string): boolean {
  const turnTarget = tree.turns[targetId];
  if (turnTarget) {
    if (turnTarget.parentReplyId === null) {
      tree.rootSelectedId = turnTarget.id;
      return true;
    }
    const parentTurn = findTurnByReplyId(tree, turnTarget.parentReplyId);
    const parentReply = parentTurn?.replies.find((r) => r.id === turnTarget.parentReplyId);
    if (!parentReply) return false;
    parentReply.selectedChildTurnId = turnTarget.id;
    return true;
  }
  for (const turn of Object.values(tree.turns)) {
    if (turn.replies.some((r) => r.id === targetId)) {
      turn.selectedReplyId = targetId;
      return true;
    }
  }
  return false;
}

/** 运行结束：把该轮新生成的回复消息注册为新的回复版本并选中（旧版本及其子树保留）。 */
export function finalizeReply(tree: BranchTree, turnId: string, replyMessages: ChatCompletionMessageParam[]): string | null {
  const turn = tree.turns[turnId];
  if (!turn) return null;
  const id = newId('r');
  const reply: BranchReply = {
    id,
    createdAt: nextCreatedAt(tree),
    messages: replyMessages.map((m) => ({ ...m } as ChatCompletionMessageParam)),
    selectedChildTurnId: null,
  };
  turn.replies.push(reply);
  turn.selectedReplyId = id;
  return id;
}

/** 继续生成：修改当前选中的回复版本内容（不新增版本，DeepSeek 继续生成语义）。 */
export function replaceSelectedReply(tree: BranchTree, turnId: string, replyMessages: ChatCompletionMessageParam[]): boolean {
  const turn = tree.turns[turnId];
  if (!turn) return false;
  let reply = turn.replies.find((r) => r.id === turn.selectedReplyId);
  if (!reply) {
    if (replyMessages.length === 0) return false;
    const id = finalizeReply(tree, turnId, replyMessages);
    return id !== null;
  }
  reply.messages = replyMessages.map((m) => ({ ...m } as ChatCompletionMessageParam));
  return true;
}

/** 当前路径所在最后一个 Turn（继续生成挂载点）。 */
export function activeLastTurn(tree: BranchTree): BranchTurn | null {
  const { entries } = activePath(tree);
  return entries.length ? entries[entries.length - 1]!.turn : null;
}

/** 解析/校验持久化侧车 JSON。 */
export function parseBranchTree(text: string): BranchTree | null {
  try {
    const raw = JSON.parse(text) as Partial<BranchTree>;
    if (!raw || raw.version !== 1 || typeof raw.turns !== 'object' || raw.turns === null || Array.isArray(raw.turns)) return null;
    const tree: BranchTree = { version: 1, rootSelectedId: raw.rootSelectedId ?? null, turns: {} };
    for (const [id, t] of Object.entries(raw.turns as Record<string, BranchTurn>)) {
      if (!t || typeof t.id !== 'string' || !t.user || typeof t.user !== 'object' || !Array.isArray(t.replies)) continue;
      tree.turns[id] = {
        id: t.id,
        createdAt: Number.isFinite(t.createdAt) ? t.createdAt : 0,
        parentReplyId: t.parentReplyId ?? null,
        user: t.user,
        replies: t.replies.filter((r) => r && typeof r.id === 'string' && Array.isArray(r.messages)).map((r) => ({
          id: r.id,
          createdAt: Number.isFinite(r.createdAt) ? r.createdAt : 0,
          messages: r.messages,
          ...(r.selectedChildTurnId ? { selectedChildTurnId: r.selectedChildTurnId } : {}),
        })),
        selectedReplyId: t.selectedReplyId ?? null,
      };
    }
    if (Object.keys(tree.turns).length === 0) return null;
    return tree;
  } catch {
    return null;
  }
}
