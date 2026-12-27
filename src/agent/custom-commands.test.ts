import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  discoverCustomCommandsSync,
  executeCustomCommand,
  expandCommandTemplate,
  loadCustomCommands,
  normalizeCommandModel,
  parseCommandArguments,
  parseCommandFrontmatter,
} from './custom-commands.js';
import { loadPluginRuntime, setEnabledPlugins } from './plugins.js';

function tmp(prefix = 'omni-cmd-'): string {
  return realpathSync(mkdtempSync(path.join(os.tmpdir(), prefix)));
}

test('custom commands：frontmatter/参数分词/模板变量/shell 插值/无占位符追加', () => {
  const fm = parseCommandFrontmatter('---\ndescription: "Hello cmd"\nagent: build\nmodel: p/m\nvariant: high\nsubtask: true\n---\nBody $ARGUMENTS');
  assert.equal(fm.fields.description, 'Hello cmd');
  assert.equal(fm.fields.agent, 'build');
  assert.equal(fm.fields.variant, 'high');
  assert.equal(fm.fields.subtask, true);
  assert.equal(fm.body, 'Body $ARGUMENTS');
  assert.equal(normalizeCommandModel('p/m', 'high'), 'p/m#high');
  assert.equal(normalizeCommandModel('p/m#low', 'high'), 'p/m#low');
  assert.equal(normalizeCommandModel({ providerID: 'p', model: 'm', variant: 'v' }), 'p/m#v');

  assert.deepEqual(parseCommandArguments('"alpha beta" gamma \'delta epsilon\''), ['alpha beta', 'gamma', 'delta epsilon']);
  assert.equal(expandCommandTemplate('Explain $ARGUMENTS.', 'alpha beta'), 'Explain alpha beta.');
  assert.equal(expandCommandTemplate('Explain $1. Rest $2.', '"alpha beta" gamma delta'), 'Explain alpha beta. Rest gamma delta.');
  assert.equal(expandCommandTemplate('Explain.', 'alpha beta'), 'Explain.\n\nalpha beta');
  assert.equal(expandCommandTemplate('Run awk \'{print $0}\' on $1.', 'app.log'), "Run awk '{print $0}' on app.log.");
  assert.equal(expandCommandTemplate('Explain $ARGUMENTS.', '$& $$'), 'Explain $& $$.');
  assert.equal(expandCommandTemplate('Hello $1 !`printf shell-ok`', 'world'), 'Hello world shell-ok');
  // 参数不能注入新的 shell 块
  assert.equal(expandCommandTemplate('Use $ARGUMENTS', '!`echo pwned`'), 'Use !`echo pwned`');
  assert.throws(() => expandCommandTemplate('!`exit 9`', ''), /Shell interpolation failed/);
  assert.throws(() => expandCommandTemplate('!`echo nope`', '', { allowShell: false }), /disabled/);
});

