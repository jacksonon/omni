import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { activeSnapshot, approvals, asks, cancelPending, clearSessionApprovals, clearReadWebNotifications, currentEventSeq, emitEvent, eventsSince, isSessionApprovalRemembered, listWebNotifications, markWebNotificationsRead, pendingRegistry, pendingSnapshot, pushWebNotificationRecord, reloadWebNotificationsFromDiskForTest, rememberSessionApproval, resetWebNotificationsForTest, sessionApprovalKeys, syncWebNotificationsFromDisk, webNotificationsFile } from './state.js';

// 隔离通知落盘文件，避免测试写入真实 ~/.config（首次通知读写时才解析路径）
const stateTestDir = mkdtempSync(path.join(os.tmpdir(), 'omni-state-test-'));
process.env.OMNI_NOTIFICATIONS_FILE = path.join(stateTestDir, 'notifications.json');
after(() => {
  delete process.env.OMNI_NOTIFICATIONS_FILE;
  rmSync(stateTestDir, { recursive: true, force: true });
});
import { withCurrentOutput, routingOutput } from './routing-output.js';
import { WebOutput } from './output.js';

test('event cursors report replay gaps and retain current streaming snapshot', () => {
  const before = currentEventSeq();
  emitEvent('user.message', { sessionId: 'snapshot-test', text: 'hello' });
  emitEvent('thinking.chunk', { sessionId: 'snapshot-test', text: 'working' });
  assert.equal(activeSnapshot().find((s) => s.sessionId === 'snapshot-test')?.thinking, 'working');
  assert.equal(eventsSince(before).events.filter(e => e.type !== 'pet.changed').length, 2);
  for (let i = 0; i < 1001; i++) emitEvent('meta.add', { sessionId: 'snapshot-test', text: String(i) });
  assert.equal(eventsSince(before).reset, true);
  assert.equal(eventsSince(currentEventSeq() + 100).reset, true);
  emitEvent('run.end', { sessionId: 'snapshot-test', reason: 'completed' });
  assert.equal(activeSnapshot().some((s) => s.sessionId === 'snapshot-test'), false);
});

test('pending snapshot is serializable and cancellation releases only its session', async () => {
  const request = { tool: 'run_command', summary: 'example', reason: 'test' };
  const a = pendingRegistry.addApproval('cancel-me', request);
  const b = pendingRegistry.addAsk('cancel-me', 'Question?', ['yes'], false);
  const other = pendingRegistry.addApproval('keep-me', request);
  const snap = JSON.parse(JSON.stringify(pendingSnapshot()));
  assert.equal(snap.approvals[0].summary, 'example');
  assert.equal(snap.asks[0].question, 'Question?');
  cancelPending('cancel-me');
  assert.equal(await a, false);
  assert.equal(await b, null);
  assert.equal(asks.size, 0);
  assert.equal(approvals.size, 1);
  cancelPending('keep-me');
  assert.equal(await other, false);
});

test('concurrent async tool callbacks keep their own approval session', async () => {
  const seen: string[] = [];
  const pending = {
    addApproval: async (sessionId: string) => { seen.push(sessionId); return true; },
    addAsk: async () => null,
  };
  const first = new WebOutput('first', () => {}, pending);
  const second = new WebOutput('second', () => {}, pending);
  let release!: () => void;
  const wait = new Promise<void>((r) => { release = r; });
  const req = { tool: 'run_command', summary: '', reason: '' };
  const a = withCurrentOutput(first, async () => { await wait; return routingOutput.requestApproval(req); });
  const b = withCurrentOutput(second, async () => { release(); return routingOutput.requestApproval(req); });
  assert.deepEqual(await Promise.all([a, b]), [true, true]);
  assert.deepEqual(seen.sort(), ['first', 'second']);
});

