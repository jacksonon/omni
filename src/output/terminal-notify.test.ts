import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import {
  createTerminalAttention,
  emitAttention,
  FOCUS_REPORT_DISABLE,
  FOCUS_REPORT_ENABLE,
  focusKeyDirection,
  formatTerminalNotification,
  installTerminalFocusReporter,
  resolveTerminalNotificationMethod,
  type FocusKeyLike,
} from './terminal-notify.js';
import { ConsoleOutput } from './console.js';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

test('terminal-notify：method auto 按 TERM_PROGRAM/TERM 检测 OSC9 终端，其余回退 BEL；显式配置优先', () => {
  assert.equal(resolveTerminalNotificationMethod('auto', { TERM_PROGRAM: 'iTerm.app' }), 'osc9');
  assert.equal(resolveTerminalNotificationMethod('auto', { TERM_PROGRAM: 'ghostty' }), 'osc9');
  assert.equal(resolveTerminalNotificationMethod('auto', { TERM: 'xterm-kitty' }), 'osc9');
  assert.equal(resolveTerminalNotificationMethod('auto', { TERM: 'wezterm' }), 'osc9');
  assert.equal(resolveTerminalNotificationMethod('auto', { TERM_PROGRAM: 'Apple_Terminal', TERM: 'xterm-256color' }), 'bel');
  assert.equal(resolveTerminalNotificationMethod('osc777', { TERM_PROGRAM: 'iTerm.app' }), 'osc777');
  assert.equal(resolveTerminalNotificationMethod('bel', { TERM_PROGRAM: 'ghostty' }), 'bel');
});

test('terminal-notify：OSC9/OSC777/BEL 序列格式、控制字符清洗、分号替换、字节截断与 tmux DCS 包裹', () => {
  assert.equal(formatTerminalNotification('任务完成', { method: 'osc9', env: {} }), '\x1b]9;任务完成\x07');
  assert.equal(
    formatTerminalNotification('审批;需要\n确认', { method: 'osc777', title: 'Omni;会话', env: {} }),
    '\x1b]777;notify;Omni；会话;审批；需要 确认\x1b\\'
  );
  assert.equal(formatTerminalNotification('x', { method: 'bel', env: {} }), '\x07');
  assert.equal(formatTerminalNotification('  \u0007\n ', { method: 'osc9', env: {} }), '');
  // Ghostty OSC9 255B 上限截断（含省略号）
  const seq = formatTerminalNotification('长'.repeat(200), { method: 'osc9', env: { TERM_PROGRAM: 'ghostty' } });
  const body = seq.slice('\x1b]9;'.length, -1);
  assert.ok(Buffer.byteLength(body, 'utf8') <= 255);
  assert.ok(body.endsWith('…'));
  // tmux DCS passthrough：ESC 双写
  const tmux = formatTerminalNotification('ok', { method: 'osc9', env: { TMUX: '/tmp/tmux-1/default,1,0' } });
  assert.equal(tmux, '\x1bPtmux;\x1b\x1b]9;ok\x07\x1b\\');
  // 显式 maxBytes
  const short = formatTerminalNotification('abcdef', { method: 'osc9', env: {}, maxBytes: 4 });
  assert.ok(Buffer.byteLength(short.slice('\x1b]9;'.length, -1), 'utf8') <= 4);
});

test('terminal-notify：attention 默认关闭；condition=unfocused 聚焦跳过/失焦发送；always 聚焦也发送', () => {
  const out: string[] = [];
  const env = { TERM_PROGRAM: 'iTerm.app' } as NodeJS.ProcessEnv;
  const disabled = createTerminalAttention({ config: {}, isFocused: () => false, env, write: (t) => out.push(t) });
  assert.deepEqual(disabled.notify({ kind: 'done', message: 'x' }), {
    ok: false, notification: false, sound: false, sent: false, skipped: 'disabled',
  });
  assert.equal(out.length, 0);

  let focused = true;
  const attention = createTerminalAttention({
    config: { attention: { notifications: true, method: 'auto', condition: 'unfocused' } },
    isFocused: () => focused,
    env,
    write: (t) => out.push(t),
  });
  assert.deepEqual(attention.notify({ kind: 'permission', message: '审批', title: '会话' }), {
    ok: false, notification: false, sound: false, sent: false, skipped: 'focused',
  });
  focused = false;
  assert.deepEqual(attention.notify({ kind: 'permission', message: '审批', title: '会话' }), {
    ok: true, notification: true, sound: false, sent: true, method: 'osc9',
  });
  assert.equal(out.at(-1), '\x1b]9;审批\x07');

  const always = createTerminalAttention({
    config: { attention: { notifications: true, method: 'osc777', condition: 'always' } },
    isFocused: () => true,
    env: {},
    write: (t) => out.push(t),
  });
  assert.deepEqual(always.notify({ kind: 'done', message: '完成', title: '会话' }), {
    ok: true, notification: true, sound: false, sent: true, method: 'osc777',
  });
  assert.equal(out.at(-1), '\x1b]777;notify;会话;完成\x1b\\');
});


