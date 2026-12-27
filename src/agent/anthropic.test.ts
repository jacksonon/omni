import test from 'node:test';
import assert from 'node:assert/strict';
import type { ChatCompletionMessageParam } from 'openai/resources/chat/completions';
import {
  buildAnthropicRequest,
  consumeAnthropicStream,
  mapServerToolResultToOmni,
  mapServerToolUseToOmni,
  resolveAnthropicMessagesUrl,
  startAnthropicStream,
  type AnthropicServerToolBlock,
  type AnthropicServerToolUseBlock,
  type AnthropicWebFetchToolResultBlock,
  type AnthropicWebSearchToolResultBlock,
} from './anthropic.js';
import { stripNonStandardFields } from './messages.js';

const enc = new TextEncoder();

function sseStream(raw: string, chunkSize = 7): ReadableStream<Uint8Array> {
  const bytes = enc.encode(raw);
  let offset = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (offset >= bytes.length) {
        controller.close();
        return;
      }
      controller.enqueue(bytes.slice(offset, offset + chunkSize));
      offset += chunkSize;
    },
  });
}

function sseResponse(raw: string, chunkSize = 7): Response {
  return new Response(sseStream(raw, chunkSize), {
    status: 200,
    headers: { 'content-type': 'text/event-stream; charset=utf-8' },
  });
}

