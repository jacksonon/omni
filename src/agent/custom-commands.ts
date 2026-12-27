/**
 * Custom commands（OpenCode ConfigCommand / Codex reusable prompts 对等）。
 *
 * 三类来源（后者覆盖同名前者）：
 *   1. Markdown 文件：全局 `~/.config/omni|opencode/command(s)/**\/*.md`；
 *      项目 `.omni|.opencode/command(s)/**\/*.md`；启用插件的 `command(s)` 目录。
 *      文件名（相对路径去 `.md`）即命令名，YAML frontmatter 支持 description / agent /
 *      model / variant / subtask(subagent)，正文为模板。
 *   2. 可执行插件导出（plugin.json executable 的 `commands`）。
 *   3. 配置文件 `commands` / `command` 映射（优先级最高）。
 *
 * 模板求值（对齐 OpenCode config/plugin/command.ts）：
 *   · `$ARGUMENTS` 原文替换；`$1..$N` 按 parseArguments 分词，最后一个位置占位符吃掉剩余参数；
 *   · 无占位符且有参数时在模板末尾追加 `\n\n<args>`；
 *   · `` !`cmd` `` 在模板（替换参数前的原文）上识别并执行 shell，结果替换回模板；
 *     参数文本不会反过来构成 shell 块。
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, type Dirent } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { OmniConfig } from '../config/index.js';
import { loadPluginRuntime, pluginCommandDirs } from './plugins.js';

export interface CustomCommandContext {
  args: string;
  rawArgs: string;
  cwd: string;
  sessionId?: string;
  command: string;
}

export interface CustomCommandResult {
  prompt?: string;
  output?: string;
}

export interface CustomCommand {
  name: string;
  description?: string;
  template?: string;
  agent?: string;
  model?: string;
  subagent?: boolean;
  run?: (ctx: CustomCommandContext) => Promise<unknown> | unknown;
  source: 'global' | 'project' | 'plugin' | 'plugin-exec' | 'config';
  path?: string;
}

export function parseCommandArguments(input: string): string[] {
  const argsRegex = /\[Image\s+\d+\]|(?<!\S)"[^"]*"(?!\S)|(?<!\S)'[^']*'(?!\S)|\S+/gi;
  const quotedRegex = /^(["'])([^]*)\1$/;
  return (String(input).match(argsRegex) ?? []).map((argument) => argument.replace(quotedRegex, '$2'));
}

/** 配置 commands 条目的模型字段归一化为 provider/model(#variant) 字符串 */
export function normalizeCommandModel(model: unknown, variant?: unknown): string | undefined {
  if (typeof model === 'string' && model.trim()) {
    const m = model.trim();
    if (typeof variant === 'string' && variant.trim() && !m.includes('#')) return `${m}#${variant.trim()}`;
    return m;
  }
  if (model && typeof model === 'object' && !Array.isArray(model)) {
    const obj = model as Record<string, unknown>;
    const provider = typeof obj.provider === 'string' ? obj.provider : typeof obj.providerID === 'string' ? obj.providerID : '';
    const name = typeof obj.model === 'string' ? obj.model : typeof obj.modelID === 'string' ? obj.modelID : typeof obj.id === 'string' ? obj.id : '';
    const v = typeof obj.variant === 'string' ? obj.variant : typeof variant === 'string' ? variant : '';
    if (provider && name) return `${provider}/${name}${v ? `#${v}` : ''}`;
  }
  return undefined;
}

/** 解析 Markdown 开头 YAML frontmatter（轻量 key: value；支持引号/布尔） */
export function parseCommandFrontmatter(content: string): { fields: Record<string, string | boolean>; body: string } {
  if (!content.startsWith('---')) return { fields: {}, body: content };
  const end = content.indexOf('\n---', 3);
  if (end < 0) return { fields: {}, body: content };
  const fm = content.slice(3, end);
  const fields: Record<string, string | boolean> = {};
  for (const line of fm.split('\n')) {
    const m = line.match(/^\s*([A-Za-z][\w-]*)\s*:\s*(.*)$/);
    if (!m) continue;
    const key = m[1]!.toLowerCase();
    const raw = m[2]!.trim();
    const val = raw.replace(/^["']|["']$/g, '');
    if (val === 'true' || val === 'yes') fields[key] = true;
    else if (val === 'false' || val === 'no') fields[key] = false;
    else fields[key] = val;
  }
  const bodyStart = content.indexOf('\n', end + 4);
  const body = bodyStart >= 0 ? content.slice(bodyStart + 1) : '';
  return { fields, body };
}

function readCommandMarkdown(file: string, name: string, source: CustomCommand['source']): CustomCommand | null {
  let raw: string;
  try {
    raw = readFileSync(file, 'utf8');
  } catch {
    return null;
  }
  const { fields, body } = parseCommandFrontmatter(raw);
  const template = body.trim();
  if (!template) return null;
  const model = normalizeCommandModel(fields.model, fields.variant);
  return {
    name,
    ...(typeof fields.description === 'string' && fields.description ? { description: fields.description } : {}),
    template,
    ...(typeof fields.agent === 'string' && fields.agent ? { agent: fields.agent } : {}),
    ...(model ? { model } : {}),
    ...(fields.subtask === true || fields.subagent === true ? { subagent: true } : {}),
    source,
    path: file,
  };
}

function scanCommandDir(dir: string, source: CustomCommand['source'], out: CustomCommand[], depth = 0, baseDir = dir): void {
  if (depth > 4 || !existsSync(dir)) return;
  let entries: Dirent[];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
      scanCommandDir(full, source, out, depth + 1, baseDir);
    } else if (entry.isFile() && entry.name.endsWith('.md')) {
      const rel = path.relative(baseDir, full).replace(/\\/g, '/').replace(/\.md$/, '');
      const cmd = readCommandMarkdown(full, rel, source);
      if (cmd) out.push(cmd);
    }
  }
}

