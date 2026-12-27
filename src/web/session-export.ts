/**
 * Web 会话导出 / fork 提示词提取（OpenCode dialog-export-options / dialog-fork 对等）。
 *
 * 纯函数，供 server.ts 路由与单测共用：
 *   · userPromptTextOf：用户消息 content（字符串/多模态数组）提取正文，去掉附件占位
 *   · exportMarkdownOf：Markdown 导出（thinking/tools 开关）
 *   · exportJsonOf：JSON 导出（thinking/tools 开关 + sanitize 去除思考/工具/元数据）
 */
import type { ChatCompletionContentPart, ChatCompletionMessageParam } from 'openai/resources/chat/completions';
import { isPersistable } from '../agent/session.js';

export interface ExportOptions {
  thinking?: boolean;
  tools?: boolean;
  sanitize?: boolean;
}

export interface ExportMeta {
  id: string;
  title: string;
  model: string;
  created: number;
  updated: number;
  project: string;
}

/** 用户消息 content 提取纯文本（去掉附件占位；数组仅取文本片段） */
export function userPromptTextOf(content: ChatCompletionMessageParam['content']): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const texts: string[] = [];
  for (const part of content as ChatCompletionContentPart[]) {
    if (part.type !== 'text' || typeof part.text !== 'string') continue;
    if (/^【附件：/.test(part.text) || /^\[附件：/.test(part.text)) continue;
    texts.push(part.text);
  }
  return texts.join('\n');
}

function contentTextOf(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((p) => {
      if (!p || typeof p !== 'object') return '';
      const part = p as { type?: string; text?: string; image_url?: { url?: string } };
      if (part.type === 'text' && typeof part.text === 'string') return part.text;
      if (part.type === 'image_url') return '[图片]';
      return '';
    })
    .filter(Boolean)
    .join('\n');
}

/** 会话消息 → Markdown（/export 与下载端点共用；脚手架 system 不导出） */
export function exportMarkdownOf(
  messages: ChatCompletionMessageParam[],
  title: string,
  opts: Pick<ExportOptions, 'thinking' | 'tools'> = {}
): string {
  const includeThinking = opts.thinking !== false;
  const includeTools = opts.tools !== false;
  const lines: string[] = [`# ${title}`, '', `> 导出自 Omni Web · ${new Date().toLocaleString('zh-CN')}`, ''];
  for (const m of messages.filter(isPersistable)) {
    if (m.role === 'tool') {
      if (!includeTools) continue;
      const content = contentTextOf(m.content);
      lines.push('### 🔧 工具结果', '', content, '');
      continue;
    }
    if (m.role === 'system') continue;
    const who = m.role === 'user' ? '👤 用户' : '🤖 助手';
    lines.push(`### ${who}`, '');
    const ext = m as unknown as {
      reasoning?: string;
      reasoningMs?: number;
      tool_calls?: Array<{ function?: { name?: string; arguments?: string } }>;
    };
    if (includeThinking && m.role === 'assistant' && typeof ext.reasoning === 'string' && ext.reasoning) {
      const secs =
        typeof ext.reasoningMs === 'number' && ext.reasoningMs > 0
          ? `（${Math.max(1, Math.round(ext.reasoningMs / 1000))} 秒）`
          : '';
      lines.push(`> 💭 思考${secs}`, '', ...ext.reasoning.split('\n').map((l) => `> ${l}`), '');
    }
    if (includeTools && m.role === 'assistant' && Array.isArray(ext.tool_calls)) {
      for (const tc of ext.tool_calls) {
        const name = tc.function?.name ?? 'tool';
        const args = tc.function?.arguments ?? '';
        lines.push(`**工具调用** \`${name}\`：`, '```json', args, '```', '');
      }
    }
    const content = contentTextOf(m.content);
    if (content) lines.push(content, '');
  }
  return lines.join('\n');
}

/** 会话消息 → JSON（OpenCode dialog-export-options JSON 格式；sanitize 去除思考/工具/元数据） */
export function exportJsonOf(
  messages: ChatCompletionMessageParam[],
  meta: ExportMeta,
  opts: ExportOptions
): string {
  const includeThinking = opts.thinking !== false && opts.sanitize !== true;
  const includeTools = opts.tools !== false && opts.sanitize !== true;
  const outMessages: Array<Record<string, unknown>> = [];
  for (const m of messages.filter(isPersistable)) {
    if (m.role === 'system') continue;
    if (m.role === 'tool' && !includeTools) continue;
    const record: Record<string, unknown> = { role: m.role, content: m.content };
    const ext = m as unknown as Record<string, unknown>;
    if (m.role === 'tool') record.tool_call_id = ext.tool_call_id;
    if (opts.sanitize !== true) {
      if (m.role === 'assistant' && includeThinking && typeof ext.reasoning === 'string') {
        record.reasoning = ext.reasoning;
        if (typeof ext.reasoningMs === 'number') record.reasoningMs = ext.reasoningMs;
      }
      if (m.role === 'assistant' && includeTools && ext.tool_calls) record.tool_calls = ext.tool_calls;
      for (const k of ['usage', 'model', 'durMs', 'genMs', 'firstTokenMs']) {
        if (ext[k] !== undefined) record[k] = ext[k];
      }
    }
    outMessages.push(record);
  }
  return JSON.stringify(
    {
      format: 'omni-session',
      version: 1,
      exportedAt: new Date().toISOString(),
      session: meta,
      options: { thinking: includeThinking, tools: includeTools, sanitize: opts.sanitize === true },
      messages: outMessages,
    },
    null,
    2
  );
}

export type ExportFormat = 'markdown' | 'json';
export type ExportLocation = 'project' | 'temp';

/** 单入口：按选项生成导出文本（server 路由与复制/保存共用） */
export function buildSessionExport(
  messages: ChatCompletionMessageParam[],
  meta: ExportMeta,
  format: ExportFormat,
  opts: ExportOptions
): string {
  return format === 'json'
    ? exportJsonOf(messages, meta, opts)
    : exportMarkdownOf(messages, meta.title, opts);
}
