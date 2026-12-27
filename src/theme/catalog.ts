/**
 * 跨端主题目录（OpenCode `packages/tui/src/theme/*` + `discoverThemes` 对等）：
 * - 内置命名主题：opencode（默认 Omni 深浅色板）、tokyonight、gruvbox、catppuccin、nord、dracula；
 * - 自定义主题文件：`~/.config/opencode/themes/*.json`、`~/.config/omni/themes/*.json`、
 *   项目 `.opencode/themes/*.json`、`.omni/themes/*.json`（后者覆盖前者与内置同名主题）；
 * - 兼容三种 JSON 形态：
 *   1) 原生紧凑色板 `{ dark: ThemePalette, light: ThemePalette }`（可选 `tui.dark/light` 原始 TUI 键）
 *   2) OpenCode V1 `{ theme: { primary, text, background, ... } }`（值可为字符串或 {dark, light}）
 *   3) OpenCode V2/desktop `{ light: { palette }, dark: { palette } }`
 * TUI 与 Web 共用同一份目录与色板（Web `/api/themes` 下发、TUI `themeFor` 映射）。
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export interface ThemePalette {
  bg?: string;
  panel?: string;
  surface?: string;
  surfaceMuted?: string;
  text?: string;
  textMuted?: string;
  textDim?: string;
  primary?: string;
  secondary?: string;
  accent?: string;
  success?: string;
  warning?: string;
  error?: string;
  info?: string;
  diffAdd?: string;
  diffRemove?: string;
  border?: string;
  borderSubtle?: string;
  selectionBg?: string;
  selectionFg?: string;
}

export interface ThemeDefinition {
  name: string;
  label: string;
  source: 'builtin' | 'global' | 'project';
  dark?: ThemePalette;
  light?: ThemePalette;
  /** 原生自定义 TUI 色板键（直接覆盖 TuiTheme 字段；优先级高于紧凑映射） */
  tuiDark?: Record<string, unknown>;
  tuiLight?: Record<string, unknown>;
}

export const DEFAULT_THEME_NAME = 'opencode';

