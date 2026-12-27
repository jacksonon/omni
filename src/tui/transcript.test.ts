import test from 'node:test';
import assert from 'node:assert/strict';
import {
  copySelection,
  currentFindIndex,
  currentFindMatch,
  enterSelectState,
  findBarText,
  findSearchableLines,
  findTranscriptMatches,
  handleFindKey,
  markdownToHtml,
  moveFindMatch,
  moveSelectFocus,
  openFindState,
  selectionHtml,
  selectionMarkdown,
} from './transcript.js';
import { createTuiState, pushLine, type TuiState } from './state.js';
import { buildBody, computeRows } from './rows.js';
import type { TuiKey } from './render.js';

function fakeKey(name: string, sequence = '', mods: Partial<Pick<TuiKey, 'ctrl' | 'shift' | 'meta' | 'option' | 'super'>> = {}): TuiKey {
  return { name, sequence, ...mods, preventDefault() {}, stopPropagation() {} } as TuiKey;
}

function stateWithTranscript(): TuiState {
  const state = createTuiState();
  state.language = 'zh';
  pushLine(state, { kind: 'thinking', text: '思考里也有关键词 keyword' });
  pushLine(state, { kind: 'user', text: '请找 Keyword 两次：keyword' });
  pushLine(state, { kind: 'tool', text: '', card: { id: 1, name: 'read_file', summary: 'Read foo.ts', status: 'ok', output: ['keyword'], expanded: false } });
  pushLine(state, { kind: 'answer', text: '## 标题\n\n**粗体** 与 `code` 和 [链接](https://example.com)\n\n- 一\n- 二\n\n```js\nconst x = 1 < 2;\n```\n结束 KEYWORD' });
  return state;
}

test('Find（OpenCode session.find 对等）：仅搜索 user/answer、大小写不敏感、多匹配与正则转义', () => {
  const state = stateWithTranscript();
  const parts = findSearchableLines(state.lines);
  assert.deepEqual(parts.map((p) => p.kind), ['user', 'answer']); // 排除 thinking / tool
  const matches = findTranscriptMatches(state.lines, 'keyword');
  assert.equal(matches.length, 3); // user 2 次 + answer 1 次 + 不包含 thinking/tool 的 keyword
  assert.deepEqual(matches.map((m) => m.lineIndex), [1, 1, 3]);
  assert.equal(matches[0]!.start, 3);
  assert.equal(matches[2]!.occurrence, 0);
  assert.deepEqual(findTranscriptMatches(state.lines, 'a.b'), []);
  // 查询两端空白忽略；空查询无匹配
  assert.equal(findTranscriptMatches(state.lines, '  keyword  ').length, 3);
  assert.equal(findTranscriptMatches(state.lines, '   ').length, 0);
  // 正则特殊字符按字面量匹配
  const special = stateWithTranscript();
  pushLine(special, { kind: 'answer', text: 'a.b (x+y) [z]' });
  assert.equal(findTranscriptMatches(special.lines, 'a.b (x+y) [z]').length, 1);
});

test('Find 状态机：增量输入、Enter/Shift+Enter 循环导航、目标行滚动、Backspace/Ctrl+U/Esc', () => {
  const state = stateWithTranscript();
  openFindState(state);
  assert.deepEqual(state.find, { query: '', index: -1, scrollLine: null });
  for (const ch of 'keyword') handleFindKey(fakeKey(ch, ch), state);
  assert.equal(state.find?.query, 'keyword');
  assert.equal(currentFindIndex(state, 3), 0);
  assert.equal(state.find?.scrollLine, 1);
  assert.equal(currentFindMatch(state.lines, state)?.lineIndex, 1);
  assert.ok(findBarText(state).includes('1 / 3') && findBarText(state).includes('Find:'));
  // Enter 下一个，循环
  handleFindKey(fakeKey('return'), state);
  assert.equal(state.find?.index, 1);
  handleFindKey(fakeKey('return'), state);
  assert.equal(state.find?.index, 2);
  assert.equal(state.find?.scrollLine, 3); // 跳到 answer 行
  handleFindKey(fakeKey('up'), state);
  assert.equal(state.find?.index, 1);
  handleFindKey(fakeKey('return', '', { shift: true }), state);
  assert.equal(state.find?.index, 0);
  // 无匹配提示
  handleFindKey(fakeKey('x', 'x'), state);
  assert.equal(findTranscriptMatches(state.lines, 'keywordx').length, 0);
  assert.ok(findBarText(state).includes('无匹配'));
  // Backspace 回到有匹配
  handleFindKey(fakeKey('backspace'), state);
  assert.equal(state.find?.query, 'keyword');
  assert.equal(state.find?.index, 0);
  // Ctrl+U 清空；Esc 关闭
  handleFindKey(fakeKey('u', '\x15', { ctrl: true }), state);
  assert.equal(state.find?.query, '');
  assert.equal(findBarText(state).includes('在会话中查找'), true);
  handleFindKey(fakeKey('escape'), state);
  assert.equal(state.find, null);
});

