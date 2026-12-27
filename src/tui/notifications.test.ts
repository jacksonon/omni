import test from 'node:test';
import assert from 'node:assert/strict';
import {
  clearNotifications,
  createTuiState,
  formatNotificationLine,
  markAllNotificationsRead,
  markNotificationRead,
  markNotificationsReadByRef,
  pushNotification,
  pushNotificationEvent,
  TUI_NOTIFICATION_MAX,
  unreadNotificationCount,
  type TuiNotificationCategory,
} from './state.js';
import { TuiOutput } from './output.js';
import { runCommand } from './commands.js';

test('TUI notifications：分类图标/toast、未读计数、按 id/ref 已读、全部已读、清空、上限与格式化', () => {
  const state = createTuiState();
  const n1 = pushNotificationEvent(state, 'permission', '需要审批：run_command', { refId: 'ap-1', toast: false });
  assert.equal(n1.category, 'permission');
  assert.ok(n1.text.startsWith('⚠ '));
  assert.equal(n1.read, false);
  const n2 = pushNotificationEvent(state, 'question', '等待回答：Q', { toast: false });
  assert.ok(n2.text.startsWith('? '));
  const n3 = pushNotificationEvent(state, 'error', '失败', { type: 'error' });
  assert.equal(state.toast?.category, 'error');
  assert.equal(state.toast?.type, 'error');
  assert.equal(unreadNotificationCount(state), 3);

  assert.equal(markNotificationRead(state, n1.id), true);
  assert.equal(markNotificationRead(state, n1.id), false);
  assert.equal(unreadNotificationCount(state), 2);
  assert.equal(markNotificationsReadByRef(state, 'ap-1'), 0);
  assert.equal(markNotificationRead(state, n2.id), true);
  assert.equal(unreadNotificationCount(state), 1);
  assert.equal(markAllNotificationsRead(state), 1);
  assert.equal(unreadNotificationCount(state), 0);

  const line = formatNotificationLine(n3, 'zh');
  assert.ok(line.startsWith('○ [错误] ✕ 失败'));
  assert.match(line, /\d{2}:\d{2}$/);
  const enLine = formatNotificationLine({ ...n3, read: false }, 'en');
  assert.ok(enLine.startsWith('● [Error] ✕ 失败'));

  clearNotifications(state);
  assert.equal(state.notifications.length, 0);

  for (let i = 0; i < TUI_NOTIFICATION_MAX + 5; i++) {
    pushNotification(state, 'info', `n${i}`, { read: true });
  }
  assert.equal(state.notifications.length, TUI_NOTIFICATION_MAX);
  assert.equal(state.notifications[0]!.text, '• n5');
  assert.equal(state.notifications.at(-1)!.text, `• n${TUI_NOTIFICATION_MAX + 4}`);
});

test('TuiOutput：审批/提问入通知（未读）→ 解决后已读；请求失败/后台子代理/回合完成分类', async () => {
  const state = createTuiState();
  const out = new TuiOutput(state, { showThinking: true }, { paint: async () => {} } as never);
  out.onTurnStart();

  const approval = out.requestApproval({ tool: 'run_command', summary: '$ rm x', reason: '危险' });
  const approvalNote = state.notifications.find((n) => n.category === 'permission');
  assert.ok(approvalNote && approvalNote.read === false);
  assert.ok(approvalNote!.text.includes('run_command'));
  state.approvalResolve?.(true);
  assert.equal(await approval, true);
  assert.equal(approvalNote!.read, true);
  await new Promise((r) => setTimeout(r, 0));

  const ask = out.askQuestions([
    { question: '选环境', header: '环境', options: [{ label: '本地' }, { label: '远程' }], multiple: false },
  ]);
  const askNote = state.notifications.find((n) => n.category === 'question');
  assert.ok(askNote && askNote.read === false);
  assert.ok(askNote!.text.includes('选环境'));
  state.askResolve?.({ choice: '本地', custom: false, choices: ['本地'], answers: [['本地']] });
  assert.equal((await ask)?.choice, '本地');
  assert.equal(askNote!.read, true);

  out.onRequestFailed(new Error('boom'));
  const errNote = state.notifications.at(-1)!;
  assert.equal(errNote.category, 'error');
  assert.equal(errNote.read, false);
  assert.equal(state.toast?.category, 'error');
  assert.ok(errNote.text.includes('boom'));

  out.onBackgroundSubagentDone({ id: 'b1', name: 'research', status: 'ok', result: 'ok', durationMs: 1200 });
  const subNote = state.notifications.at(-1)!;
  assert.equal(subNote.category, 'subagent');
  assert.equal(subNote.read, false);
  assert.equal(state.toast?.category, 'subagent');
  out.onBackgroundSubagentDone({ id: 'b2', name: 'build', status: 'err', result: 'err', durationMs: 800 });
  assert.equal(state.notifications.at(-1)!.category, 'error');

  out.notifyTurnDone();
  const doneNote = state.notifications.at(-1)!;
  assert.equal(doneNote.category, 'done');
  assert.equal(doneNote.read, true);

  out.onTurnEnd();
});

test('/notifications 命令：分类/未读过滤、read 全部已读、clear 清空', async () => {
  const state = createTuiState();
  const toasts: string[] = [];
  const ctx = {
    state,
    out: { pushToast: (text: string) => toasts.push(text) },
    session: null,
    args: '',
  } as never;
  pushNotification(state, 'permission', '需要审批：a', { read: false });
  pushNotification(state, 'done', '本轮完成', { read: true });
  pushNotification(state, 'error', '请求失败', { read: false });

  await runCommand(ctx, '/notifications');
  assert.ok(state.cmdPanel);
  const allText = state.cmdPanel.lines.join('\n');
  assert.ok(allText.includes('未读 2 · 共 3'));
  assert.ok(allText.includes('[审批]'));
  assert.ok(allText.includes('[错误]'));
  assert.ok(allText.includes('/notifications [unread|permission'));

  state.cmdPanel = null;
  await runCommand(ctx, '/notifications unread');
  const unreadText = state.cmdPanel!.lines.join('\n');
  assert.ok(unreadText.includes('需要审批：a') && unreadText.includes('请求失败'));
  assert.ok(!unreadText.includes('本轮完成'));

  state.cmdPanel = null;
  await runCommand(ctx, '/notifications permission');
  const permText = state.cmdPanel!.lines.join('\n');
  assert.ok(permText.includes('需要审批：a') && !permText.includes('请求失败'));

  state.cmdPanel = null;
  await runCommand(ctx, '/notifications read');
  assert.equal(unreadNotificationCount(state), 0);
  assert.ok(state.cmdPanel!.lines.join('\n').includes('已将 2 条通知标为已读'));

  state.cmdPanel = null;
  await runCommand(ctx, '/notifications unread');
  assert.ok(state.cmdPanel!.lines.join('\n').includes('没有匹配的通知'));

  state.cmdPanel = null;
  await runCommand(ctx, '/notifications clear');
  assert.equal(state.notifications.length, 0);
  assert.ok(toasts.length >= 2);
});

test('通知分类完整覆盖', () => {
  const cats: TuiNotificationCategory[] = ['permission', 'question', 'done', 'error', 'subagent', 'info'];
  const state = createTuiState();
  for (const category of cats) {
    const n = pushNotificationEvent(state, category, category, { toast: false });
    assert.equal(n.category, category);
    assert.ok(n.text.length >= 2);
  }
  assert.equal(state.notifications.length, cats.length);
});
