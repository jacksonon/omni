/**
 * TUI 终端标题（对标 OpenCode `packages/tui/src/app.tsx` 的 terminal.title 逻辑）：
 * - 配置 `terminal.title` 默认 true；false = 不管理标题
 * - 无会话标题 → `Omni`；有标题 → `Omni | <title>`（>40 字符截成 37 + …）
 * - 退出/销毁清理标题（写空 OSC 0），避免遗留旧会话标题
 */
import type { OmniConfig } from '../config/index.js';
import { setTerminalTitle } from '../ui.js';

export const OPENCODE_TITLE_MAX = 40;

export function opencodeTerminalTitle(sessionTitle: string | null | undefined): string {
  const title = (sessionTitle ?? '').trim().replace(/\s+/g, ' ');
  if (!title) return 'Omni';
  const clipped = title.length > OPENCODE_TITLE_MAX ? `${title.slice(0, OPENCODE_TITLE_MAX - 3)}…` : title;
  return `Omni | ${clipped}`;
}

/** 根据配置计算应设置的标题；null = `terminal.title=false`（不写入标题） */
export function tuiTerminalTitle(
  sessionTitle: string | null | undefined,
  cfg: Pick<OmniConfig, 'terminal'> | null | undefined
): string | null {
  if (cfg?.terminal?.title === false) return null;
  return opencodeTerminalTitle(sessionTitle);
}

/** 应用 TUI 终端标题；clear=true 时写空标题（退出清理）。返回实际写入的标题（null = 禁用） */
export function applyTuiTerminalTitle(
  sessionTitle: string | null | undefined,
  cfg: Pick<OmniConfig, 'terminal'> | null | undefined,
  opts: { clear?: boolean } = {}
): string | null {
  if (cfg?.terminal?.title === false) return null;
  const title = opts.clear ? '' : opencodeTerminalTitle(sessionTitle);
  setTerminalTitle(title);
  return title;
}
