/**
 * Anthropic Messages API（DeepSeek 兼容扩展模式）协议适配。
 *
 * DeepSeek chat-demo 源码（services/api/client.ts · types.ts · parseEvent.ts 与
 * services/chat/reply.ts · view.ts）通过 POST /anthropic/v1/messages 消费扩展模式：
 * 声明 `deepseek_web_search` / `deepseek_read_url` 服务端工具（或 safety_check=high）
 * 后，流内原子下发 `server_tool_use` + `web_search_tool_result` / `web_fetch_tool_result`
 * 内容块（搜索 / 深度搜索 / 图搜 / 打开网页 / 页内查找 / 阅读链接），正文文本块携带
 * `citations_delta` 引用。本模块只做无状态转换层：
 *
 * · Chat 历史（loop 的 ChatCompletionMessageParam[]）→ Anthropic messages（system / user /
 *   assistant[tool_use + 可回传的 read_link 服务端块] / tool → user[tool_result]）；
 *   历史 read_link 调用与带 signature 的结果原样回传（省略历史思考与搜索结果，对齐上游）。
 * · 请求参数：thinking.enabled/disabled、tools（客户端函数工具 + 服务端工具）、
 *   safety_check.level=high（扩展模式）、max_tokens、命名 variant 的 body/headers 叠加。
 * · SSE 流解析：完整消费 message_start / content_block_start·delta·stop / message_delta /
 *   message_stop / ping / error / [DONE]；错误帧与无 message_stop 的断流按协议报错。
 * · 服务端工具块桥接为 Omni 工具事件（loop 通过 onToolStep/onToolResult 广播到
 *   Web/TUI/console/mini）：search/deep_search/image_search/deep_image_search → 搜索类；
 *   open_page → web_open；find_in_page → web_find；read_link → web_read_link。
 */
import type { ChatCompletionMessageParam } from 'openai/resources/chat/completions';
import type { ToolSource } from '../output/types.js';
import { resolveHeaderPlaceholders } from '../client.js';
import type { ToolCallAccum } from './messages.js';

/* ------------------------------------------------------------------ */
/* 协议类型（只取消费/回传所需字段）                                    */
/* ------------------------------------------------------------------ */

export type AnthropicServerToolKind = 'search' | 'deep_search' | 'read_link' | 'image_search' | 'deep_image_search';

export interface AnthropicServerToolInput {
  action?: 'search' | 'open_page' | 'find_in_page' | 'read_link' | string;
  query?: string;
  queries?: string[];
  url?: string;
  pattern?: string;
  [k: string]: unknown;
}

export interface AnthropicServerToolUseBlock {
  type: 'server_tool_use';
  id: string;
  name: string;
  input: AnthropicServerToolInput;
  kind?: AnthropicServerToolKind | string;
  caller?: { type?: string };
}

export interface AnthropicWebSearchResult {
  type: 'web_search_result';
  title?: string | null;
  url: string;
  snippet?: string | null;
  site_icon?: string | null;
  site_name?: string | null;
  page_age?: string | null;
  image_url?: string;
  encrypted_content?: string;
}

export interface AnthropicWebSearchResultError {
  type: 'web_search_tool_result_error';
  error_code?: string;
}

export interface AnthropicWebSearchToolResultBlock {
  type: 'web_search_tool_result';
  tool_use_id: string;
  content: Array<AnthropicWebSearchResult | AnthropicWebSearchResultError>;
  kind?: AnthropicServerToolKind | string;
}

export interface AnthropicWebFetchResult {
  type: 'web_fetch_result';
  url: string;
  content?: {
    type?: string;
    title?: string | null;
    source?: { type?: string; media_type?: string; data?: string };
  };
  published_at?: string | null;
}

export interface AnthropicWebFetchResultError {
  type: 'web_fetch_tool_result_error';
  error_code?: string;
}

export interface AnthropicWebFetchToolResultBlock {
  type: 'web_fetch_tool_result';
  tool_use_id: string;
  content: AnthropicWebFetchResult | AnthropicWebFetchResultError | { type?: string; [k: string]: unknown };
  kind?: AnthropicServerToolKind | string;
  signature?: string;
}

export type AnthropicServerToolResultBlock = AnthropicWebSearchToolResultBlock | AnthropicWebFetchToolResultBlock;
export type AnthropicServerToolBlock = AnthropicServerToolUseBlock | AnthropicServerToolResultBlock;

export interface AnthropicCitation {
  type?: string;
  url: string;
  title?: string | null;
  cited_text?: string;
  encrypted_index?: string;
}

export interface AnthropicUsageCounts {
  prompt: number;
  completion: number;
  total: number;
  cached: number;
}

/* ------------------------------------------------------------------ */
/* 请求构建                                                            */
/* ------------------------------------------------------------------ */

export interface AnthropicEndpoint {
  baseURL?: string;
  apiKey?: string;
  userAgent?: string;
  headers?: Record<string, string>;
  limit?: { output?: number };
  variants?: Record<string, { reasoningEffort?: string; body?: Record<string, unknown>; headers?: Record<string, string> }>;
  capabilities?: { tools?: boolean; reasoning?: boolean };
}

