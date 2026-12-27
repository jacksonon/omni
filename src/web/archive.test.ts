import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ArchiveError,
  crc32,
  exportHistoryArchive,
  importHistoryArchive,
  readZip,
  sessionJsonl,
  writeZip,
} from './archive.js';
import type { SessionMeta } from '../agent/session.js';
import type { ChatCompletionMessageParam } from 'openai/resources/chat/completions';

const meta: SessionMeta = {
  id: '20261226-omni-abcd',
  project: '/work/omni',
  model: 'gpt-x',
  created: 1766700000000,
  updated: 1766700100000,
  title: '历史导出检查',
  pinned: true,
};

const messages = [
  { role: 'user', content: '第一个问题' },
  { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'run_command', arguments: '{"command":"echo hi"}' } }] },
  { role: 'tool', tool_call_id: 'c1', content: 'hi' },
  { role: 'assistant', content: '答案一', reasoning: '思考过程', reasoningMs: 1200 },
  { role: 'user', content: [{ type: 'text', text: '第二个问题' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } }] },
  { role: 'assistant', content: '答案二' },
] as unknown as ChatCompletionMessageParam[];

test('ZIP32 STORE 读写 + CRC 校验 + 非法条目/损坏拒绝', () => {
  const zip = writeZip([
    { name: 'a/b.txt', data: Buffer.from('hello') },
    { name: '中文.json', data: Buffer.from('{"ok":true}') },
  ]);
  assert.equal(crc32(Buffer.from('hello')), 0x3610a686);
  const files = readZip(zip);
  assert.equal(files.size, 2);
  assert.equal(files.get('a/b.txt')?.toString(), 'hello');
  assert.equal(files.get('中文.json')?.toString(), '{"ok":true}');
  // 缺少 EOCD
  assert.throws(() => readZip(Buffer.from('not a zip')), ArchiveError);
  // CRC 破坏
  const bad = Buffer.from(zip);
  bad[40] = bad[40]! ^ 0xff;
  assert.throws(() => readZip(bad), ArchiveError);
  // 路径穿越条目拒绝
  const evil = writeZip([{ name: '../evil.txt', data: Buffer.from('x') }]);
  assert.throws(() => readZip(evil), /条目名非法/);
});

test('exportHistoryArchive：manifest 首个条目 v3、严格交替 USER/ASSISTANT 树、扩展字段保留原始消息', () => {
  const zip = exportHistoryArchive([{ meta, messages }], new Date('2026-12-26T00:00:00Z'));
  const files = readZip(zip);
  const names = [...files.keys()];
  assert.equal(names[0], 'manifest.json');
  assert.deepEqual(JSON.parse(files.get('manifest.json')!.toString()), { export_format_version: 3 });
  assert.equal(names[1], 'chat_sessions/20261226-omni-abcd.json');
  assert.equal(names[2], 'chat_session_index.json');
  const index = JSON.parse(files.get('chat_session_index.json')!.toString());
  assert.equal(index.length, 1);
  assert.equal(index[0].id, meta.id);
  assert.equal(index[0].message_count, 4);
  const session = JSON.parse(files.get('chat_sessions/20261226-omni-abcd.json')!.toString());
  assert.equal(session.title, '历史导出检查');
  assert.equal(session.current_message_id, 4);
  assert.deepEqual(session.messages.map((m: any) => [m.id, m.parent_id, m.role]), [
    [1, null, 'USER'],
    [2, 1, 'ASSISTANT'],
    [3, 2, 'USER'],
    [4, 3, 'ASSISTANT'],
  ]);
  // 工具调用轮合并为一个 ASSISTANT（思考 + 正文），不出现连续同角色
  assert.deepEqual(session.messages[1].fragments, [
    { type: 'THINK', content: '思考过程', elapsed_secs: null },
    { type: 'RESPONSE', content: '答案一' },
  ]);
  assert.equal(session.messages[0].fragments[0].content, '第一个问题');
  assert.equal(session.messages[2].fragments[0].content, '第二个问题');
  assert.equal(session.omni_project, '/work/omni');
  assert.equal(session.omni_pinned, true);
  assert.equal(session.omni_messages.length, messages.length);
  assert.deepEqual(session.omni_messages[1].tool_calls[0].id, 'c1');
});