test('语义复制：Markdown 保留源结构；HTML 输出转义语义标签（标题/粗体/代码/列表/围栏/链接/转义）', () => {
  assert.equal(markdownToHtml('## 标题'), '<h2>标题</h2>');
  assert.equal(markdownToHtml('**粗体** 与 `code` 和 [链接](https://example.com)'), '<p><strong>粗体</strong> 与 <code>code</code> 和 <a href="https://example.com">链接</a></p>');
  assert.equal(markdownToHtml('- 一\n- 二'), '<ul><li>一</li><li>二</li></ul>');
  assert.equal(markdownToHtml('1. a\n2. b'), '<ol><li>a</li><li>b</li></ol>');
  assert.equal(markdownToHtml('> 引用'), '<blockquote><p>引用</p></blockquote>');
  assert.equal(markdownToHtml('```js\nconst x = 1 < 2;\n```'), '<pre><code class="language-js">const x = 1 &lt; 2;</code></pre>');
  assert.equal(markdownToHtml('a < b & "c"'), '<p>a &lt; b &amp; &quot;c&quot;</p>');

  const state = stateWithTranscript();
  assert.equal(enterSelectState(state), true);
  assert.deepEqual(state.kbSelect, { anchor: 3, focus: 3, scrollLine: 3 });
  moveSelectFocus(state, -3); // 选 user + tool + answer（从行 1? 实际 lines: 0 thinking,1 user,2 tool,3 answer）
  assert.equal(state.kbSelect?.focus, 0);
  moveSelectFocus(state, 3); // 回 answer
  // 全选 0..3
  state.kbSelect = { anchor: 0, focus: 3, scrollLine: null };
  const md = selectionMarkdown(state);
  assert.ok(md.includes('思考里也有关键词 keyword'));
  assert.ok(md.includes('请找 Keyword 两次：keyword'));
  assert.ok(md.includes('Read foo.ts'));
  assert.ok(md.includes('**粗体**') && md.includes('```js'));
  const html = selectionHtml(state);
  assert.ok(html.includes('<p>请找 Keyword 两次：keyword</p>'));
  assert.ok(html.includes('<h2>标题</h2>') && html.includes('<strong>粗体</strong>') && html.includes('<pre><code class="language-js">'));
  assert.ok(html.includes('<p>Read foo.ts</p>'));
  // 仅 answer 行（行 3）
  state.kbSelect = { anchor: 3, focus: 3, scrollLine: null };
  const copied = copySelection(state, 'markdown');
  assert.equal(copied.lines, 1);
  assert.ok(copied.text.startsWith('## 标题'));
  const htmlOnly = copySelection(state, 'html');
  assert.ok(htmlOnly.text.startsWith('<h2>标题</h2>'));
});

test('原始输出模式 + 查找/选区高亮 + 目标行滚动（buildBody / computeRows）', () => {
  const state = stateWithTranscript();
  // 正常模式：answer 经过 Markdown 渲染（不出现原始 ** 标记）
  const normalRows = buildBody(state, 80);
  assert.ok(normalRows.some((r) => r.text.includes('标题')) && !normalRows.some((r) => r.text.includes('## 标题')));
  // raw 模式：answer 直接输出源文本，保留 Markdown 标记
  state.rawMode = true;
  const rawRows = buildBody(state, 80);
  assert.ok(rawRows.some((r) => r.text.includes('## 标题')) && rawRows.some((r) => r.text.includes('**粗体**')));
  state.rawMode = false;

  // 查找命中高亮：answer 行命中 query 的行 chunks 带背景色；当前匹配行与普通匹配行颜色不同
  const spans: { start: number; end: number }[] = [];
  const body = buildBody(state, 80, spans);
  assert.equal(spans.length, state.lines.length);
  assert.ok(spans[3]!.end > spans[3]!.start);
  openFindState(state);
  for (const ch of 'keyword') handleFindKey(fakeKey(ch, ch), state);
  const rows = computeRows(state, { height: 12, width: 80 }, { withInput: false });
  const highlighted = rows.filter((r) => (r.chunks ?? []).some((c) => c.bg));
  assert.ok(highlighted.length >= 2, `应高亮 user/answer 命中行，实际 ${highlighted.length}`);
  assert.equal(state.find?.scrollLine, null, '渲染后消费 scrollLine');
  // 键盘选区高亮：整行选中带 selBg
  state.find = null;
  state.kbSelect = { anchor: 3, focus: 3, scrollLine: null };
  const selRows = computeRows(state, { height: 12, width: 80 }, { withInput: false });
  assert.ok(selRows.some((r) => (r.chunks ?? []).some((c) => c.bg)), '选区行应有高亮背景');
});
