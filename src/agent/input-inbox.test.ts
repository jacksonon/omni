import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { formatInbox, newInboxId, parseInbox, readInboxFile, writeInboxFile, type InboxItem } from './input-inbox.js';
import {
  MAX_PROMPT_STASH_ENTRIES,
  formatPromptStash,
  parsePromptStash,
  popPromptStash,
  promptStashPath,
  pushPromptStash,
  readPromptStash,
  removePromptStash,
} from './prompt-stash.js';

test('inbox：JSONL 侧车解析/格式化往返（mode/source/attachments 保留，损坏行忽略）', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'omni-inbox-test-'));
  try {
    const file = path.join(dir, 's.jsonl.inbox.jsonl');
    const items: InboxItem[] = [
      { id: newInboxId(), sessionId: 's1', text: '第一条', mode: 'queue', createdAt: 100, source: 'send' },
      { id: newInboxId(), sessionId: 's1', text: '第二条', mode: 'steer', createdAt: 200, attachments: [{ kind: 'image', name: 'a.png', dataUrl: 'data:image/png;base64,AA' }] },
    ];
    assert.deepEqual(parseInbox(formatInbox(items)), items);
    assert.deepEqual(parseInbox('not json\n{"id":"x"}\n'), []);
    await writeInboxFile(file, items);
    assert.deepEqual(await readInboxFile(file), items);
    await writeInboxFile(file, []);
    assert.equal(readFileSync(file, 'utf8'), '');
    assert.deepEqual(await readInboxFile(path.join(dir, 'missing')), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('prompt-stash：OpenCode JSONL 兼容解析（prompt.text）、50 条上限、push/pop/remove 串行落盘', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'omni-stash-test-'));
  try {
    const file = path.join(dir, 'omni', 'prompt-stash.jsonl');
    // 兼容上游 OpenCode { prompt: { text }, timestamp } 行格式
    const legacy = parsePromptStash('{"prompt":{"text":"旧格式"},"timestamp":123}\n{"prompt":{"text":""}}\n{bad\n');
    assert.equal(legacy.length, 1);
    assert.equal(legacy[0]!.text, '旧格式');
    assert.equal(legacy[0]!.timestamp, 123);
    assert.ok(legacy[0]!.id.startsWith('st-'));
    assert.equal(formatPromptStash(legacy).split('\n').filter(Boolean).length, 1);

    const r1 = await pushPromptStash('第一条', { file, source: 'session:s1' });
    assert.equal(r1.entries.length, 1);
    assert.equal(r1.entry.source, 'session:s1');
    const r2 = await pushPromptStash('第二条', { file });
    assert.equal(r2.entries.length, 2);
    assert.deepEqual((await readPromptStash(file)).map((e) => e.text), ['第一条', '第二条']);
    const popped = await popPromptStash(file);
    assert.equal(popped.entry?.text, '第二条');
    assert.deepEqual(popped.entries.map((e) => e.text), ['第一条']);
    const removed = await removePromptStash(r1.entry.id, file);
    assert.equal(removed.entry?.text, '第一条');
    assert.deepEqual(removed.entries, []);
    const missing = await removePromptStash('nope', file);
    assert.equal(missing.entry, null);

    // 超过 50 条：仅保留最新 50 条
    for (let i = 0; i < MAX_PROMPT_STASH_ENTRIES + 3; i++) {
      await pushPromptStash(`条目-${i}`, { file });
    }
    const all = await readPromptStash(file);
    assert.equal(all.length, MAX_PROMPT_STASH_ENTRIES);
    assert.equal(all[0]!.text, '条目-3');
    assert.equal(all[all.length - 1]!.text, `条目-${MAX_PROMPT_STASH_ENTRIES + 2}`);
    // 默认路径尊重 XDG_CONFIG_HOME
    assert.ok(promptStashPath('/tmp/xdg').endsWith(path.join('omni', 'prompt-stash.jsonl')));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