test('multi-question ask pending snapshot retains questions and resolves answers; session approval memory auto-allows', async () => {
  const before = currentEventSeq();
  const questions = [
    { question: 'Q1', header: 'H1', options: [{ label: 'A', description: 'desc A' }, { label: 'B' }], multiple: false },
    { question: 'Q2', header: 'H2', options: [{ label: 'C' }, { label: 'D' }], multiple: true },
  ];
  const p = pendingRegistry.addAskQuestions!('multi-ask', questions);
  const snap = pendingSnapshot();
  const ask = snap.asks.find((item: any) => item.sessionId === 'multi-ask') as any;
  assert.equal(ask.questions.length, 2);
  assert.equal(ask.questions[0].options[0].description, 'desc A');
  assert.equal(ask.question, 'Q1');
  const ev = eventsSince(before).events.find((e) => e.type === 'ask.request' && e.data.sessionId === 'multi-ask');
  assert.equal((ev?.data.questions as any[])?.length, 2);
  const entry = [...asks.entries()].find(([, v]) => v.sessionId === 'multi-ask');
  assert.ok(entry);
  asks.delete(entry![0]);
  entry![1].resolve({ choice: 'A、C、D', custom: false, choices: ['A', 'C', 'D'], answers: [['A'], ['C', 'D']] });
  const result = await p;
  assert.deepEqual(result?.answers, [['A'], ['C', 'D']]);

  const req = { tool: 'run_command', summary: '$ echo hi', reason: 'test' };
  assert.equal(isSessionApprovalRemembered('mem-approval', req), false);
  rememberSessionApproval('mem-approval', req);
  assert.equal(isSessionApprovalRemembered('mem-approval', req), true);
  assert.equal(sessionApprovalKeys.get('mem-approval')?.size, 1);
  const beforeEvents = currentEventSeq();
  const remembered = await pendingRegistry.addApproval('mem-approval', req);
  assert.equal(remembered, true);
  assert.equal(approvals.size, 0);
  assert.equal(eventsSince(beforeEvents).events.some((e) => e.type === 'approval.request' && e.data.sessionId === 'mem-approval'), false);
  clearSessionApprovals('mem-approval');
  assert.equal(isSessionApprovalRemembered('mem-approval', req), false);
  const pending = pendingRegistry.addApproval('mem-approval', req);
  assert.equal(approvals.size, 1);
  cancelPending('mem-approval');
  assert.equal(await pending, false);
});

test('server notifications: event hook 自动通知/去重/审批已读/clear-read + SSE notifications.updated 事件', () => {
  resetWebNotificationsForTest();
  try {
    const before = currentEventSeq();
    emitEvent('run.end', { sessionId: 'notif-session', reason: 'completed' });
    const done = listWebNotifications().find((n) => n.category === 'done' && n.sessionId === 'notif-session');
    assert.ok(done);
    assert.equal(done!.read, false);
    assert.equal(done!.notifKey, 'notif.doneText');
    assert.ok(done!.key?.includes(':done'));
    assert.ok(eventsSince(before).events.some((e) => e.type === 'notifications.updated' && Array.isArray((e.data as any).notifications)));

    // 同 key 幂等 + read=true 补记已读
    const dup = pushWebNotificationRecord({ category: 'done', sessionId: 'notif-session', text: 'duplicate', key: done!.key, read: true });
    assert.equal(dup.created, false);
    assert.equal(dup.changed, true);
    assert.equal(dup.notification.id, done!.id);
    assert.equal(listWebNotifications().filter((n) => n.key === done!.key).length, 1);
    assert.equal(listWebNotifications().find((n) => n.id === done!.id)?.read, true);

    emitEvent('approval.request', { sessionId: 'notif-session', approvalId: 'ap-notif-1', tool: 'run_command', summary: '$ ls', reason: 'x' });
    const perm = listWebNotifications().find((n) => n.category === 'permission' && n.refId === 'ap-notif-1');
    assert.ok(perm);
    assert.equal(perm!.read, false);
    assert.equal(perm!.key, 'ref:approval:ap-notif-1');
    assert.equal(perm!.notifKey, 'notif.permissionText');
    assert.equal(markWebNotificationsRead({ refId: 'ap-notif-1' }), 1);
    assert.equal(listWebNotifications().find((n) => n.refId === 'ap-notif-1')?.read, true);

    emitEvent('ask.request', { sessionId: 'notif-session', askId: 'ask-notif-1', question: 'Q?', options: ['A'], multiple: false });
    const ask = listWebNotifications().find((n) => n.category === 'question' && n.refId === 'ask-notif-1');
    assert.ok(ask && ask!.read === false);
    emitEvent('ask.resolved', { sessionId: 'notif-session', askId: 'ask-notif-1', choices: ['A'] });
    assert.equal(listWebNotifications().find((n) => n.refId === 'ask-notif-1')?.read, true);

    // 清除已读（done 已读、permission/ask 已读；全部被清）
    const removed = clearReadWebNotifications();
    assert.ok(removed >= 3);
    assert.equal(listWebNotifications().every((n) => !n.read), true);
  } finally {
    resetWebNotificationsForTest();
  }
});
test('服务端通知落盘：重启恢复/已读持久化/跨进程磁盘合并（syncWebNotificationsFromDisk）与损坏降级', () => {
  resetWebNotificationsForTest();
  try {
    const created = pushWebNotificationRecord({ category: 'done', sessionId: 'persist-a', text: '落盘完成', key: 'persist:done:1', notifKey: 'notif.doneText' });
    assert.equal(created.created, true);
    const perm = pushWebNotificationRecord({ category: 'permission', sessionId: 'persist-a', refId: 'ap-persist', text: 'run_command: $ ls', key: 'ref:approval:ap-persist' });
    assert.equal(perm.created, true);
    const diskFile = webNotificationsFile();
    const disk = JSON.parse(readFileSync(diskFile, 'utf8'));
    assert.equal(disk.version, 1);
    assert.equal(disk.notifications.length, 2);
    assert.equal(disk.notifications[0].key, 'ref:approval:ap-persist');
    // 模拟进程重启：内存清空后从磁盘恢复（含 seq，id 递增不冲突）
    reloadWebNotificationsFromDiskForTest();
    const restored = listWebNotifications();
    assert.equal(restored.length, 2);
    assert.deepEqual(restored.map((n) => n.key), ['ref:approval:ap-persist', 'persist:done:1']);
    assert.equal(restored[0].refId, 'ap-persist');
    assert.equal(markWebNotificationsRead({ refId: 'ap-persist' }), 1);
    reloadWebNotificationsFromDiskForTest();
    assert.equal(listWebNotifications().find((n) => n.refId === 'ap-persist')?.read, true);

    // 模拟其它工作区 worker 写入磁盘：本地 sync 发现变化并合并，读取到新通知
    const external = JSON.parse(readFileSync(diskFile, 'utf8'));
    external.seq = Math.max(Number(external.seq) || 0, 40) + 1;
    external.notifications.unshift({
      id: external.seq, category: 'question', sessionId: 'worker-b', sessionTitle: 'B 工作区', text: 'B 提问', ts: Date.now(), read: false,
      refId: 'ask-b-1', key: 'ref:ask:ask-b-1', notifKey: 'notif.questionText', notifParams: { question: 'B 提问' },
    });
    writeFileSync(diskFile, JSON.stringify(external, null, 2) + '\n');
    assert.equal(syncWebNotificationsFromDisk(), true);
    const merged = listWebNotifications();
    assert.equal(merged.length, 3);
    assert.equal(merged[0].key, 'ref:ask:ask-b-1');
    assert.equal(merged[0].sessionTitle, 'B 工作区');
    // 再次 sync 无变化
    assert.equal(syncWebNotificationsFromDisk(), false);
    // 新写入复用了外部 worker 的 seq（id 不冲突）
    const next = pushWebNotificationRecord({ category: 'info', sessionId: 'worker-a', text: 'A 新通知', key: 'persist:info:2' });
    assert.ok(next.notification.id > 41);

    // 磁盘损坏：解析失败不抛错，保留现有内存
    writeFileSync(diskFile, '{broken json');
    assert.equal(syncWebNotificationsFromDisk(), false);
    assert.ok(listWebNotifications().length >= 3);
  } finally {
    resetWebNotificationsForTest();
  }
});


