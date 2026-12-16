/**
 * /copy 目标提取单测：整条回复、fenced code、blockquote、CRLF、嵌套/连续引用与 Unicode。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  copyCharCount,
  copyTargetLabel,
  extractCopyTargets,
  type CopyTarget,
} from './copy-targets.js';

const withoutReply = (markdown: string): CopyTarget[] => extractCopyTargets(markdown, { includeReply: false });

test('copy targets：空白回复返回空列表；普通回复默认把整条原文作为第一个目标', () => {
  assert.deepEqual(extractCopyTargets(''), []);
  assert.deepEqual(extractCopyTargets('  \r\n\t'), []);
  assert.deepEqual(extractCopyTargets('plain', { includeReply: false }), []);

  const markdown = '  第一行 😀\n第二行\n';
  assert.deepEqual(extractCopyTargets(markdown), [{
    id: 'reply',
    kind: 'reply',
    index: 0,
    label: '整条回复',
    text: markdown,
    chars: 12,
  }]);
});

test('copy targets：反引号与波浪线 fenced code 提取语言首 token 并保留内容', () => {
  const markdown = [
    '```python title=example',
    "print('hi')",
    '```',
    '',
    '~~~',
    'plain()',
    '~~~',
    '',
    '````md,ignored',
    '```',
    'inside',
    '````',
    '',
  ].join('\n');
  const targets = withoutReply(markdown);
  assert.deepEqual(targets, [
    {
      id: 'code-1',
      kind: 'code',
      index: 1,
      language: 'python',
      label: 'python 代码 1',
      text: "print('hi')\n",
      chars: 12,
    },
    {
      id: 'code-2',
      kind: 'code',
      index: 2,
      label: '代码块 2',
      text: 'plain()\n',
      chars: 8,
    },
    {
      id: 'code-3',
      kind: 'code',
      index: 3,
      language: 'md',
      label: 'md 代码 3',
      text: '```\ninside\n',
      chars: 11,
    },
  ]);
});

test('copy targets：3+ 围栏长度、缩进与 info 合法性按 Markdown 规则判定', () => {
  const markdown = [
    '   ```ts',
    '  const x = 1;  ',
    '   ```',
    '',
    '    ```js',
    '    indented()',
    '    ```',
    '',
    '```has`tick',
    'not a fence',
    '',
    '~~~ts title="x"',
    '```js',
    'tilde content',
    '~~~~',
    '',
  ].join('\n');
  const targets = withoutReply(markdown);
  assert.equal(targets.length, 2);
  assert.deepEqual(targets[0], {
    id: 'code-1',
    kind: 'code',
    index: 1,
    language: 'ts',
    label: 'ts 代码 1',
    text: '  const x = 1;  \n',
    chars: 17,
  });
  // `~~~` 内的 ``` 与过短/带 info 的 closing fence 都只是内容；~~~~ 才闭合。
  assert.deepEqual(targets[1], {
    id: 'code-2',
    kind: 'code',
    index: 2,
    language: 'ts',
    label: 'ts 代码 2',
    text: '```js\ntilde content\n',
    chars: 20,
  });
});

test('copy targets：未闭合 fence 延续到容器末尾，CRLF 原样保留', () => {
  const unclosed = withoutReply('```ts\nconst x = 1;\n');
  assert.deepEqual(unclosed, [{
    id: 'code-1',
    kind: 'code',
    index: 1,
    language: 'ts',
    label: 'ts 代码 1',
    text: 'const x = 1;\n',
    chars: 13,
  }]);

  const crlf = withoutReply('```powershell\r\nGet-Item .\r\nWrite-Output ok\r\n```\r\n');
  assert.deepEqual(crlf, [{
    id: 'code-1',
    kind: 'code',
    index: 1,
    language: 'powershell',
    label: 'powershell 代码 1',
    text: 'Get-Item .\r\nWrite-Output ok\r\n',
    chars: 29,
  }]);

  assert.deepEqual(withoutReply('```\n```'), [{
    id: 'code-1',
    kind: 'code',
    index: 1,
    label: '代码块 1',
    text: '',
    chars: 0,
  }]);
});

test('copy targets：嵌套引用只生成一个外层引用目标，内部代码同样可复制', () => {
  const markdown = '> outer **bold**\n> > inner *quote*\n> ```sh\n> nested()\n> ```\n';
  assert.deepEqual(withoutReply(markdown), [
    {
      id: 'quote-1',
      kind: 'quote',
      index: 1,
      label: '引用 1',
      text: 'outer **bold**\n> inner *quote*\n```sh\nnested()\n```\n',
      chars: 50,
    },
    {
      id: 'code-1',
      kind: 'code',
      index: 1,
      language: 'sh',
      label: 'sh 代码 1',
      text: 'nested()\n',
      chars: 9,
    },
  ]);
});

test('copy targets：连续引用合并，空行分隔的引用分开；空/纯代码引用不生成重复目标', () => {
  const targets = withoutReply([
    '> first',
    '> second',
    '>',
    '> fourth',
    '',
    '> third',
    '',
    '>',
    '',
    '> ```js',
    '> onlyCode()',
    '> ```',
    '',
  ].join('\n'));
  assert.deepEqual(targets, [
    {
      id: 'quote-1',
      kind: 'quote',
      index: 1,
      label: '引用 1',
      text: 'first\nsecond\n\nfourth\n',
      chars: 21,
    },
    {
      id: 'quote-2',
      kind: 'quote',
      index: 2,
      label: '引用 2',
      text: 'third\n',
      chars: 6,
    },
    {
      id: 'code-1',
      kind: 'code',
      index: 1,
      language: 'js',
      label: 'js 代码 1',
      text: 'onlyCode()\n',
      chars: 11,
    },
  ]);
});

test('copy targets：引用中的 CRLF 与 Unicode 保留，源码顺序稳定', () => {
  const markdown = '```ts\n前\n```\n\n> 你好 \r\n>> 世界 😀\r\n\r\n> 第二段\n';
  assert.deepEqual(withoutReply(markdown), [
    {
      id: 'code-1',
      kind: 'code',
      index: 1,
      language: 'ts',
      label: 'ts 代码 1',
      text: '前\n',
      chars: 2,
    },
    {
      id: 'quote-1',
      kind: 'quote',
      index: 1,
      label: '引用 1',
      text: '你好 \r\n> 世界 😀\r\n',
      chars: 13,
    },
    {
      id: 'quote-2',
      kind: 'quote',
      index: 2,
      label: '引用 2',
      text: '第二段\n',
      chars: 4,
    },
  ]);
});

test('copy targets：字符统计与短标签辅助', () => {
  assert.equal(copyCharCount(''), 0);
  assert.equal(copyCharCount('abc'), 3);
  assert.equal(copyCharCount('你好😀'), 3);
  assert.equal('你好😀'.length, 4);
  assert.equal(copyTargetLabel({ kind: 'reply', index: 0 }), '整条回复');
  assert.equal(copyTargetLabel({ kind: 'code', index: 2, language: 'typescript' }), 'typescript 代码 2');
  assert.equal(copyTargetLabel({ kind: 'code', index: 3, language: '  ' }), '代码块 3');
  assert.equal(copyTargetLabel({ kind: 'quote', index: 4 }), '引用 4');
});

test('copy targets：整条回复与提取目标组合时保持 reply 第一、编号从 1 开始', () => {
  const markdown = '> 引用\n\n```ts\nconst n = 1;\n```\n';
  const targets = extractCopyTargets(markdown);
  assert.deepEqual(targets.map((t) => t.id), ['reply', 'quote-1', 'code-1']);
  assert.equal(targets[0]!.text, markdown);
  assert.equal(targets[1]!.kind, 'quote');
  assert.equal(targets[2]!.kind, 'code');
  assert.equal(targets[2]!.language, 'ts');
});
