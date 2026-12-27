import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildAskResult,
  createAskUserTool,
  formatAskAnswersResult,
  legacyAskQuestions,
  normalizeAskQuestions,
  type AskQuestion,
} from './ask.js';

const multiQuestions: AskQuestion[] = [
  {
    question: '选择执行环境',
    header: '环境',
    options: [{ label: '本地', description: '本机运行' }, { label: '远程', description: '远端运行' }],
    multiple: false,
  },
  {
    question: '选择启用的检查',
    header: '检查',
    options: [{ label: '测试' }, { label: 'Lint' }],
    multiple: true,
  },
];

test('normalizeAskQuestions: 旧单问题校验/字符串选项/兼容错误', () => {
  const err = normalizeAskQuestions({ question: 'q', options: ['only-one'] });
  assert.ok('error' in err && err.error.includes('错误'));
  const ok = normalizeAskQuestions({ question: ' q ', options: ['a', { label: 'b' }], multiple: true });
  assert.ok(!('error' in ok));
  assert.equal(ok.legacy, true);
  assert.equal(ok.questions.length, 1);
  assert.equal(ok.questions[0]!.question, ' q ');
  assert.deepEqual(ok.questions[0]!.options.map((o) => o.label), ['a', 'b']);
  assert.equal(ok.questions[0]!.multiple, true);
  assert.equal(ok.questions[0]!.custom, true);
});

test('normalizeAskQuestions: questions 数组（header/描述/多选/自定义/过滤空项/截断）', () => {
  const norm = normalizeAskQuestions({
    questions: [
      {
        question: '选环境',
        header: '环境标签超长会被截断到三十字符以内的一个非常非常长的标签',
        options: [{ label: '本地', description: '本机' }, '远程'],
        multiple: false,
      },
      { question: '' },
      { question: '自由输入', options: [], custom: false },
    ],
  });
  assert.ok(!('error' in norm));
  assert.equal(norm.legacy, false);
  assert.equal(norm.questions.length, 2);
  assert.ok(norm.questions[0]!.header!.length > 20 && norm.questions[0]!.header!.length <= 30);
  assert.deepEqual(norm.questions[0]!.options, [
    { label: '本地', description: '本机' },
    { label: '远程' },
  ]);
  assert.equal(norm.questions[1]!.options.length, 0);
  assert.equal(norm.questions[1]!.custom, false);
  const empty = normalizeAskQuestions({ questions: [{ question: '' }] });
  assert.ok('error' in empty);
});

test('buildAskResult / legacyAskQuestions / formatAskAnswersResult', () => {
  assert.deepEqual(legacyAskQuestions('q', ['a', 'b'], false)[0]!.options, [{ label: 'a' }, { label: 'b' }]);
  const result = buildAskResult(multiQuestions, [['本地'], ['测试', 'Lint']]);
  assert.deepEqual(result.answers, [['本地'], ['测试', 'Lint']]);
  assert.deepEqual(result.choices, ['本地', '测试', 'Lint']);
  assert.equal(result.choice, '本地、测试、Lint');
  assert.equal(result.custom, false);
  const custom = buildAskResult(multiQuestions, [['自定义环境'], []]);
  assert.equal(custom.custom, true);
  assert.equal(
    formatAskAnswersResult(multiQuestions, [['本地'], ['测试', 'Lint']]),
    'User has answered your questions: "选择执行环境"="本地", "选择启用的检查"="测试, Lint". You can now continue with the user\'s answers in mind.'
  );
  assert.equal(
    formatAskAnswersResult(multiQuestions, [[], []]),
    'User has answered your questions: "选择执行环境"="Unanswered", "选择启用的检查"="Unanswered". You can now continue with the user\'s answers in mind.'
  );
});

test('createAskUserTool: 旧版路径保持 askUser 三参调用与原有中文结果', async () => {
  let seen: { q: string; options: string[]; multiple: boolean } | null = null;
  const tool = createAskUserTool(async (q, options, multiple) => {
    seen = { q, options, multiple };
    return { choice: 'b', custom: false, choices: ['b'] };
  });
  const out = await tool.execute({ question: 'q', options: ['a', 'b', 'c'], multiple: true });
  assert.equal(out, '用户选择了选项：b');
  assert.deepEqual(seen, { q: 'q', options: ['a', 'b', 'c'], multiple: true });
  const custom = await createAskUserTool(async () => ({ choice: '自定义', custom: true, choices: ['自定义'] }))
    .execute({ question: 'q', options: ['a', 'b'] });
  assert.equal(custom, '用户选择了：自定义（含自定义输入）');
  const cancelled = await createAskUserTool(async () => null).execute({ question: 'q', options: ['a', 'b'] });
  assert.ok(cancelled.includes('用户取消'));
  const noUi = await createAskUserTool(undefined).execute({ question: 'q', options: ['a', 'b'] });
  assert.ok(noUi.includes('无法输入'));
});

test('createAskUserTool: questions 批量走 askQuestions 并返回逐题答案', async () => {
  const asked: AskQuestion[] = [];
  const tool = createAskUserTool(undefined, async (questions) => {
    asked.push(...questions);
    return buildAskResult(questions, [['本地'], ['测试', 'Lint']]);
  });
  const out = await tool.execute({
    questions: [
      { question: '选择执行环境', header: '环境', options: [{ label: '本地', description: '本机' }, { label: '远程' }] },
      { question: '选择启用的检查', options: [{ label: '测试' }, { label: 'Lint' }], multiple: true },
    ],
  });
  assert.equal(out, 'User has answered your questions: "选择执行环境"="本地", "选择启用的检查"="测试, Lint". You can now continue with the user\'s answers in mind.');
  assert.equal(asked.length, 2);
  assert.equal(asked[0]!.header, '环境');
  assert.equal(asked[0]!.options[0]!.description, '本机');
  assert.equal(asked[1]!.multiple, true);
});

test('createAskUserTool: 无 askQuestions 时按旧 UI 逐题串行 askUser 并汇总 answers', async () => {
  const calls: string[] = [];
  const tool = createAskUserTool(async (q, options, multiple) => {
    calls.push(`${q}:${options.join('|')}:${multiple}`);
    if (options.length === 0) return { choice: '自由文本', custom: true, choices: ['自由文本'] };
    return { choice: options[0]!, custom: false, choices: [options[0]!] };
  });
  const out = await tool.execute({
    questions: [
      { question: 'Q1', options: [{ label: 'A' }, { label: 'B' }] },
      { question: 'Q2', options: [] },
    ],
  });
  assert.deepEqual(calls, ['Q1:A|B:false', 'Q2::false']);
  assert.ok(out.includes('"Q1"="A"'));
  assert.ok(out.includes('"Q2"="自由文本"'));
  const cancelTool = createAskUserTool(async (q) => (q === 'Q2' ? null : { choice: 'A', custom: false, choices: ['A'] }));
  const cancelled = await cancelTool.execute({
    questions: [
      { question: 'Q1', options: [{ label: 'A' }] },
      { question: 'Q2', options: [{ label: 'B' }] },
    ],
  });
  assert.ok(cancelled.includes('用户取消'));
  const emptyQuestions = await tool.execute({ questions: [] });
  assert.ok(emptyQuestions.includes('错误'));
});
