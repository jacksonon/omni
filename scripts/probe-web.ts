/**
 * Web 服务 e2e 探针：`npm run probe:web`
 *
 * 无真实 API 依赖：启动本地 mock（scripts/mock-server.mjs）+ 真实 `omni web` 服务
 * （tsx 加载 CLI 入口），经 REST+SSE 全链路验证：
 *
 *   A. 服务启动 & 静态页面 & status/sessions 接口
 *   B. 正常对话流：send → thinking.* → tool.start/result → answer.* → usage → run.end
 *   C. 审批卡片：/api/settings permission=ask → send → approval.request → 批准 → 继续 → 完成
 *   D. 提问卡片：mock 切 ask 模式 → send → ask.request → 提交选项 → 继续 → 完成
 *   E. 取消：send → tool.start → cancel → run.end aborted
 *   F. 模型切换：/api/settings model=mock-model → status.model 更新 + 回答带 [模型 mock-model]
 *   G. 会话列表/历史：会话显示消息数 + 历史可回读（user + assistant 文本）
 *
 * 失败以非零退出码结束（供 CI/本地快速回归）。
 */
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readZip, writeZip } from '../src/web/archive.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TSK = path.join(ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs');
const MOCK_PORT = 49000 + Math.floor(Math.random() * 900);
const WEB_PORT = MOCK_PORT + 100;
const BASE = `http://127.0.0.1:${WEB_PORT}`;
const XDG = mkdtempSync(path.join(os.tmpdir(), 'omni-web-probe-'));

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

async function waitFor(fn: () => Promise<boolean>, timeoutMs = 15000, msg = 'timeout'): Promise<void> {
  const t0 = Date.now();
  for (;;) {
    if (await fn().catch(() => false)) return;
    if (Date.now() - t0 > timeoutMs) throw new Error(`waitFor: ${msg}`);
    await sleep(200);
  }
}

