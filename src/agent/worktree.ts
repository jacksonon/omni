/**
 * 主会话级 managed worktree（Codex `--worktree` / `worktree_browser`、OpenCode Worktree 对等）。
 *
 * 与 delegate 的临时 worktree 隔离不同：这里是可列举、可切换、可清理的托管工作树——
 * 统一放在主仓库 `<root>/.omni/worktrees/<name>`，分支 `omni/<name>`，元数据记在
 * `<root>/.omni/worktrees.json`（用于保留展示名与创建时间）。创建失败会回滚半成品
 * （worktree remove / 目录清理 / prune / 分支清理）；删除有未提交改动时默认拒绝，
 * 只有显式 force 才强制删除（避免误删用户改动）。
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';

export interface ManagedWorktree {
  /** 展示名（slug，唯一） */
  name: string;
  /** git 分支（默认 omni/<name>） */
  branch: string;
  /** worktree 绝对路径 */
  path: string;
  /** 主仓库根目录 */
  root: string;
  createdAt: number;
  /** 是否有未提交改动（git status --porcelain 非空） */
  dirty: boolean;
  /** 当前工作目录是否位于该 worktree 内 */
  current: boolean;
}

export interface WorktreeListResult {
  /** 主仓库根目录；null = 当前目录不在 git 仓库内 */
  root: string | null;
  /** 托管工作树目录（<root>/.omni/worktrees） */
  managedRoot: string | null;
  /** 当前工作目录 */
  current: string;
  worktrees: ManagedWorktree[];
}

export class ManagedWorktreeDirtyError extends Error {
  readonly dirty = true;
  constructor(message: string, readonly worktree: ManagedWorktree) {
    super(message);
    this.name = 'ManagedWorktreeDirtyError';
  }
}

interface WorktreeMeta {
  name: string;
  branch: string;
  createdAt: number;
}

export function managedWorktreesRoot(root: string): string {
  return path.join(root, '.omni', 'worktrees');
}

function metaFile(root: string): string {
  return path.join(root, '.omni', 'worktrees.json');
}

function readMeta(root: string): Record<string, WorktreeMeta> {
  try {
    const parsed = JSON.parse(readFileSync(metaFile(root), 'utf8'));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Record<string, WorktreeMeta>;
  } catch {
    // 缺失/损坏 → 空元数据（仍可从 git worktree list 列举）
  }
  return {};
}

function writeMeta(root: string, meta: Record<string, WorktreeMeta>): void {
  const file = metaFile(root);
  mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, JSON.stringify(meta, null, 2) + '\n', 'utf8');
  renameSync(tmp, file);
}

