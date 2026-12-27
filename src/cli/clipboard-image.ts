/**
 * mini 剪贴板图片粘贴（Codex `clipboard_paste.rs` 对等）：
 * 读取系统剪贴板中的图片 → 写 PNG 到运行时临时目录（校验 PNG 签名 + 8MB 上限）→
 * 交给 `runOpts.initialImages`（下一轮随用户消息作为 vision 附件发送）。
 * 平台命令通过注入 runner 测试；无图片/无权限/超限返回具体原因。
 */
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { MAX_IMAGE_BYTES } from '../agent/context.js';
import { dim } from '../ui.js';
import { MiniOutput } from '../output/mini.js';
import type { RunOptions } from '../agent/types.js';
import type { MiniInputKey } from './mini-input.js';

const execFileAsync = promisify(execFile);

export interface ClipboardRunResult {
  code: number;
  stdout: Buffer | string;
  stderr: string;
}
export type ClipboardRunner = (
  command: string,
  args: string[],
  timeoutMs: number
) => Promise<ClipboardRunResult>;

export interface ClipboardImageOptions {
  platform?: NodeJS.Platform;
  tmpDir?: string;
  maxBytes?: number;
  runner?: ClipboardRunner;
  timeoutMs?: number;
}

export type ClipboardImageResult =
  | { ok: true; path: string; bytes: number }
  | { ok: false; reason: 'unsupported' | 'empty' | 'not_image' | 'too_large' | 'failed'; message: string };

const defaultRunner: ClipboardRunner = async (command, args, timeoutMs) => {
  try {
    const { stdout, stderr } = await execFileAsync(command, args, { timeout: timeoutMs, maxBuffer: 32 * 1024 * 1024 });
    return { code: 0, stdout: stdout as Buffer | string, stderr: String(stderr ?? '') };
  } catch (err) {
    const e = err as { code?: number | string; stdout?: Buffer | string; stderr?: Buffer | string; message?: string };
    return {
      code: typeof e.code === 'number' ? e.code : 1,
      stdout: e.stdout ?? '',
      stderr: String(e.stderr ?? e.message ?? ''),
    };
  }
};

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function validPng(buf: Buffer): boolean {
  return buf.length > PNG_MAGIC.length && buf.subarray(0, PNG_MAGIC.length).equals(PNG_MAGIC);
}

function ensureTmpDir(base?: string): string {
  const dir = base ?? path.join(os.tmpdir(), 'omni-clipboard');
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  return dir;
}

function cleanupPaths(paths: string[]): void {
  for (const p of paths) rmSync(p, { force: true });
}

/**
 * 读取剪贴板图片并落盘为 PNG。返回失败原因（空剪贴板 / 非图片 / 超大 / 不支持平台 / 命令失败）。
 * 成功时由调用方负责在会话结束后清理（临时目录 ~/tmp/omni-clipboard）。
 */
