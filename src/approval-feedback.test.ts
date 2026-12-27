/**
 * 审批反馈回归（Codex「拒绝并告诉 Codex 该怎么做」对等）：
 * - ApprovalResponse 归一化（boolean 兼容 / 对象拒绝携带 feedback / 异常 fail-safe）
 * - Safety.gate 拒绝原因把 feedback 回传模型（保留默认拒绝文案）
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { Safety, approvalAllowed, approvalFeedback, approvalRememberSession, approvalSessionKey } from './safety/index.js';
import { MiniOutput } from './output/mini.js';
import type { Tool } from './tools/index.js';

const fakeTool: Tool = {
  name: 'write_file',
  description: 'fake write',
  parameters: { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' } } },
  execute: async () => 'ok',
};

const args = { path: 'a.txt', content: 'hello' };

test('审批结果归一化：boolean/对象/空值均 fail-safe', () => {
  assert.equal(approvalAllowed(true), true);
  assert.equal(approvalAllowed(false), false);
  assert.equal(approvalAllowed(null), false);
  assert.equal(approvalAllowed(undefined), false);
  assert.equal(approvalAllowed({ allow: false, feedback: '先跑测试' }), false);
  assert.equal(approvalFeedback({ allow: false, feedback: '  先跑测试  ' }), '先跑测试');
  assert.equal(approvalFeedback(true), '');
  assert.equal(approvalFeedback(false), '');
  assert.equal(approvalFeedback(null), '');
  assert.equal(approvalFeedback({ allow: false }), '');
});

test('Safety.gate：拒绝并附说明 → 拒绝原因包含用户指导（模型可据此自我纠错）', async () => {
  const safety = new Safety({
    tier: 'ask',
    audit: false,
    requestApproval: async () => ({ allow: false, feedback: '请先运行 npm test 再修改' }),
  });
  const gate = await safety.gate(fakeTool, args);
  assert.equal(gate.allow, false);
  assert.ok(gate.reason?.includes('用户拒绝了该操作'));
  assert.ok(gate.reason?.includes('请先运行 npm test 再修改'));
});

test('MiniOutput.requestApproval：拒绝并说明的反馈原样返回给 Safety/主循环', async () => {
  const out = new MiniOutput({ showThinking: false, stream: true });
  (out as unknown as { promptApproval: () => Promise<{ feedback: string }> }).promptApproval = async () => ({
    feedback: '改用 npm test 验证后再改',
  });
  const res = await out.requestApproval({ tool: 'write_file', summary: '← Write a', reason: '确认写入' });
  assert.deepEqual(res, { allow: false, feedback: '改用 npm test 验证后再改' });
  assert.equal(approvalAllowed(res), false);
  assert.equal(approvalFeedback(res), '改用 npm test 验证后再改');
  // 空输入/取消（'deny'）仍是普通拒绝
  (out as unknown as { promptApproval: () => Promise<'deny'> }).promptApproval = async () => 'deny';
  assert.equal(await out.requestApproval({ tool: 'write_file', summary: 'x', reason: 'y' }), false);
});

test('Safety.gate：普通布尔拒绝/允许保持原行为；审批异常 fail-safe 拒绝', async () => {
  const denied = new Safety({ tier: 'ask', audit: false, requestApproval: () => false });
  const g1 = await denied.gate(fakeTool, args);
  assert.equal(g1.allow, false);
  assert.equal(g1.reason, '用户拒绝了该操作');

  const allowed = new Safety({ tier: 'ask', audit: false, requestApproval: () => true });
  const g2 = await allowed.gate(fakeTool, args);
  assert.equal(g2.allow, true);

  const thrown = new Safety({
    tier: 'ask',
    audit: false,
    requestApproval: () => {
      throw new Error('user cancelled');
    },
  });
  const g3 = await thrown.gate(fakeTool, args);
  assert.equal(g3.allow, false);
  assert.equal(g3.reason, '用户拒绝了该操作');
});

test('多决策审批：allow+remember / 拒绝说明 归一化与 Safety 放行语义', async () => {
  assert.equal(approvalAllowed({ allow: true, remember: true }), true);
  assert.equal(approvalRememberSession({ allow: true, remember: true }), true);
  assert.equal(approvalRememberSession({ allow: true }), false);
  assert.equal(approvalRememberSession(true), false);
  assert.equal(approvalRememberSession({ allow: false, remember: true } as never), false);
  assert.equal(approvalAllowed({ allow: false, feedback: 'x' }), false);
  assert.equal(approvalSessionKey('run_command', '  $ echo hi  '), 'run_command::$ echo hi');

  const allowSeen: unknown[] = [];
  const safety = new Safety({
    tier: 'ask',
    audit: false,
    requestApproval: async () => ({ allow: true, remember: true }),
  });
  const gate = await safety.gate(fakeTool, args);
  assert.equal(gate.allow, true);
  allowSeen.push(gate);
  assert.equal(allowSeen.length, 1);
  const denied = await new Safety({
    tier: 'ask', audit: false, requestApproval: async () => ({ allow: false, feedback: '改用 mv' }),
  }).gate(fakeTool, args);
  assert.equal(denied.allow, false);
  assert.ok(denied.reason?.includes('改用 mv'));
});
