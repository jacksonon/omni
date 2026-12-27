import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { installClipboardImagePaste, readClipboardImage, type ClipboardRunner } from './clipboard-image.js';
import { MiniOutput } from '../output/mini.js';
import type { RunOptions } from '../agent/types.js';

const PNG = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.from('fake-png-payload'),
]);

function tempDir(): string {
  return mkdtempSync(path.join(os.tmpdir(), 'omni-clip-test-'));
}

test('剪贴板图片：macOS PNGf 脚本写入 PNG、校验签名/大小/空剪贴板/失败/不支持平台', async () => {
  const dir = tempDir();
  try {
    // macOS 成功：runner 把 PNG 写到 osascript 最后一个参数路径
    let seenArgs: string[] = [];
    const okRunner: ClipboardRunner = async (cmd, args) => {
      seenArgs = [cmd, ...args];
      writeFileSync(args[args.length - 1]!, PNG);
      return { code: 0, stdout: '', stderr: '' };
    };
    const ok = await readClipboardImage({ platform: 'darwin', tmpDir: dir, runner: okRunner });
    assert.equal(ok.ok, true);
    if (ok.ok) {
      assert.equal(seenArgs[0], 'osascript');
      assert.ok(seenArgs[1] === '-e' && seenArgs[2]!.includes('PNGf'));
      assert.equal(readFileSync(ok.path).equals(PNG), true);
      assert.equal(ok.bytes, PNG.length);
      rmSync(path.dirname(ok.path), { recursive: true, force: true });
    }
    // 空剪贴板：PNGf/TIFF 都失败
    const empty = await readClipboardImage({ platform: 'darwin', tmpDir: dir, runner: async () => ({ code: 1, stdout: '', stderr: 'no image' }) });
    assert.equal(empty.ok, false);
    if (!empty.ok) assert.equal(empty.reason, 'empty');
    // 超限
    const big = await readClipboardImage({ platform: 'darwin', tmpDir: dir, maxBytes: 10, runner: okRunner });
    assert.equal(big.ok, false);
    if (!big.ok) assert.equal(big.reason, 'too_large');
    // 非 PNG（命令成功但内容错误）
    const bad = await readClipboardImage({
      platform: 'darwin', tmpDir: dir,
      runner: async (_cmd, args) => { writeFileSync(args[args.length - 1]!, 'not an image'); return { code: 0, stdout: '', stderr: '' }; },
    });
    assert.equal(bad.ok, false);
    if (!bad.ok) assert.equal(bad.reason, 'not_image');
    // 不支持平台
    const unsupported = await readClipboardImage({ platform: 'aix', tmpDir: dir });
    assert.equal(unsupported.ok, false);
    if (!unsupported.ok) assert.equal(unsupported.reason, 'unsupported');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('剪贴板图片：Linux Wayland/X11 与 Windows PowerShell 路径（注入 runner）', async () => {
  const dir = tempDir();
  try {
    const wl = await readClipboardImage({
      platform: 'linux', tmpDir: dir,
      runner: async (cmd) => {
        if (cmd === 'wl-paste') return { code: 0, stdout: PNG, stderr: '' };
        return { code: 1, stdout: '', stderr: '' };
      },
    });
    assert.equal(wl.ok, true);
    if (wl.ok) rmSync(path.dirname(wl.path), { recursive: true, force: true });

    const x11 = await readClipboardImage({
      platform: 'linux', tmpDir: dir,
      runner: async (cmd) => {
        if (cmd === 'xclip') return { code: 0, stdout: PNG, stderr: '' };
        return { code: 1, stdout: '', stderr: '' };
      },
    });
    assert.equal(x11.ok, true);
    if (x11.ok) rmSync(path.dirname(x11.path), { recursive: true, force: true });

    const win = await readClipboardImage({
      platform: 'win32', tmpDir: dir,
      runner: async (cmd, args) => {
        assert.equal(cmd, 'powershell.exe');
        writeFileSync(args[args.length - 1]!, PNG);
        return { code: 0, stdout: '', stderr: '' };
      },
    });
    assert.equal(win.ok, true);
    if (win.ok) rmSync(path.dirname(win.path), { recursive: true, force: true });
    const winEmpty = await readClipboardImage({ platform: 'win32', tmpDir: dir, runner: async () => ({ code: 2, stdout: '', stderr: '' }) });
    assert.equal(winEmpty.ok, false);
    if (!winEmpty.ok) assert.equal(winEmpty.reason, 'empty');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('installClipboardImagePaste：Ctrl+V 附加到 initialImages（最多 4 张）并拦截按键、失败提示原因', async () => {
  const stdin = new EventEmitter() as unknown as NodeJS.EventEmitter & { isTTY?: boolean; emit: (e: string, ...a: unknown[]) => boolean };
  stdin.isTTY = true;
  const out = new MiniOutput({ showThinking: false, stream: true });
  const printed: string[] = [];
  (out as unknown as { print: (s: string) => void }).print = (s: string) => { printed.push(s); };
  (out as unknown as { repaintInput: () => void }).repaintInput = () => {};
  const runOpts = { initialImages: undefined as string[] | undefined } as unknown as RunOptions;
  let calls = 0;
  const uninstall = installClipboardImagePaste(stdin, () => out, runOpts, {
    readImage: async () => {
      calls++;
      if (calls === 2) return { ok: false, reason: 'empty', message: '剪贴板中没有图片' };
      return { ok: true, path: `/tmp/clip-${calls}.png`, bytes: 100 };
    },
  });
  const tick = () => new Promise((r) => setTimeout(r, 10));
  // 非 Ctrl+V 不拦截
  const other = { name: 'v', ctrl: false, sequence: 'v' };
  stdin.emit('keypress', 'v', other);
  assert.equal(calls, 0);
  // Ctrl+V 成功
  const key1 = { name: 'v', ctrl: true, sequence: '\x16' };
  stdin.emit('keypress', '\x16', key1);
  await tick();
  assert.deepEqual(runOpts.initialImages, ['/tmp/clip-1.png']);
  assert.equal((key1 as { miniHandled?: boolean }).miniHandled, true);
  assert.equal((key1 as { miniBuffered?: boolean }).miniBuffered, true);
  assert.ok(printed.some((l) => l.includes('已附加剪贴板图片') && l.includes('/tmp/clip-1.png')), printed.join('\n'));
  // 失败提示原因，不加入列表
  stdin.emit('keypress', '\x16', { name: 'v', ctrl: true });
  await tick();
  assert.deepEqual(runOpts.initialImages, ['/tmp/clip-1.png']);
  assert.ok(printed.some((l) => l.includes('剪贴板中没有图片')), printed.join('\n'));
  // 达到 4 张上限：不再附加
  runOpts.initialImages = ['a', 'b', 'c', 'd'];
  stdin.emit('keypress', '\x16', { name: 'v', ctrl: true });
  await tick();
  assert.deepEqual(runOpts.initialImages, ['a', 'b', 'c', 'd']);
  assert.ok(printed.some((l) => l.includes('最多 4 张图片')), printed.join('\n'));
  // 卸载后不再响应
  uninstall();
  unused(existsSync);
  stdin.emit('keypress', '\x16', { name: 'v', ctrl: true });
  await tick();
  assert.equal(calls, 2);
});
function unused(_v: unknown): void { /* keep import for future probes */ }