export const BUILTIN_THEMES: ThemeDefinition[] = [
  {
    name: 'opencode',
    label: 'OpenCode',
    source: 'builtin',
  },
  {
    name: 'tokyonight',
    label: 'Tokyonight',
    source: 'builtin',
    dark: {
      bg: '#1a1b26', panel: '#24283b', surface: '#1f2335', surfaceMuted: '#2a2f45',
      text: '#c0caf5', textMuted: '#a9b1d6', textDim: '#565f89',
      primary: '#7aa2f7', secondary: '#bb9af7', accent: '#ff9e64',
      success: '#9ece6a', warning: '#e0af68', error: '#f7768e', info: '#7dcfff',
      diffAdd: '#9ece6a', diffRemove: '#f7768e', border: '#3b4261', borderSubtle: '#2a2f45',
      selectionBg: '#283457', selectionFg: '#c0caf5',
    },
    light: {
      bg: '#e1e2e7', panel: '#d0d5e3', surface: '#e9e9ed', surfaceMuted: '#d8dbe6',
      text: '#273153', textMuted: '#5a6180', textDim: '#6b6f7a',
      primary: '#2e7de9', secondary: '#9854f1', accent: '#b15c00',
      success: '#587539', warning: '#8c6c3e', error: '#c94060', info: '#007197',
      diffAdd: '#587539', diffRemove: '#c94060', border: '#a8aecb', borderSubtle: '#c4c9dd',
      selectionBg: '#b7c8f5', selectionFg: '#1a2240',
    },
  },
  {
    name: 'gruvbox',
    label: 'Gruvbox',
    source: 'builtin',
    dark: {
      bg: '#282828', panel: '#3c3836', surface: '#32302f', surfaceMuted: '#45403d',
      text: '#ebdbb2', textMuted: '#a89984', textDim: '#928374',
      primary: '#83a598', secondary: '#d3869b', accent: '#fe8019',
      success: '#b8bb26', warning: '#fabd2f', error: '#fb4934', info: '#8ec07c',
      diffAdd: '#b8bb26', diffRemove: '#fb4934', border: '#504945', borderSubtle: '#3c3836',
      selectionBg: '#504945', selectionFg: '#fbf1c7',
    },
    light: {
      bg: '#fbf1c7', panel: '#ebdbb2', surface: '#f2e5bc', surfaceMuted: '#e8d9b0',
      text: '#3c3836', textMuted: '#7c6f64', textDim: '#928374',
      primary: '#076678', secondary: '#b16286', accent: '#af3a03',
      success: '#79740e', warning: '#b57614', error: '#9d0006', info: '#427b58',
      diffAdd: '#79740e', diffRemove: '#9d0006', border: '#bdae93', borderSubtle: '#d5c4a1',
      selectionBg: '#d5c4a1', selectionFg: '#282828',
    },
  },
  {
    name: 'catppuccin',
    label: 'Catppuccin',
    source: 'builtin',
    dark: {
      bg: '#1e1e2e', panel: '#313244', surface: '#24273a', surfaceMuted: '#363a4f',
      text: '#cdd6f4', textMuted: '#a6adc8', textDim: '#6c7086',
      primary: '#89b4fa', secondary: '#cba6f7', accent: '#fab387',
      success: '#a6e3a1', warning: '#f9e2af', error: '#f38ba8', info: '#89dceb',
      diffAdd: '#a6e3a1', diffRemove: '#f38ba8', border: '#45475a', borderSubtle: '#313244',
      selectionBg: '#45475a', selectionFg: '#cdd6f4',
    },
    light: {
      bg: '#eff1f5', panel: '#e6e9ef', surface: '#dce0e8', surfaceMuted: '#ccd0da',
      text: '#4c4f69', textMuted: '#6c6f85', textDim: '#9ca0b0',
      primary: '#1e66f5', secondary: '#8839ef', accent: '#fe640b',
      success: '#40a02b', warning: '#df8e1d', error: '#d20f39', info: '#209fb5',
      diffAdd: '#40a02b', diffRemove: '#d20f39', border: '#bcc0cc', borderSubtle: '#ccd0da',
      selectionBg: '#bcc0cc', selectionFg: '#1e1e2e',
    },
  },
  {
    name: 'nord',
    label: 'Nord',
    source: 'builtin',
    dark: {
      bg: '#2e3440', panel: '#3b4252', surface: '#434c5e', surfaceMuted: '#4c566a',
      text: '#eceff4', textMuted: '#d8dee9', textDim: '#616e88',
      primary: '#88c0d0', secondary: '#b48ead', accent: '#d08770',
      success: '#a3be8c', warning: '#ebcb8b', error: '#bf616a', info: '#81a1c1',
      diffAdd: '#a3be8c', diffRemove: '#bf616a', border: '#4c566a', borderSubtle: '#3b4252',
      selectionBg: '#4c566a', selectionFg: '#eceff4',
    },
    light: {
      bg: '#eceff4', panel: '#e5e9f0', surface: '#d8dee9', surfaceMuted: '#c8d0df',
      text: '#2e3440', textMuted: '#4c566a', textDim: '#7b88a1',
      primary: '#5e81ac', secondary: '#b48ead', accent: '#d08770',
      success: '#4c8f5f', warning: '#b7791f', error: '#bf616a', info: '#5e81ac',
      diffAdd: '#4c8f5f', diffRemove: '#bf616a', border: '#b8c0d0', borderSubtle: '#d8dee9',
      selectionBg: '#b8c0d0', selectionFg: '#2e3440',
    },
  },
  {
    name: 'dracula',
    label: 'Dracula',
    source: 'builtin',
    dark: {
      bg: '#282a36', panel: '#44475a', surface: '#343746', surfaceMuted: '#3d4154',
      text: '#f8f8f2', textMuted: '#bdc3d4', textDim: '#6272a4',
      primary: '#bd93f9', secondary: '#ff79c6', accent: '#ffb86c',
      success: '#50fa7b', warning: '#f1fa8c', error: '#ff5555', info: '#8be9fd',
      diffAdd: '#50fa7b', diffRemove: '#ff5555', border: '#44475a', borderSubtle: '#343746',
      selectionBg: '#44475a', selectionFg: '#f8f8f2',
    },
    light: {
      bg: '#f8f8f2', panel: '#e4e4ec', surface: '#ececf4', surfaceMuted: '#dedee8',
      text: '#282a36', textMuted: '#4d5163', textDim: '#6272a4',
      primary: '#644ac9', secondary: '#c2367f', accent: '#b85a1f',
      success: '#1f8f3a', warning: '#8f7a00', error: '#c92a2a', info: '#0f7f99',
      diffAdd: '#1f8f3a', diffRemove: '#c92a2a', border: '#c8c8d6', borderSubtle: '#dedee8',
      selectionBg: '#c8c8d6', selectionFg: '#282a36',
    },
  },
];