test('terminal-notify：焦点上报 DECSET 1004 安装/吞键/还原 + emitAttention 派发与异常隔离', () => {
  assert.equal(focusKeyDirection('\x1b[I'), 'in');
  assert.equal(focusKeyDirection('\x1b[O'), 'out');
  assert.equal(focusKeyDirection('a'), null);
  const input = new EventEmitter() as EventEmitter & { isTTY?: boolean };
  input.isTTY = true;
  const written: string[] = [];
  const output = { isTTY: true, write: (t: string) => written.push(t) };
  const states: boolean[] = [];
  const uninstall = installTerminalFocusReporter({ input, output, onChange: (f) => states.push(f) });
  assert.deepEqual(written, [FOCUS_REPORT_ENABLE]);
  const outKey: FocusKeyLike = { sequence: '\x1b[O', name: 'undefined' };
  input.emit('keypress', undefined, outKey);
  assert.deepEqual(states, [false]);
  assert.equal(outKey.miniHandled, true);
  assert.equal(outKey.miniBuffered, true);
  assert.equal(outKey.name, undefined);
  const inKey: FocusKeyLike = { sequence: '\x1b[I' };
  input.emit('keypress', undefined, inKey);
  assert.deepEqual(states, [false, true]);
  input.emit('keypress', 'x', { sequence: 'x' });
  assert.deepEqual(states, [false, true]);
  uninstall();
  assert.deepEqual(written, [FOCUS_REPORT_ENABLE, FOCUS_REPORT_DISABLE]);
  input.emit('keypress', undefined, { sequence: '\x1b[O' });
  assert.deepEqual(states, [false, true]);
  // 非 TTY 不写序列
  const noop = installTerminalFocusReporter({ input: new EventEmitter() as never, output: { isTTY: false, write: () => {} } });
  noop();

  const events: string[] = [];
  emitAttention({ onAttention: (e: { kind: string }) => events.push(e.kind) }, { kind: 'done', message: 'ok' });
  emitAttention({ onAttention: () => { throw new Error('boom'); } }, { kind: 'error', message: 'x' });
  emitAttention(null, { kind: 'done', message: 'ok' });
  assert.deepEqual(events, ['done']);
});

test('ConsoleOutput attention：请求失败/审批/提问触发 onAttention 钩子', async () => {
  const out = new ConsoleOutput({ showThinking: false, stream: false });
  const events: Array<{ kind: string; message: string }> = [];
  (out as unknown as { onAttention?: (e: { kind: string; message: string }) => void }).onAttention = (e) => events.push(e);
  out.onRequestFailed(new Error('network down'));
  const ask = await out.askUser('选哪个', ['A', 'B'], false);
  assert.equal(ask, null);
  assert.equal(events[0]?.kind, 'error');
  assert.ok(events[0]?.message.includes('network down'));
  assert.equal(events[1]?.kind, 'question');
  assert.ok(events[1]?.message.includes('选哪个'));
});