test('Omni 导出回导保真：工具调用/思考/tool 结果/置顶/归档与 JSONL 行格式', () => {
  const zip = exportHistoryArchive([{ meta: { ...meta, archived: true }, messages }]);
  const imported = importHistoryArchive(zip, { project: '/other', model: 'other-model' });
  assert.equal(imported.length, 1);
  assert.equal(imported[0]!.meta.id, meta.id);
  assert.equal(imported[0]!.meta.project, '/work/omni');
  assert.equal(imported[0]!.meta.model, 'gpt-x');
  assert.equal(imported[0]!.meta.title, '历史导出检查');
  assert.equal(imported[0]!.meta.pinned, true);
  assert.equal(imported[0]!.meta.archived, true);
  assert.equal(imported[0]!.messages.length, messages.length);
  assert.deepEqual(imported[0]!.messages[3], messages[3]);
  const jsonl = sessionJsonl(imported[0]!.meta, imported[0]!.messages);
  const lines = jsonl.trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(lines[0].t, 'meta');
  assert.equal(lines[0].id, meta.id);
  assert.equal(lines.filter((l) => l.t === 'm').length, messages.length);
});

test('importHistoryArchive：DeepSeek 真实导出（无 omni_messages，按 current_message_id 回溯分支 + 片段转换）', () => {
  // 模拟 DeepSeek chat-demo 导出的纯格式（树带分支：消息 3 是旧分支，4 是当前分支）
  const session = {
    id: 'ds-session-1',
    title: 'DS 导出',
    pinned: false,
    current_message_id: 5,
    inserted_at: '2026-12-01T00:00:00.000Z',
    updated_at: '2026-12-01T00:05:00Z',
    messages: [
      { id: 1, parent_id: null, role: 'USER', status: 'FINISHED', thinking_enabled: true, search_enabled: false, accumulated_token_usage: 0, inserted_at: '2026-12-01T00:00:00Z', fragments: [{ type: 'REQUEST', content: '问一' }] },
      { id: 2, parent_id: 1, role: 'ASSISTANT', status: 'FINISHED', thinking_enabled: true, search_enabled: false, accumulated_token_usage: 0, inserted_at: '2026-12-01T00:01:00Z', fragments: [{ type: 'THINK', content: '想一下', elapsed_secs: 1 }, { type: 'RESPONSE', content: '答一' }] },
      { id: 3, parent_id: 2, role: 'USER', status: 'FINISHED', thinking_enabled: false, search_enabled: false, accumulated_token_usage: 0, inserted_at: '2026-12-01T00:02:00Z', fragments: [{ type: 'REQUEST', content: '旧分支问题' }] },
      { id: 4, parent_id: 2, role: 'USER', status: 'FINISHED', thinking_enabled: false, search_enabled: false, accumulated_token_usage: 0, inserted_at: '2026-12-01T00:03:00Z', fragments: [{ type: 'REQUEST', content: '新分支问题' }, { type: 'FILE', files: [{ id: 'f1', file_name: 'photo.png', file_size: 12, token_usage: null, inserted_at: '2026-12-01T00:03:00Z', export_path: null, is_image: true, width: 1, height: 1 }] }] },
    ],
  };
  // 消息 4 是 USER 父节点为 ASSISTANT 2，缺少其回答；再加消息 5 作为回答完成交替
  session.messages.push({ id: 5, parent_id: 4, role: 'ASSISTANT', status: 'FINISHED', thinking_enabled: false, search_enabled: false, accumulated_token_usage: 0, inserted_at: '2026-12-01T00:04:00Z', fragments: [{ type: 'RESPONSE', content: '新分支答案' }] });
  const zip = writeZip([
    { name: 'manifest.json', data: Buffer.from('{"export_format_version":3}') },
    { name: 'chat_sessions/ds-session-1.json', data: Buffer.from(JSON.stringify(session)) },
    { name: 'chat_session_index.json', data: Buffer.from(JSON.stringify([{ id: 'ds-session-1', title: 'DS 导出', pinned: false, message_count: 5, inserted_at: '2026-12-01T00:00:00Z', updated_at: '2026-12-01T00:05:00Z' }])) },
  ]);
  const imported = importHistoryArchive(zip, { project: '/now', model: 'm' });
  assert.equal(imported.length, 1);
  assert.equal(imported[0]!.meta.id, 'ds-session-1');
  assert.equal(imported[0]!.meta.title, 'DS 导出');
  assert.equal(imported[0]!.meta.project, '/now');
  assert.equal(imported[0]!.meta.created, Date.parse('2026-12-01T00:00:00Z'));
  const msgs = imported[0]!.messages as Array<Record<string, any>>;
  assert.deepEqual(msgs.map((m) => m.role), ['user', 'assistant', 'user', 'assistant']);
  assert.equal(msgs[0]!.content, '问一');
  assert.equal(msgs[1]!.content, '答一');
  assert.equal(msgs[1]!.reasoning, '想一下');
  assert.equal(msgs[2]!.content, '新分支问题\n[附件：photo.png]');
  assert.equal(msgs[3]!.content, '新分支答案');
  assert.ok(!JSON.stringify(msgs).includes('旧分支问题'));
});