function asRecord(v: unknown): Record<string, unknown> | null {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

function normalizePalette(raw: unknown): ThemePalette | undefined {
  const r = asRecord(raw);
  if (!r) return undefined;
  const str = (v: unknown): string | undefined => typeof v === 'string' && /^#[0-9a-fA-F]{3,8}$|^rgb|^hsl/.test(v.trim()) ? v.trim() : undefined;
  const out: ThemePalette = {};
  const direct: (keyof ThemePalette)[] = [
    'bg', 'panel', 'surface', 'surfaceMuted', 'text', 'textMuted', 'textDim', 'primary', 'secondary', 'accent',
    'success', 'warning', 'error', 'info', 'diffAdd', 'diffRemove', 'border', 'borderSubtle', 'selectionBg', 'selectionFg',
  ];
  for (const k of direct) {
    const v = str(r[k]);
    if (v) out[k] = v;
  }
  // 常见别名（OpenCode/终端色板命名）
  const alias: Array<[string, keyof ThemePalette]> = [
    ['background', 'bg'], ['backgroundPanel', 'panel'], ['backgroundElement', 'surfaceMuted'],
    ['foreground', 'text'], ['muted', 'textMuted'], ['dim', 'textDim'],
    ['secondaryText', 'textMuted'], ['borderActive', 'primary'], ['diffAdded', 'diffAdd'], ['diffRemoved', 'diffRemove'],
    ['diffDelete', 'diffRemove'], ['neutral', 'bg'], ['ink', 'text'],
  ];
  for (const [from, to] of alias) {
    if (out[to] === undefined) {
      const v = str(r[from]);
      if (v) out[to] = v;
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/** 解析单个主题 JSON（兼容原生紧凑色板 / OpenCode V1 / OpenCode V2 desktop 格式） */
export function parseThemeDefinition(name: string, raw: unknown, source: ThemeDefinition['source'] = 'global'): ThemeDefinition | null {
  const r = asRecord(raw);
  if (!r) return null;
  const label = typeof r.name === 'string' && r.name.trim() ? r.name.trim() : name;
  const def: ThemeDefinition = { name, label, source };
  // OpenCode V1：{ theme: { primary, ... } }
  const v1 = asRecord(r.theme);
  if (v1) {
    const extract = (mode: 'dark' | 'light'): ThemePalette => {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(v1)) {
        if (typeof v === 'string') out[k] = v;
        else {
          const byMode = asRecord(v);
          if (byMode && typeof byMode[mode] === 'string') out[k] = byMode[mode];
        }
      }
      return normalizePalette(out) ?? {};
    };
    const dark = extract('dark');
    const light = extract('light');
    if (Object.keys(dark).length) def.dark = dark;
    if (Object.keys(light).length) def.light = light;
  }
  // OpenCode V2 desktop：{ light: { palette }, dark: { palette } }
  if (!def.dark && !def.light) {
    const lightObj = asRecord(r.light);
    const darkObj = asRecord(r.dark);
    const lightPalette = normalizePalette(asRecord(lightObj?.palette) ?? lightObj);
    const darkPalette = normalizePalette(asRecord(darkObj?.palette) ?? darkObj);
    if (darkPalette) def.dark = darkPalette;
    if (lightPalette) def.light = lightPalette;
  }
  // 原生紧凑色板：{ dark: ThemePalette, light: ThemePalette } 或 { palettes: { dark, light } }
  if (!def.dark && !def.light) {
    const palettes = asRecord(r.palettes) ?? r;
    const dark = normalizePalette(palettes.dark);
    const light = normalizePalette(palettes.light);
    if (dark) def.dark = dark;
    if (light) def.light = light;
  }
  // 原生 TUI 覆盖：{ tui: { dark: {...TuiTheme}, light: {...} } }
  const tui = asRecord(r.tui);
  if (tui) {
    const d = asRecord(tui.dark);
    const l = asRecord(tui.light);
    if (d) def.tuiDark = d;
    if (l) def.tuiLight = l;
  }
  if (!def.dark && !def.light && !def.tuiDark && !def.tuiLight) return null;
  return def;
}

/** 主题扫描目录（低 → 高优先级）：全局 opencode/omni，项目 .opencode/.omni */
export function themeDirectories(cwd = process.cwd()): Array<{ dir: string; source: 'global' | 'project' }> {
  const configHome = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
  return [
    { dir: path.join(configHome, 'opencode', 'themes'), source: 'global' },
    { dir: path.join(configHome, 'omni', 'themes'), source: 'global' },
    { dir: path.join(cwd, '.opencode', 'themes'), source: 'project' },
    { dir: path.join(cwd, '.omni', 'themes'), source: 'project' },
  ];
}

/** 发现自定义主题文件（同名后者覆盖前者；损坏 JSON 忽略） */
export function discoverCustomThemes(cwd = process.cwd()): ThemeDefinition[] {
  const byName = new Map<string, ThemeDefinition>();
  for (const { dir, source } of themeDirectories(cwd)) {
    if (!existsSync(dir)) continue;
    let files: string[];
    try {
      files = readdirSync(dir).filter((f) => f.endsWith('.json')).sort();
    } catch {
      continue;
    }
    for (const file of files) {
      try {
        const raw = JSON.parse(readFileSync(path.join(dir, file), 'utf8')) as unknown;
        const def = parseThemeDefinition(path.basename(file, '.json'), raw, source);
        if (def) byName.set(def.name, def);
      } catch {
        // 损坏/非 JSON 主题忽略，不阻塞启动
      }
    }
  }
  return [...byName.values()];
}

/** 完整主题目录（内置 + 自定义，自定义可覆盖内置同名项） */
export function getAllThemeDefinitions(cwd = process.cwd()): ThemeDefinition[] {
  const map = new Map<string, ThemeDefinition>();
  for (const def of BUILTIN_THEMES) map.set(def.name, def);
  for (const def of discoverCustomThemes(cwd)) map.set(def.name, def);
  // 内置默认排在首位，其余按字母排序（OpenCode dialog-theme-list 排序语义）
  const rest = [...map.values()].filter((d) => d.name !== DEFAULT_THEME_NAME)
    .sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));
  const first = map.get(DEFAULT_THEME_NAME);
  return first ? [first, ...rest] : rest;
}

/** 每个主题在 Web/状态接口中下发的可序列化形状 */
export function serializableThemeDefinition(def: ThemeDefinition): Omit<ThemeDefinition, 'tuiDark' | 'tuiLight'> {
  return { name: def.name, label: def.label, source: def.source, ...(def.dark ? { dark: def.dark } : {}), ...(def.light ? { light: def.light } : {}) };
}