test('terminal-notify：attention.sound 音效事件映射/自定义文件/内置资源包/音量夹取/事件覆盖与 BEL 回退（OpenCode attention 对等）', () => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'omni-attn-sound-'));
  const prevDir = process.env.OMNI_ATTENTION_SOUND_DIR;
  process.env.OMNI_ATTENTION_SOUND_DIR = tmpDir;
  try {
    const qFile = path.join(tmpDir, 'custom-q.wav');
    const dFile = path.join(tmpDir, 'custom-d.wav');
    const subFile = path.join(tmpDir, 'custom-sub.wav');
    for (const f of [qFile, dFile, subFile]) writeFileSync(f, 'RIFF-custom');
    const played: Array<{ name: string; file?: string; volume: number }> = [];
    const out: string[] = [];
    let focused = true;
    const attention = createTerminalAttention({
      config: {
        attention: {
          notifications: false,
          sound: true,
          volume: 2,
          sounds: { question: qFile, done: dFile, subagent_done: subFile },
        },
      },
      isFocused: () => focused,
      env: {},
      write: (t) => out.push(t),
      playSound: (info) => { played.push(info); return true; },
    });
    // 仅音效（通知关闭）：聚焦也播放；默认音量夹取到 1；question 使用自定义文件
    const q = attention.notify({ kind: 'question', message: '需要回答' });
    assert.deepEqual(q, { ok: true, notification: false, sound: true, sent: true, soundName: 'question' });
    assert.deepEqual(played.at(-1), { name: 'question', file: qFile, volume: 1 });
    // 完成后 kind 映射 done 音效；失焦也不影响 sound.when 默认 always
    focused = false;
    attention.notify({ kind: 'done', message: '完成' });
    assert.deepEqual(played.at(-1), { name: 'done', file: dFile, volume: 1 });
    // 子代理完成映射 subagent_done
    attention.notify({ kind: 'subagent', message: '子代理完成' });
    assert.deepEqual(played.at(-1), { name: 'subagent_done', file: subFile, volume: 1 });
    // 事件覆盖：sound:false 关闭；sound:{name,when:'unfocused'} 聚焦跳过
    focused = true;
    const off = attention.notify({ kind: 'error', message: 'x', sound: false });
    assert.equal(off.ok, false);
    assert.equal(off.skipped, 'disabled');
    const skip = attention.notify({ kind: 'error', message: 'x', sound: { name: 'error', when: 'unfocused' } });
    assert.equal(skip.ok, false);
    assert.equal(skip.skipped, 'focused');
    focused = false;
    // 未配置自定义文件 → 回退内置音效资源包（WAV 落盘路径）
    attention.notify({ kind: 'error', message: 'x', sound: { name: 'error', when: 'unfocused' } });
    const errorPlay = played.at(-1)!;
    assert.equal(errorPlay.name, 'error');
    assert.equal(errorPlay.volume, 1);
    assert.ok(errorPlay.file?.endsWith(path.join('error.wav')));
    assert.equal(existsSync(errorPlay.file!), true);
    assert.equal(readFileSync(errorPlay.file!, 'utf8').slice(0, 4), 'RIFF');
    // 配置了不存在的自定义文件 → 回退内置资源包（OpenCode soundCandidates 语义）
    const fallback = createTerminalAttention({
      config: { attention: { sound: true, sounds: { done: path.join(tmpDir, 'missing.wav') } } },
      isFocused: () => true,
      env: {},
      write: () => {},
      playSound: (info) => { played.push(info); return true; },
    });
    fallback.notify({ kind: 'done', message: '完成' });
    assert.ok(played.at(-1)?.file?.endsWith(path.join('done.wav')), JSON.stringify(played.at(-1)));
    // 通知+音效同时启用：两者都触发；notification:false 只关闭通知
    const bothOut: string[] = [];
    const bothPlayed: unknown[] = [];
    const both = createTerminalAttention({
      config: { attention: { notifications: true, method: 'osc9', condition: 'always', sound: true, volume: 0.25 } },
      isFocused: () => true,
      env: {},
      write: (t) => bothOut.push(t),
      playSound: (info) => { bothPlayed.push(info); return true; },
    });
    const r = both.notify({ kind: 'permission', message: '审批', title: '会话' });
    assert.equal(r.notification, true);
    assert.equal(r.sound, true);
    assert.equal(r.method, 'osc9');
    assert.equal(bothOut[0], '\x1b]9;审批\x07');
    assert.equal((bothPlayed[0] as { name: string }).name, 'permission');
    assert.equal((bothPlayed[0] as { volume: number }).volume, 0.25);
    const noNotify = both.notify({ kind: 'permission', message: '审批', notification: false });
    assert.equal(noNotify.notification, false);
    assert.equal(noNotify.sound, true);
    assert.equal(noNotify.ok, true);
    // 默认播放器：音效库不可用（目录无法创建）+ 无自定义文件 → 回退 BEL
    const badDir = path.join(tmpDir, 'not-a-dir');
    writeFileSync(badDir, 'file');
    process.env.OMNI_ATTENTION_SOUND_DIR = badDir;
    const bellOut: string[] = [];
    const bell = createTerminalAttention({
      config: { attention: { sound: true } },
      isFocused: () => true,
      env: {},
      write: (t) => bellOut.push(t),
    });
    const bellRes = bell.notify({ kind: 'done', message: '完成' });
    assert.equal(bellRes.sound, true);
    assert.equal(bellRes.soundName, 'done');
    assert.equal(bellOut.at(-1), '\x07');
    // 空消息且无音效 → skipped empty
    const empty = createTerminalAttention({
      config: { attention: { notifications: true, condition: 'always' } },
      isFocused: () => true,
      env: {},
      write: () => {},
    });
    assert.equal(empty.notify({ kind: 'done', message: '   ' }).skipped, 'empty');
  } finally {
    if (prevDir === undefined) delete process.env.OMNI_ATTENTION_SOUND_DIR;
    else process.env.OMNI_ATTENTION_SOUND_DIR = prevDir;
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('terminal-notify：内置 attention 音效资源包六个事件均生成合法 WAV（幂等路径/独立音色）', async () => {
  const { ensureBuiltinAttentionSound, attentionSoundNameForKind: _unused } = await import('./terminal-notify.js');
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'omni-attn-pack-'));
  const prevDir = process.env.OMNI_ATTENTION_SOUND_DIR;
  process.env.OMNI_ATTENTION_SOUND_DIR = path.join(tmpDir, 'sounds');
  try {
    const names = ['default', 'question', 'permission', 'error', 'done', 'subagent_done'] as const;
    const contents = new Map<string, string>();
    for (const name of names) {
      const file = ensureBuiltinAttentionSound(name);
      assert.ok(file && file.endsWith(`${name}.wav`));
      assert.equal(existsSync(file!), true);
      const buf = readFileSync(file!);
      assert.equal(buf.toString('ascii', 0, 4), 'RIFF');
      assert.equal(buf.toString('ascii', 8, 12), 'WAVE');
      assert.ok(buf.length > 1000, `${name} wav size=${buf.length}`);
      assert.equal(buf.readUInt16LE(20), 1, 'PCM');
      assert.equal(buf.readUInt16LE(22), 1, 'mono');
      assert.equal(buf.readUInt16LE(34), 16, '16-bit');
      // 幂等：再次调用返回同一路径且内容不变
      assert.equal(ensureBuiltinAttentionSound(name), file);
      contents.set(name, buf.subarray(44).toString('base64'));
    }
    // 六类事件音色独立（至少 done/default 相同之外其余互不相同）
    assert.equal(contents.get('done'), contents.get('default'));
    assert.notEqual(contents.get('question'), contents.get('done'));
    assert.notEqual(contents.get('permission'), contents.get('done'));
    assert.notEqual(contents.get('error'), contents.get('done'));
    assert.notEqual(contents.get('subagent_done'), contents.get('done'));
  } finally {
    if (prevDir === undefined) delete process.env.OMNI_ATTENTION_SOUND_DIR;
    else process.env.OMNI_ATTENTION_SOUND_DIR = prevDir;
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('terminal-notify：attention.volume 夹取 0..1 与非法值回退', async () => {
  const { clampAttentionVolume, attentionSoundNameForKind } = await import('./terminal-notify.js');
  assert.equal(clampAttentionVolume(2), 1);
  assert.equal(clampAttentionVolume(-1), 0);
  assert.equal(clampAttentionVolume('x'), 0.5);
  assert.equal(clampAttentionVolume(Number.NaN), 0.5);
  assert.equal(clampAttentionVolume(0.3), 0.3);
  assert.equal(attentionSoundNameForKind('permission'), 'permission');
  assert.equal(attentionSoundNameForKind('subagent_done'), 'subagent_done');
  assert.equal(attentionSoundNameForKind('other'), 'default');
});
