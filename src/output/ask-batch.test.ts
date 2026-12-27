import test from 'node:test';
import assert from 'node:assert/strict';
import { MiniOutput } from './mini.js';
import { ConsoleOutput } from './console.js';
import type { AskQuestion } from '../tools/ask.js';

const questions: AskQuestion[] = [
  {
    question: '选择执行环境', header: '环境',
    options: [{ label: '本地', description: '本机运行' }, { label: '远程', description: '远端运行' }],
    multiple: false,
  },
  {
    question: '选择启用的检查', header: '检查',
    options: [{ label: '测试' }, { label: 'Lint' }],
    multiple: true,
  },
];

test('MiniOutput.askQuestions 逐题展示进度/header/描述并汇总 answers 矩阵', async () => {
  const out = new MiniOutput({ showThinking: false, stream: true });
  const calls: Array<{ question: string; options: string[]; multiple: boolean; descriptions?: (string | undefined)[] }> = [];
  (out as unknown as { promptAskUser: (...args: any[]) => Promise<any> }).promptAskUser = async (
    question: string, options: string[], multiple: boolean, _signal?: AbortSignal, descriptions?: (string | undefined)[]
  ) => {
    calls.push({ question, options, multiple, descriptions });
    if (question.includes('选择执行环境')) return { choice: '本地', custom: false, choices: ['本地'] };
    return { choice: '测试、Lint', custom: false, choices: ['测试', 'Lint'] };
  };
  const res = await out.askQuestions(questions);
  assert.equal(calls.length, 2);
  assert.equal(calls[0]!.question, '[1/2 · 环境] 选择执行环境');
  assert.deepEqual(calls[0]!.options, ['本地', '远程']);
  assert.deepEqual(calls[0]!.descriptions, ['本机运行', '远端运行']);
  assert.equal(calls[0]!.multiple, false);
  assert.equal(calls[1]!.question, '[2/2 · 检查] 选择启用的检查');
  assert.equal(calls[1]!.multiple, true);
  assert.deepEqual(res?.answers, [['本地'], ['测试', 'Lint']]);
  assert.deepEqual(res?.choices, ['本地', '测试', 'Lint']);

  // 任一道取消 → 整个批量取消（null）
  (out as unknown as { promptAskUser: (...args: any[]) => Promise<any> }).promptAskUser = async (question: string) =>
    question.includes('选择执行环境') ? { choice: '本地', custom: false, choices: ['本地'] } : null;
  assert.equal(await out.askQuestions(questions), null);
});

test('ConsoleOutput.askQuestions 逐题 readline 并汇总 answers（取消返回 null）', async () => {
  const out = new ConsoleOutput({ showThinking: false, stream: true });
  const calls: Array<{ question: string; options: string[]; descriptions?: (string | undefined)[] }> = [];
  (out as unknown as { promptAskUser: (...args: any[]) => Promise<any> }).promptAskUser = async (
    question: string, options: string[], _multiple: boolean, _signal?: AbortSignal, descriptions?: (string | undefined)[]
  ) => {
    calls.push({ question, options, descriptions });
    if (question.includes('选择执行环境')) return { choice: '远程', custom: false, choices: ['远程'] };
    return { choice: 'Lint', custom: false, choices: ['Lint'] };
  };
  const res = await out.askQuestions(questions);
  assert.equal(calls.length, 2);
  assert.equal(calls[0]!.question, '[1/2 · 环境] 选择执行环境');
  assert.deepEqual(calls[0]!.descriptions, ['本机运行', '远端运行']);
  assert.equal(calls[1]!.question, '[2/2 · 检查] 选择启用的检查');
  assert.deepEqual(res?.answers, [['远程'], ['Lint']]);

  (out as unknown as { promptAskUser: (...args: any[]) => Promise<any> }).promptAskUser = async () => null;
  assert.equal(await out.askQuestions(questions), null);
});