export interface AnthropicToolSchema {
  type: 'function';
  function: { name: string; description: string; parameters: unknown };
}

export interface AnthropicBuildOptions {
  /** 是否声明 DeepSeek 服务端联网工具（智能搜索开关；关闭则纯客户端工具模式） */
  serverTools?: boolean;
  /** 是否开启思考（thinking.type = enabled / disabled） */
  thinking?: boolean;
  activeVariant?: string;
  signal?: AbortSignal;
}

/**
 * 解析 Messages 端点：baseURL 可以是根地址（https://api.deepseek.com）、
 * /anthropic、/anthropic/v1 或已含完整 /messages 路径。
 */
export function resolveAnthropicMessagesUrl(baseURL: string | undefined): string {
  const raw = (baseURL ?? 'https://api.deepseek.com').trim().replace(/\/+$/, '');
  if (/\/messages$/.test(raw)) return raw;
  if (/\/anthropic\/v1$/.test(raw)) return `${raw}/messages`;
  if (/\/anthropic$/.test(raw)) return `${raw}/v1/messages`;
  if (/\/v\d+$/.test(raw)) {
    // 兼容把 OpenAI 风格 /v1 根地址配置给 Anthropic 协议：去掉末尾 /v1 后拼 /anthropic/v1/messages
    return `${raw.replace(/\/v\d+$/, '')}/anthropic/v1/messages`;
  }
  return `${raw}/anthropic/v1/messages`;
}

function deepMerge(base: Record<string, unknown>, patch: Record<string, unknown> | undefined): Record<string, unknown> {
  if (!patch) return base;
  for (const [k, v] of Object.entries(patch)) {
    const cur = base[k];
    if (v && typeof v === 'object' && !Array.isArray(v) && cur && typeof cur === 'object' && !Array.isArray(cur)) {
      deepMerge(cur as Record<string, unknown>, v as Record<string, unknown>);
    } else {
      base[k] = v;
    }
  }
  return base;
}

/** 单条 Chat 文本抽取（string 或分段数组里的 text 段；图片附件退化为占位说明） */
function chatTextOf(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const p of content) {
      const part = p as { type?: string; text?: string };
      if (part?.type === 'text' && typeof part.text === 'string') parts.push(part.text);
      else if (part?.type === 'image_url' || part?.type === 'input_image') parts.push('[图片附件]');
    }
    return parts.join('\n');
  }
  return '';
}

/** Chat 历史 → Anthropic messages（system 单独返回；tool 结果并入 user[tool_result]） */
export function chatMessagesToAnthropic(
  messages: ChatCompletionMessageParam[]
): { system: string; messages: Array<{ role: 'user' | 'assistant'; content: unknown }> } {
  const systemParts: string[] = [];
  const out: Array<{ role: 'user' | 'assistant'; content: unknown }> = [];
  for (const m of messages) {
    const role = (m as { role?: string }).role;
    if (role === 'system' || role === 'developer') {
      const text = chatTextOf((m as { content?: unknown }).content);
      if (text) systemParts.push(text);
      continue;
    }
    if (role === 'user') {
      const text = chatTextOf((m as { content?: unknown }).content);
      if (!text) continue;
      out.push({ role: 'user', content: text });
      continue;
    }
    if (role === 'assistant') {
      const a = m as {
        content?: unknown;
        tool_calls?: Array<{ id: string; function: { name: string; arguments: string } }>;
        serverTools?: AnthropicServerToolBlock[];
      };
      const blocks: Array<Record<string, unknown>> = [];
      // 正文中的 [citation:N] 是展示角标，回传模型前剥离（对齐 DeepSeek reply.ts 文本块不含角标）
      const text = chatTextOf(a.content).replace(/\[citation:\d+\]/g, '');
      if (text) blocks.push({ type: 'text', text });
      for (const tc of a.tool_calls ?? []) {
        let input: unknown = {};
        try {
          input = JSON.parse(tc.function.arguments || '{}');
        } catch {
          input = {};
        }
        blocks.push({ type: 'tool_use', id: tc.id, name: tc.function.name, input: input && typeof input === 'object' ? input : {} });
      }
      // 历史回传服务端块：仅 kind=read_link 的调用与带有效 signature 的成功结果原样回传
      //（对齐 chat-demo reply.ts toAssistantParam：搜索结果/思考不回传；缺签名丢弃调用与结果）。
      const serverBlocks = Array.isArray(a.serverTools) ? a.serverTools : [];
      const unsignedReadLinks = new Set(
        serverBlocks.flatMap((b) => {
          if (
            b.type === 'web_fetch_tool_result' &&
            b.kind === 'read_link' &&
            (b.content as AnthropicWebFetchResult | undefined)?.type === 'web_fetch_result' &&
            !b.signature?.trim()
          ) {
            return [b.tool_use_id];
          }
          return [];
        })
      );
      for (const b of serverBlocks) {
        if (b.type === 'server_tool_use' && b.kind === 'read_link' && !unsignedReadLinks.has(b.id)) {
          blocks.push({
            type: 'server_tool_use',
            id: b.id,
            name: b.name,
            input: b.input ?? {},
            kind: b.kind,
          });
        } else if (
          b.type === 'web_fetch_tool_result' &&
          b.kind === 'read_link' &&
          !unsignedReadLinks.has(b.tool_use_id)
        ) {
          blocks.push({
            type: 'web_fetch_tool_result',
            tool_use_id: b.tool_use_id,
            content: b.content,
            kind: b.kind,
            ...(b.signature !== undefined ? { signature: b.signature } : {}),
          });
        }
      }
      if (blocks.length > 0) out.push({ role: 'assistant', content: blocks });
      continue;
    }
    if (role === 'tool') {
      const t = m as { tool_call_id?: string; content?: unknown };
      const block = { type: 'tool_result', tool_use_id: t.tool_call_id ?? '', content: chatTextOf(t.content) };
      // 连续 tool 结果并入同一条 user 消息（Anthropic 要求 tool_result 在 user 消息内紧跟 tool_use）
      const prev = out[out.length - 1];
      if (prev && prev.role === 'user' && Array.isArray(prev.content) && prev.content.every((x) => (x as { type?: string })?.type === 'tool_result')) {
        (prev.content as Array<Record<string, unknown>>).push(block);
      } else {
        out.push({ role: 'user', content: [block] });
      }
      continue;
    }
    const fallback = chatTextOf((m as { content?: unknown }).content);
    if (fallback) out.push({ role: 'user', content: fallback });
  }
  return { system: systemParts.join('\n\n'), messages: out };
}

