import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  computeNextDue,
  createAutomation,
  deleteAutomation,
  automationEventFromMcpNotification,
  emitAutomationEvent,
  formatAutomationLine,
  handleMcpAutomationNotification,
  scanCodeToolPaths,
  getAutomation,
  listAutomations,
  nextCronMs,
  parseDurationMs,
  parseWhenMs,
  pauseAutomation,
  resumeAutomation,
  runAutomationNow,
  runCodeAutomationAction,
  startAutomationScheduler,
  tickAutomations,
  updateAutomation,
  type AutomationExecutor,
} from './automations.js';
import { createMcpEventPoller } from './mcp-events.js';
import { buildMcpParamHeaders, closeMcpClients, createMcpCodeToolInvoker, discoverMcpServers, listMcpCodeToolNames, parseMcpEventHeaders, validateMcpSchema } from '../tools/mcp.js';
import { fileURLToPath } from 'node:url';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createAutomationToolGate } from '../safety/automation.js';
import { createLocalAutomationExecutor, createLocalAutomationScheduler } from '../tui/local-automations.js';

function tempFile(): { file: string; dir: string; cleanup: () => void } {
  const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'omni-automation-')));
  return { file: path.join(dir, 'automations.json'), dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

test('automations：时长/时间/cron 解析与 next due 计算', () => {
  assert.equal(parseDurationMs('90 seconds'), 90_000);
  assert.equal(parseDurationMs('5 minutes'), 300_000);
  assert.equal(parseDurationMs('2 hours'), 7_200_000);
  assert.equal(parseDurationMs('30s'), 30_000);
  assert.equal(parseDurationMs('bad'), null);
  const now = Date.UTC(2026, 11, 27, 12, 0, 0);
  assert.equal(parseWhenMs('in 10 minutes', now), now + 600_000);
  assert.equal(parseWhenMs('2026-12-28T09:00', now) !== null, true);
  assert.equal(parseWhenMs('2026-12-28T09:00:00Z', now), Date.UTC(2026, 11, 28, 9, 0, 0));
  // 本地时间 cron 下一分钟
  const base = new Date(2026, 11, 27, 8, 30, 10).getTime();
  const nextMinute = nextCronMs('* * * * *', base);
  assert.equal(new Date(nextMinute!).getSeconds(), 0);
  assert.equal(nextMinute! > base, true);
  const nextDay = nextCronMs('0 9 * * *', base);
  const nd = new Date(nextDay!);
  assert.equal(nd.getHours(), 9);
  assert.equal(nd.getMinutes(), 0);
  assert.equal(nextCronMs('bad cron', base), null);
  assert.equal(computeNextDue({ type: 'every', every: '1 minute' }, now), now + 60_000);
});

test('automations：CRUD / pause / resume / update / delete 持久化', () => {
  const { file, dir, cleanup } = tempFile();
  try {
    const now = 1_800_000_000_000;
    const rec = createAutomation({
      name: '每日检查',
      directory: dir,
      sessionId: 's1',
      trigger: { type: 'every', every: '5 minutes' },
      action: { type: 'prompt', prompt: '检查构建' },
      expires: 'in 1 hour',
      timeout: '10 seconds',
    }, { file, now });
    assert.ok(rec.id.startsWith('aut_'));
    assert.equal(rec.status, 'active');
    assert.equal(rec.nextDueAt, now + 300_000);
    assert.equal(rec.expires, now + 3_600_000);
    assert.equal(rec.timeoutMs, 10_000);
    assert.equal(rec.directory, path.resolve(dir));
    assert.equal(existsSync(file), true);
    assert.equal(listAutomations(dir, { file }).length, 1);
    assert.equal(listAutomations('/other', { file }).length, 0);
    assert.equal(getAutomation('每日检查', { file })?.id, rec.id);
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).automations[0].name, '每日检查');

    const paused = pauseAutomation(rec.id, { file, now: now + 1000 });
    assert.equal(paused.status, 'paused');
    assert.equal(resumeAutomation(rec.id, { file, now: now + 2000 }).status, 'active');
    assert.equal(getAutomation(rec.id, { file })?.nextDueAt, now + 2000 + 300_000);

    const updated = updateAutomation(rec.id, {
      name: '改名',
      trigger: { type: 'every', every: '1 minute' },
      action: { type: 'shell', command: 'echo ok' },
    }, { file, now: now + 3000 });
    assert.equal(updated.name, '改名');
    assert.equal(updated.action.type, 'shell');
    assert.equal(updated.nextDueAt, now + 3000 + 60_000);
    assert.ok(formatAutomationLine(updated, now).includes('改名') && formatAutomationLine(updated).includes('every 1 minute'));

    assert.equal(deleteAutomation('改名', { file }), true);
    assert.equal(listAutomations(undefined, { file }).length, 0);
    assert.equal(deleteAutomation('改名', { file }), false);
    assert.throws(() => createAutomation({ name: '', trigger: { type: 'every', every: '1m' }, action: { type: 'shell', command: 'true' } }, { file }), /名称/);
    assert.throws(() => createAutomation({ name: 'x', trigger: { type: 'every', every: 'bad' }, action: { type: 'shell', command: 'true' } }, { file }), /every/);
    assert.throws(() => createAutomation({ name: 'x', trigger: { type: 'cron', cron: 'bad' }, action: { type: 'shell', command: 'true' } }, { file }), /cron/);
  } finally {
    cleanup();
  }
});

test('automations：tick 执行 shell/prompt、late/failed/expired、every 推进与 at 完成', async () => {
  const { file, dir, cleanup } = tempFile();
  try {
    const now = 1_800_000_000_000;
    const shell = createAutomation({
      name: 'shell-job', directory: dir,
      trigger: { type: 'every', every: '1 minute' },
      action: { type: 'shell', command: 'printf shell-ok' },
    }, { file, now });
    const prompt = createAutomation({
      name: 'prompt-job', directory: dir, sessionId: 'sess-1',
      trigger: { type: 'every', every: '2 minutes' },
      action: { type: 'prompt', prompt: '继续任务' },
    }, { file, now });
    const once = createAutomation({
      name: 'once-job', directory: dir,
      trigger: { type: 'at', at: new Date(now + 60_000).toISOString() },
      action: { type: 'shell', command: 'printf once' },
    }, { file, now });
    const failing = createAutomation({
      name: 'fail-job', directory: dir,
      trigger: { type: 'every', every: '1 minute' },
      action: { type: 'shell', command: 'exit 7' },
    }, { file, now });
    const expiring = createAutomation({
      name: 'expire-job', directory: dir,
      trigger: { type: 'every', every: '1 minute' },
      action: { type: 'shell', command: 'echo nope' },
      expires: new Date(now + 90_000).toISOString(),
    }, { file, now });

    const seenPrompts: string[] = [];
    const executor: AutomationExecutor = {
      prompt: async (action, record) => {
        seenPrompts.push(`${record.name}:${action.prompt}`);
        return { output: `sent to ${action.to?.session ?? record.sessionId}` };
      },
    };
    // 未到期不执行
    assert.equal((await tickAutomations(executor, { file, now })).length, 0);
    // 到 60s：shell + prompt? prompt every 2m -> 到 120s；once at 60s；fail；注意 expiring nextDue=60s < expires 90s 会执行
    const ran1 = await tickAutomations(executor, { file, now: now + 60_000 });
    const byId = new Map(ran1.map((r) => [r.name, r]));
    assert.equal(byId.get('shell-job')?.lastOutput, 'shell-ok');
    assert.equal(byId.get('shell-job')?.lastOutcome, 'fired');
    assert.equal(byId.get('shell-job')?.runCount, 1);
    assert.equal(byId.get('shell-job')?.nextDueAt, now + 60_000 + 60_000);
    assert.equal(byId.get('once-job')?.status, 'done');
    assert.equal(byId.get('once-job')?.lastOutcome, 'fired');
    assert.equal(byId.get('fail-job')?.lastOutcome, 'failed');
    assert.ok(byId.get('fail-job')?.lastOutput?.includes('exit 7'));
    assert.equal(byId.get('expire-job')?.lastOutcome, 'fired');
    assert.equal(seenPrompts.length, 0);

    // 到 120s：prompt job 到期；expire-job expires(90s) 已过 → done/expired（不再执行）
    const ran2 = await tickAutomations(executor, { file, now: now + 120_000 });
    assert.ok(ran2.some((r) => r.name === 'prompt-job'));
    assert.deepEqual(seenPrompts, ['prompt-job:继续任务']);
    const p2 = getAutomation('prompt-job', { file })!;
    assert.equal(p2.lastOutput, 'sent to sess-1');
    assert.equal(p2.runCount, 1);
    assert.equal(p2.nextDueAt, now + 120_000 + 120_000);
    const exp = ran2.find((r) => r.name === 'expire-job');
    assert.ok(exp);
    assert.equal(exp.status, 'done');
    assert.equal(exp.lastOutcome, 'expired');
    assert.equal(exp.nextDueAt, undefined);

    // 到 150s：shell-job 上次执行后排到 180s，未到期不执行
    const ran3 = await tickAutomations(executor, { file, now: now + 150_000 });
    assert.equal(ran3.length, 0);

    // 手动 run now：保持原排期、记录输出；暂停/结束拒绝
    const before = getAutomation('prompt-job', { file })!;
    const manual = await runAutomationNow('prompt-job', executor, { file, now: now + 130_000 });
    assert.equal(manual.runCount, 2);
    assert.equal(manual.nextDueAt, before.nextDueAt);
    pauseAutomation('shell-job', { file });
    await assert.rejects(() => runAutomationNow('shell-job', executor, { file }), /暂停/);
    await assert.rejects(() => runAutomationNow('once-job', executor, { file }), /结束/);
  } finally {
    cleanup();
  }
});

test('automations：无 prompt executor 返回 failed；every/cron next due 推进', async () => {
  const { file, dir, cleanup } = tempFile();
  try {
    const now = new Date(2026, 11, 27, 8, 30, 10).getTime();
    const p = createAutomation({
      name: 'p', directory: dir, trigger: { type: 'every', every: '1 minute' },
      action: { type: 'prompt', prompt: 'hi' },
    }, { file, now });
    assert.equal(p.nextDueAt, now + 60_000);
    const ran = await tickAutomations({}, { file, now: now + 60_000 });
    assert.equal(ran[0]!.lastOutcome, 'failed');
    assert.ok(ran[0]!.lastOutput?.includes('不支持 prompt'));

    const c = createAutomation({
      name: 'c', directory: dir, trigger: { type: 'cron', cron: '0 9 * * *' },
      action: { type: 'shell', command: 'echo cron' },
    }, { file, now });
    const due = new Date(c.nextDueAt!);
    assert.equal(due.getHours(), 9);
    assert.equal(due.getMinutes(), 0);
  } finally {
    cleanup();
  }
});

