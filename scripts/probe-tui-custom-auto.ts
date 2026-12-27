/**
 * TUI 自定义命令（OpenCode ConfigCommand / Codex reusable prompts 对等）与定时自动化 `/automations`
 * （OpenCode Automation 对等）探针：Markdown/配置命令展开 prompt、shell 插值输出、未知命令；
 * 自动化 add/list/run(shell+prompt)/pause/resume/delete/非法参数校验。
 */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runCommand } from '../src/tui/commands.js';
import { createTuiState } from '../src/tui/state.js';
import { getAutomation } from '../src/agent/automations.js';

const originalCwd = process.cwd();
const originalXdg = process.env.XDG_CONFIG_HOME;
const xdg = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'omni-tui-auto-xdg-')));
const project = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'omni-tui-auto-proj-')));
try {
  process.env.XDG_CONFIG_HOME = xdg;
  mkdirSync(path.join(project, '.omni', 'commands'), { recursive: true });
  writeFileSync(path.join(project, '.omni', 'commands', 'greet.md'), '---\ndescription: 问候\n---\nGREET $ARGUMENTS\n');
  writeFileSync(path.join(project, '.omni', 'commands', 'out.md'), '!`printf tui-cmd-out`\n');
  process.chdir(project);

  const state = createTuiState();
  const toasts: string[] = [];
  const ctx = {
    state,
    out: { pushToast: (text: string) => toasts.push(text) },
    session: null,
    sessionPath: undefined,
    args: '',
    cfg: { commands: { cfgcmd: { template: 'CFG $1!' } } },
  } as never;

  // 1. Markdown 命令：prompt 展开（frontmatter + $ARGUMENTS）
  const greet = await runCommand(ctx, '/greet 世界');
  assert.deepEqual(greet, { prompt: 'GREET 世界' });
  assert.equal(state.cmdPanel, null);

  // 2. 配置命令：最后占位 + 模板参数
  const cfgCmd = await runCommand(ctx, '/cfgcmd alpha beta');
  assert.deepEqual(cfgCmd, { prompt: 'CFG alpha beta!' });

  // 3. shell 插值命令：!`...` 从模板原文执行并展开进最终 prompt
  const outRes = await runCommand(ctx, '/out');
  assert.deepEqual(outRes, { prompt: 'tui-cmd-out' });
  assert.equal(state.cmdPanel, null);

  // 4. 未知命令：warn 提示（不崩）
  await runCommand(ctx, '/does-not-exist');
  assert.ok(state.cmdPanel!.lines.join('\n').includes('未知命令'));
  state.cmdPanel = null;

  // 5. 自动化列表为空
  await runCommand(ctx, '/automations');
  assert.ok(state.cmdPanel!.lines.join('\n').includes('暂无自动化'));
  state.cmdPanel = null;

  // 6. 创建 shell 自动化（every 5m）→ 列表 → 手动执行捕获输出
  await runCommand(ctx, '/automations add job shell every 5m printf auto-ok');
  assert.ok(state.cmdPanel!.lines.join('\n').includes('已创建自动化'));
  state.cmdPanel = null;
  await runCommand(ctx, '/automations list');
  const listPanel = state.cmdPanel!.lines.join('\n');
  assert.ok(listPanel.includes('job') && listPanel.includes('every 5m') && listPanel.includes('active'));
  state.cmdPanel = null;
  await runCommand(ctx, '/automations run job');
  const runPanel = state.cmdPanel!.lines.join('\n');
  assert.ok(runPanel.includes('已手动执行自动化 job → fired') && runPanel.includes('auto-ok'));
  state.cmdPanel = null;

  // 7. 创建 prompt 自动化 → 手动执行返回展开 prompt（交给 interactive 作为用户消息发送）
  await runCommand(ctx, '/automations add remind every 5m check build');
  state.cmdPanel = null;
  const remind = await runCommand(ctx, '/automations run remind');
  assert.deepEqual(remind, { prompt: 'check build' });
  assert.ok(state.cmdPanel!.lines.join('\n').includes('已手动执行自动化 remind'));
  state.cmdPanel = null;

  // 8. at 相对时间自动化（in 5 minutes）
  await runCommand(ctx, '/automations add once shell at in 5 minutes echo once-ok');
  state.cmdPanel = null;
  await runCommand(ctx, '/automations list');
  assert.ok(state.cmdPanel!.lines.join('\n').includes('once') && state.cmdPanel!.lines.join('\n').includes('at in 5 minutes'));
  state.cmdPanel = null;

  // 9. pause / resume / delete
  await runCommand(ctx, '/automations pause job');
  assert.ok(state.cmdPanel!.lines.join('\n').includes('已暂停自动化 job'));
  state.cmdPanel = null;
  await runCommand(ctx, '/automations resume job');
  assert.ok(state.cmdPanel!.lines.join('\n').includes('已恢复自动化 job'));
  state.cmdPanel = null;
  await runCommand(ctx, '/automations delete once');
  assert.ok(state.cmdPanel!.lines.join('\n').includes('已删除自动化 once'));
  state.cmdPanel = null;
  await runCommand(ctx, '/automations delete job');
  state.cmdPanel = null;
  await runCommand(ctx, '/automations delete remind');
  state.cmdPanel = null;

  // 10. code action + event trigger（TUI 创建/触发 code 自动化）
  await runCommand(ctx, "/automations add codejob code every 1h console.log('tui-code-ok'); return { state: { ok: true } };");
  await runCommand(ctx, '/automations run codejob');
  const codePanel = state.cmdPanel!.lines.join('\n');
  assert.ok(codePanel.includes('已手动执行自动化 codejob') && codePanel.includes('tui-code-ok'), codePanel);
  assert.deepEqual(getAutomation('codejob')?.state, { ok: true });
  state.cmdPanel = null;
  await runCommand(ctx, "/automations add evtjob code event mcp-demo ping console.log('tui-event-' + input.event.data.v);");
  await runCommand(ctx, '/automations list');
  assert.ok(state.cmdPanel!.lines.join('\n').includes('event mcp-demo/ping'));
  state.cmdPanel = null;
  await runCommand(ctx, '/automations emit mcp-demo ping {"v":7}');
  const evtPanel = state.cmdPanel!.lines.join('\n');
  assert.ok(evtPanel.includes('已触发 1 个自动化') && evtPanel.includes('tui-event-7'), evtPanel);
  assert.equal(getAutomation('evtjob')?.runCount, 1);
  state.cmdPanel = null;
  await runCommand(ctx, '/automations delete codejob');
  state.cmdPanel = null;
  await runCommand(ctx, '/automations delete evtjob');
  state.cmdPanel = null;

  // 11. 非法参数校验
  await runCommand(ctx, '/automations add bad every nope echo x');
  assert.ok(state.cmdPanel!.lines.join('\n').includes('创建自动化失败'));
  state.cmdPanel = null;

  assert.ok(toasts.some((t) => t.includes('已创建自动化')));
  assert.ok(toasts.some((t) => t.includes('已执行 job')));
  console.log('TUI custom commands / automations: prompt expansion + shell interpolation + add/list/run(shell+prompt)/at/pause/resume/delete/validation passed');
} finally {
  try { process.chdir(originalCwd); } catch { /* ignore */ }
  if (originalXdg === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = originalXdg;
  rmSync(xdg, { recursive: true, force: true });
  rmSync(project, { recursive: true, force: true });
}
