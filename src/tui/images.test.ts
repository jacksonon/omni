import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { attachClipboardImageToRun, collectTuiImages, imageDimensions, tuiImageSummary } from './images.js';

/** 构造最小 PNG（签名 + IHDR 宽高；无需完整像素数据给尺寸/加载用） */
function fakePng(width: number, height: number): Buffer {
  const buf = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0);
  buf.writeUInt32BE(13, 8);
  buf.write('IHDR', 12, 'ascii');
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  return buf;
}

test('attachClipboardImageToRun：Ctrl+V 读取剪贴板 PNG 追加 initialImages、上限 4 张、失败原因透传', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'omni-tui-img-'));
  try {
    const png = fakePng(640, 480);
    const runOpts: { initialImages?: string[] } = {};
    const writeRunner = async (_cmd: string, args: string[]) => {
      writeFileSync(args[args.length - 1]!, png);
      return { code: 0, stdout: '', stderr: '' };
    };
    const ok = await attachClipboardImageToRun(runOpts, { platform: 'darwin', tmpDir: dir, runner: writeRunner });
    assert.equal(ok.ok, true);
    if (ok.ok) {
      assert.equal(ok.count, 1);
      assert.equal(runOpts.initialImages?.length, 1);
      assert.equal(runOpts.initialImages?.[0], ok.path);
      assert.deepEqual(imageDimensions(ok.path), { width: 640, height: 480 });
      rmSync(path.dirname(ok.path), { recursive: true, force: true });
    }
    // 达到上限：不再调用读取
    let called = 0;
    runOpts.initialImages = ['/a.png', '/b.png', '/c.png', '/d.png'];
    const limit = await attachClipboardImageToRun(runOpts, { platform: 'darwin', tmpDir: dir, runner: async () => { called++; return { code: 0, stdout: '', stderr: '' }; } });
    assert.equal(limit.ok, false);
    if (!limit.ok) {
      assert.equal(limit.reason, 'limit');
      assert.ok(limit.message.includes('4'));
    }
    assert.equal(called, 0);
    // 空剪贴板 / 非图片
    runOpts.initialImages = [];
    const empty = await attachClipboardImageToRun(runOpts, { platform: 'darwin', tmpDir: dir, runner: async () => ({ code: 1, stdout: '', stderr: '' }) });
    assert.equal(empty.ok, false);
    if (!empty.ok) assert.equal(empty.reason, 'empty');
    const bad = await attachClipboardImageToRun(runOpts, {
      platform: 'darwin', tmpDir: dir,
      runner: async (_cmd, args) => { writeFileSync(args[args.length - 1]!, 'not-png'); return { code: 0, stdout: '', stderr: '' }; },
    });
    assert.equal(bad.ok, false);
    if (!bad.ok) assert.equal(bad.reason, 'not_image');
    assert.deepEqual(runOpts.initialImages, []);
    assert.equal(imageDimensions('/no/such/file.png'), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('collectTuiImages：@ 提及 + 初始/剪贴板路径合并去重、坏路径跳过、上限 4 张；摘要含文件名与尺寸', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'omni-tui-col-'));
  try {
    const a = path.join(dir, 'a.png');
    const b = path.join(dir, 'b.png');
    const c = path.join(dir, 'c.png');
    writeFileSync(a, fakePng(320, 200));
    writeFileSync(b, fakePng(800, 600));
    writeFileSync(c, fakePng(10, 20));
    writeFileSync(path.join(dir, 'bad.png'), 'not-png');
    writeFileSync(path.join(dir, 'note.txt'), 'text');
    const images = await collectTuiImages(`看图 @${a} 和 @${b} @note.txt`, [a, b, path.join(dir, 'bad.png'), c], dir, 4);
    assert.equal(images.length, 3);
    assert.equal(images[0]!.path, a);
    assert.equal(images[1]!.path, b);
    assert.equal(images[2]!.path, c);
    const summary = tuiImageSummary(images);
    assert.equal(summary, '[图片] #1 a.png 320×200 · #2 b.png 800×600 · #3 c.png 10×20');
    assert.equal(tuiImageSummary([]), '');
    const capped = await collectTuiImages('', [a, b, c], dir, 2);
    assert.equal(capped.length, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
