/**
 * 服务端持久队列（OpenCode `session/input_inbox` / `dialogs/queued.rs` 对等）：
 * 每会话一条 JSONL 侧车（`<session>.jsonl.inbox.jsonl`），存储运行中排队/跨会话
 * 待投递消息。消费由服务端原子完成（先移除并落盘再广播 inbox.updated → 启动下一轮），
 * 双客户端/多窗口经 SSE 同步同一队列并只消费一次；取回（take back）也由服务端移除，
 * 返回原文给请求端恢复输入框。重启后随会话加载继续投递（wake on restart）。
 */
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';

export type InboxMode = 'queue' | 'steer';

/** 附件快照（与 server WebAttachment 结构兼容；避免 server 本地类型循环引用） */
export interface InboxAttachment {
  kind: 'image' | 'text' | 'path';
  name: string;
  dataUrl?: string;
  content?: string;
}

export interface InboxItem {
  id: string;
  sessionId: string;
  text: string;
  mode: InboxMode;
  createdAt: number;
  source?: string;
  attachments?: InboxAttachment[];
  /** TUI 本地图片附件路径（剪贴板/@ 提及；server 不解析，由 TUI 消费者随消息发送） */
  images?: string[];
}

export function newInboxId(): string {
  return `in-${randomUUID().slice(0, 8)}`;
}

export function parseInbox(raw: string): InboxItem[] {
  const out: InboxItem[] = [];
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    try {
      const v = JSON.parse(line) as Record<string, unknown>;
      if (!v || typeof v !== 'object') continue;
      if (typeof v.id !== 'string' || typeof v.sessionId !== 'string' || typeof v.text !== 'string') continue;
      const mode: InboxMode = v.mode === 'steer' ? 'steer' : 'queue';
      const createdAt = typeof v.createdAt === 'number' && Number.isFinite(v.createdAt) ? v.createdAt : Date.now();
      const item: InboxItem = { id: v.id, sessionId: v.sessionId, text: v.text, mode, createdAt };
      if (typeof v.source === 'string' && v.source) item.source = v.source;
      if (Array.isArray(v.attachments)) item.attachments = v.attachments as InboxAttachment[];
      if (Array.isArray(v.images)) item.images = v.images.filter((x): x is string => typeof x === 'string');
      out.push(item);
    } catch {
      // 损坏行忽略
    }
  }
  return out;
}

export function formatInbox(items: readonly InboxItem[]): string {
  return items.map((i) => JSON.stringify(i)).join('\n') + (items.length ? '\n' : '');
}

export async function readInboxFile(file: string): Promise<InboxItem[]> {
  try {
    if (!existsSync(file)) return [];
    return parseInbox(await readFile(file, 'utf8'));
  } catch {
    return [];
  }
}

export async function writeInboxFile(file: string, items: readonly InboxItem[]): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now().toString(36)}.tmp`;
  await writeFile(tmp, formatInbox(items), 'utf8');
  await rename(tmp, file);
}