/** 函数工具 schema → Anthropic tool 定义（`{name,description,input_schema}`） */
function toAnthropicClientTools(
  schemas: AnthropicToolSchema[]
): Array<{ name: string; description: string; input_schema: unknown }> {
  return schemas.map((t) => ({
    name: t.function.name,
    description: t.function.description,
    input_schema: t.function.parameters,
  }));
}

/** 组装 Anthropic Messages 请求（URL + 请求头 + body） */
export function buildAnthropicRequest(
  endpoint: AnthropicEndpoint | undefined,
  model: string,
  messages: ChatCompletionMessageParam[],
  toolSchemas: AnthropicToolSchema[],
  opts: AnthropicBuildOptions = {}
): { url: string; headers: Record<string, string>; body: Record<string, unknown> } {
  const { system, messages: converted } = chatMessagesToAnthropic(messages);
  const canTools = endpoint?.capabilities?.tools !== false;
  const tools: Array<Record<string, unknown>> = [];
  if (canTools && (opts.serverTools ?? true)) {
    // DeepSeek 扩展模式：声明服务端联网能力，safety_check.level=high 启用扩展模式
    tools.push({ type: 'deepseek_web_search', name: 'deepseek_web_search' });
    tools.push({ type: 'deepseek_read_url', name: 'deepseek_read_url' });
  }
  if (canTools) {
    for (const t of toAnthropicClientTools(toolSchemas)) tools.push({ ...t });
  }
  const thinking = opts.thinking ?? true;
  const variant = opts.activeVariant ? endpoint?.variants?.[opts.activeVariant] : undefined;
  const maxTokens = Math.max(1, Math.floor(endpoint?.limit?.output ?? 8192));
  const body: Record<string, unknown> = {
    model,
    ...(system ? { system } : {}),
    messages: converted,
    thinking: { type: thinking ? 'enabled' : 'disabled' },
    max_tokens: maxTokens,
    stream: true,
  };
  if (tools.length > 0) {
    body.tools = tools;
    if (tools.some((t) => typeof t.type === 'string' && String(t.type).startsWith('deepseek_'))) {
      body.safety_check = { level: 'high' };
    }
  }
  deepMerge(body, variant?.body);
  const url = resolveAnthropicMessagesUrl(endpoint?.baseURL);
  const rawHeaders: Record<string, string> = {
    'content-type': 'application/json',
    accept: 'text/event-stream',
    ...(endpoint?.userAgent ? { 'user-agent': endpoint.userAgent } : {}),
    ...(endpoint?.headers ?? {}),
    ...(variant?.headers ?? {}),
  };
  if (endpoint?.apiKey) rawHeaders['x-api-key'] = endpoint.apiKey;
  // 复用 {sessionId}/{session} 占位符解析（请求头在发出前解析）
  const headers = resolveHeaderPlaceholders(rawHeaders) ?? rawHeaders;
  return { url, headers, body };
}

