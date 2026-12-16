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
  let filePlans = {};
  let createdSessions = 0;
  let failSettings = false;
  const petSnap = { version: 1, tasks: [], pets: [{ id: 'omni-dog', name: 'Omni 小狗', rows: 0, url: '' }, { id: 'omni', name: 'Omni 小猫', rows: 0, url: '' }], settings: { enabled: false, selected: 'omni-dog' } };
  const status = { version: 'probe', cwd: '/fixture', language: 'zh', webTheme: 'light', model: 'model-a',
    models: [{ name: 'model-a' }, { name: 'model-b' }], tools: [], permission: 'safe',
    reasoningEffortOptions: ['low', 'medium', 'high', 'max'], reasoningEffort: 'medium', contextLimit: 64000 };
  const server = http.createServer((req, res) => {
    const route = new URL(req.url, 'http://probe').pathname.replace(/^\/w\/[a-f0-9]+/, '');
    const json = (data, code = 200) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(data)); };
    calls.push(req.url);
    if (route === '/api/events' || route === '/_omni/pet/events') {
      res.writeHead(200, { 'content-type': 'text/event-stream' }); res.write(': ready\n\n'); return;
    }
    if (route === '/api/status') return json(status);
    if (route === '/api/sessions' && req.method === 'POST') {
      const id = `probe-new-${++createdSessions}`;
      return json({ id });
    }
    if (route === '/api/sessions' && req.method === 'GET') return json([]);
    const messageMatch = route.match(/^\/api\/sessions\/([^/]+)\/messages$/);
    if (messageMatch && req.method === 'POST') {
      let body = '';
      req.on('data', chunk => { body += chunk; });
      req.on('end', () => {
        let data = {};
        try { data = JSON.parse(body || '{}'); } catch { /* ignore */ }
        sentMessages.push({ sessionId: decodeURIComponent(messageMatch[1]), text: data.text });
        json({ ok: true });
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
    if (route === '/api/settings') return json(failSettings ? { error: 'probe settings rejected' } : status, failSettings ? 503 : 200);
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
    if (route === '/api/workspace') return json({ redirectUrl: '/w/abcdef/' });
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
      check('侧栏底部只保留设置按钮（无宠物按钮）', sidebarBtns.length === 1 && sidebarBtns[0] === 'btn-settings', sidebarBtns);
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
      // 专属宠物对话切工作区应保留 petChat 查询参数，防止进入普通 bot 布局。
      let navigation = null;
      win.webContents.on('will-navigate', (event, url) => { event.preventDefault(); navigation = url; });
      await run(`applyDesktopMode(true,false,true);input.value='keep draft';await switchWorkspace('/another');`); await pause(100);
      check('宠物对话切工作区保留专属页面模式', !!navigation && new URL(navigation).searchParams.get('petChat') === '1', navigation);
      assert.equal(failed, 0, `${failed}/${count} Web UI checks failed`);
      console.log(`Web UI: ${count} checks passed`);
    } catch (error) { console.error(error); process.exitCode = 1; }
    finally { win?.destroy(); for (const socket of sockets) socket.destroy(); server.close(); app.exit(process.exitCode || 0); }
  });
}