export async function readClipboardImage(opts: ClipboardImageOptions = {}): Promise<ClipboardImageResult> {
  const platform = opts.platform ?? process.platform;
  const runner = opts.runner ?? defaultRunner;
  const timeoutMs = opts.timeoutMs ?? 5000;
  const maxBytes = opts.maxBytes ?? MAX_IMAGE_BYTES;
  const baseDir = ensureTmpDir(opts.tmpDir);
  const workDir = mkdtempSync(path.join(baseDir, 'paste-'));
  const outPath = path.join(workDir, `clipboard-${Date.now()}.png`);
  const tempExtras: string[] = [];
  try {
    if (platform === 'darwin') {
      // 先尝试 «class PNGf»；macOS 截图/浏览器图片通常在剪贴板同时提供 PNGf
      const scriptPng = [
        'on run argv',
        '  set outPath to item 1 of argv',
        '  set pngData to the clipboard as «class PNGf»',
        '  set outFile to open for access POSIX file outPath with write permission',
        '  write pngData to outFile',
        '  close access outFile',
        'end run',
      ].join('\n');
      let r = await runner('osascript', ['-e', scriptPng, outPath], timeoutMs);
      if (r.code !== 0) {
        // 退路：剪贴板只有 TIFF（部分旧应用）→ 写临时 TIFF 再 sips 转 PNG
        const tiffPath = path.join(workDir, 'clipboard.tiff');
        tempExtras.push(tiffPath);
        const scriptTiff = [
          'on run argv',
          '  set outPath to item 1 of argv',
          '  set tiffData to the clipboard as «class TIFF»',
          '  set outFile to open for access POSIX file outPath with write permission',
          '  write tiffData to outFile',
          '  close access outFile',
          'end run',
        ].join('\n');
        r = await runner('osascript', ['-e', scriptTiff, tiffPath], timeoutMs);
        if (r.code === 0) {
          const conv = await runner('sips', ['-s', 'format', 'png', tiffPath, '--out', outPath], timeoutMs);
          if (conv.code !== 0) {
            cleanupPaths([...tempExtras, outPath]);
            return { ok: false, reason: 'failed', message: `剪贴板图片转换失败：${String(conv.stderr || '').split('\n')[0]}` };
          }
        } else {
          return { ok: false, reason: 'empty', message: '剪贴板中没有图片' };
        }
      }
    } else if (platform === 'linux') {
      // Wayland → X11 fallback（xclip 输出到 stdout；timeout 防止 selection 阻塞）
      const wl = await runner('wl-paste', ['--type', 'image/png', '--no-newline'], timeoutMs);
      let data: Buffer;
      if (wl.code === 0 && wl.stdout) {
        data = Buffer.isBuffer(wl.stdout) ? wl.stdout : Buffer.from(wl.stdout, 'binary');
      } else {
        const xc = await runner('xclip', ['-selection', 'clipboard', '-t', 'image/png', '-o'], timeoutMs);
        if (xc.code !== 0 || !xc.stdout) {
          return { ok: false, reason: (wl.code === 0 || xc.code === 1) ? 'empty' : 'failed', message: '剪贴板中没有图片或读取失败' };
        }
        data = Buffer.isBuffer(xc.stdout) ? xc.stdout : Buffer.from(xc.stdout, 'binary');
      }
      writeFileSync(outPath, data);
    } else if (platform === 'win32') {
      const ps = [
        'Add-Type -AssemblyName System.Windows.Forms,System.Drawing',
        '$img = [System.Windows.Forms.Clipboard]::GetImage()',
        'if ($img -eq $null) { exit 2 }',
        `$img.Save($args[0], [System.Drawing.Imaging.ImageFormat]::Png)`,
      ].join('; ');
      const r = await runner('powershell.exe', ['-NoProfile', '-Command', ps, outPath], timeoutMs);
      if (r.code === 2 || r.code !== 0) {
        return { ok: false, reason: r.code === 2 ? 'empty' : 'failed', message: r.code === 2 ? '剪贴板中没有图片' : '读取剪贴板图片失败' };
      }
    } else {
      return { ok: false, reason: 'unsupported', message: `当前平台不支持读取剪贴板图片（${platform}）` };
    }
    if (!existsSync(outPath)) return { ok: false, reason: 'empty', message: '剪贴板中没有图片' };
    const stat = statSync(outPath);
    if (stat.size <= 0) return { ok: false, reason: 'empty', message: '剪贴板中没有图片' };
    if (stat.size > maxBytes) {
      cleanupPaths([outPath]);
      return { ok: false, reason: 'too_large', message: `剪贴板图片超过 ${Math.round(maxBytes / 1024 / 1024)}MB 上限` };
    }
    const buf = readFileSync(outPath);
    if (!validPng(buf)) {
      cleanupPaths([outPath]);
      return { ok: false, reason: 'not_image', message: '剪贴板内容不是有效 PNG 图片' };
    }
    return { ok: true, path: outPath, bytes: stat.size };
  } catch (err) {
    cleanupPaths([outPath]);
    return { ok: false, reason: 'failed', message: `读取剪贴板图片失败：${(err as Error)?.message ?? String(err)}` };
  } finally {
    cleanupPaths(tempExtras);
    // 清理空目录不影响；成功路径保留 outPath 供当轮发送
    try {
      if (existsSync(workDir) && !existsSync(outPath)) rmSync(workDir, { recursive: true, force: true });
    } catch { /* ignore */ }
  }
}

/** 安装 Ctrl+V 剪贴板图片粘贴（仅 TTY；返回卸载函数；测试可注入 readImage） */
export function installClipboardImagePaste(
  stdin: NodeJS.EventEmitter & { isTTY?: boolean },
  getOut: () => unknown,
  runOpts: RunOptions,
  deps: { readImage?: () => Promise<ClipboardImageResult>; maxFiles?: number } = {}
): () => void {
  if (!stdin.isTTY) return () => {};
  const readImage = deps.readImage ?? (() => readClipboardImage());
  const maxFiles = deps.maxFiles ?? 4;
  let busy = false;
  const onKey = (text: string, key?: MiniInputKey) => {
    if (!(key?.ctrl && (key.name === 'v' || key.name === 'V'))) return;
    const out = getOut();
    if (!(out instanceof MiniOutput)) {
      // 非 MiniOutput 环境不拦截
      return;
    }
    Object.assign(key, { miniHandled: true, miniBuffered: true });
    if (busy) return;
    const currentBefore = runOpts.initialImages ?? [];
    if (currentBefore.length >= maxFiles) {
      out.print(dim(`剪贴板图片未附加：最多 ${maxFiles} 张图片（可先用 @路径 移除或发送当前附件）`));
      out.repaintInput();
      return;
    }
    busy = true;
    void readImage().then((res) => {
      const current = runOpts.initialImages ?? [];
      if (!res.ok) {
        out.print(dim(`剪贴板图片未附加：${res.message}`));
        out.repaintInput();
        return;
      }
      if (current.length >= maxFiles) {
        out.print(dim(`剪贴板图片未附加：最多 ${maxFiles} 张图片（可先用 @路径 移除或发送当前附件）`));
        out.repaintInput();
        return;
      }
      runOpts.initialImages = [...current, res.path];
      const rel = `[图片 ${runOpts.initialImages.length}]`;
      out.print(dim(`（已附加剪贴板图片 ${rel}：${res.path}）`));
      out.repaintInput();
    }).catch((err) => {
      out.print(dim(`剪贴板图片未附加：${(err as Error)?.message ?? String(err)}`));
      out.repaintInput();
    }).finally(() => { busy = false; });
  };
  stdin.on('keypress', onKey);
  return () => stdin.off('keypress', onKey);
}