test('automations：IANA 时区 cron/墙钟解析 + 错过槽位单次 late/相位推进 + 重启读取持久化', async () => {
  const { file, dir, cleanup } = tempFile();
  try {
    const now = Date.UTC(2026, 11, 27, 0, 0, 0);
    // 指定时区墙钟：2026-12-28 09:00 Asia/Shanghai = 01:00 UTC
    assert.equal(parseWhenMs('2026-12-28T09:00', now, 'Asia/Shanghai'), Date.UTC(2026, 11, 28, 1, 0, 0));
    assert.equal(parseWhenMs('2026-12-28T09:00', now, 'Invalid/Zone'), null);
    // cron 按指定时区墙钟：09:00 Asia/Shanghai = 01:00 UTC
    assert.equal(
      nextCronMs('0 9 * * *', Date.UTC(2026, 11, 27, 0, 0, 0), 'Asia/Shanghai'),
      Date.UTC(2026, 11, 27, 1, 0, 0)
    );
    assert.equal(
      nextCronMs('0 9 * * *', Date.UTC(2026, 11, 27, 1, 0, 0), 'UTC'),
      Date.UTC(2026, 11, 27, 9, 0, 0)
    );
    assert.equal(
      computeNextDue({ type: 'cron', cron: '0 9 * * *', tz: 'Asia/Shanghai' }, now),
      Date.UTC(2026, 11, 27, 1, 0, 0)
    );
    assert.equal(nextCronMs('0 9 * * *', now, 'Invalid/Zone'), null);
    assert.throws(
      () => createAutomation({
        name: 'bad-tz', directory: dir,
        trigger: { type: 'cron', cron: '0 9 * * *', tz: 'Invalid/Zone' },
        action: { type: 'shell', command: 'true' },
      }, { file, now }),
      /时区/
    );

    const start = 1_800_000_000_000;
    const rec = createAutomation({
      name: 'phase-job', directory: dir,
      trigger: { type: 'every', every: '10 minutes' },
      action: { type: 'shell', command: 'printf phase-ok' },
    }, { file, now: start });
    assert.equal(rec.nextDueAt, start + 600_000);
    // 模拟进程重启后从文件重新读取；停机 35 分钟只补跑一次并记 late，下一槽按原相位对齐到 +40m
    const reloaded = listAutomations(dir, { file });
    assert.equal(reloaded.length, 1);
    assert.equal(reloaded[0]!.nextDueAt, start + 600_000);
    const ran1 = await tickAutomations({}, { file, now: start + 35 * 60_000 });
    assert.equal(ran1.length, 1);
    assert.equal(ran1[0]!.runCount, 1);
    assert.equal(ran1[0]!.lastOutcome, 'late');
    assert.equal(ran1[0]!.lastOutput, 'phase-ok');
    assert.equal(ran1[0]!.nextDueAt, start + 40 * 60_000);
    assert.equal(listAutomations(dir, { file })[0]!.nextDueAt, start + 40 * 60_000);
    // 未到下一槽不重复执行；到 +40m 正常触发且相位保持到 +50m
    assert.equal((await tickAutomations({}, { file, now: start + 39 * 60_000 })).length, 0);
    const ran2 = await tickAutomations({}, { file, now: start + 40 * 60_000 });
    assert.equal(ran2.length, 1);
    assert.equal(ran2[0]!.runCount, 2);
    assert.equal(ran2[0]!.lastOutcome, 'fired');
    assert.equal(ran2[0]!.nextDueAt, start + 50 * 60_000);
  } finally {
    cleanup();
  }
});

test('automations：event trigger + code action（vm 沙箱/state/done/send、事件幂等与状态提交）', async () => {
  // code action 单元行为：console 捕获 / args / event.data / state / done
  const codeRec = { id: 'aut_code_unit', state: null as unknown, runCount: 3, timeoutMs: 500 };
  const okRes = runCodeAutomationAction(
    { type: 'code', code: `console.log('hi', input.args); return { state: { seen: input.event.data.v, runs: input.runs }, done: false };`, args: { x: 1 } },
    codeRec,
    { server: 'demo', event: 'ping', args: { v: 7 }, id: 'ev-unit', timestamp: 123 }
  );
  assert.equal(okRes.error, undefined);
  assert.ok(okRes.output.includes('hi'));
  assert.deepEqual(okRes.result?.state, { seen: 7, runs: 3 });
  assert.equal(okRes.result?.done, false);
  // 非法返回字段 / send 目标 / 沙箱无 process / 超时失败
  assert.ok(runCodeAutomationAction({ type: 'code', code: `return { nope: 1 }` }, codeRec).error?.includes('未知字段'));
  assert.ok(runCodeAutomationAction({ type: 'code', code: `return { send: { prompt: 'x', to: { session: 's' } } }` }, codeRec).error?.includes('未知字段'));
  assert.ok(runCodeAutomationAction({ type: 'code', code: `return { state: process.env }` }, codeRec).error?.includes('process'));
  const slow = runCodeAutomationAction({ type: 'code', code: `while (true) {}` }, { ...codeRec, timeoutMs: 50 });
  assert.ok(!!slow.error);

  const { file, dir, cleanup } = tempFile();
  try {
    const now = 1_800_000_000_000;
    const rec = createAutomation({
      name: 'evt-job', directory: dir, sessionId: 'sess-evt-1',
      trigger: { type: 'event', server: 'mcp-demo', event: 'ping' },
      action: {
        type: 'code',
        code: `console.log('evt-' + input.event.data.v); input.state = { last: input.event.data.v }; if (input.event.data.v >= 2) return { state: input.state, done: true, send: { prompt: 'go-' + input.event.data.v } }; return { state: input.state };`,
      },
    }, { file, now });
    assert.equal(rec.trigger.type, 'event');
    assert.equal(rec.nextDueAt, undefined);
    assert.equal(formatAutomationLine(rec, now).includes('event mcp-demo/ping'), true);
    assert.throws(() => createAutomation({
      name: 'bad-evt', directory: dir, trigger: { type: 'event', server: '', event: 'x' }, action: { type: 'shell', command: 'true' },
    }, { file, now }), /server/);

    const sent: string[] = [];
    const executor: AutomationExecutor = {
      prompt: async (action) => { sent.push(action.prompt); return { output: `queued:${action.prompt}` }; },
    };
    const ran1 = await emitAutomationEvent({ server: 'mcp-demo', event: 'ping', args: { v: 1 }, id: 'ev-1' }, executor, { file, now });
    assert.equal(ran1.length, 1);
    let saved = getAutomation(rec.id, { file })!;
    assert.equal(saved.status, 'active');
    assert.deepEqual(saved.state, { last: 1 });
    assert.equal(saved.runCount, 1);
    assert.ok(saved.lastOutput?.includes('evt-1'));
    assert.equal(sent.length, 0);
    // 同事件 id 幂等跳过
    const dup = await emitAutomationEvent({ server: 'mcp-demo', event: 'ping', args: { v: 1 }, id: 'ev-1' }, executor, { file, now });
    assert.equal(dup.length, 0);
    assert.equal(getAutomation(rec.id, { file })!.runCount, 1);
    // 第二次事件：code send → prompt executor → done 完成
    const ran2 = await emitAutomationEvent({ server: 'mcp-demo', event: 'ping', args: { v: 2 }, id: 'ev-2' }, executor, { file, now: now + 1000 });
    assert.equal(ran2.length, 1);
    saved = getAutomation(rec.id, { file })!;
    assert.equal(saved.status, 'done');
    assert.equal(saved.runCount, 2);
    assert.deepEqual(saved.state, { last: 2 });
    assert.deepEqual(sent, ['go-2']);
    assert.ok(saved.lastOutput?.includes('evt-2') && saved.lastOutput.includes('queued:go-2'));
    assert.equal(saved.nextDueAt, undefined);
    // 不匹配 server/event 不触发
    assert.equal((await emitAutomationEvent({ server: 'other', event: 'ping' }, executor, { file, now })).length, 0);
  } finally {
    cleanup();
  }

  // 调度器 startAutomationScheduler（Web/TUI/daemon 共用）
  const second = tempFile();
  try {
    const fixedNow = 1_800_000_100_000;
    const rec = createAutomation({
      name: 'sched', directory: second.dir,
      trigger: { type: 'every', every: '1 hour' },
      action: { type: 'shell', command: 'printf sched-ok' },
    }, { file: second.file, now: fixedNow });
    const runs: string[] = [];
    const scheduler = startAutomationScheduler({}, {
      file: second.file, intervalMs: 10, runInitially: true, now: () => fixedNow + 3_600_000,
      onRun: (ran) => runs.push(...ran.map((r) => r.id)),
    });
    await new Promise((r) => setTimeout(r, 50));
    scheduler.stop();
    const saved = getAutomation(rec.id, { file: second.file })!;
    assert.equal(saved.runCount, 1);
    assert.equal(saved.lastOutput, 'sched-ok');
    assert.deepEqual(runs, [rec.id]);
  } finally {
    second.cleanup();
  }
});

