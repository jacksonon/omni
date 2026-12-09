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
    if (route === '/api/sessions') return json([]);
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
    if (route === '/api/files') return setTimeout(() => json([{ name: 'fixture.ts', path: 'fixture.ts', isDir: false }]), 180);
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
