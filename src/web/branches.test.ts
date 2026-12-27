import test from 'node:test';
import assert from 'node:assert/strict';
import type { ChatCompletionMessageParam } from 'openai/resources/chat/completions';
import {
  activePath,
  annotateBranchMessages,
  appendTurn,
  buildBranchTree,
  createEditedTurn,
  finalizeReply,
  locateTurnByMessageIndex,
  parseBranchTree,
  prefixMessagesFor,
  replaceSelectedReply,
  selectBranchVersion,
} from './branches.js';

const u = (text: string): ChatCompletionMessageParam => ({ role: 'user', content: text });
const a = (text: string): ChatCompletionMessageParam => ({ role: 'assistant', content: text });

function sampleLinear(): ChatCompletionMessageParam[] {
  return [
    u('q1'),
    { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'run', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: 'c1', content: 'ok' },
    a('a1'),
    u('q2'),
    a('a2'),
  ];
}

test('buildBranchTree + activePath：线性对话按用户轮分组（同轮多 assistant/tool 合并为一个回复版本）', () => {
  const tree = buildBranchTree(sampleLinear());
  const { entries, messages } = activePath(tree);
  assert.equal(entries.length, 2);
  assert.equal(entries[0]!.turn.user.content, 'q1');
  assert.equal(entries[0]!.reply!.messages.length, 3);
  assert.equal(entries[1]!.turn.user.content, 'q2');
  assert.equal(entries[1]!.reply!.messages.length, 1);
  assert.equal(messages.length, 6);
  const ann = annotateBranchMessages(tree);
  assert.equal(ann.get(0)?.kind, 'user');
  assert.equal(ann.get(0)?.count, 1);
  assert.equal(ann.get(3)?.kind, 'assistant'); // 最后一轮回复的末尾 assistant 消息作为版本锚点
  assert.equal(ann.get(5)?.kind, 'assistant');
  assert.equal(ann.get(1), undefined); // 中间工具调用消息不挂版本切换
});

test('编辑用户消息：新建同级 Turn 保留旧分支及其后续子树；切换版本恢复旧路径', () => {
  const tree = buildBranchTree(sampleLinear());
  const { entries } = activePath(tree);
  const targetQ1 = entries[0]!.turn.id;
  const oldTurn = targetQ1;
  // 编辑 q1 → 新 Turn T_new（根级同级）
  const newTurn = createEditedTurn(tree, targetQ1, u('q1-edited'))!;
  assert.ok(newTurn);
  assert.equal(tree.turns[newTurn]!.parentReplyId, null);
  const newReply = finalizeReply(tree, newTurn, [a('a1-edited')])!;
  assert.ok(newReply);
  assert.equal(activePath(tree).messages.map((m) => (m as any).content ?? m.role).join('|'), 'q1-edited|a1-edited');
  // 版本信息：用户消息有 2 个根版本（旧 q1 + 新 q1-edited），新回答 1 个版本
  let ann = annotateBranchMessages(tree);
  assert.equal(ann.get(0)?.count, 2);
  assert.equal(ann.get(0)?.index, 1);
  assert.equal(ann.get(1)?.kind, 'assistant');
  assert.equal(ann.get(1)?.count, 1);
  // 切回旧 q1 版本：恢复 q1 + a1 + q2 + a2 完整旧后续
  assert.equal(selectBranchVersion(tree, oldTurn), true);
  assert.deepEqual(activePath(tree).messages.map((m) => (m as any).content ?? m.role), ['q1', 'assistant', 'ok', 'a1', 'q2', 'a2']);
  ann = annotateBranchMessages(tree);
  assert.equal(ann.get(0)?.index, 0);
  assert.equal(ann.get(0)?.count, 2);
  // 切回新版本
  assert.equal(selectBranchVersion(tree, newTurn), true);
  assert.deepEqual(activePath(tree).messages.map((m) => (m as any).content), ['q1-edited', 'a1-edited']);
});