test('ZIP 图片原件 + 分支树：FILE 片段/chat_sessions/{sid}_files 导出、omni_branches 保留；DeepSeek 无 omni_messages 归档还原 image_url', () => {
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('payload')]);
  const dataUrl = `data:image/png;base64,${png.toString('base64')}`;
  const msgs = [
    { role: 'user', content: [{ type: 'text', text: '看图' }, { type: 'image_url', image_url: { url: dataUrl } }] },
    { role: 'assistant', content: '收到' },
  ] as unknown as ChatCompletionMessageParam[];
  const branches = { version: 1, rootSelectedId: 't1', turns: {} };
  const zip = exportHistoryArchive([{ meta: { ...meta, id: 'img-session' }, messages: msgs, branches }]);
  const files = readZip(zip);
  const names = [...files.keys()];
  assert.equal(names[0], 'manifest.json');
  const sessionIdx = names.indexOf('chat_sessions/img-session.json');
  const indexIdx = names.indexOf('chat_session_index.json');
  assert.ok(sessionIdx > 0 && indexIdx > sessionIdx);
  const session = JSON.parse(files.get('chat_sessions/img-session.json')!.toString());
  assert.deepEqual(session.omni_branches, branches);
  const user = session.messages[0];
  assert.equal(user.fragments[0].content, '看图');
  const fileFrag = user.fragments.find((f: any) => f.type === 'FILE');
  assert.ok(fileFrag && fileFrag.files.length === 1);
  const entry = fileFrag.files[0];
  assert.equal(entry.file_name, 'image-1.png');
  assert.equal(entry.file_size, png.length);
  assert.equal(entry.is_image, true);
  assert.ok(entry.export_path.startsWith('chat_sessions/img-session_files/'));
  assert.ok(names.indexOf(entry.export_path) > indexIdx, '图片原件位于索引之后');
  assert.equal(files.get(entry.export_path)!.equals(png), true);

  const imported = importHistoryArchive(zip, { project: '/p', model: 'm' });
  assert.deepEqual(imported[0]!.branches, branches);
  assert.deepEqual(imported[0]!.messages[0], msgs[0]); // omni_messages 保真

  // 构造仅 DeepSeek 格式（移除 omni_* 扩展）的归档：FILE 片段 + 图片原件 → 还原 image_url content
  const stripped = {
    id: 'ds-img',
    title: null,
    pinned: false,
    current_message_id: 2,
    inserted_at: '2026-12-01T00:00:00Z',
    updated_at: '2026-12-01T00:01:00Z',
    messages: [
      {
        id: 1, parent_id: null, role: 'USER', status: 'FINISHED', thinking_enabled: false, search_enabled: false, accumulated_token_usage: 0,
        inserted_at: '2026-12-01T00:00:00Z',
        fragments: [
          { type: 'REQUEST', content: '看图' },
          { type: 'FILE', files: [{ id: 'f1', file_name: 'photo.png', file_size: png.length, token_usage: null, inserted_at: '2026-12-01T00:00:00Z', export_path: 'chat_sessions/ds-img_files/f1_photo.png', is_image: true, width: null, height: null }] },
        ],
      },
      { id: 2, parent_id: 1, role: 'ASSISTANT', status: 'FINISHED', thinking_enabled: false, search_enabled: false, accumulated_token_usage: 0, inserted_at: '2026-12-01T00:00:30Z', fragments: [{ type: 'RESPONSE', content: '收到' }] },
    ],
  };
  const dsZip = writeZip([
    { name: 'manifest.json', data: Buffer.from('{"export_format_version":3}') },
    { name: 'chat_sessions/ds-img.json', data: Buffer.from(JSON.stringify(stripped)) },
    { name: 'chat_session_index.json', data: Buffer.from(JSON.stringify([{ id: 'ds-img', title: null, pinned: false, message_count: 2, inserted_at: '2026-12-01T00:00:00Z', updated_at: '2026-12-01T00:01:00Z' }])) },
    { name: 'chat_sessions/ds-img_files/f1_photo.png', data: png },
  ]);
  const dsImported = importHistoryArchive(dsZip, { project: '/p', model: 'm' });
  const userMsg = dsImported[0]!.messages[0] as unknown as { content: Array<{ type: string; text?: string; image_url?: { url: string } }> };
  assert.ok(Array.isArray(userMsg.content));
  assert.equal(userMsg.content.filter((p) => p.type === 'image_url').length, 1);
  assert.ok(userMsg.content.find((p) => p.type === 'image_url')?.image_url?.url.startsWith('data:image/png;base64,'));
  assert.equal(userMsg.content.find((p) => p.type === 'text')?.text, '看图');
});

