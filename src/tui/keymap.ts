/**
 * 可配置 keymap（对标 OpenCode `packages/tui/src/config/keybind.ts` + `context/keymap.tsx`）：
 *
 * - 配置 `keybinds`: `{ [actionId]: "ctrl+p,super+k" | ["<leader>f"] | false }`
 *   （逗号分隔多绑定；`false` / `"none"` 显式解绑；特殊 actionId `leader` 设置前缀键）
 * - `<leader>` 前缀默认 `ctrl+x`（保留 Omni 既有 Ctrl+X 前缀快捷键），`leader.timeout`
 *   毫秒（缺省 2000，与 OpenCode `leader_timeout` 同义）
 * - 冲突校验：同一键位被多个 action 声明时保留配置覆盖项、记录 conflict（供 `/keymap` 展示）；
 *   `/keymap` 捕获面板在写入前拒绝撞键
 *
 * 纯模块：不读写文件/终端，供 interactive.ts、/keymap 面板与单测共用。
 */
import type { TuiKey } from './render.js';
import { TUI_SHORTCUTS } from './shortcuts.js';

export type KeybindValue = string | string[] | false;
export type KeybindConfig = Record<string, KeybindValue>;

export type KeymapSpecial = 'palette' | 'find' | 'select' | 'raw' | 'stash-save' | 'stash-pop' | 'stash-list';

export interface KeymapActionDef {
  id: string;
  /** 逗号分隔的默认绑定；`<leader>x` 为前缀序列 */
  default: string;
  description: string;
  descriptionEn: string;
  /** 绑定触发时交给 runCommand 的斜杠命令（special 动作由调用方处理） */
  command?: string;
  special?: KeymapSpecial;
  /** 不在 `/keymap` 列表展示（leader 单独展示） */
  hidden?: boolean;
}

export const DEFAULT_LEADER = 'ctrl+x';
export const DEFAULT_LEADER_TIMEOUT = 2000;

/** 保留 Omni 既有 Ctrl+X 前缀绑定（t/p/m/v/s/l/h/u/r/c/y/?）——与 TUI_SHORTCUTS 单一事实源同步 */
const LEGACY_ACTION_META: { key: string; id: string; zh: string; en: string }[] = [
  { key: 't', id: 'command.theme', zh: '主题选择', en: 'Choose theme' },
  { key: 'p', id: 'permission.list', zh: '权限设置', en: 'Permissions' },
  { key: 'm', id: 'model.list', zh: '模型列表', en: 'List models' },
  { key: 'v', id: 'variant.list', zh: '思考级别 / 变体', en: 'Reasoning level / variant' },
  { key: 's', id: 'opencode.settings', zh: '设置', en: 'Settings' },
  { key: 'l', id: 'plan.toggle', zh: '计划模式开关', en: 'Toggle plan mode' },
  { key: 'h', id: 'thinking.toggle', zh: '思考过程显示开关', en: 'Toggle thinking visibility' },
  { key: 'u', id: 'session.undo', zh: '撤销文件修改', en: 'Undo file changes' },
  { key: 'r', id: 'session.redo', zh: '重做文件修改', en: 'Redo file changes' },
  { key: 'c', id: 'session.clear', zh: '清空上下文', en: 'Clear conversation' },
  { key: 'y', id: 'messages.copy', zh: '复制回复 / 代码块 / 引用', en: 'Copy reply / code / quote' },
  { key: '?', id: 'help.show', zh: '帮助', en: 'Help' },
];

const LEGACY_ACTIONS: KeymapActionDef[] = LEGACY_ACTION_META.map((item) => ({
  id: item.id,
  default: `<leader>${item.key}`,
  description: item.zh,
  descriptionEn: item.en,
  command: TUI_SHORTCUTS[item.key],
}));

