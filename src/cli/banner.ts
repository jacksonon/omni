/**
 * 启动 banner：展示版本、模型、API 地址、工具列表、权限级别与配置来源。
 */
import type { OmniConfig } from '../config/index.js';
import { visualWidth } from '../tui/width.js';
import { bold, cyan, dim } from '../ui.js';
import { VERSION } from '../version.js';

const PERMISSION_LABEL: Record<string, string> = {
  full: '直通',
  safe: '危险命令询问',
  ask: '全部询问',
  read: '只读',
};

export function printBanner(cfg: OmniConfig, toolNames?: string[]): void {
  const names = toolNames && toolNames.length > 0 ? toolNames : ['read_file', 'write_file', 'list_directory', 'search_code', 'run_command'];
  console.log(`${bold(cyan('Omni'))} v${VERSION} ${dim('— Agent 工程')}`);
  console.log(`${dim('模型:')} ${bold(cfg.model)}${cfg.baseURL ? ` ${dim('· API:')} ${cfg.baseURL}` : ''} ${dim('· 步数上限:')} ${cfg.maxSteps}`);
  const width = Math.max(40, (process.stdout as { columns?: number }).columns || 80);
  const avail = Math.max(16, width - visualWidth('工具: '));
  const toolLines: string[] = [];
  let cur: string[] = [];
  let curW = 0;
  for (const name of names) {
    const sep = cur.length ? 2 : 0;
    const w = visualWidth(name);
    if (cur.length && curW + sep + w > avail) {
      toolLines.push(cur.map((n) => cyan(n)).join(', '));
      cur = [name];
      curW = w;
    } else {
      cur.push(name);
      curW += sep + w;
    }
  }
  if (cur.length) toolLines.push(cur.map((n) => cyan(n)).join(', '));
  const maxLines = 3;
  if (toolLines.length > maxLines) {
    const kept = toolLines.slice(0, maxLines);
    kept[maxLines - 1] = `${kept[maxLines - 1]} ${dim(`…（共 ${names.length} 个）`)}`;
    toolLines.splice(0, toolLines.length, ...kept);
  }
  console.log(`${dim('工具:')} ${toolLines[0] ?? ''}`);
  for (const extra of toolLines.slice(1)) console.log(`      ${extra}`);
  console.log(`${dim('权限:')} ${cyan(cfg.permission)}（${PERMISSION_LABEL[cfg.permission] ?? ''}）`);
  console.log(`${dim('配置来源:')} ${cfg.sources.length ? cfg.sources.join(' → ') : '默认值'}\n`);
}