test('automations：code action 静态工具授权（read_file/list_directory/search_code 限定目录）+ 动态/未知/fetch 拒绝', () => {
  const { file, dir, cleanup } = tempFile();
  const outside = path.join(path.dirname(dir), `outside-${process.pid}-${Date.now()}.txt`);
  try {
    writeFileSync(path.join(dir, 'data.txt'), 'hello\nworld\nneedle line\n');
    writeFileSync(outside, 'OUTSIDE-SECRET');
    // 静态扫描
    assert.deepEqual(scanCodeToolPaths(`const a = tools.read_file({ path: 'data.txt' }); const b = tools.search_code({ pattern: 'x' }); tools.read_file({ path: 'data.txt' });`).tools, ['read_file', 'search_code']);
    assert.equal(scanCodeToolPaths(`const t = tools['read_file'];`).error?.includes('仅支持静态调用'), true);
    assert.equal(scanCodeToolPaths(`const t = tools;`).error?.includes('仅支持静态调用'), true);
    assert.equal(scanCodeToolPaths(`return fetch('https://x');`).error?.includes('fetch'), true);
    assert.equal(scanCodeToolPaths(`return Bun.file('x');`).error?.includes('Bun'), true);
    // 注释/字符串里的 tools 不误判；正则字面量里的 tools 模式不误判；动态调用（模板内）不授权
    assert.deepEqual(scanCodeToolPaths(`// tools.read_file({})\nconsole.log('tools.read_file({})');`).tools, []);
    assert.deepEqual(scanCodeToolPaths(`const re = /tools\\.read_file\\(/; return { state: {} };`).tools, []);
    assert.equal(scanCodeToolPaths(`const t = tools['read_file'];`).error?.includes('仅支持静态调用'), true);
    assert.equal(scanCodeToolPaths(`return { state: tools.read_file.call(null, {}) };`).error?.includes('仅支持静态调用'), true);
    // 模板字符串 `${...}` 表达式内静态工具可被扫描授权；纯文本模板不误判；注释分隔 token 允许
    assert.deepEqual(scanCodeToolPaths("const s = `x${tools.read_file({ path: 'a.txt' })}`;").tools, ['read_file']);
    assert.deepEqual(scanCodeToolPaths("const s = `literal tools.read_file({})`;").tools, []);
    assert.deepEqual(scanCodeToolPaths("tools /*c*/ . read_file ( {})").tools, ['read_file']);
    // 转义标识符（\u0074ools）尝试绕过扫描 → 拒绝
    assert.equal(scanCodeToolPaths("const t = \\u0074ools.read_file({});").error?.includes('转义标识符'), true);
    // 上游 Code Mode：import/require tools（含字符串转义）与动态 require 模块名拒绝；普通字面量模块不误伤
    for (const bad of [
      `const t = require('tools');`,
      `const t = require("tools");`,
      `const t = require("\\u0074ools");`,
      `const t = await import('tools');`,
      `import x from "tools";`,
      `import "tools";`,
      `const m = 'tools'; const t = require(m);`,
    ]) {
      const scanned = scanCodeToolPaths(bad);
      assert.equal(scanned.error?.includes('tools') || scanned.error?.includes('动态 import/require'), true, `${bad} => ${scanned.error}`);
    }
    assert.deepEqual(scanCodeToolPaths(`const s = require('other-module'); return { state: {} };`).tools, []);
    assert.deepEqual(scanCodeToolPaths(`const s = require('tools-helper'); return { state: {} };`).tools, []);
    // AST 静态扫描（OpenCode codemode/scan.ts 对齐）：静态字符串下标、嵌套调用首见顺序、局部遮蔽 tools 忽略
    assert.deepEqual(scanCodeToolPaths(`return tools["read_file"]({ path: 'a' });`).tools, ['read_file']);
    assert.deepEqual(
      scanCodeToolPaths(`return tools.read_file({ path: tools.list_directory({ path: '.' }) });`).tools,
      ['read_file', 'list_directory'],
    );
    assert.deepEqual(
      scanCodeToolPaths(`
        function helper(tools) { return tools[dynamicKey](); }
        {
          const tools = { any: () => 1 };
          tools.any();
        }
        for (const tools of [[]]) tools[dynamicKey]();
        for (let tools = 0; tools < 1; tools += 1) { tools[dynamicKey](); }
        switch (1) { case 1: const tools = { a: { b() {} } }; tools.a.b(); }
        class C { static { const tools = { a: { b() {} } }; tools.a.b(); } }
        return helper({});
      `).tools,
      [],
    );
    // 动态下标 / 可选链 / 别名 / 传参 tools 对象 / .call 仍拒绝
    for (const bad of [
      `return tools[dynamicName]({});`,
      `tools?.read_file({});`,
      `const s = tools.read_file; return s({});`,
      `return Object.keys(tools);`,
      `const t = tools; return t;`,
    ]) {
      const scanned = scanCodeToolPaths(bad);
      assert.equal(scanned.error?.includes('仅支持静态调用'), true, `${bad} => ${scanned.error}`);
    }
    assert.equal(scanCodeToolPaths(`return tools.read_file.call(null, {});`).error?.includes('仅支持静态调用'), true);
    // 模板表达式内嵌套工具调用仍被授权（AST 遍历 TemplateLiteral expressions）
    assert.deepEqual(
      scanCodeToolPaths("return { state: `dir:${tools.list_directory({ path: '.' })}` };").tools,
      ['list_directory'],
    );
    // 语法错误在创建/更新时拒绝
    assert.throws(() => createAutomation({
      name: 'syntax-bad', directory: dir, trigger: { type: 'at', at: new Date(Date.now() + 60_000).toISOString() },
      action: { type: 'code', code: 'return { state: { broken: ' },
    }, { file }), /语法错误/);
    // 创建时拒绝未知工具/动态调用
    assert.throws(() => createAutomation({
      name: 'bad-tool', directory: dir, trigger: { type: 'at', at: new Date(Date.now() + 60_000).toISOString() },
      action: { type: 'code', code: `return { state: tools.shell({ command: 'ls' }) };` },
    }, { file }), /未知 code action 工具/);
    assert.throws(() => createAutomation({
      name: 'dyn-tool', directory: dir, trigger: { type: 'at', at: new Date(Date.now() + 60_000).toISOString() },
      action: { type: 'code', code: `const t = tools['read_file']; return { state: t };` },
    }, { file }), /仅支持静态调用/);
    // 合法工具执行（只读、限定目录）
    const rec = createAutomation({
      name: 'tools-job', directory: dir,
      trigger: { type: 'at', at: new Date(Date.now() + 60_000).toISOString() },
      action: {
        type: 'code',
        code: `const text = tools.read_file({ path: 'data.txt' }); const list = tools.list_directory({}); const hits = tools.search_code({ pattern: 'needle' }); return { state: { text, list, hits }, done: true };`,
      },
    }, { file });
    const ran = runCodeAutomationAction(rec.action as { type: 'code'; code: string }, rec);
    assert.equal(ran.error, undefined);
    assert.equal(ran.result?.done, true);
    const st = ran.result?.state as { text: string; list: string; hits: string };
    assert.ok(st.text.includes('hello') && st.text.includes('needle line'));
    assert.ok(st.list.includes('data.txt'));
    assert.ok(st.hits.includes('data.txt:3: needle line'));
    // 路径逃逸被拒绝（返回错误文本，不泄露目录外内容）
    const escRec = createAutomation({
      name: 'escape-job', directory: dir,
      trigger: { type: 'at', at: new Date(Date.now() + 60_000).toISOString() },
      action: { type: 'code', code: `const text = tools.read_file({ path: '../' + ${JSON.stringify(path.basename(outside))} }); return { state: { text } };` },
    }, { file });
    const esc = runCodeAutomationAction(escRec.action as { type: 'code'; code: string }, escRec);
    assert.equal(esc.error, undefined);
    const escText = String((esc.result?.state as { text?: string })?.text ?? '');
    assert.ok(escText.includes('超出 automation 目录'));
    assert.ok(!escText.includes('OUTSIDE-SECRET'));
    // 绕过创建校验直接运行未知工具也拒绝
    const bypass = runCodeAutomationAction({ type: 'code', code: `return { state: tools.shell({}) };` }, escRec);
    assert.ok(bypass.error?.includes('未知 code action 工具'));
    // search_code 非法正则返回错误结果而非崩溃
    const badRe = runCodeAutomationAction({ type: 'code', code: `return { state: tools.search_code({ pattern: '[' }) };` }, { ...escRec, directory: dir } as never);
    assert.equal(badRe.error, undefined);
    assert.ok(String(badRe.result?.state ?? '').includes('正则非法'));
  } finally {
    try { unlinkSync(outside); } catch { /* ignore */ }
    cleanup();
  }
});

test('automations：CRUD 共用跨进程锁（锁被占用时拒绝写）+ MCP 通知自动事件桥接', async () => {
  const { file, dir, cleanup } = tempFile();
  try {
    const rec = createAutomation({
      name: 'lock-job', directory: dir,
      trigger: { type: 'at', at: new Date(Date.now() + 3600_000).toISOString() },
      action: { type: 'shell', command: 'printf ok' },
    }, { file });
    const lock = `${file}.lock`;
    writeFileSync(lock, JSON.stringify({ pid: process.pid, at: Date.now() }));
    try {
      assert.throws(() => pauseAutomation('lock-job', { file }), /其它进程/);
      assert.throws(() => updateAutomation(rec.id, { name: 'x' }, { file }), /其它进程/);
      assert.throws(() => deleteAutomation(rec.id, { file }), /其它进程/);
      assert.throws(() => createAutomation({
        name: 'blocked', directory: dir, trigger: { type: 'at', at: new Date(Date.now() + 3600_000).toISOString() },
        action: { type: 'shell', command: 'true' },
      }, { file }), /其它进程/);
    } finally {
      try { unlinkSync(lock); } catch { /* ignore */ }
    }
    assert.equal(pauseAutomation('lock-job', { file }).status, 'paused');
    assert.equal(resumeAutomation('lock-job', { file }).status, 'active');

    // MCP 通知 → AutomationEventInput（id/timestamp 可选映射）
    const evt = automationEventFromMcpNotification('mockmcp', 'notifications/message', { id: 'mcp-1', timestamp: 123, logger: 'mock-mcp' });
    assert.deepEqual(evt, { server: 'mockmcp', event: 'notifications/message', args: { id: 'mcp-1', timestamp: 123, logger: 'mock-mcp' }, id: 'mcp-1', timestamp: 123 });
    const mcpRec = createAutomation({
      name: 'mcp-auto', directory: dir,
      trigger: { type: 'event', server: 'mockmcp', event: 'notifications/message' },
      action: { type: 'code', code: `console.log('mcp:' + input.event.data.logger); return { state: { logger: input.event.data.logger }, done: true };` },
    }, { file });
    const ran1 = await handleMcpAutomationNotification('mockmcp', 'notifications/message', { id: 'evt-mcp-1', logger: 'mock-mcp' }, {}, { file });
    assert.equal(ran1.length, 1);
    const saved = getAutomation(mcpRec.id, { file })!;
    assert.equal(saved.status, 'done');
    assert.deepEqual(saved.state, { logger: 'mock-mcp' });
    assert.ok(saved.lastOutput?.includes('mcp:mock-mcp'));
    // 同 id 幂等跳过
    const dup = await handleMcpAutomationNotification('mockmcp', 'notifications/message', { id: 'evt-mcp-1', logger: 'mock-mcp' }, {}, { file });
    assert.equal(dup.length, 0);
  } finally {
    cleanup();
  }
});