/** 动作定义（顺序即 `/keymap` 面板展示顺序与默认冲突裁决顺序） */
export const KEYMAP_ACTIONS: KeymapActionDef[] = [
  { id: 'leader', default: DEFAULT_LEADER, description: 'Leader 前缀键', descriptionEn: 'Leader key', hidden: true },
  {
    id: 'command.palette.show',
    default: 'ctrl+p,ctrl+shift+p,super+k',
    description: '打开命令面板',
    descriptionEn: 'Open command palette',
    special: 'palette',
  },
  {
    id: 'session.find',
    default: '<leader>f,super+f',
    description: '会话内查找',
    descriptionEn: 'Find in session',
    special: 'find',
  },
  {
    id: 'transcript.select',
    default: 'f6',
    description: '键盘选择转录文本（语义复制）',
    descriptionEn: 'Select transcript text (semantic copy)',
    special: 'select',
  },
  {
    id: 'transcript.raw',
    default: 'alt+r',
    description: '切换原始输出模式',
    descriptionEn: 'Toggle raw output mode',
    special: 'raw',
  },
  {
    id: 'prompt.stash',
    default: 'none',
    description: '暂存当前输入（Prompt Stash）',
    descriptionEn: 'Stash prompt',
    special: 'stash-save',
  },
  {
    id: 'prompt.stash.pop',
    default: 'none',
    description: '取出最近暂存的提示词',
    descriptionEn: 'Pop stashed prompt',
    special: 'stash-pop',
  },
  {
    id: 'prompt.stash.list',
    default: 'none',
    description: '查看暂存的提示词列表',
    descriptionEn: 'List stashed prompts',
    special: 'stash-list',
  },
  ...LEGACY_ACTIONS,
  { id: 'session.new', default: '<leader>n', description: '新建会话', descriptionEn: 'New session', command: '/new' },
  { id: 'app.exit', default: '<leader>q', description: '退出', descriptionEn: 'Quit', command: '/exit' },
];

export const KEYMAP_ACTION_BY_ID: Record<string, KeymapActionDef> = Object.fromEntries(
  KEYMAP_ACTIONS.map((d) => [d.id, d])
);

/* ---------------- 按键规范化 ---------------- */

const MODIFIER_ALIASES: Record<string, 'ctrl' | 'shift' | 'meta' | 'super'> = {
  ctrl: 'ctrl',
  control: 'ctrl',
  shift: 'shift',
  meta: 'meta',
  alt: 'meta',
  option: 'meta',
  super: 'super',
  cmd: 'super',
  command: 'super',
};

const KEY_ALIASES: Record<string, string> = {
  esc: 'escape',
  enter: 'return',
  kpenter: 'return',
  linefeed: 'return',
  pgup: 'pageup',
  pgdown: 'pagedown',
  spacebar: 'space',
};

function normalizeKeyName(raw: string): { name: string; shifted?: boolean } | null {
  const s = raw.trim();
  if (!s) return null;
  const lower = s.toLowerCase();
  if (lower === 'space' || raw === ' ') return { name: 'space' };
  if (KEY_ALIASES[lower]) return { name: KEY_ALIASES[lower]! };
  if (s.length === 1) {
    if (/[A-Z]/.test(s)) return { name: s.toLowerCase(), shifted: true };
    if (/[a-z]/.test(s)) return { name: s };
    // 标点/符号键：不携带隐式 shift（终端对 `?` 等可能报 shift，但用户配置按字符写）
    return { name: s };
  }
  return { name: lower };
}

function canonicalChord(parts: { ctrl: boolean; shift: boolean; meta: boolean; super: boolean }, name: string): string {
  const mods: string[] = [];
  if (parts.ctrl) mods.push('ctrl');
  if (parts.shift) mods.push('shift');
  if (parts.meta) mods.push('meta');
  if (parts.super) mods.push('super');
  return [...mods, name].join('+');
}

/** 解析配置键串（`ctrl+shift+p` / `?` / `escape`）→ 规范 chord；非法返回 null */
export function parseKeySpec(spec: string): string | null {
  const raw = spec.trim();
  if (!raw) return null;
  if (raw === '+') return '+';
  const tokens = raw.split('+').map((t) => t.trim()).filter(Boolean);
  // 末尾为 '+' 的单键（如 "ctrl++"）容错：把空段还原为 '+'
  if (raw.endsWith('++')) tokens.push('+');
  if (tokens.length === 0) return null;
  const mods = { ctrl: false, shift: false, meta: false, super: false };
  let keyToken: string | null = null;
  for (const token of tokens) {
    const alias = MODIFIER_ALIASES[token.toLowerCase()];
    if (alias) {
      mods[alias] = true;
      continue;
    }
    if (keyToken !== null) return null; // 多个非修饰键：非法
    keyToken = token;
  }
  if (keyToken === null) return null;
  const key = normalizeKeyName(keyToken);
  if (!key) return null;
  if (key.shifted) mods.shift = true;
  return canonicalChord(mods, key.name);
}

