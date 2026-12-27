import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Web 端为普通脚本（挂载 globalThis.OmniTimeline），在 Node 中直接求值加载
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const source = readFileSync(path.join(ROOT, 'web/timeline.js'), 'utf8');
new Function(source)();
const TL = (globalThis as unknown as { OmniTimeline: any }).OmniTimeline;

test('timeline: thinking 合并 / 普通搜索按 kind 聚合 / 来源去重编号 / 引用角标', () => {
  const view = TL.buildReplyView(
    [
      { type: 'thinking', text: '第一段', elapsedSeconds: 0.4 },
      { type: 'thinking', text: '第二段', elapsedSeconds: 0.6 },
      {
        type: 'search', id: 's1', kind: 'search', action: 'search', queries: ['ts'],
        results: [
          { url: 'https://a.example/doc', title: 'A', snippet: 'alpha', siteName: 'a.example' },
          { url: 'https://b.example/', title: 'B' },
        ],
        status: 'done',
      },
      {
        type: 'search', id: 's2', kind: 'search', action: 'search', queries: ['zod'],
        results: [
          { url: 'https://b.example/', title: 'B2', snippet: 'better' },
          { url: 'https://c.example/c', title: 'C' },
        ],
        status: 'done',
      },
      { type: 'text', text: '答案  ', citations: [{ url: 'https://a.example/doc', title: 'A' }] },
    ],
    false
  );

  assert.equal(view.steps.length, 2);
  assert.equal(view.steps[0].type, 'thinking');
  assert.equal(view.steps[0].blocks.length, 2);
  assert.deepEqual(view.steps[0].blocks.map((b: any) => b.thinking), ['第一段', '第二段']);
  assert.equal(view.steps[1].type, 'search');
  assert.equal(view.steps[1].key, 's1');
  assert.deepEqual(view.steps[1].queries, ['ts', 'zod']);
  assert.deepEqual(view.steps[1].results.map((s: any) => s.index), [1, 2, 3]);
  assert.deepEqual(view.steps[1].results.map((s: any) => s.url), [
    'https://a.example/doc',
    'https://b.example/',
    'https://c.example/c',
  ]);
  assert.equal(view.sources.length, 3);
  assert.equal(view.searchResults.length, 3);
  assert.equal(view.sources[0].siteName, 'a.example');
  assert.equal(view.sources[0].snippet, 'alpha');
  assert.equal(view.sources[1].snippet, 'better');
  assert.equal(view.answer.text, '答案  ');
  assert.equal(view.answer.markdown, '答案[citation:1]  ');
});

test('timeline: deep_search 仅合并相邻同 kind；open/find/read_link 归并；已完成 read_link 隐藏', () => {
  const view = TL.buildReplyView(
    [
      { type: 'search', id: 'd1', kind: 'deep_search', action: 'search', queries: ['q1'], results: [], status: 'wip' },
      {
        type: 'search', id: 'd2', kind: 'deep_search', action: 'search', queries: ['q2'],
        results: [{ url: 'https://d.example/1', title: 'D1' }], status: 'done',
      },
      { type: 'search', id: 'n1', kind: 'search', action: 'search', queries: ['plain'], results: [], status: 'done' },
      { type: 'search', id: 'd3', kind: 'deep_search', action: 'search', queries: ['q3'], results: [], status: 'done' },
      { type: 'open', id: 'o1', action: 'open_page', url: 'https://p1.example', title: 'P1', status: 'wip' },
      { type: 'open', id: 'o2', action: 'open_page', url: 'https://p2.example', title: 'P2', status: 'done' },
      { type: 'find', id: 'f1', action: 'find', pattern: 'foo', status: 'done' },
      { type: 'find', id: 'f2', action: 'find', pattern: 'bar', status: 'failed' },
      { type: 'read_link', id: 'l1', action: 'read_link', url: 'https://done.example', title: 'Done', status: 'done' },
      { type: 'read_link', id: 'l2', action: 'read_link', url: 'https://wip.example', title: 'Wip', status: 'wip' },
    ],
    true
  );

  const types = view.steps.map((s: any) => s.type);
  assert.deepEqual(types, ['search', 'search', 'search', 'open', 'find', 'read_link']);
  assert.equal(view.steps[0].key, 'd1');
  assert.deepEqual(view.steps[0].queries, ['q1', 'q2']);
  assert.equal(view.steps[0].status, 'wip');
  assert.equal(view.steps[0].results.length, 1);
  assert.equal(view.steps[1].queries[0], 'plain');
  assert.equal(view.steps[2].key, 'd3');
  assert.equal(view.steps[3].pages.length, 2);
  assert.deepEqual(view.steps[4].patterns.map((p: any) => [p.pattern, p.status]), [
    ['foo', 'done'],
    ['bar', 'failed'],
  ]);
  assert.equal(view.steps[5].links.length, 1);
  assert.equal(view.steps[5].links[0].url, 'https://wip.example');
  assert.equal(TL.mergeStatus(['wip', 'done']), 'wip');
  assert.equal(TL.mergeStatus(['failed', 'failed']), 'failed');
  assert.equal(TL.mergeStatus(['failed', 'done']), 'done');
});