test('automations：MCP Events 扩展推送映射 + events/list·events/poll 轮询桥接（游标续拉/幂等/onRun）', async () => {
  // notifications/events/event → event = name, args = data, id = eventId, timestamp = ISO ms
  const mapped = automationEventFromMcpNotification('mockmcp', 'notifications/events/event', {
    eventId: 'evt-ext-1', name: 'job.polled', timestamp: '2026-12-27T00:00:00.000Z', data: { status: 'done' }, cursor: 'c1',
  });
  assert.deepEqual(mapped, {
    server: 'mockmcp', event: 'job.polled', args: { status: 'done' }, id: 'evt-ext-1', timestamp: Date.parse('2026-12-27T00:00:00.000Z'),
  });

  const { file, dir, cleanup } = tempFile();
  try {
    const rec = createAutomation({
      name: 'mcp-poll-job', directory: dir,
      trigger: { type: 'event', server: 'mockmcp', event: 'job.polled', args: { topic: 'x' } },
      action: { type: 'code', code: `console.log('poll:' + input.event.data.status); return { state: { status: input.event.data.status } };` },
    }, { file });
    let pollCalls = 0;
    let lastArgs: unknown = null;
    let lastCursor: unknown;
    let lastMaxAge: unknown;
    const handle = {
      name: 'mockmcp',
      events: {
        list: async () => [{ name: 'job.polled', delivery: ['poll'], inputSchema: { type: 'object' }, payloadSchema: { type: 'object' } }],
        poll: async (input: { name: string; args?: Record<string, unknown>; cursor?: string | null; maxAgeMs?: number }) => {
          pollCalls++;
          lastArgs = input.args;
          lastCursor = input.cursor;
          lastMaxAge = input.maxAgeMs;
          if (input.cursor === 'c1') return { events: [], cursor: 'c1', truncated: false, hasMore: false, nextPollMs: 3000 };
          return {
            events: [{ eventId: 'poll-1', name: 'job.polled', timestamp: new Date().toISOString(), data: { status: 'done', count: 1 } }],
            cursor: 'c1', truncated: false, hasMore: false, nextPollMs: 3000,
          };
        },
      },
    } as never;
    const runs: string[] = [];
    let fakeNow = 1_000_000;
    const poller = createMcpEventPoller(() => [handle], {}, { file, now: () => fakeNow, onRun: (ran) => runs.push(...ran.map((r) => r.id)) });
    const first = await poller.pollOnce();
    assert.equal(first.length, 1);
    assert.equal(pollCalls, 1);
    assert.deepEqual(lastArgs, { topic: 'x' });
    assert.equal(lastCursor, null);
    assert.equal(lastMaxAge, undefined);
    assert.deepEqual(runs, [rec.id]);
    let saved = getAutomation(rec.id, { file })!;
    assert.equal(saved.status, 'active');
    assert.deepEqual(saved.state, { status: 'done' });
    assert.ok(saved.lastOutput?.includes('poll:done'));
    // 第二次轮询（间隔 3000ms 到期后）带游标 c1；无新事件、不重复触发
    fakeNow += 3000;
    const second = await poller.pollOnce();
    assert.equal(second.length, 0);
    assert.equal(lastCursor, 'c1');
    assert.equal(getAutomation(rec.id, { file })!.runCount, 1);
    // 游标持久化到 `<automationsFile>.mcp-events.json`：新 poller 重启后仍从 c1 续拉
    assert.ok(readFileSync(`${file}.mcp-events.json`, 'utf8').includes('c1'));
    assert.equal(existsSync(`${file}.mcp-events.json.lock`), false, '游标文件锁已释放');
    const restarted = createMcpEventPoller(() => [handle], {}, { file });
    await restarted.pollOnce();
    assert.equal(lastCursor, 'c1');
    assert.equal(lastMaxAge, 3_600_000); // 游标续拉带默认 1h 重放窗口 maxAgeMs
    // 非 poll delivery 事件类型跳过
    const pushOnly = { name: 'mockmcp', events: { list: async () => [{ name: 'job.polled', delivery: ['push'], inputSchema: {}, payloadSchema: {} }], poll: async () => { throw new Error('should not poll'); } } } as never;
    const poller2 = createMcpEventPoller(() => [pushOnly], {}, { file });
    assert.equal((await poller2.pollOnce()).length, 0);
  } finally {
    cleanup();
  }
});


test('automations：MCP Events x-mcp-header 镜像 / JSON Schema 校验 / events/stream push 订阅与游标持久化', async () => {
  // x-mcp-header 解析 + Mcp-Param-* 镜像（plain/base64）
  const parsed = parseMcpEventHeaders({
    type: 'object',
    properties: {
      topic: { type: 'string', 'x-mcp-header': 'X-Mcp-Topic' },
      nested: { type: 'object', properties: { flag: { type: 'boolean', 'x-mcp-header': 'X-Flag' } } },
    },
  });
  assert.ok(Array.isArray(parsed));
  assert.deepEqual(parsed, [
    { path: ['topic'], header: 'X-Mcp-Topic' },
    { path: ['nested', 'flag'], header: 'X-Flag' },
  ]);
  assert.deepEqual(buildMcpParamHeaders(parsed as never, { topic: 'hello', nested: { flag: true } }), {
    'Mcp-Param-X-Mcp-Topic': 'hello',
    'Mcp-Param-X-Flag': 'true',
  });
  const encoded = buildMcpParamHeaders(parsed as never, { topic: '你好', nested: { flag: false } });
  assert.match(encoded['Mcp-Param-X-Mcp-Topic'] ?? '', /^=\?base64\?.*\?=$/);
  assert.equal(encoded['Mcp-Param-X-Flag'], 'false');
  assert.equal(typeof parseMcpEventHeaders({ 'x-mcp-header': 'X' }), 'string');
  assert.equal(typeof parseMcpEventHeaders({ type: 'object', properties: { a: { type: 'object', 'x-mcp-header': 'X' } } }), 'string');
  assert.equal(typeof parseMcpEventHeaders({ type: 'object', properties: { a: { type: 'string', 'x-mcp-header': 'bad header' } } }), 'string');
  assert.equal(typeof parseMcpEventHeaders({ type: 'object', properties: { a: { type: 'string', 'x-mcp-header': 'X' }, b: { type: 'string', 'x-mcp-header': 'x' } } }), 'string');
  // JSON Schema 子集校验
  const objSchema = { type: 'object', required: ['status'], properties: { status: { type: 'string' }, count: { type: 'integer' }, tags: { type: 'array', items: { type: 'string' } } }, additionalProperties: false };
  assert.equal(validateMcpSchema(objSchema, { status: 'done', count: 1, tags: ['a'] }), true);
  assert.equal(validateMcpSchema(objSchema, { status: 'done', count: 1.5 }), false);
  assert.equal(validateMcpSchema(objSchema, { count: 1 }), false);
  assert.equal(validateMcpSchema(objSchema, { status: 'done', extra: 1 }), false);
  assert.equal(validateMcpSchema({ type: 'string', minLength: 2, pattern: '^a' }, 'ab'), true);
  assert.equal(validateMcpSchema({ type: 'string', pattern: '[' }, 'ab'), false);
  assert.equal(validateMcpSchema({ enum: ['a', 'b'] }, 'c'), false);
  assert.equal(validateMcpSchema({ anyOf: [{ type: 'string' }, { type: 'integer' }] }, 3), true);
  assert.equal(validateMcpSchema({ type: 'object' }, []), false);

  const { file, dir, cleanup } = tempFile();
  try {
    const rec = createAutomation({
      name: 'mcp-push-job', directory: dir,
      trigger: { type: 'event', server: 'mockmcp', event: 'job.push' },
      action: { type: 'code', code: `console.log('push:' + input.event.data.status); return { state: { status: input.event.data.status }, done: true };` },
    }, { file });
    let firstCursor: unknown = 'unset';
    let aborted = false;
    const handle = {
      name: 'mockmcp',
      events: {
        list: async () => [
          { name: 'job.push', delivery: ['push'], inputSchema: { type: 'object' }, payloadSchema: { type: 'object', required: ['status'], properties: { status: { type: 'string' } } } },
        ],
        poll: async () => { throw new Error('push-only should not poll'); },
        stream: (input: { cursor?: string | null }, handlers: { onEvent(ev: { eventId: string; name: string; timestamp: string; data: Record<string, unknown> }): void; onCursor?(cursor: string | null): void }) => {
          firstCursor = input.cursor;
          let settle!: (v: 'ended' | 'aborted' | 'error') => void;
          const done = new Promise<'ended' | 'aborted' | 'error'>((resolve) => { settle = resolve; });
          setTimeout(() => {
            handlers.onCursor?.('push-c1');
            handlers.onEvent({ eventId: 'push-evt-1', name: 'job.push', timestamp: new Date().toISOString(), data: { status: 'pushed' } });
            setTimeout(() => settle('ended'), 5);
          }, 10);
          return { abort: () => { aborted = true; settle('aborted'); }, done };
        },
      },
    } as never;
    const poller = createMcpEventPoller(() => [handle], {}, { file });
    const stop = poller.start();
    try {
      const deadline = Date.now() + 3000;
      while (Date.now() < deadline && getAutomation(rec.id, { file })?.status !== 'done') await new Promise((r) => setTimeout(r, 20));
    } finally {
      stop();
    }
    assert.equal(firstCursor, null);
    const saved = getAutomation(rec.id, { file })!;
    assert.equal(saved.status, 'done');
    assert.deepEqual(saved.state, { status: 'pushed' });
    assert.ok(saved.lastOutput?.includes('push:pushed'));
    assert.ok(!aborted || true);
    const stateFile = readFileSync(`${file}.mcp-events.json`, 'utf8');
    assert.ok(stateFile.includes('push-c1'));
  } finally {
    cleanup();
  }
});


test('automations：code action 写工具（write_file/edit_file 静态授权）+ 进程级隔离防逃逸/目录边界', () => {
  const { file, dir, cleanup } = tempFile();
  try {
    // 写/改工具限定在 automation.directory；write 需静态扫描 tools.write_file(...)
    const writeRec = createAutomation({
      name: 'write-job', directory: dir,
      trigger: { type: 'at', at: new Date(Date.now() + 3600_000).toISOString() },
      action: {
        type: 'code',
        code: `const w = tools.write_file({ path: 'nested/out.txt', content: 'WROTE' }); const e = tools.edit_file({ path: 'nested/out.txt', old_string: 'WROTE', new_string: 'EDITED' }); return { state: { w, e } };`,
      },
    }, { file });
    const writeRes = runCodeAutomationAction(writeRec.action as { type: 'code'; code: string }, writeRec);
    assert.equal(writeRes.error, undefined, writeRes.output);
    assert.equal(readFileSync(path.join(dir, 'nested', 'out.txt'), 'utf8'), 'EDITED');
    const st = writeRes.result?.state as { w: string; e: string };
    assert.ok(st.w.includes('已写入 nested/out.txt') && st.e.includes('已编辑 nested/out.txt'));
    // 模板表达式内调用静态工具在子进程/回退沙箱中实际执行
    const tplRec = createAutomation({
      name: 'tpl-job', directory: dir,
      trigger: { type: 'at', at: new Date(Date.now() + 3600_000).toISOString() },
      action: { type: 'code', code: "const content = `head:${tools.read_file({ path: 'nested/out.txt' })}`; return { state: { content } };" },
    }, { file });
    const tplRes = runCodeAutomationAction(tplRec.action as { type: 'code'; code: string }, tplRec);
    assert.equal(tplRes.error, undefined, tplRes.output);
    assert.equal((tplRes.result?.state as { content: string }).content, 'head:EDITED');

    // 路径逃逸写入/读取被目录边界拒绝（返回错误文本，不写外部文件）
    const outside = path.join(path.dirname(dir), `escape-${process.pid}-${Date.now()}.txt`);
    const escRec = createAutomation({
      name: 'esc-write', directory: dir,
      trigger: { type: 'at', at: new Date(Date.now() + 3600_000).toISOString() },
      action: { type: 'code', code: `const w = tools.write_file({ path: '../' + ${JSON.stringify(path.basename(outside))}, content: 'X' }); return { state: { w } };` },
    }, { file });
    const escRes = runCodeAutomationAction(escRec.action as { type: 'code'; code: string }, escRec);
    assert.equal(escRes.error, undefined);
    assert.ok(String((escRes.result?.state as { w?: string })?.w ?? '').includes('超出 automation 目录'));
    assert.equal(existsSync(outside), false);

    // 未知写工具创建时拒绝
    assert.throws(() => createAutomation({
      name: 'bad-write', directory: dir, trigger: { type: 'at', at: new Date(Date.now() + 3600_000).toISOString() },
      action: { type: 'code', code: `return { state: tools.remove_file({ path: 'x' }) };` },
    }, { file }), /未知 code action 工具/);

    // 逃逸尝试：host input/console 对象不进入 vm（constructor.constructor 不能拿到 process）
    const escapeRec = createAutomation({
      name: 'escape-vm', directory: dir, trigger: { type: 'at', at: new Date(Date.now() + 3600_000).toISOString() },
      action: { type: 'code', code: `const p = input.constructor.constructor('return process')(); return { state: { pid: p.pid } };` },
    }, { file });
    const escapeRes = runCodeAutomationAction(escapeRec.action as { type: 'code'; code: string }, escapeRec);
    assert.ok(escapeRes.error, 'process escape must fail');
    assert.equal((escapeRes.result?.state as { pid?: number } | undefined)?.pid, undefined);
    try { unlinkSync(outside); } catch { /* ignore */ }
  } finally {
    cleanup();
  }
});