/** TuiKey 按键事件 → 规范 chord（纯修饰键/未知返回 null） */
export function keyEventToChord(key: TuiKey): string | null {
  let name = key.name || '';
  let ctrl = !!key.ctrl;
  let shift = !!key.shift;
  let meta = !!(key.meta || key.option);
  const superMod = !!key.super;
  const seq = key.sequence || '';
  // 控制字符（Ctrl+A..Z / ESC）在部分终端下 name 为空、只给 sequence
  if (!name && seq.length === 1) {
    const code = seq.charCodeAt(0);
    if (code >= 1 && code <= 26) {
      name = String.fromCharCode(96 + code);
      ctrl = true;
    } else if (code === 127) {
      name = 'backspace';
    } else if (code === 27) {
      name = 'escape';
    }
  }
  if (!name) return null;
  if (name === ' ') name = 'space';
  if (KEY_ALIASES[name.toLowerCase()]) name = KEY_ALIASES[name.toLowerCase()]!;
  if (name === 'escape' || name === 'esc') return 'escape';
  if (name.length > 1) name = name.toLowerCase();
  if (name.length === 1) {
    if (/[A-Z]/.test(name)) {
      name = name.toLowerCase();
      shift = true;
    } else if (!/[a-z]/.test(name)) {
      // 标点键忽略终端附带的 shift（`?` / `!` 等按字符本身匹配）
      shift = false;
    }
  }
  if (['shift', 'ctrl', 'control', 'meta', 'alt', 'option', 'super', 'cmd', 'command'].includes(name)) return null;
  return canonicalChord({ ctrl, shift, meta, super: superMod }, name);
}

/** 用于 `/keymap` 展示的键名（`<leader>t` 保持原样） */
export function formatBinding(binding: string): string {
  return binding;
}

/* ---------------- 解析与冲突校验 ---------------- */

export interface KeymapConflict {
  binding: string;
  kept: string;
  dropped: string;
  reason: 'override' | 'conflict';
}

export interface BindingTarget {
  actionId: string;
  command?: string;
  special?: KeymapSpecial;
  /** 原始（规范化后）绑定字符串 */
  raw: string;
}

export interface ResolvedKeymap {
  leader: string;
  leaderTimeout: number;
  /** actionId → 生效绑定（规范串，`<leader>x` 原样） */
  actions: Record<string, string[]>;
  /** 非前缀单 chord → 动作 */
  singleBindings: Map<string, BindingTarget>;
  /** leader 之后的第二键 chord → 动作 */
  leaderBindings: Map<string, BindingTarget>;
  conflicts: KeymapConflict[];
  errors: string[];
  defs: KeymapActionDef[];
  /** 原始配置（/keymap 捕获后追加并重新解析） */
  overrides: KeybindConfig;
}

type Entry = BindingTarget & {
  kind: 'chord' | 'leader';
  chord: string;
  priority: number;
  kept: boolean;
};

function parseBindingValue(
  actionId: string,
  command: string | undefined,
  special: KeymapActionDef['special'],
  raw: KeybindValue,
  priority: number,
  errors: string[]
): Entry[] {
  const items: string[] = raw === false
    ? []
    : Array.isArray(raw)
      ? raw.flatMap((v) => (typeof v === 'string' ? v.split(',') : []))
      : typeof raw === 'string'
        ? raw.split(',')
        : [];
  const entries: Entry[] = [];
  for (const item of items) {
    const text = item.trim();
    if (!text) continue;
    if (text.toLowerCase() === 'none' || text.toLowerCase() === 'false') continue;
    if (text.startsWith('<leader>')) {
      const suffix = text.slice('<leader>'.length).trim();
      const parsed = parseKeySpec(suffix);
      if (!parsed) {
        errors.push(`无效快捷键「${text}」（动作 ${actionId}）`);
        continue;
      }
      entries.push({ actionId, command, special, raw: `<leader>${parsed}`, kind: 'leader', chord: parsed, priority, kept: true });
      continue;
    }
    const parsed = parseKeySpec(text);
    if (!parsed) {
      errors.push(`无效快捷键「${text}」（动作 ${actionId}）`);
      continue;
    }
    entries.push({ actionId, command, special, raw: parsed, kind: 'chord', chord: parsed, priority, kept: true });
  }
  return entries;
}

