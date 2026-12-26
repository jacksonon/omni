/**
 * 审计修复回归：覆盖配置/安全/执行协议/编排/终端等关键边界，防止修复回退。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { parseJsonc } from './config/jsonc.js';
import { loadConfig } from './config/index.js';
import { persistReasoningEffortToConfig } from './config/write.js';
import { parseArgs } from './cli/args.js';
import { parseExecArgs, validateAgainstSchema } from './exec.js';
import { gateTool, isWriteOperation } from './safety/policy.js';
import { editFileTool } from './tools/edit-file.js';
import { createDiagnoseTool } from './tools/diagnose.js';
import { parseWorkflowPlan } from './agent/team.js';
import { applyVimNormal } from './tui/vim.js';
import { miniComposerStatus } from './cli/mini-composer.js';
import { createWebFetchTool } from './tools/web-fetch.js';
import { startAllowlistProxy } from './safety/netproxy.js';
import { visualWidth } from './tui/width.js';

function withTempDir(fn: (dir: string) => void | Promise<void>): Promise<void> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'omni-audit-'));
  return Promise.resolve(fn(dir)).finally(() => fs.rmSync(dir, { recursive: true, force: true }));
}

test('JSONC：字符串中的 //、/*、,] 与 URL 不被误伤', () => {
  const raw = `\uFEFF{
    // 注释
    "url": "https://example.com/a//b",
    "text": "keep /* not comment */ and ,] inside",
    "regex": "a/*b*/c",
    "arr": [1, 2,],
  }`;
  const parsed = parseJsonc(raw) as Record<string, unknown>;
  assert.equal(parsed.url, 'https://example.com/a//b');
  assert.equal(parsed.text, 'keep /* not comment */ and ,] inside');
  assert.equal(parsed.regex, 'a/*b*/c');
  assert.deepEqual(parsed.arr, [1, 2]);
});

test('只读模式：edit_file 与 diagnose 都属于写/执行操作', () => {
  assert.equal(isWriteOperation(editFileTool), true);
  assert.equal(isWriteOperation(createDiagnoseTool(process.cwd())), true);
  const g1 = gateTool('read', editFileTool, { path: 'a', old_string: 'x' });
  assert.equal('allow' in g1 && g1.allow, false);
  const g2 = gateTool('read', createDiagnoseTool(process.cwd()), {});
  assert.equal('allow' in g2 && g2.allow, false);
});

test('exec：--resume 不再被顶层吞掉，resume 后的 fork 文本不被误判', () => {
  const parsed = parseArgs(['exec', '--resume', 'abc', '任务']);
  assert.deepEqual(parsed.taskArgs, ['exec', '--resume', 'abc', '任务']);
  assert.equal(parsed.resumeId, null);
  assert.equal(parseExecArgs(['resume', '--last', 'fork']).resumeLast, true);
  assert.equal(parseExecArgs(['resume', '--last', 'fork']).forkId, null);
  assert.equal(parseExecArgs(['resume', '--last', 'fork']).promptRaw, 'fork');
  const short = parseArgs(['exec', '-s', 'abc', '任务']);
  assert.deepEqual(short.taskArgs, ['exec', '--resume', 'abc', '任务']);
});

test('exec：output-schema 文件须为对象；JSON Schema 支持 integer 与自有属性', () => {
  return withTempDir((dir) => {
    const bad = path.join(dir, 'schema.json');
    fs.writeFileSync(bad, '[]');
    assert.throws(() => parseExecArgs(['--output-schema', bad, '任务']), /须为 JSON Schema 对象/);
    assert.deepEqual(validateAgainstSchema({ n: 3 }, { type: 'object', properties: { n: { type: 'integer' } }, required: ['n'] }), []);
    assert.equal(validateAgainstSchema({ n: 3.5 }, { type: 'object', properties: { n: { type: 'integer' } } }).length, 1);
    // 原型链上的 toString 不能当作自有字段通过 required / additionalProperties
    assert.equal(validateAgainstSchema({}, { type: 'object', required: ['toString'] }).length, 1);
    assert.equal(validateAgainstSchema({}, { type: 'object', properties: {}, additionalProperties: false }).length, 0);
  });
});

test('编排计划：跳过非法步骤后 dependsOn 正确重映射', () => {
  const plan = parseWorkflowPlan(JSON.stringify({
    steps: [
      { title: 'empty', task: '' },
      { title: 'B', task: 'do b' },
      { title: 'C', task: 'do c', dependsOn: [1] },
    ],
  }));
  assert.ok(plan);
  assert.equal(plan.length, 2);
  assert.deepEqual(plan[1]!.dependsOn, [0]);
});

test('vim：G 落在最后一个码点，词移动不切分 emoji', () => {
  const rt = { pending: '', register: '' };
  const r = applyVimNormal('😀 abc', 0, 'G', rt);
  assert.ok(r);
  assert.equal(r.cursor, 5); // 最后一个码点 'c'（不是 text.length）
  const w = applyVimNormal('a 😀 b', 0, 'w', rt);
  assert.ok(w);
  assert.equal(w.cursor, 5);
  const b = applyVimNormal('a 😀 b', 5, 'b', rt);
  assert.ok(b);
  assert.equal(b.cursor, 0);
});

test('mini 状态栏：窄屏预算不溢出且保留 Ready 文案', () => {
  for (const width of [12, 16, 24, 40]) {
    const line = miniComposerStatus({ model: 'very-long-model-name', running: false, plan: false }, width);
    assert.ok(visualWidth(line) <= Math.max(1, width - 1), `width=${width} line=${JSON.stringify(line)}`);
    assert.ok(!line.includes('Rea…'), `width=${width} line=${JSON.stringify(line)}`);
  }
});

test('web_fetch：重定向到非白名单域名被拒绝', async () => {
  const server = http.createServer((req, res) => {
    if (req.url === '/r') {
      res.writeHead(302, { location: 'http://localhost:1/secret' });
      res.end();
    } else {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('ok');
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  try {
    const tool = createWebFetchTool(['127.0.0.1']);
    const out = await tool.execute({ url: `http://127.0.0.1:${port}/r` });
    assert.match(out, /重定向目标不在域名允许列表/);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('沙箱网络代理：Host 头与绝对 URL 目标不一致时拒绝', async () => {
  const proxy = await startAllowlistProxy(['allowed.test']);
  try {
    const status = await new Promise<number>((resolve, reject) => {
      const req = http.request({
        host: '127.0.0.1', port: proxy.port, method: 'GET',
        path: 'http://evil.test/secret', headers: { host: 'allowed.test' },
      }, (res) => { res.resume(); resolve(res.statusCode ?? 0); });
      req.on('error', reject);
      req.end();
    });
    assert.equal(status, 403);
  } finally {
    await proxy.close();
  }
});