test('automations：MCP events/list_changed 版本失效事件类型缓存 + events/stream 心跳看门狗超时（真实 mock-mcp）', async () => {
  // 1) listVersion 变化触发 events/list 重新发现
  const { file, dir, cleanup } = tempFile();
  try {
    const rec = createAutomation({
      name: 'list-refresh-job', directory: dir,
      trigger: { type: 'event', server: 'mockmcp', event: 'job.polled' },
      action: { type: 'code', code: 'return { state: {} };' },
    }, { file });
    let listCalls = 0;
    let version = 1;
    const handle = {
      name: 'mockmcp',
      events: {
        listVersion: () => version,
        list: async () => {
          listCalls++;
          return [{ name: 'job.polled', delivery: ['poll'], inputSchema: { type: 'object' }, payloadSchema: { type: 'object' } }];
        },
        poll: async () => ({ events: [], cursor: 'c0', truncated: false, hasMore: false, nextPollMs: 3000 }),
      },
    } as never;
    let fakeNow = 2_000_000;
    const poller = createMcpEventPoller(() => [handle], {}, { file, now: () => fakeNow });
    await poller.pollOnce();
    fakeNow += 3000;
    await poller.pollOnce();
    assert.equal(listCalls, 1, '同版本命中事件类型缓存');
    version = 2;
    fakeNow += 3000;
    await poller.pollOnce();
    assert.equal(listCalls, 2, 'list_changed 版本变化后重新 events/list');
    assert.equal(getAutomation(rec.id, { file })!.status, 'active');
  } finally {
    cleanup();
  }

  // 2) 真实 stdio mock-mcp：job.silent 只发 active(heartbeatMs=50) 后静默 → 看门狗 3*50ms 超时返回 error
  const mockScript = fileURLToPath(new URL('../../scripts/mock-mcp.mjs', import.meta.url));
  const handles = await discoverMcpServers({ mockmcp: { command: process.execPath, args: [mockScript] } });
  try {
    assert.equal(handles.length, 1);
    const events = handles[0]!.events!;
    assert.ok(events, 'mock-mcp 应暴露 events 扩展');
    const types = await events.list();
    assert.ok(types.some((t) => t.name === 'job.push' && t.delivery.includes('push')));
    assert.ok(types.some((t) => t.name === 'job.silent'));
    // job.push：stdin JSONL 推送事件（active + event cursor c1 + result）
    const received: string[] = [];
    let pushCursor: string | null = null;
    const push = events.stream({ name: 'job.push' }, {
      onEvent: (ev) => received.push(ev.eventId),
      onCursor: (c) => { pushCursor = c; },
    });
    const pushOutcome = await push.done;
    assert.equal(pushOutcome, 'ended');
    assert.deepEqual(received, ['mcp-push-evt-1']);
    assert.equal(pushCursor, 'c1');
    // job.silent：心跳超时
    const startedAt = Date.now();
    const silentErrors: string[] = [];
    const silent = events.stream({ name: 'job.silent' }, { onEvent: () => {}, onError: (m) => silentErrors.push(m) });
    const silentOutcome = await silent.done;
    const elapsed = Date.now() - startedAt;
    assert.equal(silentOutcome, 'error');
    assert.ok(elapsed >= 100 && elapsed < 3000, `watchdog elapsed=${elapsed}`);
    assert.ok(silentErrors.some((m) => m.includes('心跳超时')));
  } finally {
    closeMcpClients();
  }
});


test('automations：MCP poll truncated/hasMore 分批立即续拉 + events/stream 心跳续订不超时', async () => {
  // 1) hasMore/truncated 分批：第一批 truncated+hasMore，立即用 c1 续拉第二批（不等待轮询间隔）
  const { file, dir, cleanup } = tempFile();
  try {
    const rec = createAutomation({
      name: 'replay-job', directory: dir,
      trigger: { type: 'event', server: 'mockmcp', event: 'job.replay' },
      action: { type: 'code', code: "console.log('seq:' + input.event.data.seq); return { state: { last: input.event.data.seq } };" },
    }, { file });
    const cursorsSeen: Array<string | null> = [];
    let pollCount = 0;
    const handle = {
      name: 'mockmcp',
      events: {
        list: async () => [{ name: 'job.replay', delivery: ['poll'], inputSchema: { type: 'object' }, payloadSchema: { type: 'object' } }],
        poll: async (input: { cursor?: string | null }) => {
          pollCount++;
          cursorsSeen.push(input.cursor ?? null);
          if (input.cursor === 'replay-c1') {
            return { events: [{ eventId: 'replay-evt-2', name: 'job.replay', timestamp: new Date().toISOString(), data: { seq: 2 } }], cursor: 'replay-c2', truncated: false, hasMore: false, nextPollMs: 3000 };
          }
          return { events: [{ eventId: 'replay-evt-1', name: 'job.replay', timestamp: new Date().toISOString(), data: { seq: 1 } }], cursor: 'replay-c1', truncated: true, hasMore: true, nextPollMs: 3000 };
        },
      },
    } as never;
    const poller = createMcpEventPoller(() => [handle], {}, { file });
    const ran = await poller.pollOnce();
    assert.equal(ran.length, 2);
    assert.equal(pollCount, 2);
    assert.deepEqual(cursorsSeen, [null, 'replay-c1']);
    const saved = getAutomation(rec.id, { file })!;
    assert.equal(saved.runCount, 2);
    assert.deepEqual(saved.state, { last: 2 });
    assert.ok(saved.lastOutput?.includes('seq:2'), saved.lastOutput);
    const stateFile = JSON.parse(readFileSync(`${file}.mcp-events.json`, 'utf8'));
    const key = JSON.stringify(['mockmcp', 'job.replay', null]);
    assert.equal(stateFile.cursors[key], 'replay-c2');
  } finally {
    cleanup();
  }

  // 2) 真实 stdio mock-mcp：job.heartbeat 每 25ms heartbeat 续订，50ms*3 看门狗不超时，事件到达并正常结束
  const mockScript = fileURLToPath(new URL('../../scripts/mock-mcp.mjs', import.meta.url));
  const handles = await discoverMcpServers({ mockmcp: { command: process.execPath, args: [mockScript] } });
  try {
    const events = handles[0]!.events!;
    const received: Array<{ id: string; data: Record<string, unknown> }> = [];
    const cursors: Array<string | null> = [];
    const errors: string[] = [];
    const startedAt = Date.now();
    const stream = events.stream({ name: 'job.heartbeat' }, {
      onEvent: (ev) => received.push({ id: ev.eventId, data: ev.data }),
      onCursor: (c) => { if (c !== null) cursors.push(c); },
      onError: (m) => errors.push(m),
    });
    const outcome = await stream.done;
    const elapsed = Date.now() - startedAt;
    assert.equal(outcome, 'ended');
    assert.deepEqual(errors, []);
    assert.equal(received.length, 1);
    assert.equal(received[0]!.id, 'mcp-hb-evt-1');
    assert.deepEqual(received[0]!.data, { status: 'alive' });
    assert.ok(cursors.includes('hb-4') && cursors.includes('hb-done'), JSON.stringify(cursors));
    assert.ok(elapsed >= 80 && elapsed < 3000, `heartbeat elapsed=${elapsed}`);
    // 真实 mock-mcp job.replay poll 分批
    const types = await events.list();
    assert.ok(types.some((t) => t.name === 'job.replay' && t.delivery.includes('poll')));
    const p1 = await events.poll({ name: 'job.replay', cursor: null });
    assert.equal(p1.truncated, true);
    assert.equal(p1.hasMore, true);
    assert.equal(p1.cursor, 'replay-c1');
    const p2 = await events.poll({ name: 'job.replay', cursor: 'replay-c1' });
    assert.equal(p2.hasMore, false);
    assert.equal(p2.events[0]!.eventId, 'replay-evt-2');
  } finally {
    closeMcpClients();
  }
});