test('重新生成回答：同一 Turn 新增回复版本（旧回答保留），切换恢复旧回答及其子分支', () => {
  const tree = buildBranchTree(sampleLinear());
  const { entries } = activePath(tree);
  const q1Turn = entries[0]!.turn.id;
  const oldQ2Turn = entries[1]!.turn.id;
  // 重新生成 q1 的回答：新增 reply 版本（q2 仍挂在旧 reply 下）
  const oldReplyId = tree.turns[q1Turn]!.selectedReplyId!;
  const prefix = prefixMessagesFor(tree, q1Turn, true);
  assert.deepEqual(prefix.map((m) => (m as any).content ?? m.role), ['q1']);
  const newReply = finalizeReply(tree, q1Turn, [a('a1-v2')])!;
  assert.equal(tree.turns[q1Turn]!.replies.length, 2);
  assert.equal(tree.turns[q1Turn]!.selectedReplyId, newReply);
  assert.equal(tree.turns[q1Turn]!.replies.find((r) => r.id === oldReplyId)!.selectedChildTurnId, oldQ2Turn);
  assert.deepEqual(activePath(tree).messages.map((m) => (m as any).content), ['q1', 'a1-v2']);
  const ann = annotateBranchMessages(tree);
  assert.equal(ann.get(0)?.count, 1);
  assert.equal(ann.get(1)?.kind, 'assistant');
  assert.equal(ann.get(1)?.count, 2);
  assert.equal(ann.get(1)?.index, 1);
  // 切回旧回答：恢复 q1 + a1 + q2 + a2（旧 reply 的 selectedChildTurnId 仍指向 q2）
  assert.equal(selectBranchVersion(tree, oldReplyId), true);
  assert.deepEqual(activePath(tree).messages.map((m) => (m as any).content ?? m.role), ['q1', 'assistant', 'ok', 'a1', 'q2', 'a2']);
  // locateTurnByMessageIndex：用户消息、回复末尾 assistant 定位到同一 Turn
  assert.deepEqual(locateTurnByMessageIndex(tree, 0), { turnId: q1Turn, kind: 'user' });
  assert.deepEqual(locateTurnByMessageIndex(tree, 3), { turnId: q1Turn, kind: 'assistant' });
  assert.equal(locateTurnByMessageIndex(tree, 2)?.kind, 'other');
});

test('appendTurn + 继续生成替换当前回复内容 + 侧车 parse 往返 + 非法输入', () => {
  const tree = buildBranchTree([u('hello'), a('hi')]);
  const firstTurn = activePath(tree).entries[0]!.turn.id;
  // 继续生成：修改当前选中回复内容，不新增版本
  assert.equal(replaceSelectedReply(tree, firstTurn, [a('hi continued')]), true);
  assert.equal(tree.turns[firstTurn]!.replies.length, 1);
  assert.deepEqual(activePath(tree).messages.map((m) => (m as any).content), ['hello', 'hi continued']);
  // 追加下一轮 Turn
  const next = appendTurn(tree, u('next question'));
  assert.equal(tree.turns[next]!.parentReplyId, tree.turns[firstTurn]!.selectedReplyId);
  finalizeReply(tree, next, [a('next answer')]);
  assert.deepEqual(activePath(tree).messages.map((m) => (m as any).content), ['hello', 'hi continued', 'next question', 'next answer']);
  // 侧车 JSON 往返
  const parsed = parseBranchTree(JSON.stringify(tree));
  assert.ok(parsed);
  assert.deepEqual(activePath(parsed!).messages.map((m) => (m as any).content), ['hello', 'hi continued', 'next question', 'next answer']);
  assert.equal(parseBranchTree('null'), null);
  assert.equal(parseBranchTree('{}'), null);
  // 非法版本切换返回 false
  assert.equal(selectBranchVersion(tree, 'missing'), false);
  assert.equal(createEditedTurn(tree, 'missing', u('x')), null);
});
