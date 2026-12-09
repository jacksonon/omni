import { execFileSync } from 'node:child_process';
import { truncateToWidth } from './output/format.js';

/**
 * 终端 UI 工具：ANSI 颜色、TTY 检测、spinner、运行时检测。
 *
 * 颜色规则：
 * - 管道/重定向输出（非 TTY）时自动禁用颜色，保证输出可被 grep/写入文件；
 * - 支持 NO_COLOR=1（强制关闭）与 FORCE_COLOR=1（强制开启）。
 */

/** 是否运行在 bun 运行时（OpenTUI 全屏 TUI 依赖 bun 的原生 FFI） */
export const isBun: boolean = typeof (globalThis as { Bun?: unknown }).Bun !== 'undefined';

/**
 * 是否接在真实终端上——决定"能不能交互/能不能做光标控制"（审批询问、ask_user、
 * spinner、实时输出、窗口标题），**与是否上色无关**。
 * ⚠️ 不要把 NO_COLOR/FORCE_COLOR 掺进来：`NO_COLOR=1` 的真实终端里，审批/信任询问
 * 会被静默跳过（fail-safe 拒绝一切），`FORCE_COLOR=1` 的管道里则会误当真终端去询问。
 */
export const isTTY: boolean = process.stdout.isTTY === true;

/**
 * 是否输出 ANSI 颜色：真实终端且未设 NO_COLOR；FORCE_COLOR=1 强制开启（优先级最高），
 * NO_COLOR=1 强制关闭。仅颜色决策用这个，交互决策用 isTTY。
 */
export function useColorFor(env: { FORCE_COLOR?: string; NO_COLOR?: string }, stdoutIsTTY: boolean): boolean {
  if (env.FORCE_COLOR === '1') return true; // 强制开启（优先级最高）
  if (Boolean(env.NO_COLOR)) return false; // 强制关闭（no-color.org：任意非空值均禁用颜色）
  return stdoutIsTTY;
}

export let useColor: boolean = useColorFor(process.env, isTTY);

/**
 * 颜色显式覆盖（codex exec --color 对等）：'always' 强制开 / 'never' 强制关 /
 * null 回到默认（环境变量 + TTY 判定）。wrap 系列闭包运行时读本绑定，
 * 置位后所有输出层（mini/console/markdown）即时生效，无需重建对象。
 */
export function setColorOverride(mode: 'always' | 'never' | null): void {
  if (mode === 'always') useColor = true;
  else if (mode === 'never') useColor = false;
  else useColor = useColorFor(process.env, isTTY);
}

/** exec --color 取值校验（always = 恒有颜色 / never = 纯文本 / auto = 跟随终端与环境变量） */
export type ColorMode = 'always' | 'never' | 'auto';
export function parseColorMode(raw: string): ColorMode {
  if (raw === 'always' || raw === 'never' || raw === 'auto') return raw;
  throw new Error(`--color 仅支持 always | never | auto（收到「${raw}」）`);
}

const wrap =
  (code: string) =>
  (s: string): string =>
    useColor ? `\x1b[${code}m${s}\x1b[0m` : s;

export const bold = wrap('1');
export const dim = wrap('2');
export const italic = wrap('3');
export const cyan = wrap('36');
export const magenta = wrap('35');
export const green = wrap('32');
export const yellow = wrap('33');
export const red = wrap('31');

/**
 * 终端窗口/标签页标题的 OSC 0 序列（`\x1b]0;标题\x07`，tab/窗口标题通用）。
 * 标题会清洗掉控制字符（防注入任意转义序列）；纯函数，便于单元断言。
 */
export function terminalTitleSequence(title: string): string {
  return `\x1b]0;${title.replace(/[\x00-\x1f\x7f]/g, '')}\x07`;
}

/**
 * 把文本写进系统剪贴板（codex `/copy` 对等；TUI 拖选复制同源）：
 * 先尝试 OSC52（主流终端支持，零外部依赖），再回退平台工具
 * （macOS pbcopy / Linux wl-copy→xclip / Windows PowerShell Set-Clipboard）。
 * 任一成功即可；全部失败静默（复制失败不打断流程，调用方自行提示）。
 * runner 可注入（测试用假执行器断言调用；缺省真执行）。
 */
/** OSC52 剪贴板序列（纯函数；调用方只在 TTY 下发送，管道里是垃圾字节） */
export function osc52Sequence(text: string): string {
  return `\x1b]52;c;${Buffer.from(text, 'utf8').toString('base64')}\x07`;
}

export function copyTextToClipboard(
  text: string,
  runner: (cmd: string, args: string[], input: string) => void = (cmd, args, input) => {
    execFileSync(cmd, args, { input });
  }
): void {
  if (!text) return;
  // OSC52 只发给真终端（setTerminalTitle 同理；管道/文件里是垃圾字节）
  if (isTTY) {
    try {
      process.stdout.write(osc52Sequence(text));
    } catch {
      /* 发送失败 → 回退子进程 */
    }
  }
  try {
    if (process.platform === 'darwin') runner('pbcopy', [], text);
    else if (process.platform === 'linux') {
      try {
        runner('wl-copy', [], text);
      } catch {
        runner('xclip', ['-selection', 'clipboard'], text);
      }
    } else if (process.platform === 'win32') {
      runner('powershell', ['-NoProfile', '-Command', 'Set-Clipboard'], text);
    }
  } catch {
    /* 无剪贴板工具（如最小容器）→ 静默，调用方提示 */
  }
}

/** 设置终端窗口/标签页标题（仅 TTY 下发送——非 TTY 无窗口可设置，写了也是垃圾字节） */
export function setTerminalTitle(title: string): void {
  if (!isTTY) return;
  process.stdout.write(terminalTitleSequence(title));
}

export interface Spinner {
  /** 停止并清除 spinner 行，可附带一条结束消息 */
  stop(msg?: string): void;
  /** 动态修改 spinner 的提示文字 */
  setText(text: string): void;
}

/** 简单 spinner：仅 TTY 下显示，写入 stderr（不污染 stdout 的输出流） */
export function createSpinner(text: string): Spinner {
  if (!isTTY || !process.stderr.isTTY) {
    return {
      stop: () => {},
      setText: () => {},
    };
  }
  const frames = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];
  let i = 0;
  let stopped = false;
  const render = () => {
    const maxW = Math.max(10, (process.stderr.columns || 80) - 4);
    process.stderr.write(`\r${cyan(frames[i++ % frames.length])} ${dim(truncateToWidth(text, maxW))}\x1b[K`);
  };
  render();
  const id = setInterval(render, 80);
  return {
    setText: (t) => {
      text = t;
    },
    stop: (msg = '') => {
      if (stopped) return;
      stopped = true;
      clearInterval(id);
      process.stderr.write(msg ? `\r\x1b[K${msg}\n` : '\r\x1b[K');
    },
  };
}
