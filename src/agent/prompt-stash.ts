/**
 * Prompt Stash（OpenCode `packages/tui/src/prompt/stash.tsx` 对等）：
 * JSONL 持久化消息暂存（默认 `~/.config/omni/prompt-stash.jsonl`，或 XDG_CONFIG_HOME），
 * 最多保留 50 条（超出丢最旧）；读取兼容 OpenCode 的 `{ prompt: { text }, timestamp }`
 * 结构并扩展 `id` / `source` 字段。所有写操作在进程内串行队列执行，每次读写磁盘
 * 以支持多端（Web/TUI/多窗口）共享同一 stash。
 */
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

export const MAX_PROMPT_STASH_ENTRIES = 50;

export interface PromptStashEntry {
  id: string;
  text: string;
  timestamp: number;
  source?: string;
}

export function promptStashPath(configHome = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config')): string {
  return path.join(configHome, 'omni', 'prompt-stash.jsonl');
}

export function parsePromptStash(raw: string): PromptStashEntry[] {
  const out: PromptStashEntry[] = [];
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    try {
      const value = JSON.parse(line) as Record<string, unknown>;
      if (!value || typeof value !== 'object') continue;
      const prompt = value.prompt as Record<string, unknown> | undefined;
      const text = typeof value.text === 'string'
        ? value.text
        : prompt && typeof prompt.text === 'string'
          ? prompt.text
          : '';
      if (!text) continue;
      const timestamp = typeof value.timestamp === 'number' && Number.isFinite(value.timestamp) ? value.timestamp : Date.now();
      const id = typeof value.id === 'string' && value.id ? value.id : `st-${timestamp.toString(36)}-${out.length}`;
      const source = typeof value.source === 'string' && value.source ? value.source : undefined;
      out.push({ id, text, timestamp, ...(source ? { source } : {}) });
    } catch {
      // 损坏行忽略
    }
  }
  return out.slice(-MAX_PROMPT_STASH_ENTRIES);
}

export function formatPromptStash(entries: readonly PromptStashEntry[]): string {
  return entries.slice(-MAX_PROMPT_STASH_ENTRIES).map((e) => JSON.stringify(e)).join('\n') + (entries.length ? '\n' : '');
}

export async function readPromptStash(file = promptStashPath()): Promise<PromptStashEntry[]> {
  try {
    if (!existsSync(file)) return [];
    return parsePromptStash(await readFile(file, 'utf8'));
  } catch {
    return [];
  }
}

async function writePromptStash(file: string, entries: PromptStashEntry[]): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now().toString(36)}.tmp`;
  await writeFile(tmp, formatPromptStash(entries), 'utf8');
  await (await import('node:fs/promises')).rename(tmp, file);
}

let queue: Promise<unknown> = Promise.resolve();
function serialize<T>(run: () => Promise<T>): Promise<T> {
  const task = queue.then(run, run);
  queue = task.catch(() => {});
  return task;
}

/** 追加一条 Stash（返回最新完整列表，旧→新） */
export function pushPromptStash(
  text: string,
  opts: { source?: string; file?: string } = {}
): Promise<{ entry: PromptStashEntry; entries: PromptStashEntry[]; trimmed: boolean }> {
  const file = opts.file ?? promptStashPath();
  return serialize(async () => {
    const before = await readPromptStash(file);
    const entry: PromptStashEntry = {
      id: `st-${randomUUID().slice(0, 8)}`,
      text,
      timestamp: Date.now(),
      ...(opts.source ? { source: opts.source } : {}),
    };
    const all = [...before, entry];
    const trimmed = all.length > MAX_PROMPT_STASH_ENTRIES;
    const entries = all.slice(-MAX_PROMPT_STASH_ENTRIES);
    await writePromptStash(file, entries);
    return { entry, entries, trimmed };
  });
}

/** 取出最新一条（pop；空返回 null） */
export function popPromptStash(file = promptStashPath()): Promise<{ entry: PromptStashEntry | null; entries: PromptStashEntry[] }> {
  return serialize(async () => {
    const entries = await readPromptStash(file);
    const entry = entries.pop() ?? null;
    if (entry) await writePromptStash(file, entries);
    return { entry, entries };
  });
}

/** 按 id 删除（多端同步：文件不存在该 id 返回 null） */
export function removePromptStash(id: string, file = promptStashPath()): Promise<{ entry: PromptStashEntry | null; entries: PromptStashEntry[] }> {
  return serialize(async () => {
    const entries = await readPromptStash(file);
    const idx = entries.findIndex((e) => e.id === id);
    if (idx < 0) return { entry: null, entries };
    const [entry] = entries.splice(idx, 1);
    await writePromptStash(file, entries);
    return { entry: entry ?? null, entries };
  });
}