async function post(port: number, p: string, body?: unknown): Promise<{ status: number; json: any }> {
  const r = await fetch(`http://127.0.0.1:${port}${p}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: r.status, json: await r.json().catch(() => ({})) };
}

/* ---------------- SSE 事件采集 ---------------- */
interface SseReader {
  events: { type: string; data: any }[];
  done: boolean;
  abort: () => void;
}

function openSse(sessionId: string, filterTypes?: string[]): SseReader {
  const reader: SseReader = { events: [], done: false, abort: () => {} };
  const ac = new AbortController();
  reader.abort = () => ac.abort();
  void (async () => {
    const resp = await fetch(`${BASE}/api/events`, { signal: ac.signal });
    if (!resp.body) return;
    const dec = new TextDecoder();
    let pending = '';
    for await (const chunk of resp.body as any) {
      pending += dec.decode(chunk, { stream: true });
      let idx = pending.indexOf('\n\n');
      while (idx >= 0) {
        const frame = pending.slice(0, idx);
        pending = pending.slice(idx + 2);
        const type = /^event: (.+)$/m.exec(frame)?.[1] ?? '';
        const dataLine = /^data: (.+)$/m.exec(frame)?.[1] ?? '';
        if (type && dataLine) {
          try {
            const data = JSON.parse(dataLine);
            if (!sessionId || !data.sessionId || data.sessionId === sessionId) {
              if (!filterTypes || filterTypes.includes(type)) reader.events.push({ type, data });
            }
          } catch {
            /* ignore malformed frame */
          }
        }
        idx = pending.indexOf('\n\n');
      }
    }
    reader.done = true;
  })().catch(() => {
    reader.done = true;
  });
  return reader;
}

function ofType(reader: SseReader, type: string): any[] {
  return reader.events.filter((e) => e.type === type).map((e) => e.data);
}

let failCount = 0;
function check(name: string, cond: boolean, extra = ''): void {
  if (cond) {
    console.log(`  ✓ ${name}`);
  } else {
    failCount++;
    console.error(`  ✗ ${name}${extra ? ` — ${extra}` : ''}`);
  }
}

/* ---------------- 进程管理 ---------------- */
function startProcess(cmd: string, args: string[], env: Record<string, string>): ChildProcess {
  // detached 建独立进程组：tsx CLI 会再派生 node 子进程，直接 kill CLI 会留下孤儿 web 服务；
  // 退出时 killTree 以负 PID 杀掉整组（Windows 回退 child.kill）。
  const child = spawn(cmd, args, { env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'], detached: process.platform !== 'win32' });
  let out = '';
  child.stdout!.on('data', (d) => (out += d));
  child.stderr!.on('data', (d) => (out += d));
  (child as any).__log = () => out;
  return child;
}

/** 杀掉 detached 进程组（含 tsx 派生的真实 node 子进程），避免探针退出后残留监听端口 */
function killTree(child: ChildProcess | null | undefined): void {
  if (!child?.pid) return;
  try {
    if (process.platform !== 'win32') process.kill(-child.pid, 'SIGKILL');
    else child.kill('SIGKILL');
  } catch {
    try { child.kill('SIGKILL'); } catch { /* 已退出 */ }
  }
}

async function main(): Promise<void> {
  // 工作区信任（第九节）：把测试工作目录加入临时 XDG 信任清单——
  // 否则 web 判定未信任 → 只读降级，run_command 被拒（真实使用中开发者先交互批准信任）
  process.env.XDG_CONFIG_HOME = XDG;
  const { addTrustedWorkspace } = await import(path.join(ROOT, 'src', 'safety', 'trust.js'));
  addTrustedWorkspace(ROOT);
  // 隔离 Web 配置持久化（主题等写入临时 OMNI_CONFIG，避免污染仓库项目级 omni.json）+ 自定义主题目录
  const probeConfigFile = path.join(XDG, 'omni', 'probe-omni.json');
  mkdirSync(path.dirname(probeConfigFile), { recursive: true });
  // 预置 DeepSeek Anthropic 兼容扩展模式端点（protocol=anthropic）：R 段切换到该模型验证
  // 真实 /anthropic/v1/messages SSE 服务端工具流（server_tool_use → Web 时间线）与 read_link 历史回传。
  writeFileSync(
    probeConfigFile,
    JSON.stringify(
      {
        providers: {
          'deepseek-anthropic': {
            baseURL: `http://127.0.0.1:${MOCK_PORT}`,
            apiKey: 'sk-mock',
            models: {
              'deepseek-v4-pro': { protocol: 'anthropic' },
              // fallback 回退测试用主模型（mock 503 → 由 mock-server failModel 模拟不可用）
              'mock-primary-fail': {},
            },
          },
        },
        fallbackModels: ['deepseek-v4-pro'],
        // MCP event 自动订阅（O4）：mock-mcp 在 ping 工具调用后推送 notifications/message
        mcpServers: {
          mockmcp: { command: process.execPath, args: [path.join(ROOT, 'scripts', 'mock-mcp.mjs')] },
        },
      },
      null,
      2
    ) + '\n'
  );
  // 自定义命令（OpenCode ConfigCommand / Codex reusable prompts 对等）：放入隔离全局命令目录
  mkdirSync(path.join(XDG, 'omni', 'commands'), { recursive: true });
  writeFileSync(path.join(XDG, 'omni', 'commands', 'greet.md'), '---\ndescription: Probe greet\n---\nGREET $ARGUMENTS\n');
  writeFileSync(path.join(XDG, 'omni', 'commands', 'out.md'), '!`printf probe-out`\n');
  mkdirSync(path.join(XDG, 'omni', 'themes'), { recursive: true });
  writeFileSync(path.join(XDG, 'omni', 'themes', 'probe-theme.json'), JSON.stringify({
    name: 'Probe Theme',
    dark: { bg: '#0a0b0c', panel: '#16181c', text: '#f0f2f5', primary: '#66ccff' },
    light: { bg: '#f7f8fa', panel: '#e8ebf0', text: '#111418', primary: '#2255cc' },
  }));
  const mock = startProcess(
    process.execPath,
    [path.join(ROOT, 'scripts', 'mock-server.mjs')],
    { PORT: String(MOCK_PORT) }
  );
  let web: ChildProcess | null = null;
  let sse: SseReader | null = null;
  try {
    // 等 mock 就绪
    await waitFor(async () => {
      const r = await fetch(`http://127.0.0.1:${MOCK_PORT}/__mock/config`, { method: 'POST', body: '{}' });
      return r.status === 200;
    }, 10000, 'mock server 启动');

    // 启动 web 服务（真实 CLI 入口）
    web = startProcess(
      process.execPath,
      [TSK, path.join(ROOT, 'src', 'index.ts'), 'web', '--local', '--no-open', '--port', String(WEB_PORT)],
      {
        XDG_CONFIG_HOME: XDG,
        OMNI_CONFIG: probeConfigFile,
        OMNI_BASE_URL: `http://127.0.0.1:${MOCK_PORT}/v1`,
        OMNI_API_KEY: 'sk-mock',
        OMNI_MODEL: 'mock-model',
      }
    );

    // 等 web 就绪
    await waitFor(async () => {
      const r = await fetch(`${BASE}/api/status`);
      return r.status === 200;
    }, 20000, 'web server 启动');

    /* A. 静态页面 + status */
    const home = await fetch(`${BASE}/`);
    check('A1 静态页面 index.html 可访问', home.status === 200 && (await home.text()).includes('omni'), 'status=' + home.status);
    const css = await fetch(`${BASE}/style.css`);
    check('A2 style.css 可访问', css.status === 200 && (await css.text()).includes('tool-card'), 'status=' + css.status);
    const js = await fetch(`${BASE}/app.js`);
    check('A3 app.js 可访问', js.status === 200 && (await js.text()).includes('EventSource'), 'status=' + js.status);
    const vendor = await fetch(`${BASE}/vendor.js`);
    const vendorTxt = vendor.status === 200 ? await vendor.text() : '';
    check('A6 vendor.js 可访问（markstream 打包）', vendor.status === 200 && vendorTxt.includes('__markstream'), 'status=' + vendor.status);
    const rdr = await fetch(`${BASE}/markdown-renderer.js`);
    const rdrTxt = rdr.status === 200 ? await rdr.text() : '';
    check('A7 markdown-renderer.js 可访问（OmniMarkdown 接口）', rdr.status === 200 && rdrTxt.includes('OmniMarkdown'), 'status=' + rdr.status);
    const home2 = await fetch(`${BASE}/`);
    const home2Txt = await home2.text();
    // 相对路径（Broker /w/<workspace>/ 前缀）与旧的绝对路径都要能识别。
    const scriptIndex = (file: string): number => home2Txt.search(new RegExp(`<script[^>]+src=["'][^"']*${file.replace(/\./g, '\\.')}["']`));
    const vendorAt = scriptIndex('vendor.js');
    const rendererAt = scriptIndex('markdown-renderer.js');
    const appAt = scriptIndex('app.js');
    check('A8 index.html 按序加载 vendor → renderer → app', vendorAt >= 0 && vendorAt < rendererAt && rendererAt < appAt, `vendor=${vendorAt} renderer=${rendererAt} app=${appAt}`);
    const st = await (await fetch(`${BASE}/api/status`)).json();
    check('A4 status：模型/权限/工具', !!st.model && !!st.tools?.length && st.permission === 'safe', JSON.stringify(st).slice(0, 120));
    const sessions0 = await (await fetch(`${BASE}/api/sessions`)).json();
    check('A5 初始会话列表为空', Array.isArray(sessions0), JSON.stringify(sessions0).slice(0, 80));

    // 打开 SSE（不限定会话：接受所有广播）
    sse = openSse('');

    /* B. 正常对话流 */
    const bSession = await post(WEB_PORT, '/api/sessions', {});
    check('B1 创建会话', bSession.status === 201 && !!bSession.json.id, JSON.stringify(bSession.json));
    const bSid: string = bSession.json.id;

    const send1 = await post(WEB_PORT, `/api/sessions/${bSid}/messages`, { text: '你好，请验证 web 链路' });
    check('B2 发送消息 202', send1.status === 202, 'status=' + send1.status);

    await waitFor(() => Promise.resolve(ofType(sse, 'run.end').some((e) => e.sessionId === bSid)), 25000, 'B 轮结束');

    check('B3 收到 user.message', ofType(sse, 'user.message').some((e) => e.sessionId === bSid && e.text === '你好，请验证 web 链路'));
    check('B4 思考事件（start/chunk/end）', ofType(sse, 'thinking.start').length > 0 && ofType(sse, 'thinking.chunk').length > 0 && ofType(sse, 'thinking.end').length > 0);
    const toolStarts = ofType(sse, 'tool.start').filter((e) => e.sessionId === bSid);
    check('B5 工具调用（$ echo mock-ok）', toolStarts.length >= 1 && toolStarts[0].argsPreview.includes('echo mock-ok'), JSON.stringify(toolStarts[0]));
    const toolResults = ofType(sse, 'tool.result').filter((e) => e.sessionId === bSid);
    check('B6 工具结果成功', toolResults.length >= 1 && toolResults[0].ok === true, JSON.stringify(toolResults[0]).slice(0, 120));
    const answer = ofType(sse, 'answer.chunk').filter((e) => e.sessionId === bSid).map((e) => e.text).join('');
    check('B7 流式回答含完成文案', answer.includes('任务完成'), answer.slice(0, 80));
    const usage = ofType(sse, 'usage').filter((e) => e.sessionId === bSid).pop();
    check('B8 token 用量', !!usage && usage.prompt > 0 && usage.completion > 0);
    const runEnds = ofType(sse, 'run.end').filter((e) => e.sessionId === bSid);
    check('B9 run.end 完成', runEnds.length >= 1 && runEnds[runEnds.length - 1].reason === 'completed', JSON.stringify(runEnds));

    // 会话历史回读
    const hist1 = await (await fetch(`${BASE}/api/sessions/${bSid}/messages`)).json();
    check('B10 历史消息（user+assistant）', Array.isArray(hist1.messages) && hist1.messages.filter((m: any) => m.role === 'user').length >= 1 && hist1.messages.some((m: any) => m.role === 'assistant' && typeof m.content === 'string' && (m.content as string).includes('任务完成')));

    /* C. 审批卡片（permission=ask → 全部工具询问） */
    const setAsk = await post(WEB_PORT, '/api/settings', { permission: 'ask' });
    check('C1 设置权限 ask', setAsk.status === 200 && setAsk.json.permission === 'ask');
    const cSession = await post(WEB_PORT, '/api/sessions', {});
    const cSid: string = cSession.json.id;
    await post(WEB_PORT, `/api/sessions/${cSid}/messages`, { text: '执行一个命令' });
    await waitFor(() => Promise.resolve(ofType(sse, 'approval.request').some((e) => e.sessionId === cSid)), 25000, 'C 审批请求');
    const apReq = ofType(sse, 'approval.request').filter((e) => e.sessionId === cSid)[0];
    check('C2 审批卡片内容（命令摘要）', apReq.summary.includes('echo mock-ok'), JSON.stringify(apReq).slice(0, 140));
    const approve = await post(WEB_PORT, `/api/sessions/${cSid}/approval`, { approvalId: apReq.approvalId, allow: true });
    check('C3 批准请求', approve.status === 200);
    await waitFor(() => Promise.resolve(ofType(sse, 'run.end').filter((e) => e.sessionId === cSid).length >= 1), 25000, 'C 轮结束');
    const cAnswer = ofType(sse, 'answer.chunk').filter((e) => e.sessionId === cSid).map((e) => e.text).join('');
    check('C4 批准后继续完成', ofType(sse, 'approval.resolved').some((e) => e.sessionId === cSid && e.allow === true) && cAnswer.includes('任务完成'), cAnswer.slice(0, 80));

    /* D. 提问卡片（mock 切 ask 模式） */
    await post(MOCK_PORT, '/__mock/config', { ask: true });
    // 恢复 safe 权限（C 段设成了 ask——ask 档位下 ask_user 工具本身也要先过审批，
    // 凑不到 ask.request；safe 档位下 ask_user 非危险操作直接放行）
    await post(WEB_PORT, '/api/settings', { permission: 'safe' });
    const dSession = await post(WEB_PORT, '/api/sessions', {});
    const dSid: string = dSession.json.id;
    await post(WEB_PORT, `/api/sessions/${dSid}/messages`, { text: '我需要你的建议' });
    await waitFor(() => Promise.resolve(ofType(sse, 'ask.request').some((e) => e.sessionId === dSid)), 25000, 'D 提问请求');
    const askReq = ofType(sse, 'ask.request').filter((e) => e.sessionId === dSid)[0];
    check('D1 提问卡片（问题+选项）', askReq.question.includes('接下来怎么做') && Array.isArray(askReq.options) && askReq.options.length === 3, JSON.stringify(askReq).slice(0, 120));
    const askPost = await post(WEB_PORT, `/api/sessions/${dSid}/ask`, { askId: askReq.askId, choices: [askReq.options[1]] });
    check('D2 提交选项', askPost.status === 200);
    await waitFor(() => Promise.resolve(ofType(sse, 'run.end').filter((e) => e.sessionId === dSid).length >= 1), 25000, 'D 轮结束');
    const dAnswer = ofType(sse, 'answer.chunk').filter((e) => e.sessionId === dSid).map((e) => e.text).join('');
    check('D3 提问后继续完成（用户选择为选项二）', dAnswer.includes('任务完成') && ofType(sse, 'ask.resolved').some((e) => e.sessionId === dSid && Array.isArray(e.choices) && e.choices[0] === '先总结'));

    // 恢复默认 mock 行为
    await post(MOCK_PORT, '/__mock/config', { ask: false });

    /* E. 取消运行（mock 慢速工具分支：工具调用前停顿 2s，确保取消发生在运行中） */
    await post(MOCK_PORT, '/__mock/config', { slow: true });
    const eSession = await post(WEB_PORT, '/api/sessions', {});
    const eSid: string = eSession.json.id;
    await post(WEB_PORT, `/api/sessions/${eSid}/messages`, { text: '执行并取消' });
    // 收到 thinking.start 说明流式已开始且工具调用前有 2s 停顿——在此窗口内取消
    await waitFor(() => Promise.resolve(ofType(sse, 'thinking.start').some((e) => e.sessionId === eSid)), 25000, 'E 思考开始');
    const cancel = await post(WEB_PORT, `/api/sessions/${eSid}/cancel`, {});
    check('E1 取消请求', cancel.status === 200);
    await waitFor(() => Promise.resolve(ofType(sse, 'run.end').filter((e) => e.sessionId === eSid).length >= 1), 25000, 'E 轮结束');
    const eRunEnds = ofType(sse, 'run.end').filter((e) => e.sessionId === eSid);
    check('E2 取消后 aborted', eRunEnds[eRunEnds.length - 1].reason === 'aborted', JSON.stringify(eRunEnds));
    await post(MOCK_PORT, '/__mock/config', { slow: false });

    /* F. 模型切换 */
    const setModel = await post(WEB_PORT, '/api/settings', { model: 'mock-model' });
    check('F1 切换模型 mock-model', setModel.status === 200 && setModel.json.model === 'mock-model');
    const fSession = await post(WEB_PORT, '/api/sessions', {});
    const fSid: string = fSession.json.id;
    await post(WEB_PORT, `/api/sessions/${fSid}/messages`, { text: '验证模型切换' });
    await waitFor(() => Promise.resolve(ofType(sse, 'run.end').filter((e) => e.sessionId === fSid).length >= 1), 25000, 'F 轮结束');
    const fAnswer = ofType(sse, 'answer.chunk').filter((e) => e.sessionId === fSid).map((e) => e.text).join('');
    check('F2 回答带 [模型 mock-model]', fAnswer.includes('[模型 mock-model]'), fAnswer.slice(-80));

    /* F3. /btw 旁问（只读工具循环 + 答案不进历史 / --keep 留在上下文） */
    const btw = await post(WEB_PORT, '/api/command', { command: '/btw README.md 是什么文件', sessionId: fSid });
    const btwLines: string[] = btw.json.lines ?? [];
    check('F3 /btw 返回旁问答案', btw.status === 200 && btwLines.some((l) => l.includes('旁问回答（mock）')), JSON.stringify(btwLines).slice(0, 160));
    check('F4 /btw 只读工具执行 + 不进历史提示', btwLines.some((l) => l.includes('read_file')) && btwLines.some((l) => l.includes('未进入对话历史')), JSON.stringify(btwLines).slice(0, 200));
    const histF = await (await fetch(`${BASE}/api/sessions/${fSid}/messages`)).json();
    check('F5 旁问答案未写入会话历史', !JSON.stringify(histF.messages).includes('旁问回答'), '');
    const btwKeep = await post(WEB_PORT, '/api/command', { command: '/btw --keep 这个仓库是什么', sessionId: fSid });
    check('F6 /btw --keep 留在上下文', btwKeep.status === 200 && (btwKeep.json.lines ?? []).some((l) => l.includes('已留在对话上下文')), JSON.stringify(btwKeep.json.lines).slice(0, 160));
    const btwUsage = await post(WEB_PORT, '/api/command', { command: '/btw', sessionId: fSid });
    check('F7 /btw 无参数用法提示', btwUsage.status === 200 && (btwUsage.json.lines ?? []).some((l) => l.includes('用法：/btw')), JSON.stringify(btwUsage.json.lines).slice(0, 120));

    /* F8. /recap 只读摘要（不改历史；无内容/生成失败清晰提示） */
    const histBeforeRecap = await (await fetch(`${BASE}/api/sessions/${fSid}/messages`)).json();
    const recap = await post(WEB_PORT, '/api/command', { command: '/recap', sessionId: fSid });
    const recapLines: string[] = recap.json.lines ?? [];
    check('F8 /recap 返回摘要', recap.status === 200 && recapLines.some((l) => l.includes('摘要')), JSON.stringify(recapLines).slice(0, 160));
    const histAfterRecap = await (await fetch(`${BASE}/api/sessions/${fSid}/messages`)).json();
    check('F9 /recap 不改会话历史', JSON.stringify(histAfterRecap.messages) === JSON.stringify(histBeforeRecap.messages), `${(histBeforeRecap.messages ?? []).length} → ${(histAfterRecap.messages ?? []).length}`);
    const emptyRecapSession = await post(WEB_PORT, '/api/sessions', {});
    const emptyRecap = await post(WEB_PORT, '/api/command', { command: '/recap', sessionId: emptyRecapSession.json.id });
    check('F10 /recap 无内容提示清晰', emptyRecap.status === 200 && (emptyRecap.json.lines ?? []).some((l) => l.includes('没有可总结')), JSON.stringify(emptyRecap.json.lines).slice(0, 120));
    await post(MOCK_PORT, '/__mock/config', { status500: true });
    const failedRecap = await post(WEB_PORT, '/api/command', { command: '/recap', sessionId: fSid });
    await post(MOCK_PORT, '/__mock/config', { status500: false });
    check('F11 /recap 生成失败提示清晰', failedRecap.status === 200 && (failedRecap.json.lines ?? []).some((l) => l.includes('生成对话摘要失败')), JSON.stringify(failedRecap.json.lines).slice(0, 120));

    /* F12-F17. DeepSeek chat-demo 源码对等：webSearch 开关 -> 工具过滤；消息编辑/重新生成截断 */
    const stFind = await (await fetch(`${BASE}/api/status`)).json();
    check('F12 status 默认 webSearch=true', stFind.webSearch === true, String(stFind.webSearch));
    const dsSession = await post(WEB_PORT, '/api/sessions', {});
    const dsSid: string = dsSession.json.id;
    const noSearchSet = await post(WEB_PORT, '/api/settings', { webSearch: false });
    check('F13 POST webSearch=false 回读 status.webSearch=false', noSearchSet.status === 200 && noSearchSet.json.webSearch === false, JSON.stringify(noSearchSet.json).slice(0, 120));
    const endsBeforeNoSearch = ofType(sse, 'run.end').filter((e) => e.sessionId === dsSid).length;
    await post(WEB_PORT, `/api/sessions/${dsSid}/messages`, { text: '智能搜索关闭检查' });
    await waitFor(() => Promise.resolve(ofType(sse, 'run.end').filter((e) => e.sessionId === dsSid).length > endsBeforeNoSearch), 20000, 'F14 关闭搜索轮结束');
    const headersNoSearch = ofType(sse, 'trajectory')
      .filter((e) => e.sessionId === dsSid && e.event?.k === 'request/header')
      .map((e) => e.event.tools as string[]);
    check('F14 webSearch=false 时请求 tools 不含 web_search', headersNoSearch.length > 0 && headersNoSearch.every((tools) => !tools.includes('web_search')), JSON.stringify(headersNoSearch[0] ?? []));
    await post(WEB_PORT, '/api/settings', { webSearch: true });
    const endsBeforeSearch = ofType(sse, 'run.end').filter((e) => e.sessionId === dsSid).length;
    await post(WEB_PORT, `/api/sessions/${dsSid}/messages`, { text: '智能搜索开启检查' });
    await waitFor(() => Promise.resolve(ofType(sse, 'run.end').filter((e) => e.sessionId === dsSid).length > endsBeforeSearch), 20000, 'F15 开启搜索轮结束');
    const headersWithSearch = ofType(sse, 'trajectory')
      .filter((e) => e.sessionId === dsSid && e.event?.k === 'request/header')
      .map((e) => e.event.tools as string[]);
    check('F15 webSearch=true 时请求 tools 含 web_search', headersWithSearch.some((tools) => tools.includes('web_search')), JSON.stringify(headersWithSearch[headersWithSearch.length - 1] ?? []));

    // 编辑第一条用户消息：写入新文本并从该条截断旧回答，再跑一轮
    const histBeforeEdit = await (await fetch(`${BASE}/api/sessions/${dsSid}/messages`)).json();
    const userIdx = histBeforeEdit.messages.findIndex((m: any) => m.role === 'user');
    const endsBeforeEdit = ofType(sse, 'run.end').filter((e) => e.sessionId === dsSid).length;
    const editSend = await post(WEB_PORT, `/api/sessions/${dsSid}/messages`, { text: '编辑后的第一个问题', editIndex: userIdx });
    await waitFor(() => Promise.resolve(ofType(sse, 'run.end').filter((e) => e.sessionId === dsSid).length > endsBeforeEdit), 20000, 'F16 编辑轮结束');
    const histAfterEdit = await (await fetch(`${BASE}/api/sessions/${dsSid}/messages`)).json();
    const userMsgsAfterEdit = histAfterEdit.messages.filter((m: any) => m.role === 'user');
    check('F16 editIndex 替换用户消息并截断旧对话（旧内容消失、只有一条用户消息）', editSend.status === 202 && userMsgsAfterEdit.length === 1 && userMsgsAfterEdit[0].content === '编辑后的第一个问题' && !JSON.stringify(histAfterEdit.messages).includes('智能搜索关闭检查'), JSON.stringify(userMsgsAfterEdit.map((m: any) => m.content)).slice(0, 120));

    // 重新生成第一条助手回答：保留用户消息，截断旧回答，重跑后消息数不增长
    const assistantIdx = histAfterEdit.messages.findIndex((m: any) => m.role === 'assistant');
    const endsBeforeRegen = ofType(sse, 'run.end').filter((e) => e.sessionId === dsSid).length;
    const regenSend = await post(WEB_PORT, `/api/sessions/${dsSid}/messages`, { regenerate: assistantIdx });
    await waitFor(() => Promise.resolve(ofType(sse, 'run.end').filter((e) => e.sessionId === dsSid).length > endsBeforeRegen), 20000, 'F17 重新生成轮结束');
    const histAfterRegen = await (await fetch(`${BASE}/api/sessions/${dsSid}/messages`)).json();
    const userMsgsAfterRegen = histAfterRegen.messages.filter((m: any) => m.role === 'user');
    check('F17 regenerate 保留用户消息、截断旧回答并重跑（消息数不增长）', regenSend.status === 202 && userMsgsAfterRegen.length === 1 && userMsgsAfterRegen[0].content === '编辑后的第一个问题' && histAfterRegen.messages.length <= histAfterEdit.messages.length && histAfterRegen.messages.some((m: any) => m.role === 'assistant' && typeof m.content === 'string' && m.content.includes('任务完成')), `before=${histAfterEdit.messages.length} after=${histAfterRegen.messages.length}`);
    const badEdit = await post(WEB_PORT, `/api/sessions/${dsSid}/messages`, { text: '非法编辑', editIndex: assistantIdx });
    check('F18 非法 editIndex（指向助手消息）被拒绝', badEdit.status === 409, JSON.stringify(badEdit.json).slice(0, 120));

    // 继续生成（DeepSeek chat-demo continueReply 对等）：最后一条助手回答保留前缀，服务端截断旧回复后
    // 以 prefix 作为末尾 assistant 重跑；结果合并为同一条回答（消息总数不增长），并广播 continue.start。
    const beforeContinue = histAfterRegen.messages;
    const lastAssistantBefore = [...beforeContinue].reverse().find((m: any) => m.role === 'assistant');
    const continuePrefix = String(lastAssistantBefore?.content ?? '');
    const endsBeforeContinue = ofType(sse, 'run.end').filter((e) => e.sessionId === dsSid).length;
    const contStart = ofType(sse, 'continue.start').length;
    const contSend = await post(WEB_PORT, `/api/sessions/${dsSid}/messages`, { continueIndex: beforeContinue.length - 1 });
    await waitFor(() => Promise.resolve(ofType(sse, 'run.end').filter((e) => e.sessionId === dsSid).length > endsBeforeContinue), 20000, 'F19 继续生成轮结束');
    const histAfterContinue = await (await fetch(`${BASE}/api/sessions/${dsSid}/messages`)).json();
    const lastAssistantAfter = [...histAfterContinue.messages].reverse().find((m: any) => m.role === 'assistant');
    const contEvents = ofType(sse, 'continue.start').slice(contStart).filter((e) => e.sessionId === dsSid);
    const contAfter = String(lastAssistantAfter?.content ?? '');
    check('F19 continueIndex 续写追加到原回答（前缀保留、消息数不变、continue.start 带前缀）',
      contSend.status === 202
        && histAfterContinue.messages.length === beforeContinue.length
        && contAfter.startsWith(continuePrefix)
        && contAfter.length > continuePrefix.length
        && contEvents.length === 1
        && contEvents[0].prefix === continuePrefix
        && contEvents[0].messageIndex === beforeContinue.length - 1,
      `status=${contSend.status} len=${beforeContinue.length}→${histAfterContinue.messages.length} prefix=${continuePrefix.length} after=${contAfter.length} events=${contEvents.length}`);
    const badContinueUser = await post(WEB_PORT, `/api/sessions/${dsSid}/messages`, { continueIndex: 0 });
    const badContinueOutOfRange = await post(WEB_PORT, `/api/sessions/${dsSid}/messages`, { continueIndex: beforeContinue.length + 5 });
    check('F20 非助手/越界 continueIndex 被拒绝', badContinueUser.status === 409 && badContinueOutOfRange.status === 409, `user=${badContinueUser.status} range=${badContinueOutOfRange.status}`);

    // 消息版本分支（DeepSeek chat-demo branches 对等）：F16 编辑产生用户消息 2 个版本、F17 重新生成产生
    // 回答 2 个版本；当前选中新版（index=1）；selectBranch 切回旧版恢复旧后续对话，切回新版/旧回答再恢复。
    const branchHist = await (await fetch(`${BASE}/api/sessions/${dsSid}/messages`)).json();
    const branchUser = branchHist.messages.find((m: any) => m.role === 'user');
    const branchAsst = branchHist.messages[branchHist.messages.length - 1];
    const branchChangedBefore = ofType(sse, 'branch.changed').filter((e) => e.sessionId === dsSid).length;
    check('F21 历史返回版本元数据（用户 2 版本/回答 2 版本，当前均为新版 index=1）',
      branchUser?._branch?.kind === 'user' && branchUser._branch.count === 2 && branchUser._branch.index === 1
        && Array.isArray(branchUser._branch.siblings) && branchUser._branch.siblings.length === 2
        && branchAsst?._branch?.kind === 'assistant' && branchAsst._branch.count === 2 && branchAsst._branch.index === 1,
      JSON.stringify({ user: branchUser?._branch, asst: branchAsst?._branch }));
    const currentContinuedContent = String(branchAsst?.content ?? '');
    const oldUserVersion = branchUser._branch.siblings[0];
    const newUserVersion = branchUser._branch.siblings[1];
    const oldReplyVersion = branchAsst._branch.siblings[0];
    const newReplyVersion = branchAsst._branch.siblings[1];
    const switchOldUser = await post(WEB_PORT, `/api/sessions/${dsSid}/messages`, { selectBranch: oldUserVersion });
    const oldBranchHist = await (await fetch(`${BASE}/api/sessions/${dsSid}/messages`)).json();
    const oldBranchText = JSON.stringify(oldBranchHist.messages);
    check('F22 selectBranch 切回旧用户版本：恢复旧分支后续对话（含早期两轮），版本 index=0',
      switchOldUser.status === 202
        && oldBranchHist.messages.length > branchHist.messages.length
        && oldBranchText.includes('智能搜索关闭检查')
        && oldBranchText.includes('智能搜索开启检查')
        && oldBranchHist.messages.find((m: any) => m.role === 'user')?._branch?.index === 0
        && oldBranchHist.messages.find((m: any) => m.role === 'user')?._branch?.count === 2,
      `status=${switchOldUser.status} len=${oldBranchHist.messages.length} text=${oldBranchText.slice(0, 120)}`);
    await post(WEB_PORT, `/api/sessions/${dsSid}/messages`, { selectBranch: newUserVersion });
    const backNewUser = await (await fetch(`${BASE}/api/sessions/${dsSid}/messages`)).json();
    await post(WEB_PORT, `/api/sessions/${dsSid}/messages`, { selectBranch: oldReplyVersion });
    const oldReplyHist = await (await fetch(`${BASE}/api/sessions/${dsSid}/messages`)).json();
    const oldReplyContent = String(oldReplyHist.messages[oldReplyHist.messages.length - 1]?.content ?? '');
    await post(WEB_PORT, `/api/sessions/${dsSid}/messages`, { selectBranch: newReplyVersion });
    const backNewReply = await (await fetch(`${BASE}/api/sessions/${dsSid}/messages`)).json();
    const backNewReplyContent = String(backNewReply.messages[backNewReply.messages.length - 1]?.content ?? '');
    const badBranch = await post(WEB_PORT, `/api/sessions/${dsSid}/messages`, { selectBranch: 'missing-branch-id' });
    await waitFor(() => Promise.resolve(ofType(sse, 'branch.changed').filter((e) => e.sessionId === dsSid).length >= branchChangedBefore + 4), 5000, 'branch.changed 事件');
    check('F23 selectBranch 切换助手回答版本并切回：旧回答保留、新版含继续生成续写；非法版本 409 + branch.changed 广播',
      backNewUser.messages.length === branchHist.messages.length
        && oldReplyHist.messages.length === branchHist.messages.length
        && oldReplyContent !== currentContinuedContent
        && oldReplyContent.startsWith('任务完成')
        && backNewReplyContent === currentContinuedContent
        && badBranch.status === 409
        && ofType(sse, 'branch.changed').filter((e) => e.sessionId === dsSid).length >= branchChangedBefore + 4,
      `oldLen=${oldReplyContent.length} contLen=${currentContinuedContent.length} back=${backNewReplyContent === currentContinuedContent} bad=${badBranch.status}`);

    /* G0. 新增只读命令（/warnings /rollout /hooks /skills /plugins，与交互端同源） */
    const gWarn = await post(WEB_PORT, '/api/command', { command: '/warnings', sessionId: fSid });
    check('G0 /warnings 可用', gWarn.status === 200 && (gWarn.json.lines ?? []).some((l) => l.includes('警告')), JSON.stringify(gWarn.json.lines).slice(0, 120));
    const gRoll = await post(WEB_PORT, '/api/command', { command: '/rollout', sessionId: fSid });
    check('G0 /rollout 打印会话路径', gRoll.status === 200 && (gRoll.json.lines ?? []).some((l) => l.includes('.jsonl')), JSON.stringify(gRoll.json.lines).slice(0, 120));
    const gHooks = await post(WEB_PORT, '/api/command', { command: '/hooks', sessionId: fSid });
    check('G0 /hooks 可用', gHooks.status === 200 && (gHooks.json.lines ?? []).some((l) => l.includes('hook')), JSON.stringify(gHooks.json.lines).slice(0, 120));
    const gSkills = await post(WEB_PORT, '/api/command', { command: '/skills', sessionId: fSid });
    check('G0 /skills 别名透传', gSkills.status === 200 && (gSkills.json.lines ?? []).some((l) => l.includes('技能')), JSON.stringify(gSkills.json.lines).slice(0, 120));
    const gPlugins = await post(WEB_PORT, '/api/command', { command: '/plugins list', sessionId: fSid });
    check('G0 /plugins list 只读', gPlugins.status === 200 && (gPlugins.json.lines ?? []).some((l) => l.includes('插件')), JSON.stringify(gPlugins.json.lines).slice(0, 160));

    /* G. 会话列表 */
    const sessionsList = await (await fetch(`${BASE}/api/sessions`)).json();
    const live = sessionsList.filter((s: any) => [bSid, cSid, dSid, eSid, fSid].includes(s.id));
    check('G1 会话列表含 5 个运行过的会话', live.length === 5, JSON.stringify(live.map((s: any) => s.id)));

    /* 会话删除（DELETE 方法） */
    const delResp = await fetch(`${BASE}/api/sessions/${bSid}/delete`, { method: 'DELETE' });
    const del2 = await fetch(`${BASE}/api/sessions/${bSid}/messages`);
    check('H1 删除会话后历史 404', delResp.status === 200 && del2.status === 404, 'del=' + delResp.status + ' messages=' + del2.status);

    /* I. 历史 ZIP 导出/导入（DeepSeek chat-demo 历史格式 v3 对等） */
    const sessionsBeforeBackup = await (await fetch(`${BASE}/api/sessions`)).json();
    const exportResp = await fetch(`${BASE}/api/history/export`);
    const exportBuf = Buffer.from(await exportResp.arrayBuffer());
    const exportFiles = readZip(exportBuf);
    const exportNames = [...exportFiles.keys()];
    const exportSessionNames = exportNames.filter((n) => n.startsWith('chat_sessions/') && n.endsWith('.json'));
    const exportIndex = JSON.parse(exportFiles.get('chat_session_index.json')?.toString() || '[]');
    const exportManifest = JSON.parse(exportFiles.get('manifest.json')?.toString() || '{}');
    const exportDisposition = exportResp.headers.get('content-disposition') || '';
    check('I1 GET /api/history/export 返回 v3 ZIP（manifest 首位、会话 JSON、索引、下载文件名）',
      exportResp.status === 200
        && String(exportResp.headers.get('content-type')).includes('application/zip')
        && /omni_data-\d{4}-\d{2}-\d{2}\.zip/.test(exportDisposition)
        && exportNames[0] === 'manifest.json'
        && exportManifest.export_format_version === 3
        && exportSessionNames.length >= 5
        && exportIndex.length === exportSessionNames.length
        && exportSessionNames.includes(`chat_sessions/${dsSid}.json`)
        && exportSessionNames.includes(`chat_sessions/${fSid}.json`),
      `status=${exportResp.status} files=${exportNames.length} sessions=${exportSessionNames.length}/${sessionsBeforeBackup.length}`);

    const badImport = await fetch(`${BASE}/api/history/import`, { method: 'POST', headers: { 'content-type': 'application/zip' }, body: Buffer.from('not a zip') });
    const afterBadImport = await (await fetch(`${BASE}/api/sessions`)).json();
    check('I2 非法 ZIP 导入返回 400 且保留原历史', badImport.status === 400 && afterBadImport.length >= sessionsBeforeBackup.length - 1, `status=${badImport.status} sessions=${afterBadImport.length}`);

    // 构造 DeepSeek chat-demo 风格的最小归档（无 omni_messages，验证树/片段转换）
    const dsSessionObj = {
      id: 'ds-import-1',
      title: '导入的 DeepSeek 会话',
      pinned: false,
      current_message_id: 2,
      inserted_at: '2026-12-01T00:00:00.000Z',
      updated_at: '2026-12-01T00:03:00.000Z',
      messages: [
        { id: 1, parent_id: null, role: 'USER', status: 'FINISHED', thinking_enabled: true, search_enabled: false, accumulated_token_usage: 0, inserted_at: '2026-12-01T00:00:00.000Z', fragments: [{ type: 'REQUEST', content: '导入提问' }] },
        { id: 2, parent_id: 1, role: 'ASSISTANT', status: 'FINISHED', thinking_enabled: true, search_enabled: false, accumulated_token_usage: 0, inserted_at: '2026-12-01T00:01:00.000Z', fragments: [{ type: 'THINK', content: '导入思考', elapsed_secs: 2 }, { type: 'RESPONSE', content: '导入回答' }] },
      ],
    };
    const dsArchive = writeZip([
      { name: 'manifest.json', data: Buffer.from(JSON.stringify({ export_format_version: 3 })) },
      { name: 'chat_sessions/ds-import-1.json', data: Buffer.from(JSON.stringify(dsSessionObj)) },
      { name: 'chat_session_index.json', data: Buffer.from(JSON.stringify([{ id: 'ds-import-1', title: '导入的 DeepSeek 会话', pinned: false, message_count: 2, inserted_at: '2026-12-01T00:00:00.000Z', updated_at: '2026-12-01T00:03:00.000Z' }])) },
    ]);
    const dsImport = await fetch(`${BASE}/api/history/import`, { method: 'POST', headers: { 'content-type': 'application/zip' }, body: dsArchive });
    const dsImportJson = await dsImport.json().catch(() => ({}));
    const afterDsList = await (await fetch(`${BASE}/api/sessions`)).json();
    const dsHist = await (await fetch(`${BASE}/api/sessions/ds-import-1/messages`)).json();
    check('I3 导入 DeepSeek 归档：替换历史并还原当前分支提问/思考/回答',
      dsImport.status === 200
        && dsImportJson.imported === 1
        && afterDsList.length === 1
        && afterDsList[0].id === 'ds-import-1'
        && afterDsList[0].title === '导入的 DeepSeek 会话'
        && dsHist.messages?.length === 2
        && dsHist.messages[0].content === '导入提问'
        && dsHist.messages[1].content === '导入回答'
        && dsHist.messages[1].reasoning === '导入思考',
      `status=${dsImport.status} json=${JSON.stringify(dsImportJson)} list=${afterDsList.length} hist=${JSON.stringify(dsHist.messages ?? []).slice(0, 160)}`);

    const restoreImport = await fetch(`${BASE}/api/history/import`, { method: 'POST', headers: { 'content-type': 'application/zip' }, body: exportBuf });
    const restoreJson = await restoreImport.json().catch(() => ({}));
    const restoredList = await (await fetch(`${BASE}/api/sessions`)).json();
    const restoredDs = await (await fetch(`${BASE}/api/sessions/${dsSid}/messages`)).json();
    check('I4 Omni 导出 ZIP 回导：会话/标题/消息（含工具调用轮）完整恢复',
      restoreImport.status === 200
        && restoreJson.imported === exportSessionNames.length
        && restoredList.length === exportSessionNames.length
        && restoredList.some((s: any) => s.id === dsSid)
        && restoredList.some((s: any) => s.id === fSid)
        && JSON.stringify(restoredDs.messages).includes('编辑后的第一个问题')
        && JSON.stringify(restoredDs.messages).includes('任务完成'),
      `status=${restoreImport.status} imported=${restoreJson.imported} list=${restoredList.length} ds=${JSON.stringify(restoredDs.messages ?? []).slice(0, 120)}`);
    const restoredBranchUser = restoredDs.messages.find((m: any) => m.role === 'user');
    check('I5 ZIP 导出/导入保留分支树（omni_branches 侧车恢复：用户消息 _branch 2 版本）',
      restoredBranchUser?._branch?.kind === 'user' && restoredBranchUser._branch.count === 2 && restoredBranchUser._branch.index === 1,
      JSON.stringify(restoredBranchUser?._branch));

    /* J. 服务端持久队列（OpenCode input_inbox 对等）+ Take Back + Prompt Stash */
    await post(MOCK_PORT, '/__mock/config', { slow: true });
    const qSess = await post(WEB_PORT, '/api/sessions', {});
    const qSid: string = qSess.json.id;
    await post(WEB_PORT, `/api/sessions/${qSid}/messages`, { text: '慢任务' });
    await waitFor(() => Promise.resolve(ofType(sse, 'user.message').some((e) => e.sessionId === qSid)), 10000, 'J1 慢任务开始');
    const inboxEventsBefore = ofType(sse, 'inbox.updated').filter((e) => e.sessionId === qSid).length;
    const inq1 = await post(WEB_PORT, `/api/sessions/${qSid}/inbox`, { text: '队列消息一', mode: 'queue' });
    const inboxGet1 = await (await fetch(`${BASE}/api/sessions/${qSid}/inbox`)).json();
    const inboxFile = path.join(XDG, 'omni', 'sessions', `${qSid}.jsonl.inbox.jsonl`);
    const persistedInbox = existsSync(inboxFile) && readFileSync(inboxFile, 'utf8').includes('队列消息一');
    const qItem1 = inq1.json?.item;
    check('J1 运行中入队写入服务端持久队列（GET /inbox + 侧车 JSONL 落盘 + inbox.updated 广播）',
      inq1.status === 201
        && inboxGet1.items?.length === 1
        && inboxGet1.items[0].text === '队列消息一'
        && inboxGet1.items[0].mode === 'queue'
        && persistedInbox
        && ofType(sse, 'inbox.updated').filter((e) => e.sessionId === qSid).length > inboxEventsBefore,
      `status=${inq1.status} get=${JSON.stringify(inboxGet1).slice(0, 140)} file=${persistedInbox}`);

    // PATCH 编辑文本/模式 → Take Back 原子取出（返回原文、队列清空、不触发运行）
    const patchResp = await fetch(`${BASE}/api/sessions/${qSid}/inbox/${qItem1.id}`, {
      method: 'PATCH', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: '队列消息一（已编辑）', mode: 'steer' }),
    });
    const patchJson = await patchResp.json();
    const takeResp = await fetch(`${BASE}/api/sessions/${qSid}/inbox/${qItem1.id}/take`, { method: 'POST' });
    const takeJson = await takeResp.json();
    const afterTake = await (await fetch(`${BASE}/api/sessions/${qSid}/inbox`)).json();
    const takeAgain = await fetch(`${BASE}/api/sessions/${qSid}/inbox/${qItem1.id}/take`, { method: 'POST' });
    check('J2 PATCH 更新队列项 + Take Back 取回原文（服务端原子移除、二次取回 404）',
      patchResp.status === 200 && patchJson.item?.text === '队列消息一（已编辑）' && patchJson.item?.mode === 'steer'
        && takeResp.status === 200 && takeJson.item?.text === '队列消息一（已编辑）' && takeJson.items?.length === 0
        && afterTake.items?.length === 0 && takeAgain.status === 404,
      `patch=${patchResp.status} take=${takeResp.status} again=${takeAgain.status} text=${takeJson.item?.text}`);

    // 多条排队 + reorder + DELETE 单项（双端共用同一队列）
    const qA = await post(WEB_PORT, `/api/sessions/${qSid}/inbox`, { text: 'A' });
    const qB = await post(WEB_PORT, `/api/sessions/${qSid}/inbox`, { text: 'B' });
    const reorder = await post(WEB_PORT, `/api/sessions/${qSid}/inbox/reorder`, { ids: [qB.json.item.id, qA.json.item.id] });
    const delA = await fetch(`${BASE}/api/sessions/${qSid}/inbox/${qA.json.item.id}`, { method: 'DELETE' });
    const afterDel = await (await fetch(`${BASE}/api/sessions/${qSid}/inbox`)).json();
    const delB = await fetch(`${BASE}/api/sessions/${qSid}/inbox/${qB.json.item.id}`, { method: 'DELETE' });
    check('J3 队列排序（reorder）与单项删除（DELETE）持久化',
      reorder.status === 200 && reorder.json.items?.map((i: any) => i.text).join(',') === 'B,A'
        && delA.status === 200 && afterDel.items?.length === 1 && afterDel.items[0].text === 'B'
        && delB.status === 200,
      `order=${JSON.stringify(reorder.json.items?.map((i: any) => i.text))} after=${afterDel.items?.length}`);

    // 取消/失败轮不自动出队（队列保留）；下一轮成功完成后自动出队投递一次并移除
    await post(WEB_PORT, `/api/sessions/${qSid}/inbox`, { text: '队列消息持久', mode: 'queue' });
    const endsBeforeCancel = ofType(sse, 'run.end').filter((e) => e.sessionId === qSid).length;
    await post(WEB_PORT, `/api/sessions/${qSid}/cancel`);
    await waitFor(() => Promise.resolve(ofType(sse, 'run.end').filter((e) => e.sessionId === qSid).length > endsBeforeCancel), 15000, 'J4 取消慢任务');
    const afterCancelInbox = await (await fetch(`${BASE}/api/sessions/${qSid}/inbox`)).json();
    await post(MOCK_PORT, '/__mock/config', { slow: false });
    const endsBeforeTrigger = ofType(sse, 'run.end').filter((e) => e.sessionId === qSid).length;
    await post(WEB_PORT, `/api/sessions/${qSid}/messages`, { text: '触发完成后出队' });
    await waitFor(() => Promise.resolve(ofType(sse, 'run.end').filter((e) => e.sessionId === qSid).length >= endsBeforeTrigger + 2), 25000, 'J4 完成轮后自动出队第二轮');
    const drainedInbox = await (await fetch(`${BASE}/api/sessions/${qSid}/inbox`)).json();
    const drainedHist = await (await fetch(`${BASE}/api/sessions/${qSid}/messages`)).json();
    check('J4 取消轮保留队列；下一轮 completed 后服务端自动出队投递（消费一次、队列清空、历史含两轮）',
      afterCancelInbox.items?.length === 1 && afterCancelInbox.items[0].text === '队列消息持久'
        && drainedInbox.items?.length === 0
        && JSON.stringify(drainedHist.messages).includes('触发完成后出队')
        && JSON.stringify(drainedHist.messages).includes('队列消息持久')
        && ofType(sse, 'user.message').filter((e) => e.sessionId === qSid && e.text === '队列消息持久').length === 1,
      `afterCancel=${afterCancelInbox.items?.length} drained=${drainedInbox.items?.length}`);

    // Prompt Stash REST：push → 最新在前 → pop/delete
    const st1 = await post(WEB_PORT, '/api/stash', { text: '暂存一', source: 'probe' });
    const st2 = await post(WEB_PORT, '/api/stash', { text: '暂存二' });
    const stList = await (await fetch(`${BASE}/api/stash`)).json();
    const stPop = await post(WEB_PORT, '/api/stash/pop', {});
    const stDel = await fetch(`${BASE}/api/stash/${st1.json.entry.id}`, { method: 'DELETE' });
    const stAfter = await (await fetch(`${BASE}/api/stash`)).json();
    const stEmpty = await post(WEB_PORT, '/api/stash', { text: '   ' });
    check('J5 Prompt Stash：push 最新在前、pop 取最新、DELETE 指定项、空内容 400',
      st1.status === 201 && st2.status === 201
        && stList.items?.[0]?.text === '暂存二' && stList.items?.[1]?.text === '暂存一'
        && stPop.status === 200 && stPop.json.item?.text === '暂存二'
        && stDel.status === 200 && stAfter.items?.length === 0
        && stEmpty.status === 400,
      `list=${JSON.stringify(stList.items?.map((i: any) => i.text))} pop=${stPop.json?.item?.text} del=${stDel.status}`);

    /* K. 跨端主题目录 / 命名主题设置（OpenCode theme.name 对等） */
    const themesGet = await (await fetch(`${BASE}/api/themes`)).json();
    const themeNames: string[] = (themesGet.themes ?? []).map((t: any) => t.name);
    const probeTheme = (themesGet.themes ?? []).find((t: any) => t.name === 'probe-theme');
    const statusTheme0 = await (await fetch(`${BASE}/api/status`)).json();
    check('K1 GET /api/themes 返回内置 + 全局 themes 自定义主题，status.themeName 默认 opencode',
      themesGet.active === 'opencode'
        && ['opencode', 'tokyonight', 'gruvbox', 'catppuccin', 'nord', 'dracula', 'probe-theme'].every((n) => themeNames.includes(n))
        && probeTheme?.label === 'Probe Theme' && probeTheme?.source === 'global'
        && probeTheme?.dark?.bg === '#0a0b0c' && probeTheme?.light?.bg === '#f7f8fa'
        && statusTheme0.themeName === 'opencode',
      `names=${JSON.stringify(themeNames)} active=${themesGet.active} status=${statusTheme0.themeName}`);
    const badThemeName = await post(WEB_PORT, '/api/settings', { themeName: 'no-such-theme' });
    const setThemeName = await post(WEB_PORT, '/api/settings', { themeName: 'probe-theme' });
    const statusTheme1 = await (await fetch(`${BASE}/api/status`)).json();
    const savedThemeCfg = JSON.parse(readFileSync(probeConfigFile, 'utf8'));
    check('K2 POST /api/settings themeName 校验未知主题 400、合法主题写 status.themeName 并持久化到配置 theme.name',
      badThemeName.status === 400
        && setThemeName.status === 200
        && statusTheme1.themeName === 'probe-theme'
        && savedThemeCfg.theme?.name === 'probe-theme',
      `bad=${badThemeName.status} set=${setThemeName.status} status=${statusTheme1.themeName} saved=${JSON.stringify(savedThemeCfg.theme)}`);

    /* L. 会话导出选项（OpenCode dialog-export-options 对等）与消息级 fork（DialogFork 对等） */
    const expMdResp = await fetch(`${BASE}/api/sessions/${dsSid}/export`);
    const expMd = await expMdResp.text();
    const expMdNoThink = await (await fetch(`${BASE}/api/sessions/${dsSid}/export?thinking=0`)).text();
    const expMdNoTools = await (await fetch(`${BASE}/api/sessions/${dsSid}/export?tools=0`)).text();
    const expJsonResp = await fetch(`${BASE}/api/sessions/${dsSid}/export?format=json`);
    const expJson = await expJsonResp.json();
    const expSan = await (await fetch(`${BASE}/api/sessions/${dsSid}/export?format=json&sanitize=1`)).json();
    const expTempResp = await fetch(`${BASE}/api/sessions/${dsSid}/export?format=json&location=temp&thinking=0&tools=0`);
    const expTemp = await expTempResp.json();
    const tempExists = typeof expTemp.path === 'string' && existsSync(expTemp.path);
    const tempBody = tempExists ? JSON.parse(readFileSync(expTemp.path, 'utf8')) : null;
    if (typeof expTemp.path === 'string') rmSync(expTemp.path, { force: true });
    const expBadLoc = await fetch(`${BASE}/api/sessions/${dsSid}/export?location=bogus`);
    check('L1 导出 Markdown/JSON 选项：thinking/tools 开关独立过滤，sanitize 去除思考/工具/元数据',
      expMdResp.status === 200
        && String(expMdResp.headers.get('content-type')).includes('text/markdown')
        && String(expMdResp.headers.get('content-disposition')).includes(`omni-${dsSid}.md`)
        && expMd.includes('💭 思考') && expMd.includes('**工具调用**') && expMd.includes('工具结果')
        && !expMdNoThink.includes('💭 思考') && expMdNoThink.includes('**工具调用**')
        && !expMdNoTools.includes('**工具调用**') && !expMdNoTools.includes('工具结果') && expMdNoTools.includes('💭 思考')
        && expJsonResp.status === 200
        && expJson.format === 'omni-session'
        && expJson.options?.thinking === true && expJson.options?.tools === true && expJson.options?.sanitize === false
        && expJson.messages.some((m: any) => m.role === 'assistant' && typeof m.reasoning === 'string' && m.reasoning.length > 0)
        && expJson.messages.some((m: any) => m.role === 'assistant' && Array.isArray(m.tool_calls) && m.tool_calls.length > 0)
        && expJson.messages.some((m: any) => m.role === 'tool')
        && expJson.messages.every((m: any) => m.role !== 'system')
        && expSan.options?.thinking === false && expSan.options?.tools === false && expSan.options?.sanitize === true
        && expSan.messages.every((m: any) => m.reasoning === undefined && m.tool_calls === undefined && m.usage === undefined && m.model === undefined)
        && expSan.messages.every((m: any) => m.role !== 'tool'),
      `md=${expMdResp.status}/${expMd.length} noThink=${expMdNoThink.includes('💭')} noTools=${expMdNoTools.includes('工具调用')} json=${JSON.stringify(expJson.options)}`);
    check('L2 导出保存到 temp（写入 session-<uuid>.json 并返回路径/选项）与非法 location 400',
      expTempResp.status === 200 && expTemp.ok === true && expTemp.format === 'json' && expTemp.location === 'temp'
        && typeof expTemp.path === 'string' && expTemp.path.startsWith(os.tmpdir())
        && /session-[0-9a-f-]+\.json$/.test(expTemp.path)
        && tempExists && tempBody?.format === 'omni-session'
        && tempBody.options?.thinking === false && tempBody.options?.tools === false
        && Array.isArray(tempBody.messages) && tempBody.messages.length > 0
        && expBadLoc.status === 400,
      `status=${expTempResp.status} path=${expTemp.path} exists=${tempExists} bad=${expBadLoc.status}`);

    const fkSession = await post(WEB_PORT, '/api/sessions', {});
    const fkSid: string = fkSession.json.id;
    const fkEnds = ofType(sse, 'run.end').filter((e) => e.sessionId === fkSid).length;
    await post(WEB_PORT, `/api/sessions/${fkSid}/messages`, { text: 'fork 第一问' });
    await waitFor(() => Promise.resolve(ofType(sse, 'run.end').filter((e) => e.sessionId === fkSid).length >= fkEnds + 1), 25000, 'fork 第一轮结束');
    await post(WEB_PORT, `/api/sessions/${fkSid}/messages`, { text: 'fork 第二问' });
    await waitFor(() => Promise.resolve(ofType(sse, 'run.end').filter((e) => e.sessionId === fkSid).length >= fkEnds + 2), 25000, 'fork 第二轮结束');
    const fkHist = await (await fetch(`${BASE}/api/sessions/${fkSid}/messages`)).json();
    const secondUserIdx = fkHist.messages.findIndex((m: any) => m.role === 'user' && JSON.stringify(m.content).includes('fork 第二问'));
    const fkAssistantIdx = fkHist.messages.findIndex((m: any) => m.role === 'assistant');
    const fkBad = await post(WEB_PORT, `/api/sessions/${fkSid}/fork`, { beforeIndex: fkAssistantIdx });
    const fkBefore = await post(WEB_PORT, `/api/sessions/${fkSid}/fork`, { beforeIndex: secondUserIdx });
    const fkBeforeId: string = fkBefore.json.id;
    const fkBeforeHist = fkBeforeId ? await (await fetch(`${BASE}/api/sessions/${fkBeforeId}/messages`)).json() : { messages: [] };
    const fkListAfter = await (await fetch(`${BASE}/api/sessions`)).json();
    const fkBeforeText = JSON.stringify(fkBeforeHist.messages);
    check('L3 消息级 fork beforeIndex：保留提问之前历史、返回 prompt 文本、新会话入列表；非法 beforeIndex 400',
      secondUserIdx > 0 && fkAssistantIdx >= 0
        && fkBad.status === 400
        && fkBefore.status === 200 && fkBefore.json.ok === true && typeof fkBeforeId === 'string'
        && fkBefore.json.prompt?.text === 'fork 第二问'
        && fkBeforeHist.messages.length === secondUserIdx
        && fkBeforeText.includes('fork 第一问') && !fkBeforeText.includes('fork 第二问')
        && fkListAfter.some((s: any) => s.id === fkBeforeId),
      `second=${secondUserIdx} bad=${fkBad.status} status=${fkBefore.status} prompt=${JSON.stringify(fkBefore.json.prompt)} len=${fkBeforeHist.messages.length}`);
    const fkAll = await post(WEB_PORT, `/api/sessions/${fkSid}/fork`, { n: fkHist.messages.length });
    const fkAllId: string = fkAll.json.id;
    const fkAllHist = fkAllId ? await (await fetch(`${BASE}/api/sessions/${fkAllId}/messages`)).json() : { messages: [] };
    const fkAllText = JSON.stringify(fkAllHist.messages);
    check('L4 完整会话 fork（n=messages.length）：新会话复制全部历史且保留原会话',
      fkAll.status === 200 && fkAll.json.ok === true && typeof fkAllId === 'string' && fkAllId !== fkSid
        && fkAllHist.messages.length === fkHist.messages.length
        && fkAllText.includes('fork 第一问') && fkAllText.includes('fork 第二问')
        && (await (await fetch(`${BASE}/api/sessions/${fkSid}/messages`)).json()).messages.length === fkHist.messages.length,
      `status=${fkAll.status} len=${fkAllHist.messages.length}/${fkHist.messages.length} id=${fkAllId}`);

    /* M. 多问题提问工作流（OpenCode question / Codex request_user_input 对等）与多决策审批（once/remember/deny/feedback） */
    await post(MOCK_PORT, '/__mock/config', { ask: false, askMulti: true });
    const mqSession = await post(WEB_PORT, '/api/sessions', {});
    const mqSid: string = mqSession.json.id;
    const mqEnds = ofType(sse, 'run.end').filter((e) => e.sessionId === mqSid).length;
    await post(WEB_PORT, `/api/sessions/${mqSid}/messages`, { text: '多问题提问' });
    await waitFor(() => Promise.resolve(ofType(sse, 'ask.request').some((e) => e.sessionId === mqSid)), 25000, 'M1 多问题 ask.request');
    const mqAsk = ofType(sse, 'ask.request').find((e) => e.sessionId === mqSid);
    check('M1 多问题 ask.request 携带 questions（header/描述/多选）并保留首题兼容字段',
      mqAsk?.questions?.length === 2
        && mqAsk.questions[0].header === '环境'
        && mqAsk.questions[0].options[0].label === '本地'
        && mqAsk.questions[0].options[0].description === '在本机执行'
        && mqAsk.questions[0].multiple === false
        && mqAsk.questions[1].multiple === true
        && mqAsk.questions[1].options.length === 3
        && mqAsk.question === '选择执行环境'
        && Array.isArray(mqAsk.options) && mqAsk.options.length === 2,
      JSON.stringify(mqAsk).slice(0, 220));
    const mqPost = await post(WEB_PORT, `/api/sessions/${mqSid}/ask`, {
      askId: mqAsk?.askId,
      answers: [['本地'], ['测试', 'Lint']],
    });
    await waitFor(() => Promise.resolve(ofType(sse, 'run.end').filter((e) => e.sessionId === mqSid).length > mqEnds), 25000, 'M1 多问题轮结束');
    const mqResolved = ofType(sse, 'ask.resolved').find((e) => e.askId === mqAsk?.askId);
    const mqHist = await (await fetch(`${BASE}/api/sessions/${mqSid}/messages`)).json();
    const mqTool = mqHist.messages?.find((m: any) => m.role === 'tool');
    const mqToolText = String(mqTool?.content ?? '');
    check('M2 POST /ask answers 矩阵：ask.resolved 返回逐题 answers + 扁平 choices，工具结果按题回传模型',
      mqPost.status === 200
        && JSON.stringify(mqResolved?.answers) === JSON.stringify([['本地'], ['测试', 'Lint']])
        && Array.isArray(mqResolved?.choices)
        && JSON.stringify(mqResolved.choices) === JSON.stringify(['本地', '测试', 'Lint'])
        && mqToolText.includes('User has answered your questions: "选择执行环境"="本地", "选择启用的检查"="测试, Lint".'),
      `post=${mqPost.status} resolved=${JSON.stringify(mqResolved)?.slice(0, 180)} tool=${mqToolText.slice(0, 200)}`);
    await post(MOCK_PORT, '/__mock/config', { askMulti: false });

    // 多决策审批：本会话记住（第二次同工具同摘要自动放行）+ 拒绝并说明（feedback 回传模型）
    await post(WEB_PORT, '/api/settings', { permission: 'ask' });
    const arSession = await post(WEB_PORT, '/api/sessions', {});
    const arSid: string = arSession.json.id;
    const arEnds0 = ofType(sse, 'run.end').filter((e) => e.sessionId === arSid).length;
    await post(WEB_PORT, `/api/sessions/${arSid}/messages`, { text: '第一次需要审批' });
    await waitFor(() => Promise.resolve(ofType(sse, 'approval.request').some((e) => e.sessionId === arSid)), 25000, 'M3 首次审批请求');
    const arReq = ofType(sse, 'approval.request').find((e) => e.sessionId === arSid);
    const arAllow = await post(WEB_PORT, `/api/sessions/${arSid}/approval`, { approvalId: arReq.approvalId, allow: true, remember: true });
    await waitFor(() => Promise.resolve(ofType(sse, 'run.end').filter((e) => e.sessionId === arSid).length >= arEnds0 + 1), 25000, 'M3 首次审批轮结束');
    await post(WEB_PORT, `/api/sessions/${arSid}/messages`, { text: '第二次同命令免审批' });
    await waitFor(() => Promise.resolve(ofType(sse, 'run.end').filter((e) => e.sessionId === arSid).length >= arEnds0 + 2), 25000, 'M3 第二次轮结束');
    const arApprovalEvents = ofType(sse, 'approval.request').filter((e) => e.sessionId === arSid);
    const arResolved = ofType(sse, 'approval.resolved').find((e) => e.approvalId === arReq.approvalId);
    check('M3 审批多决策：allow+remember 本会话记住，同工具同摘要第二次自动放行（不再弹审批）',
      arAllow.status === 200
        && arResolved?.remember === true
        && arApprovalEvents.length === 1
        && ofType(sse, 'run.end').filter((e) => e.sessionId === arSid).length === arEnds0 + 2,
      `allow=${arAllow.status} remember=${arResolved?.remember} events=${arApprovalEvents.length}`);

    const afSession = await post(WEB_PORT, '/api/sessions', {});
    const afSid: string = afSession.json.id;
    const afEnds0 = ofType(sse, 'run.end').filter((e) => e.sessionId === afSid).length;
    await post(WEB_PORT, `/api/sessions/${afSid}/messages`, { text: '拒绝并说明' });
    await waitFor(() => Promise.resolve(ofType(sse, 'approval.request').some((e) => e.sessionId === afSid)), 25000, 'M4 审批请求');
    const afReq = ofType(sse, 'approval.request').find((e) => e.sessionId === afSid);
    const afDeny = await post(WEB_PORT, `/api/sessions/${afSid}/approval`, {
      approvalId: afReq.approvalId, allow: false, feedback: '改用 npm test 验证后再执行',
    });
    await waitFor(() => Promise.resolve(ofType(sse, 'run.end').filter((e) => e.sessionId === afSid).length > afEnds0), 25000, 'M4 拒绝后轮结束');
    const afResolved = ofType(sse, 'approval.resolved').find((e) => e.approvalId === afReq.approvalId);
    const afHist = await (await fetch(`${BASE}/api/sessions/${afSid}/messages`)).json();
    const afTool = afHist.messages?.find((m: any) => m.role === 'tool');
    const afToolText = String(afTool?.content ?? '');
    check('M4 审批多决策：拒绝并说明写入 feedback 并广播，工具结果回传模型纠正说明',
      afDeny.status === 200
        && afResolved?.allow === false
        && afResolved?.feedback === '改用 npm test 验证后再执行'
        && afToolText.includes('用户拒绝了该操作，并说明：改用 npm test 验证后再执行'),
      `deny=${afDeny.status} resolved=${JSON.stringify(afResolved)} tool=${afToolText.slice(0, 160)}`);
    await post(WEB_PORT, '/api/settings', { permission: 'safe' });

    /* N. 托管 worktree API（Codex managed worktree / OpenCode worktrees 对等）：列表/创建/切换/脏保护/强删回退 */
    const wtRepoBefore = process.cwd();
    const wtName = `probe-wt-${process.pid}`;
    const wtList0 = await (await fetch(`${BASE}/api/worktrees`)).json();
    const wtCreate = await post(WEB_PORT, '/api/worktrees', { name: wtName });
    const wtCreated = wtCreate.json.worktree;
    const wtPath: string = wtCreated?.path ?? '';
    const wtRoot: string = wtCreated?.root ?? '';
    const wtDup = await post(WEB_PORT, '/api/worktrees', { name: wtName });
    check('N1 GET/POST /api/worktrees：列出托管 worktree 并新建（.omni/worktrees/<name> · 分支 omni/<name>），重名 400',
      Array.isArray(wtList0.worktrees)
        && !!wtList0.root
        && wtCreate.status === 200 && wtCreate.json.ok === true
        && wtCreated?.name === wtName && wtCreated?.branch === `omni/${wtName}`
        && wtPath === path.join(wtRoot, '.omni', 'worktrees', wtName)
        && existsSync(wtPath)
        && wtCreate.json.worktrees?.some((w: any) => w.name === wtName && w.dirty === false && w.current === false)
        && wtDup.status === 400,
      `list=${JSON.stringify(wtList0).slice(0, 120)} create=${wtCreate.status} dup=${wtDup.status} path=${wtPath}`);
    const wtSwitch = await post(WEB_PORT, '/api/worktrees/switch', { name: wtName });
    const wtStatus = await (await fetch(`${BASE}/api/status`)).json();
    const wtList1 = await (await fetch(`${BASE}/api/worktrees`)).json();
    check('N2 POST /api/worktrees/switch：切换到托管 worktree（status.cwd 更新，列表 current 标记）',
      wtSwitch.status === 200 && wtSwitch.json.ok === true
        && path.resolve(String(wtStatus.cwd ?? '')) === path.resolve(wtPath)
        && wtList1.worktrees?.some((w: any) => w.name === wtName && w.current === true),
      `switch=${wtSwitch.status} statusCwd=${wtStatus.cwd} path=${wtPath}`);
    writeFileSync(path.join(wtPath, `${wtName}-dirty.txt`), 'dirty\n', 'utf8');
    const wtDirtyRemove = await post(WEB_PORT, '/api/worktrees/remove', { name: wtName });
    check('N3 POST /api/worktrees/remove：有未提交改动默认 409（dirty + requiresForce）且保留 worktree',
      wtDirtyRemove.status === 409 && wtDirtyRemove.json.dirty === true && wtDirtyRemove.json.requiresForce === true && existsSync(wtPath),
      `status=${wtDirtyRemove.status} json=${JSON.stringify(wtDirtyRemove.json)}`);
    const wtForceRemove = await post(WEB_PORT, '/api/worktrees/remove', { name: wtName, force: true });
    const wtStatusAfter = await (await fetch(`${BASE}/api/status`)).json();
    const wtBranchList = execFileSync('git', ['-C', wtRoot, 'branch', '--list', `omni/${wtName}`], { encoding: 'utf8' }).trim();
    const wtList2 = await (await fetch(`${BASE}/api/worktrees`)).json();
    check('N4 强制删除当前 worktree：先回主仓库、删除目录与 omni/* 分支，列表清空',
      wtForceRemove.status === 200 && wtForceRemove.json.ok === true
        && wtForceRemove.json.switched === true && wtForceRemove.json.branchRemoved === true
        && path.resolve(String(wtStatusAfter.cwd ?? '')) === path.resolve(wtRoot)
        && existsSync(wtPath) === false && wtBranchList === ''
        && !wtList2.worktrees?.some((w: any) => w.name === wtName),
      `remove=${wtForceRemove.status} switched=${wtForceRemove.json.switched} branch=${JSON.stringify(wtBranchList)} cwd=${wtStatusAfter.cwd}`);
    /* O. 自定义命令（OpenCode ConfigCommand / Codex reusable prompts 对等）+ Automations（OpenCode Automation 对等）API */
    const cmdList = await (await fetch(`${BASE}/api/commands`)).json();
    const cmdSess = await post(WEB_PORT, '/api/sessions', {});
    const cmdSid: string = cmdSess.json.id;
    const cmdPrompt = await post(WEB_PORT, '/api/command', { command: '/greet 世界', sessionId: cmdSid });
    const cmdOutput = await post(WEB_PORT, '/api/command', { command: '/out', sessionId: cmdSid });
    const cmdMissing = await post(WEB_PORT, '/api/command', { command: '/nope-probe', sessionId: cmdSid });
    check('O1 GET /api/commands + POST /api/command 自定义命令：Markdown 目录发现、prompt 展开、shell 插值进 prompt、未知命令提示',
      cmdList.commands?.some((c: any) => c.name === 'greet' && c.description === 'Probe greet' && c.source === 'global')
        && cmdList.commands?.some((c: any) => c.name === 'out' && c.source === 'global')
        && cmdPrompt.status === 200 && cmdPrompt.json.prompt === 'GREET 世界'
        && cmdOutput.status === 200 && cmdOutput.json.prompt === 'probe-out'
        && cmdMissing.status === 200 && (cmdMissing.json.lines ?? []).join('\n').includes('未知命令'),
      `list=${JSON.stringify(cmdList.commands)} prompt=${cmdPrompt.status}/${JSON.stringify(cmdPrompt.json.prompt)} out=${JSON.stringify(cmdOutput.json.prompt)}`);

    const autoBad = await post(WEB_PORT, '/api/automations', {
      name: 'bad', directory: ROOT, trigger: { type: 'every', every: 'not-a-duration' }, action: { type: 'shell', command: 'true' },
    });
    const autoCreate = await post(WEB_PORT, '/api/automations', {
      name: 'probe-auto-api', directory: ROOT,
      trigger: { type: 'every', every: '5 minutes' },
      action: { type: 'shell', command: 'printf probe-auto-out' },
    });
    const autoId: string = autoCreate.json.automation?.id ?? '';
    const autoList1 = await (await fetch(`${BASE}/api/automations?directory=${encodeURIComponent(ROOT)}`)).json();
    const autoRun = await post(WEB_PORT, `/api/automations/${encodeURIComponent(autoId)}/run`, {});
    const autoPause = await post(WEB_PORT, `/api/automations/${encodeURIComponent(autoId)}/pause`, {});
    const autoResume = await post(WEB_PORT, `/api/automations/${encodeURIComponent(autoId)}/resume`, {});
    const autoDel = await post(WEB_PORT, `/api/automations/${encodeURIComponent(autoId)}/delete`, {});
    const autoList2 = await (await fetch(`${BASE}/api/automations?directory=${encodeURIComponent(ROOT)}`)).json();
    const autoPromptCreate = await post(WEB_PORT, '/api/automations', {
      name: 'probe-auto-prompt', directory: ROOT, sessionId: 'missing-session-probe',
      trigger: { type: 'at', at: new Date(Date.now() + 3600_000).toISOString() },
      action: { type: 'prompt', prompt: 'should fail missing session' },
    });
    const autoPromptId: string = autoPromptCreate.json.automation?.id ?? '';
    const autoPromptRun = await post(WEB_PORT, `/api/automations/${encodeURIComponent(autoPromptId)}/run`, {});
    if (autoPromptId) await post(WEB_PORT, `/api/automations/${encodeURIComponent(autoPromptId)}/delete`, {});
    check('O2 /api/automations CRUD：创建校验、列表按目录过滤、立即执行 shell 捕获输出、pause/resume/delete、prompt 缺会话记 failed',
      autoBad.status === 400
        && autoCreate.status === 201 && autoId.startsWith('aut_')
        && autoList1.automations?.some((a: any) => a.id === autoId && a.status === 'active')
        && autoRun.status === 200 && autoRun.json.automation?.lastOutcome === 'fired' && autoRun.json.automation?.lastOutput === 'probe-auto-out' && autoRun.json.automation?.runCount === 1
        && autoPause.json.automation?.status === 'paused'
        && autoResume.json.automation?.status === 'active'
        && autoDel.status === 200 && autoDel.json.ok === true
        && !autoList2.automations?.some((a: any) => a.id === autoId)
        && autoPromptCreate.status === 201 && autoPromptRun.status === 200
        && autoPromptRun.json.automation?.lastOutcome === 'failed'
        && (autoPromptRun.json.automation?.lastOutput ?? '').includes('不存在'),
      `bad=${autoBad.status} create=${autoCreate.status} id=${autoId} run=${JSON.stringify(autoRun.json.automation?.lastOutput)} pause=${autoPause.json.automation?.status} resume=${autoResume.json.automation?.status} del=${autoDel.status} prompt=${autoPromptRun.json.automation?.lastOutcome}/${autoPromptRun.json.automation?.lastOutput}`);

    /* O3. Automations event trigger / code action API（POST /api/automations/events） */
    const evtAutoCreate = await post(WEB_PORT, '/api/automations', {
      name: 'probe-event-code', directory: ROOT,
      trigger: { type: 'event', server: 'mcp-probe', event: 'ping' },
      action: {
        type: 'code',
        code: "console.log('event-code-' + input.event.data.v); input.state = { v: input.event.data.v }; if (input.event.data.v >= 2) return { state: input.state, done: true }; return { state: input.state };",
      },
    });
    const evtAutoId: string = evtAutoCreate.json.automation?.id ?? '';
    const emit1 = await post(WEB_PORT, '/api/automations/events', { server: 'mcp-probe', event: 'ping', args: { v: 1 }, id: 'probe-evt-1' });
    const emitDup = await post(WEB_PORT, '/api/automations/events', { server: 'mcp-probe', event: 'ping', args: { v: 1 }, id: 'probe-evt-1' });
    const emit2 = await post(WEB_PORT, '/api/automations/events', { server: 'mcp-probe', event: 'ping', args: { v: 2 }, id: 'probe-evt-2' });
    const evtList = await (await fetch(`${BASE}/api/automations?directory=${encodeURIComponent(ROOT)}`)).json();
    const evtFinal = evtList.automations?.find((a: any) => a.id === evtAutoId);
    if (evtAutoId) await post(WEB_PORT, `/api/automations/${encodeURIComponent(evtAutoId)}/delete`, {});
    check('O3 Automations event trigger + code action：POST /api/automations/events 匹配触发、state/done 持久化、同事件 id 幂等',
      evtAutoCreate.status === 201 && evtAutoId.startsWith('aut_')
        && emit1.status === 200 && emit1.json.fired?.length === 1
        && emitDup.status === 200 && emitDup.json.fired?.length === 0
        && emit2.status === 200 && emit2.json.fired?.length === 1
        && evtFinal?.status === 'done' && evtFinal?.runCount === 2
        && evtFinal?.state?.v === 2
        && evtFinal?.lastOutput?.includes('event-code-2'),
      `create=${evtAutoCreate.status} emit=${JSON.stringify(emit1.json.fired?.length)} dup=${JSON.stringify(emitDup.json.fired?.length)} emit2=${JSON.stringify(emit2.json.fired?.length)} final=${JSON.stringify(evtFinal)}`);

    /* O4. Automations MCP event 自动订阅：MCP notifications/message → event trigger → code action */
    const mcpAutoCreate = await post(WEB_PORT, '/api/automations', {
      name: 'probe-mcp-event', directory: ROOT,
      trigger: { type: 'event', server: 'mockmcp', event: 'notifications/message' },
      action: {
        type: 'code',
        code: "console.log('mcp-evt:' + (input.event.data.logger || '')); return { state: { eid: (input.event.data.data && input.event.data.data.eventId) || '', text: (input.event.data.data && input.event.data.data.text) || '' }, done: true };",
      },
    });
    const mcpAutoId: string = mcpAutoCreate.json.automation?.id ?? '';
    await post(MOCK_PORT, '/__mock/config', {
      write: false, dangerous: false, ask: false, askMulti: false, multiread: false, subagent: false,
      slow: false, status500: false, interleave: false, threeStep: false, echoUser: false, cwdProbe: false, mcpPing: true,
    });
    const mcpSess = await post(WEB_PORT, '/api/sessions', { config: { permission: 'full' } });
    const mcpSid: string = mcpSess.json.id;
    const mcpEndBefore = ofType(sse, 'run.end').filter((e) => e.sessionId === mcpSid).length;
    const mcpSend = await post(WEB_PORT, `/api/sessions/${mcpSid}/messages`, { text: '调用 MCP ping 并触发通知' });
    await waitFor(() => Promise.resolve(ofType(sse, 'run.end').filter((e) => e.sessionId === mcpSid).length > mcpEndBefore), 25000, 'O4 MCP 通知回合结束');
    let mcpAutoFinal: any = null;
    try {
      await waitFor(async () => {
        const list = await (await fetch(`${BASE}/api/automations?directory=${encodeURIComponent(ROOT)}`)).json();
        mcpAutoFinal = list.automations?.find((a: any) => a.id === mcpAutoId) ?? null;
        return mcpAutoFinal?.status === 'done';
      }, 8000, 'O4 MCP notification 自动触发 automation');
    } catch { /* 断言打印当前状态 */ }
    const mcpSessionsHist = await (await fetch(`${BASE}/api/sessions/${mcpSid}/messages`)).json();
    const mcpToolRan = JSON.stringify(mcpSessionsHist.messages ?? []).includes('mcp-pong');
    if (mcpAutoId) await post(WEB_PORT, `/api/automations/${encodeURIComponent(mcpAutoId)}/delete`, {});
    await post(MOCK_PORT, '/__mock/config', { mcpPing: false });
    check('O4 Automations MCP event 自动订阅：MCP 工具调用推送 notifications/message → 匹配 event trigger 自动执行 code action 并 state/done 落库',
      mcpAutoCreate.status === 201 && mcpAutoId.startsWith('aut_')
        && mcpSend.status === 202 && mcpToolRan
        && mcpAutoFinal?.status === 'done' && mcpAutoFinal?.runCount === 1
        && mcpAutoFinal?.state?.eid === 'mcp-evt-ping-1' && mcpAutoFinal?.state?.text === 'pong-event'
        && String(mcpAutoFinal?.lastOutput ?? '').includes('mcp-evt:mock-mcp'),
      `create=${mcpAutoCreate.status} toolRan=${mcpToolRan} auto=${JSON.stringify(mcpAutoFinal)} hist=${JSON.stringify(mcpSessionsHist.messages ?? []).slice(-300)}`);

    /* O5. Automations code action 审批 UI 接入：ask 档位 → approval.request(SSE) → 允许/拒绝说明/本会话记住 */
    const prevPermStatus = await (await fetch(`${BASE}/api/status`)).json();
    const prevPerm = typeof prevPermStatus.permission === 'string' ? prevPermStatus.permission : 'safe';
    await post(WEB_PORT, '/api/settings', { permission: 'ask' });
    const apSess = await post(WEB_PORT, '/api/sessions', {});
    const apSid: string = apSess.json.id;
    const apCode = "const out = await tools.run_command({ command: 'echo probe-approval' }); return { state: { out } };";
    const apCreate = await post(WEB_PORT, '/api/automations', {
      name: 'probe-approval-code', directory: ROOT, sessionId: apSid,
      trigger: { type: 'event', server: 'probe-approval', event: 'go' },
      action: { type: 'code', code: apCode, permissions: ['execute'] },
    });
    const apId: string = apCreate.json.automation?.id ?? '';
    const apRequests = () => ofType(sse!, 'approval.request').filter((e) => e.sessionId === apSid && e.tool === 'run_command' && e.summary === '$ echo probe-approval');
    const waitAp = async (countBefore: number): Promise<any> => {
      let found: any = null;
      await waitFor(async () => {
        const list = apRequests();
        if (list.length > countBefore) { found = list[countBefore]; return true; }
        return false;
      }, 8000, 'O5 automation approval.request');
      return found;
    };
    let apFinal: any = null;
    let apApprovedOut = '';
    let apDeniedOut = '';
    let apRememberedOut = '';
    let apCachedCount = 0;
    let apCounts: number[] = [];
    if (apId) {
      // 1) 一次允许
      const before1 = apRequests().length;
      const trig1P = post(WEB_PORT, '/api/automations/events', { server: 'probe-approval', event: 'go', args: { n: 1 }, id: 'ap-evt-1' });
      const ap1 = await waitAp(before1);
      const res1 = await post(WEB_PORT, `/api/sessions/${apSid}/approval`, { approvalId: ap1.approvalId, allow: true });
      const trig1 = await trig1P;
      const rec1 = trig1.json.fired?.find((r: any) => r.id === apId);
      apApprovedOut = String(rec1?.state?.out ?? '');
      // 2) 拒绝并说明
      const before2 = apRequests().length;
      const trig2P = post(WEB_PORT, '/api/automations/events', { server: 'probe-approval', event: 'go', args: { n: 2 }, id: 'ap-evt-2' });
      const ap2 = await waitAp(before2);
      const res2 = await post(WEB_PORT, `/api/sessions/${apSid}/approval`, { approvalId: ap2.approvalId, allow: false, feedback: 'use safer' });
      const trig2 = await trig2P;
      const rec2 = trig2.json.fired?.find((r: any) => r.id === apId);
      apDeniedOut = String(rec2?.state?.out ?? '');
      // 3) 本会话记住
      const before3 = apRequests().length;
      const trig3P = post(WEB_PORT, '/api/automations/events', { server: 'probe-approval', event: 'go', args: { n: 3 }, id: 'ap-evt-3' });
      const ap3 = await waitAp(before3);
      const res3 = await post(WEB_PORT, `/api/sessions/${apSid}/approval`, { approvalId: ap3.approvalId, allow: true, remember: true });
      const trig3 = await trig3P;
      const rec3 = trig3.json.fired?.find((r: any) => r.id === apId);
      apRememberedOut = String(rec3?.state?.out ?? '');
      // 4) 记住后同工具同摘要不再弹审批（无新 approval.request，直接执行）
      const before4 = apRequests().length;
      const trig4 = await post(WEB_PORT, '/api/automations/events', { server: 'probe-approval', event: 'go', args: { n: 4 }, id: 'ap-evt-4' });
      await sleep(300);
      const after4 = apRequests().length;
      const rec4 = trig4.json.fired?.find((r: any) => r.id === apId);
      apCachedCount = after4 - before4;
      apCounts = [before1, before2, before3];
      apFinal = {
        status1: res1.status, status2: res2.status, status3: res3.status,
        out4: rec4?.state?.out,
      };
    }
    if (apId) await post(WEB_PORT, `/api/automations/${encodeURIComponent(apId)}/delete`, {});
    await post(WEB_PORT, '/api/settings', { permission: prevPerm });
    check('O5 Automations code action 审批 UI 接入（ask 档位）：SSE approval.request → 一次允许执行 / 拒绝并说明回传 / 本会话记住后同摘要免审批直接执行',
      apCreate.status === 201 && apId.startsWith('aut_')
        && apApprovedOut === 'probe-approval'
        && apFinal?.status1 === 200 && apFinal?.status2 === 200 && apFinal?.status3 === 200
        && apDeniedOut.startsWith('已拦截：') && apDeniedOut.includes('use safer')
        && apRememberedOut === 'probe-approval'
        && apCachedCount === 0 && apFinal?.out4 === 'probe-approval',
      `create=${apCreate.status} id=${apId} approved=${JSON.stringify(apApprovedOut)} denied=${JSON.stringify(apDeniedOut)} remembered=${JSON.stringify(apRememberedOut)} cachedDelta=${apCachedCount} final=${JSON.stringify(apFinal)} counts=${JSON.stringify(apCounts)}`);

    /* P. Web 会话级 cwd/worktree 独立绑定：RunOptions/ToolContext/上下文记忆/并发多会话 + 持久化/绑定 API */
    const cwdBase = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'omni-web-cwd-')));
    const cwdRepo = path.join(cwdBase, 'repo');
    const cwdOther = path.join(cwdBase, 'other');
    let pS1 = '',
      pS2 = '',
      pS3 = '',
      pS4 = '',
      wtCwd = '';
    try {
      mkdirSync(cwdRepo, { recursive: true });
      mkdirSync(cwdOther, { recursive: true });
      writeFileSync(path.join(cwdRepo, 'cwd-marker.txt'), 'MAIN-CWD-MARKER\n');
      writeFileSync(path.join(cwdRepo, 'AGENTS.md'), '# Repo memory\nREPO-MEMORY-MAIN\n');
      writeFileSync(path.join(cwdOther, 'cwd-marker.txt'), 'OTHER-CWD-MARKER\n');
      writeFileSync(path.join(cwdOther, 'AGENTS.md'), '# Other memory\nREPO-MEMORY-OTHER\n');
      execFileSync('git', ['init', '-b', 'main'], { cwd: cwdRepo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
      execFileSync('git', ['config', 'user.email', 'probe@example.com'], { cwd: cwdRepo, encoding: 'utf8' });
      execFileSync('git', ['config', 'user.name', 'Probe'], { cwd: cwdRepo, encoding: 'utf8' });
      execFileSync('git', ['add', '.'], { cwd: cwdRepo, encoding: 'utf8' });
      execFileSync('git', ['commit', '-m', 'init'], { cwd: cwdRepo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });

      const wsRepo = await post(WEB_PORT, '/api/workspace', { dir: cwdRepo });
      const wtCwdName = `cwd-wt-${process.pid}`;
      const wtCwdCreate = await post(WEB_PORT, '/api/worktrees', { name: wtCwdName });
      wtCwd = String(wtCwdCreate.json.worktree?.path ?? '');
      addTrustedWorkspace(cwdRepo);
      addTrustedWorkspace(wtCwd);
      addTrustedWorkspace(cwdOther);
      if (wtCwd && existsSync(wtCwd)) {
        writeFileSync(path.join(wtCwd, 'cwd-marker.txt'), 'WORKTREE-CWD-MARKER\n');
        writeFileSync(path.join(wtCwd, 'AGENTS.md'), '# Worktree memory\nREPO-MEMORY-WORKTREE\n');
      }

      // 会话创建绑定：S1 默认当前工作区（repo）、S2 显式 config.cwd（worktree）
      const s1Post = await post(WEB_PORT, '/api/sessions', {});
      pS1 = String(s1Post.json.id ?? '');
      const s2Post = await post(WEB_PORT, '/api/sessions', { config: { cwd: wtCwd } });
      pS2 = String(s2Post.json.id ?? '');
      // 全局切到 other（不影响已绑定会话）；S3 默认绑定 other
      const wsOther = await post(WEB_PORT, '/api/workspace', { dir: cwdOther });
      const s3Post = await post(WEB_PORT, '/api/sessions', {});
      pS3 = String(s3Post.json.id ?? '');
      const sessionsCwd0 = await (await fetch(`${BASE}/api/sessions`)).json();
      const projOf = (id: string) => sessionsCwd0.find((x: any) => x.id === id)?.project;
      check('P1 Web 会话级 cwd 绑定：创建会话绑定当前/显式 cwd（repo/worktree/other），list.project 按会话 cwd 返回',
        wsRepo.status === 200 && wsOther.status === 200
        && wtCwdCreate.status === 200 && !!wtCwd
        && s1Post.status === 201 && s1Post.json.cwd === cwdRepo
        && s2Post.status === 201 && s2Post.json.cwd === wtCwd
        && s3Post.status === 201 && s3Post.json.cwd === cwdOther
        && path.resolve(String(projOf(pS1) ?? '')) === path.resolve(cwdRepo)
        && path.resolve(String(projOf(pS2) ?? '')) === path.resolve(wtCwd)
        && path.resolve(String(projOf(pS3) ?? '')) === path.resolve(cwdOther),
        `repo=${wsRepo.status} other=${wsOther.status} s1=${JSON.stringify(s1Post.json)} s2=${JSON.stringify(s2Post.json)} s3=${JSON.stringify(s3Post.json)} projects=${JSON.stringify(sessionsCwd0.filter((x: any) => [pS1, pS2, pS3].includes(x.id)).map((x: any) => [x.id, x.project]))}`);

      // 三个会话并发执行（全局当前工作区仍是 other）：read_file 相对路径 + AGENTS.md 项目记忆均应来自各自 cwd
      await post(MOCK_PORT, '/__mock/config', {
        write: false, dangerous: false, ask: false, askMulti: false, multiread: false, subagent: false,
        slow: false, status500: false, interleave: false, threeStep: false, echoUser: false, cwdProbe: true,
      });
      const endsBefore = (sid: string) => ofType(sse, 'run.end').filter((e) => e.sessionId === sid).length;
      const [e1, e2, e3] = [endsBefore(pS1), endsBefore(pS2), endsBefore(pS3)];
      const [c1, c2, c3] = await Promise.all([
        post(WEB_PORT, `/api/sessions/${pS1}/messages`, { text: 'read cwd marker' }),
        post(WEB_PORT, `/api/sessions/${pS2}/messages`, { text: 'read cwd marker' }),
        post(WEB_PORT, `/api/sessions/${pS3}/messages`, { text: 'read cwd marker' }),
      ]);
      await waitFor(() => Promise.resolve(
        ofType(sse, 'run.end').filter((e) => e.sessionId === pS1).length > e1
        && ofType(sse, 'run.end').filter((e) => e.sessionId === pS2).length > e2
        && ofType(sse, 'run.end').filter((e) => e.sessionId === pS3).length > e3
      ), 25000, 'P2 三会话并发 cwd 回合结束');
      const histText = async (sid: string): Promise<string> => {
        const h = await (await fetch(`${BASE}/api/sessions/${sid}/messages`)).json();
        const assistant = [...(h.messages ?? [])].reverse().find((m: any) => m.role === 'assistant' && typeof m.content === 'string');
        return String(assistant?.content ?? '');
      };
      const [t1, t2, t3] = await Promise.all([histText(pS1), histText(pS2), histText(pS3)]);
      check('P2 真实多会话并发独立 cwd：run_command/read_file ToolContext.cwd 与 AGENTS.md 项目记忆分别来自 repo/worktree/other',
        c1.status === 202 && c2.status === 202 && c3.status === 202
        && t1.includes('MAIN-CWD-MARKER') && t1.includes('MEM:REPO-MEMORY-MAIN')
        && t2.includes('WORKTREE-CWD-MARKER') && t2.includes('MEM:REPO-MEMORY-WORKTREE')
        && t3.includes('OTHER-CWD-MARKER') && t3.includes('MEM:REPO-MEMORY-OTHER'),
        `statuses=${[c1.status, c2.status, c3.status]} texts=${JSON.stringify([t1, t2, t3])}`);

      // 会话级 workspace 绑定 API（任意目录）：S4 从 other 改绑 worktree，响应/列表/持久化 meta.project
      const s4Post = await post(WEB_PORT, '/api/sessions', {});
      pS4 = String(s4Post.json.id ?? '');
      const bindS4 = await post(WEB_PORT, `/api/sessions/${pS4}/workspace`, { dir: wtCwd });
      const meta4 = readFileSync(path.join(XDG, 'omni', 'sessions', `${pS4}.jsonl`), 'utf8').split('\n')[0];
      const sessionsCwd1 = await (await fetch(`${BASE}/api/sessions`)).json();
      const e4 = endsBefore(pS4);
      const c4 = await post(WEB_PORT, `/api/sessions/${pS4}/messages`, { text: 'read cwd after bind' });
      await waitFor(() => Promise.resolve(ofType(sse, 'run.end').filter((e) => e.sessionId === pS4).length > e4), 25000, 'P3 绑定后回合结束');
      const t4 = await histText(pS4);
      check('P3 POST /api/sessions/:id/workspace：会话改绑 worktree、持久化 meta.project、后续回合在 worktree cwd 执行',
        bindS4.status === 200 && bindS4.json.ok === true && path.resolve(String(bindS4.json.cwd ?? '')) === path.resolve(wtCwd)
        && JSON.parse(meta4).project === wtCwd
        && path.resolve(String(sessionsCwd1.find((x: any) => x.id === pS4)?.project ?? '')) === path.resolve(wtCwd)
        && c4.status === 202 && t4.includes('WORKTREE-CWD-MARKER') && t4.includes('MEM:REPO-MEMORY-WORKTREE')
        && ofType(sse, 'session.workspace').some((e) => e.sessionId === pS4 && path.resolve(String(e.cwd ?? '')) === path.resolve(wtCwd)),
        `bind=${bindS4.status}/${JSON.stringify(bindS4.json)} meta=${meta4} hist=${JSON.stringify(t4)}`);

      // 会话级 worktree 绑定：/api/worktrees/switch + sessionId 只改目标会话 cwd，不切换全局工作区
      const globalBefore = await (await fetch(`${BASE}/api/status`)).json();
      const wtSwitchSession = await post(WEB_PORT, '/api/worktrees/switch', { name: wtCwdName, sessionId: pS1 });
      const globalAfter = await (await fetch(`${BASE}/api/status`)).json();
      const meta1 = readFileSync(path.join(XDG, 'omni', 'sessions', `${pS1}.jsonl`), 'utf8').split('\n')[0];
      const e1b = endsBefore(pS1);
      const c1b = await post(WEB_PORT, `/api/sessions/${pS1}/messages`, { text: 'read cwd after worktree bind' });
      await waitFor(() => Promise.resolve(ofType(sse, 'run.end').filter((e) => e.sessionId === pS1).length > e1b), 25000, 'P4 worktree 绑定回合结束');
      const t1b = await histText(pS1);
      check('P4 POST /api/worktrees/switch {sessionId}：按会话绑定 worktree（不改全局 cwd、meta.project 持久化、后续回合在 worktree 执行）',
        wtSwitchSession.status === 200 && wtSwitchSession.json.ok === true
        && path.resolve(String(wtSwitchSession.json.cwd ?? '')) === path.resolve(wtCwd)
        && wtSwitchSession.json.sessionId === pS1
        && path.resolve(String(globalAfter.cwd ?? '')) === path.resolve(cwdOther)
        && path.resolve(String(globalBefore.cwd ?? '')) === path.resolve(cwdOther)
        && JSON.parse(meta1).project === wtCwd
        && c1b.status === 202 && t1b.includes('WORKTREE-CWD-MARKER') && t1b.includes('MEM:REPO-MEMORY-WORKTREE'),
        `switch=${wtSwitchSession.status}/${JSON.stringify(wtSwitchSession.json)} global=${globalBefore.cwd}->${globalAfter.cwd} meta=${meta1} hist=${JSON.stringify(t1b)}`);

      // 绑定会话保护：全局工作区回到主仓库后，尝试删除被会话绑定的 worktree（即使 force）应 409
      const pBackRepo = await post(WEB_PORT, '/api/workspace', { dir: cwdRepo });
      const pRemoveBound = await post(WEB_PORT, '/api/worktrees/remove', { name: wtCwdName, force: true });
      const pBoundIds: string[] = Array.isArray(pRemoveBound.json?.boundSessions) ? pRemoveBound.json.boundSessions : [];
      check('P5 POST /api/worktrees/remove 绑定保护：有会话绑定 worktree 时 409（即使 force）、保留目录并返回 boundSessions',
        pBackRepo.status === 200
          && pRemoveBound.status === 409
          && existsSync(wtCwd)
          && [pS1, pS2, pS4].every((id) => pBoundIds.includes(id))
          && !pBoundIds.includes(pS3)
          && String(pRemoveBound.json?.error ?? '').includes('绑定'),
        `back=${pBackRepo.status} remove=${pRemoveBound.status} bound=${JSON.stringify(pBoundIds)} exists=${existsSync(wtCwd)} err=${pRemoveBound.json?.error}`);
    } finally {
      await post(MOCK_PORT, '/__mock/config', { cwdProbe: false }).catch(() => null);
      await post(WEB_PORT, '/api/workspace', { dir: ROOT }).catch(() => null);
      rmSync(cwdBase, { recursive: true, force: true });
    }

    /* Q. 服务端通知存储与跨客户端同步（自动事件通知 + 客户端 push 去重 + 已读/清除 API + SSE 广播） */
    await post(MOCK_PORT, '/__mock/config', {
      write: false, dangerous: false, ask: false, askMulti: false, multiread: false, subagent: false,
      slow: false, status500: false, interleave: false, threeStep: false, echoUser: false, cwdProbe: false,
    });
    const sse2 = openSse('');
    await new Promise((r) => setTimeout(r, 120));
    const notif0 = await (await fetch(`${BASE}/api/notifications`)).json();
    const sse2NotifBefore = ofType(sse2, 'notifications.updated').length;
    const qSessNotif = await post(WEB_PORT, '/api/sessions', {});
    const qSessNotifSid: string = qSessNotif.json.id;
    const qDoneEnds = ofType(sse, 'run.end').filter((e) => e.sessionId === qSessNotifSid).length;
    const qNotifEventsBefore = ofType(sse, 'notifications.updated').length;
    await post(WEB_PORT, `/api/sessions/${qSessNotifSid}/messages`, { text: '通知服务端完成测试' });
    await waitFor(() => Promise.resolve(ofType(sse, 'run.end').filter((e) => e.sessionId === qSessNotifSid).length > qDoneEnds), 25000, 'Q1 完成通知轮结束');
    await waitFor(() => Promise.resolve(
      ofType(sse, 'notifications.updated').length > qNotifEventsBefore
      && ofType(sse2, 'notifications.updated').length > sse2NotifBefore
    ), 5000, 'Q1 notifications.updated SSE 双订阅广播');
    const notif1 = await (await fetch(`${BASE}/api/notifications`)).json();
    const doneNote = notif1.notifications?.find((n: any) => n.sessionId === qSessNotifSid && n.category === 'done');
    check('Q1 服务端自动通知：run.end(completed) 写入 done 通知（未读 + key + 两个 SSE 客户端均收到 notifications.updated）',
      !!doneNote && doneNote.read === false && typeof doneNote.key === 'string' && doneNote.key.includes(':done')
        && notif1.notifications.length >= (notif0.notifications?.length ?? 0) + 1
        && ofType(sse, 'notifications.updated').some((e) => Array.isArray(e.notifications) && e.notifications.some((n: any) => n.id === doneNote.id))
        && ofType(sse2, 'notifications.updated').some((e) => Array.isArray(e.notifications) && e.notifications.some((n: any) => n.id === doneNote.id)),
      `done=${JSON.stringify(doneNote)} before=${notif0.notifications?.length ?? 0} after=${notif1.notifications?.length ?? 0} sse=${ofType(sse, 'notifications.updated').length} sse2=${ofType(sse2, 'notifications.updated').length}`);

    await post(MOCK_PORT, '/__mock/config', { dangerous: true, ask: false, slow: false, cwdProbe: false });
    const qApprSess = await post(WEB_PORT, '/api/sessions', { config: { permission: 'safe' } });
    const qApprSid: string = qApprSess.json.id;
    const qApprEnds0 = ofType(sse, 'run.end').filter((e) => e.sessionId === qApprSid).length;
    await post(WEB_PORT, `/api/sessions/${qApprSid}/messages`, { text: '通知审批测试' });
    await waitFor(() => Promise.resolve(ofType(sse, 'approval.request').some((e) => e.sessionId === qApprSid)), 25000, 'Q2 审批请求');
    const qApprEv = ofType(sse, 'approval.request').find((e) => e.sessionId === qApprSid);
    const notif2 = await (await fetch(`${BASE}/api/notifications`)).json();
    const permNote = notif2.notifications?.find((n: any) => n.category === 'permission' && n.refId === qApprEv?.approvalId);
    const qReadEventsBefore = ofType(sse, 'notifications.updated').length;
    await post(WEB_PORT, `/api/sessions/${qApprSid}/approval`, { approvalId: qApprEv?.approvalId, allow: true });
    await waitFor(() => Promise.resolve(ofType(sse, 'run.end').filter((e) => e.sessionId === qApprSid).length > qApprEnds0), 25000, 'Q2 审批轮结束');
    await waitFor(() => Promise.resolve(ofType(sse, 'notifications.updated').length > qReadEventsBefore), 5000, 'Q2 approval.resolved notifications.updated');
    const notif3 = await (await fetch(`${BASE}/api/notifications`)).json();
    const permAfter = notif3.notifications?.find((n: any) => n.id === permNote?.id);
    check('Q2 服务端审批通知：approval.request 生成 permission（refId/notifKey 绑定，未读）→ approval.resolved 自动标已读并 SSE 广播',
      !!permNote && permNote.read === false && permNote.refId === qApprEv?.approvalId
        && permNote.notifKey === 'notif.permissionText' && permNote.notifParams?.tool === 'run_command'
        && permAfter?.read === true,
      `perm=${JSON.stringify(permNote)} after=${JSON.stringify(permAfter)}`);
    await post(MOCK_PORT, '/__mock/config', { dangerous: false });

    const listBeforePush = await (await fetch(`${BASE}/api/notifications`)).json();
    const push1 = await post(WEB_PORT, '/api/notifications', {
      category: 'info', sessionId: qSessNotifSid, text: '客户端推送同步', key: 'probe-notif-push-1',
    });
    const push2 = await post(WEB_PORT, '/api/notifications', {
      category: 'info', sessionId: qSessNotifSid, text: '客户端推送同步（重复）', key: 'probe-notif-push-1',
    });
    const listAfterPush = await (await fetch(`${BASE}/api/notifications`)).json();
    const pushedNote = listAfterPush.notifications?.find((n: any) => n.key === 'probe-notif-push-1');
    const qPushReadBefore = ofType(sse, 'notifications.updated').length;
    const readKey = await post(WEB_PORT, '/api/notifications/read', { key: 'probe-notif-push-1' });
    const listAfterRead = await (await fetch(`${BASE}/api/notifications`)).json();
    const readNote = listAfterRead.notifications?.find((n: any) => n.key === 'probe-notif-push-1');
    await waitFor(() => Promise.resolve(ofType(sse, 'notifications.updated').length > qPushReadBefore), 5000, 'Q3 read notifications.updated');
    const clearRes = await post(WEB_PORT, '/api/notifications/clear-read', {});
    const listAfterClear = await (await fetch(`${BASE}/api/notifications`)).json();
    check('Q3 POST /api/notifications 幂等去重 + read by key + clear-read：同 key 不重复、已读同步广播、清除已读后剩余全部未读',
      push1.status === 201 && push1.json.created === true
        && push2.status === 200 && push2.json.created === false
        && listAfterPush.notifications?.filter((n: any) => n.key === 'probe-notif-push-1').length === 1
        && pushedNote?.read === false
        && listAfterPush.notifications.length === (listBeforePush.notifications?.length ?? 0) + 1
        && readKey.status === 200 && readKey.json.changed === 1 && readNote?.read === true
        && clearRes.status === 200 && clearRes.json.removed >= 1
        && !listAfterClear.notifications?.some((n: any) => n.key === 'probe-notif-push-1')
        && listAfterClear.notifications?.every((n: any) => n.read === false)
        && ofType(sse, 'notifications.updated').some((e) => e.reason === 'read'),
      `push1=${push1.status}/${push1.json.created} push2=${push2.status}/${push2.json.created} before=${listBeforePush.notifications?.length} after=${listAfterPush.notifications?.length} read=${JSON.stringify(readNote)} clear=${clearRes.status}/${clearRes.json.removed} remaining=${listAfterClear.notifications?.length}`);
    // Q4. 通知落盘 + 跨工作区 worker 磁盘同步：读 XDG 通知文件、外部 worker 写入触发 SSE sync 广播、已读落盘
    const notifFile = path.join(XDG, 'omni', 'notifications.json');
    let diskNotifBefore: any = null;
    try { diskNotifBefore = JSON.parse(readFileSync(notifFile, 'utf8')); } catch { /* ignore */ }
    let externalDiskOk = false;
    let diskReadPersisted = false;
    let syncEvent: any = null;
    try {
      const external = JSON.parse(readFileSync(notifFile, 'utf8'));
      const nextSeq = Math.max(Number(external.seq) || 0, ...(external.notifications ?? []).map((n: any) => Number(n.id) || 0)) + 1;
      external.seq = nextSeq;
      external.notifications.unshift({
        id: nextSeq, category: 'info', sessionId: 'worker-b', sessionTitle: 'B 工作区',
        text: '来自工作区 B 的通知', ts: Date.now(), read: false, key: 'probe-worker-b-1', notifKey: 'notif.doneText',
      });
      writeFileSync(notifFile, JSON.stringify(external, null, 2) + '\n');
      const syncBefore = ofType(sse, 'notifications.updated').length;
      await waitFor(() => Promise.resolve(
        ofType(sse, 'notifications.updated').length > syncBefore
        && ofType(sse, 'notifications.updated').some((e) => e.reason === 'sync' && Array.isArray(e.notifications) && e.notifications.some((n: any) => n.key === 'probe-worker-b-1'))
      ), 6000, 'Q4 跨 worker 通知文件同步广播');
      syncEvent = ofType(sse, 'notifications.updated').filter((e) => e.reason === 'sync').pop();
      const listSynced = await (await fetch(`${BASE}/api/notifications`)).json();
      externalDiskOk = Array.isArray(listSynced.notifications) && listSynced.notifications.some((n: any) => n.key === 'probe-worker-b-1' && n.sessionTitle === 'B 工作区');
      await post(WEB_PORT, '/api/notifications/read', { key: 'probe-worker-b-1' });
      const diskAfterRead = JSON.parse(readFileSync(notifFile, 'utf8'));
      diskReadPersisted = diskAfterRead.notifications?.some((n: any) => n.key === 'probe-worker-b-1' && n.read === true);
    } catch { /* 断言会失败 */ }
    check('Q4 服务端通知落盘（XDG notifications.json）+ 跨工作区 worker 文件同步：外部写入触发 SSE notifications.updated(sync)、GET 合并、已读写回磁盘',
      !!diskNotifBefore && diskNotifBefore.version === 1
        && Array.isArray(diskNotifBefore.notifications)
        && diskNotifBefore.notifications.length === (listAfterClear.notifications?.length ?? -1)
        && externalDiskOk && diskReadPersisted
        && syncEvent?.reason === 'sync'
        && Array.isArray(syncEvent.notifications) && syncEvent.notifications.some((n: any) => n.key === 'probe-worker-b-1'),
      `file=${notifFile} disk=${diskNotifBefore?.notifications?.length} external=${externalDiskOk} readPersisted=${diskReadPersisted} sync=${JSON.stringify(syncEvent)?.slice(0, 200)}`);
    sse2.abort();

    /* R. DeepSeek server_tool_use 真实事件流桥接（protocol=anthropic → /anthropic/v1/messages SSE） */
    await post(MOCK_PORT, '/__mock/config', {
      write: false, dangerous: false, ask: false, askMulti: false, multiread: false, subagent: false,
      slow: false, status500: false, interleave: false, threeStep: false, echoUser: false, cwdProbe: false,
    });
    const swAnthropic = await post(WEB_PORT, '/api/settings', { model: 'deepseek-v4-pro' });
    const statusAnthropic = await (await fetch(`${BASE}/api/status`)).json();
    check('R1 protocol=anthropic 模型端点切换成功（status.model=deepseek-v4-pro）',
      swAnthropic.status === 200 && swAnthropic.json.model === 'deepseek-v4-pro' && statusAnthropic.model === 'deepseek-v4-pro',
      `switch=${swAnthropic.status}/${JSON.stringify(swAnthropic.json)} status=${statusAnthropic.model}`);

    const rSess = await post(WEB_PORT, '/api/sessions', {});
    const rSid: string = rSess.json.id;
    const rEndBase = ofType(sse, 'run.end').filter((e) => e.sessionId === rSid).length;
    const rSend1 = await post(WEB_PORT, `/api/sessions/${rSid}/messages`, { text: '搜索 omni 并读链接' });
    await waitFor(() => Promise.resolve(ofType(sse, 'run.end').filter((e) => e.sessionId === rSid).length > rEndBase), 25000, 'R2 server_tool_use 回合结束');
    const rStarts = ofType(sse, 'tool.start').filter((e) => e.sessionId === rSid);
    const rResults = ofType(sse, 'tool.result').filter((e) => e.sessionId === rSid);
    const rSeqName = new Map<number, string>(rStarts.map((e) => [Number(e.seq), String(e.name)]));
    const rByName = new Map<string, any>();
    for (const res of rResults) {
      const nm = rSeqName.get(Number(res.seq));
      if (nm && !rByName.has(nm)) rByName.set(nm, res);
    }
    const rNames = rStarts.map((e) => e.name);
    const rAnswer = ofType(sse, 'answer.chunk').filter((e) => e.sessionId === rSid).map((e) => e.text).join('');
    const rThinking = ofType(sse, 'thinking.chunk').filter((e) => e.sessionId === rSid).map((e) => e.text).join('');
    const rUsage = ofType(sse, 'usage').filter((e) => e.sessionId === rSid).pop();
    const rCitations = ofType(sse, 'citation').filter((e) => e.sessionId === rSid);
    const rRunEnd = ofType(sse, 'run.end').filter((e) => e.sessionId === rSid).pop();
    check('R2 server_tool_use 流桥接：思考/六类服务端工具 tool.start→tool.result（搜索/深搜/图搜/打开/查找/阅读链接，含 sources）→正文/用量/完成',
      rSend1.status === 202
        && rThinking.includes('先查资料再回答。')
        && JSON.stringify(rNames) === JSON.stringify(['web_search', 'deep_search', 'image_search', 'web_open', 'web_find', 'web_read_link'])
        && rStarts.every((e) => typeof e.seq === 'number')
        && rResults.length === 6
        && rByName.get('web_search')?.ok === true
        && (rByName.get('web_search')?.detail?.sources ?? []).length === 2
        && rByName.get('web_search')?.detail?.sources?.[0]?.url === 'https://omni.example/docs'
        && rByName.get('web_search')?.detail?.sources?.[0]?.title === 'Omni 文档'
        && rByName.get('deep_search')?.ok === true
        && (rByName.get('deep_search')?.detail?.sources ?? [])[0]?.url === 'https://omni.example/deep'
        && rByName.get('image_search')?.ok === true
        && (rByName.get('image_search')?.detail?.sources ?? [])[0]?.title === '图片结果'
        && rByName.get('web_open')?.ok === true
        && (rByName.get('web_open')?.detail?.sources ?? [])[0]?.url === 'https://omni.example/docs'
        && rByName.get('web_find')?.ok === true
        && rByName.get('web_read_link')?.ok === true
        && rAnswer.includes('已完成搜索与阅读。[citation:1][citation:5]')
        && rCitations.length === 2 && rCitations[0]?.url === 'https://omni.example/docs' && rCitations[1]?.url === 'https://cite-only.example/page' && rCitations[1]?.title === '引用新页'
        && ofType(sse, 'title').some((e) => e.sessionId === rSid && e.title === 'DeepSeek 服务端工具测试')
        && rUsage?.prompt === 140 && rUsage?.completion === 42 && rUsage?.cached === 20
        && rRunEnd?.reason === 'completed',
      `send=${rSend1.status} names=${JSON.stringify(rNames)} results=${JSON.stringify(rResults.map((x) => [x.seq, x.ok, (x.detail?.sources ?? []).length]))} answer=${rAnswer} usage=${JSON.stringify(rUsage)} end=${JSON.stringify(rRunEnd)} titles=${JSON.stringify(ofType(sse, 'title').filter((e) => e.sessionId === rSid))}`);

    const rReq1Raw = await (await fetch(`http://127.0.0.1:${MOCK_PORT}/__mock/last-anthropic`)).json();
    const rReq1 = rReq1Raw.request ?? {};
    const rReq1Tools = Array.isArray(rReq1.tools) ? rReq1.tools : [];
    check('R3 /anthropic/v1/messages 请求形状：system/thinking/models 服务端工具 + 客户端工具 + safety_check=high',
      rReq1Raw.count >= 1
        && rReq1.model === 'deepseek-v4-pro'
        && typeof rReq1.system === 'string' && rReq1.system.length > 0
        && rReq1.thinking?.type === 'enabled'
        && rReq1.safety_check?.level === 'high'
        && rReq1Tools.some((t: any) => t.type === 'deepseek_web_search' && t.name === 'deepseek_web_search')
        && rReq1Tools.some((t: any) => t.type === 'deepseek_read_url' && t.name === 'deepseek_read_url')
        && rReq1Tools.some((t: any) => t.name === 'read_file' && t.input_schema)
        && Array.isArray(rReq1.messages) && rReq1.messages[0]?.role === 'user'
        && JSON.stringify(rReq1.messages).includes('搜索 omni 并读链接'),
      `count=${rReq1Raw.count} keys=${Object.keys(rReq1)} model=${rReq1.model} tools=${JSON.stringify(rReq1Tools.map((t: any) => t.name || t.type))} thinking=${JSON.stringify(rReq1.thinking)} safety=${JSON.stringify(rReq1.safety_check)}`);

    const rHist1 = await (await fetch(`${BASE}/api/sessions/${rSid}/messages`)).json();
    const rAssist = [...(rHist1.messages ?? [])].reverse().find((m: any) => m.role === 'assistant');
    const rServerBlocks = Array.isArray(rAssist?.serverTools) ? rAssist.serverTools : [];
    const rReadUse = rServerBlocks.find((b: any) => b.type === 'server_tool_use' && b.kind === 'read_link');
    const rReadRes = rServerBlocks.find((b: any) => b.type === 'web_fetch_tool_result' && b.kind === 'read_link');
    const rAssistCitations = Array.isArray(rAssist?.citations) ? rAssist.citations : [];
    check('R4 历史回放元数据：assistant.serverTools 持久化 12 个服务端块（含 read_link 调用与 signature 结果）+ 正文含 [citation:1][citation:5] + citations 持久化 + 会话标题落盘',
      rServerBlocks.length === 12
        && rReadUse?.name === 'deepseek_read_url'
        && rReadRes?.signature === 'mock-read-sig'
        && rAssist?.serverTools === rServerBlocks
        && String(rAssist?.content ?? '').includes('[citation:1][citation:5]')
        && rAssistCitations.length === 2 && rAssistCitations[1]?.url === 'https://cite-only.example/page' && rAssistCitations[1]?.title === '引用新页'
        && rHist1.meta?.title === 'DeepSeek 服务端工具测试'
        && (await (await fetch(`${BASE}/api/sessions`)).json()).some((x: any) => x.id === rSid && x.title === 'DeepSeek 服务端工具测试'),
      `blocks=${rServerBlocks.length} types=${JSON.stringify(rServerBlocks.map((b: any) => b.type + (b.kind ? ':' + b.kind : '')))} content=${JSON.stringify(rAssist?.content)} meta=${JSON.stringify(rHist1.meta)}`);

    // 第二轮：历史 read_link 调用/签名结果原样回传；搜索结果不回传（对齐 DeepSeek chat-demo reply.ts）
    const rEndBase2 = ofType(sse, 'run.end').filter((e) => e.sessionId === rSid).length;
    const rSend2 = await post(WEB_PORT, `/api/sessions/${rSid}/messages`, { text: '继续追问' });
    await waitFor(() => Promise.resolve(ofType(sse, 'run.end').filter((e) => e.sessionId === rSid).length > rEndBase2), 25000, 'R5 第二轮回合结束');
    const rReq2Raw = await (await fetch(`http://127.0.0.1:${MOCK_PORT}/__mock/last-anthropic`)).json();
    const rReq2 = rReq2Raw.request ?? {};
    const rReq2Msgs = Array.isArray(rReq2.messages) ? rReq2.messages : [];
    const rReq2Assist = rReq2Msgs.find((m: any) => m.role === 'assistant' && Array.isArray(m.content));
    const rReq2Blocks = Array.isArray(rReq2Assist?.content) ? rReq2Assist.content : [];
    const rReq2ReadUse = rReq2Blocks.find((b: any) => b.type === 'server_tool_use' && b.kind === 'read_link');
    const rReq2ReadRes = rReq2Blocks.find((b: any) => b.type === 'web_fetch_tool_result' && b.kind === 'read_link');
    const rReq2Json = JSON.stringify(rReq2Msgs);
    check('R5 第二轮请求 read_link 历史回传：保留调用+signature 结果，搜索/深搜/图搜等历史服务端块不回传',
      rSend2.status === 202
        && rReq2Raw.count >= rReq1Raw.count + 1
        && rReq2Assist !== undefined
        && rReq2ReadUse?.id === 'srvtoolu_rl_6_0123456789abcdef0123456789abcdef'
        && rReq2ReadUse?.input?.url === 'https://omni.example/read'
        && rReq2ReadRes?.signature === 'mock-read-sig'
        && !rReq2Json.includes('srvtoolu_s_1_')
        && !rReq2Json.includes('srvtoolu_ds_2_')
        && !rReq2Json.includes('srvtoolu_is_3_')
        && !rReq2Json.includes('[citation:1]')
        && !rReq2Json.includes('cite-only.example')
        && rReq2Json.includes('继续追问'),
      `send=${rSend2.status} count=${rReq2Raw.count} assistBlocks=${JSON.stringify(rReq2Blocks.map((b: any) => b.type + (b.kind ? ':' + b.kind : '')))} jsonHasSearch=${rReq2Json.includes('srvtoolu_s_1_')} jsonHasCitation=${rReq2Json.includes('[citation:1]')}`);

    // R6：fallback 回退链跨协议（Chat 主模型 503 → anthropic 备用端点成功，server_tool_use 全链路）
    const swFailPrimary = await post(WEB_PORT, '/api/settings', { model: 'mock-primary-fail' });
    const rReqBeforeFail = (await (await fetch(`http://127.0.0.1:${MOCK_PORT}/__mock/last-anthropic`)).json()).count;
    await post(MOCK_PORT, '/__mock/config', { failModel: 'mock-primary-fail' });
    const failSess = await post(WEB_PORT, '/api/sessions', {});
    const failSid: string = failSess.json.id;
    const failEndBefore = ofType(sse, 'run.end').filter((e) => e.sessionId === failSid).length;
    const failSend = await post(WEB_PORT, `/api/sessions/${failSid}/messages`, { text: '主模型失败后回退 anthropic 端点' });
    await waitFor(() => Promise.resolve(ofType(sse, 'run.end').filter((e) => e.sessionId === failSid).length > failEndBefore), 30000, 'R6 fallback 回退回合结束');
    const failAnswer = ofType(sse, 'answer.chunk').filter((e) => e.sessionId === failSid).map((e) => e.text).join('');
    const failMeta = ofType(sse, 'meta.add').filter((e) => e.sessionId === failSid).map((e) => String(e.text || ''));
    const failStarts = ofType(sse, 'tool.start').filter((e) => e.sessionId === failSid).map((e) => e.name);
    const failReqAfter = await (await fetch(`http://127.0.0.1:${MOCK_PORT}/__mock/last-anthropic`)).json();
    await post(MOCK_PORT, '/__mock/config', { failModel: '' });
    check('R6 fallback 跨协议回退：Chat 主模型 503 → 自动回退 anthropic 备用端点（meta 提示 + server_tool_use 桥接 + 标题/回答）',
      swFailPrimary.status === 200 && swFailPrimary.json.model === 'mock-primary-fail'
        && failSend.status === 202
        && failMeta.some((t) => t.includes('已回退到备用模型 deepseek-v4-pro'))
        && failAnswer.includes('已完成搜索与阅读。')
        && failStarts.includes('web_search')
        && failReqAfter.count > rReqBeforeFail
        && failReqAfter.request?.model === 'deepseek-v4-pro',
      `switch=${swFailPrimary.status}/${swFailPrimary.json.model} send=${failSend.status} meta=${JSON.stringify(failMeta)} answer=${failAnswer} starts=${JSON.stringify(failStarts)} reqCount=${rReqBeforeFail}->${failReqAfter.count} model=${failReqAfter.request?.model}`);

    // R7：anthropic 协议客户端 tool_use + 子代理（delegate 走 anthropic 协议）+ tool_result 回传
    const swBackAnthropic = await post(WEB_PORT, '/api/settings', { model: 'deepseek-v4-pro' });
    await post(MOCK_PORT, '/__mock/config', { anthropicDelegate: true });
    const rReqBeforeDel = (await (await fetch(`http://127.0.0.1:${MOCK_PORT}/__mock/last-anthropic`)).json()).count;
    const delSess = await post(WEB_PORT, '/api/sessions', {});
    const delSid: string = delSess.json.id;
    const delEndBefore = ofType(sse, 'run.end').filter((e) => e.sessionId === delSid).length;
    const delSend = await post(WEB_PORT, `/api/sessions/${delSid}/messages`, { text: '委派子代理核对 anthropic 协议' });
    await waitFor(() => Promise.resolve(ofType(sse, 'run.end').filter((e) => e.sessionId === delSid).length > delEndBefore), 25000, 'R7 子代理 anthropic 回合结束');
    const delAnswer = ofType(sse, 'answer.chunk').filter((e) => e.sessionId === delSid).map((e) => e.text).join('');
    const delStarts = ofType(sse, 'tool.start').filter((e) => e.sessionId === delSid).map((e) => e.name);
    const delReq = await (await fetch(`http://127.0.0.1:${MOCK_PORT}/__mock/last-anthropic`)).json();
    const delRequests: any[] = Array.isArray(delReq.requests) ? delReq.requests : [];
    const delSubRequest = delRequests.find((r: any) => JSON.stringify(r.messages ?? []).includes('你是 Omni 的子代理'));
    const delResultRequest = delRequests.find((r: any) => JSON.stringify(r.messages ?? []).includes('SUBAGENT-ANTHROPIC-OK'));
    await post(MOCK_PORT, '/__mock/config', { anthropicDelegate: false });
    check('R7 anthropic 客户端 tool_use + delegate 子代理 anthropic 协议 + tool_result 回传：主→子→主三轮完成',
      swBackAnthropic.status === 200 && delSend.status === 202
        && delStarts.includes('delegate')
        && delAnswer.includes('MAIN-DELEGATE-DONE:') && delAnswer.includes('SUBAGENT-ANTHROPIC-OK')
        && delReq.count >= rReqBeforeDel + 3
        && !!delSubRequest
        && !!delResultRequest
        && delResultRequest.model === 'deepseek-v4-pro',
      `switch=${swBackAnthropic.status} send=${delSend.status} starts=${JSON.stringify(delStarts)} answer=${delAnswer} count=${rReqBeforeDel}->${delReq.count} sub=${!!delSubRequest} resultReq=${!!delResultRequest} reqs=${JSON.stringify(delRequests.map((r: any) => ({ model: r.model, sys: String(r.system || '').slice(0, 24), msgs: (r.messages ?? []).length })))}`);

    // 清理探针在仓库 .omni 下产生的空元数据（.omni 被 gitignore）
    try { rmSync(path.join(wtRoot, '.omni', 'worktrees'), { recursive: true, force: true }); } catch { /* ignore */ }
    try { rmSync(path.join(wtRoot, '.omni', 'worktrees.json'), { force: true }); } catch { /* ignore */ }
    try { rmSync(path.join(wtRoot, '.omni'), { recursive: false }); } catch { /* non-empty/keep */ }
    try { process.chdir(wtRepoBefore); } catch { /* ignore */ }

    console.log('');
    if (failCount === 0) {
      console.log(`probe-web ✓ 全部通过（${MOCK_PORT} mock · ${WEB_PORT} web）`);
    } else {
      console.error(`probe-web ✗ ${failCount} 项失败`);
    }
  } finally {
    sse?.abort();
    killTree(web);
    killTree(mock);
    rmSync(XDG, { recursive: true, force: true });
  }
  process.exit(failCount === 0 ? 0 : 1);
}

// 顶层入口
main().catch((e) => {
  console.error('probe-web 崩溃：', e);
  process.exit(1);
});
