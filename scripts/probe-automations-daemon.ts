/**
 * Automations 独立守护进程 / 本地 TUI 后台调度 / event 触发 / code action 探针。
 *
 * 覆盖：
 * 1. `omni automations daemon` 独立进程：周期性 shell + code action（state/done/send → 会话 inbox 侧车）
 * 2. `omni automations emit` event trigger：事件匹配、code 读取 input.event.data、lastEventId 幂等
 * 3. `omni automations run --web`：prompt 投递到 Web API /api/sessions/:id/messages
 * 4. 本地 TUI 调度器（createLocalAutomationScheduler/Executor）：空闲注入当前循环、繁忙入待发队列、目标会话 inbox
 */
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createAutomation,
  deleteAutomation,
  getAutomation,
  runAutomationNow,
} from '../src/agent/automations.js';
import { createSession, sessionIdFromPath } from '../src/agent/session.js';
import { createLocalAutomationExecutor, createLocalAutomationScheduler } from '../src/tui/local-automations.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TSK = path.join(ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs');
const TMP = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'omni-auto-probe-')));
const XDG = path.join(TMP, 'xdg');
const PROJECT = path.join(TMP, 'project');
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

async function waitFor(fn: () => boolean | Promise<boolean>, timeoutMs: number, label: string): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await fn()) return;
    if (Date.now() > deadline) throw new Error(`等待超时：${label}`);
    await sleep(30);
  }
}

