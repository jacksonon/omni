/**
 * TUI 图片附件（Codex clipboard_paste.rs / transcript_image.rs 对等）：
 * - 剪贴板图片读取复用 mini 的 `readClipboardImage`（平台命令 + PNG 校验 + 8MB 上限）；
 * - Ctrl+V 把 PNG 路径追加到 `runOpts.initialImages`（最多 4 张），提交时与 @ 提及图片一起去重合并；
 * - 转录区以 `[图片] #1 name.png 640×480` 摘要行做文本内联预览（不依赖 Kitty/Sixel 终端协议）。
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import {
  collectImageAttachments,
  loadImageAttachment,
  MAX_IMAGE_FILES,
  type ImageAttachment,
} from '../agent/context.js';
import type { RunOptions } from '../agent/types.js';
import {
  readClipboardImage,
  type ClipboardImageOptions,
  type ClipboardImageResult,
} from '../cli/clipboard-image.js';

/** 可注入读取函数（探针/测试用；生产默认走平台命令 readClipboardImage） */
let clipboardReader = (opts: ClipboardImageOptions): Promise<ClipboardImageResult> => readClipboardImage(opts);
export function setClipboardImageReaderForTests(
  reader: ((opts: ClipboardImageOptions) => Promise<ClipboardImageResult>) | null
): void {
  clipboardReader = reader ?? ((opts) => readClipboardImage(opts));
}

export type ClipboardPasteOutcome =
  | { ok: true; count: number; path: string; bytes: number }
  | { ok: false; reason: 'limit' | 'unsupported' | 'empty' | 'not_image' | 'too_large' | 'failed'; message: string };

/** 读取剪贴板图片并追加到下一轮附件列表（注入 reader 便于单测/探针）。 */
export async function attachClipboardImageToRun(
  runOpts: Pick<RunOptions, 'initialImages'>,
  opts: ClipboardImageOptions = {},
  maxFiles = MAX_IMAGE_FILES
): Promise<ClipboardPasteOutcome> {
  const current = runOpts.initialImages ?? [];
  if (current.length >= maxFiles) {
    return { ok: false, reason: 'limit', message: `最多 ${maxFiles} 张图片` };
  }
  let res: ClipboardImageResult;
  try {
    res = await clipboardReader(opts);
  } catch (err) {
    return { ok: false, reason: 'failed', message: err instanceof Error ? err.message : String(err) };
  }
  if (!res.ok) return { ok: false, reason: res.reason, message: res.message };
  const next = [...current, res.path];
  runOpts.initialImages = next;
  return { ok: true, count: next.length, path: res.path, bytes: res.bytes };
}

/** 文件头校验（剪贴板 PNG / 常见图片格式），损坏或伪造扩展名跳过 */
function looksLikeImage(file: string): boolean {
  try {
    const buf = readFileSync(file).subarray(0, 12);
    if (buf.length < 4) return false;
    if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return true; // PNG
    if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return true; // JPEG
    if (buf.toString('ascii', 0, 4) === 'GIF8') return true;
    if (buf.length >= 12 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') return true;
    return false;
  } catch {
    return false;
  }
}

/** 读取图片文件尺寸（PNG IHDR；其它格式/失败返回 null） */
export function imageDimensions(file: string): { width: number; height: number } | null {
  try {
    const buf = readFileSync(file);
    if (buf.length < 24) return null;
    if (buf.readUInt32BE(0) === 0x89504e47 && buf.toString('ascii', 12, 16) === 'IHDR') {
      return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
    }
  } catch {
    /* ignore */
  }
  return null;
}

/** 合并 @ 提及图片 + 剪贴板/初始附件（路径去重、上限 4 张、超限/坏图静默跳过） */
export async function collectTuiImages(
  text: string,
  initialPaths: readonly string[],
  cwd = process.cwd(),
  maxFiles = MAX_IMAGE_FILES
): Promise<ImageAttachment[]> {
  const images: ImageAttachment[] = (await collectImageAttachments(text, cwd, maxFiles).catch(() => []))
    .filter((img) => looksLikeImage(path.resolve(cwd, img.path)));
  const seen = new Set(images.map((img) => path.resolve(cwd, img.path)));
  for (const file of initialPaths) {
    if (images.length >= maxFiles) break;
    const abs = path.resolve(cwd, file);
    if (seen.has(abs) || !looksLikeImage(abs)) continue;
    const att = await loadImageAttachment(abs, abs).catch(() => null);
    if (!att) continue;
    seen.add(abs);
    images.push(att);
  }
  return images;
}

/** 转录区图片占位摘要（Codex transcript_image 的文本内联预览对等） */
export function tuiImageSummary(images: readonly ImageAttachment[]): string {
  if (images.length === 0) return '';
  const parts = images.map((img, i) => {
    const abs = path.resolve(img.path);
    const dim = imageDimensions(abs);
    const size = dim ? ` ${dim.width}×${dim.height}` : '';
    return `#${i + 1} ${path.basename(img.path)}${size}`;
  });
  return `[图片] ${parts.join(' · ')}`;
}