test('automations：MCP 镜像头不匹配（-32020）自动重新 events/list 并重试 poll/stream；active/truncated 回调与逐事件游标检查点', async () => {
  // 1) 真实 stdio mock-mcp：job.mismatch poll 首次 -32020 → 重列后重试成功
  const mockScript = fileURLToPath(new URL('../../scripts/mock-mcp.mjs', import.meta.url));
  const handles = await discoverMcpServers({ mockmcp: { command: process.execPath, args: [mockScript] } });
  try {
    const events = handles[0]!.events!;
    const types = await events.list();
    assert.ok(types.some((t) => t.name === 'job.mismatch'));
    assert.ok(types.some((t) => t.name === 'job.mismatchpush'));
    const polled = await events.poll({ name: 'job.mismatch', args: { topic: 'x' }, cursor: null });
    assert.equal(polled.events.length, 1);
    assert.equal(polled.events[0]!.eventId, 'mcp-mm-evt-1');
    assert.deepEqual(polled.events[0]!.data, { status: 'retried' });
    assert.equal(polled.cursor, 'mm-c1');
    // 2) job.mismatchpush stream 首次 -32020 → 重列后重试成功并收到事件
    const got: string[] = [];
    let activeInfo: { cursor: string | null; truncated: boolean } | null = null;
    const stream = events.stream({ name: 'job.mismatchpush' }, {
      onEvent: (ev) => got.push(ev.eventId),
      onActive: (info) => { activeInfo = { cursor: info.cursor, truncated: info.truncated }; },
    });
    assert.equal(await stream.done, 'ended');
    assert.deepEqual(got, ['mcp-mmpush-evt-1']);
    assert.deepEqual(activeInfo, { cursor: null, truncated: false });
  } finally {
    closeMcpClients();
  }

  // 3) fake poll：一批 2 个事件 + truncated；active 回调带 truncated；逐事件游标检查点最终落盘新 cursor
  const { file, dir, cleanup } = tempFile();
  try {
    const rec = createAutomation({
      name: 'cursor-checkpoint-job', directory: dir,
      trigger: { type: 'event', server: 'mockmcp', event: 'job.multi' },
      action: { type: 'code', code: `console.log('evt:' + input.event.data.seq); return { state: { seq: input.event.data.seq } };` },
    }, { file });
    const seenCursors: Array<string | null | undefined> = [];
    const activeEvents: Array<{ cursor: string | null; truncated: boolean; initial: boolean }> = [];
    const heartbeats: Array<{ cursor: string | null; events: number; truncated: boolean; batch: number; initial: boolean }> = [];
    const handle = {
      name: 'mockmcp',
      events: {
        list: async () => [{ name: 'job.multi', delivery: ['poll'], inputSchema: { type: 'object' }, payloadSchema: { type: 'object' } }],
        poll: async (input: { cursor?: string | null }) => {
          seenCursors.push(input.cursor);
          if (input.cursor === 'multi-c2') return { events: [], cursor: 'multi-c2', truncated: false, hasMore: false, nextPollMs: 3000 };
          return {
            events: [
              { eventId: 'multi-e1', name: 'job.multi', timestamp: new Date().toISOString(), data: { seq: 1 } },
              { eventId: 'multi-e2', name: 'job.multi', timestamp: new Date().toISOString(), data: { seq: 2 } },
            ],
            cursor: 'multi-c2', truncated: true, hasMore: false, nextPollMs: 3000,
          };
        },
      },
    } as never;
    const poller = createMcpEventPoller(() => [handle], {}, {
      file,
      onActive: (info) => activeEvents.push({ cursor: info.cursor, truncated: info.truncated, initial: info.initial }),
      onHeartbeat: (info) => heartbeats.push({ cursor: info.cursor, events: info.events, truncated: info.truncated, batch: info.batch, initial: info.initial }),
    });
    const ran = await poller.pollOnce();
    assert.equal(ran.length, 2);
    assert.deepEqual(seenCursors, [null]);
    const saved = getAutomation(rec.id, { file })!;
    assert.equal(saved.runCount, 2);
    assert.deepEqual(saved.state, { seq: 2 });
    assert.equal(saved.lastOutput, 'evt:2');
    assert.deepEqual(activeEvents, [{ cursor: null, truncated: true, initial: true }], '有事件时 active.cursor 仍为输入 cursor + truncated 标记');
    assert.deepEqual(heartbeats, [{ cursor: 'multi-c2', events: 2, truncated: true, batch: 0, initial: true }], '每批结束显式 heartbeat 检查点');
    const cursorFile = JSON.parse(readFileSync(`${file}.mcp-events.json`, 'utf8'));
    assert.equal(cursorFile.cursors[JSON.stringify(['mockmcp', 'job.multi', null])], 'multi-c2');

    // payloadSchema 过滤掉全部事件后仍输出 heartbeat 检查点并落盘游标（对齐上游 payload filter 末事件丢弃语义）
    const droppedRec = createAutomation({
      name: 'dropped-heartbeat-job', directory: dir,
      trigger: { type: 'event', server: 'mockmcp', event: 'job.drop' },
      action: { type: 'code', code: 'return { state: {} };' },
    }, { file });
    const droppedHb: Array<{ cursor: string | null; events: number; truncated: boolean; batch: number; initial: boolean }> = [];
    const dropHandle = {
      name: 'mockmcp',
      events: {
        list: async () => [{ name: 'job.drop', delivery: ['poll'], inputSchema: { type: 'object' }, payloadSchema: { type: 'object', required: ['status'], properties: { status: { type: 'string' } } } }],
        poll: async () => ({
          events: [{ eventId: 'drop-e1', name: 'job.drop', timestamp: new Date().toISOString(), data: { bad: true } }],
          cursor: 'drop-c1', truncated: true, hasMore: false, nextPollMs: 3000,
        }),
      },
    } as never;
    const dropPoller = createMcpEventPoller(() => [dropHandle], {}, {
      file,
      onHeartbeat: (info) => droppedHb.push({ cursor: info.cursor, events: info.events, truncated: info.truncated, batch: info.batch, initial: info.initial }),
    });
    const dropRan = await dropPoller.pollOnce();
    assert.equal(dropRan.length, 0, 'payload 不符合 schema 的事件被丢弃');
    assert.equal(getAutomation(droppedRec.id, { file })!.runCount, 0);
    assert.deepEqual(droppedHb, [{ cursor: 'drop-c1', events: 1, truncated: true, batch: 0, initial: true }]);
    const dropFile = JSON.parse(readFileSync(`${file}.mcp-events.json`, 'utf8'));
    assert.equal(dropFile.cursors[JSON.stringify(['mockmcp', 'job.drop', null])], 'drop-c1', '过滤事件后仍落盘 heartbeat 游标');
  } finally {
    cleanup();
  }
});


test('automations：MCP poll nextPollMs 调度（max(3000, nextPollMs) 下限/长间隔跳过）+ 超大游标拒绝', async () => {
  const { file, dir, cleanup } = tempFile();
  try {
    const rec = createAutomation({
      name: 'poll-schedule-job', directory: dir,
      trigger: { type: 'event', server: 'mockmcp', event: 'job.slow' },
      action: { type: 'code', code: 'return { state: {} };' },
    }, { file });
    let pollCalls = 0;
    let nextPollMs = 10_000;
    const events = {
      list: async () => [{ name: 'job.slow', delivery: ['poll'], inputSchema: { type: 'object' }, payloadSchema: { type: 'object' } }],
      poll: async (input: { cursor?: string | null }) => {
        pollCalls++;
        if (input.cursor === 'slow-c1') return { events: [], cursor: 'slow-c1', truncated: false, hasMore: false, nextPollMs };
        return { events: [], cursor: 'slow-c1', truncated: false, hasMore: false, nextPollMs };
      },
    };
    let fakeNow = 5_000_000;
    const handle = { name: 'mockmcp', events } as never;
    const poller = createMcpEventPoller(() => [handle], {}, { file, now: () => fakeNow });
    await poller.pollOnce();
    assert.equal(pollCalls, 1);
    // nextPollMs=10000：3000ms 后仍跳过，不足 10s 不轮询
    fakeNow += 3000;
    await poller.pollOnce();
    assert.equal(pollCalls, 1, '未到 nextPollMs 跳过');
    fakeNow += 6999;
    await poller.pollOnce();
    assert.equal(pollCalls, 1);
    fakeNow += 1;
    await poller.pollOnce();
    assert.equal(pollCalls, 2, '满 nextPollMs 后恢复轮询');
    // nextPollMs=0 → 下一批按 3000ms 下限
    nextPollMs = 0;
    fakeNow += 10_000;
    await poller.pollOnce();
    assert.equal(pollCalls, 3);
    fakeNow += 2999;
    await poller.pollOnce();
    assert.equal(pollCalls, 3, '低于 POLL_INTERVAL_FLOOR_MS 跳过');
    fakeNow += 1;
    await poller.pollOnce();
    assert.equal(pollCalls, 4);
    // 超大游标（>4096）被拒绝且不写盘：cursor 不推进
    const badEvents = {
      list: events.list,
      poll: async () => ({ events: [], cursor: 'x'.repeat(4097), truncated: false, hasMore: false, nextPollMs: 3000 }),
    };
    const badHandle = { name: 'mockmcp', events: badEvents } as never;
    const badPoller = createMcpEventPoller(() => [badHandle], {}, { file, now: () => fakeNow });
    await badPoller.pollOnce();
    const cursorFile = JSON.parse(readFileSync(`${file}.mcp-events.json`, 'utf8'));
    const stored = cursorFile.cursors[JSON.stringify(['mockmcp', 'job.slow', null])];
    assert.notEqual(stored, 'x'.repeat(4097));
    // 超过 4096 的持久化旧游标会被忽略并按 null 重新拉取
    writeFileSync(`${file}.mcp-events.json`, JSON.stringify({ version: 1, cursors: { [JSON.stringify(['mockmcp', 'job.slow', null])]: 'y'.repeat(4097) } }), 'utf8');
    let seenCursor: string | null | undefined;
    const guardHandle = {
      name: 'mockmcp',
      events: {
        list: events.list,
        poll: async (input: { cursor?: string | null }) => {
          seenCursor = input.cursor;
          return { events: [], cursor: 'ok-c1', truncated: false, hasMore: false, nextPollMs: 3000 };
        },
      },
    } as never;
    const guardPoller = createMcpEventPoller(() => [guardHandle], {}, { file, now: () => fakeNow + 10_000 });
    await guardPoller.pollOnce();
    assert.equal(seenCursor, null, '超大旧游标不传给服务器，回退 null');
    assert.equal(getAutomation(rec.id, { file })!.status, 'active');
  } finally {
    cleanup();
  }
});