/** 发起流式 Messages 请求（非 2xx 解析错误体并带 status 抛出；非 SSE 响应按协议错误） */
export async function startAnthropicStream(
  built: { url: string; headers: Record<string, string>; body: Record<string, unknown> },
  signal?: AbortSignal
): Promise<Response> {
  let response: Response;
  try {
    response = await fetch(built.url, {
      method: 'POST',
      headers: built.headers,
      body: JSON.stringify(built.body),
      signal,
    });
  } catch (err) {
    if ((err as { name?: string })?.name === 'AbortError') throw err;
    const wrapped = new Error(err instanceof Error ? err.message : String(err)) as Error & { code?: string };
    wrapped.code = 'network';
    throw wrapped;
  }
  if (!response.ok) {
    const text = await response.text().catch(() => '');
    let message = text || `Anthropic Messages 请求失败（HTTP ${response.status}）`;
    try {
      const parsed = JSON.parse(text) as { error?: { message?: string }; message?: string };
      if (typeof parsed?.error?.message === 'string' && parsed.error.message) message = parsed.error.message;
      else if (typeof parsed?.message === 'string' && parsed.message) message = parsed.message;
    } catch {
      /* 保留原文 */
    }
    const err = new Error(message) as Error & { status?: number };
    err.status = response.status;
    throw err;
  }
  const contentType = response.headers.get('content-type') ?? '';
  if (!response.body || !contentType.includes('text/event-stream')) {
    const text = await response.text().catch(() => '');
    const err = new Error(`Anthropic Messages 响应不是 SSE 流（content-type: ${contentType || '缺失'}${text ? `）：${text.slice(0, 200)}` : '）'}`);
    (err as Error & { status?: number }).status = response.status;
    throw err;
  }
  return response;
}

/* ------------------------------------------------------------------ */
/* SSE 流消费                                                          */
/* ------------------------------------------------------------------ */

export interface AnthropicStreamCallbacks {
  onThinking(text: string): void;
  onText(text: string): void;
  onToolCallDelta?(partialJson: string): void;
  onServerToolUse?(block: AnthropicServerToolUseBlock): void;
  onServerToolResult?(block: AnthropicServerToolResultBlock): void;
  onCitation?(citation: AnthropicCitation): void;
  onUsage?(usage: AnthropicUsageCounts): void;
}

export interface AnthropicStreamResult {
  content: string;
  reasoning: string;
  toolCalls: Map<number, ToolCallAccum>;
  serverBlocks: AnthropicServerToolBlock[];
  citations: AnthropicCitation[];
  usage: AnthropicUsageCounts | null;
  stopReason?: string;
  title?: string;
  messageId?: string;
}

interface SseFrame {
  event?: string;
  data: string;
}

/** 逐帧读取 SSE（处理跨 chunk 多字节字符/CRLF/多行 data/注释/事件边界） */
async function* readSseFrames(
  body: ReadableStream<Uint8Array>,
  signal?: AbortSignal
): AsyncGenerator<SseFrame> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  let eventName: string | undefined;
  let dataLines: string[] = [];
  const flushFrame = (): SseFrame | null => {
    if (dataLines.length === 0) {
      eventName = undefined;
      return null;
    }
    const frame: SseFrame = { ...(eventName ? { event: eventName } : {}), data: dataLines.join('\n') };
    eventName = undefined;
    dataLines = [];
    return frame;
  };
  try {
    for (;;) {
      if (signal?.aborted) {
        const e = new Error('The operation was aborted');
        e.name = 'AbortError';
        throw e;
      }
      const { value, done } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      let idx: number;
      while ((idx = buf.indexOf('\n')) >= 0) {
        let line = buf.slice(0, idx);
        buf = buf.slice(idx + 1);
        if (line.endsWith('\r')) line = line.slice(0, -1);
        if (line === '') {
          const frame = flushFrame();
          if (frame) yield frame;
          continue;
        }
        if (line.startsWith(':')) continue; // 注释/保活
        const colon = line.indexOf(':');
        const field = colon >= 0 ? line.slice(0, colon) : line;
        let valueStr = colon >= 0 ? line.slice(colon + 1) : '';
        if (valueStr.startsWith(' ')) valueStr = valueStr.slice(1);
        if (field === 'event') eventName = valueStr;
        else if (field === 'data') dataLines.push(valueStr);
      }
    }
    buf += decoder.decode();
    if (buf) {
      const line = buf.endsWith('\r') ? buf.slice(0, -1) : buf;
      if (line && !line.startsWith(':')) {
        const colon = line.indexOf(':');
        const field = colon >= 0 ? line.slice(0, colon) : line;
        let valueStr = colon >= 0 ? line.slice(colon + 1) : '';
        if (valueStr.startsWith(' ')) valueStr = valueStr.slice(1);
        if (field === 'event') eventName = valueStr;
        else if (field === 'data') dataLines.push(valueStr);
      }
    }
    const last = flushFrame();
    if (last) yield last;
  } finally {
    try {
      await reader.cancel();
    } catch {
      /* 已关闭 */
    }
  }
}