test('importHistoryArchive 校验：版本/索引/缺文件/非法时间/缺父节点均给出清晰错误', () => {
  const base = (over: { manifest?: string; index?: string; session?: string | null } = {}) => {
    const entries = [
      { name: 'manifest.json', data: Buffer.from(over.manifest ?? '{"export_format_version":3}') },
    ];
    if (over.session !== null) entries.push({ name: 'chat_sessions/s1.json', data: Buffer.from(over.session ?? JSON.stringify({
      id: 's1', title: null, pinned: false, current_message_id: 1, inserted_at: '2026-12-01T00:00:00Z', updated_at: '2026-12-01T00:00:00Z',
      messages: [{ id: 1, parent_id: null, role: 'USER', status: 'FINISHED', thinking_enabled: false, search_enabled: false, accumulated_token_usage: 0, inserted_at: '2026-12-01T00:00:00Z', fragments: [{ type: 'REQUEST', content: 'q' }] }],
    })) });
    entries.push({ name: 'chat_session_index.json', data: Buffer.from(over.index ?? JSON.stringify([{ id: 's1', title: null, pinned: false, message_count: 1, inserted_at: '2026-12-01T00:00:00Z', updated_at: '2026-12-01T00:00:00Z' }])) });
    return writeZip(entries);
  };
  assert.throws(() => importHistoryArchive(writeZip([{ name: 'x', data: Buffer.from('1') }]), { project: '/p', model: 'm' }), /manifest/);
  assert.throws(() => importHistoryArchive(base({ manifest: '{"export_format_version":4}' }), { project: '/p', model: 'm' }), /过新/);
  assert.throws(() => importHistoryArchive(base({ manifest: '{"export_format_version":2}' }), { project: '/p', model: 'm' }), /不支持的归档版本/);
  assert.throws(() => importHistoryArchive(base({ session: null }), { project: '/p', model: 'm' }), /缺少会话文件/);
  assert.throws(() => importHistoryArchive(base({ index: '{bad' }), { project: '/p', model: 'm' }), /会话索引解析失败/);
  assert.throws(() => importHistoryArchive(base({ index: JSON.stringify([{ id: '../x', title: null, pinned: false, message_count: 0, inserted_at: '2026-12-01T00:00:00Z', updated_at: '2026-12-01T00:00:00Z' }]) }), { project: '/p', model: 'm' }), /id 非法/);
  assert.throws(() => importHistoryArchive(base({
    session: JSON.stringify({ id: 's1', title: null, current_message_id: 99, inserted_at: '2026-12-01T00:00:00Z', updated_at: '2026-12-01T00:00:00Z', messages: [{ id: 1, parent_id: null, role: 'USER', fragments: [] }] }),
  }), { project: '/p', model: 'm' }), /current_message_id|不存在/);
  assert.throws(() => importHistoryArchive(base({
    session: JSON.stringify({ id: 's1', title: null, current_message_id: 1, inserted_at: 'not-time', updated_at: '2026-12-01T00:00:00Z', messages: [] }),
  }), { project: '/p', model: 'm' }), /inserted_at/);
  // 合法最小归档可导入（只有 USER 提问）
  const ok = importHistoryArchive(base(), { project: '/p', model: 'm' });
  assert.equal(ok.length, 1);
  assert.equal(ok[0]!.messages.length, 1);
});