test('custom commands：目录/全局/项目/配置优先级 + execute（template/handler/error）', async () => {
  const xdg = tmp();
  const proj = tmp('omni-proj-');
  const oldXdg = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = xdg;
  try {
    mkdirSync(path.join(xdg, 'omni', 'commands'), { recursive: true });
    writeFileSync(path.join(xdg, 'omni', 'commands', 'shared.md'), '---\ndescription: global\n---\nGLOBAL $ARGUMENTS\n');
    writeFileSync(path.join(xdg, 'omni', 'commands', 'only-global.md'), 'ONLYGLOBAL\n');
    mkdirSync(path.join(proj, '.omni', 'commands', 'git'), { recursive: true });
    writeFileSync(path.join(proj, '.omni', 'commands', 'shared.md'), '---\ndescription: project\nagent: plan\nmodel: x/y\nvariant: v2\nsubtask: true\n---\nPROJECT $1\n');
    writeFileSync(path.join(proj, '.omni', 'commands', 'git', 'commit.md'), 'Commit: $ARGUMENTS\n');
    mkdirSync(path.join(proj, '.opencode', 'commands'), { recursive: true });
    writeFileSync(path.join(proj, '.opencode', 'commands', 'oc.md'), 'OC\n');

    const cfg = { commands: { c1: { template: 'CFG $ARGUMENTS', description: 'from config', model: 'a/b' }, shared: { template: 'CFG-WIN' } } };
    const sync = discoverCustomCommandsSync(proj, cfg as never);
    const byName = new Map(sync.map((c) => [c.name, c]));
    assert.equal(byName.get('only-global')?.source, 'global');
    assert.equal(byName.get('only-global')?.template, 'ONLYGLOBAL');
    assert.equal(byName.get('git/commit')?.template, 'Commit: $ARGUMENTS');
    assert.equal(byName.get('oc')?.source, 'project');
    assert.equal(byName.get('shared')?.source, 'config');
    assert.equal(byName.get('shared')?.template, 'CFG-WIN');
    assert.equal(byName.get('c1')?.model, 'a/b');
    // 项目覆盖全局（当没有配置覆盖时）
    const noCfg = discoverCustomCommandsSync(proj, undefined);
    const shared = noCfg.find((c) => c.name === 'shared')!;
    assert.equal(shared.source, 'project');
    assert.equal(shared.template, 'PROJECT $1');
    assert.equal(shared.description, 'project');
    assert.equal(shared.agent, 'plan');
    assert.equal(shared.model, 'x/y#v2');
    assert.equal(shared.subagent, true);

    const resolved = await loadCustomCommands(proj, cfg as never);
    const cmd = resolved.commands.find((c) => c.name === 'git/commit')!;
    const res = await executeCustomCommand(cmd, 'fix bug', { cwd: proj });
    assert.equal(res.prompt, 'Commit: fix bug');
    const handlerCmd = { name: 'h', source: 'plugin-exec' as const, run: async (ctx: { rawArgs: string }) => (ctx.rawArgs === 'p' ? { prompt: 'PROMPT ' + ctx.rawArgs } : { output: 'OUT ' + ctx.rawArgs }) };
    assert.equal((await executeCustomCommand(handlerCmd, 'p', { cwd: proj })).prompt, 'PROMPT p');
    assert.equal((await executeCustomCommand(handlerCmd, 'x', { cwd: proj })).output, 'OUT x');
    const throwCmd = { name: 't', source: 'plugin-exec' as const, run: () => { throw new Error('boom'); } };
    assert.ok((await executeCustomCommand(throwCmd, '', { cwd: proj })).error?.includes('boom'));
    const shellCmd = { name: 'sh', source: 'project' as const, template: '!`echo blocked`' };
    assert.ok((await executeCustomCommand(shellCmd, '', { cwd: proj, allowShell: false })).error?.includes('disabled'));
  } finally {
    if (oldXdg === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = oldXdg;
    rmSync(xdg, { recursive: true, force: true });
    rmSync(proj, { recursive: true, force: true });
  }
});

test('可执行插件：executable 动态导出 commands/tools/hooks + 加载错误隔离', async () => {
  const xdg = tmp('omni-plugin-');
  const oldXdg = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = xdg;
  try {
    const root = path.join(xdg, 'omni', 'plugins');
    const dir = path.join(root, 'probe-exec');
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, 'plugin.json'), JSON.stringify({
      name: 'probe-exec',
      executable: 'index.mjs',
      description: 'probe executable plugin',
    }));
    writeFileSync(path.join(dir, 'index.mjs'), `
      export default {
        commands: {
          pecho: { description: 'plugin echo', template: 'PLUGIN $ARGUMENTS' },
          phand: { description: 'handler', run: ({ rawArgs }) => ({ output: 'OUT:' + rawArgs }) },
        },
        hooks: { PostToolUse: [{ matcher: 'read_file', command: 'echo hooked' }] },
        tools: {
          plug_echo: {
            description: 'Echo from plugin',
            parameters: { type: 'object', properties: { text: { type: 'string' } } },
            execute: (args) => 'echo:' + args.text,
          },
        },
      };
    `);
    // 坏插件：语法错误应进入 errors 不影响 probe-exec
    const bad = path.join(root, 'probe-bad');
    mkdirSync(bad, { recursive: true });
    writeFileSync(path.join(bad, 'plugin.json'), JSON.stringify({ name: 'probe-bad', executable: 'bad.mjs' }));
    writeFileSync(path.join(bad, 'bad.mjs'), 'export default { this is not valid js');

    setEnabledPlugins(['probe-exec', 'probe-bad']);
    const runtime = await loadPluginRuntime({ cwd: xdg });
    assert.ok(runtime.commands.pecho);
    assert.equal(runtime.commands.pecho.description, 'plugin echo');
    assert.equal(runtime.commands.phand.description, 'handler');
    assert.equal(runtime.hooks.PostToolUse?.length, 1);
    assert.equal(runtime.tools.length, 1);
    assert.equal(runtime.tools[0]!.name, 'plug_echo');
    assert.equal(await runtime.tools[0]!.execute({ text: 'hi' }, {}), 'echo:hi');
    assert.ok(runtime.errors.some((e) => e.includes('probe-bad')));

    const loaded = await loadCustomCommands(xdg, undefined);
    const plug = loaded.commands.find((c) => c.name === 'pecho')!;
    assert.equal(plug.source, 'plugin-exec');
    assert.equal((await executeCustomCommand(plug, 'arg1', { cwd: xdg })).prompt, 'PLUGIN arg1');
    const plugH = loaded.commands.find((c) => c.name === 'phand')!;
    assert.equal((await executeCustomCommand(plugH, 'xyz', { cwd: xdg })).output, 'OUT:xyz');
  } finally {
    setEnabledPlugins([]);
    if (oldXdg === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = oldXdg;
    rmSync(xdg, { recursive: true, force: true });
  }
});