function usageFromAnthropic(raw: Record<string, unknown> | undefined, prev?: AnthropicUsageCounts | null): AnthropicUsageCounts | null {
  if (!raw) return prev ?? null;
  const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
  const input = num(raw.input_tokens);
  const cacheCreate = num(raw.cache_creation_input_tokens);
  const cacheRead = num(raw.cache_read_input_tokens);
  const output = num(raw.output_tokens);
  // message_start 的 output_tokens 为 0，message_delta 为全轮累计值；input 侧以 message_start 为准，
  // message_delta 若带 input tokens（部分兼容实现）则覆盖。
  const hasInput = input > 0 || cacheCreate > 0 || cacheRead > 0;
  const prompt = hasInput ? input + cacheCreate + cacheRead : (prev?.prompt ?? 0);
  const cached = hasInput ? cacheRead : (prev?.cached ?? 0);
  const completion = output > 0 ? output : (prev?.completion ?? 0);
  const total = prompt + completion;
  if (!prompt && !completion && !prev) return null;
  return { prompt, completion, total, cached };
}

interface AnthropicBlockState {
  kind: 'text' | 'thinking' | 'tool_use' | 'server';
  text?: string;
  thinking?: string;
  signature?: string;
  citations?: AnthropicCitation[];
  hold?: string;
  tool?: ToolCallAccum & { initialInput?: unknown; sawDelta?: boolean };
}

/**
 * 消费 Anthropic SSE 流并折叠为 Omni 循环需要的累积形态：
 * content / reasoning / toolCalls / serverBlocks / citations / usage / stopReason。
 * 服务端工具块在 content_block_start 即触发回调（原子下发完整 input）；结果块到达时
 * 触发 onServerToolResult。错误帧（含无名 error data 帧）抛错；缺少 message_stop 抛断流错。
 */