/**
 * 解析配置 → 运行时 keymap。
 * · 缺省使用 KEYMAP_ACTIONS 默认绑定（保留既有 Ctrl+X 前缀快捷键）
 * · 配置覆盖优先于默认；显式配置项与默认项撞键时覆盖项胜出并记录 conflict
 * · 同一优先级撞键保留先出现项，后者丢弃并记录 conflict
 */
export function resolveKeymap(overrides?: KeybindConfig, leaderTimeout?: number): ResolvedKeymap {
  const config: KeybindConfig = overrides && typeof overrides === 'object' ? overrides : {};
  const errors: string[] = [];
  // Leader 键
  let leader = DEFAULT_LEADER;
  if (typeof config.leader === 'string' && config.leader.trim() && config.leader !== 'none') {
    const parsed = parseKeySpec(config.leader);
    if (parsed) leader = parsed;
    else errors.push(`无效 leader 键「${config.leader}」，回退 ${DEFAULT_LEADER}`);
  }
  const timeout = Number.isFinite(leaderTimeout) && (leaderTimeout as number) > 0
    ? Math.floor(leaderTimeout as number)
    : DEFAULT_LEADER_TIMEOUT;
  const defs = KEYMAP_ACTIONS;
  const entries: Entry[] = [];
  for (const def of defs) {
    if (def.id === 'leader') continue;
    const hasOverride = Object.prototype.hasOwnProperty.call(config, def.id);
    const raw: KeybindValue = hasOverride ? config[def.id]! : def.default;
    entries.push(...parseBindingValue(def.id, def.command, def.special, raw, hasOverride ? 1 : 0, errors));
  }
  const single = new Map<string, Entry>();
  const leaderMap = new Map<string, Entry>();
  const conflicts: KeymapConflict[] = [];
  for (const entry of entries) {
    const map = entry.kind === 'leader' ? leaderMap : single;
    const existing = map.get(entry.chord);
    if (!existing) {
      map.set(entry.chord, entry);
      continue;
    }
    if (existing.actionId === entry.actionId) {
      // 同一动作重复绑定同一键：去重（后者不重复占位）
      entry.kept = false;
      continue;
    }
    if (entry.priority > existing.priority) {
      existing.kept = false;
      map.set(entry.chord, entry);
      conflicts.push({ binding: entry.raw, kept: entry.actionId, dropped: existing.actionId, reason: 'override' });
    } else {
      entry.kept = false;
      conflicts.push({ binding: entry.raw, kept: existing.actionId, dropped: entry.actionId, reason: 'conflict' });
    }
  }
  const actions: Record<string, string[]> = {};
  for (const def of defs) actions[def.id] = [];
  actions.leader = [leader];
  const singleBindings = new Map<string, BindingTarget>();
  const leaderBindings = new Map<string, BindingTarget>();
  for (const entry of entries) {
    if (!entry.kept) continue;
    actions[entry.actionId]!.push(entry.raw);
    const target: BindingTarget = { actionId: entry.actionId, command: entry.command, special: entry.special, raw: entry.raw };
    if (entry.kind === 'leader') leaderBindings.set(entry.chord, target);
    else singleBindings.set(entry.chord, target);
  }
  return { leader, leaderTimeout: timeout, actions, singleBindings, leaderBindings, conflicts, errors, defs, overrides: config };
}

export type KeymapMatch =
  | { kind: 'leader' }
  | { kind: 'action'; actionId: string; command?: string; special?: KeymapSpecial }
  | { kind: 'cancel-leader' }
  | { kind: 'none' };

