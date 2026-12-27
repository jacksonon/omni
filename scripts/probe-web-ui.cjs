/** Web/Electron 输入与浮层回归：真实 DOM、隔离 API/profile，不连接用户 broker。 */
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const assert = require('node:assert/strict');
const ROOT = path.resolve(__dirname, '..');
if (!process.versions.electron) {
  const { spawn } = require('node:child_process');
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  const child = spawn(require('electron'), [__filename], { env, stdio: 'inherit' });
  child.on('exit', code => { process.exitCode = code ?? 1; });
} else {
  const http = require('node:http');
  const { app, BrowserWindow, ipcMain } = require('electron');
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'omni-web-ui-'));
  app.setPath('userData', temp);
  app.disableHardwareAcceleration();
  const calls = [], sockets = new Set();
  const fileRequests = [];
  const sentMessages = [];
  const settingsPosts = [];
  const historyImports = [];
  const stashPushes = [];
  const exportRequests = [];
  const forkRequests = [];
  const interactionPosts = [];
  const worktreeCreates = [];
  const worktreeRemoves = [];
  const sessionWorkspacePosts = [];
  const sessionCreates = [];
  const workspacePosts = [];
  const uiSessionCwds = new Map();
  const uiNotifications = [];
  let uiNotifSeq = 0;
  const notificationPosts = [];
  const notificationReadPosts = [];
  let notificationClearReads = 0;
  const customCommandPosts = [];
  const uiAutomations = [];
  const automationPosts = [];
  let uiAutoSeq = 0;
  const uiWorktrees = [
    { name: 'feat-login', branch: 'omni/feat-login', path: '/wt/feat-login', root: '/fixture', createdAt: 1000, dirty: false, current: false },
    { name: 'wip-bug', branch: 'omni/wip-bug', path: '/wt/wip-bug', root: '/fixture', createdAt: 2000, dirty: true, current: false },
  ];
  const forkSessions = [];
  const uiTimelineFixture = {
    meta: { title: 'Timeline' },
    writeDiffs: {},
    messages: [
      { role: 'user', content: '搜索 TypeScript 文档' },
      {
        role: 'assistant',
        content: '最终回答',
        reasoning: '先搜索 TypeScript 官方文档',
        reasoningMs: 3000,
        tool_calls: [{ id: 'tc-search', type: 'function', function: { name: 'web_search', arguments: '{"query":"typescript docs"}' } }],
      },
      {
        role: 'tool',
        tool_call_id: 'tc-search',
        content: [
          '1. TypeScript 官方文档',
          '   https://www.typescriptlang.org/docs/',
          '   TypeScript 语言官方文档首页',
          '',
          '2. microsoft/TypeScript',
          '   https://github.com/microsoft/TypeScript',
          '   TypeScript is a language',
        ].join('\n'),
      },
    ],
  };
  const uiForkFixture = {
    meta: { title: 'ForkSrc' },
    writeDiffs: {},
    messages: [
      { role: 'user', content: 'first question' },
      { role: 'assistant', content: 'first answer' },
      {
        role: 'user',
        content: [
          { type: 'text', text: 'second question' },
          { type: 'text', text: '【附件：note.txt】\nhello' },
          { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } },
        ],
      },
      { role: 'assistant', content: 'second answer' },
    ],
  };
  let uiInbox = [];
  let uiStash = [];
  let uiSeq = 0;
  let historyExportHits = 0;
  let filePlans = {};
  let createdSessions = 0;
  let failSettings = false;
  const petSnap = { version: 1, tasks: [], pets: [{ id: 'omni-dog', name: 'Omni 小狗', rows: 0, url: '' }, { id: 'omni', name: 'Omni 小猫', rows: 0, url: '' }], settings: { enabled: false, selected: 'omni-dog' } };
  const status = { version: 'probe', cwd: '/fixture', language: 'zh', webTheme: 'light', themeName: 'opencode', model: 'model-a',
    models: [{ name: 'model-a' }, { name: 'model-b' }], tools: [], permission: 'safe',
    reasoningEffortOptions: ['low', 'medium', 'high', 'max'], reasoningEffort: 'medium', contextLimit: 64000 };
  const server = http.createServer((req, res) => {
    const route = new URL(req.url, 'http://probe').pathname.replace(/^\/w\/[a-f0-9]+/, '');
    const json = (data, code = 200) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(data)); };
    calls.push(req.url);
    if (route === '/api/events' || route === '/_omni/pet/events') {
      res.writeHead(200, { 'content-type': 'text/event-stream' }); res.write(': ready\n\n'); return;
    }
    if (route === '/__probe/notifications/reset' && req.method === 'POST') {
      uiNotifications.length = 0;
      uiNotifSeq = 0;
      notificationPosts.length = 0;
      notificationReadPosts.length = 0;
      notificationClearReads = 0;
      return json({ ok: true });
    }
    if (route === '/api/notifications' && req.method === 'GET') return json({ notifications: uiNotifications });
    if (route === '/api/notifications' && req.method === 'POST') {
      let body = '';
      req.on('data', chunk => { body += chunk; });
      req.on('end', () => {
        let data = {};
        try { data = JSON.parse(body || '{}'); } catch { /* ignore */ }
        notificationPosts.push(data);
        const text = String(data.text || '').trim();
        if (!text) return json({ error: '通知内容不能为空' }, 400);
        const key = typeof data.key === 'string' && data.key ? data.key : undefined;
        let existing = key ? uiNotifications.find(n => n.key === key) : null;
        let created = false;
        let changed = false;
        if (existing) {
          if (data.read === true && !existing.read) { existing.read = true; changed = true; }
        } else {
          existing = {
            id: ++uiNotifSeq,
            category: typeof data.category === 'string' ? data.category : 'info',
            sessionId: typeof data.sessionId === 'string' ? data.sessionId : null,
            sessionTitle: typeof data.sessionTitle === 'string' ? data.sessionTitle : '',
            text,
            ts: Number.isFinite(data.ts) ? Number(data.ts) : Date.now(),
            read: data.read === true,
            ...(typeof data.refId === 'string' && data.refId ? { refId: data.refId } : {}),
            ...(key ? { key } : {}),
            ...(typeof data.notifKey === 'string' ? { notifKey: data.notifKey } : {}),
            ...(data.notifParams && typeof data.notifParams === 'object' ? { notifParams: data.notifParams } : {}),
          };
          uiNotifications.unshift(existing);
          if (uiNotifications.length > 80) uiNotifications.length = 80;
          created = true;
        }
        json({ ok: true, created, changed, notification: existing, notifications: uiNotifications }, created ? 201 : 200);
      });
      return;
    }
    if (route === '/api/notifications/read' && req.method === 'POST') {
      let body = '';
      req.on('data', chunk => { body += chunk; });
      req.on('end', () => {
        let data = {};
        try { data = JSON.parse(body || '{}'); } catch { /* ignore */ }
        notificationReadPosts.push(data);
        let changed = 0;
        for (const n of uiNotifications) {
          if (n.read) continue;
          const matched = data.all === true
            || (Number.isFinite(data.id) && n.id === Number(data.id))
            || (typeof data.key === 'string' && data.key && n.key === data.key)
            || (typeof data.refId === 'string' && data.refId && n.refId === data.refId)
            || (typeof data.sessionId === 'string' && data.sessionId && n.sessionId === data.sessionId);
          if (matched) { n.read = true; changed++; }
        }
        json({ ok: true, changed, notifications: uiNotifications });
      });
      return;
    }
    if (route === '/api/notifications/clear-read' && req.method === 'POST') {
      const before = uiNotifications.length;
      for (let i = uiNotifications.length - 1; i >= 0; i--) {
        if (uiNotifications[i].read) uiNotifications.splice(i, 1);
      }
      notificationClearReads++;
      json({ ok: true, removed: before - uiNotifications.length, notifications: uiNotifications });
      return;
    }
    if (route === '/api/status') {
      const sid = new URL(req.url, 'http://probe').searchParams.get('sessionId');
      if (sid && uiSessionCwds.has(sid)) return json({ ...status, cwd: uiSessionCwds.get(sid) });
      return json(status);
    }
    if (route === '/__probe/session-cwd' && req.method === 'POST') {
      let body = '';
      req.on('data', chunk => { body += chunk; });
      req.on('end', () => {
        try {
          const data = JSON.parse(body || '{}');
          if (typeof data.id === 'string' && typeof data.cwd === 'string') uiSessionCwds.set(data.id, data.cwd);
          json({ ok: true });
        } catch { json({ error: 'bad json' }, 400); }
      });
      return;
    }
    if (route === '/api/themes' && req.method === 'GET') {
      return json({
        active: status.themeName || 'opencode',
        themes: [
          { name: 'opencode', label: 'OpenCode', source: 'builtin' },
          {
            name: 'tokyonight', label: 'Tokyonight', source: 'builtin',
            dark: { bg: '#1a1b26', panel: '#24283b', surface: '#1f2335', text: '#c0caf5', primary: '#7aa2f7' },
            light: { bg: '#e1e2e7', panel: '#d0d5e3', surface: '#e9e9ed', text: '#273153', primary: '#2e7de9' },
          },
          {
            name: 'probe-forest', label: 'Probe Forest', source: 'global',
            dark: { bg: '#0b1e10', panel: '#16301c', text: '#e0ffe0', primary: '#44ff88' },
            light: { bg: '#f0fff4', panel: '#d8f0de', text: '#0b1e10', primary: '#1a7f4b' },
          },
        ],
      });
    }
    if (route === '/api/sessions' && req.method === 'POST') {
      let body = '';
      req.on('data', chunk => { body += chunk; });
      req.on('end', () => {
        let data = {};
        try { data = JSON.parse(body || '{}'); } catch { /* ignore */ }
        sessionCreates.push(data);
        const id = `probe-new-${++createdSessions}`;
        json({ id, ...(typeof data.cwd === 'string' ? { cwd: data.cwd } : {}) });
      });
      return;
    }
    if (route === '/api/sessions' && req.method === 'GET') return json(forkSessions);
    const messageMatch = route.match(/^\/api\/sessions\/([^/]+)\/messages$/);
    if (messageMatch && req.method === 'POST') {
      let body = '';
      req.on('data', chunk => { body += chunk; });
      req.on('end', () => {
        let data = {};
        try { data = JSON.parse(body || '{}'); } catch { /* ignore */ }
        sentMessages.push({ sessionId: decodeURIComponent(messageMatch[1]), text: data.text, editIndex: data.editIndex, regenerate: data.regenerate, continueIndex: data.continueIndex, selectBranch: data.selectBranch, requestId: data.requestId });
        json({ ok: true });
      });
      return;
    }
    if (messageMatch && req.method === 'GET') {
      const sid = decodeURIComponent(messageMatch[1]);
      if (sid === 's-timeline') return json(uiTimelineFixture);
      if (sid === 's-fork') return json(uiForkFixture);
      return json({ meta: { title: 'Session' }, messages: [], writeDiffs: {} });
    }
    const exportMatch = route.match(/^\/api\/sessions\/([^/]+)\/export$/);
    if (exportMatch && req.method === 'GET') {
      const sid = decodeURIComponent(exportMatch[1]);
      const q = new URL(req.url, 'http://probe').searchParams;
      const info = {
        sessionId: sid,
        format: q.get('format') || 'markdown',
        thinking: q.get('thinking'),
        tools: q.get('tools'),
        sanitize: q.get('sanitize'),
        location: q.get('location'),
      };
      exportRequests.push(info);
      if (info.location) {
        return json({
          ok: true,
          path: `/probe/exports/session-probe.${info.format === 'json' ? 'json' : 'md'}`,
          format: info.format,
          location: info.location,
        });
      }
      res.writeHead(200, { 'content-type': info.format === 'json' ? 'application/json; charset=utf-8' : 'text/markdown; charset=utf-8' });
      res.end(info.format === 'json' ? JSON.stringify({ format: 'omni-session', messages: [] }) : '# Export\n\nbody text');
      return;
    }
    const forkMatch = route.match(/^\/api\/sessions\/([^/]+)\/fork$/);
    if (forkMatch && req.method === 'POST') {
      let body = '';
      req.on('data', chunk => { body += chunk; });
      req.on('end', () => {
        let data = {};
        try { data = JSON.parse(body || '{}'); } catch { /* ignore */ }
        const sid = decodeURIComponent(forkMatch[1]);
        forkRequests.push({ sessionId: sid, body: data });
        const id = `probe-fork-${forkRequests.length}`;
        forkSessions.push({ id, title: `${sid}（分叉）`, project: '/fixture', messages: 0 });
        const prompt = data.beforeIndex === 2
          ? {
              text: 'second question',
              attachments: [
                { kind: 'text', name: 'note.txt', content: 'hello' },
                { kind: 'image', dataUrl: 'data:image/png;base64,AAAA' },
              ],
            }
          : undefined;
        json({ ok: true, id, ...(prompt ? { prompt } : {}) });
      });
      return;
    }
    if (route === '/api/snapshot') return json({ status, sessions: [], pending: [] });
    if (route === '/_omni/pet' || route === '/api/pet') return json(petSnap);
    if (route === '/api/pet/settings' && req.method === 'POST') {
      let body = '';
      req.on('data', chunk => { body += chunk; });
      req.on('end', () => {
        try {
          const patch = JSON.parse(body || '{}');
          if (typeof patch.enabled === 'boolean') petSnap.settings.enabled = patch.enabled;
          if (typeof patch.selected === 'string') petSnap.settings.selected = patch.selected;
        } catch { /* ignore */ }
        json(petSnap);
      });
      return;
    }
    if (route === '/api/settings') {
      let body = '';
      req.on('data', chunk => { body += chunk; });
      req.on('end', () => {
        let patch = {};
        try { patch = JSON.parse(body || '{}'); } catch { /* ignore */ }
        settingsPosts.push(patch);
        if (failSettings) { json({ error: 'probe settings rejected' }, 503); return; }
        if (typeof patch.reasoningEffort === 'string') status.reasoningEffort = patch.reasoningEffort;
        if (typeof patch.webSearch === 'boolean') status.webSearch = patch.webSearch;
        if (typeof patch.themeName === 'string') status.themeName = patch.themeName;
        if (typeof patch.model === 'string') status.model = patch.model;
        if (typeof patch.permission === 'string') status.permission = patch.permission;
        json(status);
      });
      return;
    }
    if (route === '/api/files') {
      const q = new URL(req.url, 'http://probe').searchParams.get('q') || '';
      fileRequests.push(q);
      const plan = filePlans[q];
      const delay = plan ? (plan.delay ?? 0) : 180;
      const items = plan ? (plan.items ?? []) : [{ name: 'fixture.ts', path: 'fixture.ts', isDir: false }];
      return setTimeout(() => {
        if (res.writableEnded || res.destroyed) return;
        if (plan && plan.error) {
          res.writeHead(500, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: plan.error }));
          return;
        }
        json(items);
      }, delay);
    }
    if (route === '/api/history/export' && req.method === 'GET') {
      historyExportHits++;
      res.writeHead(200, {
        'content-type': 'application/zip',
        'content-disposition': 'attachment; filename="omni_data-2026-12-26.zip"',
      });
      res.end(Buffer.from([0x50, 0x4b, 0x05, 0x06, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]));
      return;
    }
    if (route === '/api/history/import' && req.method === 'POST') {
      const chunks = [];
      req.on('data', (chunk) => chunks.push(chunk));
      req.on('end', () => {
        const body = Buffer.concat(chunks);
        historyImports.push({ bytes: body.length, contentType: req.headers['content-type'], head: [...body.subarray(0, 4)] });
        json({ ok: true, imported: 3 });
      });
      return;
    }
    if (route === '/api/stash' && req.method === 'GET') return json({ items: uiStash });
    if (route === '/api/stash' && req.method === 'POST') {
      let body = '';
      req.on('data', (chunk) => { body += chunk; });
      req.on('end', () => {
        let data = {};
        try { data = JSON.parse(body || '{}'); } catch { /* ignore */ }
        if (typeof data.text !== 'string' || !data.text.trim()) return json({ error: '暂存内容为空' }, 400);
        stashPushes.push(data.text);
        const entry = { id: `st-${++uiSeq}`, text: data.text, timestamp: Date.now(), ...(data.source ? { source: data.source } : {}) };
        uiStash = [entry, ...uiStash];
        json({ entry, items: uiStash });
      });
      return;
    }
    if (route.startsWith('/api/stash/') && req.method === 'DELETE') {
      const id = decodeURIComponent(route.slice('/api/stash/'.length));
      const idx = uiStash.findIndex((e) => e.id === id);
      const item = idx >= 0 ? uiStash.splice(idx, 1)[0] : null;
      if (!item) return json({ error: 'Stash 项不存在' }, 404);
      return json({ item, items: uiStash });
    }
    const inboxUiMatch = route.match(/^\/api\/sessions\/([^/]+)\/inbox(?:\/([^/]+))?(?:\/(take))?$/);
    if (inboxUiMatch) {
      const sub = inboxUiMatch[2] ? decodeURIComponent(inboxUiMatch[2]) : null;
      const isTake = inboxUiMatch[3] === 'take';
      if (!sub && req.method === 'GET') return json({ items: uiInbox });
      if (!sub && req.method === 'POST') {
        let body = '';
        req.on('data', (chunk) => { body += chunk; });
        req.on('end', () => {
          let data = {};
          try { data = JSON.parse(body || '{}'); } catch { /* ignore */ }
          const item = { id: `in-${++uiSeq}`, text: data.text || '', mode: data.mode === 'steer' ? 'steer' : 'queue', createdAt: Date.now() };
          uiInbox.push(item);
          json({ item, items: uiInbox }, 201);
        });
        return;
      }
      if (sub && isTake && req.method === 'POST') {
        const idx = uiInbox.findIndex((i) => i.id === sub);
        if (idx < 0) return json({ error: '队列项不存在或已被消费' }, 404);
        const [item] = uiInbox.splice(idx, 1);
        return json({ ok: true, item, items: uiInbox });
      }
      if (sub && !isTake && req.method === 'DELETE') {
        const idx = uiInbox.findIndex((i) => i.id === sub);
        if (idx < 0) return json({ error: '队列项不存在或已被消费' }, 404);
        const [item] = uiInbox.splice(idx, 1);
        return json({ ok: true, item, items: uiInbox });
      }
      if (sub === 'reorder' && req.method === 'POST') {
        let body = '';
        req.on('data', (chunk) => { body += chunk; });
        req.on('end', () => {
          let data = {};
          try { data = JSON.parse(body || '{}'); } catch { /* ignore */ }
          const ids = Array.isArray(data.ids) ? data.ids : [];
          const byId = new Map(uiInbox.map((i) => [i.id, i]));
          uiInbox = ids.map((id) => byId.get(id)).filter(Boolean);
          json({ ok: true, items: uiInbox });
        });
        return;
      }
      return json({ items: uiInbox });
    }
    if (route === '/api/commands' && req.method === 'GET') {
      return json({ commands: [{ name: 'hello', description: '自定义问候', source: 'config' }], errors: [] });
    }
    if (route === '/api/command' && req.method === 'POST') {
      let body = '';
      req.on('data', chunk => { body += chunk; });
      req.on('end', () => {
        let data = {};
        try { data = JSON.parse(body || '{}'); } catch { /* ignore */ }
        customCommandPosts.push(data);
        const cmd = String(data.command || '');
        if (cmd.startsWith('/hello')) {
          json({ ok: true, lines: [], prompt: `请用中文回答：${cmd.slice('/hello'.length).trim()}`, status: {} });
        } else {
          json({ ok: true, lines: [], status: {} });
        }
      });
      return;
    }
    if (route === '/api/automations' && req.method === 'GET') {
      return json({ automations: uiAutomations });
    }
    if (route === '/api/automations' && req.method === 'POST') {
      let body = '';
      req.on('data', chunk => { body += chunk; });
      req.on('end', () => {
        let data = {};
        try { data = JSON.parse(body || '{}'); } catch { /* ignore */ }
        automationPosts.push({ method: 'POST', path: route, body: data });
        const rec = {
          id: `aut-probe-${++uiAutoSeq}`, name: data.name, directory: data.directory || '/fixture',
          trigger: data.trigger, action: data.action, status: 'active', runCount: 0, createdAt: Date.now(), updatedAt: Date.now(),
        };
        uiAutomations.push(rec);
        json({ ok: true, automation: rec, automations: uiAutomations });
      });
      return;
    }
    const autoMatch = route.match(/^\/api\/automations\/([^/]+)\/(pause|resume|run|delete)$/);
    if (autoMatch && req.method === 'POST') {
      const id = decodeURIComponent(autoMatch[1]);
      const act = autoMatch[2];
      const rec = uiAutomations.find((a) => a.id === id);
      automationPosts.push({ method: 'POST', path: route, body: { action: act } });
      if (!rec) return json({ error: '找不到自动化' }, 404);
      if (act === 'pause') rec.status = 'paused';
      else if (act === 'resume') { rec.status = 'active'; rec.nextDueAt = Date.now() + 300000; }
      else if (act === 'run') { rec.lastRunAt = Date.now(); rec.lastOutcome = 'fired'; rec.lastOutput = 'probe-out'; rec.runCount = (rec.runCount || 0) + 1; }
      else if (act === 'delete') uiAutomations.splice(uiAutomations.indexOf(rec), 1);
      json({ ok: true, automation: rec, automations: uiAutomations });
      return;
    }
    const interactionMatch = route.match(/^\/api\/sessions\/([^/]+)\/(approval|ask)$/);
    if (interactionMatch && req.method === 'POST') {
      let body = '';
      req.on('data', chunk => { body += chunk; });
      req.on('end', () => {
        let data = {};
        try { data = JSON.parse(body || '{}'); } catch { /* ignore */ }
        interactionPosts.push({ sessionId: decodeURIComponent(interactionMatch[1]), kind: interactionMatch[2], body: data });
        json({ ok: true });
      });
      return;
    }
    if (route === '/api/worktrees' && req.method === 'GET') {
      return json({ root: '/fixture', managedRoot: '/fixture/.omni/worktrees', current: '/fixture', worktrees: uiWorktrees });
    }
    if (route === '/api/worktrees' && req.method === 'POST') {
      let body = '';
      req.on('data', chunk => { body += chunk; });
      req.on('end', () => {
        let data = {};
        try { data = JSON.parse(body || '{}'); } catch { /* ignore */ }
        worktreeCreates.push(data);
        const name = String(data.name || '').trim().toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^[-._]+|[-._]+$/g, '') || 'wt';
        const item = { name, branch: `omni/${name}`, path: `/wt/${name}`, root: '/fixture', createdAt: Date.now(), dirty: false, current: false };
        uiWorktrees.push(item);
        json({ ok: true, worktree: item, root: '/fixture', managedRoot: '/fixture/.omni/worktrees', current: '/fixture', worktrees: uiWorktrees });
      });
      return;
    }
    if (route === '/api/worktrees/remove' && req.method === 'POST') {
      let body = '';
      req.on('data', chunk => { body += chunk; });
      req.on('end', () => {
        let data = {};
        try { data = JSON.parse(body || '{}'); } catch { /* ignore */ }
        worktreeRemoves.push(data);
        const idx = uiWorktrees.findIndex(w => w.name === data.name);
        if (idx < 0) return json({ error: '找不到 worktree' }, 400);
        if (uiWorktrees[idx].dirty && data.force !== true) return json({ error: '有未提交改动', dirty: true, requiresForce: true }, 409);
        const [removed] = uiWorktrees.splice(idx, 1);
        json({ ok: true, removed, branchRemoved: true, switched: false, root: '/fixture', managedRoot: '/fixture/.omni/worktrees', current: '/fixture', worktrees: uiWorktrees });
      });
      return;
    }
    const swMatch = route.match(/^\/api\/sessions\/([^/]+)\/workspace$/);
    if (swMatch && req.method === 'POST') {
      let body = '';
      req.on('data', chunk => { body += chunk; });
      req.on('end', () => {
        let data = {};
        try { data = JSON.parse(body || '{}'); } catch { /* ignore */ }
        sessionWorkspacePosts.push({ sessionId: decodeURIComponent(swMatch[1]), dir: data.dir });
        json({ ok: true, cwd: data.dir });
      });
      return;
    }
    if (route === '/api/worktrees/switch' && req.method === 'POST') return json({ ok: true, cwd: '/wt/feat-login' });
    if (route === '/api/workspace' && req.method === 'POST') {
      let body = '';
      req.on('data', chunk => { body += chunk; });
      req.on('end', () => {
        let data = {};
        try { data = JSON.parse(body || '{}'); } catch { /* ignore */ }
        workspacePosts.push(data);
        if (typeof data.dir === 'string' && data.dir.startsWith('/wt/')) return json({ cwd: data.dir });
        json({ redirectUrl: '/w/abcdef/' });
      });
      return;
    }
    if (route.startsWith('/api/')) return json({});
    const name = route === '/' ? 'index.html' : route.slice(1);
    const file = path.join(ROOT, 'web', name);
    if (!name || name.includes('..') || !fs.existsSync(file)) { res.writeHead(404); res.end(); return; }
    const ext = path.extname(file);
    res.writeHead(200, { 'content-type': ({ '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png' })[ext] || 'application/octet-stream' });
    res.end(fs.readFileSync(file));
  });
  server.on('connection', socket => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)); });
  const preload = path.join(temp, 'preload.cjs');
  fs.writeFileSync(preload, `const {contextBridge,ipcRenderer}=require('electron');contextBridge.exposeInMainWorld('omni',{
    hide:()=>ipcRenderer.invoke('probe-desktop','hide'), ready:async()=>{},
    desktopInfo:async()=>({bot:true,compact:false,petChat:false}),
    setSession:async()=>{},takeWorkspaceDraft:async()=>null,
    stageWorkspaceDraft:(target,draft)=>ipcRenderer.invoke('probe-desktop','stage',target,draft),
    onDesktopAction:()=>()=>{},setBotPopoverHeight:async()=>{},expandBotWindow:async()=>{},compactBotWindow:async()=>{}
  });`);
  ipcMain.handle('probe-desktop', (_event, action, ...args) => { calls.push({ action, args }); });
  app.whenReady().then(async () => {
    let win, count = 0, failed = 0;
    const check = (name, value, detail) => { count++; if (!value) failed++; console.log(`${value ? '✓' : '✗'} ${name}${!value && detail ? ' '+JSON.stringify(detail) : ''}`); };
    try {
      await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
      const base = `http://127.0.0.1:${server.address().port}`;
      win = new BrowserWindow({ width: 1400, height: 760, show: false, webPreferences: { contextIsolation: true, sandbox: true, preload } });
      await win.loadURL(base + '/?bot=1');
      const run = code => win.webContents.executeJavaScript(`(async()=>{${code}})()`);
      const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
      await pause(300);
      // 输入处 Esc 必须只撤下 / 或 @ 浮层，第二次 Esc 才隐藏桌面窗口。
      for (const text of ['/mo', '@']) {
        await run(`input.value=${JSON.stringify(text)};input.setSelectionRange(input.value.length,input.value.length);input.dispatchEvent(new Event('input',{bubbles:true}));input.focus();`);
        await pause(250);
        const before = calls.filter(call => call.action === 'hide').length;
        const result = await run(`input.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true,cancelable:true}));return {cmd:cmdPalette.classList.contains('hidden'),mention:mentionPop.classList.contains('hidden')};`);
        await pause(30);
        check(`${text[0]} 浮层 Esc 关闭且不隐藏 bot`, result.cmd && result.mention && calls.filter(call => call.action === 'hide').length === before, result);
        await run(`input.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true,cancelable:true}));`);
        await pause(30);
        check(`${text[0]} 浮层关闭后的第二次 Esc 隐藏 bot`, calls.filter(call => call.action === 'hide').length === before + 1);
      }
      // 普通 Web 的同一条 Esc 也不能穿透成取消任务；中文组合态保持输入浮层。
      await run(`applyDesktopMode(false,false,false);`);
      for (const text of ['/mo', '@web']) {
        await run(`state.session='run-one';state.runningSessions.add('run-one');input.value=${JSON.stringify(text)};input.setSelectionRange(input.value.length,input.value.length);input.dispatchEvent(new Event('input',{bubbles:true}));input.focus();`);
        await pause(250);
        const before = calls.filter(call => typeof call === 'string' && call.endsWith('/cancel')).length;
        await run(`input.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',isComposing:true,bubbles:true,cancelable:true}));`);
        check(`${text[0]} 浮层组合态 Esc 不关闭`, await run(`return !${text[0] === '/' ? 'cmdPalette' : 'mentionPop'}.classList.contains('hidden');`));
        await run(`input.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true,cancelable:true}));`); await pause(30);
        check(`${text[0]} 浮层 Esc 不取消 Web 任务`, calls.filter(call => typeof call === 'string' && call.endsWith('/cancel')).length === before);
        await run(`input.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true,cancelable:true}));`); await pause(30);
        check(`${text[0]} 浮层关闭后的 Esc 取消 Web 任务`, calls.filter(call => typeof call === 'string' && call.endsWith('/cancel')).length === before + 1);
      }
      await run(`applyDesktopMode(true,false,false);state.session=null;`);
      for (const next of ['plain text', '/mo']) {
        await run(`input.value='@late-${next[0]}';input.setSelectionRange(input.value.length,input.value.length);input.dispatchEvent(new Event('input',{bubbles:true}));input.value=${JSON.stringify(next)};input.setSelectionRange(input.value.length,input.value.length);input.dispatchEvent(new Event('input',{bubbles:true}));`);
        await pause(250);
        check(`@ 迟到结果不覆盖 ${next}`, await run(`return mentionPop.classList.contains('hidden');`));
      }
      // 已有草稿在横向 resize 后重算折行高度，内容与光标保持。
      const wide = await run(`input.value='A draft that wraps when the window becomes narrow. '.repeat(3);input.setSelectionRange(5,5);input.dispatchEvent(new Event('input',{bubbles:true}));return {height:input.clientHeight,text:input.value};`);
      win.setContentSize(390, 620); await pause(250);
      const narrow = await run(`return {height:input.clientHeight,scroll:input.scrollHeight,text:input.value,cursor:input.selectionStart};`);
      check('横向缩窄后草稿输入高度适应折行', narrow.height > wide.height && narrow.height >= Math.min(200, narrow.scroll), { wide: wide.height, narrow });
      check('resize 保留草稿和光标', narrow.text === wide.text && narrow.cursor === 5);
      // 服务端拒绝改动时，滑条数值与视觉状态应共同回退。
      failSettings = true;
      await run(`renderModelPop(state.status);openModelPop();const range=document.querySelector('#model-pop .slider-input');range.value='3';range.dispatchEvent(new Event('input'));range.dispatchEvent(new Event('change'));`);
      await pause(100);
      const effort = await run(`const range=document.querySelector('#model-pop .slider-input'),wrap=range.closest('.slider-wrap');return {value:range.value,fill:wrap.style.getPropertyValue('--fill'),active:[...wrap.nextElementSibling.children].findIndex(n=>n.classList.contains('active'))};`);
      check('思考滑条失败后值/填充/高亮同时回退', effort.value === '1' && Math.abs(Number(effort.fill) - 100/3) < .01 && effort.active === 1, effort);
      await run(`const ranges=document.querySelectorAll('#model-pop .slider-input');const range=ranges[1];range.value='3';range.dispatchEvent(new Event('input'));range.dispatchEvent(new Event('change'));`);
      await pause(100);
      const context = await run(`const range=document.querySelectorAll('#model-pop .slider-input')[1],wrap=range.closest('.slider-wrap');return {value:range.value,fill:wrap.style.getPropertyValue('--fill'),active:[...wrap.nextElementSibling.children].findIndex(n=>n.classList.contains('active'))};`);
      check('上下文滑条失败后值/填充/高亮同时回退', context.value === '0' && Number(context.fill) === 0 && context.active === 0, context);
      await run(`const select=document.querySelector('#model-pop select');select.value='model-b';select.dispatchEvent(new Event('change'));`); await pause(100);
      check('模型切换失败后选择器保持服务端当前模型', await run(`return document.querySelector('#model-pop select').value===state.status.model;`));
      // 普通 Web 下侧栏无宠物按钮、宠物默认隐藏，且可通过设置页开启/关闭并直接打开宠物页。
      failSettings = false;
      await run(`applyDesktopMode(false,false,false);`);
      await pause(80);
      const sidebarBtns = await run(`return [...document.querySelectorAll('.sidebar-foot-row button')].map(b=>b.id);`);
      check('侧栏底部为通知中心 + 设置按钮（无宠物按钮）', JSON.stringify(sidebarBtns) === JSON.stringify(['btn-notifications', 'btn-settings']), sidebarBtns);
      const petDefault = await run(`const el=document.querySelector('.omni-pet.pet-web');return {exists:!!el,hidden:el?.hidden,display:el?getComputedStyle(el).display:null};`);
      check('Web 宠物默认隐藏', petDefault.exists && petDefault.hidden === true && petDefault.display === 'none', petDefault);
      await run(`document.getElementById('btn-settings').click();document.querySelector('.settings-nav-item[data-pane="pet"]').click();`);
      await pause(120);
      const petPaneOff = await run(`return {paneOpen:document.querySelector('#settings-modal .settings-pane[data-pane="pet"]').classList.contains('active'),checked:document.getElementById('set-pet-enabled').checked,skins:document.getElementById('set-pet-select').options.length};`);
      check('设置内包含宠物面板且默认开关关闭', petPaneOff.paneOpen && petPaneOff.checked === false && petPaneOff.skins >= 2, petPaneOff);
      await run(`const on=document.getElementById('set-pet-enabled');on.checked=true;on.dispatchEvent(new Event('change'));`);
      await pause(120);
      const petShown = await run(`const el=document.querySelector('.omni-pet.pet-web');return {hidden:el.hidden,display:getComputedStyle(el).display,enabled:petSnapEnabled=document.getElementById('set-pet-enabled').checked};`);
      check('在设置中开启宠物后显示', petShown.hidden === false && petShown.display !== 'none' && petShown.enabled === true, petShown);
      await run(`closeSettings();document.querySelector('.pet-web .pet-controls button:nth-child(2)').click();`);
      await pause(100);
      const openedFromWidget = await run(`return {modalOpen:!document.getElementById('settings-modal').classList.contains('hidden'),petActive:document.querySelector('#settings-modal .settings-pane[data-pane="pet"]').classList.contains('active'),dialogCount:document.querySelectorAll('dialog.pet-dialog').length};`);
      check('点击宠物「形象」直接打开设置内宠物页', openedFromWidget.modalOpen && openedFromWidget.petActive && openedFromWidget.dialogCount === 0, openedFromWidget);
      await run(`const on=document.getElementById('set-pet-enabled');on.checked=false;on.dispatchEvent(new Event('change'));`);
      await pause(120);
      check('在设置中关闭宠物后重新隐藏', await run(`return document.querySelector('.omni-pet.pet-web').hidden === true;`));
      await run(`closeSettings();`);
      // openModelPanel (⌘M) 在从未点击过胶囊前也应先渲染再打开 #model-pop。
      const modelPanelShortcut = await run(`const pop=document.getElementById('model-pop');pop.innerHTML='';closeModelPop();SHORTCUT_FEATURES.find(f=>f.id==='openModelPanel').run();const open=!pop.classList.contains('hidden'),opts=pop.querySelectorAll('select option').length,sliders=pop.querySelectorAll('.slider-input').length;closeModelPop();return {open,opts,sliders};`);
      check('openModelPanel (⌘M) 在未点胶囊前也能填充并打开 #model-pop', modelPanelShortcut.open && modelPanelShortcut.opts === 2 && modelPanelShortcut.sliders === 2, modelPanelShortcut);
      // 设置 → 快捷键启用/禁用开关应同步更新 getShortcutOverrides()。
      const scToggle = await run(`openSettings();activateSettingsPane('shortcuts');renderShortcutsSettings();const chk=document.querySelector('.sc-row[data-feature="newSession"] input.toggle-switch');chk.checked=false;chk.dispatchEvent(new Event('change'));const offVal=getShortcutOverrides().newSession;const chk2=document.querySelector('.sc-row[data-feature="newSession"] input.toggle-switch');chk2.checked=true;chk2.dispatchEvent(new Event('change'));const onVal=getShortcutOverrides().newSession;localStorage.removeItem(SHORTCUTS_STORAGE_KEY);renderShortcutsSettings();closeSettings();return {offVal,onVal};`);
      check('设置 → 快捷键启用/禁用开关同步更新 getShortcutOverrides()', scToggle.offVal === null && scToggle.onVal === 'Meta+N', scToggle);
      // #btn-send 点击应走 submitComposer 分发斜杠命令，而非当成普通消息 POST /api/sessions。
      const sessionsBeforeCmd = calls.filter(c => c === '/api/sessions').length;
      const sendSlash = await run(`closeSettings();state.session=null;state.runningSessions.clear();state._localRunning.clear();input.value='/settings';document.getElementById('btn-send').click();return {settingsOpen:!document.getElementById('settings-modal').classList.contains('hidden'),inputVal:input.value};`);
      check('#btn-send 点击分发 /settings 命令而非 POST /api/sessions', sendSlash.settingsOpen && sendSlash.inputVal === '' && calls.filter(c => c === '/api/sessions').length === sessionsBeforeCmd, sendSlash);
      // 子弹窗（如 #skill-create-modal / #shortcuts-modal）内按 Esc 只关闭子弹窗，保留底层 #settings-modal。
      const nestedEsc = await run(`openSettings();openSkillCreate();document.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true,cancelable:true}));const afterSkill={skillHidden:document.getElementById('skill-create-modal').classList.contains('hidden'),settingsOpen:!document.getElementById('settings-modal').classList.contains('hidden')};openCheatsheet();document.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true,cancelable:true}));const afterSc={scHidden:document.getElementById('shortcuts-modal').classList.contains('hidden'),settingsOpen:!document.getElementById('settings-modal').classList.contains('hidden')};closeSettings();return {afterSkill,afterSc};`);
      check('子弹窗 Esc 仅关闭子弹窗并保留底层 #settings-modal', nestedEsc.afterSkill.skillHidden && nestedEsc.afterSkill.settingsOpen && nestedEsc.afterSc.scHidden && nestedEsc.afterSc.settingsOpen, nestedEsc);
      // openSessionActionsMenu('s1') 应从 state.sessions 解析会话对象，不能发出 /api/sessions/undefined/*。
      const sessMenu = await run(`state.sessions=[{id:'s1',title:'Session 1',project:'/fixture'}];state.session='s1';openSessionActionsMenu('s1');const items=[...document.querySelectorAll('.ctx-menu .ctx-item')];const pinBtn=items.find(b=>b.textContent===t('session.pin'));pinBtn?.click();return {menuRendered:items.length>=4,pinClicked:!!pinBtn};`);
      await pause(60);
      const pinCalls = calls.filter(c => typeof c === 'string' && c.includes('/pin'));
      check('openSessionActionsMenu("s1") 从 state.sessions 解析会话对象且不请求 undefined ID', sessMenu.menuRendered && sessMenu.pinClicked && pinCalls.includes('/api/sessions/s1/pin') && !calls.some(c => typeof c === 'string' && c.includes('/api/sessions/undefined/')), { sessMenu, pinCalls });
      // clearMessages() 应重置流式引用并保留跨会话 #interaction-stack / state.waiters。
      const clearCheck = await run(`state.session='s1';currentThinking=thinkingBlock('s1');currentAssistant=assistantBlock('s1');currentTools.set(1,toolBlock('s1',{name:'read_file',argsPreview:'a.ts'}));interactionCard({sessionId:'s-other',type:'approval',id:'ap-keep',reason:'cross session',summary:'ls'});clearMessages();const res={thinking:currentThinking,assistant:currentAssistant,lastAnswer:lastAnswerBlock,tools:currentTools.size,msgs:document.getElementById('messages').children.length,waiterKept:state.waiters.has('s-other:approval:ap-keep'),stackCount:document.querySelectorAll('#interaction-stack .interaction-card').length};clearWaitersForSession('s-other');return res;`);
      check('clearMessages() 重置流式引用且保留跨会话 #interaction-stack / state.waiters', clearCheck.thinking === null && clearCheck.assistant === null && clearCheck.lastAnswer === null && clearCheck.tools === 0 && clearCheck.msgs === 0 && clearCheck.waiterKept && clearCheck.stackCount === 1, clearCheck);
      // CJK IME 组合态 (isComposing: true) 下在 openUiDialog / #sw-search 按 Enter 不得提前提交。
      const imeCheck = await run(`const p=uiPrompt('重命名','初稿');const dlgInput=document.querySelector('#ui-dialog input');dlgInput.value='中文输入';dlgInput.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',isComposing:true,bubbles:true,cancelable:true}));const dialogStillOpen=!!document.getElementById('ui-dialog');dlgInput.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true,cancelable:true}));const promptVal=await p;openSessionSwitch();const sw=document.getElementById('sw-search');sw.value='新会话';sw.dispatchEvent(new Event('input',{bubbles:true}));sw.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',isComposing:true,bubbles:true,cancelable:true}));const swStillOpen=!document.getElementById('session-switch-modal').classList.contains('hidden');closeSessionSwitch();return {dialogStillOpen,promptVal,swStillOpen};`);
      check('openUiDialog 与 #sw-search 在中文输入法组合态 (isComposing) 按 Enter 不提前提交', imeCheck.dialogStillOpen && imeCheck.promptVal === '中文输入' && imeCheck.swStillOpen, imeCheck);

      // ===== ⌘K 搜索一切面板：真实 DOM 断言 =====
      filePlans = {
        team: { delay: 10, items: [] },
        settings: { delay: 10, items: [] },
        spec: { delay: 10, items: [] },
        pwd: { delay: 10, items: [] },
        theme: { delay: 10, items: [] },
        'wait-file': { delay: 220, items: [{ name: 'wait.ts', path: 'src/wait.ts', isDir: false }] },
        'race-old': { delay: 260, items: [{ name: 'old.ts', path: 'old.ts', isDir: false }] },
        'race-new': { delay: 20, items: [{ name: 'new.ts', path: 'new.ts', isDir: false }] },
        'late-close': { delay: 240, items: [{ name: 'late.ts', path: 'late.ts', isDir: false }] },
        'pick-file': { delay: 10, items: [{ name: 'fixture.ts', path: 'src/fixture.ts', isDir: false }] },
        'zz-no-match-9f3a': { delay: 5, items: [] },
      };

      // 空 query 最近会话优先 + 推荐命令；过滤命令、分组/徽标/ARIA 与会话各字段检索。
      const searchShell = await run(`state.sessions=[{id:'sess-alpha',title:'Alpha roadmap',project:'/fixture',messages:3},{id:'sess-beta',title:'Beta notes',project:'/other/project',messages:1}];state.session='sess-alpha';state.runningSessions.clear();state._localRunning.clear();openSessionSwitch();const sw=document.getElementById('sw-search');const initialGroups=[...document.querySelectorAll('#sw-list .sw-group-title')].map(n=>n.textContent);const initialItems=[...document.querySelectorAll('#sw-list .sw-item')];const firstTitle=initialItems[0]?.querySelector('.sw-title')?.textContent||'';const hasRecommended=initialItems.some(n=>n.textContent.includes('/copy'));const initialHasFile=initialItems.some(n=>n.querySelector('.sw-badge.file'));sw.value='team';sw.dispatchEvent(new Event('input',{bubbles:true}));const teamItem=[...document.querySelectorAll('#sw-list .sw-item')].find(n=>n.textContent.includes('/team'));const teamGroups=[...document.querySelectorAll('#sw-list .sw-group-title')].map(n=>n.textContent);const teamBadge=!!teamItem?.querySelector('.sw-badge.command');const teamAria=teamItem?.getAttribute('role')==='option'&&teamItem?.getAttribute('aria-selected')==='true'&&document.getElementById('sw-list').getAttribute('role')==='listbox'&&sw.getAttribute('role')==='combobox';sw.value='sess-beta';sw.dispatchEvent(new Event('input',{bubbles:true}));const byId=[...document.querySelectorAll('#sw-list .sw-title')].some(n=>n.textContent==='Beta notes');sw.value='fixture';sw.dispatchEvent(new Event('input',{bubbles:true}));const byProject=[...document.querySelectorAll('#sw-list .sw-title')].some(n=>n.textContent==='Alpha roadmap');sw.value='Beta';sw.dispatchEvent(new Event('input',{bubbles:true}));const byTitle=[...document.querySelectorAll('#sw-list .sw-title')].some(n=>n.textContent==='Beta notes');closeSessionSwitch();return {initialGroups,firstTitle,hasRecommended,initialHasFile,teamGroups,teamFound:!!teamItem,teamBadge,teamAria,byId,byProject,byTitle};`);
      check('搜索一切：空 query 最近会话优先并附推荐命令', searchShell.initialGroups.includes('会话') && searchShell.initialGroups.includes('推荐命令') && searchShell.firstTitle === 'Alpha roadmap' && searchShell.hasRecommended && !searchShell.initialHasFile, searchShell);
      check('搜索一切：命令过滤/分组/徽标/ARIA 与会话 title·id·project 检索', searchShell.teamFound && searchShell.teamGroups.includes('命令') && searchShell.teamBadge && searchShell.teamAria && searchShell.byId && searchShell.byProject && searchShell.byTitle, searchShell);

      // 键盘跳过组头 + Enter 执行命令。
      const navAndRun = await run(`state.sessions=[{id:'sess-settings',title:'Settings session',project:'/fixture',messages:1}];state.session='sess-settings';input.value='';openSessionSwitch();const sw=document.getElementById('sw-search');sw.value='settings';sw.dispatchEvent(new Event('input',{bubbles:true}));sw.dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowDown',bubbles:true,cancelable:true}));const selected=[...document.querySelectorAll('#sw-list .sw-item.selected')];const headersSelected=document.querySelectorAll('#sw-list .sw-group-head.selected').length;const chosen=selected[0];const nav={selectedCount:selected.length,headersSelected,title:chosen?.querySelector('.sw-title')?.textContent||'',aria:chosen?.getAttribute('aria-selected')||'',badge:!!chosen?.querySelector('.sw-badge.command')};sw.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true,cancelable:true}));return {...nav,paletteHidden:document.getElementById('session-switch-modal').classList.contains('hidden'),settingsOpen:!document.getElementById('settings-modal').classList.contains('hidden')};`);
      check('搜索一切：↑↓ 跳过组头，Enter 执行选中命令', navAndRun.selectedCount === 1 && navAndRun.headersSelected === 0 && navAndRun.title === '/settings' && navAndRun.aria === 'true' && navAndRun.badge && navAndRun.paletteHidden && navAndRun.settingsOpen, navAndRun);
      await run(`closeSettings();`);

      // 需要参数的命令统一预填，不触发后端执行也不发送。
      const cmdCallsBefore = calls.filter(c => typeof c === 'string' && c.includes('/api/command')).length;
      const prefill = await run(`state.sessions=[];state.session=null;input.value='draft';openSessionSwitch();const sw=document.getElementById('sw-search');sw.value='spec';sw.dispatchEvent(new Event('input',{bubbles:true}));const chip=!!document.querySelector('#sw-list .sw-arg-chip');sw.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true,cancelable:true}));const res={chip,value:input.value,focused:document.activeElement===input,hidden:document.getElementById('session-switch-modal').classList.contains('hidden'),sending:state._sending};input.value='';autoResize();return res;`);
      await pause(30);
      check('搜索一切：需参数命令预填 /name 并聚焦，不发送也不触发后端', prefill.chip && prefill.value === '/spec ' && prefill.focused && prefill.hidden && !prefill.sending && calls.filter(c => typeof c === 'string' && c.includes('/api/command')).length === cmdCallsBefore, prefill);

      // 文件防抖/请求进行中按 Enter：保持面板等待，不得误走无匹配新建发送。
      const reqBeforeWait = fileRequests.length;
      const sentBeforeWait = sentMessages.length;
      const createdBeforeWait = createdSessions;
      await run(`state.sessions=[];state.session=null;state._sending=false;input.value='';clearMessages();openSessionSwitch();const sw=document.getElementById('sw-search');sw.value='wait-file';sw.dispatchEvent(new Event('input',{bubbles:true}));`);
      const waitImmediate = await run(`const sw=document.getElementById('sw-search');const before={items:swItems.length,loading:swFileLoading,status:document.querySelector('#sw-list .sw-status')?.textContent||''};sw.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true,cancelable:true}));return {...before,open:!document.getElementById('session-switch-modal').classList.contains('hidden'),itemsAfter:swItems.length,sending:state._sending};`);
      await pause(60);
      const waitMid = await run(`return {open:!document.getElementById('session-switch-modal').classList.contains('hidden'),loading:swFileLoading,items:swItems.length,status:document.querySelector('#sw-list .sw-status')?.textContent||''};`);
      const waitNoSendMid = sentMessages.length === sentBeforeWait && createdSessions === createdBeforeWait;
      check('搜索一切：文件搜索中 Enter 保持等待，不误发无匹配消息', waitImmediate.items === 0 && waitImmediate.loading && waitImmediate.open && waitImmediate.itemsAfter === 0 && waitImmediate.status.includes('正在搜索文件') && !waitImmediate.sending && waitMid.open && waitMid.loading && waitMid.items === 0 && waitMid.status.includes('正在搜索文件') && fileRequests.length === reqBeforeWait && waitNoSendMid, { waitImmediate, waitMid, fileRequests: fileRequests.slice(reqBeforeWait), waitNoSendMid });
      await pause(400);
      const waitReady = await run(`return {open:!document.getElementById('session-switch-modal').classList.contains('hidden'),loading:swFileLoading,files:swItems.filter(i=>i.type==='file').map(i=>i.file.path),text:document.getElementById('sw-list').textContent};`);
      const waitEntered = await run(`document.getElementById('sw-search').dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true,cancelable:true}));return {hidden:document.getElementById('session-switch-modal').classList.contains('hidden'),value:input.value,focused:document.activeElement===input,sending:state._sending};`);
      const waitNoSendAfter = sentMessages.length === sentBeforeWait && createdSessions === createdBeforeWait;
      check('搜索一切：文件结果返回后再 Enter 选中文件（不发送）', waitReady.open && !waitReady.loading && waitReady.files.length === 1 && waitReady.files[0] === 'src/wait.ts' && waitReady.text.includes('wait.ts') && waitEntered.hidden && waitEntered.value === '@src/wait.ts ' && waitEntered.focused && !waitEntered.sending && waitNoSendAfter && fileRequests.slice(reqBeforeWait).includes('wait-file'), { waitReady, waitEntered, waitNoSendAfter, fileRequests: fileRequests.slice(reqBeforeWait) });
      await run(`input.value='';autoResize();closeSessionSwitch();`);

      // 文件搜索防抖与 query 竞态：旧结果不得覆盖新 query。
      const reqBeforeRace = fileRequests.length;
      await run(`state.sessions=[];state.session=null;input.value='';openSessionSwitch();const sw=document.getElementById('sw-search');sw.value='race-old';sw.dispatchEvent(new Event('input',{bubbles:true}));`);
      await pause(60);
      const raceDebounced = fileRequests.length === reqBeforeRace;
      await pause(100);
      const raceOldFired = fileRequests.length === reqBeforeRace + 1 && fileRequests[fileRequests.length - 1] === 'race-old';
      const racePending = await run(`return {loading:swFileLoading,files:swItems.filter(i=>i.type==='file').length,query:swFilter};`);
      await run(`const sw=document.getElementById('sw-search');sw.value='race-new';sw.dispatchEvent(new Event('input',{bubbles:true}));`);
      await pause(340);
      const raceResult = await run(`return {files:swItems.filter(i=>i.type==='file').map(i=>i.file.path),text:document.getElementById('sw-list').textContent,loading:swFileLoading};`);
      const raceRequests = fileRequests.slice(reqBeforeRace);
      check('搜索一切：文件搜索防抖，旧 query 响应不覆盖新 query', raceDebounced && raceOldFired && racePending.loading && racePending.files === 0 && raceResult.files.length === 1 && raceResult.files[0] === 'new.ts' && raceResult.text.includes('new.ts') && !raceResult.text.includes('old.ts') && !raceResult.loading && raceRequests.length === 2 && raceRequests[0] === 'race-old' && raceRequests[1] === 'race-new', { raceDebounced, raceOldFired, racePending, raceResult, raceRequests });
      await run(`closeSessionSwitch();`);

      // 关闭后迟到响应不得重新打开面板或覆盖结果。
      const reqBeforeLate = fileRequests.length;
      await run(`state.sessions=[];state.session=null;openSessionSwitch();const sw=document.getElementById('sw-search');sw.value='late-close';sw.dispatchEvent(new Event('input',{bubbles:true}));`);
      await pause(170);
      const lateFired = fileRequests.length === reqBeforeLate + 1 && fileRequests[fileRequests.length - 1] === 'late-close';
      const lateClosed = await run(`document.getElementById('sw-search').dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true,cancelable:true}));return {hidden:document.getElementById('session-switch-modal').classList.contains('hidden'),items:swItems.length,files:swFiles.length};`);
      await pause(300);
      const lateAfter = await run(`return {hidden:document.getElementById('session-switch-modal').classList.contains('hidden'),items:swItems.length,files:swFiles.length,loading:swFileLoading};`);
      await run(`openSessionSwitch();`);
      const lateReopen = await run(`return {text:document.getElementById('sw-list').textContent,files:swItems.filter(i=>i.type==='file').length};`);
      await run(`closeSessionSwitch();`);
      check('搜索一切：面板关闭后迟到文件响应不重开也不覆盖', lateFired && lateClosed.hidden && lateClosed.items === 0 && lateClosed.files === 0 && lateAfter.hidden && lateAfter.items === 0 && lateAfter.files === 0 && !lateAfter.loading && !lateReopen.text.includes('late.ts') && lateReopen.files === 0, { lateFired, lateClosed, lateAfter, lateReopen });

      // 选文件仅插入 @路径 草稿，保留既有草稿与光标，不自动发送。
      const sentBeforePick = sentMessages.length;
      const sessionCallsBeforePick = calls.filter(c => c === '/api/sessions').length;
      await run(`state.sessions=[{id:'sess-keep',title:'Keep session',project:'/fixture',messages:1}];state.session='sess-keep';state._sending=false;input.value='before after';input.setSelectionRange(7,7);openSessionSwitch();const sw=document.getElementById('sw-search');sw.value='pick-file';sw.dispatchEvent(new Event('input',{bubbles:true}));`);
      await pause(230);
      const pickResult = await run(`const item=[...document.querySelectorAll('#sw-list .sw-item')].find(n=>n.textContent.includes('fixture.ts'));const existed=!!item;item?.click();return {existed,hidden:document.getElementById('session-switch-modal').classList.contains('hidden'),value:input.value,cursor:input.selectionStart,focused:document.activeElement===input,sending:state._sending,session:state.session};`);
      const pickNoSessionPost = calls.filter(c => c === '/api/sessions').length === sessionCallsBeforePick;
      const pickNoMessage = sentMessages.length === sentBeforePick;
      check('搜索一切：选文件仅插入 @路径 草稿并保留原草稿/光标，不自动发送', pickResult.existed && pickResult.hidden && pickResult.value === 'before @src/fixture.ts after' && pickResult.cursor === pickResult.value.indexOf('after') && pickResult.focused && !pickResult.sending && pickResult.session === 'sess-keep' && pickNoSessionPost && pickNoMessage, { pickResult, pickNoSessionPost, pickNoMessage });
      await run(`input.value='';autoResize();`);

      // 设置项直达对应 pane。
      await run(`state.sessions=[];state.session=null;openSessionSwitch();const sw=document.getElementById('sw-search');sw.value='theme';sw.dispatchEvent(new Event('input',{bubbles:true}));`);
      await pause(230);
      const settingPick = await run(`const index=swItems.findIndex(i=>i.type==='setting'&&i.setting.pane==='theme');const row=index>=0?document.querySelector('#sw-list .sw-item[data-sw-index="'+index+'"]'):null;const title=row?.querySelector('.sw-title')?.textContent||'';row?.click();return {index,title,hidden:document.getElementById('session-switch-modal').classList.contains('hidden'),settingsOpen:!document.getElementById('settings-modal').classList.contains('hidden'),paneActive:!!document.querySelector('#settings-modal .settings-pane[data-pane="theme"].active'),navActive:!!document.querySelector('.settings-nav-item[data-pane="theme"].active')};`);
      check('搜索一切：设置项点击直达正确 pane', settingPick.index >= 0 && settingPick.title === '主题' && settingPick.hidden && settingPick.settingsOpen && settingPick.paneActive && settingPick.navActive, settingPick);
      await run(`closeSettings();`);

      // 无匹配 Enter 仍新建会话并发送输入。
      const createdBeforeCreate = createdSessions;
      const sentBeforeCreate = sentMessages.length;
      await run(`state.sessions=[];state.session=null;state._sending=false;state.runningSessions.clear();state._localRunning.clear();state.attachments=[];input.value='';clearMessages();openSessionSwitch();const sw=document.getElementById('sw-search');sw.value='zz-no-match-9f3a';sw.dispatchEvent(new Event('input',{bubbles:true}));`);
      await pause(230);
      const noMatchState = await run(`return {items:swItems.length,loading:swFileLoading,empty:document.querySelector('#sw-list .sw-empty')?.textContent||''};`);
      await run(`document.getElementById('sw-search').dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true,cancelable:true}));`);
      await pause(180);
      const createdSessionId = 'probe-new-' + (createdBeforeCreate + 1);
      const createdMsg = sentMessages.slice(sentBeforeCreate).find(m => m.text === 'zz-no-match-9f3a');
      const createResult = await run(`return {hidden:document.getElementById('session-switch-modal').classList.contains('hidden'),session:state.session,input:input.value,sending:state._sending};`);
      check('搜索一切：无匹配 Enter 仍新建会话并发送输入', noMatchState.items === 0 && !noMatchState.loading && noMatchState.empty.includes('zz-no-match-9f3a') && createResult.hidden && createResult.session === createdSessionId && createResult.input === '' && !createResult.sending && createdSessions === createdBeforeCreate + 1 && !!createdMsg && createdMsg.sessionId === createdSessionId, { noMatchState, createResult, createdMsg });
      await run(`state.runningSessions.clear();state._localRunning.clear();state.session=null;state._sending=false;clearMessages();closeAllComposerPops();input.value='';autoResize();`);

      // 前端本地 /pwd /copy /stop 分支。
      const pwdResult = await run(`state.sessions=[];state.session=null;input.value='';openSessionSwitch();const sw=document.getElementById('sw-search');sw.value='pwd';sw.dispatchEvent(new Event('input',{bubbles:true}));sw.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true,cancelable:true}));await new Promise(r=>setTimeout(r,30));const out={hidden:document.getElementById('session-switch-modal').classList.contains('hidden'),panelOpen:!document.getElementById('cmd-panel').classList.contains('hidden'),text:document.getElementById('cmd-panel').textContent};closeCmdPanel();await new Promise(r=>setTimeout(r,170));return out;`);
      check('本地 /pwd 分支显示 status.cwd', pwdResult.hidden && pwdResult.panelOpen && pwdResult.text.includes('/fixture'), pwdResult);

      const copyResult = await run(`clearMessages();document.getElementById('notifications')?.remove();await runSlashCommand('/copy');const noReply=document.querySelector('#notifications .notify:last-child .notify-text')?.textContent||'';const wrap=document.createElement('div');wrap.className='msg assistant';const body=document.createElement('div');body.className='md-body';body.textContent='last reply text';wrap.appendChild(body);document.getElementById('messages').appendChild(wrap);const orig=document.execCommand;let copied=null;document.execCommand=()=>{const ta=[...document.querySelectorAll('textarea')].find(n=>n.style.position==='fixed');copied=ta?.value??null;return true;};try{await runSlashCommand('/copy');}finally{document.execCommand=orig;}const notice=document.querySelector('#notifications .notify:last-child .notify-text')?.textContent||'';wrap.remove();clearMessages();return {noReply,copied,notice};`);
      check('本地 /copy 分支复制最后回复并处理空回复', copyResult.noReply.includes('没有可复制的回复') && copyResult.copied === 'last reply text' && copyResult.notice.includes('已复制'), copyResult);

      const cancelBeforeStop = calls.filter(c => typeof c === 'string' && c.endsWith('/cancel')).length;
      const stopResult = await run(`document.getElementById('notifications')?.remove();state.session='run-stop';state.runningSessions.add('run-stop');state._localRunning.add('run-stop');await runSlashCommand('/stop');await new Promise(r=>setTimeout(r,40));const running=sessionRunning();const runningNotice=document.querySelector('#notifications .notify:last-child .notify-text')?.textContent||'';await runSlashCommand('/stop');const idleNotice=document.querySelector('#notifications .notify:last-child .notify-text')?.textContent||'';return {running,runningNotice,idleNotice};`);
      const stopCancelDelta = calls.filter(c => typeof c === 'string' && c.endsWith('/cancel')).length - cancelBeforeStop;
      check('本地 /stop 分支运行中取消、空闲提示', !stopResult.running && stopResult.runningNotice.includes('已停止当前任务') && stopResult.idleNotice.includes('没有正在运行的任务') && stopCancelDelta === 1, { ...stopResult, stopCancelDelta });
      await run(`state.session=null;state.runningSessions.clear();state._localRunning.clear();clearMessages();`);

      // 新增命令进入 SLASH_COMMANDS、输入补全与 SHORTCUT_FEATURES / 设置快捷键目录。
      const requiredCommands = ['/team','/pin','/archive','/unarchive','/cd','/auto','/plugin','/vim','/usage','/send','/memory-apply','/fork','/warnings','/rollout','/hooks','/skills','/plugins','/copy','/pwd','/stop','/help','/models'];
      const catalogCheck = await run(`const required=${JSON.stringify(requiredCommands)};const missingCommands=required.filter(n=>!SLASH_COMMANDS.some(c=>c.name===n));const missingShortcuts=required.filter(n=>!SHORTCUT_FEATURES.some(f=>f.id==='cmd:'+n&&f.group==='commands'&&typeof f.run==='function'));input.value='/te';input.setSelectionRange(3,3);input.dispatchEvent(new Event('input',{bubbles:true}));const completion=cmdFiltered.map(c=>c.name);const inlineOpen=!cmdPalette.classList.contains('hidden');cmdPalette.classList.add('hidden');input.value='';input.dispatchEvent(new Event('input',{bubbles:true}));openSettings();activateSettingsPane('shortcuts');renderShortcutsSettings();const missingUi=required.filter(n=>!document.querySelector('.sc-row[data-feature="cmd:'+n+'"]'));const bindable=required.every(n=>!!document.querySelector('.sc-row[data-feature="cmd:'+n+'"] .sc-rec'));closeSettings();return {missingCommands,missingShortcuts,completion,inlineOpen,missingUi,bindable};`);
      check('新增命令进入 SLASH_COMMANDS、输入补全与 SHORTCUT_FEATURES / 设置快捷键目录', catalogCheck.missingCommands.length === 0 && catalogCheck.missingShortcuts.length === 0 && catalogCheck.inlineOpen && catalogCheck.completion.includes('/team') && catalogCheck.missingUi.length === 0 && catalogCheck.bindable, catalogCheck);
      // ===== DeepSeek chat-demo 源码对等：深度思考/智能搜索开关、时间分组、消息编辑/重新生成、思考标题 =====
      status.tools = ['web_search'];
      status.webSearch = true;
      status.reasoningEffort = 'medium';
      const toggles0 = await run(`await refreshStatus();const dt=document.getElementById('deep-think-toggle'),ws=document.getElementById('web-search-toggle');return {thinkHidden:dt.classList.contains('hidden'),thinkActive:dt.classList.contains('active'),searchHidden:ws.classList.contains('hidden'),searchActive:ws.classList.contains('active'),labels:[dt.textContent.trim(),ws.textContent.trim()],tips:[dt.title,ws.title]};`);
      check('DeepSeek 对等：composer 显示深度思考/智能搜索开关、文案与提示', !toggles0.thinkHidden && toggles0.thinkActive && !toggles0.searchHidden && toggles0.searchActive && toggles0.labels[0] === '深度思考' && toggles0.labels[1] === '智能搜索' && toggles0.tips[0].includes('先思考后回答') && toggles0.tips[1].includes('按需搜索网页'), toggles0);
      const postsBeforeThink = settingsPosts.length;
      await run(`document.getElementById('deep-think-toggle').click();`); await pause(100);
      const thinkOff = await run(`const dt=document.getElementById('deep-think-toggle');return {active:dt.classList.contains('active'),pressed:dt.getAttribute('aria-pressed'),effort:state.status.reasoningEffort};`);
      const thinkOffPost = settingsPosts.slice(postsBeforeThink).find(p => typeof p.reasoningEffort === 'string');
      check('DeepSeek 对等：深度思考关闭写入 reasoningEffort=none 并取消高亮', thinkOff.effort === 'none' && thinkOff.active === false && thinkOff.pressed === 'false' && thinkOffPost?.reasoningEffort === 'none', { thinkOff, thinkOffPost });
      await run(`document.getElementById('deep-think-toggle').click();`); await pause(100);
      const thinkOn = await run(`const dt=document.getElementById('deep-think-toggle');return {active:dt.classList.contains('active'),effort:state.status.reasoningEffort};`);
      const thinkOnPost = settingsPosts.slice(postsBeforeThink).reverse().find(p => typeof p.reasoningEffort === 'string');
      check('DeepSeek 对等：深度思考重新开启恢复上次档位', thinkOn.effort === 'medium' && thinkOn.active && thinkOnPost?.reasoningEffort === 'medium', { thinkOn, thinkOnPost });
      await run(`document.getElementById('web-search-toggle').click();`); await pause(100);
      const searchOff = await run(`const ws=document.getElementById('web-search-toggle');return {active:ws.classList.contains('active'),pressed:ws.getAttribute('aria-pressed'),webSearch:state.status.webSearch};`);
      const searchOffPost = settingsPosts.slice(postsBeforeThink).reverse().find(p => typeof p.webSearch === 'boolean');
      check('DeepSeek 对等：智能搜索关闭 POST webSearch=false 并取消高亮', searchOff.webSearch === false && searchOff.active === false && searchOff.pressed === 'false' && searchOffPost?.webSearch === false, { searchOff, searchOffPost });
      await run(`document.getElementById('web-search-toggle').click();`); await pause(100);
      const searchOn = await run(`const ws=document.getElementById('web-search-toggle');return {active:ws.classList.contains('active'),webSearch:state.status.webSearch};`);
      check('DeepSeek 对等：智能搜索重新开启 webSearch=true', searchOn.webSearch === true && searchOn.active, searchOn);
      const togglesHidden = await run(`const saved={...state.status};state.status={...saved,reasoningEffortOptions:[],reasoningEffort:undefined,tools:[]};updateDetails();const dt=document.getElementById('deep-think-toggle'),ws=document.getElementById('web-search-toggle');const hidden={think:dt.classList.contains('hidden'),search:ws.classList.contains('hidden')};state.status=saved;updateDetails();return hidden;`);
      check('DeepSeek 对等：无思考档位/无 web_search 工具时开关隐藏', togglesHidden.think && togglesHidden.search, togglesHidden);
      failSettings = true;
      await run(`document.getElementById('deep-think-toggle').click();`); await pause(100);
      const thinkFail = await run(`const dt=document.getElementById('deep-think-toggle');return {active:dt.classList.contains('active'),effort:state.status.reasoningEffort};`);
      failSettings = false;
      check('DeepSeek 对等：设置失败后深度思考开关保持原状态', thinkFail.active === true && thinkFail.effort === 'medium', thinkFail);

      const grouping = await run(`
        const d=new Date();
        const day=86400000;
        const yest=new Date(d.getFullYear(),d.getMonth(),d.getDate()-1,12).getTime();
        const d5=new Date(d.getFullYear(),d.getMonth(),d.getDate()-5,12).getTime();
        const d20=new Date(d.getFullYear(),d.getMonth(),d.getDate()-20,12).getTime();
        const mk=(id,updated,pinned)=>({id,title:id,messages:1,updated,pinned:!!pinned,project:state.status.cwd});
        state.sessions=[mk('pinned-old',Date.now()-100*day,true),mk('today',Date.now()),mk('yest',yest),mk('d5',d5),mk('d20',d20),mk('old',new Date(2025,0,15).getTime())];
        renderSessionList();
        const labels=[...document.querySelectorAll('#session-list .session-time-label')].map(n=>n.textContent);
        const titles=[...document.querySelectorAll('#session-list .ws-section-body > .session-item .stitle')].map(n=>n.textContent);
        return {labels,titles};
      `);
      check('DeepSeek 对等：侧栏工作区内按 今天/昨天/7天内/30天内/按月 分组且置顶优先', JSON.stringify(grouping.labels) === JSON.stringify(['今天', '昨天', '7 天内', '30 天内', '2025-01']) && grouping.titles[0].includes('pinned-old') && grouping.titles[1] === 'today' && grouping.titles[2] === 'yest' && grouping.titles[3] === 'd5' && grouping.titles[4] === 'd20' && grouping.titles[5] === 'old', grouping);

      const fixtureHistory = { id: 's-ds', data: { meta: { title: 'DS' }, messages: [
        { role: 'user', content: 'first question' },
        { role: 'assistant', content: 'first answer' },
        { role: 'user', content: 'second question' },
        { role: 'assistant', content: 'second answer' },
      ], writeDiffs: {} } };
      const historyActions = await run(`
        state.session='s-ds';state.sessions=[{id:'s-ds',title:'DS',project:state.status.cwd,messages:4}];
        state.historyCache=${JSON.stringify(fixtureHistory)};state.historyLimit=60;state.runningSessions.clear();state._localRunning.clear();state._sending=false;state.language='zh';
        paintHistoryFromCache('s-ds',false);
        const assistantActions=[...document.querySelectorAll('#messages .msg.assistant .msg-actions')].map(n=>[...n.querySelectorAll('button')].map(b=>b.title));
        const userEdits=[...document.querySelectorAll('#messages .msg.user .msg-actions button')].map(b=>b.title).filter(x=>x==='编辑消息');
        const indices=[...document.querySelectorAll('#messages .msg')].map(n=>n.dataset.msgIndex).filter(Boolean);
        return {assistantActions,userEditCount:userEdits.length,indices};
      `);
      check('DeepSeek 对等：历史每条回答均有复制/重新生成、每条用户消息可编辑', historyActions.assistantActions.length === 2 && historyActions.assistantActions.every(a => a.includes('复制') && a.includes('重新生成')) && historyActions.userEditCount === 2 && historyActions.indices.length === 4, historyActions);

      const sentBeforeEdit = sentMessages.length;
      const editOpened = await run(`
        const u=document.querySelector('#messages .msg.user');
        u.querySelector('.msg-actions button[title="编辑消息"]').click();
        const ta=u.querySelector('.msg-edit-input');
        const res={editor:!!ta,value:ta?.value||'',bubbleHidden:u.querySelector('.bubble').classList.contains('hidden'),buttons:[...u.querySelectorAll('.msg-edit-actions button')].map(b=>b.textContent)};
        ta.value='edited question';
        ta.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true,cancelable:true}));
        return res;
      `);
      await pause(120);
      const editPosted = sentMessages.slice(sentBeforeEdit).find(m => m.editIndex !== undefined);
      const editDom = await run(`return {users:[...document.querySelectorAll('#messages .msg.user')].map(n=>n.dataset.rawText),assistants:document.querySelectorAll('#messages .msg.assistant').length,cacheMsgs:state.historyCache?.data?.messages?.length,sending:state._sending};`);
      check('DeepSeek 对等：行内编辑 Enter 提交 POST editIndex 并截断后续对话', editOpened.editor && editOpened.value === 'first question' && editOpened.bubbleHidden && editOpened.buttons.includes('取消') && editOpened.buttons.includes('发送') && editPosted?.editIndex === 0 && editPosted?.text === 'edited question' && editDom.users.length === 1 && editDom.users[0] === 'edited question' && editDom.assistants === 0 && editDom.cacheMsgs === 0 && !editDom.sending, { editOpened, editPosted, editDom });
      await run(`if (currentThinking) { currentThinking.finish(); currentThinking = null; }state.runningSessions.clear();state._localRunning.clear();clearMessages();`);

      const regenReset = await run(`
        state.session='s-ds';state.historyCache=${JSON.stringify(fixtureHistory)};state.historyLimit=60;state.runningSessions.clear();state._localRunning.clear();state._sending=false;
        paintHistoryFromCache('s-ds',false);
        const firstAssistant=document.querySelector('#messages .msg.assistant');
        firstAssistant.querySelector('.msg-actions button[title="重新生成"]').click();
        return {ok:true};
      `);
      await pause(120);
      const sentBeforeRegenIndex = sentMessages.map(m => m.regenerate !== undefined).lastIndexOf(true);
      const regenPosted = sentMessages[sentBeforeRegenIndex];
      const regenDom = await run(`return {users:[...document.querySelectorAll('#messages .msg.user')].map(n=>n.dataset.rawText),assistants:document.querySelectorAll('#messages .msg.assistant').length,cacheMsgs:state.historyCache?.data?.messages?.length};`);
      check('DeepSeek 对等：历史回答重新生成 POST regenerate 索引并截断旧回答/后续轮次', regenReset.ok && regenPosted?.regenerate === 1 && regenDom.users.length === 1 && regenDom.users[0] === 'first question' && regenDom.assistants === 0 && regenDom.cacheMsgs === 1, { regenPosted, regenDom });
      await run(`if (currentThinking) { currentThinking.finish(); currentThinking = null; }state.runningSessions.clear();state._localRunning.clear();clearMessages();`);

      const thinkTitle = await run(`
        state.session='s-ds';state.language='zh';
        const b=thinkingBlock('s-ds');
        const running=b._head.textContent;
        b._chars=12;b._body.textContent='reasoning';b._startTime=Date.now()-3200;
        b.finish();
        const done=b._head.textContent;
        b._head.click();
        const collapsed=b._box.querySelector('.th-body').classList.contains('hidden');
        b._head.click();
        const reopened=!b._box.querySelector('.th-body').classList.contains('hidden');
        state.language='en';updateThinkingHead(b,b._head,b._box);const doneEn=b._head.textContent;
        state.language='zh';updateThinkingHead(b,b._head,b._box);
        return {running,done,collapsed,reopened,doneEn};
      `);
      check('DeepSeek 对等：思考块标题 正在思考 → 已思考（用时 N 秒）/ Thought for N seconds，点击折叠展开', thinkTitle.running.includes('正在思考') && thinkTitle.done.includes('已思考（用时') && thinkTitle.done.includes('秒') && thinkTitle.collapsed && thinkTitle.reopened && thinkTitle.doneEn.includes('Thought for'), thinkTitle);
      await run(`clearMessages();state.session=null;state.sessions=[];state._sending=false;state.runningSessions.clear();state._localRunning.clear();`);

      // ===== DeepSeek chat-demo 对等：继续生成（仅最后一条回答显示；continue.start 预填前缀后追加续写） =====
      const contBefore = sentMessages.length;
      const continueUi = await run(`
        state.session='s-ds';state.sessions=[{id:'s-ds',title:'DS',project:state.status.cwd,messages:4}];
        state.historyCache=${JSON.stringify(fixtureHistory)};state.historyLimit=60;state.runningSessions.clear();state._localRunning.clear();state._sending=false;state.language='zh';
        clearMessages();paintHistoryFromCache('s-ds',false);
        const btns=[...document.querySelectorAll('#messages .continue-button')];
        const onlyLast=btns.length===1 && !!btns[0].closest('.msg.assistant[data-msg-index="3"]');
        btns[0].click();
        return {label:btns[0].textContent,onlyLast};
      `);
      await pause(120);
      const contPosted = sentMessages.slice(contBefore).find(m => m.continueIndex !== undefined);
      await run(`
        bus.emit('continue.start',{sessionId:'s-ds',messageIndex:3,prefix:'second answer'});
        bus.emit('answer.chunk',{sessionId:'s-ds',text:' continued text'});
      `);
      await pause(120);
      const contDom = await run(`
        const blocks=[...document.querySelectorAll('#messages .msg.assistant')];
        const last=blocks[blocks.length-1];
        return {count:blocks.length,text:last?._rawText||last.querySelector('.md-body')?.textContent||'',streaming:!!currentAssistant};
      `);
      check('DeepSeek 对等：仅最后一条助手回答显示「继续生成」，点击 POST continueIndex，continue.start 复用原回答追加续写',
        continueUi.label === '继续生成' && continueUi.onlyLast && contPosted?.continueIndex === 3 && contDom.count === 2 && contDom.text.includes('second answer') && contDom.text.includes('continued text') && contDom.streaming, { continueUi, contPosted, contDom });
      await run(`if (currentAssistant) { if (currentAssistant._paintTimer) clearTimeout(currentAssistant._paintTimer); currentAssistant._streaming=false; currentAssistant=null; }if (currentThinking) { currentThinking.finish(); currentThinking=null; }state.runningSessions.clear();state._localRunning.clear();`);

      // ===== DeepSeek chat-demo 对等：搜索来源摘要 / 右侧来源面板（实时 detail + 历史解析） =====
      const searchUi = await run(`
        clearMessages();
        const sample = [
          '1. TypeScript 官方文档',
          '   https://www.typescriptlang.org/docs/',
          '   TypeScript 语言官方文档首页',
          '',
          '2. zod - npm',
          '   https://www.npmjs.com/package/zod',
          '   TypeScript-first schema validation · GitHub: https://github.com/colinhacks/zod',
          '3. microsoft/TypeScript',
          '   https://github.com/microsoft/TypeScript',
          '   TypeScript is a language'
        ].join('\\n');
        const parsed = parseWebSourcesClient(sample, 'web_search');
        const block = document.createElement('div');
        block.className = 'explored-block';
        renderSearchBlock(block, 'web_search', parsed);
        document.getElementById('messages').appendChild(block);
        const summary = block.querySelector('.explored-title')?.textContent || '';
        const chips = [...block.querySelectorAll('.search-chip')].map(n => n.textContent);
        block.querySelector('.search-summary')?.click();
        const panelOpen = !document.getElementById('search-panel').classList.contains('hidden');
        const cards = [...document.querySelectorAll('#search-panel-body .source-card')].map(a => ({
          href: a.getAttribute('href'),
          title: a.querySelector('.source-title')?.textContent || '',
          site: a.querySelector('.source-site')?.textContent || '',
          snippet: a.querySelector('.source-snippet')?.textContent || '',
        }));
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
        const panelClosed = document.getElementById('search-panel').classList.contains('hidden');
        clearMessages();
        renderHistoryTool('s1', 'web_search', '{"query":"typescript"}', sample, 'call-search');
        const histSummary = document.querySelector('#messages .search-summary .explored-title')?.textContent || '';
        const histChips = [...document.querySelectorAll('#messages .search-chip')].map(n => n.textContent);
        clearMessages();
        renderHistoryTool('s1', 'web_fetch', '{"url":"https://example.com/guide"}', '### https://example.com/guide\\n\\nGuide intro paragraph', 'call-fetch');
        const fetchSummary = document.querySelector('#messages .search-summary .explored-title')?.textContent || '';
        document.querySelector('#messages .search-summary')?.click();
        const fetchCards = [...document.querySelectorAll('#search-panel-body .source-card')].map(a => a.getAttribute('href'));
        closeSearchPanel();
        clearMessages();
        return { parsedCount: parsed.length, summary, chips, panelOpen, cards, panelClosed, histSummary, histChips, fetchSummary, fetchCards };
      `);
      check('DeepSeek 对等：web_search/web_fetch 来源摘要、站点 chips、右侧来源面板与 Esc 关闭', searchUi.parsedCount === 3 && searchUi.summary === '已阅读 3 个网页' && searchUi.chips.includes('typescriptlang.org') && searchUi.chips.includes('github.com') && searchUi.panelOpen && searchUi.cards.length === 3 && searchUi.cards[0].href === 'https://www.typescriptlang.org/docs/' && searchUi.cards[0].title === 'TypeScript 官方文档' && searchUi.cards[0].site === 'typescriptlang.org' && searchUi.cards[1].snippet === 'TypeScript-first schema validation' && searchUi.panelClosed && searchUi.histSummary === '已阅读 3 个网页' && searchUi.histChips.includes('github.com') && searchUi.fetchSummary === '浏览 1 个页面' && searchUi.fetchCards[0] === 'https://example.com/guide', searchUi);

      // ===== DeepSeek chat-demo 对等：消息版本分支切换（BranchSwitcher ‹ 1 / N ›） =====
      const branchFixture = { id: 's-ds', data: {
        meta: { title: 'DS' },
        writeDiffs: {},
        messages: [
          { role: 'user', content: 'edited question', _branch: { id: 't-new', kind: 'user', index: 1, count: 2, siblings: ['t-old', 't-new'] } },
          { role: 'assistant', content: 'second answer', _branch: { id: 'r-new', kind: 'assistant', index: 1, count: 2, siblings: ['r-old', 'r-new'] } },
        ],
      } };
      const branchSentBefore = sentMessages.length;
      const branchUi = await run(`
        state.session='s-ds';state.sessions=[{id:'s-ds',title:'DS',project:state.status.cwd,messages:2}];
        state.historyCache=${JSON.stringify(branchFixture)};state.historyLimit=60;state.runningSessions.clear();state._localRunning.clear();state._sending=false;state.language='zh';
        clearMessages();paintHistoryFromCache('s-ds',false);
        const boxes=[...document.querySelectorAll('#messages .branch-switcher')];
        const labels=boxes.map(b=>b.getAttribute('aria-label'));
        const counts=boxes.map(b=>b.querySelector('.branch-count')?.textContent||'');
        const prev=boxes.map(b=>b.querySelectorAll('.branch-nav')[0]);
        const next=boxes.map(b=>b.querySelectorAll('.branch-nav')[1]);
        const disabled=boxes.map(b=>[b.querySelectorAll('.branch-nav')[0]?.disabled,b.querySelectorAll('.branch-nav')[1]?.disabled]);
        prev[0].click();prev[1].click();
        return {count:boxes.length,labels,counts,disabled};
      `);
      await pause(150);
      const branchPosted = sentMessages.slice(branchSentBefore).filter(m => m.selectBranch !== undefined).map(m => m.selectBranch);
      check('DeepSeek 对等：用户/助手消息版本切换器显示 2 / 2（‹ 可点 › 禁用），点击 POST selectBranch 目标版本 id',
        branchUi.count === 2
          && branchUi.labels.every(l => l === '消息版本')
          && branchUi.counts.every(c => c === '2 / 2')
          && JSON.stringify(branchUi.disabled) === '[[false,true],[false,true]]'
          && branchPosted.includes('t-old') && branchPosted.includes('r-old'),
        { branchUi, branchPosted });
      await run(`state.runningSessions.clear();state._localRunning.clear();clearMessages();`);

      // ===== DeepSeek chat-demo 对等：消息附件卡片（MessageFile：图片缩略图/失败态/文件卡/点击预览） =====
      const attachUi = await run(`
        clearMessages();closeAttachmentPreview();
        const png='data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAFgwJ/lK3Q6wAAAABJRU5ErkJggg==';
        userBlock('s-ds','看附件',[
          {id:'a1',kind:'image',name:'shot.png',dataUrl:png,size:1234},
          {id:'a2',kind:'text',name:'notes.md',content:'hello world',size:11},
          {id:'a3',kind:'path',name:'archive.zip'},
        ],{noScroll:true,messageIndex:0});
        const row=document.querySelector('.bubble-attachments');
        const hasFiles=row?.classList.contains('has-files')||false;
        const thumb=row?.querySelector('.attach-thumb');
        const thumbStatus=thumb?.dataset.status||'';
        const thumbHasImg=!!thumb?.querySelector('img');
        const failed=renderMessageAttachment({id:'b1',kind:'image',name:'broken.png',dataUrl:''});
        const failedStatus=failed.dataset.status;
        const failedClass=failed.classList.contains('failed');
        const failedFallback=!!failed.querySelector('.attach-thumb-fallback');
        const files=[...row.querySelectorAll('.attach-card')].map(c=>({
          kind:c.dataset.kind,status:c.dataset.status,
          ext:c.querySelector('.attach-card-ext')?.textContent||'',
          name:c.querySelector('.attach-card-name')?.textContent||'',
          meta:c.querySelector('.attach-card-meta')?.textContent||'',
        }));
        thumb.click();
        const previewOpen=!document.getElementById('attachment-preview').classList.contains('hidden');
        const previewTitle=document.getElementById('attachment-preview-title')?.textContent||'';
        const previewImg=document.querySelector('#attachment-preview-body img')?.getAttribute('src')||'';
        closeAttachmentPreview();
        row.querySelector('.attach-card').click();
        const textPreview=document.querySelector('#attachment-preview-body pre')?.textContent||'';
        const textTitle=document.getElementById('attachment-preview-title')?.textContent||'';
        closeAttachmentPreview();
        const parsed=parseUserContent([
          {type:'image_url',image_url:{url:png}},
          {type:'text',text:'【附件：a.txt】\\n12345'},
          {type:'text',text:'[附件：bin.dat（二进制/不支持，路径已提供，可用 read_file 读取）]'},
          {type:'text',text:'正文'},
        ]);
        clearMessages();
        return {hasFiles,thumbStatus,thumbHasImg,failedStatus,failedClass,failedFallback,files,previewOpen,previewTitle,previewImg:textPreview?previewImg:previewImg,textPreview,textTitle,
          parsed:{text:parsed.text,kinds:parsed.attachments.map(a=>a.kind),names:parsed.attachments.map(a=>a.name),textSize:parsed.attachments[1]?.size}};
      `);
      check('DeepSeek 对等：消息附件卡片（图片缩略图与失败态/文件 EXT·名称·大小卡/点击预览/历史解析附件）',
        attachUi.hasFiles && attachUi.thumbStatus === 'done' && attachUi.thumbHasImg
          && attachUi.failedStatus === 'error' && attachUi.failedClass && attachUi.failedFallback
          && attachUi.files.length === 2
          && attachUi.files[0].kind === 'text' && attachUi.files[0].ext === 'MD' && attachUi.files[0].name === 'notes.md' && attachUi.files[0].meta === '11 B'
          && attachUi.files[1].kind === 'path' && attachUi.files[1].ext === 'ZIP' && attachUi.files[1].name === 'archive.zip' && attachUi.files[1].meta === '路径'
          && attachUi.previewOpen && attachUi.previewTitle === 'shot.png' && attachUi.previewImg.startsWith('data:image/png;base64,')
          && attachUi.textPreview === 'hello world' && attachUi.textTitle === 'notes.md'
          && attachUi.parsed.text === '正文' && JSON.stringify(attachUi.parsed.kinds) === JSON.stringify(['image','text','path'])
          && attachUi.parsed.names.join(',') === '图片,a.txt,bin.dat' && attachUi.parsed.textSize === 5,
        attachUi);

      // ===== OpenCode 对等：跨端命名主题（搜索/高亮即预览、Esc 还原、Enter/点击持久化 + CSS 变量同步） =====
      const themePostsBefore = settingsPosts.length;
      const themeUi = await run(`
        localStorage.removeItem('omni-web-theme');localStorage.removeItem('omni-web-theme-name');
        state.status.webTheme='light';state.themeName='opencode';state.language='zh';
        applyTheme('light','opencode');
        await loadThemes();
        openSettingsPane('theme');
        await new Promise(r=>setTimeout(r,60));
        const search=document.getElementById('theme-search');
        const initialCount=document.querySelectorAll('#theme-list .theme-item').length;
        search.value='tokyo';
        search.dispatchEvent(new Event('input',{bubbles:true}));
        await new Promise(r=>setTimeout(r,20));
        const preview={
          datasetName:document.documentElement.getAttribute('data-theme-name'),
          bg:document.documentElement.style.getPropertyValue('--bg'),
          primary:document.documentElement.style.getPropertyValue('--blue'),
          items:[...document.querySelectorAll('#theme-list .theme-item')].map(n=>n.dataset.theme),
          previewClass:!!document.querySelector('#theme-list .theme-item.preview'),
          committedName:state.themeName,
        };
        search.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true,cancelable:true}));
        await new Promise(r=>setTimeout(r,20));
        const restored={
          name:state.themeName,
          dataName:document.documentElement.getAttribute('data-theme-name'),
          bg:document.documentElement.style.getPropertyValue('--bg'),
          query:search.value,
        };
        search.value='forest';
        search.dispatchEvent(new Event('input',{bubbles:true}));
        await new Promise(r=>setTimeout(r,20));
        const forestBg=document.documentElement.style.getPropertyValue('--bg');
        search.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true,cancelable:true}));
        await new Promise(r=>setTimeout(r,120));
        const committed={
          name:state.themeName,
          dataName:document.documentElement.getAttribute('data-theme-name'),
          bg:document.documentElement.style.getPropertyValue('--bg'),
          primary:document.documentElement.style.getPropertyValue('--blue'),
          stored:localStorage.getItem('omni-web-theme-name'),
          activeItem:document.querySelector('#theme-list .theme-item.active')?.dataset.theme||'',
          statusName:state.status.themeName,
        };
        // 键盘 ↓ 预览下一个主题，Esc 还原已保存主题
        search.value='';search.dispatchEvent(new Event('input',{bubbles:true}));
        await new Promise(r=>setTimeout(r,20));
        search.dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowDown',bubbles:true,cancelable:true}));
        search.dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowDown',bubbles:true,cancelable:true}));
        await new Promise(r=>setTimeout(r,20));
        const arrowPreview=document.documentElement.getAttribute('data-theme-name');
        search.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true,cancelable:true}));
        await new Promise(r=>setTimeout(r,20));
        return {initialCount,preview,restored,forestBg,committed,arrowPreview,afterArrowEsc:document.documentElement.getAttribute('data-theme-name'),stateAfterEsc:state.themeName};
      `);
      const themePosts = settingsPosts.slice(themePostsBefore).filter(p => typeof p.themeName === 'string').map(p => p.themeName);
      check('OpenCode 对等：Web 命名主题列表（共享目录）、搜索/方向键高亮即预览 CSS 变量、Esc 还原、Enter 提交 POST themeName 并持久化本地',
        themeUi.initialCount === 3
          && themeUi.preview.datasetName === 'tokyonight'
          && themeUi.preview.bg === '#e1e2e7' && themeUi.preview.primary === '#2e7de9'
          && JSON.stringify(themeUi.preview.items) === JSON.stringify(['tokyonight']) && themeUi.preview.previewClass && themeUi.preview.committedName === 'opencode'
          && themeUi.restored.name === 'opencode' && themeUi.restored.dataName === null && themeUi.restored.bg === '' && themeUi.restored.query === ''
          && themeUi.forestBg === '#f0fff4'
          && themeUi.committed.name === 'probe-forest' && themeUi.committed.dataName === 'probe-forest'
          && themeUi.committed.bg === '#f0fff4' && themeUi.committed.primary === '#1a7f4b'
          && themeUi.committed.stored === 'probe-forest' && themeUi.committed.activeItem === 'probe-forest'
          && themeUi.committed.statusName === 'probe-forest'
          && themePosts.includes('probe-forest')
          && themeUi.arrowPreview === 'tokyonight' && themeUi.afterArrowEsc === 'probe-forest' && themeUi.stateAfterEsc === 'probe-forest',
        { themeUi, themePosts });

      // ===== OpenCode 对等：服务端持久队列（inbox.updated）、Take Back 不覆盖草稿、Prompt Stash =====
      const queueStashUi = await run(`
        state.session='s-ds';state.language='zh';state.inbox=[];state.stashItems=[];uiInboxReset=0;
        clearMessages();
        await api('/api/sessions/s-ds/inbox',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({text:'排队一'})});
        await api('/api/sessions/s-ds/inbox',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({text:'排队二'})});
        await queueMessage('排队三');
        const count1=document.querySelectorAll('.queue-item').length;
        const takeBtns=document.querySelectorAll('.queue-item .qi-take').length;
        input.value='';
        document.querySelector('.queue-item .qi-take').click();
        await new Promise(r=>setTimeout(r,120));
        const filled=input.value;
        const rowsAfter=document.querySelectorAll('.queue-item').length;
        // 取回时输入框已有草稿 → 不覆盖，转存 Stash
        await api('/api/sessions/s-ds/inbox',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({text:'待取回'})});
        state.inbox=(await api('/api/sessions/s-ds/inbox')).items;
        renderQueueList();
        input.value='保留草稿';
        const takeAll=document.querySelectorAll('.queue-item .qi-take');
        takeAll[takeAll.length-1].click();
        await new Promise(r=>setTimeout(r,120));
        const draftKept=input.value;
        openStashModal();
        await new Promise(r=>setTimeout(r,150));
        const stashCount=document.querySelectorAll('#stash-list .stash-item').length;
        const stashText=document.querySelector('#stash-list .stash-text')?.textContent||'';
        const restoreBtn=document.querySelector('#stash-list .stash-item .secondary-button');
        restoreBtn?.click();
        await new Promise(r=>setTimeout(r,150));
        const restored=input.value;
        return {
          count1,takeBtns,filled,rowsAfter,draftKept,stashCount,stashText,restored,
          modalClosed:document.getElementById('stash-modal').classList.contains('hidden'),
          stashBtn:!!document.getElementById('btn-stash'),
        };
      `);
      check('OpenCode 对等：运行中排队写入服务端 inbox；Take Back 空输入框回填、已有草稿不覆盖并存入 Stash；Stash 面板恢复',
        queueStashUi.count1 === 3 && queueStashUi.takeBtns === 3
          && queueStashUi.filled === '排队一' && queueStashUi.rowsAfter === 2
          && queueStashUi.draftKept === '保留草稿'
          && queueStashUi.stashCount === 1 && queueStashUi.stashText === '待取回'
          && queueStashUi.restored === '待取回' && queueStashUi.modalClosed && queueStashUi.stashBtn
          && stashPushes.includes('待取回') && stashPushes.includes('保留草稿'),
        { queueStashUi, stashPushes });

      // ===== DeepSeek chat-demo 对等：设置 · 数据页历史 ZIP 导出/导入 =====
      const backupUi = await run(`
        openSettingsPane('history');
        const pane=document.querySelector('#settings-modal .settings-pane[data-pane="history"]');
        const nav=document.querySelector('.settings-nav-item[data-pane="history"]');
        const info={
          paneActive:!!pane && pane.classList.contains('active'),
          navActive:!!nav && nav.classList.contains('active'),
          exportLabel:document.querySelector('#btn-export-history')?.textContent||'',
          importLabel:document.querySelector('#btn-import-history')?.textContent||'',
          sub:pane?.querySelector('.settings-pane-sub')?.textContent||'',
        };
        const clicks=[];
        const origCreate=URL.createObjectURL;URL.createObjectURL=()=> 'blob:probe';
        const origRevoke=URL.revokeObjectURL;URL.revokeObjectURL=()=>{};
        const origClick=HTMLAnchorElement.prototype.click;
        HTMLAnchorElement.prototype.click=function(){clicks.push({href:this.href,download:this.download});};
        const origConfirm=window.confirm;window.confirm=()=>true;
        await exportHistoryZip();
        const file=new File([new Uint8Array([80,75,3,4,1,2,3,4])],'backup.zip',{type:'application/zip'});
        const imported=await importHistoryZip(file);
        HTMLAnchorElement.prototype.click=origClick;URL.createObjectURL=origCreate;URL.revokeObjectURL=origRevoke;window.confirm=origConfirm;
        document.querySelector('#btn-export-history')?.click();
        return {info,clicks,imported};
      `);
      await pause(120);
      const backupNav = await run(`return {open:!document.getElementById('settings-modal').classList.contains('hidden'), sessions:Array.isArray(state.sessions)?state.sessions.length:-1};`);
      check('DeepSeek 对等：设置「数据」页导出历史 ZIP（下载文件名）并导入 ZIP（确认后 POST 原始字节 + 刷新会话）',
        backupUi.info.paneActive && backupUi.info.navActive
          && backupUi.info.exportLabel === '导出 ZIP' && backupUi.info.importLabel === '导入 ZIP'
          && backupUi.clicks.length === 1 && backupUi.clicks[0].download === 'omni_data-2026-12-26.zip'
          && backupUi.imported === true
          && historyExportHits >= 2
          && historyImports.length === 1 && historyImports[0].bytes === 8
          && historyImports[0].contentType === 'application/zip'
          && JSON.stringify(historyImports[0].head) === '[80,75,3,4]',
        { info: backupUi.info, clips: backupUi.clicks, hits: historyExportHits, imports: historyImports, backupNav });

      // ===== DeepSeek chat-demo 对等：回复步骤时间线（ReplyArea / SearchPanel 状态） =====
      const timelineUi = await run(`
        try {
        clearMessages();state.session='s-timeline';state.sessions=[{id:'s-timeline',title:'Timeline',project:'/fixture',messages:3}];
        state.historyCache={id:'s-timeline',data:${JSON.stringify(uiTimelineFixture)}};state.historyLimit=60;state.runningSessions.clear();state._localRunning.clear();state._sending=false;state.language='zh';
        paintHistoryFromCache('s-timeline',false);
        const area=document.querySelector('#messages .reply-area');
        const title=area?.querySelector('.reply-area-title')?.textContent||'';
        const status=area?.dataset.status||'';
        const hasThinking=!!area?.querySelector('.thinking');
        const hasAnswer=!!document.querySelector('#messages .msg.assistant');
        const searchSummary=area?.querySelector('.search-summary .explored-title')?.textContent||'';
        const chips=[...area?.querySelectorAll('.search-chip')||[]].map(n=>n.textContent);
        area?.querySelector('.reply-area-head')?.click();
        const collapsed=!!area?.querySelector('.reply-area-steps')?.classList.contains('hidden');
        area?.querySelector('.reply-area-head')?.click();
        const reopened=!(area?.querySelector('.reply-area-steps')?.classList.contains('hidden'));
        const wip=document.createElement('div');wip.className='explored-block';renderSearchBlock(wip,'web_search',[],{status:'wip',query:'vue'});
        const wipTitle=wip.querySelector('.explored-title')?.textContent||'';const wipStatus=wip.dataset.status;
        const openWip=document.createElement('div');renderSearchBlock(openWip,'web_fetch',[],{status:'wip',url:'https://x.test'});
        const openWipTitle=openWip.querySelector('.explored-title')?.textContent||'';
        const failed=document.createElement('div');renderSearchBlock(failed,'web_search',[],{status:'failed',detail:'network down'});
        const failedTitle=failed.querySelector('.explored-title')?.textContent||'';const failedDetail=failed.querySelector('.explored-item.error')?.textContent||'';
        const empty=document.createElement('div');renderSearchBlock(empty,'web_search',[],{status:'empty'});
        const emptyTitle=empty.querySelector('.explored-title')?.textContent||'';
        const stopped=document.createElement('div');renderSearchBlock(stopped,'web_search',[],{status:'stopped'});
        const stoppedTitle=stopped.querySelector('.explored-title')?.textContent||'';
        const tb=thinkingBlock('s-timeline');tb._chars=1;tb._body.textContent='x';tb.finish({stopped:true});
        const stoppedThink=tb._head.textContent;
        clearMessages();
        // 实时时间线：思考收口后搜索 wip 标题变「正在搜索」，完成后答案到达置「已思考（用时 N 秒）」
        state.session='s-live';state.language='zh';
        const lt=startLiveThinking('s-live');lt._claimed=true;lt._chars=1;lt._body.textContent='plan';lt.finish();
        const liveArea=document.querySelector('#messages .reply-area')?._area;
        const liveSearch=toolBlock('s-live',{name:'web_search',args:{query:'vue'},argsPreview:'vue',seq:1},liveArea.stepsEl);
        const liveWipTitle=liveArea.titleEl?.textContent||'';
        liveSearch.result({ok:true,detail:{sources:[{url:'https://vuejs.org',title:'Vue'}]}});
        const liveSearchSummary=liveArea.stepsEl.querySelector('.search-summary .explored-title')?.textContent||'';
        const ans=assistantBlock('s-live');ans._text='hi';ans._streaming=false;ans.paint();
        const liveDoneTitle=liveArea.titleEl?.textContent||'';
        const liveDoneStatus=liveArea.el.dataset.status;
        clearMessages();
        return {title,status,hasThinking,hasAnswer,searchSummary,chips,collapsed,reopened,wipTitle,wipStatus,openWipTitle,failedTitle,failedDetail,emptyTitle,stoppedTitle,stoppedThink,liveWipTitle,liveSearchSummary,liveDoneTitle,liveDoneStatus};
        } catch (e) { return { error: e.stack || String(e) }; }
      `);
      check('DeepSeek 对等：回复步骤时间线（ReplyArea 思考+搜索统一可折叠、「已思考（用时 N 秒）」、搜索 wip/failed/empty/stopped 状态、思考已停止）',
        timelineUi.title === '已思考（用时 3 秒）' && timelineUi.status === 'done' && timelineUi.hasThinking && timelineUi.hasAnswer
          && timelineUi.searchSummary === '已阅读 2 个网页' && timelineUi.chips.includes('typescriptlang.org') && timelineUi.chips.includes('github.com')
          && timelineUi.collapsed && timelineUi.reopened
          && timelineUi.wipTitle === '正在搜索「vue」' && timelineUi.wipStatus === 'wip'
          && timelineUi.openWipTitle.includes('正在打开网页 https://x.test')
          && timelineUi.failedTitle === '搜索失败' && timelineUi.failedDetail === 'network down'
          && timelineUi.emptyTitle === '未找到相关结果' && timelineUi.stoppedTitle === '已停止' && timelineUi.stoppedThink.includes('已停止')
          && timelineUi.liveWipTitle === '正在搜索' && timelineUi.liveSearchSummary === '已阅读 1 个网页'
          && timelineUi.liveDoneTitle.startsWith('已思考（用时') && timelineUi.liveDoneStatus === 'done',
        timelineUi);

      // ===== OpenCode 对等：会话导出选项（Markdown/JSON、project/temp、思考/工具/脱敏、复制/保存结果弹窗） =====
      const exportBefore = exportRequests.length;
      const exportUi = await run(`
        state.session='s-ds';state.sessions=[{id:'s-ds',title:'DS',project:'/fixture',messages:2}];state.language='zh';
        openExportDialog({id:'s-ds'});
        await new Promise(r=>setTimeout(r,20));
        const modal=document.querySelector('.modal.dynamic-modal');
        const title=modal?.querySelector('.modal-head h2')?.textContent||'';
        const rows1=[...modal.querySelectorAll('.export-row')].map(n=>({row:n.dataset.row,label:n.querySelector('.export-row-label')?.textContent,value:n.querySelector('.export-row-value')?.textContent}));
        modal.querySelector('.export-row[data-row="format"]').click();
        const rows2=[...modal.querySelectorAll('.export-row')].map(n=>({row:n.dataset.row,label:n.querySelector('.export-row-label')?.textContent,value:n.querySelector('.export-row-value')?.textContent}));
        modal.querySelector('.export-row[data-row="sanitize"]').click();
        const sanitizeVal=modal.querySelector('.export-row[data-row="sanitize"] .export-row-value')?.textContent||'';
        let copied=null;const origExec=document.execCommand;document.execCommand=()=>{const ta=[...document.querySelectorAll('textarea')].find(n=>n.style.position==='fixed');copied=ta?.value??null;return true;};
        document.dispatchEvent(new KeyboardEvent('keydown',{key:'c',bubbles:true,cancelable:true}));
        await new Promise(r=>setTimeout(r,100));
        document.execCommand=origExec;
        const closedAfterCopy=!document.querySelector('.modal.dynamic-modal');
        // 键盘：↓ 选到 location，空格切到 temp；Enter 保存并显示结果弹窗
        openExportDialog('s-ds');
        await new Promise(r=>setTimeout(r,15));
        const m2=document.querySelector('.modal.dynamic-modal');
        document.dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowDown',bubbles:true,cancelable:true}));
        document.dispatchEvent(new KeyboardEvent('keydown',{key:' ',bubbles:true,cancelable:true}));
        const selectedRow=m2.querySelector('.export-row.selected')?.dataset.row||'';
        const locVal=m2.querySelector('.export-row[data-row="location"] .export-row-value')?.textContent||'';
        document.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true,cancelable:true}));
        await new Promise(r=>setTimeout(r,100));
        const resultModal=document.querySelector('.modal.dynamic-modal');
        const resultTitle=resultModal?.querySelector('.modal-head h2')?.textContent||'';
        const resultPath=resultModal?.querySelector('.export-result-path')?.textContent||'';
        let copiedPath=null;let origExec2=document.execCommand;document.execCommand=()=>{const ta=[...document.querySelectorAll('textarea')].find(n=>n.style.position==='fixed');copiedPath=ta?.value??null;return true;};
        resultModal?.querySelector('.export-actions .secondary-button')?.click();
        document.execCommand=origExec2;
        const copyPathLabel=resultModal?.querySelector('.export-actions .secondary-button')?.textContent||'';
        resultModal?.querySelector('.modal-head .icon-button')?.click();
        const resultClosed=!document.querySelector('.modal.dynamic-modal');
        // Esc 关闭选项弹窗
        openExportDialog('s-ds');
        await new Promise(r=>setTimeout(r,10));
        document.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true,cancelable:true}));
        const escClosed=!document.querySelector('.modal.dynamic-modal');
        return {title,rows1,rows2,sanitizeVal,copied,closedAfterCopy,selectedRow,locVal,resultTitle,resultPath,copiedPath,copyPathLabel,resultClosed,escClosed};
      `);
      const exportReqs = exportRequests.slice(exportBefore);
      check('OpenCode 对等：导出选项弹窗（Markdown/JSON 行切换、Sanitize、C 复制 query、键盘切换 temp + Enter 保存并显示结果/复制路径、Esc 关闭）',
        exportUi.title === '导出会话'
          && JSON.stringify(exportUi.rows1.map(r=>r.row)) === JSON.stringify(['format','location','thinking','tools'])
          && exportUi.rows1[0].value === 'Markdown' && exportUi.rows1[1].value === '项目目录'
          && exportUi.rows1[2].value === '包含' && exportUi.rows1[3].value === '包含'
          && JSON.stringify(exportUi.rows2.map(r=>r.row)) === JSON.stringify(['format','location','sanitize'])
          && exportUi.rows2[0].value === 'JSON' && exportUi.sanitizeVal === '开启'
          && exportUi.copied === '{"format":"omni-session","messages":[]}' && exportUi.closedAfterCopy
          && exportUi.selectedRow === 'location' && exportUi.locVal === '临时目录'
          && exportUi.resultTitle === '会话已导出' && exportUi.resultPath.includes('已保存到 /probe/exports/session-probe.md')
          && exportUi.copiedPath === '/probe/exports/session-probe.md' && exportUi.copyPathLabel.includes('已复制') && exportUi.resultClosed && exportUi.escClosed
          && exportReqs.length === 2
          && exportReqs[0].format === 'json' && exportReqs[0].thinking === '1' && exportReqs[0].tools === '1' && exportReqs[0].sanitize === '1' && exportReqs[0].location === null
          && exportReqs[1].format === 'markdown' && exportReqs[1].location === 'temp' && exportReqs[1].thinking === '1' && exportReqs[1].tools === '1' && exportReqs[1].sanitize === '0',
        { exportUi, exportReqs });

      // ===== OpenCode 对等：消息级 fork（DialogFork：完整会话 + 用户消息倒序；before 分叉并恢复提问/附件到输入框） =====
      const forkBefore = forkRequests.length;
      const forkUi = await run(`
        state.session='s-fork';state.sessions=[{id:'s-fork',title:'ForkSrc',project:'/fixture',messages:4}];state.language='zh';state.attachments=[];input.value='';autoResize();
        openForkDialog({id:'s-fork'});
        await new Promise(r=>setTimeout(r,80));
        const modal=document.querySelector('.modal.dynamic-modal');
        const title=modal?.querySelector('.modal-head h2')?.textContent||'';
        const rows=[...modal.querySelectorAll('.fork-row')].map(n=>({fork:n.dataset.fork||'',index:n.dataset.forkIndex||'',title:n.querySelector('.fork-row-title')?.textContent||''}));
        modal.querySelector('.fork-row[data-fork-index="2"]').click();
        await new Promise(r=>setTimeout(r,150));
        const after={modalClosed:!document.querySelector('.modal.dynamic-modal'),session:state.session,input:input.value,atts:state.attachments.map(a=>({kind:a.kind,name:a.name,size:a.size})),chips:document.querySelectorAll('#attach-list .attach-chip').length};
        state.attachments=[];renderAttachList();input.value='';autoResize();
        // 完整会话
        state.session='s-fork';openForkDialog('s-fork');
        await new Promise(r=>setTimeout(r,70));
        const m2=document.querySelector('.modal.dynamic-modal');
        const fullTitle=m2.querySelector('.fork-row[data-fork="full"] .fork-row-title')?.textContent||'';
        m2.querySelector('.fork-row[data-fork="full"]').click();
        await new Promise(r=>setTimeout(r,150));
        const full={closed:!document.querySelector('.modal.dynamic-modal'),session:state.session,input:input.value};
        // 历史用户消息操作按钮「从此消息分叉」直接 beforeIndex 分叉并恢复输入
        state.session='s-fork';state.sessions=[{id:'s-fork',title:'ForkSrc',project:'/fixture',messages:4}];
        state.historyCache={id:'s-fork',data:${JSON.stringify(uiForkFixture)}};state.historyLimit=60;state.runningSessions.clear();state._localRunning.clear();state._sending=false;
        clearMessages();paintHistoryFromCache('s-fork',false);
        const btns=[...document.querySelectorAll('#messages .msg.user .msg-actions button')].filter(b=>b.title==='从此消息分叉');
        btns[1]?.click();
        await new Promise(r=>setTimeout(r,150));
        const msgFork={buttons:btns.length,session:state.session,input:input.value,chips:document.querySelectorAll('#attach-list .attach-chip').length};
        state.attachments=[];renderAttachList();input.value='';autoResize();clearMessages();
        return {title,rows,after,fullTitle,full,msgFork};
      `);
      const forkReqs = forkRequests.slice(forkBefore);
      check('OpenCode 对等：分叉会话弹窗（完整会话 + 用户消息倒序、beforeIndex 分叉恢复提问与附件、完整会话 n、消息按钮直接从此分叉）',
        forkUi.title === '分叉会话' && forkUi.rows.length === 3
          && forkUi.rows[0].fork === 'full' && forkUi.rows[0].title === '完整会话'
          && forkUi.rows[1].index === '2' && forkUi.rows[1].title.includes('second question') && forkUi.rows[1].title.includes('2 个附件')
          && forkUi.rows[2].index === '0' && forkUi.rows[2].title === 'first question'
          && forkUi.after.modalClosed && forkUi.after.session === 'probe-fork-1' && forkUi.after.input === 'second question'
          && JSON.stringify(forkUi.after.atts.map(a=>a.kind)) === JSON.stringify(['text','image'])
          && forkUi.after.atts[0].name === 'note.txt' && forkUi.after.atts[0].size === 5 && forkUi.after.chips === 2
          && forkUi.fullTitle === '完整会话' && forkUi.full.closed && forkUi.full.session === 'probe-fork-2' && forkUi.full.input === ''
          && forkUi.msgFork.buttons === 2 && forkUi.msgFork.session === 'probe-fork-3' && forkUi.msgFork.input === 'second question' && forkUi.msgFork.chips === 2
          && forkReqs.length === 3
          && forkReqs[0].body.beforeIndex === 2 && forkReqs[1].body.n === 4 && forkReqs[2].body.beforeIndex === 2,
        { forkUi, forkReqs });

      // ===== OpenCode question / Codex request_user_input 对等：Web 多问题提问卡片（进度/描述/单选多选/上一题/answers 矩阵） =====
      const multiAskBefore = interactionPosts.length;
      const multiAskUi = await run(`
        clearMessages();clearWaitersForSession('s-ui');state.session='s-ui';state.sessions=[];state.language='zh';
        interactionCard({ sessionId:'s-ui', type:'ask', id:'q-multi', headSlot:1, question:'选环境', options:['本地','远程'], multiple:false, questions:[
          { question:'选环境', header:'环境', options:[{label:'本地',description:'本机运行'},{label:'远程',description:'远端运行'}], multiple:false },
          { question:'选检查', header:'检查', options:[{label:'测试'},{label:'类型检查'},{label:'Lint'}], multiple:true },
        ]});
        const card=document.querySelector('.interaction-card.ask');
        const progress1=card.querySelector('.ic-progress')?.textContent||'';
        const q1=card.querySelector('.ic-question')?.textContent||'';
        const desc=card.querySelector('.ask-option .opt-desc')?.textContent||'';
        const role1=card.querySelector('.ask-option')?.getAttribute('role');
        card.querySelectorAll('.ask-option')[0].click();
        [...card.querySelectorAll('.ic-actions button')].find(b=>b.textContent==='下一题').click();
        const progress2=card.querySelector('.ic-progress')?.textContent||'';
        const q2=card.querySelector('.ic-question')?.textContent||'';
        const role2=card.querySelector('.ask-option')?.getAttribute('role');
        card.querySelectorAll('.ask-option')[0].click();
        card.querySelectorAll('.ask-option')[2].click();
        [...card.querySelectorAll('.ic-actions button')].find(b=>b.textContent==='上一题').click();
        const backProgress=card.querySelector('.ic-progress')?.textContent||'';
        const backSelected=[...card.querySelectorAll('.ask-option.selected .opt-text')].map(n=>n.textContent);
        [...card.querySelectorAll('.ic-actions button')].find(b=>b.textContent==='下一题').click();
        const forwardSelected=card.querySelectorAll('.ask-option.selected').length;
        [...card.querySelectorAll('.ic-actions button')].find(b=>b.textContent==='确认').click();
        await new Promise(r=>setTimeout(r,80));
        const post=[...window.__probeInteractionPosts||[]];
        return {progress1,q1,desc,role1,progress2,q2,role2,backProgress,backSelected,forwardSelected};
      `);
      const multiAskPost = interactionPosts.slice(multiAskBefore).find(p => p.kind === 'ask' && p.body.askId === 'q-multi');
      await run(`bus.emit('ask.resolved',{sessionId:'s-ui',askId:'q-multi',choices:${JSON.stringify(multiAskPost?.body?.choices ?? null)},answers:${JSON.stringify(multiAskPost?.body?.answers ?? null)}});`);
      const multiAskAfter = await run(`
        const users=[...document.querySelectorAll('#messages .msg.user')].map(n=>n.dataset.rawText||'');
        const removed=!document.querySelector('.interaction-card.ask');
        clearMessages();clearWaitersForSession('s-ui');
        return {removed,users,post:null};
      `);
      check('OpenCode/Codex 对等：Web 多问题提问卡（1/2 进度、选项描述、单选/多选、上一题保留草稿、提交 answers 矩阵并回显用户回答）',
        multiAskUi.progress1 === '问题 1/2 · 环境' && multiAskUi.q1 === '选环境' && multiAskUi.desc === '本机运行'
          && multiAskUi.role1 === 'radio' && multiAskUi.progress2 === '问题 2/2 · 检查' && multiAskUi.q2 === '选检查'
          && multiAskUi.role2 === 'checkbox' && multiAskUi.backProgress === '问题 1/2 · 环境'
          && JSON.stringify(multiAskUi.backSelected) === JSON.stringify(['本地']) && multiAskUi.forwardSelected === 2
          && !!multiAskPost
          && JSON.stringify(multiAskPost.body.answers) === JSON.stringify([['本地'], ['测试', 'Lint']])
          && JSON.stringify(multiAskPost.body.choices) === JSON.stringify(['本地', '测试', 'Lint'])
          && multiAskAfter.removed && multiAskAfter.users.some(t => t.includes('用户回答：1. 本地；2. 测试、Lint')),
        { multiAskUi, multiAskPost, multiAskAfter });

      // ===== OpenCode permission / Codex approval 对等：Web 审批多决策（本会话记住 / 拒绝并说明） =====
      const decisionBefore = interactionPosts.length;
      const decisionUi = await run(`
        try {
        clearMessages();clearWaitersForSession('s-ui');state.session='s-ui';state.language='zh';
        interactionCard({ sessionId:'s-ui', type:'approval', id:'ap-remember', reason:'需要确认', summary:'$ echo mock-ok' });
        const card=document.querySelector('.interaction-card.approval');
        const labels=[...card.querySelectorAll('.ic-actions button')].map(b=>b.textContent);
        [...card.querySelectorAll('.ic-actions button')].find(b=>b.textContent==='本会话记住').click();
        await new Promise(r=>setTimeout(r,60));
        const card2ExistsAfterRemember=!!document.querySelector('.interaction-card.approval');
        bus.emit('approval.resolved',{sessionId:'s-ui',approvalId:'ap-remember',allow:true,remember:true});
        const metaRemember=[...document.querySelectorAll('#messages .meta-line')].map(n=>n.textContent).join('\\n');
        interactionCard({ sessionId:'s-ui', type:'approval', id:'ap-feedback', reason:'需要确认', summary:'$ rm -rf tmp' });
        const card3=document.querySelector('.interaction-card.approval');
        [...card3.querySelectorAll('.ic-actions button')].find(b=>b.textContent==='拒绝并说明…').click();
        const fbVisible=!card3.querySelector('.approval-feedback').classList.contains('hidden');
        card3.querySelector('.approval-feedback-input').value='改用 mv 到临时目录';
        [...card3.querySelectorAll('.approval-feedback button')].find(b=>b.textContent==='提交拒绝说明').click();
        await new Promise(r=>setTimeout(r,60));
        bus.emit('approval.resolved',{sessionId:'s-ui',approvalId:'ap-feedback',allow:false,feedback:'改用 mv 到临时目录'});
        const metaFeedback=[...document.querySelectorAll('#messages .meta-line')].map(n=>n.textContent).join('\\n');
        // 允许本次 / 拒绝 按钮同样走 POST（检查按钮存在）
        interactionCard({ sessionId:'s-ui', type:'approval', id:'ap-once', reason:'需要确认', summary:'$ echo once' });
        const card4=document.querySelector('.interaction-card.approval');
        const allowBtn=[...card4.querySelectorAll('.ic-actions button')].find(b=>b.textContent==='允许执行');
        allowBtn.click();
        await new Promise(r=>setTimeout(r,60));
        const cardRemoved=!document.querySelector('.interaction-card.approval');
        if (!cardRemoved) { bus.emit('approval.resolved',{sessionId:'s-ui',approvalId:'ap-once',allow:true}); }
        clearMessages();clearWaitersForSession('s-ui');
        return {labels,card2ExistsAfterRemember,metaRemember,fbVisible,metaFeedback};
        } catch (e) { return { error: e.stack || String(e) }; }
      `);
      const decisionReqs = interactionPosts.slice(decisionBefore);
      const rememberReq = decisionReqs.find(p => p.kind === 'approval' && p.body.approvalId === 'ap-remember');
      const feedbackReq = decisionReqs.find(p => p.kind === 'approval' && p.body.approvalId === 'ap-feedback');
      const allowReq = decisionReqs.find(p => p.kind === 'approval' && p.body.approvalId === 'ap-once');
      check('OpenCode/Codex 对等：Web 审批卡片多决策（本会话记住 POST remember、拒绝并说明输入 POST feedback、允许本次 POST allow，resolved 元信息区分）',
        JSON.stringify(decisionUi.labels) === JSON.stringify(['拒绝并说明…', '拒绝', '本会话记住', '允许执行'])
          && decisionUi.card2ExistsAfterRemember && !!rememberReq
          && rememberReq.body.allow === true && rememberReq.body.remember === true
          && decisionUi.metaRemember.includes('已允许（本会话记住）')
          && decisionUi.fbVisible && !!feedbackReq
          && feedbackReq.body.allow === false && feedbackReq.body.feedback === '改用 mv 到临时目录'
          && decisionUi.metaFeedback.includes('已拒绝并说明：改用 mv 到临时目录')
          && !!allowReq && allowReq.body.allow === true && allowReq.body.remember === undefined,
        { decisionUi, rememberReq, feedbackReq, allowReq });

      // ===== Codex managed worktree / OpenCode Worktrees 对等：Web 托管 worktree 面板（列表/新建/脏状态删除确认/切换） =====
      const wtUi = await run(`
        try {
        closeAllComposerPops();state.language='zh';state.status.cwd='/fixture';state.session='s-wt';state.sessions=[];
        await openWorktreesModal();
        const modal=document.querySelector('.modal.dynamic-modal');
        const title=modal?.querySelector('.modal-head h2')?.textContent||'';
        const rowsBefore=[...modal.querySelectorAll('.wt-row')].map(r=>({
          name:r.querySelector('.wt-name span')?.textContent||'',
          branch:r.querySelector('.wt-branch')?.textContent||'',
          dirty:!!r.querySelector('.wt-badge.dirty'),
          current:!!r.querySelector('.wt-badge.current'),
          path:r.querySelector('.wt-path')?.textContent||'',
        }));
        const rootMeta=modal.querySelector('.wt-meta')?.textContent||'';
        // 新建并切换
        modal.querySelector('.wt-create input').value='feat-new';
        modal.querySelector('.wt-create .primary-button').click();
        await new Promise(r=>setTimeout(r,180));
        const afterCreateClosed=!document.querySelector('.modal.dynamic-modal');
        // 重新打开 → 删除脏 worktree（uiConfirm 注入确认）
        await openWorktreesModal();
        await new Promise(r=>setTimeout(r,30));
        const modal2=document.querySelector('.modal.dynamic-modal');
        const origConfirm=window.uiConfirm;window.uiConfirm=async()=>true;
        const dirtyRow=[...modal2.querySelectorAll('.wt-row')].find(r=>r.querySelector('.wt-name span')?.textContent==='wip-bug');
        dirtyRow.querySelector('.wt-actions .danger').click();
        await new Promise(r=>setTimeout(r,180));
        window.uiConfirm=origConfirm;
        const rowsAfter=[...modal2.querySelectorAll('.wt-row .wt-name span:first-child')].map(n=>n.textContent);
        const stillOpen=!!document.querySelector('.modal.dynamic-modal');
        document.querySelector('.modal.dynamic-modal .modal-head .icon-button')?.click();
        // /worktrees 斜杠命令打开面板
        await runSlashCommand('/worktrees');
        await new Promise(r=>setTimeout(r,40));
        const slashOpen=!!document.querySelector('.modal.dynamic-modal');
        const slashTitle=document.querySelector('.modal.dynamic-modal .modal-head h2')?.textContent||'';
        document.querySelector('.modal.dynamic-modal .modal-head .icon-button')?.click();
        return {title,rowsBefore,rootMeta,afterCreateClosed,rowsAfter,stillOpen,slashOpen,slashTitle};
        } catch (e) { return { error: e.stack || String(e) }; }
      `);
      const wtCreateReq = worktreeCreates[worktreeCreates.length - 1];
      const wtRemoveReq = worktreeRemoves[worktreeRemoves.length - 1];
      const wtSessionWs = sessionWorkspacePosts[sessionWorkspacePosts.length - 1];
      check('Codex/OpenCode 对等：Web 托管 worktree 面板（列表分支/脏状态徽标、新建并切换、脏 worktree 确认后 force 删除、/worktrees 命令打开）',
        wtUi.title === '托管 Worktree'
          && wtUi.rowsBefore.length === 2
          && wtUi.rowsBefore[0].name === 'feat-login' && wtUi.rowsBefore[0].branch === 'omni/feat-login' && !wtUi.rowsBefore[0].dirty
          && wtUi.rowsBefore[1].name === 'wip-bug' && wtUi.rowsBefore[1].dirty && wtUi.rowsBefore[1].path === '/wt/wip-bug'
          && wtUi.rootMeta.includes('主仓库：/fixture')
          && wtUi.afterCreateClosed && wtCreateReq?.name === 'feat-new'
          && wtSessionWs?.sessionId === 's-wt' && wtSessionWs?.dir === '/wt/feat-new'
          && JSON.stringify(wtUi.rowsAfter) === JSON.stringify(['feat-login', 'feat-new'])
          && wtUi.stillOpen && wtRemoveReq?.name === 'wip-bug' && wtRemoveReq?.force === true
          && wtUi.slashOpen && wtUi.slashTitle === '托管 Worktree',
        { wtUi, wtCreateReq, wtRemoveReq, wtSessionWs });

      // ===== 通知中心（分类/未读；OpenCode attention / session-tabs unread 对等） =====
      const notifUi = await run(`
        try {
        await fetch('/__probe/notifications/reset',{method:'POST'});
        localStorage.removeItem('omni-web-notifications');
        state.notifications=[];state.notifSeq=0;renderNotificationBadge();
        state.session='s-current';state.language='zh';
        state.sessions=[{id:'probe-fork-1',title:'Other',project:'/fixture',messages:0},{id:'s-current',title:'Current',project:'/fixture',messages:0}];
        bus.emit('approval.request',{sessionId:'probe-fork-1',approvalId:'n-ap',tool:'run_command',summary:'$ rm x',reason:'危险'});
        bus.emit('ask.request',{sessionId:'probe-fork-1',askId:'n-ask',question:'选哪个？',options:['A','B']});
        bus.emit('subagent.background',{sessionId:'probe-fork-1',status:'ok',name:'research',durationMs:120});
        bus.emit('error',{sessionId:'probe-fork-1',message:'boom'});
        await new Promise(r=>setTimeout(r,40));
        const cats=state.notifications.map(n=>n.category);
        const unreadBefore=state.notifications.filter(n=>!n.read).length;
        const badge=document.getElementById('notif-badge');
        const badgeText=badge?.textContent||'';
        const badgeHidden=badge?.classList.contains('hidden');
        const askNote=state.notifications.find(n=>n.category==='question');
        const askUnread=askNote&&!askNote.read;
        bus.emit('ask.resolved',{sessionId:'probe-fork-1',askId:'n-ask',choices:['A']});
        await new Promise(r=>setTimeout(r,30));
        const askReadAfterResolve=askNote?.read===true;
        const askCardGone=!document.querySelector('.interaction-card.ask');
        // 当前可见会话完成通知默认已读（历史保留）
        const currentDone=pushWebNotification({category:'done',sessionId:'s-current',text:t('notif.doneText')});
        const currentDoneRead=currentDone?.read===true;
        // 其它会话完成（SSE run.end）→ 未读
        bus.emit('run.end',{sessionId:'probe-fork-1',reason:'completed'});
        await new Promise(r=>setTimeout(r,120));
        const otherDone=state.notifications.find(n=>n.category==='done'&&n.sessionId==='probe-fork-1');
        const otherDoneUnread=otherDone?.read===false;
        renderSessionList();
        const rowUnread=!!document.querySelector('.session-item .session-unread');
        // 持久化
        const stored=JSON.parse(localStorage.getItem('omni-web-notifications')||'[]');
        const storedHit=stored.some(n=>n.refId==='n-ap');
        // 打开通知中心：分类过滤 + 点击跳转/已读 + 全部已读 + 清除已读
        openNotificationsModal();
        await new Promise(r=>setTimeout(r,30));
        let modal=document.querySelector('.modal.dynamic-modal');
        const modalTitle=modal?.querySelector('.modal-head h2')?.textContent||'';
        const filters=[...modal.querySelectorAll('.notif-filter')].map(n=>n.textContent);
        const itemsAll=modal.querySelectorAll('.notif-item').length;
        [...modal.querySelectorAll('.notif-filter')].find(b=>b.dataset.filter==='error').click();
        const errorItems=[...modal.querySelectorAll('.notif-item')].map(n=>n.dataset.category);
        // 点 error 通知 → 已读、关闭面板并跳转会话
        modal.querySelector('.notif-item')?.click();
        await new Promise(r=>setTimeout(r,160));
        const clickedClosed=!document.querySelector('.modal.dynamic-modal');
        const clickedSession=state.session;
        const errorNoteRead=state.notifications.find(n=>n.category==='error'&&n.sessionId==='probe-fork-1')?.read===true;
        // 切到会话已把该会话通知全部标记已读；再制造一条其它会话未读测试“全部已读/清除已读”
        pushWebNotification({category:'info',sessionId:'another-session',text:'未读测试'});
        openNotificationsModal();
        await new Promise(r=>setTimeout(r,30));
        modal=document.querySelector('.modal.dynamic-modal');
        const unreadBeforeAll=state.notifications.filter(n=>!n.read).length;
        [...modal.querySelectorAll('.export-footer button')].find(b=>b.textContent==='全部已读')?.click();
        await new Promise(r=>setTimeout(r,70));
        const unreadAfterAll=state.notifications.filter(n=>!n.read).length;
        const badgeAfterAllHidden=document.getElementById('notif-badge')?.classList.contains('hidden');
        [...modal.querySelectorAll('.export-footer button')].find(b=>b.textContent==='清除已读')?.click();
        await new Promise(r=>setTimeout(r,70));
        const remaining=state.notifications.length;
        document.querySelector('.modal.dynamic-modal .modal-head .icon-button')?.click();
        clearWaitersForSession('probe-fork-1');
        return {cats,unreadBefore,badgeText,badgeHidden,askUnread,askReadAfterResolve,askCardGone,currentDoneRead,otherDoneUnread,rowUnread,storedHit,modalTitle,filters,itemsAll,errorItems,clickedClosed,clickedSession,errorNoteRead,unreadBeforeAll,unreadAfterAll,badgeAfterAllHidden,remaining};
        } catch (e) { return { error: e.stack || String(e) }; }
      `);
      check('OpenCode/Codex 对等：Web 通知中心（审批/提问/子代理/错误/完成分类，未读徽标与会话行标记，持久化，点击跳转已读、分类过滤、全部已读、清除已读）',
        !notifUi.error
          && ['permission', 'question', 'subagent', 'error'].every(c => notifUi.cats.includes(c))
          && notifUi.unreadBefore >= 4 && !notifUi.badgeHidden && notifUi.badgeText !== '0'
          && notifUi.askUnread && notifUi.askReadAfterResolve && notifUi.askCardGone
          && notifUi.currentDoneRead && notifUi.otherDoneUnread && notifUi.rowUnread && notifUi.storedHit
          && notifUi.modalTitle === '通知中心' && notifUi.filters.length === 7
          && notifUi.filters.some(x => x.startsWith('错误')) && notifUi.itemsAll >= 4
          && notifUi.errorItems.length > 0 && notifUi.errorItems.every(c => c === 'error')
          && notifUi.clickedClosed && notifUi.clickedSession === 'probe-fork-1' && notifUi.errorNoteRead
          && notifUi.unreadBeforeAll >= 1 && notifUi.unreadAfterAll === 0 && notifUi.badgeAfterAllHidden
          && notifUi.remaining === 0
          && notificationPosts.some(p => p.key === 'ref:approval:n-ap' && p.refId === 'n-ap')
          && notificationPosts.some(p => p.key === 'ref:ask:n-ask')
          && notificationReadPosts.length > 0 && notificationClearReads > 0,
        { notifUi, posts: notificationPosts.length, reads: notificationReadPosts.length, clears: notificationClearReads });

      // ===== 通知服务端存储与跨客户端同步：本地 localStorage 合并 + SSE notifications.updated + 已读/清除同步 =====
      const notifSyncUi = await run(`
        try {
        await fetch('/__probe/notifications/reset',{method:'POST'});
        localStorage.removeItem('omni-web-notifications');
        state.notifications=[];state.notifSeq=0;
        state.session='s-sync';state.language='zh';
        state.sessions=[{id:'s-sync',title:'Sync',project:'/fixture',messages:0},{id:'s-other',title:'Other',project:'/fixture',messages:0}];
        renderNotificationBadge();
        // 老版本本地遗留通知（无 serverSynced / key）应在合并时保留
        localStorage.setItem('omni-web-notifications', JSON.stringify([{id:77,category:'info',sessionId:null,sessionTitle:'',text:'本地遗留通知',ts:Date.now()-5000,read:false}]));
        loadNotifications();
        // 另一客户端/服务端写入通知，模拟 SSE notifications.updated 推送
        const remote = await fetch('/api/notifications',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({category:'done',sessionId:'s-other',text:'来自服务端',key:'remote-sync-1',read:false})}).then(r=>r.json());
        bus.emit('notifications.updated',{notifications:remote.notifications});
        await new Promise(r=>setTimeout(r,60));
        const hasLocal=state.notifications.some(n=>n.text==='本地遗留通知');
        const remoteItem=state.notifications.find(n=>n.key==='remote-sync-1');
        const remoteUnread=remoteItem?.read===false&&remoteItem?.serverSynced===true;
        // 另一客户端标记已读 → SSE 合并后本地已读
        const readRes = await fetch('/api/notifications/read',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({key:'remote-sync-1'})}).then(r=>r.json());
        bus.emit('notifications.updated',{notifications:readRes.notifications});
        await new Promise(r=>setTimeout(r,60));
        const remoteRead=state.notifications.find(n=>n.key==='remote-sync-1')?.read===true;
        // 当前会话可见直接推送：本地 + 服务端写入，按 key 合并且不重复
        const pushed=pushWebNotification({category:'info',sessionId:'s-other',text:'本地推送同步',read:false});
        await new Promise(r=>setTimeout(r,100));
        const serverAfterPush=await fetch('/api/notifications').then(r=>r.json());
        const pushedSynced=state.notifications.find(n=>n.key===pushed?.key);
        const pushedOnServer=serverAfterPush.notifications.some(n=>n.key===pushed?.key);
        const serverSyncedFlag=pushedSynced?.serverSynced===true;
        const pushedCount=serverAfterPush.notifications.filter(n=>n.key===pushed?.key).length;
        // 清除已读：本地与服务端同步；未同步本地遗留条目仍保留
        clearReadNotifications();
        await new Promise(r=>setTimeout(r,100));
        const syncAfterClear=await fetch('/api/notifications').then(r=>r.json());
        let localAfterClear=state.notifications.some(n=>n.key==='remote-sync-1');
        let serverAfterClear=syncAfterClear.notifications.some(n=>n.key==='remote-sync-1');
        const legacyKept=state.notifications.some(n=>n.text==='本地遗留通知');
        const pushedUnreadKept=state.notifications.some(n=>n.key===pushed?.key);
        return {hasLocal,remoteUnread,remoteRead,pushedOnServer,serverSyncedFlag,pushedCount,localAfterClear,serverAfterClear,legacyKept,pushedUnreadKept,localLen:state.notifications.length,serverLen:syncAfterClear.notifications.length};
        } catch (e) { return { error: e.stack || String(e) }; }
      `);
      check('通知跨客户端同步：前端合并服务端列表（保留本地遗留状态）、SSE notifications.updated 合并已读、本地推送写服务端去重、清除已读同步本地与服务端',
        !notifSyncUi.error
          && notifSyncUi.hasLocal && notifSyncUi.remoteUnread && notifSyncUi.remoteRead
          && notifSyncUi.pushedOnServer && notifSyncUi.serverSyncedFlag && notifSyncUi.pushedCount === 1
          && !notifSyncUi.localAfterClear && !notifSyncUi.serverAfterClear
          && notifSyncUi.legacyKept && notifSyncUi.pushedUnreadKept
          && notifSyncUi.localLen === notifSyncUi.serverLen + 1
          && notificationReadPosts.length > 0
          && notificationClearReads > 0,
        { notifSyncUi, posts: notificationPosts.length, reads: notificationReadPosts.length, clears: notificationClearReads });

      // ===== 系统级桌面通知（浏览器 Notification API）：设置开关授权、后台弹出、去重、点击标读、前台不弹、拒绝回退 =====
      const sysNotifyUi = await run(`
        const notes=[];
        const badgeSets=[]; const badgeClears=[];
        try {
          Object.defineProperty(navigator,'setAppBadge',{configurable:true,value:(n)=>{ badgeSets.push(n); return Promise.resolve(); }});
          Object.defineProperty(navigator,'clearAppBadge',{configurable:true,value:()=>{ badgeClears.push(true); return Promise.resolve(); }});
        } catch { /* ignore */ }
        const OrigNotification=window.Notification;
        class FakeNotification {
          constructor(title,opts){ this.title=title; this.opts=opts||{}; this.onclick=null; this.closed=false; notes.push(this); }
          close(){ this.closed=true; }
        }
        FakeNotification.permission='default';
        FakeNotification.requestPermission=()=>{ FakeNotification.permission='granted'; return Promise.resolve('granted'); };
        Object.defineProperty(window,'Notification',{configurable:true,value:FakeNotification});
        const origHasFocus=document.hasFocus;
        Object.defineProperty(document,'hasFocus',{configurable:true,value:()=>false});
        Object.defineProperty(document,'hidden',{configurable:true,get:()=>true});
        try {
          await notificationSyncQueue;
          await new Promise(r=>setTimeout(r,30));
          state.language='zh';
          state.session='s-sys'; state.sessions=[{id:'s-sys',title:'系统通知会话',project:'/fixture',messages:0}];
          state.notifications=[]; state.notifSeq=0; state.systemNotifications=false; notificationInitialSyncDone=false;
          try{ localStorage.removeItem('omni-web-system-notify'); localStorage.removeItem('omni-web-notifications'); }catch{}
          // 静默加载 mock 服务端既有通知（避免把上一用例遗留条目当作新到达而误弹）
          await syncNotificationsFromServer();
          notificationInitialSyncDone=true;
          pushWebNotification({category:'done',sessionId:'s-sys',text:'关闭时不弹',key:'sys-0'});
          const offCount=notes.length;
          const cb=document.querySelector('#set-system-notifications');
          cb.checked=true; cb.dispatchEvent(new Event('change',{bubbles:true}));
          await new Promise(r=>setTimeout(r,30));
          const enabledState=state.systemNotifications; const stored=localStorage.getItem('omni-web-system-notify');
          const item1=pushWebNotification({category:'done',sessionId:'s-sys',text:'任务已完成',key:'sys-1'});
          const afterOn=notes.length; const n1=notes[notes.length-1];
          mergeServerNotifications([{id:item1.id,category:'done',sessionId:'s-sys',sessionTitle:'系统通知会话',text:'任务已完成',ts:Date.now(),read:false,key:'sys-1'}]);
          const afterDup=notes.length;
          mergeServerNotifications([
            {id:item1.id,category:'done',sessionId:'s-sys',sessionTitle:'系统通知会话',text:'任务已完成',ts:Date.now(),read:false,key:'sys-1'},
            {id:999,category:'permission',sessionId:'s-sys',sessionTitle:'系统通知会话',text:'run_command: $ ls',ts:Date.now()+1,read:false,key:'sys-2'},
          ]);
          const afterServer=notes.length; const n2=notes[notes.length-1];
          const live1=state.notifications.find(n=>n.key==='sys-1');
          n1?.onclick?.();
          const readAfterClick=live1?.read===true;
          Object.defineProperty(document,'hidden',{configurable:true,get:()=>false});
          Object.defineProperty(document,'hasFocus',{configurable:true,value:()=>true});
          pushWebNotification({category:'done',sessionId:'s-sys',text:'前台不弹',key:'sys-3'});
          const afterFg=notes.length;
          Object.defineProperty(document,'hidden',{configurable:true,get:()=>true});
          Object.defineProperty(document,'hasFocus',{configurable:true,value:()=>false});
          FakeNotification.permission='denied';
          state.systemNotifications=false; cb.checked=true; cb.dispatchEvent(new Event('change',{bubbles:true}));
          await new Promise(r=>setTimeout(r,20));
          const deniedState=state.systemNotifications; const deniedChecked=cb.checked;
          // 任务栏未读徽标（Badging API）：未读 → setAppBadge(N)；全部已读 → clearAppBadge
          state.notifications.unshift({id:++state.notifSeq,category:'done',sessionId:'s-sys',sessionTitle:'系统通知会话',text:'徽标测试',ts:Date.now(),read:false,key:'sys-badge'});
          renderNotificationBadge();
          const badgeSetValue=badgeSets.at(-1) ?? 0;
          markAllNotificationsRead();
          const badgeCleared=badgeClears.length > 0;
          state.notifications=[]; state.notifSeq=0; state.session=null;
          return {offCount,enabledState,stored,afterOn,title1:n1?.title,body1:n1?.opts?.body,tag1:n1?.opts?.tag,afterDup,afterServer,body2:n2?.opts?.body,readAfterClick,afterFg,deniedState,deniedChecked,badgeSetValue,badgeCleared};
        } catch(e){ return { error: e.stack || String(e) }; }
        finally {
          Object.defineProperty(window,'Notification',{configurable:true,value:OrigNotification});
          try{ Object.defineProperty(document,'hasFocus',{configurable:true,value:origHasFocus}); }catch{}
          try{ delete document.hidden; }catch{}
          try{ delete navigator.setAppBadge; }catch{}
          try{ delete navigator.clearAppBadge; }catch{}
        }
      `);
      check('系统级桌面通知：设置开关授权并持久化、后台弹出（标题/正文/tag）、同 key 与历史项去重、跨客户端新通知弹出、点击标读、前台不弹、权限拒绝回退、任务栏未读徽标（Badging API）',
        !sysNotifyUi.error
          && sysNotifyUi.offCount === 0
          && sysNotifyUi.enabledState === true && sysNotifyUi.stored === '1'
          && sysNotifyUi.afterOn === 1
          && sysNotifyUi.title1 === '系统通知会话' && sysNotifyUi.body1 === '任务已完成' && sysNotifyUi.tag1 === 'sys-1'
          && sysNotifyUi.afterDup === 1
          && sysNotifyUi.afterServer === 2 && sysNotifyUi.body2 === 'run_command: $ ls'
          && sysNotifyUi.readAfterClick === true
          && sysNotifyUi.afterFg === 2
          && sysNotifyUi.deniedState === false && sysNotifyUi.deniedChecked === false
          && sysNotifyUi.badgeSetValue >= 1 && sysNotifyUi.badgeCleared === true,
        sysNotifyUi);

      // ===== DeepSeek 对等：OpenRow / FindRow / ReadLinkRow 页面级 DTO 行接真实工具源 =====
      const timelineRowsUi = await run(`
        clearMessages();state.session='s-tl';state.sessions=[];state.language='zh';
        const fetchBlock=toolBlock('s-tl',{name:'web_fetch',args:{url:'https://example.com/live'},argsPreview:'https://example.com/live',seq:1});
        const readRow=document.querySelector('#messages .read-link-row');
        const readTitle=readRow?.querySelector('.explored-title')?.textContent||'';
        const readHref=readRow?.querySelector('.tl-page')?.getAttribute('href')||'';
        fetchBlock.result({ok:true,detail:{sources:[{url:'https://example.com/live',title:'Live Page'}]}});
        const openRow=document.querySelector('#messages .open-row');
        const openTitle=openRow?.querySelector('.explored-title')?.textContent||'';
        const openPage=openRow?.querySelector('.tl-page');
        const openPageText=openPage?.querySelector('.tl-page-text')?.textContent||'';
        const openPageHref=openPage?.getAttribute('href')||'';
        const searchBlock=toolBlock('s-tl',{name:'search_code',args:{query:'TODO'},argsPreview:'TODO',seq:2});
        const findRow=document.querySelector('#messages .find-row');
        const findTitleWip=findRow?.querySelector('.explored-title')?.textContent||'';
        const findChipWip=findRow?.querySelector('.tl-chip');
        const findChipText=findChipWip?.querySelector('.tl-chip-text')?.textContent||'';
        const findChipStatusWip=findChipWip?.dataset.status||'';
        searchBlock.result({ok:true,preview:['找到 3 处匹配']});
        const findRowDone=document.querySelector('#messages .find-row');
        const findTitleDone=findRowDone?.querySelector('.explored-title')?.textContent||'';
        const chipDone=findRowDone?.querySelector('.tl-chip');
        const chipDoneText=chipDone?.querySelector('.tl-chip-text')?.textContent||'';
        const chipDoneStatus=chipDone?.dataset.status||'';
        clearMessages();
        renderHistoryTool('s-tl','web_fetch','{"url":"https://hist.example/x"}','### https://hist.example/x\\n\\nHist body','call-h');
        const histOpen=document.querySelector('#messages .open-row');
        const histOpenTitle=histOpen?.querySelector('.explored-title')?.textContent||'';
        const histOpenHref=histOpen?.querySelector('.tl-page')?.getAttribute('href')||'';
        clearMessages();
        renderHistoryTool('s-tl','search_code','{"query":"FIXME"}','找到 2 处匹配','call-s');
        const histFind=document.querySelector('#messages .find-row');
        const histFindTitle=histFind?.querySelector('.explored-title')?.textContent||'';
        const histFindChip=histFind?.querySelector('.tl-chip-text')?.textContent||'';
        clearMessages();
        return {readTitle,readHref,openTitle,openPageText,openPageHref,findTitleWip,findChipText,findChipStatusWip,findTitleDone,chipDoneText,chipDoneStatus,histOpenTitle,histOpenHref,histFindTitle,histFindChip};
      `);
      check('DeepSeek 对等：web_fetch wip=阅读链接行 · done=浏览页面行，search_code=查找关键词行（实时 wip→done + 历史回放）',
        timelineRowsUi.readTitle === '正在阅读链接' && timelineRowsUi.readHref === 'https://example.com/live'
          && timelineRowsUi.openTitle === '浏览 1 个页面' && timelineRowsUi.openPageText === 'Live Page' && timelineRowsUi.openPageHref === 'https://example.com/live'
          && timelineRowsUi.findTitleWip === '正在查找关键词' && timelineRowsUi.findChipText === 'TODO' && timelineRowsUi.findChipStatusWip === 'wip'
          && timelineRowsUi.findTitleDone === '查找关键词' && timelineRowsUi.chipDoneText.includes('3') && timelineRowsUi.chipDoneStatus === 'done'
          && timelineRowsUi.histOpenTitle === '浏览 1 个页面' && timelineRowsUi.histOpenHref === 'https://hist.example/x'
          && timelineRowsUi.histFindTitle === '查找关键词' && timelineRowsUi.histFindChip.includes('2'),
        timelineRowsUi);

      // ===== DeepSeek 对等：deep_search / image_search 工具事件接入时间线 =====
      const deepUi = await run(`
        clearMessages();state.session='s-deep';state.language='zh';
        const sample = [
          '1. 深度结果一',
          '   https://deep.example/a',
          '   摘要 A',
          '',
          '2. 深度结果二',
          '   https://deep.example/b',
          '   摘要 B',
        ].join('\\n');
        const b = toolBlock('s-deep',{name:'web_search',args:{query:'深度主题',deep:true},argsPreview:'深度主题',seq:1});
        const wipTitle = document.querySelector('#messages .search-summary .explored-title')?.textContent || '';
        const wipKind = document.querySelector('#messages .search-block')?.dataset.kind || '';
        b.result({ok:true,preview:[sample]});
        const doneTitle = document.querySelector('#messages .search-summary .explored-title')?.textContent || '';
        const doneKind = document.querySelector('#messages .search-block')?.dataset.kind || '';
        const failed = document.createElement('div'); renderSearchBlock(failed, 'web_search', [], { status:'failed', kind:'deep_search' });
        const empty = document.createElement('div'); renderSearchBlock(empty, 'web_search', [], { status:'empty', kind:'deep_search' });
        const img = document.createElement('div'); renderSearchBlock(img, 'image_search', [], { status:'wip', kind:'image_search' });
        clearMessages();
        renderHistoryTool('s-deep','deep_search','{"query":"历史深度"}',sample,'call-deep');
        const histTitle = document.querySelector('#messages .search-summary .explored-title')?.textContent || '';
        const histKind = document.querySelector('#messages .search-block')?.dataset.kind || '';
        clearMessages();
        return {wipTitle,wipKind,doneTitle,doneKind,failedTitle:failed.querySelector('.explored-title')?.textContent||'',emptyTitle:empty.querySelector('.explored-title')?.textContent||'',imgTitle:img.querySelector('.explored-title')?.textContent||'',histTitle,histKind};
      `);
      check('DeepSeek 对等：deep_search / image_search 工具事件接入时间线（web_search deep=true 与 deep_search 工具：搜索到 N 个网页、空/失败/图像搜索与历史回放）',
        deepUi.wipTitle === '正在搜索「深度主题」' && deepUi.wipKind === 'deep_search'
          && deepUi.doneTitle === '搜索到 2 个网页' && deepUi.doneKind === 'deep_search'
          && deepUi.failedTitle === '联网搜索暂不可用' && deepUi.emptyTitle === '未搜索到合适内容'
          && deepUi.imgTitle === '图像搜索中...'
          && deepUi.histTitle === '搜索到 2 个网页' && deepUi.histKind === 'deep_search',
        deepUi);

      // ===== DeepSeek server_tool_use 桥接 UI：web_open / web_find / web_read_link 实时行 + assistant.serverTools 历史回放 =====
      const serverStepsUi = await run(`
        clearMessages();state.session='s-srv';state.sessions=[];state.language='zh';
        const openB=toolBlock('s-srv',{name:'web_open',args:{action:'open_page',url:'https://srv.example/docs'},argsPreview:'https://srv.example/docs',seq:1000001});
        const openWipTitle=document.querySelector('#messages .open-row .explored-title')?.textContent||'';
        openB.result({ok:true,detail:{sources:[{url:'https://srv.example/docs',title:'SRV 文档',snippet:'正文摘要'}]}});
        const openRow=document.querySelector('#messages .open-row');
        const openDoneTitle=openRow?.querySelector('.explored-title')?.textContent||'';
        const openPageText=openRow?.querySelector('.tl-page-text')?.textContent||'';
        const findB=toolBlock('s-srv',{name:'web_find',args:{action:'find_in_page',url:'https://srv.example/docs',pattern:'Omni'},argsPreview:'Omni',seq:1000002});
        const findWipTitle=document.querySelector('#messages .find-row .explored-title')?.textContent||'';
        findB.result({ok:true,preview:[]});
        const findChip=document.querySelector('#messages .find-row .tl-chip-text')?.textContent||'';
        const findChipStatus=document.querySelector('#messages .find-row .tl-chip')?.dataset.status||'';
        const readB=toolBlock('s-srv',{name:'web_read_link',args:{action:'read_link',url:'https://srv.example/read'},argsPreview:'https://srv.example/read',seq:1000003});
        const readWipTitle=document.querySelector('#messages .read-link-row .explored-title')?.textContent||'';
        const readWipHref=document.querySelector('#messages .read-link-row .tl-page')?.getAttribute('href')||'';
        readB.result({ok:true,detail:{sources:[{url:'https://srv.example/read',title:'阅读页'}]}});
        const readHidden=!!document.querySelector('#messages .read-link-row')?.closest('.msg')?.classList.contains('hidden');
        clearMessages();state.session='s-srvh';state.sessions=[{id:'s-srvh',title:'SRV Hist',project:'/fixture',messages:4}];state.historyLimit=60;
        state.historyCache={id:'s-srvh',data:{meta:{title:'SRV Hist'},writeDiffs:{},messages:[
          {role:'assistant',content:'历史答案',serverTools:[
            {type:'server_tool_use',id:'u1',name:'deepseek_web_search',input:{action:'search',queries:['历史搜索']},kind:'deep_search'},
            {type:'web_search_tool_result',tool_use_id:'u1',kind:'deep_search',content:[{type:'web_search_result',title:'历史结果',url:'https://hist.example/r',snippet:'摘要'}]},
            {type:'server_tool_use',id:'u2',name:'deepseek_web_search',input:{action:'open_page',url:'https://hist.example/page'},kind:'search'},
            {type:'web_fetch_tool_result',tool_use_id:'u2',kind:'deep_search',content:{type:'web_fetch_result',url:'https://hist.example/page',content:{type:'document',title:'历史页',source:{type:'text',data:'正文'}}}},
            {type:'server_tool_use',id:'u3',name:'deepseek_web_search',input:{action:'find_in_page',url:'https://hist.example/page',pattern:'关键词'},kind:'search'},
            {type:'web_fetch_tool_result',tool_use_id:'u3',kind:'deep_search',content:{type:'web_fetch_result',url:'https://hist.example/page',content:{type:'document',title:'历史页',source:{type:'text',data:'正文'}}}},
            {type:'server_tool_use',id:'u4',name:'deepseek_read_url',input:{action:'read_link',url:'https://hist.example/read'},kind:'read_link'},
            {type:'web_fetch_tool_result',tool_use_id:'u4',kind:'read_link',signature:'sig',content:{type:'web_fetch_result',url:'https://hist.example/read',content:{type:'document',title:'阅读页',source:{type:'text',data:'正文'}}}},
          ]},
          {role:'user',content:'next'}
        ]}};
        try{ paintHistoryFromCache('s-srvh'); }catch(e){ return { error: e.stack || String(e) }; }
        const histSearchKind=document.querySelector('#messages .search-block')?.dataset.kind||'';
        const histSearchTitle=document.querySelector('#messages .search-summary .explored-title')?.textContent||'';
        const histOpenTitle=document.querySelector('#messages .open-row .explored-title')?.textContent||'';
        const histOpenHref=document.querySelector('#messages .open-row .tl-page')?.getAttribute('href')||'';
        const histFindTitle=document.querySelector('#messages .find-row .explored-title')?.textContent||'';
        const histFindChip=document.querySelector('#messages .find-row .tl-chip-text')?.textContent||'';
        const histHasReadLink=!!document.querySelector('#messages .read-link-row');
        const histAnswer=document.querySelector('#messages .msg.assistant .md-body, #messages .msg.assistant')?.textContent||'';
        clearMessages();
        return {openWipTitle,openDoneTitle,openPageText,findWipTitle,findChip,findChipStatus,readWipTitle,readWipHref,readHidden,histSearchKind,histSearchTitle,histOpenTitle,histOpenHref,histFindTitle,histFindChip,histHasReadLink,histAnswerHas:histAnswer.includes('历史答案')};
      `);
      check('DeepSeek 对等：server_tool_use 桥接（web_open/web_find/web_read_link 实时行：打开/查找/仅进行态阅读链接）与 assistant.serverTools 历史回放（Deep/Open/Find、已完成 read_link 不显示）',
        !serverStepsUi.error
          && serverStepsUi.openWipTitle === '正在浏览网页'
          && serverStepsUi.openDoneTitle === '浏览 1 个页面'
          && serverStepsUi.openPageText === 'SRV 文档'
          && serverStepsUi.findWipTitle === '正在查找关键词'
          && serverStepsUi.findChip === 'Omni'
          && serverStepsUi.findChipStatus === 'done'
          && serverStepsUi.readWipTitle === '正在阅读链接'
          && serverStepsUi.readWipHref === 'https://srv.example/read'
          && serverStepsUi.readHidden === true
          && serverStepsUi.histSearchKind === 'deep_search'
          && serverStepsUi.histSearchTitle === '搜索到 1 个网页'
          && serverStepsUi.histOpenTitle === '浏览 1 个页面'
          && serverStepsUi.histOpenHref === 'https://hist.example/page'
          && serverStepsUi.histFindTitle === '查找关键词'
          && serverStepsUi.histFindChip === '关键词'
          && serverStepsUi.histHasReadLink === false
          && serverStepsUi.histAnswerHas === true,
        serverStepsUi);

      // ===== MCP 事件流缺口（truncated heartbeat）：toast + 当前会话时间线警示 =====
      const mcpGapUi = await run(`
        clearMessages();state.session='s-gap';state.sessions=[{id:'s-gap',title:'Gap',project:'/fixture',messages:1}];state.language='zh';
        document.querySelectorAll('#notifications .notify').forEach(n=>n.remove());
        bus.emit('mcp.gap', { server:'mockmcp', event:'job.replay', cursor:'c2', source:'poll', truncated:true, text:'MCP 事件流出现缺口：mockmcp/job.replay（可能丢失事件）' });
        const meta=(document.querySelector('#messages .meta-line')?.textContent||'');
        const toast=(document.querySelector('#notifications .notify-text')?.textContent||'');
        clearMessages();
        return {meta, toast};
      `);
      check('MCP 事件流缺口（truncated）：SSE mcp.gap → Web toast + 当前会话时间线警示',
        mcpGapUi.meta.includes('MCP 事件流出现缺口：mockmcp/job.replay')
          && mcpGapUi.toast.includes('MCP 事件流出现缺口：mockmcp/job.replay'),
        mcpGapUi);

      // ===== DeepSeek 对等：正文 [citation:N] 来源角标（live/history 渲染、点击打开来源、缺失来源移除） =====
      const citationUi = await run(`
        clearMessages();state.session='s-cit';state.language='zh';
        const opened=[]; const origOpen=window.open;
        window.open=(url,target,features)=>{ opened.push({url,target,features}); return null; };
        try {
          const area=replyTimelineArea('s-cit',{streaming:false,hasResponse:true});
          area.registerSources([{url:'https://a.example/doc',title:'A 来源'},{url:'https://b.example/doc',title:'B 来源'},{url:'https://a.example/doc',title:'重复来源'}]);
          const b=assistantBlock('s-cit',{sources:area.sources});
          b._streaming=false;
          b._text='结论[citation:1] 与 [citation:2]，缺失[citation:9]。代码 \`[citation:1]\` 不替换';
          b.paint();
          const badges=[...document.querySelectorAll('#messages .citation-badge')];
          const info=badges.map(el=>({idx:el.dataset.citation,text:el.textContent,role:el.getAttribute('role'),title:el.title}));
          badges[0]?.dispatchEvent(new MouseEvent('click',{bubbles:true,cancelable:true}));
          const bodyText=document.querySelector('#messages .msg.assistant .md-body')?.textContent||'';
          const codeText=document.querySelector('#messages .msg.assistant code')?.textContent||'';
          // 历史回放：assistant.serverTools 搜索结果登记来源 → 正文 [citation:1] 角标带来源标题
          clearMessages();state.session='s-cith';state.sessions=[{id:'s-cith',title:'Cit Hist',project:'/fixture',messages:3}];state.historyLimit=60;
          state.historyCache={id:'s-cith',data:{meta:{title:'Cit Hist'},writeDiffs:{},messages:[
            {role:'assistant',content:'历史结论[citation:1][citation:2][citation:3]尾',citations:[{url:'https://hist.example/cite',title:'历史引用新页'}],serverTools:[
              {type:'server_tool_use',id:'u1',name:'deepseek_web_search',input:{action:'search',queries:['q']},kind:'search'},
              {type:'web_search_tool_result',tool_use_id:'u1',kind:'search',content:[{type:'web_search_result',title:'历史结果',url:'https://hist.example/a',snippet:'摘要'}]},
              {type:'server_tool_use',id:'u2',name:'deepseek_web_search',input:{action:'search',queries:['q2']},kind:'deep_search'},
              {type:'web_fetch_tool_result',tool_use_id:'u2',content:{type:'web_fetch_result',url:'https://hist.example/deep',content:{type:'document',title:'历史深页',source:{type:'text',data:'深搜正文'}}}},
              {type:'server_tool_use',id:'u3',name:'deepseek_web_search',input:{action:'open_page',url:'https://hist.example/open'},kind:'search'},
              {type:'web_fetch_tool_result',tool_use_id:'u3',kind:'deep_search',content:{type:'web_fetch_result',url:'https://hist.example/open',content:{type:'document',title:'历史打开页',source:{type:'text',data:'正文'}}}},
            ]},
            {role:'user',content:'next'},
          ]}};
          try{ paintHistoryFromCache('s-cith'); }catch(e){ return { error:e.stack||String(e) }; }
          const histBadges=[...document.querySelectorAll('#messages .citation-badge')];
          const histBadge=histBadges[0];
          const histInfo={idx:histBadge?.dataset.citation||'',title:histBadge?.title||'',secondIdx:histBadges[1]?.dataset.citation||'',secondTitle:histBadges[1]?.title||'',thirdIdx:histBadges[2]?.dataset.citation||'',thirdTitle:histBadges[2]?.title||'',text:document.querySelector('#messages .msg.assistant .md-body')?.textContent||''};
          clearMessages();
          return {count:badges.length,info,opened,bodyText,codeText,histInfo,sourcesLen:area.sources.length};
        } catch(e){ return { error:e.stack||String(e) }; }
        finally{ window.open=origOpen; }
      `);
      check('DeepSeek 对等：正文 [citation:N] 来源角标（实时/历史渲染、点击新标签打开来源、标题提示、重复来源去重、缺失来源与代码内标记不渲染）',
        !citationUi.error
          && citationUi.count === 2
          && citationUi.info?.[0]?.idx === '1' && citationUi.info?.[0]?.text === '1' && citationUi.info?.[0]?.role === 'link'
          && String(citationUi.info?.[0]?.title || '').includes('A 来源') && String(citationUi.info?.[0]?.title || '').includes('https://a.example/doc')
          && citationUi.info?.[1]?.idx === '2'
          && citationUi.sourcesLen === 2
          && citationUi.opened?.[0]?.url === 'https://a.example/doc' && citationUi.opened?.[0]?.target === '_blank'
          && !citationUi.bodyText.includes('[citation:9]') && citationUi.bodyText.includes('结论1 与 2，缺失。')
          && String(citationUi.codeText).includes('[citation:1]')
          && citationUi.histInfo?.idx === '1' && String(citationUi.histInfo?.title || '').includes('历史结果')
          && citationUi.histInfo?.secondIdx === '2' && String(citationUi.histInfo?.secondTitle || '').includes('历史深页')
          && String(citationUi.histInfo?.secondTitle || '').includes('https://hist.example/deep')
          && !String(citationUi.histInfo?.secondTitle || '').includes('历史打开页')
          && citationUi.histInfo?.thirdIdx === '3' && String(citationUi.histInfo?.thirdTitle || '').includes('历史引用新页')
          && String(citationUi.histInfo?.thirdTitle || '').includes('https://hist.example/cite')
          && !String(citationUi.histInfo?.text || '').includes('[citation:1]'),
        citationUi);

      // ===== 自定义命令（OpenCode ConfigCommand / Codex reusable prompts 对等）：/api/commands 目录 + /api/command prompt 展开 =====
      const customCmdSentBefore = sentMessages.length;
      const customCmdPostsBefore = customCommandPosts.length;
      const customCmdUi = await run(`
        state.session='s-cmd';state.sessions=[{id:'s-cmd',title:'Cmd',project:'/fixture',messages:0}];state._sending=false;state.language='zh';
        const listed=SLASH_COMMANDS.some(c=>c.name==='/hello'&&c.desc==='自定义问候');
        const shortcut=SHORTCUT_FEATURES.some(f=>f.id==='cmd:/hello');
        await runSlashCommand('/hello 世界');
        await new Promise(r=>setTimeout(r,150));
        return {listed,shortcut,sending:state._sending};
      `);
      const customCmdPost = customCommandPosts.slice(customCmdPostsBefore).find(p => p.command === '/hello 世界');
      const customCmdSent = sentMessages.slice(customCmdSentBefore).find(m => String(m.text || '').includes('请用中文回答：世界'));
      check('OpenCode/Codex 对等：自定义命令进入 / 补全目录，未知斜杠命令走后端展开 prompt 并发送到当前会话',
        customCmdUi.listed && customCmdUi.shortcut && !!customCmdPost && !!customCmdSent && customCmdSent.sessionId === 's-cmd',
        { customCmdUi, customCmdPost, customCmdSent });
      await run(`state._sending=false;state.runningSessions.clear();state._localRunning.clear();`);

      // ===== OpenCode /automations 对等：Web 定时自动化面板（列表/创建/立即执行/暂停/删除） =====
      const autoPostsBefore = automationPosts.length;
      const autoUi = await run(`
        try {
        state.language='zh';state.status.cwd='/fixture';state.session='s-auto';state.sessions=[{id:'s-auto',title:'Auto',project:'/fixture',messages:0}];
        await runSlashCommand('/automations');
        await new Promise(r=>setTimeout(r,60));
        const modal=document.querySelector('.modal.dynamic-modal');
        const title=modal?.querySelector('.modal-head h2')?.textContent||'';
        const empty=modal?.querySelector('.auto-list .dir-empty')?.textContent||'';
        const form=modal.querySelector('.auto-form');
        const rows=form.querySelectorAll('.auto-form-row');
        rows[0].querySelector('input').value='probe-auto';
        rows[0].querySelector('select').value='every';
        rows[0].querySelectorAll('input')[1].value='5m';
        rows[1].querySelector('select').value='shell';
        rows[1].querySelector('input').value='echo probe';
        rows[1].querySelector('.primary-button').click();
        await new Promise(r=>setTimeout(r,100));
        const item=document.querySelector('.auto-item');
        const itemName=item?.querySelector('.auto-name span')?.textContent||'';
        const itemBadge=item?.querySelector('.auto-badge')?.textContent||'';
        const itemMeta=item?.querySelector('.auto-meta')?.textContent||'';
        [...item.querySelectorAll('.auto-actions button')].find(b=>b.textContent==='立即执行').click();
        await new Promise(r=>setTimeout(r,100));
        const itemSub=document.querySelector('.auto-item .auto-sub')?.textContent||'';
        [...document.querySelectorAll('.auto-item .auto-actions button')].find(b=>b.textContent==='暂停').click();
        await new Promise(r=>setTimeout(r,100));
        const pausedBadge=document.querySelector('.auto-item .auto-badge')?.textContent||'';
        const origConfirm=window.uiConfirm;window.uiConfirm=async()=>true;
        [...document.querySelectorAll('.auto-item .auto-actions button')].find(b=>b.textContent==='删除').click();
        await new Promise(r=>setTimeout(r,100));
        window.uiConfirm=origConfirm;
        const emptyAfter=document.querySelector('.auto-list .dir-empty')?.textContent||'';
        document.querySelector('.modal.dynamic-modal .modal-head .icon-button')?.click();
        return {title,empty,itemName,itemBadge,itemMeta,itemSub,pausedBadge,emptyAfter};
        } catch (e) { return { error: e.stack || String(e) }; }
      `);
      const autoReqs = automationPosts.slice(autoPostsBefore);
      const autoCreateReq = autoReqs.find(r => r.path === '/api/automations' && r.method === 'POST');
      check('OpenCode 对等：Web 自动化面板（/automations 打开、创建 every+shell、立即执行更新上次输出、暂停、删除确认）',
        !autoUi.error && autoUi.title === '定时自动化' && autoUi.empty === '暂无自动化'
          && autoUi.itemName === 'probe-auto' && autoUi.itemBadge === '运行中'
          && autoUi.itemMeta.includes('every 5m') && autoUi.itemMeta.includes('shell: echo probe')
          && autoUi.itemSub.includes('probe-out') && autoUi.pausedBadge === '已暂停' && autoUi.emptyAfter === '暂无自动化'
          && autoCreateReq?.body?.name === 'probe-auto'
          && autoCreateReq.body.trigger?.type === 'every' && autoCreateReq.body.trigger?.every === '5m'
          && autoCreateReq.body.action?.type === 'shell' && autoCreateReq.body.action?.command === 'echo probe'
          && autoReqs.some(r => r.path.endsWith('/run')) && autoReqs.some(r => r.path.endsWith('/pause'))
          && autoReqs.some(r => r.path.endsWith('/delete')),
        { autoUi, autoReqs });

      // ===== Web 跨工作区会话选择：会话级 cwd 直接加载，不调用全局 /api/workspace；新建草稿显式传 cwd =====
      const wsPostsBeforeCross = workspacePosts.length;
      const sessionCreatesBeforeCross = sessionCreates.length;
      const crossUi = await run(`
        try {
        state.language='zh';
        state.status={...state.status,cwd:'/workspace-a'};
        state.sessions=[
          {id:'s-xa',title:'Workspace A',project:'/workspace-a',messages:0},
          {id:'s-xb',title:'Workspace B',project:'/workspace-b',messages:0},
        ];
        state.session=null;state.historyCache=null;
        await fetch('/__probe/session-cwd',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({id:'s-xa',cwd:'/workspace-a'})});
        await fetch('/__probe/session-cwd',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({id:'s-xb',cwd:'/workspace-b'})});
        await selectSession('s-xb');
        await new Promise(r=>setTimeout(r,80));
        const selected=state.session;
        const statusCwdAfterSelect=state.status?.cwd||'';
        await newSession();
        const draftCwd=state.draftCwd||'';
        state._sending=false;
        await doSend('cross workspace new');
        await new Promise(r=>setTimeout(r,80));
        const createdSession=state.session;
        const createdInState=state.sessions.find(s=>s.id===createdSession)?.project||'';
        state.status={...state.status,cwd:'/workspace-a'};
        state.session='s-xa';
        openNotificationSession('s-xb');
        await new Promise(r=>setTimeout(r,80));
        const notifSelected=state.session;
        state._sending=false;
        state.runningSessions.clear();state._localRunning.clear();
        return {selected,statusCwdAfterSelect,draftCwd,createdSession,createdInState,notifSelected};
        } catch (e) { return { error: e.stack || String(e) }; }
      `);
      const crossCreate = sessionCreates[sessionCreates.length - 1];
      check('Web 跨工作区会话选择不切全局工作区：selectSession/通知跳转直接加载、status 按 sessionId 返回会话 cwd、新建草稿 POST 显式 cwd',
        !crossUi.error
          && crossUi.selected === 's-xb'
          && crossUi.statusCwdAfterSelect === '/workspace-b'
          && crossUi.draftCwd === '/workspace-b'
          && crossUi.notifSelected === 's-xb'
          && workspacePosts.length === wsPostsBeforeCross
          && sessionCreates.length === sessionCreatesBeforeCross + 1
          && crossCreate?.cwd === '/workspace-b'
          && crossUi.createdInState === '/workspace-b',
        { crossUi, workspacePosts, crossCreate });

      // 专属宠物对话切工作区应保留 petChat 查询参数，防止进入普通 bot 布局。
      let navigation = null;
      win.webContents.on('will-navigate', (event, url) => { event.preventDefault(); navigation = url; });
      await run(`applyDesktopMode(true,false,true);input.value='keep draft';await switchWorkspace('/another');`); await pause(100);
      check('宠物对话切工作区保留专属页面模式', !!navigation && new URL(navigation).searchParams.get('petChat') === '1', navigation);
      assert.equal(failed, 0, `${failed}/${count} Web UI checks failed`);
      console.log(`Web UI: ${count} checks passed`);
    } catch (error) { console.error(error?.stack || error); process.exitCode = 1; }
    finally { win?.destroy(); for (const socket of sockets) socket.destroy(); server.close(); app.exit(process.exitCode || 0); }
  });
}