export async function consumeAnthropicStream(
  response: Response,
  callbacks: AnthropicStreamCallbacks,
  signal?: AbortSignal
): Promise<AnthropicStreamResult> {
  const result: AnthropicStreamResult = {
    content: '',
    reasoning: '',
    toolCalls: new Map(),
    serverBlocks: [],
    citations: [],
    usage: null,
  };
  const blocks = new Map<number, AnthropicBlockState>();
  let toolIndex = 0;
  let sawStop = false;
  // 来源登记（DeepSeek SourceRegistry 对等）：搜索结果/深搜抓取按出现顺序编号；引用 URL 去重编号
  const citationSources: string[] = [];
  const citationIndexByUrl = new Map<string, number>();
  const serverUseById = new Map<string, AnthropicServerToolUseBlock>();
  const registerCitationSource = (url: unknown, _title?: unknown): number | null => {
    if (!isWebUrl(url)) return null;
    const existing = citationIndexByUrl.get(url);
    if (existing !== undefined) return existing;
    citationSources.push(url);
    const index = citationSources.length;
    citationIndexByUrl.set(url, index);
    return index;
  };
  // 来源登记对齐 DeepSeek view.ts 的 prepass：按 server_tool_use 与结果块配对；
  // web_search_tool_result 登记全部 http(s) 结果；web_fetch_tool_result 仅在配对 use 的 kind=deep_search 时登记。
  const registerServerResultSources = (block: AnthropicServerToolResultBlock, useBlock?: AnthropicServerToolUseBlock): void => {
    if (block.type === 'web_search_tool_result') {
      for (const item of Array.isArray(block.content) ? block.content : []) {
        if (item?.type === 'web_search_result' && isWebUrl(item.url)) registerCitationSource(item.url, item.title);
      }
    } else if (block.type === 'web_fetch_tool_result') {
      const content = block.content as Partial<AnthropicWebFetchResult> & { type?: string };
      const kind = useBlock ? useBlock.kind : block.kind;
      if (content?.type === 'web_fetch_result' && kind === 'deep_search') registerCitationSource(content.url, content.content?.title);
    }
  };
  const markerForCitations = (citations: AnthropicCitation[] | undefined): string => {
    if (!citations || citations.length === 0) return '';
    const indexes = new Set<number>();
    for (const c of citations) {
      const idx = registerCitationSource(c.url, c.title);
      if (idx !== null) indexes.add(idx);
    }
    return [...indexes].map((i) => `[citation:${i}]`).join('');
  };
  /** 文本块流式输出（缓冲尾部空白，引用角标插在块尾空白之前——对齐 DeepSeek joinTextBlocks） */
  const emitTextBody = (state: AnthropicBlockState, raw: string, flushAll = false): void => {
    if (!raw) return;
    const combined = (state.hold ?? '') + raw;
    if (flushAll) {
      state.hold = '';
      if (combined) {
        result.content += combined;
        callbacks.onText(combined);
      }
      return;
    }
    const m = /(\s+)$/.exec(combined);
    const body = m ? combined.slice(0, m.index) : combined;
    state.hold = m ? m[1]! : '';
    if (body) {
      result.content += body;
      callbacks.onText(body);
    }
  };

  const finalizeTool = (state: AnthropicBlockState): void => {
    if (!state.tool) return;
    const t = state.tool;
    if (!t.sawDelta && t.initialInput && typeof t.initialInput === 'object' && Object.keys(t.initialInput as object).length > 0) {
      t.args = JSON.stringify(t.initialInput);
    }
    if (!t.args) t.args = '{}';
    const idx = (t as ToolCallAccum & { toolIndex?: number }).toolIndex ?? toolIndex++;
    result.toolCalls.set(idx, { id: t.id, name: t.name, args: t.args });
  };

  const body = response.body;
  if (!body) {
    const err = new Error('Anthropic Messages 响应缺少响应体');
    err.name = 'AnthropicStreamError';
    throw err;
  }

  for await (const frame of readSseFrames(body, signal)) {
    if (frame.data.trim() === '[DONE]') break;
    let payload: Record<string, unknown>;
    try {
      const parsed = JSON.parse(frame.data) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        if (frame.event === 'error') throw new Error(frame.data);
        continue;
      }
      payload = parsed as Record<string, unknown>;
    } catch (err) {
      if ((err as Error)?.message === frame.data) throw err;
      if (frame.event === 'error') throw new Error(frame.data);
      continue; // 无法解析的 data 帧按上游语义跳过
    }
    // 流中错误帧：{ error: { message } }（深搜/等待超时等）或 event=error
    const errBody = payload.error as { message?: string; type?: string } | string | undefined;
    if (errBody) {
      const msg = typeof errBody === 'string' ? errBody : errBody.message || 'Anthropic 流返回错误帧';
      const err = new Error(msg);
      err.name = 'AnthropicStreamError';
      throw err;
    }
    if (frame.event === 'error') {
      const err = new Error(frame.data);
      err.name = 'AnthropicStreamError';
      throw err;
    }
    const type = typeof payload.type === 'string' ? payload.type : frame.event;
    if (!type) continue;
    if (type === 'ping') continue;

    if (type === 'message_start') {
      const message = (payload.message ?? {}) as Record<string, unknown>;
      if (typeof message.id === 'string') result.messageId = message.id;
      const usage = usageFromAnthropic(message.usage as Record<string, unknown> | undefined, result.usage);
      if (usage) {
        result.usage = usage;
        callbacks.onUsage?.(usage);
      }
      continue;
    }
    if (type === 'content_block_start') {
      const index = typeof payload.index === 'number' ? payload.index : 0;
      const cb = (payload.content_block ?? {}) as Record<string, unknown>;
      const cbType = typeof cb.type === 'string' ? cb.type : '';
      if (cbType === 'text') {
        const text = typeof cb.text === 'string' ? cb.text : '';
        const citations = Array.isArray(cb.citations) ? (cb.citations as AnthropicCitation[]) : [];
        const state: AnthropicBlockState = { kind: 'text', text: '', citations, hold: '' };
        blocks.set(index, state);
        if (text) {
          state.text = text;
          emitTextBody(state, text);
        }
        continue;
      }
      if (cbType === 'thinking') {
        const th = typeof cb.thinking === 'string' ? cb.thinking : '';
        blocks.set(index, { kind: 'thinking', thinking: th, signature: typeof cb.signature === 'string' ? cb.signature : '' });
        if (th) {
          result.reasoning += th;
          callbacks.onThinking(th);
        }
        continue;
      }
      if (cbType === 'tool_use') {
        const id = typeof cb.id === 'string' ? cb.id : `toolu_${index}`;
        const name = typeof cb.name === 'string' ? cb.name : 'tool';
        const tool: ToolCallAccum & { initialInput?: unknown; sawDelta?: boolean; toolIndex?: number } = {
          id,
          name,
          args: '',
          initialInput: cb.input,
          sawDelta: false,
          toolIndex: toolIndex++,
        };
        blocks.set(index, { kind: 'tool_use', tool });
        continue;
      }
      if (cbType === 'server_tool_use' || cbType === 'web_search_tool_result' || cbType === 'web_fetch_tool_result') {
        const block = cb as unknown as AnthropicServerToolBlock;
        blocks.set(index, { kind: 'server' });
        result.serverBlocks.push(block);
        if (cbType === 'server_tool_use') {
          const use = block as AnthropicServerToolUseBlock;
          if (typeof use.id === 'string') serverUseById.set(use.id, use);
          callbacks.onServerToolUse?.(use);
        } else {
          const resultBlock = block as AnthropicServerToolResultBlock;
          registerServerResultSources(resultBlock, serverUseById.get(resultBlock.tool_use_id));
          callbacks.onServerToolResult?.(resultBlock);
        }
        continue;
      }
      // 未知块类型占位忽略
      continue;
    }
    if (type === 'content_block_delta') {
      const index = typeof payload.index === 'number' ? payload.index : 0;
      const state = blocks.get(index);
      if (!state) continue;
      const delta = (payload.delta ?? {}) as Record<string, unknown>;
      const dType = typeof delta.type === 'string' ? delta.type : '';
      if (state.kind === 'text') {
        if (dType === 'text_delta' && typeof delta.text === 'string') {
          state.text = (state.text ?? '') + delta.text;
          emitTextBody(state, delta.text);
        } else if (dType === 'citations_delta' && delta.citation && typeof delta.citation === 'object') {
          const citation = delta.citation as AnthropicCitation;
          state.citations ??= [];
          state.citations.push(citation);
          result.citations.push(citation);
          callbacks.onCitation?.(citation);
        }
        continue;
      }
      if (state.kind === 'thinking') {
        if (dType === 'thinking_delta' && typeof delta.thinking === 'string') {
          state.thinking = (state.thinking ?? '') + delta.thinking;
          result.reasoning += delta.thinking;
          callbacks.onThinking(delta.thinking);
        } else if (dType === 'signature_delta' && typeof delta.signature === 'string') {
          state.signature = (state.signature ?? '') + delta.signature;
        }
        continue;
      }
      if (state.kind === 'tool_use' && state.tool) {
        if (dType === 'input_json_delta' && typeof delta.partial_json === 'string') {
          state.tool.sawDelta = true;
          state.tool.args += delta.partial_json;
          callbacks.onToolCallDelta?.(delta.partial_json);
        }
        continue;
      }
      continue;
    }
    if (type === 'content_block_stop') {
      const index = typeof payload.index === 'number' ? payload.index : 0;
      const state = blocks.get(index);
      if (state?.kind === 'tool_use' && state.tool) finalizeTool(state);
      if (state?.kind === 'text') {
        // 引用角标插在本块尾部空白之前，再冲刷缓冲空白（对齐 DeepSeek view.ts joinTextBlocks）
        const marker = markerForCitations(state.citations);
        if (marker) {
          result.content += marker;
          callbacks.onText(marker);
        }
        if (state.hold) {
          result.content += state.hold;
          callbacks.onText(state.hold);
          state.hold = '';
        }
      }
      continue;
    }
    if (type === 'message_delta') {
      const delta = (payload.delta ?? {}) as Record<string, unknown>;
      if (typeof delta.stop_reason === 'string') result.stopReason = delta.stop_reason;
      if (typeof delta.title === 'string' && delta.title.trim()) result.title = delta.title.trim();
      const usage = usageFromAnthropic(payload.usage as Record<string, unknown> | undefined, result.usage);
      if (usage) {
        result.usage = usage;
        callbacks.onUsage?.(usage);
      }
      continue;
    }
    if (type === 'message_stop') {
      sawStop = true;
      break;
    }
  }

  // 异常流兜底：未收到 content_block_stop 的文本块冲刷缓冲空白
  for (const state of blocks.values()) {
    if (state.kind === 'text' && state.hold) {
      const marker = markerForCitations(state.citations);
      if (marker) {
        result.content += marker;
        callbacks.onText(marker);
      }
      result.content += state.hold;
      callbacks.onText(state.hold);
      state.hold = '';
    }
  }
  // 未收到 content_block_stop 的 tool_use（异常流兜底）也收集
  for (const state of blocks.values()) {
    if (state.kind === 'tool_use' && state.tool && !result.toolCalls.has((state.tool as ToolCallAccum & { toolIndex?: number }).toolIndex ?? -1)) {
      const has = [...result.toolCalls.values()].some((t) => t.id === state.tool!.id);
      if (!has) finalizeTool(state);
    }
  }

  if (!sawStop) {
    const err = new Error('Anthropic 流在 message_stop 之前结束（响应中断）');
    err.name = 'AnthropicStreamError';
    throw err;
  }
  return result;
}