test('timeline: areaTitle / getTotalThinkingSeconds 与 DeepSeek view.ts 同口径', () => {
  const blocks = [
    { type: 'thinking', text: 'a', startedAt: 1000, endedAt: 2500 },
    { type: 'thinking', text: 'b', startedAt: 2500, endedAt: 4000 },
  ];
  const done = TL.buildReplyView(blocks, false);
  assert.equal(TL.getTotalThinkingSeconds(done.steps, 9999), 3);
  assert.deepEqual(TL.areaTitle(done, false, 9999, true), { key: 'timeline.done', params: { n: 3 } });
  assert.deepEqual(TL.areaTitle(done, false, 9999, false), { key: 'timeline.stopped', params: {} });

  const missing = TL.buildReplyView([{ type: 'thinking', text: 'x' }], false);
  assert.equal(TL.getTotalThinkingSeconds(missing.steps, 9999), null);
  assert.equal(TL.areaTitle(missing, false, 9999, true).key, 'timeline.thinkingSwitch');

  const searching = TL.buildReplyView(
    [{ type: 'search', id: 's', kind: 'search', action: 'search', queries: ['q'], results: [], status: 'wip' }],
    true
  );
  assert.equal(TL.areaTitle(searching, true, 1, false).key, 'timeline.deepSearching');
  const deepImage = TL.buildReplyView(
    [{ type: 'search', id: 'di', kind: 'deep_image_search', action: 'search', queries: [], results: [], status: 'wip' }],
    true
  );
  assert.equal(TL.isDeepSearchKind('deep_image_search'), true);
  assert.equal(TL.isImageSearchKind('deep_image_search'), true);
  assert.equal(TL.areaTitle(deepImage, true, 1, false).key, 'timeline.imageSearching');
  const imageSearch = TL.buildReplyView(
    [{ type: 'search', id: 's', kind: 'image_search', action: 'search', queries: [], results: [], status: 'wip' }],
    true
  );
  assert.equal(TL.areaTitle(imageSearch, true, 1, false).key, 'timeline.imageSearching');
  const browsing = TL.buildReplyView(
    [{ type: 'open', id: 'o', action: 'open_page', url: 'https://x.example', title: 'X', status: 'wip' }],
    true
  );
  assert.equal(TL.areaTitle(browsing, true, 1, false).key, 'timeline.browsing');
  const finding = TL.buildReplyView(
    [{ type: 'find', id: 'f', action: 'find', pattern: 'x', status: 'wip' }],
    true
  );
  assert.equal(TL.areaTitle(finding, true, 1, false).key, 'timeline.browsing');
  const link = TL.buildReplyView(
    [{ type: 'read_link', id: 'l', action: 'read_link', url: 'https://x.example', title: 'X', status: 'wip' }],
    true
  );
  assert.equal(TL.areaTitle(link, true, 1, false).key, 'timeline.readingLink');
  assert.equal(TL.areaTitle(TL.buildReplyView([], true), true, 1, false).key, 'timeline.thinking');
});


test('timeline: collectServerCitationSources 按 server_tool_use 配对 prepass（搜索结果全登记 / 仅 deep_search 抓取登记 / open_page 不登记）', () => {
  const blocks = [
    { type: 'server_tool_use', id: 's1', kind: 'search', input: { action: 'search', queries: ['q'] } },
    { type: 'web_search_tool_result', tool_use_id: 's1', kind: 'search', content: [
      { type: 'web_search_result', title: 'A', url: 'https://a.example', snippet: 'a', page_age: '2026-01-01T00:00:00Z' },
      { type: 'web_search_result', title: 'B', url: 'https://b.example', snippet: 'b' },
      { type: 'web_search_result', title: 'FTP', url: 'ftp://ignored.example' },
    ] },
    { type: 'server_tool_use', id: 'd1', kind: 'deep_search', input: { action: 'search', queries: ['q2'] } },
    { type: 'web_fetch_tool_result', tool_use_id: 'd1', content: { type: 'web_fetch_result', url: 'https://deep.example', published_at: '2026-02-01', content: { type: 'document', title: 'Deep 页', source: { type: 'text', data: '正文' } } } },
    { type: 'server_tool_use', id: 'o1', kind: 'search', input: { action: 'open_page', url: 'https://open.example' } },
    { type: 'web_fetch_tool_result', tool_use_id: 'o1', kind: 'deep_search', content: { type: 'web_fetch_result', url: 'https://open.example', content: { type: 'document', title: 'Open 页', source: { type: 'text', data: '正文' } } } },
    { type: 'server_tool_use', id: 'r1', kind: 'read_link', input: { action: 'read_link', url: 'https://read.example' } },
    { type: 'web_fetch_tool_result', tool_use_id: 'r1', kind: 'read_link', signature: 'sig', content: { type: 'web_fetch_result', url: 'https://read.example', content: { type: 'document', title: 'Read', source: { type: 'text', data: '正文' } } } },
  ];
  const sources = TL.collectServerCitationSources(blocks, [
    { url: 'https://a.example', title: 'A（重复引用）' },
    { url: 'https://cite.example/new', title: '引用新页' },
    { url: 'ftp://ignored.example', title: 'FTP' },
  ]);
  assert.deepEqual(sources.map((s: any) => [s.index, s.url, s.title]), [
    [1, 'https://a.example', 'A'],
    [2, 'https://b.example', 'B'],
    [3, 'https://deep.example', 'Deep 页'],
    [4, 'https://cite.example/new', '引用新页'],
  ]);
  // 无 serverTools 仅 citations（或空输入）
  assert.deepEqual(TL.collectServerCitationSources([], [{ url: 'https://cite.only/x', title: 'Only' }]).map((s: any) => [s.index, s.url]), [[1, 'https://cite.only/x']]);
  assert.deepEqual(TL.collectServerCitationSources(null), []);
});
