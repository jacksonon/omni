/** mini 共用面板配色；未知背景使用终端默认色，避免亮色终端出现黑块。 */
import { useColor } from '../ui.js';

/** 解析 COLORFGBG 环境变量背景位（如 `15;0` → dark，`default;default` → undefined）。 */
export function parseColorFgBg(raw: string | undefined): boolean | undefined {
  if (!raw) return undefined;
  const tail = raw.split(';').at(-1)?.trim();
  if (!tail) return undefined;
  const background = Number(tail);
  if (Number.isNaN(background)) return undefined;
  return background < 7 || background === 8;
}

let dark: boolean | undefined = parseColorFgBg(process.env.COLORFGBG);
const hasValidColorFgBg = dark !== undefined;

/** 是否支持 24-bit 真彩（macOS Terminal.app 等仅支持 256 色时回退 256 色码）。 */
export function supportsTrueColor(env: NodeJS.ProcessEnv = process.env): boolean {
  return /truecolor|24bit/i.test(env.COLORTERM ?? '');
}

/** 当前终端是否为暗色背景（undefined = 未知）。 */
export function isMiniDark(): boolean | undefined {
  return dark;
}

export function miniPanelBackground(env: NodeJS.ProcessEnv = process.env, darkOverride: boolean | undefined = dark): string {
  if (!useColor) return '';
  if (darkOverride === undefined) return '\x1b[49m';
  if (!supportsTrueColor(env)) return darkOverride ? '\x1b[48;5;236m' : '\x1b[48;5;254m';
  return darkOverride ? '\x1b[48;2;38;38;43m' : '\x1b[48;2;240;240;240m';
}

export function miniSelection(env: NodeJS.ProcessEnv = process.env): string {
  if (!useColor) return '';
  if (!supportsTrueColor(env)) return '\x1b[48;5;68m\x1b[38;5;15m';
  return '\x1b[48;2;88;151;245m\x1b[30m';
}

/** 状态文字按亮暗背景取色；未知背景沿用终端前景，避免浅色终端浅金字难读。 */
export function miniStatusColor(running = false, env: NodeJS.ProcessEnv = process.env, darkOverride: boolean | undefined = dark): string {
  if (!useColor) return '';
  if (darkOverride === undefined) return '\x1b[39m';
  if (!supportsTrueColor(env)) {
    return running
      ? (darkOverride ? '\x1b[38;5;141m' : '\x1b[38;5;55m')
      : (darkOverride ? '\x1b[38;5;180m' : '\x1b[38;5;130m');
  }
  return running
    ? (darkOverride ? '\x1b[38;2;181;145;229m' : '\x1b[38;2;109;40;217m')
    : (darkOverride ? '\x1b[38;2;215;180;124m' : '\x1b[38;2;146;64;14m');
}

/** 在 readline 安装前查询背景，避免终端应答被当成用户输入。 */
export async function detectMiniTheme(): Promise<void> {
  if (hasValidColorFgBg || dark !== undefined) return;
  const input = process.stdin;
  if (!input.isTTY || !process.stdout.isTTY || !useColor) return;
  const wasRaw = input.isRaw;
  const wasPaused = input.isPaused();
  await new Promise<void>(resolve => {
    let pending = '';
    const finish = () => {
      clearTimeout(timer);
      input.off('data', onData);
      input.pause();
      if (!input.destroyed && typeof input.setRawMode === 'function') input.setRawMode(wasRaw);
      // 剥除超时的残缺 OSC 11 应答，避免 `\x1b]11;rgb:...` 泄漏到用户输入流。
      const cleaned = pending.replace(/\x1b\]11;[^\x07\x1b]*(?:\x07|\x1b\\)?/g, '').replace(/\x1b\]1?$/, '');
      if (cleaned && !input.destroyed) input.unshift(Buffer.from(cleaned));
      if (!wasPaused && !input.destroyed) input.resume();
      resolve();
    };
    const onData = (chunk: Buffer) => {
      pending += chunk.toString();
      const match = /\x1b\]11;rgb:([\da-f]+)\/([\da-f]+)\/([\da-f]+)(?:\x07|\x1b\\)/i.exec(pending);
      if (!match) return;
      const rgb = match.slice(1, 4).map(s => parseInt(s!, 16) / (16 ** s!.length - 1));
      dark = rgb[0]! * 0.2126 + rgb[1]! * 0.7152 + rgb[2]! * 0.0722 < 0.5;
      pending = pending.replace(match[0], '');
      finish();
    };
    const timer = setTimeout(finish, 150);
    if (typeof input.setRawMode === 'function') input.setRawMode(true);
    input.on('data', onData);
    input.resume();
    process.stdout.write('\x1b]11;?\x07');
  });
}