/* ------------------------------------------------------------------ */
/* 服务端工具块 → Omni 工具事件桥接                                     */
/* ------------------------------------------------------------------ */

function hostnameOf(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch {
    return url;
  }
}

function isWebUrl(url: unknown): url is string {
  return typeof url === 'string' && /^https?:\/\//i.test(url);
}

export interface BridgedServerToolUse {
  name: string;
  args: Record<string, unknown>;
  argsPreview: string;
  action: string;
  kind: string;
}

/** 服务端工具调用块 → Omni tool.start 事件参数（Web/TUI/console 现成时间线渲染） */
export function mapServerToolUseToOmni(block: AnthropicServerToolUseBlock): BridgedServerToolUse {
  const input = block.input && typeof block.input === 'object' ? block.input : {};
  const kind = typeof block.kind === 'string' && block.kind ? block.kind : '';
  let action = typeof input.action === 'string' && input.action ? input.action : '';
  if (!action) {
    if (kind === 'read_link' || /read_url/i.test(block.name ?? '')) action = 'read_link';
    else action = 'search';
  }
  if (action === 'search') {
    const queries = Array.isArray(input.queries)
      ? input.queries.filter((q): q is string => typeof q === 'string' && !!q.trim())
      : typeof input.query === 'string' && input.query.trim()
        ? [input.query.trim()]
        : [];
    const searchKind = kind || 'search';
    const name =
      searchKind === 'deep_image_search'
        ? 'deep_image_search'
        : searchKind === 'image_search'
          ? 'image_search'
          : searchKind === 'deep_search'
            ? 'deep_search'
            : 'web_search';
    const args: Record<string, unknown> = {
      action: 'search',
      query: queries[0] ?? '',
      queries,
      kind: searchKind,
      ...(searchKind === 'deep_search' || searchKind === 'deep_image_search' ? { deep: true } : {}),
    };
    const argsPreview =
      queries.length > 0
        ? queries.join(' · ')
        : searchKind === 'image_search' || searchKind === 'deep_image_search'
          ? '图像搜索'
          : '搜索';
    return { name, args, argsPreview, action, kind: searchKind };
  }
  if (action === 'open_page') {
    const url = typeof input.url === 'string' ? input.url : '';
    const pageKind = kind || 'open_page';
    // args.kind 透传给 Web 时间线：deep_search 抓取结果需登记引用来源（对齐 SourceRegistry prepass）
    return { name: 'web_open', args: { action: 'open_page', url, kind: pageKind }, argsPreview: url, action, kind: pageKind };
  }
  if (action === 'find_in_page') {
    const url = typeof input.url === 'string' ? input.url : '';
    const pattern = typeof input.pattern === 'string' ? input.pattern : '';
    return {
      name: 'web_find',
      args: { action: 'find_in_page', url, pattern, kind: kind || 'find_in_page' },
      argsPreview: url ? `${pattern} @ ${url}` : pattern,
      action,
      kind: kind || 'find_in_page',
    };
  }
  // read_link
  const url = typeof input.url === 'string' ? input.url : '';
  return { name: 'web_read_link', args: { action: 'read_link', url, kind: kind || 'read_link' }, argsPreview: url, action: 'read_link', kind: kind || 'read_link' };
}