test('pendingRegistry.addApproval timeoutMs：无人响应超时拒绝并带 feedback + approval.resolved(timeout) 广播；及时响应清理定时器', async () => {
  const before = currentEventSeq();
  const p = pendingRegistry.addApproval('timeout-me', { tool: 'run_command', summary: '$ echo slow', reason: 'ask 模式' }, { timeoutMs: 30 });
  const result = await p;
  assert.equal(typeof result, 'object');
  assert.equal((result as { allow?: boolean }).allow, false);
  assert.ok(String((result as { feedback?: string }).feedback).includes('超时'));
  assert.equal(approvals.has('timeout-me'), false);
  assert.equal(approvals.size, 0);
  const resolved = eventsSince(before).events.find((e) => e.type === 'approval.resolved' && e.data.sessionId === 'timeout-me');
  assert.equal(resolved?.data.allow, false);
  assert.equal(resolved?.data.timeout, true);
  assert.ok(String(resolved?.data.feedback).includes('超时'));

  // 及时 resolve 后定时器被清理：不再重复广播 timeout resolved
  const before2 = currentEventSeq();
  const p2 = pendingRegistry.addApproval('fast-me', { tool: 'run_command', summary: '$ echo fast', reason: 'ask 模式' }, { timeoutMs: 40 });
  const entry = [...approvals.entries()].find(([, v]) => v.sessionId === 'fast-me');
  assert.ok(entry);
  approvals.delete(entry![0]);
  entry![1].resolve(true);
  assert.equal(await p2, true);
  await new Promise((r) => setTimeout(r, 70));
  assert.equal(eventsSince(before2).events.some((e) => e.type === 'approval.resolved' && e.data.sessionId === 'fast-me' && e.data.timeout === true), false);
  assert.equal(approvals.size, 0);
});
