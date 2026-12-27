import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createTuiState } from './state.js';
import { movePending, removePending } from './pending.js';
import {
  applyInboxToPending,
  consumePendingHead,
  enqueuePendingDurable,
  pendingInboxFile,
  restorePendingQueue,
  subscribePendingInbox,
  syncPendingMutation,
} from './pending-inbox.js';
import type { RunOptions } from '../agent/types.js';
import type { InboxItem } from '../agent/input-inbox.js';
import type { ServerEvent } from '../server/client.js';

test('TUI pending 持久 inbox（本地侧车）：入队/重启恢复/排序/删除/消费后落盘', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'omni-tui-pending-'));
  try {
    const sessionPath = path.join(dir, 's.jsonl');
    const runOpts = { sessionPath } as RunOptions;
    const state = createTuiState();
    const a = await enqueuePendingDurable(state, runOpts, 'queue', '第一条');
    const b = await enqueuePendingDurable(state, runOpts, 'steer', '第二条', ['/tmp/a.png']);
    assert.ok(a?.inboxId && b?.inboxId);
    assert.equal(state.pending.length, 2);
    const file = pendingInboxFile(runOpts)!;
    const saved = readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(saved.length, 2);
    assert.equal(saved[0].text, '第二条');
    assert.equal(saved[0].source, 'tui');
    assert.equal(saved[0].mode, 'steer');
    assert.deepEqual(saved[0].images, ['/tmp/a.png']);
    assert.equal(saved[1].text, '第一条');

    // 新 state 模拟重启恢复：pending 恢复顺序/id/mode/images（steer 插最前）
    const state2 = createTuiState();
    await restorePendingQueue(state2, runOpts);
    assert.deepEqual(state2.pending.map((m) => [m.text, m.mode, m.images]), [['第二条', 'steer', ['/tmp/a.png']], ['第一条', 'queue', undefined]]);
    assert.deepEqual(state2.pending.map((m) => m.inboxId), [b!.inboxId, a!.inboxId]);

    // 排序 + 删除同步（本地模式侧车重写）
    const before = state.pending.map((m) => ({ ...m }));
    movePending(state, 0, 1);
    await syncPendingMutation(state, runOpts, before);
    let list = readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.deepEqual(list.map((i) => i.text), ['第一条', '第二条']);
    const beforeDel = state.pending.map((m) => ({ ...m }));
    removePending(state, 0);
    await syncPendingMutation(state, runOpts, beforeDel);
    list = readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.deepEqual(list.map((i) => i.text), ['第二条']);

    // 消费队头：shift + consumePendingHead 重写剩余
    const msg = state.pending.shift()!;
    await consumePendingHead(state, runOpts, msg);
    assert.equal(readFileSync(file, 'utf8'), '');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('TUI pending 持久 inbox（共享 Server 模式）：POST source=tui/images、inbox.updated 同步/过滤 Web 项、PATCH/DELETE/reorder 与消费删除', async () => {
  const calls: { route: string; body?: unknown; method?: string }[] = [];
  let serverItems: InboxItem[] = [];
  let listener: ((event: ServerEvent) => void) | null = null;
  const fakeRemote = {
    id: 'sess-1',
    client: {
      async request(route: string, body?: unknown, _signal?: AbortSignal, method?: string) {
        calls.push({ route, body, method });
        if (route === '/api/sessions/sess-1/inbox' && body === undefined) {
          return { items: serverItems };
        }
        if (route === '/api/sessions/sess-1/inbox' && body && typeof body === 'object') {
          const b = body as { text: string; mode: 'queue' | 'steer'; source?: string; images?: string[] };
          const item: InboxItem = { id: `in-${serverItems.length + 1}`, sessionId: 'sess-1', text: b.text, mode: b.mode, createdAt: 1, ...(b.source ? { source: b.source } : {}), ...(b.images ? { images: b.images } : {}) };
          serverItems = [...serverItems, item];
          return { item, items: serverItems };
        }
        if (route.includes('/inbox/') && !route.endsWith('/reorder')) {
          const id = decodeURIComponent(route.split('/inbox/')[1]!);
          if (method === 'DELETE') {
            serverItems = serverItems.filter((i) => i.id !== id);
            return { ok: true, items: serverItems };
          }
          if (method === 'PATCH') {
            const b = body as { text?: string };
            serverItems = serverItems.map((i) => i.id === id ? { ...i, ...(b.text ? { text: b.text } : {}) } : i);
            return { ok: true, items: serverItems };
          }
        }
        if (route.endsWith('/inbox/reorder')) {
          const b = body as { ids: string[] };
          const byId = new Map(serverItems.map((i) => [i.id, i]));
          serverItems = b.ids.map((id) => byId.get(id)).filter(Boolean) as InboxItem[];
          return { ok: true, items: serverItems };
        }
        return {};
      },
    },
    onEvent(fn: (event: ServerEvent) => void) {
      listener = fn;
      return () => { listener = null; };
    },
  };
  const runOpts = { remote: fakeRemote } as unknown as RunOptions;
  const state = createTuiState();
  // 启动恢复：包含 Web 队列项（source undefined）应被过滤，只恢复 TUI 项
  serverItems = [
    { id: 'web-1', sessionId: 'sess-1', text: 'Web 排队', mode: 'queue', createdAt: 1 },
    { id: 'tui-1', sessionId: 'sess-1', text: '旧 TUI 排队', mode: 'queue', createdAt: 1, source: 'tui' },
  ];
  await restorePendingQueue(state, runOpts);
  assert.deepEqual(state.pending.map((m) => [m.inboxId, m.text]), [['tui-1', '旧 TUI 排队']]);

  // 入队：POST source=tui + images；state.pending 刷新为服务端返回的 TUI 项
  const added = await enqueuePendingDurable(state, runOpts, 'queue', '新排队', ['/tmp/x.png']);
  assert.equal(added?.inboxId, 'in-3');
  const post = calls.find((c) => c.route === '/api/sessions/sess-1/inbox' && c.body);
  assert.deepEqual(post?.body, { text: '新排队', mode: 'queue', source: 'tui', images: ['/tmp/x.png'] });
  assert.deepEqual(state.pending.map((m) => m.text), ['旧 TUI 排队', '新排队']);

  // 订阅 inbox.updated：同步 TUI 项并忽略 Web 项，保留本地数字 id
  const unsub = subscribePendingInbox(state, runOpts);
  const idBefore = state.pending[0]!.id;
  (listener as ((event: ServerEvent) => void) | null)?.({
    seq: 1, type: 'inbox.updated',
    data: { sessionId: 'sess-1', items: [{ id: 'tui-2', sessionId: 'sess-1', text: '外部 TUI 窗口入队', mode: 'steer', createdAt: 1, source: 'tui' }, { id: 'web-2', sessionId: 'sess-1', text: 'Web 项', mode: 'queue', createdAt: 1 }] },
  });
  assert.deepEqual(state.pending.map((m) => [m.inboxId, m.text, m.mode]), [['tui-2', '外部 TUI 窗口入队', 'steer']]);
  assert.equal(state.pending[0]!.id >= idBefore, true);
  unsub();
  assert.equal(listener, null);

  // 本地排序/编辑/删除 → 远端 reorder/PATCH/DELETE
  state.pending = [
    { id: 1, inboxId: 'i-a', mode: 'queue', text: 'A' },
    { id: 2, inboxId: 'i-b', mode: 'queue', text: 'B' },
  ];
  serverItems = [
    { id: 'i-a', sessionId: 'sess-1', text: 'A', mode: 'queue', createdAt: 1, source: 'tui' },
    { id: 'i-b', sessionId: 'sess-1', text: 'B', mode: 'queue', createdAt: 1, source: 'tui' },
  ];
  calls.length = 0;
  const before = state.pending.map((m) => ({ ...m }));
  state.pending[0]!.text = 'A-edit';
  state.pending.reverse();
  await syncPendingMutation(state, runOpts, before);
  assert.ok(calls.some((c) => c.method === 'PATCH' && c.route.endsWith('/inbox/i-a') && (c.body as any)?.text === 'A-edit'));
  assert.ok(calls.some((c) => c.route.endsWith('/inbox/reorder') && (c.body as any)?.ids?.join(',') === 'i-b,i-a'));
  calls.length = 0;
  const beforeDel = state.pending.map((m) => ({ ...m }));
  state.pending = state.pending.filter((m) => m.inboxId !== 'i-a');
  await syncPendingMutation(state, runOpts, beforeDel);
  assert.ok(calls.some((c) => c.method === 'DELETE' && c.route.endsWith('/inbox/i-a')));

  // 消费队头：先 DELETE 持久条目
  calls.length = 0;
  const head = state.pending.shift()!;
  await consumePendingHead(state, runOpts, head);
  assert.ok(calls.some((c) => c.method === 'DELETE' && c.route.endsWith('/inbox/i-b')));
});