export interface BridgedServerToolResult {
  ok: boolean;
  error?: string;
  chars: number;
  preview: string[];
  sources?: ToolSource[];
}

function fetchErrorMessage(code: unknown): string {
  if (code === 'url_not_accessible') return '抓取失败（url_not_accessible）';
  if (code === 'url_not_allowed') return '被拦截（url_not_allowed）';
  if (code === 'unavailable') return '服务异常或未完成（unavailable）';
  return `抓取失败${typeof code === 'string' && code ? `（${code}）` : ''}`;
}

/** 服务端工具结果块 → Omni tool.result 事件参数（ok/chars/preview/detail.sources） */
export function mapServerToolResultToOmni(
  block: AnthropicServerToolResultBlock,
  useBlock?: AnthropicServerToolUseBlock
): BridgedServerToolResult {
  if (block.type === 'web_search_tool_result') {
    const items = Array.isArray(block.content) ? block.content : [];
    const errorItem = items.find((it) => it?.type === 'web_search_tool_result_error') as AnthropicWebSearchResultError | undefined;
    const sources: ToolSource[] = [];
    for (const it of items) {
      if (it?.type !== 'web_search_result') continue;
      if (!isWebUrl(it.url)) continue;
      const title = typeof it.title === 'string' && it.title.trim() ? it.title.trim() : hostnameOf(it.url);
      const snippet = typeof it.snippet === 'string' && it.snippet.trim() ? it.snippet.trim().slice(0, 240) : undefined;
      sources.push({ title, url: it.url, ...(snippet ? { snippet } : {}) });
    }
    const preview: string[] = [];
    sources.forEach((s, i) => {
      preview.push(`${i + 1}. ${s.title}`);
      preview.push(s.url);
      if (s.snippet) preview.push(s.snippet);
    });
    if (errorItem) {
      const msg = `搜索暂不可用（${errorItem.error_code ?? 'unavailable'}）`;
      return { ok: false, error: msg, chars: msg.length, preview: [msg] };
    }
    const text = preview.join('\n');
    return { ok: true, chars: text.length, preview: preview.slice(0, 8), ...(sources.length ? { sources } : {}) };
  }
  // web_fetch_tool_result
  const content = block.content as Partial<AnthropicWebFetchResult> & Partial<AnthropicWebFetchResultError>;
  if (content?.type === 'web_fetch_result') {
    const url = typeof content.url === 'string' ? content.url : '';
    const title = typeof content.content?.title === 'string' && content.content.title.trim() ? content.content.title.trim() : isWebUrl(url) ? hostnameOf(url) : url;
    const data = typeof content.content?.source?.data === 'string' ? content.content.source.data : '';
    const firstLine = data.split('\n').map((l) => l.trim()).find(Boolean) ?? '';
    const sources: ToolSource[] = isWebUrl(url)
      ? [{ title: title || hostnameOf(url), url, ...(firstLine ? { snippet: firstLine.slice(0, 180) } : {}) }]
      : [];
    const preview = [title, url, ...(firstLine ? [firstLine.slice(0, 180)] : [])].filter(Boolean);
    const chars = data.length || preview.join('\n').length;
    return { ok: true, chars, preview, ...(sources.length ? { sources } : {}) };
  }
  const msg = fetchErrorMessage(content?.error_code);
  const kind = block.kind ?? useBlock?.kind;
  const label = kind === 'read_link' ? `阅读链接失败：${msg}` : msg;
  return { ok: false, error: label, chars: label.length, preview: [label] };
}

/** 测试/调试辅助：格式化服务端搜索结果（历史回放与预览同口径） */
export function formatSearchResultText(block: AnthropicWebSearchToolResultBlock): string {
  const mapped = mapServerToolResultToOmni(block);
  return mapped.preview.join('\n');
}
