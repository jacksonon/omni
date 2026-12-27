import test from 'node:test';
import assert from 'node:assert/strict';
import { TuiOutput } from './output.js';
import { createTuiState } from './state.js';

function fakeSession() {
  return {
    paint: async () => {},
    stop: async () => {},
    input: null,
    onKeyPress: () => () => {},
  } as never;
}

test('TuiOutput onAttention：done/error/permission/question 触发终端 attention 钩子', async () => {
  const state = createTuiState();
  state.sessionTitle = '测试会话';
  const out = new TuiOutput(state, { showThinking: true }, fakeSession());
  const events: Array<{ kind: string; message: string; title?: string }> = [];
  out.onAttention = (ev) => events.push(ev);

  out.notifyTurnDone();
  assert.deepEqual(events.at(-1), { kind: 'done', message: '本轮完成', title: '测试会话' });
  out.onRequestFailed(new Error('boom'));
  assert.equal(events.at(-1)?.kind, 'error');
  assert.ok(events.at(-1)?.message.includes('boom'));
  assert.equal(events.at(-1)?.title, '测试会话');

  const approvalPromise = out.requestApproval({ tool: 'run_command', summary: '$ ls', reason: 'test' });
  assert.equal(events.at(-1)?.kind, 'permission');
  assert.ok(events.at(-1)?.message.includes('run_command'));
  assert.ok(state.approval);
  state.approvalResolve?.(false);
  assert.equal(await approvalPromise, false);

  const askPromise = out.askUser('选哪个？', ['A', 'B'], false);
  assert.equal(events.at(-1)?.kind, 'question');
  assert.ok(events.at(-1)?.message.includes('选哪个？'));
  assert.ok(state.ask);
  state.askResolve?.(null);
  assert.equal(await askPromise, null);
  assert.equal(events.filter((e) => e.kind === 'done').length, 1);
});
