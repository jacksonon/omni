import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { ChatCompletionMessageParam } from 'openai/resources/chat/completions';
import {
  userPromptTextOf,
  exportMarkdownOf,
  exportJsonOf,
  buildSessionExport,
} from './session-export.js';

const messages = [
  { role: 'system', content: '脚手架系统提示不应导出' },
  {
    role: 'user',
    content: [
      { type: 'text', text: '【附件：notes.md】\nhello' },
      { type: 'text', text: '看看这个' },
      { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } },
    ],
  },
  {
    role: 'assistant',
    content: '回答正文',
    reasoning: '思考过程',
    reasoningMs: 2500,
    tool_calls: [{ id: 'tc1', type: 'function', function: { name: 'read_file', arguments: '{"path":"a.ts"}' } }],
    usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
    model: 'mock-model',
    durMs: 1200,
  },
  { role: 'tool', tool_call_id: 'tc1', content: '文件内容' },
] as unknown as ChatCompletionMessageParam[];

const meta = { id: 's1', title: '导出测试', model: 'mock-model', created: 1, updated: 2, project: '/tmp/proj' };

test('session-export: userPromptTextOf 提取正文并跳过附件占位', () => {
  assert.equal(userPromptTextOf('纯文本'), '纯文本');
  assert.equal(userPromptTextOf(messages[1].content), '看看这个');
  assert.equal(
    userPromptTextOf([
      { type: 'text', text: '[附件：bin.dat（二进制/不支持，路径已提供，可用 read_file 读取）]' },
      { type: 'text', text: '保留' },
    ] as any),
    '保留'
  );
});

test('session-export: Markdown 默认含思考/工具；thinking/tools 开关独立过滤', () => {
  const full = exportMarkdownOf(messages, '导出测试');
  assert.ok(full.startsWith('# 导出测试'));
  assert.ok(full.includes('> 💭 思考（3 秒）'));
  assert.ok(full.includes('> 思考过程'));
  assert.ok(full.includes('**工具调用** `read_file`'));
  assert.ok(full.includes('文件内容'));
  assert.ok(full.includes('看看这个'));
  assert.ok(full.includes('[图片]'));
  assert.ok(!full.includes('脚手架系统提示'));

  const noThink = exportMarkdownOf(messages, '导出测试', { thinking: false });
  assert.ok(!noThink.includes('💭'));
  assert.ok(noThink.includes('**工具调用** `read_file`'));

  const noTools = exportMarkdownOf(messages, '导出测试', { tools: false });
  assert.ok(noTools.includes('💭'));
  assert.ok(!noTools.includes('工具调用'));
  assert.ok(!noTools.includes('文件内容'));
});

test('session-export: JSON 默认保留思考/工具/元数据；sanitize 去除思考/工具/元数据', () => {
  const full = JSON.parse(exportJsonOf(messages, meta, {}));
  assert.equal(full.format, 'omni-session');
  assert.equal(full.version, 1);
  assert.equal(full.session.id, 's1');
  assert.deepEqual(full.options, { thinking: true, tools: true, sanitize: false });
  const assistant = full.messages.find((m: any) => m.role === 'assistant');
  assert.equal(assistant.reasoning, '思考过程');
  assert.equal(assistant.reasoningMs, 2500);
  assert.equal(assistant.tool_calls.length, 1);
  assert.equal(assistant.model, 'mock-model');
  assert.equal(full.messages.find((m: any) => m.role === 'tool').tool_call_id, 'tc1');
  assert.equal(full.messages.some((m: any) => m.role === 'system'), false);

  const sanitized = JSON.parse(exportJsonOf(messages, meta, { sanitize: true }));
  assert.deepEqual(sanitized.options, { thinking: false, tools: false, sanitize: true });
  const a2 = sanitized.messages.find((m: any) => m.role === 'assistant');
  assert.equal(a2.reasoning, undefined);
  assert.equal(a2.tool_calls, undefined);
  assert.equal(a2.usage, undefined);
  assert.equal(a2.model, undefined);
  assert.equal(a2.durMs, undefined);
  assert.equal(sanitized.messages.some((m: any) => m.role === 'tool'), false);
  assert.equal(a2.content, '回答正文');
});

test('session-export: buildSessionExport 按格式分发', () => {
  assert.ok(buildSessionExport(messages, meta, 'markdown', {}).startsWith('# 导出测试'));
  assert.equal(JSON.parse(buildSessionExport(messages, meta, 'json', {})).format, 'omni-session');
});