function configHome(): string {
  return process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
}

/** 向上寻找项目根（.git 目录/文件存在即停在当前层；最多 8 层） */
function projectRoots(cwd: string): string[] {
  const roots: string[] = [path.resolve(cwd)];
  let dir = path.resolve(cwd);
  for (let i = 0; i < 8; i++) {
    if (existsSync(path.join(dir, '.git'))) return roots;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
    roots.push(dir);
  }
  return roots;
}

/** 同步发现 Markdown/配置来源的自定义命令（不含可执行插件导出） */
export function discoverCustomCommandsSync(cwd: string, cfg?: Pick<OmniConfig, 'commands' | 'command'> | null): CustomCommand[] {
  const map = new Map<string, CustomCommand>();
  const addDir = (dir: string, source: CustomCommand['source']) => {
    const found: CustomCommand[] = [];
    scanCommandDir(dir, source, found);
    for (const cmd of found) map.set(cmd.name, cmd);
  };
  const xdg = configHome();
  for (const base of [path.join(xdg, 'omni'), path.join(xdg, 'opencode')]) {
    addDir(path.join(base, 'command'), 'global');
    addDir(path.join(base, 'commands'), 'global');
  }
  // 项目：越靠近 cwd 优先级越高 → 先处理较远目录（reverse projectRoots）
  const roots = projectRoots(cwd).reverse();
  for (const root of roots) {
    addDir(path.join(root, '.omni', 'command'), 'project');
    addDir(path.join(root, '.omni', 'commands'), 'project');
    addDir(path.join(root, '.opencode', 'command'), 'project');
    addDir(path.join(root, '.opencode', 'commands'), 'project');
  }
  for (const dir of pluginCommandDirs()) addDir(dir, 'plugin');

  const configCommands = { ...(cfg?.command ?? {}), ...(cfg?.commands ?? {}) };
  for (const [rawName, rawEntry] of Object.entries(configCommands)) {
    const name = rawName.replace(/^\//, '').trim();
    if (!name || !rawEntry || typeof rawEntry !== 'object') continue;
    const entry = rawEntry as unknown as Record<string, unknown>;
    const template = typeof entry.template === 'string' ? entry.template : '';
    if (!template.trim()) continue;
    const model = normalizeCommandModel(entry.model, entry.variant);
    map.set(name, {
      name,
      ...(typeof entry.description === 'string' ? { description: entry.description } : {}),
      template,
      ...(typeof entry.agent === 'string' && entry.agent ? { agent: entry.agent } : {}),
      ...(model ? { model } : {}),
      ...(entry.subtask === true || entry.subagent === true ? { subagent: true } : {}),
      source: 'config',
    });
  }
  return [...map.values()];
}

/** 异步加载全部自定义命令（含可执行插件导出的 commands，覆盖同名文件命令，config 最后覆盖） */
export async function loadCustomCommands(
  cwd: string,
  cfg?: Pick<OmniConfig, 'commands' | 'command'> | null,
  opts?: { plugins?: string[] }
): Promise<{ commands: CustomCommand[]; errors: string[] }> {
  const sync = discoverCustomCommandsSync(cwd, cfg);
  const map = new Map(sync.map((cmd) => [cmd.name, cmd]));
  const runtime = await loadPluginRuntime({ cwd, ...(opts?.plugins !== undefined ? { plugins: opts.plugins } : {}) });
  for (const [name, def] of Object.entries(runtime.commands)) {
    map.set(name, {
      name,
      ...(def.description ? { description: def.description } : {}),
      ...(def.template ? { template: def.template } : {}),
      ...(def.run ? { run: def.run as CustomCommand['run'] } : {}),
      source: 'plugin-exec',
    });
  }
  return { commands: [...map.values()], errors: runtime.errors };
}

/** 模板参数/shell 替换（OpenCode evaluateTemplate 对等） */
export function expandCommandTemplate(
  template: string,
  rawArgs: string,
  opts: { cwd?: string; timeoutMs?: number; allowShell?: boolean } = {}
): string {
  const input = String(rawArgs ?? '');
  const args = parseCommandArguments(input);
  const placeholderRegex = /\$([1-9]\d*)/g;
  const argumentRegex = /\$(?:ARGUMENTS|([1-9]\d*))/g;
  const shellRegex = /!`([^`]+)`/g;
  const placeholders = template.match(placeholderRegex) ?? [];
  const last = Math.max(0, ...placeholders.map((item) => Number(item.slice(1))));
  const substitute = (value: string): string =>
    value.replace(argumentRegex, (match, index: string) => {
      if (match === '$ARGUMENTS') return input;
      const position = Number(index);
      const argIndex = position - 1;
      if (argIndex >= args.length) return '';
      if (position === last) return args.slice(argIndex).join(' ');
      return args[argIndex] ?? '';
    });
  // shell 块只在模板原文识别；参数替换在识别之后进行（参数不能注入新的 !`...`）
  const shellBlocks = Array.from(template.matchAll(shellRegex));
  if (shellBlocks.length > 0 && opts.allowShell === false) {
    throw new Error('Shell interpolation is disabled for untrusted workspaces');
  }
  const sources = shellBlocks.map((match) => substitute(match[1] ?? ''));
  const cwd = opts.cwd ?? process.cwd();
  const timeout = opts.timeoutMs ?? 15000;
  const outputs = sources.map((source) => {
    const isWin = process.platform === 'win32';
    const shell = isWin ? (process.env.ComSpec || 'cmd') : (process.env.SHELL || '/bin/sh');
    const shellArgs = isWin ? ['/d', '/s', '/c', source] : ['-c', source];
    try {
      return execFileSync(shell, shellArgs, {
        cwd,
        encoding: 'utf8',
        timeout,
        stdio: ['ignore', 'pipe', 'pipe'],
        maxBuffer: 1024 * 1024,
      });
    } catch (err) {
      const e = err as { stderr?: unknown; stdout?: unknown; message?: string };
      const detail = String(e.stderr ?? e.stdout ?? e.message ?? err).trim().slice(0, 500);
      throw new Error(`Shell interpolation failed for ${JSON.stringify(source)}: ${detail}`);
    }
  });
  const parts = template.split(shellRegex);
  const withArguments = parts
    .map((part, index) => (index % 2 === 1 ? (outputs[(index - 1) / 2] ?? '') : substitute(part)))
    .join('');
  const hasPlaceholder = placeholders.length > 0 || template.includes('$ARGUMENTS');
  return (hasPlaceholders(hasPlaceholder, input) ? `${withArguments}\n\n${input}` : withArguments).trim();
}

function hasPlaceholders(hasPlaceholder: boolean, input: string): boolean {
  return !hasPlaceholder && input.trim().length > 0;
}

/** 执行自定义命令：模板展开为 prompt，或调用插件 handler 返回 prompt/output */
export async function executeCustomCommand(
  command: CustomCommand,
  rawArgs: string,
  opts: { cwd?: string; sessionId?: string; timeoutMs?: number; allowShell?: boolean } = {}
): Promise<CustomCommandResult & { error?: string }> {
  const cwd = opts.cwd ?? process.cwd();
  if (command.run) {
    try {
      const result = await command.run({
        args: parseCommandArguments(rawArgs).join(' '),
        rawArgs,
        cwd,
        sessionId: opts.sessionId,
        command: command.name,
      });
      if (typeof result === 'string') return { output: result };
      if (result && typeof result === 'object') {
        const obj = result as Record<string, unknown>;
        return {
          ...(typeof obj.prompt === 'string' ? { prompt: obj.prompt } : {}),
          ...(typeof obj.output === 'string' ? { output: obj.output } : {}),
        };
      }
      return {};
    } catch (err) {
      return { error: err instanceof Error ? err.message : String(err) };
    }
  }
  if (command.template) {
    try {
      return { prompt: expandCommandTemplate(command.template, rawArgs, { cwd, timeoutMs: opts.timeoutMs, allowShell: opts.allowShell }) };
    } catch (err) {
      return { error: err instanceof Error ? err.message : String(err) };
    }
  }
  return { error: `自定义命令 /${command.name} 没有 template 或 handler` };
}
