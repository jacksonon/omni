/**
 * TUI 托管 worktree 命令（Codex managed worktree / OpenCode worktrees 对等）与通知分类 toast 渲染探针。
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createTestRenderer } from '@opentui/core/testing';
import { runCommand } from '../src/tui/commands.js';
import { createTuiState, pushNotificationEvent, unreadNotificationCount } from '../src/tui/state.js';
import { mountTree, repaintTree } from '../src/tui/render.js';

const git = (cwd: string, args: string[]) =>
  execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

const originalCwd = process.cwd();
const repo = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'omni-tui-wt-')));
try {
  git(repo, ['init', '-b', 'main']);
  git(repo, ['config', 'user.email', 'probe@example.com']);
  git(repo, ['config', 'user.name', 'Probe']);
  writeFileSync(path.join(repo, 'README.md'), '# probe\n');
  git(repo, ['add', 'README.md']);
  git(repo, ['commit', '-m', 'init']);
  process.chdir(repo);

  const state = createTuiState();
  const toasts: string[] = [];
  const ctx = {
    state,
    out: { pushToast: (text: string) => toasts.push(text) },
    session: null,
    args: '',
  } as never;

  await runCommand(ctx, '/worktree');
  let panel = state.cmdPanel!.lines.join('\n');
  assert.ok(panel.includes(`主仓库：${repo}`));
  assert.ok(panel.includes('暂无托管 worktree'));
  state.cmdPanel = null;

  await runCommand(ctx, '/worktree new feat-a');
  panel = state.cmdPanel!.lines.join('\n');
  const wtA = path.join(repo, '.omni', 'worktrees', 'feat-a');
  assert.ok(panel.includes('已创建并切换到 worktree feat-a'));
  assert.equal(process.cwd(), wtA);
  assert.equal(state.cwd, wtA);
  assert.equal(existsSync(path.join(wtA, 'README.md')), true);
  assert.equal(git(wtA, ['branch', '--show-current']), 'omni/feat-a');
  state.cmdPanel = null;

  await runCommand(ctx, '/worktree list');
  panel = state.cmdPanel!.lines.join('\n');
  assert.ok(panel.includes('* feat-a') && panel.includes('当前'));
  state.cmdPanel = null;

  // 脏 worktree：默认拒绝并提示 --force
  writeFileSync(path.join(wtA, 'dirty.txt'), 'dirty\n');
  await runCommand(ctx, '/worktree remove feat-a');
  panel = state.cmdPanel!.lines.join('\n');
  assert.ok(panel.includes('有未提交改动') && panel.includes('--force'));
  assert.equal(existsSync(wtA), true);
  state.cmdPanel = null;

  // 强制删除当前 worktree：先回到主仓库，再删除 worktree + omni/* 分支
  await runCommand(ctx, '/worktree remove feat-a --force');
  panel = state.cmdPanel!.lines.join('\n');
  assert.ok(panel.includes('已删除 worktree feat-a'));
  assert.equal(process.cwd(), repo);
  assert.equal(state.cwd, repo);
  assert.equal(existsSync(wtA), false);
  assert.equal(git(repo, ['branch', '--list', 'omni/feat-a']), '');
  state.cmdPanel = null;

  // 创建两个 → use 切换
  await runCommand(ctx, '/worktree new feat-b');
  state.cmdPanel = null;
  process.chdir(repo);
  state.cwd = repo;
  await runCommand(ctx, '/worktree new feat-c');
  state.cmdPanel = null;
  await runCommand(ctx, '/worktree use feat-b');
  panel = state.cmdPanel!.lines.join('\n');
  assert.ok(panel.includes('已切换到 worktree feat-b'));
  assert.equal(process.cwd(), path.join(repo, '.omni', 'worktrees', 'feat-b'));
  state.cmdPanel = null;

  // 通知中心命令 + 分类 toast 渲染
  pushNotificationEvent(state, 'permission', '需要审批：run_command', { toast: false });
  pushNotificationEvent(state, 'question', '等待回答：选哪个？', { toast: true });
  assert.equal(unreadNotificationCount(state), 2);
  await runCommand(ctx, '/notifications unread');
  panel = state.cmdPanel!.lines.join('\n');
  assert.ok(panel.includes('未读 2 · 共 2'));
  assert.ok(panel.includes('[审批]') && panel.includes('[提问]'));
  state.cmdPanel = null;
  await runCommand(ctx, '/notifications read');
  assert.equal(unreadNotificationCount(state), 0);
  state.cmdPanel = null;

  const test = await createTestRenderer({ width: 80, height: 24 });
  try {
    const renderState = createTuiState();
    renderState.toast = null;
    pushNotificationEvent(renderState, 'permission', '需要审批：run_command', { toast: true });
    const tree = mountTree(test.renderer, renderState, { withInput: false });
    repaintTree(test.renderer, tree, renderState, { withInput: false });
    await test.renderOnce();
    const frame = test.captureCharFrame();
    assert.ok(frame.includes('⚠') && frame.includes('需要审批：run_command'), '分类 toast 应渲染 permission 图标');
  } finally {
    test.renderer.destroy();
  }
  console.log('TUI worktree/notifications: managed worktree new/list/use/dirty-guard/force-remove + /notifications unread/read + category toast passed');
} finally {
  try { process.chdir(originalCwd); } catch { /* ignore */ }
  rmSync(repo, { recursive: true, force: true });
}
