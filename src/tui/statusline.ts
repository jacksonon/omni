/**
 * TUI 底部状态行（metaRow）可配置项（对标 Codex `status_line` 的有序条目思路，
 * 同时保持 Omni 现有 metaRow 语义）：配置 `tui.statusLine` 为 item id 有序数组；
 * 缺省（未配置）走原有固定左右布局，配置后按数组顺序渲染并在窄屏按尾段裁剪。
 */
import { truncateToWidth } from '../output/format.js';
import { visualWidth } from './width.js';

export interface TuiStatusItemDef {
  id: string;
  label: string;
  labelEn: string;
}

export const TUI_STATUS_ITEMS: TuiStatusItemDef[] = [
  { id: 'directory', label: '当前目录（含分支）', labelEn: 'Current directory (with branch)' },
  { id: 'io', label: '输入/输出 token', labelEn: 'In/Out tokens' },
  { id: 'cache', label: '缓存命中', labelEn: 'Cache hit' },
  { id: 'context', label: '上下文用量', labelEn: 'Context usage' },
  { id: 'cost', label: '成本估算', labelEn: 'Estimated cost' },
  { id: 'model', label: '模型', labelEn: 'Model' },
  { id: 'effort', label: '思考级别', labelEn: 'Reasoning level' },
  { id: 'mode', label: '模式（Build/Plan）', labelEn: 'Mode (Build/Plan)' },
  { id: 'rate', label: '会话平均速率', labelEn: 'Session avg rate' },
];

export const DEFAULT_TUI_STATUS_ITEMS = ['directory', 'io', 'cache', 'context', 'cost'];
const IDS = new Set(TUI_STATUS_ITEMS.map((i) => i.id));

/** 过滤非法与重复 id，保留顺序（未知 id 忽略） */
export function normalizeStatusLine(items: readonly unknown[] | null | undefined): string[] {
  const out: string[] = [];
  for (const raw of items ?? []) {
    if (typeof raw !== 'string') continue;
    const id = raw.trim();
    if (!IDS.has(id) || out.includes(id)) continue;
    out.push(id);
  }
  return out;
}

export interface TuiStatusValues {
  directory: string;
  directoryShort: string;
  io: string;
  cache: string;
  context: string;
  cost: string;
  model: string;
  effort: string;
  mode: string;
  rate: string;
}

/**
 * 按配置顺序拼装状态行文本（纯函数，便于窄屏/顺序测试）。
 * 空值段隐藏；超宽时从尾部丢弃段落，只保留首段并尽量用 directoryShort；
 * 仍放不下则截断到可用宽度（含宽字符安全）。
 */
export function buildCustomStatusLine(
  items: readonly string[],
  values: TuiStatusValues,
  width: number
): string {
  const ids = normalizeStatusLine(items);
  if (ids.length === 0) return '';
  const segs = ids
    .map((id) => ({ id, text: values[id as keyof TuiStatusValues] ?? '' }))
    .filter((s) => s.text !== '');
  if (segs.length === 0) return '';
  const maxW = Math.max(1, width);
  const join = (list: { id: string; text: string }[]): string => `  ${list.map((s) => s.text).join(' · ')}`;
  let text = join(segs);
  while (segs.length > 1 && visualWidth(text) > maxW) {
    segs.pop();
    text = join(segs);
  }
  if (visualWidth(text) > maxW && segs[0]?.id === 'directory' && values.directoryShort) {
    segs[0] = { id: 'directory', text: values.directoryShort };
    text = join(segs);
  }
  if (visualWidth(text) > maxW) text = truncateToWidth(text, maxW);
  return text;
}

/** 配置面板行：`✓ 1 当前目录 …`（顺序号展示 enabled 顺序） */
export function statusLineOptionRight(active: readonly string[], id: string): string {
  const idx = active.indexOf(id);
  return idx >= 0 ? `✓ ${idx + 1}` : '·';
}

/** 切换某段开关（加入末尾 / 移除） */
export function toggleStatusLineItem(active: readonly string[], id: string): string[] {
  if (!IDS.has(id)) return [...active];
  return active.includes(id) ? active.filter((x) => x !== id) : [...active, id];
}

/** 在 enabled 顺序中左/右移动选中项（delta = -1 | 1）；未启用返回原数组 */
export function moveStatusLineItem(active: readonly string[], id: string, delta: -1 | 1): string[] {
  const list = [...active];
  const idx = list.indexOf(id);
  if (idx < 0) return list;
  const swap = idx + delta;
  if (swap < 0 || swap >= list.length) return list;
  [list[idx], list[swap]] = [list[swap]!, list[idx]!];
  return list;
}