function git(root: string, args: string[], timeout = 20000): string {
  return execFileSync('git', ['-C', root, ...args], {
    encoding: 'utf8',
    timeout,
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trimEnd();
}

/** 是否位于 parent 内（含等于） */
export function isPathInside(target: string, parent: string): boolean {
  const rel = path.relative(path.resolve(parent), path.resolve(target));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/** 兼容旧名：当前目录所在 git 根（worktree 内为其自身路径） */
export function findGitRoot(cwd: string): string | null {
  try {
    return execFileSync('git', ['-C', cwd, 'rev-parse', '--show-toplevel'], {
      encoding: 'utf8',
      timeout: 5000,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim() || null;
  } catch {
    return null;
  }
}

/** 主仓库根（worktree 内也返回主 checkout；非 git 返回 null）。 */
export function findRepoRoot(cwd: string): string | null {
  try {
    const out = execFileSync('git', ['-C', cwd, 'worktree', 'list', '--porcelain'], {
      encoding: 'utf8',
      timeout: 5000,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    for (const line of out.split('\n')) {
      if (line.startsWith('worktree ')) return path.resolve(line.slice('worktree '.length).trim());
    }
  } catch {
    // not a git repo
  }
  return null;
}

/** 名称规范化：仅允许字母/数字/._-，转小写；空结果抛出明确错误。 */
export function normalizeWorktreeName(raw: string): string {
  const slug = String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^[-._]+|[-._]+$/g, '')
    .replace(/-{2,}/g, '-');
  if (!slug) throw new Error('worktree 名称需包含字母或数字（支持 a-z 0-9 . _ -）');
  if (slug.length > 60) throw new Error('worktree 名称过长（最多 60 字符）');
  return slug;
}

function refExists(root: string, fullRef: string): boolean {
  try {
    execFileSync('git', ['-C', root, 'show-ref', '--verify', '--quiet', fullRef], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

function isDirty(wtPath: string): boolean {
  try {
    const out = execFileSync('git', ['-C', wtPath, 'status', '--porcelain'], {
      encoding: 'utf8',
      timeout: 5000,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    return out.length > 0;
  } catch {
    return false;
  }
}

/** 从 git worktree list --porcelain 解析所有条目（仅内部使用） */
function porcelainWorktrees(root: string): { path: string; branch: string; detached: boolean }[] {
  let out = '';
  try {
    out = execFileSync('git', ['-C', root, 'worktree', 'list', '--porcelain'], {
      encoding: 'utf8',
      timeout: 5000,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
  } catch {
    return [];
  }
  const entries: { path: string; branch: string; detached: boolean }[] = [];
  let cur: { path?: string; branch?: string; detached?: boolean } = {};
  const flush = () => {
    if (cur.path) entries.push({ path: path.resolve(cur.path), branch: cur.branch ?? '', detached: cur.detached === true });
    cur = {};
  };
  for (const raw of out.split('\n')) {
    const line = raw.trimEnd();
    if (!line) { flush(); continue; }
    if (line.startsWith('worktree ')) cur.path = line.slice('worktree '.length).trim();
    else if (line.startsWith('branch ')) cur.branch = line.slice('branch '.length).trim().replace(/^refs\/heads\//, '');
    else if (line === 'detached') cur.detached = true;
  }
  flush();
  return entries;
}

/** 列举托管 worktree（仅 <root>/.omni/worktrees 下的条目，附脏状态与当前标记）。 */
export function listManagedWorktrees(cwd = process.cwd()): WorktreeListResult {
  const root = findRepoRoot(cwd);
  const current = path.resolve(cwd);
  if (!root) return { root: null, managedRoot: null, current, worktrees: [] };
  const rootDir = managedWorktreesRoot(root);
  const meta = readMeta(root);
  const worktrees: ManagedWorktree[] = [];
  for (const entry of porcelainWorktrees(root)) {
    if (!isPathInside(entry.path, rootDir) || path.resolve(entry.path) === path.resolve(rootDir)) continue;
    const info = meta[entry.path] ?? meta[path.resolve(entry.path)];
    const name = info?.name || path.basename(entry.path);
    const branch = entry.branch || info?.branch || '';
    worktrees.push({
      name,
      branch,
      path: entry.path,
      root,
      createdAt: typeof info?.createdAt === 'number' ? info.createdAt : 0,
      dirty: isDirty(entry.path),
      current: isPathInside(current, entry.path),
    });
  }
  worktrees.sort((a, b) => (a.createdAt - b.createdAt) || a.name.localeCompare(b.name));
  return { root, managedRoot: rootDir, current, worktrees };
}

/** 创建托管 worktree（默认从 HEAD 拉分支 omni/<name>）；失败回滚半成品并抛出。 */
export function createManagedWorktree(
  cwd: string,
  rawName: string,
  opts: { branch?: string; base?: string } = {}
): ManagedWorktree {
  const root = findRepoRoot(cwd);
  if (!root) throw new Error('当前目录不在 git 仓库内，无法创建 worktree');
  const name = normalizeWorktreeName(rawName);
  const branch = (opts.branch ?? `omni/${name}`).trim();
  if (!branch) throw new Error('分支名不能为空');
  try {
    execFileSync('git', ['-C', root, 'check-ref-format', '--branch', branch], { stdio: 'ignore' });
  } catch {
    throw new Error(`分支名不合法：${branch}`);
  }
  const dir = managedWorktreesRoot(root);
  const target = path.join(dir, name);
  const meta = readMeta(root);
  if (existsSync(target)) throw new Error(`worktree 路径已存在：${target}`);
  if (meta[target]) throw new Error(`worktree 名称已存在：${name}`);
  if (refExists(root, `refs/heads/${branch}`)) throw new Error(`分支已存在：${branch}`);
  mkdirSync(dir, { recursive: true });
  const base = opts.base?.trim() || 'HEAD';
  try {
    execFileSync('git', ['-C', root, 'worktree', 'add', target, '-b', branch, base], {
      encoding: 'utf8',
      timeout: 30000,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (err) {
    // 失败回滚：移除半成品 worktree/目录/prune，并清理可能已创建的分支
    try { execFileSync('git', ['-C', root, 'worktree', 'remove', '--force', target], { stdio: 'ignore' }); } catch { /* ignore */ }
    try { rmSync(target, { recursive: true, force: true }); } catch { /* ignore */ }
    try { execFileSync('git', ['-C', root, 'worktree', 'prune'], { stdio: 'ignore' }); } catch { /* ignore */ }
    if (refExists(root, `refs/heads/${branch}`)) {
      try { execFileSync('git', ['-C', root, 'branch', '-D', branch], { stdio: 'ignore' }); } catch { /* ignore */ }
    }
    const msg = err instanceof Error && 'stderr' in err && (err as { stderr?: unknown }).stderr
      ? String((err as { stderr?: unknown }).stderr).trim()
      : err instanceof Error ? err.message : String(err);
    throw new Error(`创建 worktree 失败：${msg || 'git worktree add 失败'}`);
  }
  if (!existsSync(target)) {
    throw new Error(`创建 worktree 失败：目标目录未生成（${target}）`);
  }
  const createdAt = Date.now();
  meta[target] = { name, branch, createdAt };
  writeMeta(root, meta);
  return {
    name,
    branch,
    path: target,
    root,
    createdAt,
    dirty: false,
    current: isPathInside(path.resolve(cwd), target),
  };
}

/** 按 name / branch / path / 目录名解析托管 worktree（未找到抛错）。 */
export function resolveManagedWorktree(cwd: string, ref: string): ManagedWorktree {
  const needle = String(ref || '').trim();
  if (!needle) throw new Error('缺少 worktree 名称');
  const { worktrees, root } = listManagedWorktrees(cwd);
  if (!root) throw new Error('当前目录不在 git 仓库内');
  const resolved = path.resolve(cwd, needle);
  const hit = worktrees.find((wt) =>
    wt.name === needle || wt.branch === needle || wt.path === needle || path.resolve(wt.path) === resolved || path.basename(wt.path) === needle
  );
  if (!hit) throw new Error(`找不到 worktree：${needle}`);
  if (!existsSync(hit.path)) throw new Error(`worktree 目录不存在：${hit.path}`);
  return hit;
}

/**
 * 删除托管 worktree：有未提交改动默认抛 ManagedWorktreeDirtyError（需 force）；
 * 仅删除由本模块创建的分支 omni/*（keepBranch=true 可保留）。
 */
export function removeManagedWorktree(
  cwd: string,
  ref: string,
  opts: { force?: boolean; keepBranch?: boolean; root?: string } = {}
): { worktree: ManagedWorktree; branchRemoved: boolean } {
  const wt = resolveManagedWorktree(opts.root ?? cwd, ref);
  const root = wt.root;
  if (wt.dirty && !opts.force) {
    throw new ManagedWorktreeDirtyError(`worktree「${wt.name}」有未提交改动，需强制（--force）才能删除`, wt);
  }
  try {
    const args = ['worktree', 'remove'];
    if (opts.force) args.push('--force');
    args.push(wt.path);
    execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', timeout: 30000, stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (err) {
    const msg = err instanceof Error && 'stderr' in err && (err as { stderr?: unknown }).stderr
      ? String((err as { stderr?: unknown }).stderr).trim()
      : err instanceof Error ? err.message : String(err);
    throw new Error(`删除 worktree 失败：${msg}`);
  }
  let branchRemoved = false;
  if (!opts.keepBranch && wt.branch.startsWith('omni/') && refExists(root, `refs/heads/${wt.branch}`)) {
    try {
      execFileSync('git', ['-C', root, 'branch', '-D', wt.branch], { stdio: 'ignore' });
      branchRemoved = true;
    } catch {
      // 分支删除失败不阻断 worktree 删除（可能被其它 worktree 使用）
    }
  }
  const meta = readMeta(root);
  delete meta[wt.path];
  delete meta[path.resolve(wt.path)];
  writeMeta(root, meta);
  return { worktree: wt, branchRemoved };
}

/** 列表/命令展示用单行摘要 */
export function formatManagedWorktreeLine(wt: ManagedWorktree, cwd = process.cwd()): string {
  const bits = [`${wt.current ? '*' : ' '} ${wt.name}`, wt.branch, wt.path];
  if (wt.current || isPathInside(cwd, wt.path)) bits.push('当前');
  if (wt.dirty) bits.push('有未提交改动');
  return bits.join('  ·  ');
}