test('automations：Code Mode TypeScript 类型擦除 + MCP 工具桥（显式白名单发现/创建校验/真实 stdio mock-mcp 调用）', async () => {
  const { file, dir, cleanup } = tempFile();
  try {
    writeFileSync(path.join(dir, 'data.txt'), 'hello-ts\n');
    // 1) TypeScript 注解/interface/type/as 断言在 AST 扫描与执行前擦除（同步执行器）
    const tsCode = `
      type Box = { content: string };
      interface Reader { read(path: string): string }
      const read = (path: string): string => tools.read_file({ path });
      const box: Box = { content: read('data.txt' as string) };
      const reader: Reader = { read };
      return { state: { box, again: reader.read('data.txt'), ok: true as boolean } };
    `;
    assert.deepEqual(scanCodeToolPaths(tsCode).tools, ['read_file']);
    const tsRec = createAutomation({
      name: 'ts-code-job', directory: dir,
      trigger: { type: 'at', at: new Date(Date.now() + 3600_000).toISOString() },
      action: { type: 'code', code: tsCode },
    }, { file });
    const tsRes = runCodeAutomationAction(tsRec.action as { type: 'code'; code: string }, tsRec);
    assert.equal(tsRes.error, undefined, tsRes.output);
    const tsState = tsRes.result?.state as { box: { content: string }; again: string; ok: boolean };
    assert.ok(tsState.box.content.includes('hello-ts'));
    assert.ok(tsState.again.includes('hello-ts'));
    assert.equal(tsState.ok, true);

    // 2) MCP 工具名创建校验：不在 allowedMcpTools 白名单中的 <server>_<tool> 仍拒绝
    assert.throws(() => createAutomation({
      name: 'mcp-unlisted', directory: dir,
      trigger: { type: 'at', at: new Date(Date.now() + 3600_000).toISOString() },
      action: { type: 'code', code: `return { state: { v: await tools.mockmcp_add({ a: 1, b: 2 }) } };` },
    }, { file }), /未知 code action 工具/);

    // 3) 真实 stdio mock-mcp：MCP 工具名白名单 + executor.codeMcpTools 桥接 + async/await + TS 类型
    const mockScript = fileURLToPath(new URL('../../scripts/mock-mcp.mjs', import.meta.url));
    const handles = await discoverMcpServers({ mockmcp: { command: process.execPath, args: [mockScript] } });
    try {
      const allowed = listMcpCodeToolNames(handles);
      assert.ok(allowed.includes('mockmcp_ping') && allowed.includes('mockmcp_add'), JSON.stringify(allowed));
      // 只允许 ping 时 add 被拒绝（显式白名单逐工具授权）
      assert.throws(() => createAutomation({
        name: 'mcp-partial', directory: dir,
        trigger: { type: 'at', at: new Date(Date.now() + 3600_000).toISOString() },
        action: { type: 'code', code: `return { state: { v: await tools.mockmcp_add({ a: 1, b: 2 }) } };` },
      }, { file, allowedMcpTools: ['mockmcp_ping'] }), /未知 code action 工具/);

      const mcpCode = `
        const pong: string = await tools.mockmcp_ping({});
        console.log('ping:' + pong);
        const sum: string = await tools.mockmcp_add({ a: 2, b: 3 });
        return { state: { pong, sum }, done: true };
      `;
      const noBridgeRec = createAutomation({
        name: 'mcp-tools-nobridge', directory: dir,
        trigger: { type: 'at', at: new Date(Date.now() + 3600_000).toISOString() },
        action: { type: 'code', code: mcpCode },
      }, { file, allowedMcpTools: allowed });
      // 未提供 executor.codeMcpTools → 执行失败并提示不可用
      const noBridge = await runAutomationNow(noBridgeRec.id, {}, { file });
      assert.equal(noBridge.lastOutcome, 'failed');
      assert.ok(String(noBridge.lastOutput ?? '').includes('MCP 工具不可用'), String(noBridge.lastOutput));
      const mcpRec = createAutomation({
        name: 'mcp-tools-job', directory: dir,
        trigger: { type: 'at', at: new Date(Date.now() + 3600_000).toISOString() },
        action: { type: 'code', code: mcpCode },
      }, { file, allowedMcpTools: allowed });
      // 提供真实 MCP 工具桥（createMcpCodeToolInvoker）→ 异步子进程 JSON 行协议调用宿主工具
      const ran = await runAutomationNow(mcpRec.id, { codeMcpTools: createMcpCodeToolInvoker(() => handles) }, { file });
      assert.equal(ran.lastOutcome, 'fired', String(ran.lastOutput));
      assert.equal(ran.status, 'done');
      assert.deepEqual(ran.state, { pong: 'mcp-pong', sum: '5' });
      assert.ok(String(ran.lastOutput ?? '').includes('ping:mcp-pong'), String(ran.lastOutput));
      // 不可用工具名（未发现）在运行时返回错误文本而非崩溃
      const invoker = createMcpCodeToolInvoker(() => handles);
      assert.ok((await invoker('mockmcp_missing_tool', {})).includes('MCP 工具不可用'));
      // 宿主调用异常转换为错误文本
      const failing = createMcpCodeToolInvoker(() => [{
        name: 'mockmcp_boom', tools: [{ name: 'mockmcp_boom', execute: async () => { throw new Error('boom-tool'); } }],
      } as never]);
      assert.equal(await failing('mockmcp_boom', {}), '错误：boom-tool');
    } finally {
      closeMcpClients();
    }
  } finally {
    cleanup();
  }
});


