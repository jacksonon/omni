/**
 * 真实 Chrome headless 探针（Omni Web + mock 后端）：
 * 使用系统 Chrome（CHROME_PATH 可覆盖）通过 CDP 加载真实 `omni web --local` 页面，验证
 * 模型/状态渲染、真实发送消息与流式回答/工具卡渲染、[citation:N] 角标计算样式与标题提示、
 * 以及页面无异常/无 console.error。与 `probe-web-ui.cjs`（隔离 Electron DOM harness）互补。
 * 用法：npm run probe:web:browser
 */
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CHROME = process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const TMP = mkdtempSync(path.join(os.tmpdir(), 'omni-real-browser-'));
const XDG = path.join(TMP, 'xdg');
mkdirSync(XDG, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const freePort = () => new Promise((resolve, reject) => {
  const s = net.createServer();
  s.once('error', reject);
  s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
});

function killTree(child) {
  if (!child?.pid) return;
  try { process.kill(-child.pid, 'SIGKILL'); } catch { try { child.kill('SIGKILL'); } catch {} }
}

async function main() {
  const mockPort = await freePort();
  const webPort = await freePort();
  const cdpPort = await freePort();
  const mock = spawn(process.execPath, [path.join(ROOT, 'scripts/mock-server.mjs')], {
    env: { ...process.env, PORT: String(mockPort) }, stdio: 'ignore', detached: true,
  });
  let web = null, chrome = null;
  try {
    for (let i = 0; i < 100; i++) {
      try { const r = await fetch(`http://127.0.0.1:${mockPort}/__mock/config`, { method: 'POST', body: '{}' }); if (r.ok) break; } catch {}
      await sleep(100);
    }
    const configFile = path.join(XDG, 'omni', 'probe-omni.json');
    mkdirSync(path.dirname(configFile), { recursive: true });
    writeFileSync(configFile, '{}\n');
    const tsk = path.join(ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs');
    web = spawn(process.execPath, [tsk, path.join(ROOT, 'src/index.ts'), 'web', '--local', '--no-open', '--port', String(webPort)], {
      cwd: ROOT,
      env: { ...process.env, XDG_CONFIG_HOME: XDG, OMNI_CONFIG: configFile, OMNI_BASE_URL: `http://127.0.0.1:${mockPort}/v1`, OMNI_API_KEY: 'sk-mock', OMNI_MODEL: 'mock-model' },
      stdio: 'ignore', detached: true,
    });
    let webUp = false;
    for (let i = 0; i < 250; i++) {
      try { const r = await fetch(`http://127.0.0.1:${webPort}/api/status`); if (r.ok) { webUp = true; break; } } catch {}
      await sleep(100);
    }
    if (!webUp) throw new Error('web server did not start');
    const userDataDir = path.join(TMP, 'chrome');
    chrome = spawn(CHROME, [
      '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
      '--remote-debugging-port=' + cdpPort, '--user-data-dir=' + userDataDir,
      '--window-size=1280,900', 'about:blank',
    ], { stdio: 'ignore', detached: true });
    let version = null;
    for (let i = 0; i < 150; i++) {
      try {
        const r = await fetch(`http://127.0.0.1:${cdpPort}/json/version`);
        if (r.ok) { version = await r.json(); break; }
      } catch {}
      await sleep(100);
    }
    if (!version) throw new Error('Chrome CDP did not start');
    console.log('chrome:', version.Browser);
    const target = await (await fetch(`http://127.0.0.1:${cdpPort}/json/new?${encodeURIComponent(`http://127.0.0.1:${webPort}/`)}`, { method: 'PUT' })).json();
    const ws = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => { ws.addEventListener('open', resolve); ws.addEventListener('error', reject); });
    let nextId = 1;
    const pending = new Map();
    const errors = [];
    const consoleErrors = [];
    ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(String(ev.data));
      if (msg.id && pending.has(msg.id)) {
        const { resolve, reject } = pending.get(msg.id); pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message)); else resolve(msg.result);
      } else if (msg.method === 'Runtime.exceptionThrown') {
        errors.push(msg.params?.exceptionDetails?.exception?.description || msg.params?.exceptionDetails?.text || 'exception');
      } else if (msg.method === 'Runtime.consoleAPICalled' && msg.params?.type === 'error') {
        consoleErrors.push((msg.params.args || []).map((a) => a.value ?? a.description ?? '').join(' '));
      }
    });
    const send = (method, params = {}) => new Promise((resolve, reject) => {
      const id = nextId++;
      pending.set(id, { resolve, reject });
      ws.send(JSON.stringify({ id, method, params }));
    });
    const evalJs = async (expression) => {
      const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
      if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
      return r.result?.value;
    };
    await send('Runtime.enable');
    await send('Page.enable');
    await send('Page.navigate', { url: `http://127.0.0.1:${webPort}/` });
    let ready = false;
    for (let i = 0; i < 150; i++) {
      ready = await evalJs(`Boolean(document.querySelector('#input') && document.querySelector('#composer-model-label')?.textContent && document.querySelector('#composer-model-label')?.textContent !== '—')`).catch(() => false);
      if (ready) break;
      await sleep(100);
    }
    if (!ready) throw new Error('Web UI did not become ready in Chrome');
    const info = await evalJs(`({ title: document.title, model: document.querySelector('#composer-model-label')?.textContent, hasEventSource: typeof EventSource, ua: navigator.userAgent })`);
    console.log('ui-ready:', JSON.stringify(info));

    // Send a real UI message and wait for mock streamed answer + tool card
    const sent = await evalJs(`(() => {
      const input = document.querySelector('#input');
      input.value = '真实浏览器冒烟测试';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      document.querySelector('#btn-send')?.click();
      return true;
    })()`);
    if (!sent) throw new Error('failed to click send');
    let answer = '';
    let toolCount = 0;
    for (let i = 0; i < 200; i++) {
      const st = await evalJs(`({ answer: [...document.querySelectorAll('#messages .msg.assistant .md-body')].map(x=>x.textContent).join('\\n'), tools: document.querySelectorAll('#messages .explored-block, #messages .tool-card').length, running: Boolean(document.querySelector('#send-ring:not(.hidden)')) })`).catch(() => ({}));
      answer = st.answer || '';
      toolCount = st.tools || 0;
      if (answer.includes('任务完成')) break;
      await sleep(100);
    }
    console.log('chat-smoke:', JSON.stringify({ hasAnswer: answer.includes('任务完成'), toolCount, answer: answer.slice(0, 120) }));
    if (!answer.includes('任务完成')) throw new Error('assistant answer not rendered in real Chrome: ' + answer);

    // Real Chrome citation badge rendering + computed style (DeepSeek parity)
    const cite = await evalJs(`(() => {
      clearMessages();
      const area = replyTimelineArea('real-cite', { streaming: false, hasResponse: true });
      area.registerSources([{ url: 'https://real.example/doc', title: '真实浏览器来源' }]);
      const b = assistantBlock('real-cite', { sources: area.sources });
      b._streaming = false;
      b._text = '真实浏览器正文[citation:1]完成';
      b.paint();
      const badge = document.querySelector('#messages .citation-badge');
      const cs = badge ? getComputedStyle(badge) : null;
      return { count: document.querySelectorAll('.citation-badge').length, text: badge?.textContent, title: badge?.title, display: cs?.display, color: cs?.color, cursor: cs?.cursor };
    })()`);
    console.log('citation-smoke:', JSON.stringify(cite));
    if (cite.count !== 1 || cite.text !== '1' || !cite.title?.includes('真实浏览器来源') || cite.display === 'none') throw new Error('citation badge failed in real Chrome');

    // Real Chrome MCP gap notice: SSE mcp.gap → toast + timeline meta line
    const gapUi = await evalJs(`(() => {
      clearMessages();
      state.session = 's-real-gap';
      state.sessions = [{ id: 's-real-gap', title: 'Gap', project: '/fixture', messages: 1 }];
      state.language = 'zh';
      document.querySelectorAll('#notifications .notify').forEach(n => n.remove());
      bus.emit('mcp.gap', { server: 'mockmcp', event: 'job.replay', cursor: 'c2', source: 'poll', truncated: true, text: 'MCP 事件流出现缺口：mockmcp/job.replay（可能丢失事件）' });
      return {
        meta: document.querySelector('#messages .meta-line')?.textContent || '',
        toast: document.querySelector('#notifications .notify-text')?.textContent || '',
      };
    })()`);
    console.log('mcp-gap-smoke:', JSON.stringify(gapUi));
    if (!gapUi.meta.includes('MCP 事件流出现缺口：mockmcp/job.replay') || !gapUi.toast.includes('MCP 事件流出现缺口：mockmcp/job.replay')) {
      throw new Error('MCP gap toast/timeline failed in real Chrome');
    }

    // Real Chrome approval UI flow: automation code action (ask 档位) → approval card once / deny+feedback / remember session
    const webBase = `http://127.0.0.1:${webPort}`;
    const api = async (p, opts = {}) => {
      const r = await fetch(`${webBase}${p}`, {
        method: opts.method || 'GET',
        headers: opts.body !== undefined ? { 'content-type': 'application/json' } : undefined,
        body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
      });
      return { status: r.status, json: await r.json().catch(() => ({})) };
    };
    const prevStatus = await api('/api/status');
    const prevPerm = typeof prevStatus.json.permission === 'string' ? prevStatus.json.permission : 'safe';
    await api('/api/settings', { method: 'POST', body: { permission: 'ask' } });
    const sess = await api('/api/sessions', { method: 'POST', body: {} });
    const sid = sess.json.id;
    await evalJs(`(() => {
      clearMessages();
      state.session = ${JSON.stringify(sid)};
      state.sessions = [{ id: ${JSON.stringify(sid)}, title: 'Browser Approval', project: '/fixture', messages: 0 }];
      state.language = 'zh';
    })()`);
    const auto = await api('/api/automations', {
      method: 'POST',
      body: {
        name: 'browser-approval', directory: ROOT, sessionId: sid,
        trigger: { type: 'event', server: 'probe-browser', event: 'go' },
        action: {
          type: 'code',
          code: "const out = await tools.run_command({ command: 'echo browser-approval' }); return { state: { out } };",
          permissions: ['execute'],
        },
      },
    });
    const autoId = auto.json.automation?.id;
    if (auto.status !== 201 || !autoId) throw new Error('failed to create browser approval automation: ' + JSON.stringify(auto));
    const triggerEvent = (id) => fetch(`${webBase}/api/automations/events`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ server: 'probe-browser', event: 'go', args: {}, id }),
    }).then(async (r) => r.json());
    const waitCard = async (timeoutMs = 8000) => {
      const t0 = Date.now();
      for (;;) {
        const st = await evalJs(`(() => {
          const card = document.querySelector('#interaction-stack .interaction-card.approval');
          return card ? { text: card.textContent || '', summary: card.querySelector('.ic-meta')?.textContent || '', buttons: [...card.querySelectorAll('button')].map(b => b.textContent || '') } : null;
        })()`);
        if (st) return st;
        if (Date.now() - t0 > timeoutMs) throw new Error('approval card did not appear in real Chrome');
        await sleep(80);
      }
    };
    const waitCardGone = async (timeoutMs = 5000) => {
      const t0 = Date.now();
      for (;;) {
        const visible = await evalJs(`Boolean(document.querySelector('#interaction-stack .interaction-card.approval'))`);
        if (!visible) return;
        if (Date.now() - t0 > timeoutMs) throw new Error('approval card did not disappear in real Chrome');
        await sleep(80);
      }
    };
    // 1) allow once
    const trig1P = triggerEvent('rb-evt-1');
    const card1 = await waitCard();
    const clickedAllow = await evalJs(`(() => { const b = document.querySelector('#interaction-stack .interaction-card.approval button.primary'); if (!b) return false; b.click(); return true; })()`);
    const trig1 = await trig1P;
    await waitCardGone();
    const approvedOut = String(trig1.fired?.find((r) => r.id === autoId)?.state?.out ?? '');
    // 2) deny + feedback
    const trig2P = triggerEvent('rb-evt-2');
    const card2 = await waitCard();
    const clickedDeny = await evalJs(`(() => {
      const card = document.querySelector('#interaction-stack .interaction-card.approval');
      const toggle = [...card.querySelectorAll('button.danger')].find(b => (b.textContent || '').includes('拒绝并说明'));
      if (!toggle) return false;
      toggle.click();
      const input = card.querySelector('.approval-feedback-input');
      input.value = '浏览器拒绝说明';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      const submit = card.querySelector('.approval-feedback .danger');
      if (!submit) return false;
      submit.click();
      return true;
    })()`);
    const trig2 = await trig2P;
    await waitCardGone();
    const deniedOut = String(trig2.fired?.find((r) => r.id === autoId)?.state?.out ?? '');
    // 3) remember session
    const trig3P = triggerEvent('rb-evt-3');
    const card3 = await waitCard();
    const clickedRemember = await evalJs(`(() => { const card = document.querySelector('#interaction-stack .interaction-card.approval'); const b = card?.querySelector('button.secondary-button'); if (!b) return false; b.click(); return true; })()`);
    const trig3 = await trig3P;
    await waitCardGone();
    const rememberedOut = String(trig3.fired?.find((r) => r.id === autoId)?.state?.out ?? '');
    // 4) remembered: no approval card, executes directly
    const trig4 = await triggerEvent('rb-evt-4');
    await sleep(250);
    const cardAfterRemember = await evalJs(`Boolean(document.querySelector('#interaction-stack .interaction-card.approval'))`);
    const cachedOut = String(trig4.fired?.find((r) => r.id === autoId)?.state?.out ?? '');
    await api(`/api/automations/${encodeURIComponent(autoId)}/delete`, { method: 'POST', body: {} });
    await api('/api/settings', { method: 'POST', body: { permission: prevPerm } });
    const approvalSmoke = {
      created: auto.status, allowClicked: clickedAllow, cardSummary: card1.summary,
      approvedOut, denyClicked: clickedDeny, deniedOut, rememberClicked: clickedRemember,
      rememberedOut, cardAfterRemember, cachedOut,
    };
    console.log('approval-smoke:', JSON.stringify(approvalSmoke));
    if (!clickedAllow || approvedOut !== 'browser-approval') throw new Error('real Chrome approval allow failed: ' + JSON.stringify(approvalSmoke));
    if (!clickedDeny || !deniedOut.startsWith('已拦截：') || !deniedOut.includes('浏览器拒绝说明')) throw new Error('real Chrome approval deny+feedback failed: ' + JSON.stringify(approvalSmoke));
    if (!clickedRemember || rememberedOut !== 'browser-approval') throw new Error('real Chrome approval remember failed: ' + JSON.stringify(approvalSmoke));
    if (cardAfterRemember || cachedOut !== 'browser-approval') throw new Error('real Chrome remembered approval did not bypass card: ' + JSON.stringify(approvalSmoke));
    console.log('real-browser-check: PASS');
    console.log('page-errors:', JSON.stringify(errors));
    console.log('console-errors:', JSON.stringify(consoleErrors));
    if (errors.length > 0) throw new Error('page exceptions: ' + errors.join('; '));
    ws.close();
  } finally {
    killTree(chrome);
    killTree(web);
    killTree(mock);
    await sleep(300);
    rmSync(TMP, { recursive: true, force: true });
  }
}

main().catch((err) => { console.error('real-browser-check: FAIL', err); process.exitCode = 1; });
