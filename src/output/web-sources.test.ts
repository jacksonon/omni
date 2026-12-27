import test from 'node:test';
import assert from 'node:assert/strict';
import { parseWebSources } from './web-sources.js';

test('parseWebSources：web_search 编号块（title/url/snippet，多来源）与 GitHub 尾注清理', () => {
  const out = [
    '1. TypeScript 官方文档',
    '   https://www.typescriptlang.org/docs/',
    '   TypeScript 语言官方文档首页',
    '',
    '2. zod - npm',
    '   https://www.npmjs.com/package/zod',
    '   TypeScript-first schema validation · GitHub: https://github.com/colinhacks/zod',
    '3. microsoft/TypeScript',
    '   https://github.com/microsoft/TypeScript',
    '   TypeScript is a language',
  ].join('\n');
  const sources = parseWebSources(out, 'web_search');
  assert.deepEqual(sources, [
    { title: 'TypeScript 官方文档', url: 'https://www.typescriptlang.org/docs/', snippet: 'TypeScript 语言官方文档首页' },
    { title: 'zod - npm', url: 'https://www.npmjs.com/package/zod', snippet: 'TypeScript-first schema validation' },
    { title: 'microsoft/TypeScript', url: 'https://github.com/microsoft/TypeScript', snippet: 'TypeScript is a language' },
  ]);
});

test('parseWebSources：忽略无 URL/非 http 链接/失败文本，限制最多 8 条', () => {
  assert.deepEqual(parseWebSources('错误：缺少搜索关键词', 'web_search'), []);
  assert.deepEqual(parseWebSources('1. A\n   ftp://example.com/a\n   snip', 'web_search'), []);
  const many = Array.from({ length: 12 }, (_, i) => `${i + 1}. S${i}\n   https://e.com/${i}\n   snip${i}`).join('\n');
  const sources = parseWebSources(many, 'web_search');
  assert.equal(sources.length, 8);
  assert.equal(sources[0]?.url, 'https://e.com/0');
  assert.equal(sources[7]?.url, 'https://e.com/7');
  // DDG 结果无编号行前有推荐文本：仍能解析后续编号块
  assert.equal(parseWebSources('搜索结果（DuckDuckGo）：\n\n1. Title\n   https://example.org/x\n   Desc', 'web_search')[0]?.title, 'Title');
});

test('parseWebSources：web_fetch 单来源（### url + 文本首行摘要，标题回退主机名）', () => {
  const text = '### https://www.example.com/guide\n\n第一行摘要内容很长'.repeat(1) + '\n更多内容';
  const sources = parseWebSources(text, 'web_fetch');
  assert.equal(sources.length, 1);
  assert.equal(sources[0]?.url, 'https://www.example.com/guide');
  assert.equal(sources[0]?.title, 'example.com');
  assert.ok(sources[0]?.snippet?.startsWith('第一行摘要内容很长'));
  assert.deepEqual(parseWebSources('抓取失败：HTTP 500', 'web_fetch'), []);
});