function frame(event: string, data: unknown): string {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

const toolSchemas = [
  {
    type: 'function' as const,
    function: {
      name: 'read_file',
      description: 'Read a file',
      parameters: { type: 'object', properties: { path: { type: 'string' } } },
    },
  },
];

test('resolveAnthropicMessagesUrl：根地址 / anthropic / anthropic/v1 / 完整路径 / OpenAI v1 根', () => {
  assert.equal(resolveAnthropicMessagesUrl(undefined), 'https://api.deepseek.com/anthropic/v1/messages');
  assert.equal(resolveAnthropicMessagesUrl('https://api.deepseek.com'), 'https://api.deepseek.com/anthropic/v1/messages');
  assert.equal(resolveAnthropicMessagesUrl('https://api.deepseek.com/'), 'https://api.deepseek.com/anthropic/v1/messages');
  assert.equal(resolveAnthropicMessagesUrl('https://api.deepseek.com/anthropic'), 'https://api.deepseek.com/anthropic/v1/messages');
  assert.equal(resolveAnthropicMessagesUrl('https://api.deepseek.com/anthropic/v1'), 'https://api.deepseek.com/anthropic/v1/messages');
  assert.equal(resolveAnthropicMessagesUrl('https://api.deepseek.com/anthropic/v1/messages'), 'https://api.deepseek.com/anthropic/v1/messages');
  assert.equal(resolveAnthropicMessagesUrl('http://127.0.0.1:8787/v1'), 'http://127.0.0.1:8787/anthropic/v1/messages');
});

test('buildAnthropicRequest：system 合并、客户端工具转换、扩展模式服务端工具 + safety_check、variant 叠加', () => {
  const messages: ChatCompletionMessageParam[] = [
    { role: 'system', content: '系统一' },
    { role: 'system', content: '系统二' },
    { role: 'user', content: '你好' },
    { role: 'assistant', content: '回答' },
    { role: 'user', content: '继续' },
  ];
  const built = buildAnthropicRequest(
    {
      baseURL: 'https://api.deepseek.com',
      apiKey: 'sk-test',
      headers: { 'x-custom': '1' },
      limit: { output: 2048 },
      variants: { fast: { body: { temperature: 0.2 }, headers: { 'x-variant': 'fast' } } },
    },
    'deepseek-v4-pro',
    messages,
    toolSchemas,
    { serverTools: true, thinking: true, activeVariant: 'fast' }
  );
  assert.equal(built.url, 'https://api.deepseek.com/anthropic/v1/messages');
  assert.equal(built.headers['x-api-key'], 'sk-test');
  assert.equal(built.headers['x-custom'], '1');
  assert.equal(built.headers['x-variant'], 'fast');
  assert.equal(built.headers['content-type'], 'application/json');
  assert.equal(built.headers.accept, 'text/event-stream');
  assert.equal(built.body.model, 'deepseek-v4-pro');
  assert.equal(built.body.system, '系统一\n\n系统二');
  assert.deepEqual(built.body.thinking, { type: 'enabled' });
  assert.deepEqual(built.body.safety_check, { level: 'high' });
  assert.equal(built.body.max_tokens, 2048);
  assert.equal(built.body.stream, true);
  assert.equal(built.body.temperature, 0.2);
  const tools = built.body.tools as Array<Record<string, unknown>>;
  assert.deepEqual(tools[0], { type: 'deepseek_web_search', name: 'deepseek_web_search' });
  assert.deepEqual(tools[1], { type: 'deepseek_read_url', name: 'deepseek_read_url' });
  assert.deepEqual(tools[2], { name: 'read_file', description: 'Read a file', input_schema: toolSchemas[0].function.parameters });
  assert.deepEqual((built.body.messages as unknown[]).length, 3);

  const noServer = buildAnthropicRequest(
    { baseURL: 'https://api.deepseek.com' },
    'deepseek-flash',
    [{ role: 'user', content: 'hi' }],
    toolSchemas,
    { serverTools: false, thinking: false }
  );
  assert.deepEqual(noServer.body.thinking, { type: 'disabled' });
  assert.equal(noServer.body.safety_check, undefined);
  assert.equal(noServer.headers['x-api-key'], undefined);
});

test('buildAnthropicRequest：tool 结果并入 user[tool_result]；历史仅回传带签名的 read_link 服务端块', () => {
  const serverTools: AnthropicServerToolBlock[] = [
    { type: 'server_tool_use', id: 'srvtoolu_s_1', name: 'deepseek_web_search', input: { action: 'search', queries: ['q'] }, kind: 'search' },
    {
      type: 'web_search_tool_result',
      tool_use_id: 'srvtoolu_s_1',
      content: [{ type: 'web_search_result', title: 'T', url: 'https://example.com', snippet: 's' }],
      kind: 'search',
    },
    { type: 'server_tool_use', id: 'srvtoolu_rl_2', name: 'deepseek_read_url', input: { action: 'read_link', url: 'https://example.com/a' }, kind: 'read_link' },
    {
      type: 'web_fetch_tool_result',
      tool_use_id: 'srvtoolu_rl_2',
      content: {
        type: 'web_fetch_result',
        url: 'https://example.com/a',
        content: { type: 'document', title: 'Page A', source: { type: 'text', media_type: 'text/plain', data: '正文' } },
      },
      kind: 'read_link',
      signature: 'sig-ok',
    },
    { type: 'server_tool_use', id: 'srvtoolu_rl_3', name: 'deepseek_read_url', input: { action: 'read_link', url: 'https://example.com/b' }, kind: 'read_link' },
    {
      type: 'web_fetch_tool_result',
      tool_use_id: 'srvtoolu_rl_3',
      content: {
        type: 'web_fetch_result',
        url: 'https://example.com/b',
        content: { type: 'document', title: 'Page B', source: { type: 'text', media_type: 'text/plain', data: 'x' } },
      },
      kind: 'read_link',
    },
  ];
  const messages = [
    { role: 'system', content: 'sys' },
    { role: 'user', content: '读两个链接' },
    {
      role: 'assistant',
      content: '好的',
      tool_calls: [
        { id: 'call_1', type: 'function', function: { name: 'read_file', arguments: '{"path":"a.ts"}' } },
        { id: 'call_2', type: 'function', function: { name: 'list_directory', arguments: '{}' } },
      ],
      serverTools,
    },
    { role: 'tool', tool_call_id: 'call_1', content: 'file-content' },
    { role: 'tool', tool_call_id: 'call_2', content: 'dir-list' },
    { role: 'user', content: '下一轮' },
  ] as unknown as ChatCompletionMessageParam[];

  // 非 Anthropic 协议剥离 serverTools；Anthropic 保留
  const stripped = stripNonStandardFields(messages) as unknown as Array<Record<string, unknown>>;
  assert.equal(stripped[2].serverTools, undefined);
  const preserved = stripNonStandardFields(messages, ['serverTools']) as unknown as Array<Record<string, unknown>>;
  assert.ok(Array.isArray(preserved[2].serverTools));
  assert.equal(preserved[2].reasoning, undefined);

  const built = buildAnthropicRequest({ baseURL: 'https://api.deepseek.com' }, 'deepseek-v4-pro', preserved as unknown as ChatCompletionMessageParam[], [], {});
  const msgs = built.body.messages as Array<{ role: string; content: unknown }>;
  assert.equal(msgs[0].role, 'user');
  assert.equal(msgs[0].content, '读两个链接');
  assert.equal(msgs[1].role, 'assistant');
  const assistantBlocks = msgs[1].content as Array<Record<string, unknown>>;
  assert.equal(assistantBlocks[0].type, 'text');
  assert.equal(assistantBlocks[1].type, 'tool_use');
  assert.deepEqual(assistantBlocks[1].input, { path: 'a.ts' });
  assert.equal(assistantBlocks[2].type, 'tool_use');
  // 仅带签名的 read_link（srvtoolu_rl_2）回传：搜索块、无签名 read_link 均省略
  const serverReplay = assistantBlocks.filter((b) => b.type === 'server_tool_use' || b.type === 'web_fetch_tool_result');
  assert.equal(serverReplay.length, 2);
  assert.equal(serverReplay[0].id, 'srvtoolu_rl_2');
  assert.equal(serverReplay[0].kind, 'read_link');
  assert.equal(serverReplay[1].type, 'web_fetch_tool_result');
  assert.equal(serverReplay[1].signature, 'sig-ok');
  assert.ok(!JSON.stringify(serverReplay).includes('srvtoolu_s_1'));
  assert.ok(!JSON.stringify(serverReplay).includes('srvtoolu_rl_3'));
  // 连续两条 tool 结果并入同一条 user 消息的 tool_result 数组
  assert.equal(msgs[2].role, 'user');
  const resultBlocks = msgs[2].content as Array<Record<string, unknown>>;
  assert.equal(resultBlocks.length, 2);
  assert.deepEqual(resultBlocks[0], { type: 'tool_result', tool_use_id: 'call_1', content: 'file-content' });
  assert.deepEqual(resultBlocks[1], { type: 'tool_result', tool_use_id: 'call_2', content: 'dir-list' });
  assert.equal(msgs[3].content, '下一轮');
});

test('服务端工具块桥接：search/deep_search/image_search/deep_image_search/open_page/find_in_page/read_link → Omni 工具事件', () => {
  const search: AnthropicServerToolUseBlock = {
    type: 'server_tool_use',
    id: 'srvtoolu_s_1',
    name: 'deepseek_web_search',
    input: { action: 'search', queries: ['omni', 'deepseek'] },
    kind: 'search',
  };
  const mapped = mapServerToolUseToOmni(search);
  assert.equal(mapped.name, 'web_search');
  assert.equal(mapped.argsPreview, 'omni · deepseek');
  assert.deepEqual(mapped.args, { action: 'search', query: 'omni', queries: ['omni', 'deepseek'], kind: 'search' });

  assert.equal(
    mapServerToolUseToOmni({ type: 'server_tool_use', id: 'x', name: 'deepseek_web_search', input: { action: 'search', queries: ['a'] }, kind: 'deep_search' }).name,
    'deep_search'
  );
  assert.equal(
    mapServerToolUseToOmni({ type: 'server_tool_use', id: 'x', name: 'deepseek_web_search', input: { action: 'search', queries: [] }, kind: 'image_search' }).argsPreview,
    '图像搜索'
  );
  assert.equal(
    mapServerToolUseToOmni({ type: 'server_tool_use', id: 'x', name: 'deepseek_web_search', input: { action: 'search', queries: [] }, kind: 'deep_image_search' }).name,
    'deep_image_search'
  );
  const open = mapServerToolUseToOmni({
    type: 'server_tool_use',
    id: 'x',
    name: 'deepseek_web_search',
    input: { action: 'open_page', url: 'https://example.com' },
    kind: 'open_page',
  });
  assert.equal(open.name, 'web_open');
  assert.equal(open.args.url, 'https://example.com');
  const find = mapServerToolUseToOmni({
    type: 'server_tool_use',
    id: 'x',
    name: 'deepseek_web_search',
    input: { action: 'find_in_page', url: 'https://example.com', pattern: 'Omni' },
  });
  assert.equal(find.name, 'web_find');
  assert.equal(find.args.pattern, 'Omni');
  const read = mapServerToolUseToOmni({
    type: 'server_tool_use',
    id: 'x',
    name: 'deepseek_read_url',
    input: { action: 'read_link', url: 'https://example.com/a' },
    kind: 'read_link',
  });
  assert.equal(read.name, 'web_read_link');
  // 缺 action 时按 kind/name 推断
  const inferred = mapServerToolUseToOmni({ type: 'server_tool_use', id: 'y', name: 'deepseek_read_url', input: { url: 'https://example.com/b' }, kind: 'read_link' });
  assert.equal(inferred.name, 'web_read_link');
  assert.equal(inferred.args.url, 'https://example.com/b');
});

test('服务端工具结果桥接：搜索结果/错误、网页抓取成功/错误', () => {
  const ok: AnthropicWebSearchToolResultBlock = {
    type: 'web_search_tool_result',
    tool_use_id: 'srvtoolu_s_1',
    kind: 'search',
    content: [
      { type: 'web_search_result', title: 'Omni', url: 'https://omni.example/a', snippet: '摘要 A', site_name: 'omni.example', page_age: '2026-01-01T00:00:00Z' },
      { type: 'web_search_result', title: '', url: 'https://omni.example/b', snippet: '' },
      { type: 'web_search_result', title: 'non-web', url: 'ftp://x', snippet: 'x' },
    ],
  };
  const mapped = mapServerToolResultToOmni(ok);
  assert.equal(mapped.ok, true);
  assert.equal(mapped.sources?.length, 2);
  assert.equal(mapped.sources?.[0].title, 'Omni');
  assert.equal(mapped.sources?.[0].snippet, '摘要 A');
  assert.equal(mapped.sources?.[1].title, 'omni.example');
  assert.ok(mapped.preview.includes('1. Omni'));
  assert.ok(mapped.preview.includes('https://omni.example/a'));

  const failedSearch: AnthropicWebSearchToolResultBlock = {
    type: 'web_search_tool_result',
    tool_use_id: 'srvtoolu_s_2',
    kind: 'search',
    content: [{ type: 'web_search_tool_result_error', error_code: 'unavailable' }],
  };
  const failed = mapServerToolResultToOmni(failedSearch);
  assert.equal(failed.ok, false);
  assert.equal(failed.error, '搜索暂不可用（unavailable）');
  assert.equal(failed.sources, undefined);

  const fetched: AnthropicWebFetchToolResultBlock = {
    type: 'web_fetch_tool_result',
    tool_use_id: 'srvtoolu_rl_1',
    kind: 'read_link',
    signature: 'sig',
    content: {
      type: 'web_fetch_result',
      url: 'https://example.com/page',
      published_at: '2026-01-02',
      content: { type: 'document', title: 'Page Title', source: { type: 'text', media_type: 'text/plain', data: '第一行正文\n更多' } },
    },
  };
  const fetchedMapped = mapServerToolResultToOmni(fetched);
  assert.equal(fetchedMapped.ok, true);
  assert.equal(fetchedMapped.sources?.[0].title, 'Page Title');
  assert.equal(fetchedMapped.sources?.[0].url, 'https://example.com/page');
  assert.equal(fetchedMapped.sources?.[0].snippet, '第一行正文');
  assert.ok((fetchedMapped.chars ?? 0) > 0);

  const fetchErr = mapServerToolResultToOmni({
    type: 'web_fetch_tool_result',
    tool_use_id: 'srvtoolu_rl_2',
    kind: 'read_link',
    content: { type: 'web_fetch_tool_result_error', error_code: 'url_not_accessible' },
  });
  assert.equal(fetchErr.ok, false);
  assert.ok(fetchErr.error?.includes('抓取失败'));
  assert.ok(fetchErr.error?.includes('阅读链接失败'));
});

test('consumeAnthropicStream：完整消费思考/服务端工具/引用/文本/客户端 tool_use/用量/标题（跨 chunk 中文）', async () => {
  const searchUseId = 'srvtoolu_s_1_abcdef';
  const readUseId = 'srvtoolu_rl_2_abcdef';
  const raw =
    frame('message_start', { type: 'message_start', message: { id: 'msg-uuid', model: 'deepseek-v4-pro', usage: { input_tokens: 100, cache_creation_input_tokens: 5, cache_read_input_tokens: 20, output_tokens: 0 } } }) +
    frame('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '', signature: '' } }) +
    frame('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: '先搜索' } }) +
    frame('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: '资料。' } }) +
    frame('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'sig-think' } }) +
    frame('content_block_stop', { type: 'content_block_stop', index: 0 }) +
    frame('content_block_start', { type: 'content_block_start', index: 1, content_block: { type: 'server_tool_use', id: searchUseId, name: 'deepseek_web_search', input: { action: 'search', queries: ['omni', 'deepseek'] }, kind: 'search', caller: { type: 'direct' } } }) +
    frame('content_block_start', { type: 'content_block_start', index: 2, content_block: { type: 'web_search_tool_result', tool_use_id: searchUseId, kind: 'search', content: [{ type: 'web_search_result', title: 'Omni', url: 'https://omni.example', snippet: '摘要', site_name: 'omni.example', site_icon: null, page_age: '2026-02-01T00:00:00Z', encrypted_content: 'x' }] } }) +
    frame('content_block_start', { type: 'content_block_start', index: 3, content_block: { type: 'server_tool_use', id: readUseId, name: 'deepseek_read_url', input: { action: 'read_link', url: 'https://example.com/a' }, kind: 'read_link', caller: { type: 'direct' } } }) +
    frame('content_block_start', { type: 'content_block_start', index: 4, content_block: { type: 'web_fetch_tool_result', tool_use_id: readUseId, kind: 'read_link', signature: 'sig-read', content: { type: 'web_fetch_result', url: 'https://example.com/a', content: { type: 'document', title: 'A', source: { type: 'text', media_type: 'text/plain', data: '正文' } }, published_at: null } } }) +
    frame('content_block_start', { type: 'content_block_start', index: 5, content_block: { type: 'text', text: '' } }) +
    frame('content_block_delta', { type: 'content_block_delta', index: 5, delta: { type: 'text_delta', text: '答案' } }) +
    frame('content_block_delta', { type: 'content_block_delta', index: 5, delta: { type: 'text_delta', text: '如下。' } }) +
    frame('content_block_delta', { type: 'content_block_delta', index: 5, delta: { type: 'citations_delta', citation: { type: 'web_search_result_location', url: 'https://omni.example', title: 'Omni', cited_text: '答案如下。', encrypted_index: '' } } }) +
    frame('content_block_stop', { type: 'content_block_stop', index: 5 }) +
    frame('content_block_start', { type: 'content_block_start', index: 6, content_block: { type: 'tool_use', id: 'toolu_1', name: 'read_file', input: {} } }) +
    frame('content_block_delta', { type: 'content_block_delta', index: 6, delta: { type: 'input_json_delta', partial_json: '{"path":' } }) +
    frame('content_block_delta', { type: 'content_block_delta', index: 6, delta: { type: 'input_json_delta', partial_json: '"a.ts"}' } }) +
    frame('content_block_stop', { type: 'content_block_stop', index: 6 }) +
    frame('message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null, title: '测试标题' }, usage: { output_tokens: 42, input_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, server_tool_use: { web_search_requests: 1, tool_search: 0 } } }) +
    frame('message_stop', { type: 'message_stop' });

  const events: string[] = [];
  const result = await consumeAnthropicStream(sseResponse(raw, 5), {
    onThinking: (t) => events.push(`think:${t}`),
    onText: (t) => events.push(`text:${t}`),
    onToolCallDelta: (j) => events.push(`tool:${j}`),
    onServerToolUse: (b) => events.push(`use:${b.kind}:${b.input?.action ?? ''}`),
    onServerToolResult: (b) => events.push(`result:${b.type}:${b.tool_use_id}`),
    onCitation: (c) => events.push(`cite:${c.url}`),
    onUsage: (u) => events.push(`usage:${u.prompt}/${u.completion}`),
  });

  assert.equal(result.content, '答案如下。[citation:1]');
  assert.equal(result.reasoning, '先搜索资料。');
  assert.equal(result.messageId, 'msg-uuid');
  assert.equal(result.stopReason, 'end_turn');
  assert.equal(result.title, '测试标题');
  assert.equal(result.toolCalls.size, 1);
  assert.deepEqual([...result.toolCalls.values()][0], { id: 'toolu_1', name: 'read_file', args: '{"path":"a.ts"}' });
  assert.equal(result.serverBlocks.length, 4);
  assert.equal(result.serverBlocks[0].type, 'server_tool_use');
  assert.equal((result.serverBlocks[0] as AnthropicServerToolUseBlock).kind, 'search');
  assert.equal(result.serverBlocks[1].type, 'web_search_tool_result');
  assert.equal(result.serverBlocks[2].type, 'server_tool_use');
  assert.equal(result.serverBlocks[3].type, 'web_fetch_tool_result');
  assert.equal(result.citations.length, 1);
  assert.equal(result.citations[0].url, 'https://omni.example');
  assert.deepEqual(result.usage, { prompt: 125, completion: 42, total: 167, cached: 20 });
  assert.deepEqual(events, [
    'usage:125/0',
    'think:先搜索',
    'think:资料。',
    'use:search:search',
    'result:web_search_tool_result:' + searchUseId,
    'use:read_link:read_link',
    'result:web_fetch_tool_result:' + readUseId,
    'text:答案',
    'text:如下。',
    'cite:https://omni.example',
    'text:[citation:1]',
    'tool:{"path":',
    'tool:"a.ts"}',
    'usage:125/42',
  ]);
});

test('consumeAnthropicStream：引用角标插在块尾空白之前；未知 URL 追加编号；同块引用去重', async () => {
  const raw =
    frame('message_start', { type: 'message_start', message: { id: 'm-cite', model: 'x', usage: { input_tokens: 1, output_tokens: 0 } } }) +
    frame('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'server_tool_use', id: 'u1', name: 'deepseek_web_search', input: { action: 'search', queries: ['q'] }, kind: 'search' } }) +
    frame('content_block_start', { type: 'content_block_start', index: 1, content_block: { type: 'web_search_tool_result', tool_use_id: 'u1', kind: 'search', content: [
      { type: 'web_search_result', title: 'A', url: 'https://a.example', snippet: 'a' },
      { type: 'web_search_result', title: 'B', url: 'https://b.example', snippet: 'b' },
    ] } }) +
    frame('content_block_start', { type: 'content_block_start', index: 2, content_block: { type: 'text', text: '' } }) +
    frame('content_block_delta', { type: 'content_block_delta', index: 2, delta: { type: 'text_delta', text: '结论一。' } }) +
    frame('content_block_delta', { type: 'content_block_delta', index: 2, delta: { type: 'text_delta', text: '\n\n' } }) +
    frame('content_block_delta', { type: 'content_block_delta', index: 2, delta: { type: 'citations_delta', citation: { type: 'web_search_result_location', url: 'https://a.example', title: 'A', cited_text: '结论一。', encrypted_index: '' } } }) +
    frame('content_block_stop', { type: 'content_block_stop', index: 2 }) +
    frame('content_block_start', { type: 'content_block_start', index: 3, content_block: { type: 'text', text: '' } }) +
    frame('content_block_delta', { type: 'content_block_delta', index: 3, delta: { type: 'text_delta', text: '结论二。' } }) +
    frame('content_block_delta', { type: 'content_block_delta', index: 3, delta: { type: 'citations_delta', citation: { type: 'web_search_result_location', url: 'https://b.example', title: 'B', cited_text: '', encrypted_index: '' } } }) +
    frame('content_block_delta', { type: 'content_block_delta', index: 3, delta: { type: 'citations_delta', citation: { type: 'web_search_result_location', url: 'https://c.example', title: 'C', cited_text: '', encrypted_index: '' } } }) +
    frame('content_block_delta', { type: 'content_block_delta', index: 3, delta: { type: 'citations_delta', citation: { type: 'web_search_result_location', url: 'https://a.example', title: 'A', cited_text: '', encrypted_index: '' } } }) +
    frame('content_block_stop', { type: 'content_block_stop', index: 3 }) +
    frame('message_stop', { type: 'message_stop' });
  const chunks: string[] = [];
  const res = await consumeAnthropicStream(sseResponse(raw, 13), {
    onThinking() {},
    onText: (t) => chunks.push(t),
  });
  assert.equal(res.content, '结论一。[citation:1]\n\n结论二。[citation:2][citation:3][citation:1]');
  assert.deepEqual(chunks, ['结论一。', '[citation:1]', '\n\n', '结论二。', '[citation:2][citation:3][citation:1]']);
});

test('consumeAnthropicStream：来源登记 prepass 按 server_tool_use 配对与 kind 判定（DeepSeek view.ts 对齐）', async () => {
  const raw =
    frame('message_start', { type: 'message_start', message: { id: 'm-prepass', model: 'x', usage: { input_tokens: 1, output_tokens: 0 } } }) +
    frame('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'server_tool_use', id: 'u-search', name: 'deepseek_web_search', input: { action: 'search', queries: ['q'] }, kind: 'search' } }) +
    frame('content_block_start', { type: 'content_block_start', index: 1, content_block: { type: 'web_search_tool_result', tool_use_id: 'u-search', kind: 'search', content: [
      { type: 'web_search_result', title: 'A', url: 'https://a.example', snippet: 'a' },
      { type: 'web_search_result', title: 'B', url: 'https://b.example', snippet: 'b' },
    ] } }) +
    // 深搜抓取：结果块不带 kind，靠配对 server_tool_use.kind=deep_search 登记为来源 3
    frame('content_block_start', { type: 'content_block_start', index: 2, content_block: { type: 'server_tool_use', id: 'u-deep', name: 'deepseek_web_search', input: { action: 'search', queries: ['q2'] }, kind: 'deep_search' } }) +
    frame('content_block_start', { type: 'content_block_start', index: 3, content_block: { type: 'web_fetch_tool_result', tool_use_id: 'u-deep', content: { type: 'web_fetch_result', url: 'https://deep.example', content: { type: 'document', title: 'Deep', source: { type: 'text', media_type: 'text/plain', data: 'd' } } } } }) +
    // open_page 抓取（use.kind=search）：即便结果块自带 kind=deep_search 也不登记额外来源
    frame('content_block_start', { type: 'content_block_start', index: 4, content_block: { type: 'server_tool_use', id: 'u-open', name: 'deepseek_web_search', input: { action: 'open_page', url: 'https://open.example' }, kind: 'search' } }) +
    frame('content_block_start', { type: 'content_block_start', index: 5, content_block: { type: 'web_fetch_tool_result', tool_use_id: 'u-open', kind: 'deep_search', content: { type: 'web_fetch_result', url: 'https://open.example', content: { type: 'document', title: 'Open', source: { type: 'text', media_type: 'text/plain', data: 'o' } } } } }) +
    frame('content_block_start', { type: 'content_block_start', index: 6, content_block: { type: 'text', text: '' } }) +
    frame('content_block_delta', { type: 'content_block_delta', index: 6, delta: { type: 'text_delta', text: '结论。' } }) +
    frame('content_block_delta', { type: 'content_block_delta', index: 6, delta: { type: 'citations_delta', citation: { type: 'web_search_result_location', url: 'https://deep.example', title: 'Deep' } } }) +
    frame('content_block_delta', { type: 'content_block_delta', index: 6, delta: { type: 'citations_delta', citation: { type: 'web_search_result_location', url: 'https://open.example', title: 'Open' } } }) +
    frame('content_block_delta', { type: 'content_block_delta', index: 6, delta: { type: 'citations_delta', citation: { type: 'web_search_result_location', url: 'https://b.example', title: 'B' } } }) +
    frame('content_block_delta', { type: 'content_block_delta', index: 6, delta: { type: 'citations_delta', citation: { type: 'web_search_result_location', url: 'ftp://ignored.example', title: 'FTP' } } }) +
    frame('content_block_delta', { type: 'content_block_delta', index: 6, delta: { type: 'citations_delta', citation: { type: 'web_search_result_location', url: 'https://new.example', title: 'New' } } }) +
    frame('content_block_stop', { type: 'content_block_stop', index: 6 }) +
    frame('message_stop', { type: 'message_stop' });
  const res = await consumeAnthropicStream(sseResponse(raw, 11), { onThinking() {}, onText() {} });
  // 预登记：a=1,b=2,deep=3；open 不登记；引用按出现顺序：deep=3, open=4, b=2, ftp 忽略, new=5
  assert.equal(res.content, '结论。[citation:3][citation:4][citation:2][citation:5]');
  assert.equal(res.serverBlocks.length, 6);
});

test('buildAnthropicRequest：助手历史正文剥离 [citation:N] 展示角标', () => {
  const messages: ChatCompletionMessageParam[] = [
    { role: 'user', content: '问' },
    { role: 'assistant', content: '答。[citation:1]尾部' },
    { role: 'user', content: '继续' },
  ];
  const built = buildAnthropicRequest({ baseURL: 'https://api.deepseek.com' }, 'deepseek-v4-pro', messages, [], { serverTools: false });
  const msgs = built.body.messages as Array<{ role: string; content: unknown }>;
  const assistant = msgs.find((m) => m.role === 'assistant');
  assert.deepEqual(assistant?.content, [{ type: 'text', text: '答。尾部' }]);
});

test('consumeAnthropicStream：错误帧 / 断流 / 首块初始 input 兜底', async () => {
  const errorRaw =
    frame('message_start', { type: 'message_start', message: { id: 'm', model: 'x', usage: { input_tokens: 1, output_tokens: 0 } } }) +
    'data: {"error":{"message":"等待生成超时","type":"timeout"}}\n\n';
  await assert.rejects(
    () =>
      consumeAnthropicStream(sseResponse(errorRaw), {
        onThinking() {},
        onText() {},
      }),
    /等待生成超时/
  );
  const truncated = frame('message_start', { type: 'message_start', message: { id: 'm', model: 'x' } }) +
    frame('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '半截' } });
  await assert.rejects(
    () => consumeAnthropicStream(sseResponse(truncated), { onThinking() {}, onText() {} }),
    /message_stop/
  );
  const initialInput = frame('message_start', { type: 'message_start', message: { id: 'm2', model: 'x' } }) +
    frame('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 't1', name: 'list_directory', input: { path: '.' } } }) +
    frame('content_block_stop', { type: 'content_block_stop', index: 0 }) +
    frame('message_stop', { type: 'message_stop' });
  const res = await consumeAnthropicStream(sseResponse(initialInput), { onThinking() {}, onText() {} });
  assert.deepEqual([...res.toolCalls.values()][0], { id: 't1', name: 'list_directory', args: '{"path":"."}' });
  // ping / 注释 / 无法解析 data 帧跳过；[DONE] 容忍
  const noisy = ': keep-alive\n\nevent: ping\ndata: {"type":"ping"}\n\ndata: not-json\n\n' +
    frame('message_start', { type: 'message_start', message: { id: 'm3', model: 'x' } }) +
    frame('message_stop', { type: 'message_stop' }) +
    'data: [DONE]\n\n';
  const noisyRes = await consumeAnthropicStream(sseResponse(noisy, 3), { onThinking() {}, onText() {} });
  assert.equal(noisyRes.messageId, 'm3');
});

test('startAnthropicStream：非 2xx 解析错误体并带 status；非 SSE 响应协议错误', async () => {
  const origFetch = globalThis.fetch;
  try {
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ error: { message: 'invalid api key' } }), {
        status: 401,
        headers: { 'content-type': 'application/json' },
      })) as unknown as typeof fetch;
    await assert.rejects(
      () => startAnthropicStream({ url: 'http://x/messages', headers: {}, body: {} }),
      (err: unknown) => {
        const e = err as Error & { status?: number };
        return e.message === 'invalid api key' && e.status === 401;
      }
    );
    globalThis.fetch = (async () =>
      new Response('{"ok":true}', { status: 200, headers: { 'content-type': 'application/json' } })) as unknown as typeof fetch;
    await assert.rejects(() => startAnthropicStream({ url: 'http://x/messages', headers: {}, body: {} }), /不是 SSE 流/);
    globalThis.fetch = (async () =>
      new Response(frame('message_stop', { type: 'message_stop' }), {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      })) as unknown as typeof fetch;
    const ok = await startAnthropicStream({ url: 'http://x/messages', headers: {}, body: {} });
    assert.equal(ok.status, 200);
  } finally {
    globalThis.fetch = origFetch;
  }
});