interface CliRun { child: ChildProcess; out: () => string }
function spawnCli(args: string[], envExtra: Record<string, string> = {}): CliRun {
  const child = spawn(process.execPath, [TSK, path.join(ROOT, 'src', 'index.ts'), ...args], {
    cwd: PROJECT,
    env: { ...process.env, XDG_CONFIG_HOME: XDG, OMNI_LOCAL: '1', OMNI_DEBUG: '', ...envExtra },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  child.stdout?.on('data', (d) => (out += String(d)));
  child.stderr?.on('data', (d) => (out += String(d)));
  return { child, out: () => out };
}
async function waitExit(child: ChildProcess, timeoutMs = 8000): Promise<number | null> {
  return await new Promise((resolve) => {
    let done = false;
    const timer = setTimeout(() => { if (!done) { done = true; child.kill('SIGKILL'); resolve(null); } }, timeoutMs);
    child.once('exit', (code) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(code);
    });
  });
}
async function stopCli(run: CliRun): Promise<number | null> {
  run.child.kill('SIGTERM');
  return waitExit(run.child, 5000);
}
function readInboxText(sessionFile: string): string {
  const file = `${sessionFile}.inbox.jsonl`;
  return existsSync(file) ? readFileSync(file, 'utf8') : '';
}

async function main(): Promise<void> {
  // 环境变量须在调用 session/automations 之前设置（函数内部动态读取 XDG）
  process.env.XDG_CONFIG_HOME = XDG;
  const fs = await import('node:fs');
  fs.mkdirSync(PROJECT, { recursive: true });
  fs.mkdirSync(path.join(XDG, 'omni'), { recursive: true });
  // 5) MCP Events 扩展（events/list·events/poll）在 daemon 中的轮询桥接：写全局配置 mcpServers + 信任项目目录
  fs.writeFileSync(
    path.join(XDG, 'omni', 'omni.json'),
    JSON.stringify({ mcpServers: { mockmcp: { command: process.execPath, args: [path.join(ROOT, 'scripts', 'mock-mcp.mjs')] } } })
  );
  const { addTrustedWorkspace } = await import('../src/safety/trust.js');
  addTrustedWorkspace(PROJECT);
  const sessFile = await createSession({ project: PROJECT, model: 'mock-model' });
  assert.ok(sessFile);
  const sid = sessionIdFromPath(sessFile!);
  const sessFile2 = await createSession({ project: PROJECT, model: 'mock-model' });
  assert.ok(sessFile2);
  const sid2 = sessionIdFromPath(sessFile2!);
  let daemon: CliRun | null = null;
  let webServer: http.Server | null = null;
  try {
    // 1) 独立 daemon：shell + code action 同进程调度
    createAutomation({
      name: 'shell-loop', directory: PROJECT,
      trigger: { type: 'every', every: '80ms' },
      action: { type: 'shell', command: 'printf daemon-shell-ok' },
    });
    createAutomation({
      name: 'code-loop', directory: PROJECT, sessionId: sid,
      trigger: { type: 'every', every: '80ms' },
      action: {
        type: 'code',
        code: [
          "console.log('code-tick');",
          "input.state = { n: ((input.state && input.state.n) || 0) + 1 };",
          "if (input.state.n >= 2) return { state: input.state, done: true, send: { prompt: 'code-prompt-inbox' } };",
          "return { state: input.state };",
        ].join('\n'),
      },
    });
    daemon = spawnCli(['automations', 'daemon', '--interval', '40ms', '--directory', PROJECT]);
    await waitFor(() => {
      const shell = getAutomation('shell-loop');
      const code = getAutomation('code-loop');
      return Boolean(shell && shell.runCount >= 1 && shell.lastOutput === 'daemon-shell-ok'
        && code && code.status === 'done' && code.runCount >= 2);
    }, 15000, 'daemon shell+code automations');
    const codeDone = getAutomation('code-loop')!;
    assert.equal(codeDone.status, 'done');
    assert.deepEqual(codeDone.state, { n: 2 });
    assert.ok(codeDone.lastOutput?.includes('code-tick'));
    assert.ok(codeDone.lastOutput?.includes(`sent: queued to inbox ${sid}`));
    const inbox1 = readInboxText(sessFile!);
    assert.ok(inbox1.includes('code-prompt-inbox') && inbox1.includes('"source":"automation"'));
    assert.ok(daemon.out().includes('Omni automations daemon 已启动'));
    const daemonCode = await stopCli(daemon);
    assert.equal(daemonCode, 0);
    daemon = null;
    assert.equal(existsSync(path.join(XDG, 'omni', 'automations.json.lock')), false);

    // 2) event trigger + code action（CLI emit；事件 id 幂等）
    createAutomation({
      name: 'event-job', directory: PROJECT, sessionId: sid,
      trigger: { type: 'event', server: 'mcp-demo', event: 'ping' },
      action: {
        type: 'code',
        code: [
          "console.log('evt-' + input.event.data.v);",
          "input.state = { last: input.event.data.v };",
          "if (input.event.data.v >= 2) return { state: input.state, done: true, send: { prompt: 'event-prompt-' + input.event.data.v } };",
          "return { state: input.state };",
        ].join('\n'),
      },
    });
    const ev1 = spawnCli(['automations', 'emit', 'mcp-demo', 'ping', '{"v":1}', '--id', 'evt-1']);
    assert.equal(await waitExit(ev1.child), 0, ev1.out());
    let evRec = getAutomation('event-job')!;
    assert.equal(evRec.status, 'active');
    assert.equal(evRec.runCount, 1);
    assert.deepEqual(evRec.state, { last: 1 });
    assert.ok(evRec.lastOutput?.includes('evt-1'));
    const evDup = spawnCli(['automations', 'emit', 'mcp-demo', 'ping', '{"v":1}', '--id', 'evt-1']);
    assert.equal(await waitExit(evDup.child), 0, evDup.out());
    assert.equal(getAutomation('event-job')!.runCount, 1);
    const ev2 = spawnCli(['automations', 'emit', 'mcp-demo', 'ping', '{"v":2}', '--id', 'evt-2']);
    assert.equal(await waitExit(ev2.child), 0, ev2.out());
    evRec = getAutomation('event-job')!;
    assert.equal(evRec.status, 'done');
    assert.equal(evRec.runCount, 2);
    assert.deepEqual(evRec.state, { last: 2 });
    assert.ok(evRec.lastOutput?.includes('evt-2') && evRec.lastOutput.includes('sent:'));
    const inbox2 = readInboxText(sessFile!);
    assert.ok(inbox2.includes('event-prompt-2'));

    // 3) prompt action 通过 --web 投递到 Web API
    const requests: { url: string; body: string }[] = [];
    webServer = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        requests.push({ url: req.url || '', body });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
      });
    });
    await new Promise<void>((resolve) => webServer!.listen(0, '127.0.0.1', resolve));
    const webPort = (webServer.address() as { port: number }).port;
    createAutomation({
      name: 'prompt-web', directory: PROJECT, sessionId: sid,
      trigger: { type: 'every', every: '1 hour' },
      action: { type: 'prompt', prompt: 'prompt-web-text' },
    });
    const runWeb = spawnCli(['automations', 'run', 'prompt-web', '--web', `http://127.0.0.1:${webPort}`]);
    assert.equal(await waitExit(runWeb.child), 0, runWeb.out());
    assert.ok(runWeb.out().includes('sent to') || runWeb.out().includes('fired'), runWeb.out());
    assert.ok(requests.some((r) => r.url === `/api/sessions/${sid}/messages` && JSON.parse(r.body || '{}').text === 'prompt-web-text'));
    assert.ok(getAutomation('prompt-web')!.lastOutput?.includes(`sent to ${sid}`));
    await new Promise<void>((resolve) => webServer!.close(() => resolve()));
    webServer = null;

    // 4) 本地 TUI 后台调度器：空闲注入当前循环 / busy 时入待发队列 / 其它会话写 inbox 侧车
    const localFile = path.join(TMP, 'local-automations.json');
    const localRec = createAutomation({
      name: 'local-prompt', directory: PROJECT, sessionId: sid,
      trigger: { type: 'every', every: '60ms' },
      action: { type: 'prompt', prompt: 'local-tui-prompt' },
    }, { file: localFile });
    let busy = false;
    const injected: string[] = [];
    const enqueued: string[] = [];
    const localScheduler = createLocalAutomationScheduler({
      getCurrentSessionId: () => sid,
      isBusy: () => busy,
      enqueueCurrent: (text) => { enqueued.push(text); },
      injectIdle: (text) => { if (busy) return false; injected.push(text); return true; },
    }, { file: localFile, intervalMs: 20 });
    await waitFor(() => injected.includes('local-tui-prompt'), 5000, 'local scheduler inject idle');
    busy = true;
    await waitFor(() => enqueued.includes('local-tui-prompt'), 5000, 'local scheduler enqueue busy');
    localScheduler.stop();
    assert.ok(getAutomation(localRec.id, { file: localFile })!.runCount >= 2);

    const localOtherFile = path.join(TMP, 'local-other.json');
    const otherRec = createAutomation({
      name: 'local-other', directory: PROJECT, sessionId: sid2,
      trigger: { type: 'every', every: '1 hour' },
      action: { type: 'prompt', prompt: 'other-session-prompt' },
    }, { file: localOtherFile });
    const localExecutor = createLocalAutomationExecutor({
      getCurrentSessionId: () => sid,
      isBusy: () => false,
      enqueueCurrent: () => { throw new Error('should not enqueue current'); },
      injectIdle: () => false,
    });
    const otherRun = await runAutomationNow(otherRec.id, localExecutor, { file: localOtherFile });
    assert.equal(otherRun.lastOutcome, 'fired');
    assert.ok(otherRun.lastOutput?.includes(`queued to session ${sid2}`));
    assert.ok(readInboxText(sessFile2!).includes('other-session-prompt'));

    // 5) MCP Events（SEP-3415）扩展：daemon --once 连接 mock-mcp（events/list + events/poll）自动触发 event automation
    createAutomation({
      name: 'mcp-poll', directory: PROJECT,
      trigger: { type: 'event', server: 'mockmcp', event: 'job.polled' },
      action: {
        type: 'code',
        code: "console.log('poll:' + input.event.data.status); return { state: { status: input.event.data.status }, done: true };",
      },
    });
    // MCP 工具桥：daemon --once 连接 mock-mcp 后，code action 通过 tools.mockmcp_ping 调用宿主 MCP 工具（TS + async/await）
    createAutomation({
      name: 'mcp-tool-code', directory: PROJECT,
      trigger: { type: 'event', server: 'mockmcp', event: 'job.polled' },
      action: {
        type: 'code',
        code: "const pong: string = await tools.mockmcp_ping({}); console.log('tool:' + pong); return { state: { pong }, done: true };",
      },
    }, { allowedMcpTools: ['mockmcp_ping'] });
    createAutomation({
      name: 'mcp-gap', directory: PROJECT,
      trigger: { type: 'event', server: 'mockmcp', event: 'job.replay' },
      action: { type: 'code', code: "console.log('gap:' + input.event.data.seq); return { state: { seq: input.event.data.seq } };", done: true },
    });
    const mcpDaemon = spawnCli(['automations', 'daemon', '--once', '--directory', PROJECT]);
    const mcpDaemonCode = await waitExit(mcpDaemon.child, 12000);
    const mcpRec = getAutomation('mcp-poll')!;
    assert.equal(mcpDaemonCode, 0, mcpDaemon.out());
    assert.equal(mcpRec.status, 'done', JSON.stringify(mcpRec));
    assert.deepEqual(mcpRec.state, { status: 'done' });
    assert.ok(mcpRec.lastOutput?.includes('poll:done'), mcpRec.lastOutput);
    assert.ok(mcpDaemon.out().includes('mcp-poll') || mcpDaemon.out().includes('poll:done'), mcpDaemon.out());
    const toolCodeRec = getAutomation('mcp-tool-code')!;
    assert.equal(toolCodeRec.status, 'done', JSON.stringify(toolCodeRec));
    assert.deepEqual(toolCodeRec.state, { pong: 'mcp-pong' });
    assert.ok(toolCodeRec.lastOutput?.includes('tool:mcp-pong'), toolCodeRec.lastOutput);
    const gapRec = getAutomation('mcp-gap')!;
    assert.equal(gapRec.runCount, 2, JSON.stringify(gapRec));
    assert.ok(mcpDaemon.out().includes('事件流出现缺口：mockmcp/job.replay'), mcpDaemon.out());

    // 6) MCP Events push：daemon 前台长连接 events/stream 订阅 → event automation 自动触发
    createAutomation({
      name: 'mcp-push', directory: PROJECT,
      trigger: { type: 'event', server: 'mockmcp', event: 'job.push' },
      action: {
        type: 'code',
        code: "console.log('push:' + input.event.data.status); return { state: { status: input.event.data.status }, done: true };",
      },
    });
    const pushDaemon = spawnCli(['automations', 'daemon', '--interval', '100', '--directory', PROJECT]);
    try {
      await waitFor(() => getAutomation('mcp-push')?.status === 'done', 10000, 'daemon MCP push events/stream');
    } finally {
      pushDaemon.child.kill('SIGTERM');
      await waitExit(pushDaemon.child, 5000);
    }
    const pushRec = getAutomation('mcp-push')!;
    assert.equal(pushRec.status, 'done', JSON.stringify(pushRec));
    assert.deepEqual(pushRec.state, { status: 'pushed' });
    assert.ok(pushRec.lastOutput?.includes('push:pushed'), pushRec.lastOutput);
    const pushStateFile = path.join(XDG, 'omni', 'automations.json.mcp-events.json');
    assert.ok(existsSync(pushStateFile) && readFileSync(pushStateFile, 'utf8').includes('c1'), 'cursor persisted');

    // cleanup 自动化文件条目
    for (const ref of ['shell-loop', 'code-loop', 'event-job', 'prompt-web', 'mcp-poll', 'mcp-tool-code', 'mcp-gap', 'mcp-push']) deleteAutomation(ref);
    console.log('Automations daemon/local-TUI/event/code probe: shell+code daemon, event emit idempotency, --web prompt delivery, local inject/enqueue/inbox, MCP events poll+push passed');
  } finally {
    if (daemon) { try { daemon.child.kill('SIGKILL'); } catch { /* ignore */ } }
    if (webServer) { try { await new Promise<void>((resolve) => webServer!.close(() => resolve())); } catch { /* ignore */ } }
    rmSync(TMP, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