test('配置：模型级 {env:VAR} 解析、显式空 reasoningEffortOptions、跨文件写回与来源标记', async () => {
  await withTempDir(async (root) => {
    const xdg = path.join(root, 'xdg');
    const work = path.join(root, 'work');
    fs.mkdirSync(path.join(xdg, 'omni'), { recursive: true });
    fs.mkdirSync(work, { recursive: true });
    const globalFile = path.join(xdg, 'omni', 'omni.json');
    fs.writeFileSync(globalFile, JSON.stringify({
      providers: {
        p: {
          baseURL: 'https://example.invalid/v1',
          apiKey: 'sk-provider',
          models: { 'm/n': { apiKey: '{env:OMNI_AUDIT_TEST_KEY}' } },
        },
      },
      reasoningEffortOptions: [],
    }));
    const projectFile = path.join(work, 'omni.json');
    fs.writeFileSync(projectFile, JSON.stringify({ model: 'p/m/n' }));
    const savedXdg = process.env.XDG_CONFIG_HOME;
    const savedCwd = process.cwd();
    const savedKey = process.env.OMNI_AUDIT_TEST_KEY;
    process.env.XDG_CONFIG_HOME = xdg;
    process.env.OMNI_AUDIT_TEST_KEY = 'sk-model-env';
    process.chdir(work);
    try {
      const cfg = loadConfig();
      assert.equal(cfg.models?.['p/m/n']?.apiKey, 'sk-model-env');
      assert.equal(cfg.model, 'p/m/n');
      assert.equal(cfg.providerOrigins?.p, 'global');
      assert.equal(cfg.reasoningEffortOptionsExplicit, true);
      assert.deepEqual(cfg.reasoningEffortOptions, []);
      // 模型定义在全局文件，而最高优先级文件是项目配置：per-model 写入应回到全局文件。
      const res = persistReasoningEffortToConfig('high', cfg, 'p/m/n');
      assert.equal(res.ok, true, res.message);
      const globalNow = JSON.parse(fs.readFileSync(globalFile, 'utf8'));
      assert.equal(globalNow.providers.p.models['m/n'].reasoningEffort, 'high');
      const projectNow = JSON.parse(fs.readFileSync(projectFile, 'utf8'));
      assert.equal(projectNow.reasoningEffort, undefined);
      assert.equal(fs.statSync(globalFile).mode & 0o777, 0o600);
    } finally {
      process.chdir(savedCwd);
      if (savedXdg === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = savedXdg;
      if (savedKey === undefined) delete process.env.OMNI_AUDIT_TEST_KEY; else process.env.OMNI_AUDIT_TEST_KEY = savedKey;
    }
  });
});