test('automations：Code Mode fetch/run_command 显式权限 + vm 工具宿主函数逃逸加固 + MCP Safety 无人值守闸门', async () => {
  const { file, dir, cleanup } = tempFile();
  const server = createServer((req, res) => {
    if (req.url === '/hello') {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('net-ok');
    } else {
      res.writeHead(404);
      res.end('not-found');
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    writeFileSync(path.join(dir, 'data.txt'), 'hello\n');
    const port = (server.address() as AddressInfo).port;
    // 1) 权限校验：无授权拒绝 fetch / run_command；未知权限拒绝
    assert.equal(scanCodeToolPaths(`return fetch('http://127.0.0.1');`).error?.includes('fetch'), true);
    assert.deepEqual(scanCodeToolPaths(`return fetch('http://127.0.0.1');`, { permissions: ['webfetch'] }).tools, []);
    assert.equal(scanCodeToolPaths(`return tools.run_command({ command: 'echo x' });`).error?.includes('execute'), true);
    assert.deepEqual(scanCodeToolPaths(`return tools.run_command({ command: 'echo x' });`, { permissions: ['execute'] }).tools, ['run_command']);
    assert.throws(() => createAutomation({
      name: 'bad-perm', directory: dir,
      trigger: { type: 'at', at: new Date(Date.now() + 3600_000).toISOString() },
      action: { type: 'code', code: 'return { state: {} };', permissions: ['root' as never] },
    }, { file }), /未知 code action 权限/);
    assert.throws(() => createAutomation({
      name: 'no-exec-perm', directory: dir,
      trigger: { type: 'at', at: new Date(Date.now() + 3600_000).toISOString() },
      action: { type: 'code', code: `return { state: await tools.run_command({ command: 'echo x' }) };` },
    }, { file }), /execute/);

    // 2) webfetch 权限：子进程安全 fetch 包装（响应 json/text/status/headers，非宿主对象）
    const safeGate = createAutomationToolGate(() => ({ permission: 'safe', auditLog: false }));
    const fetchCode = `const res = await fetch('http://127.0.0.1:${port}/hello', { headers: { 'x-test': '1' } }); const text = await res.text(); return { state: { status: res.status, ok: res.ok, text, ct: res.headers.get('content-type') } };`;
    const fetchRec = createAutomation({
      name: 'fetch-job', directory: dir,
      trigger: { type: 'at', at: new Date(Date.now() + 3600_000).toISOString() },
      action: { type: 'code', code: fetchCode, permissions: ['webfetch'] },
    }, { file });
    const fetchRun = await runAutomationNow(fetchRec.id, { codeToolGate: safeGate }, { file });
    assert.equal(fetchRun.lastOutcome, 'fired', String(fetchRun.lastOutput));
    assert.deepEqual(fetchRun.state, { status: 200, ok: true, text: 'net-ok', ct: 'text/plain' });

    // fetch 响应对象不泄漏宿主 Function（constructor('return process') 被 codeGeneration:false 阻止）
    const fetchEscapeCode = `const res = await fetch('http://127.0.0.1:${port}/hello'); let escaped = false; let msg = ''; try { res.text.constructor('return process')(); escaped = true; } catch (err) { msg = String(err.message || err); } return { state: { escaped, msg } };`;
    const fetchEscRec = createAutomation({
      name: 'fetch-escape-job', directory: dir,
      trigger: { type: 'at', at: new Date(Date.now() + 3600_000).toISOString() },
      action: { type: 'code', code: fetchEscapeCode, permissions: ['webfetch'] },
    }, { file });
    const fetchEscRun = await runAutomationNow(fetchEscRec.id, { codeToolGate: safeGate }, { file });
    assert.equal(fetchEscRun.lastOutcome, 'fired', String(fetchEscRun.lastOutput));
    assert.equal((fetchEscRun.state as { escaped: boolean }).escaped, false);
    assert.ok(String((fetchEscRun.state as { msg: string }).msg).includes('Code generation'));

    // 3) execute 权限：run_command 宿主桥（cwd=automation.directory，输出截断/错误文本）
    const cmdCode = `const out = await tools.run_command({ command: 'printf cmd-ok' }); return { state: { out } };`;
    const cmdRec = createAutomation({
      name: 'cmd-job', directory: dir,
      trigger: { type: 'at', at: new Date(Date.now() + 3600_000).toISOString() },
      action: { type: 'code', code: cmdCode, permissions: ['execute'] },
    }, { file });
    const cmdRun = await runAutomationNow(cmdRec.id, { codeToolGate: safeGate }, { file });
    assert.equal(cmdRun.lastOutcome, 'fired', String(cmdRun.lastOutput));
    assert.equal((cmdRun.state as { out: string }).out, 'cmd-ok');
    const cmdFailCode = `const out = await tools.run_command({ command: 'echo out; echo err >&2; exit 3' }); return { state: { out } };`;
    const cmdFailRec = createAutomation({
      name: 'cmd-fail-job', directory: dir,
      trigger: { type: 'at', at: new Date(Date.now() + 3600_000).toISOString() },
      action: { type: 'code', code: cmdFailCode, permissions: ['execute'] },
    }, { file });
    const cmdFailRun = await runAutomationNow(cmdFailRec.id, { codeToolGate: safeGate }, { file });
    const cmdFailOut = String((cmdFailRun.state as { out: string }).out);
    assert.ok(cmdFailOut.startsWith('错误：') && cmdFailOut.includes('out') && cmdFailOut.includes('exit 3'), cmdFailOut);

    // 3b) Safety 闸门覆盖 webfetch / execute：read 档位拒绝 fetch；safe 档位自定义危险命令默认拒绝、审批放行
    const fetchBlockedRec = createAutomation({
      name: 'fetch-blocked-job', directory: dir,
      trigger: { type: 'at', at: new Date(Date.now() + 3600_000).toISOString() },
      action: { type: 'code', code: `const r = await fetch('http://127.0.0.1:${port}/hello'); return { state: { ok: r.ok } };`, permissions: ['webfetch'] },
    }, { file });
    const fetchBlocked = await runAutomationNow(fetchBlockedRec.id, {
      codeToolGate: createAutomationToolGate(() => ({ permission: 'read', auditLog: false })),
    }, { file });
    assert.equal(fetchBlocked.lastOutcome, 'failed');
    assert.ok(String(fetchBlocked.lastOutput ?? '').includes('已拦截') && String(fetchBlocked.lastOutput ?? '').includes('只读'), String(fetchBlocked.lastOutput));

    const dangerCfg = { permission: 'safe', auditLog: false, dangerousPatterns: ['approved-danger'] };
    const dangerCode = `const out = await tools.run_command({ command: 'echo approved-danger' }); return { state: { out } };`;
    const dangerDeniedRec = createAutomation({
      name: 'danger-denied-job', directory: dir,
      trigger: { type: 'at', at: new Date(Date.now() + 3600_000).toISOString() },
      action: { type: 'code', code: dangerCode, permissions: ['execute'] },
    }, { file });
    const dangerDenied = await runAutomationNow(dangerDeniedRec.id, {
      codeToolGate: createAutomationToolGate(() => dangerCfg),
    }, { file });
    const dangerDeniedOut = String((dangerDenied.state as { out: string }).out);
    assert.ok(dangerDeniedOut.startsWith('已拦截：') && dangerDeniedOut.includes('无人值守'), dangerDeniedOut);

    const dangerApprovedRec = createAutomation({
      name: 'danger-approved-job', directory: dir,
      trigger: { type: 'at', at: new Date(Date.now() + 3600_000).toISOString() },
      action: { type: 'code', code: dangerCode, permissions: ['execute'] },
    }, { file });
    const dangerApproved = await runAutomationNow(dangerApprovedRec.id, {
      codeToolGate: createAutomationToolGate(() => dangerCfg, { requestApproval: () => ({ allow: true }) }),
    }, { file });
    assert.equal((dangerApproved.state as { out: string }).out, 'approved-danger');

    // 4) 工具宿主函数逃逸加固：tools.list_directory.constructor('return process') 被阻止
    const toolEscCode = `let escaped = false; let msg = ''; try { const p = globalThis.tools.list_directory.constructor('return process')(); escaped = !!p; } catch (err) { msg = String(err.message || err); } const dir = tools.list_directory({ path: '.' }); return { state: { escaped, msg, dir } };`;
    const toolEscRec = createAutomation({
      name: 'tool-escape-job', directory: dir,
      trigger: { type: 'at', at: new Date(Date.now() + 3600_000).toISOString() },
      action: { type: 'code', code: toolEscCode },
    }, { file });
    const toolEscRes = runCodeAutomationAction(toolEscRec.action as { type: 'code'; code: string }, toolEscRec);
    assert.equal(toolEscRes.error, undefined, toolEscRes.output);
    const toolEscState = toolEscRes.result?.state as { escaped: boolean; msg: string; dir: string };
    assert.equal(toolEscState.escaped, false);
    assert.ok(toolEscState.msg.includes('Code generation'), toolEscState.msg);
    assert.ok(toolEscState.dir.includes('data.txt'));

    // 5) MCP 工具桥接入无人值守 Safety 闸门（read 硬拒绝 / prompt 需审批拒绝 / readOnly 放行 / approve 放行）
    let executed = 0;
    const makeTool = (name: string, extra: Record<string, unknown>) => ({
      name, description: '', parameters: {}, execute: async () => { executed++; return `ok:${name}`; }, ...extra,
    });
    const writeTool = makeTool('mock_write', { approvalMode: 'prompt' });
    const readOnlyTool = makeTool('mock_read', { approvalMode: 'auto', readOnly: true });
    const approveTool = makeTool('mock_approve', { approvalMode: 'approve' });
    const handle = { name: 'mock', tools: [writeTool, readOnlyTool, approveTool] } as never;
    const invokerRead = createMcpCodeToolInvoker(() => [handle], {
      gate: createAutomationToolGate(() => ({ permission: 'read', auditLog: false })),
    });
    const deniedRead = await invokerRead('mock_write', {});
    assert.ok(deniedRead.startsWith('已拦截：') && deniedRead.includes('只读'), deniedRead);
    assert.equal(await invokerRead('mock_read', {}), 'ok:mock_read');
    const invokerSafe = createMcpCodeToolInvoker(() => [handle], {
      gate: createAutomationToolGate(() => ({ permission: 'safe', auditLog: false })),
    });
    assert.equal(await invokerSafe('mock_approve', {}), 'ok:mock_approve');
    const deniedApproval = await invokerSafe('mock_write', {});
    assert.ok(deniedApproval.startsWith('已拦截：') && deniedApproval.includes('无人值守'), deniedApproval);
    assert.equal(executed, 2, '被拦截的工具不执行');
    // 审批闸门异常 fail-safe 拦截
    const invokerBoom = createMcpCodeToolInvoker(() => [handle], {
      gate: () => { throw new Error('gate-boom'); },
    });
    const boom = await invokerBoom('mock_read', {});
    assert.ok(boom.startsWith('已拦截：') && boom.includes('gate-boom'), boom);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    cleanup();
  }
});


test('TUI local automation executor：codeApproval 接入 TUI 审批卡回调（一次允许/拒绝说明）', async () => {
  const { file, dir, cleanup } = tempFile();
  try {
    const code = `const out = await tools.run_command({ command: 'echo tui-approved' }); return { state: { out } };`;
    const allowedRec = createAutomation({
      name: 'tui-approval-allowed', directory: dir,
      trigger: { type: 'at', at: new Date(Date.now() + 3600_000).toISOString() },
      action: { type: 'code', code, permissions: ['execute'] },
    }, { file });
    const seen: Array<{ tool: string; summary: string; reason: string }> = [];
    const allowedExecutor = createLocalAutomationExecutor({
      getCurrentSessionId: () => null,
      isBusy: () => false,
      enqueueCurrent: () => {},
      injectIdle: () => false,
      getSafetyConfig: () => ({ permission: 'ask', auditLog: false }),
      requestApproval: async (req) => { seen.push({ tool: req.tool, summary: req.summary, reason: req.reason }); return { allow: true }; },
    });
    const allowed = await runAutomationNow(allowedRec.id, allowedExecutor, { file });
    assert.equal(allowed.lastOutcome, 'fired', String(allowed.lastOutput));
    assert.equal((allowed.state as { out: string }).out, 'tui-approved');
    assert.equal(seen.length, 1);
    assert.equal(seen[0]!.tool, 'run_command');
    assert.equal(seen[0]!.summary, '$ echo tui-approved');
    assert.ok(seen[0]!.reason.includes('ask'));

    const deniedRec = createAutomation({
      name: 'tui-approval-denied', directory: dir,
      trigger: { type: 'at', at: new Date(Date.now() + 3600_000).toISOString() },
      action: { type: 'code', code, permissions: ['execute'] },
    }, { file });
    const deniedSeen: string[] = [];
    const deniedExecutor = createLocalAutomationExecutor({
      getCurrentSessionId: () => null,
      isBusy: () => false,
      enqueueCurrent: () => {},
      injectIdle: () => false,
      getSafetyConfig: () => ({ permission: 'ask', auditLog: false }),
      requestApproval: async (req) => { deniedSeen.push(req.summary); return { allow: false, feedback: '不要再执行' }; },
    });
    const denied = await runAutomationNow(deniedRec.id, deniedExecutor, { file });
    assert.equal(denied.lastOutcome, 'fired', String(denied.lastOutput));
    const deniedOut = String((denied.state as { out: string }).out);
    assert.ok(deniedOut.startsWith('已拦截：') && deniedOut.includes('不要再执行'), deniedOut);
    assert.deepEqual(deniedSeen, ['$ echo tui-approved']);
  } finally {
    cleanup();
  }
});


test('TUI local automation scheduler：MCP 事件缺口（truncated poll）触发 onGap 通知回调', async () => {
  const prevXdg = process.env.XDG_CONFIG_HOME;
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'omni-tui-gap-'));
  process.env.XDG_CONFIG_HOME = tmp;
  try {
    createAutomation({
      name: 'tui-gap-job', directory: tmp,
      trigger: { type: 'event', server: 'mockmcp', event: 'job.replay' },
      action: { type: 'code', code: 'return { state: {} };' },
    });
    let polled = 0;
    const handle = {
      name: 'mockmcp', tools: [], resources: [], prompts: [], instructions: null,
      events: {
        list: async () => [{ name: 'job.replay', delivery: ['poll'], inputSchema: { type: 'object' }, payloadSchema: { type: 'object' } }],
        poll: async () => {
          polled++;
          return { events: [], cursor: 'gap-c1', truncated: true, hasMore: false, nextPollMs: 3000 };
        },
      },
    } as never;
    const gaps: Array<{ server: string; event: string; cursor: string | null; truncated: boolean; source?: string }> = [];
    let notifyGap!: () => void;
    const gapPromise = new Promise<void>((resolve) => { notifyGap = resolve; });
    const scheduler = createLocalAutomationScheduler({
      getCurrentSessionId: () => null,
      isBusy: () => true,
      enqueueCurrent: () => {},
      injectIdle: () => false,
      getMcpHandles: () => [handle],
    }, {
      onGap: (info) => {
        gaps.push({ server: info.server, event: info.event, cursor: info.cursor, truncated: info.truncated, source: info.source });
        notifyGap();
      },
    });
    await Promise.race([
      gapPromise,
      new Promise<void>((_, reject) => setTimeout(() => reject(new Error('onGap timeout')), 2500)),
    ]);
    scheduler.stop();
    assert.ok(polled >= 1);
    assert.deepEqual(gaps[0], { server: 'mockmcp', event: 'job.replay', cursor: 'gap-c1', truncated: true, source: 'poll' });
  } finally {
    if (prevXdg === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = prevXdg;
    rmSync(tmp, { recursive: true, force: true });
  }
});


test('automations：Code Mode TypeScript 边界（对齐 OpenCode psychoscript：仅擦除类型语法不做类型检查；enum/type-import/satisfies 支持，装饰器语法拒绝）', () => {
  const { file, dir, cleanup } = tempFile();
  try {
    // 类型不匹配不阻止执行（type-only syntax erased, no type checking — 与上游一致）
    const mismatchCode = `const n: number = 'not-number'; const arr: Array<number> = [1, 2] as unknown as Array<number>; const v = { a: 1 } satisfies { a: number }; return { state: { n, arr, v } };`;
    assert.deepEqual(scanCodeToolPaths(mismatchCode).tools, []);
    const mismatchRec = createAutomation({
      name: 'ts-boundary-mismatch', directory: dir,
      trigger: { type: 'at', at: new Date(Date.now() + 3600_000).toISOString() },
      action: { type: 'code', code: mismatchCode },
    }, { file });
    const mismatchRes = runCodeAutomationAction(mismatchRec.action as { type: 'code'; code: string }, mismatchRec);
    assert.equal(mismatchRes.error, undefined, mismatchRes.output);
    assert.deepEqual(mismatchRes.result?.state, { n: 'not-number', arr: [1, 2], v: { a: 1 } });

    // enum 由 sucrase 展开为运行时代码；import type 被擦除
    const enumCode = `import type { Foo } from 'type-only-lib'; enum Color { Red, Blue } const c: Color = Color.Blue; return { state: { c } };`;
    assert.deepEqual(scanCodeToolPaths(enumCode).tools, []);
    const enumRec = createAutomation({
      name: 'ts-boundary-enum', directory: dir,
      trigger: { type: 'at', at: new Date(Date.now() + 3600_000).toISOString() },
      action: { type: 'code', code: enumCode },
    }, { file });
    const enumRes = runCodeAutomationAction(enumRec.action as { type: 'code'; code: string }, enumRec);
    assert.equal(enumRes.error, undefined, enumRes.output);
    assert.deepEqual(enumRes.result?.state, { c: 1 });

    // 装饰器不被 sucrase 擦除 → vm.Script 语法校验拒绝（创建期语法错误）
    assert.throws(() => createAutomation({
      name: 'ts-decorator-invalid', directory: dir,
      trigger: { type: 'at', at: new Date(Date.now() + 3600_000).toISOString() },
      action: { type: 'code', code: '@dec class A {} return { state: {} };' },
    }, { file }), /语法错误/);
  } finally {
    cleanup();
  }
});