/** 按键分发：leader 前缀激活时匹配 `<leader>x` 第二键；否则先看 leader 键 / 全局单键 */
export function matchKeymap(keymap: ResolvedKeymap, key: TuiKey, leaderActive: boolean): KeymapMatch {
  if (leaderActive) {
    const chord = keyEventToChord(key);
    if (!chord) return { kind: 'cancel-leader' };
    if (chord === 'escape') return { kind: 'cancel-leader' };
    const target = keymap.leaderBindings.get(chord);
    if (target) return { kind: 'action', actionId: target.actionId, command: target.command, special: target.special };
    return { kind: 'cancel-leader' };
  }
  const chord = keyEventToChord(key);
  if (!chord) return { kind: 'none' };
  if (chord === keymap.leader) return { kind: 'leader' };
  const target = keymap.singleBindings.get(chord);
  if (target) return { kind: 'action', actionId: target.actionId, command: target.command, special: target.special };
  return { kind: 'none' };
}

/** 校验单个动作的新绑定是否可用（`/keymap` 捕获面板写入前调用；撞键/非法返回原因） */
export function validateKeybind(
  keymap: ResolvedKeymap,
  actionId: string,
  value: KeybindValue
): { ok: true; binding: string | null } | { ok: false; error: string } {
  if (actionId === 'leader') {
    if (value === false) return { ok: false, error: 'leader 不能解绑' };
    const spec = Array.isArray(value) ? value[0] : value;
    if (typeof spec !== 'string' || !spec.trim()) return { ok: false, error: 'leader 键不能为空' };
    const chord = parseKeySpec(spec);
    if (!chord) return { ok: false, error: `无效按键：${spec}` };
    const owner = keymap.singleBindings.get(chord) ?? keymap.leaderBindings.get(chord);
    if (owner && owner.actionId !== actionId) {
      return { ok: false, error: `按键 ${chord} 已被「${actionLabel(owner.actionId)}」占用` };
    }
    return { ok: true, binding: chord };
  }
  const def = KEYMAP_ACTION_BY_ID[actionId];
  if (!def) return { ok: false, error: `未知动作：${actionId}` };
  if (value === false || value === 'none') return { ok: true, binding: null };
  const items = (Array.isArray(value) ? value : [value])
    .flatMap((v) => (typeof v === 'string' ? v.split(',') : []))
    .map((s) => s.trim())
    .filter(Boolean);
  if (items.length === 0) return { ok: true, binding: null };
  const raw = items[0]!;
  let kind: 'chord' | 'leader' = 'chord';
  let chord: string | null;
  if (raw.startsWith('<leader>')) {
    kind = 'leader';
    chord = parseKeySpec(raw.slice('<leader>'.length));
  } else {
    chord = parseKeySpec(raw);
  }
  if (!chord) return { ok: false, error: `无效按键：${raw}` };
  const target = kind === 'leader' ? keymap.leaderBindings.get(chord) : keymap.singleBindings.get(chord);
  if (target && target.actionId !== actionId) {
    return { ok: false, error: `按键 ${raw} 已被「${actionLabel(target.actionId)}」占用` };
  }
  if (kind === 'chord' && chord === keymap.leader) {
    return { ok: false, error: `按键 ${chord} 是 leader 前缀键` };
  }
  return { ok: true, binding: kind === 'leader' ? `<leader>${chord}` : chord };
}

/** 面板展示名（中英文按当前语言） */
export function actionLabel(actionId: string, lang: 'zh' | 'en' = 'zh'): string {
  const def = KEYMAP_ACTION_BY_ID[actionId];
  if (!def) return actionId;
  return lang === 'en' ? def.descriptionEn : def.description;
}

/** 配置里写回动作的绑定值（false 表示解绑） */
export function keybindConfigValue(binding: string | null): string | false {
  return binding === null ? false : binding;
}

/** 配置覆盖写回新配置对象（不修改原对象） */
export function withKeybindOverride(
  keymap: ResolvedKeymap,
  actionId: string,
  binding: string | null
): KeybindConfig {
  return { ...keymap.overrides, [actionId]: keybindConfigValue(binding) };
}
