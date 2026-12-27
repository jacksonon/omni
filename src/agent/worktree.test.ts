import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  createManagedWorktree,
  findGitRoot,
  findRepoRoot,
  formatManagedWorktreeLine,
  listManagedWorktrees,
  ManagedWorktreeDirtyError,
  normalizeWorktreeName,
  removeManagedWorktree,
  resolveManagedWorktree,
} from './worktree.js';

function git(cwd: string, args: string[]): string {
  return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function makeRepo(): string {
  const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'omni-worktree-')));
  git(dir, ['init', '-b', 'main']);
  git(dir, ['config', 'user.email', 'probe@example.com']);
  git(dir, ['config', 'user.name', 'Probe']);
  writeFileSync(path.join(dir, 'README.md'), '# probe\n', 'utf8');
  git(dir, ['add', 'README.md']);
  git(dir, ['commit', '-m', 'init']);
  return dir;
}

test('managed worktree：创建/列举/解析/脏状态保护/force 删除与分支清理/恢复', () => {
  const repo = makeRepo();
  const tmpNonGit = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'omni-nogit-')));
  try {
    assert.equal(normalizeWorktreeName(' Feat Login!! '), 'feat-login');
    assert.throws(() => normalizeWorktreeName('!!!'), /名称需包含字母或数字/);
    assert.equal(findRepoRoot(tmpNonGit), null);
    assert.deepEqual(listManagedWorktrees(tmpNonGit), { root: null, managedRoot: null, current: path.resolve(tmpNonGit), worktrees: [] });
    assert.throws(() => createManagedWorktree(tmpNonGit, 'x'), /不在 git 仓库/);

    const created = createManagedWorktree(repo, 'Feat Login!!');
    assert.equal(created.name, 'feat-login');
    assert.equal(created.branch, 'omni/feat-login');
    assert.equal(created.path, path.join(repo, '.omni', 'worktrees', 'feat-login'));
    assert.equal(existsSync(created.path), true);
    assert.equal(existsSync(path.join(created.path, 'README.md')), true);
    assert.equal(git(created.path, ['branch', '--show-current']), 'omni/feat-login');
    assert.equal(findRepoRoot(created.path), path.resolve(repo));
    assert.equal(findGitRoot(created.path), path.resolve(created.path));

    // 从 worktree 内也能枚举主仓库的托管 worktree，且标记 current
    const fromWt = listManagedWorktrees(created.path);
    assert.equal(fromWt.root, path.resolve(repo));
    assert.equal(fromWt.managedRoot, path.join(repo, '.omni', 'worktrees'));
    assert.equal(fromWt.worktrees.length, 1);
    assert.equal(fromWt.worktrees[0]!.current, true);
    assert.equal(fromWt.worktrees[0]!.dirty, false);
    assert.ok(formatManagedWorktreeLine(fromWt.worktrees[0]!, created.path).includes('当前'));

    assert.throws(() => createManagedWorktree(repo, 'feat-login'), /路径已存在|名称已存在/);
    assert.equal(resolveManagedWorktree(repo, 'feat-login').path, created.path);
    assert.equal(resolveManagedWorktree(repo, 'omni/feat-login').name, 'feat-login');
    assert.equal(resolveManagedWorktree(repo, created.path).name, 'feat-login');
    assert.throws(() => resolveManagedWorktree(repo, 'missing'), /找不到 worktree/);

    // 脏 worktree：默认拒绝删除，force 后删除并清理 omni/* 分支
    writeFileSync(path.join(created.path, 'dirty.txt'), 'dirty\n', 'utf8');
    assert.equal(listManagedWorktrees(repo).worktrees[0]!.dirty, true);
    assert.throws(
      () => removeManagedWorktree(repo, 'feat-login'),
      (err: unknown) => err instanceof ManagedWorktreeDirtyError && err.dirty === true
    );
    const removed = removeManagedWorktree(repo, 'feat-login', { force: true });
    assert.equal(removed.worktree.name, 'feat-login');
    assert.equal(removed.branchRemoved, true);
    assert.equal(existsSync(created.path), false);
    assert.deepEqual(listManagedWorktrees(repo).worktrees, []);
    assert.equal(git(repo, ['branch', '--list', 'omni/feat-login']), '');
    assert.throws(() => removeManagedWorktree(repo, 'feat-login'), /找不到 worktree/);
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(tmpNonGit, { recursive: true, force: true });
  }
});

test('managed worktree：keepBranch 保留分支、外部分支不删、创建失败回滚半成品', () => {
  const repo = makeRepo();
  try {
    // 创建失败回滚：无效 base（同时分支名合法）——不得残留目录/分支/元数据
    assert.throws(() => createManagedWorktree(repo, 'broken', { base: 'no-such-ref-xyz' }), /创建 worktree 失败/);
    assert.equal(existsSync(path.join(repo, '.omni', 'worktrees', 'broken')), false);
    assert.equal(git(repo, ['branch', '--list', 'omni/broken']), '');
    assert.deepEqual(listManagedWorktrees(repo).worktrees, []);

    // 外部已有分支：create + remove 不删除非 omni/* 分支
    git(repo, ['branch', 'feature/manual']);
    assert.throws(() => createManagedWorktree(repo, 'manual', { branch: 'feature/manual' }), /分支已存在/);
    const wt2 = createManagedWorktree(repo, 'manual', { branch: 'feature/manual2' });
    const r = removeManagedWorktree(repo, 'manual');
    assert.equal(wt2.branch, 'feature/manual2');
    assert.equal(r.branchRemoved, false);
    assert.equal(git(repo, ['branch', '--list', 'feature/manual2']), 'feature/manual2');

    // keepBranch 保留 omni/* 分支
    createManagedWorktree(repo, 'keepme');
    const kept = removeManagedWorktree(repo, 'keepme', { keepBranch: true, force: true });
    assert.equal(kept.branchRemoved, false);
    assert.equal(git(repo, ['branch', '--list', 'omni/keepme']), 'omni/keepme');
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});
