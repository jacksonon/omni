/**
 * Automation code action 沙箱执行：
 * - Node >=20 且非 bun/electron 时：独立子进程 + Node Permission Model
 *   （>=22 `--permission`、20/21 `--experimental-permission`；`--allow-fs-read=<dir>`，
 *   仅静态扫描到 write_file/edit_file 时追加 `--allow-fs-write=<dir>`），输入经 stdin 首行 JSON 传递，
 *   代码在子进程 vm 中运行（支持 async/await/TS 擦除后的 JS），只暴露扫描授权的文件工具；
 *   MCP/run_command 工具经父子进程 JSON 行协议桥接（子进程 call → 宿主 invokeTool → call_result）；
 *   fetch 仅在显式 webfetch 权限下以 vm 内安全包装提供（响应 JSON 经回调传回，不泄漏宿主对象）；
 *   工具与 fetch 以 vm 领域闭包包装暴露，宿主函数/Promise 不直接进入用户代码；
 * - 低版本/非 Node 运行时回退同构加固的进程内 vm（JSON 输入 + 上下文内 console +
 *   codeGeneration strings:false + vm 领域工具包装；非进程级边界，文档注明）。
 */
import { spawn, spawnSync } from 'node:child_process';
import type { AutomationToolGate } from '../safety/automation.js';

export const AUTOMATION_CODE_CHILD_RUNNER = String.raw`
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const readline = require('node:readline');
function writeOut(obj) { process.stdout.write(JSON.stringify(obj) + '\n'); process.exit(0); }
let started = false;
let callSeq = 0;
const pendingCalls = new Map();
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (!started) {
    started = true;
    runPayload(msg);
    return;
  }
  if (msg && msg.type === 'call_result') {
    const resolve = pendingCalls.get(msg.id);
    if (resolve) {
      pendingCalls.delete(msg.id);
      resolve(typeof msg.value === 'string' ? msg.value : String(msg.value ?? ''));
    }
  }
});
rl.on('close', () => { if (!started) writeOut({ ok: false, error: 'invalid payload', logs: [] }); });
function bridgedTool(name) {
  return (rawArgs) => new Promise((resolve) => {
    const id = ++callSeq;
    pendingCalls.set(id, resolve);
    process.stdout.write(JSON.stringify({ type: 'call', id, name, args: rawArgs && typeof rawArgs === 'object' ? rawArgs : {} }) + '\n');
  });
}
function makePrelude(syncNames, asyncNames, withFetch) {
  return "(function(){\n" +
    "'use strict';\n" +
    "const __sync = globalThis.__omniSyncBridge;\n" +
    "const __async = globalThis.__omniAsyncBridge;\n" +
    "const __fetchBridge = globalThis.__omniFetchBridge;\n" +
    "delete globalThis.__omniSyncBridge;\n" +
    "delete globalThis.__omniAsyncBridge;\n" +
    "delete globalThis.__omniFetchBridge;\n" +
    "const __tools = Object.create(null);\n" +
    "for (const __n of " + JSON.stringify(syncNames) + ") {\n" +
    "  __tools[__n] = function(rawArgs) {\n" +
    "    try { return __sync(__n, JSON.stringify(rawArgs && typeof rawArgs === 'object' ? rawArgs : {})); }\n" +
    "    catch (err) { return '错误：' + (err && err.message ? err.message : String(err)); }\n" +
    "  };\n" +
    "}\n" +
    "for (const __n of " + JSON.stringify(asyncNames) + ") {\n" +
    "  __tools[__n] = function(rawArgs) {\n" +
    "    return new Promise(function(resolve, reject) {\n" +
    "      try {\n" +
    "        __async(__n, JSON.stringify(rawArgs && typeof rawArgs === 'object' ? rawArgs : {}), function(ok, value) {\n" +
    "          if (ok) resolve(value); else reject(new Error(String(value)));\n" +
    "        });\n" +
    "      } catch (err) { reject(err); }\n" +
    "    });\n" +
    "  };\n" +
    "}\n" +
    "Object.freeze(__tools);\n" +
    "globalThis.tools = __tools;\n" +
    "if (" + (withFetch ? 'true' : 'false') + ") {\n" +
    "  globalThis.fetch = function(input, init) {\n" +
    "    return new Promise(function(resolve, reject) {\n" +
    "      try {\n" +
    "        let req;\n" +
    "        if (typeof input === 'string') req = { url: input };\n" +
    "        else if (input && typeof input === 'object') req = { url: String(input.url || input), method: input.method };\n" +
    "        else req = { url: String(input) };\n" +
    "        if (init && typeof init === 'object') {\n" +
    "          if (init.method) req.method = String(init.method);\n" +
    "          if (init.headers) {\n" +
    "            const h = {};\n" +
    "            try {\n" +
    "              if (typeof init.headers.forEach === 'function' && !Array.isArray(init.headers)) init.headers.forEach(function(v, k) { h[String(k)] = String(v); });\n" +
    "              else if (Array.isArray(init.headers)) init.headers.forEach(function(p) { if (p && p.length >= 2) h[String(p[0])] = String(p[1]); });\n" +
    "              else for (const k of Object.keys(init.headers)) h[k] = String(init.headers[k]);\n" +
    "            } catch (_) {}\n" +
    "            req.headers = h;\n" +
    "          }\n" +
    "          if (init.body !== undefined && init.body !== null) req.body = typeof init.body === 'string' ? init.body : String(init.body);\n" +
    "        }\n" +
    "        __fetchBridge(JSON.stringify(req), function(ok, payload) {\n" +
    "          if (!ok) { reject(new Error(String(payload))); return; }\n" +
    "          try {\n" +
    "            const data = JSON.parse(payload);\n" +
    "            const headers = { get: function(k) { const v = data.headers ? data.headers[String(k).toLowerCase()] : undefined; return v === undefined ? null : v; } };\n" +
    "            resolve({\n" +
    "              ok: !!data.ok, status: Number(data.status || 0), statusText: String(data.statusText || ''), url: String(data.url || req.url || ''),\n" +
    "              headers: headers,\n" +
    "              text: function() { return Promise.resolve(String(data.text == null ? '' : data.text)); },\n" +
    "              json: function() { return Promise.resolve().then(function() { return JSON.parse(String(data.text == null ? '' : data.text)); }); },\n" +
    "            });\n" +
    "          } catch (err) { reject(err); }\n" +
    "        });\n" +
    "      } catch (err) { reject(err); }\n" +
    "    });\n" +
    "  };\n" +
    "}\n" +
    "})();";
}
function runPayload(payload) {
  try {
    const root = fs.realpathSync(payload.rootDir);
    function resolveInside(raw) {
      const rel = typeof raw === 'string' && raw.trim() ? raw.trim() : '.';
      const resolved = path.resolve(root, rel);
      if (resolved !== root && !resolved.startsWith(root + path.sep)) throw new Error('路径超出 automation 目录：' + rel);
      if (fs.existsSync(resolved)) {
        const real = fs.realpathSync(resolved);
        const rr = fs.realpathSync(root);
        if (real !== rr && !real.startsWith(rr + path.sep)) throw new Error('路径超出 automation 目录：' + rel);
      }
      return resolved;
    }
    function readFileTool(args) {
      const target = resolveInside(args.path);
      const st = fs.statSync(target);
      if (st.isDirectory()) throw new Error('目标是目录，不能 read_file');
      const text = fs.readFileSync(target, 'utf8');
      return text.length > 256 * 1024 ? text.slice(0, 256 * 1024) + '\n…（已截断）' : text;
    }
    function listDirectoryTool(args) {
      const target = resolveInside(args.path);
      return fs.readdirSync(target, { withFileTypes: true }).map((d) => (d.isDirectory() ? d.name + '/' : d.name)).sort().slice(0, 200).join('\n');
    }
    function searchCodeTool(args) {
      const pattern = typeof args.pattern === 'string' ? args.pattern : '';
      if (!pattern) throw new Error('search_code 需要 pattern');
      const target = resolveInside(args.path);
      let re;
      try { re = new RegExp(pattern, 'i'); } catch { throw new Error('search_code 正则非法：' + pattern); }
      const lines = [];
      const skip = new Set(['node_modules', '.git', '.omni', 'dist']);
      const walk = (dir, depth) => {
        if (lines.length >= 50 || depth > 6) return;
        let items;
        try { items = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
        for (const item of items) {
          if (lines.length >= 50) break;
          if (skip.has(item.name)) continue;
          const full = path.join(dir, item.name);
          if (item.isSymbolicLink()) continue;
          if (item.isDirectory()) { walk(full, depth + 1); continue; }
          if (!item.isFile()) continue;
          let st;
          try { st = fs.statSync(full); } catch { continue; }
          if (st.size > 512 * 1024) continue;
          let text;
          try { text = fs.readFileSync(full, 'utf8'); } catch { continue; }
          if (text.includes('\0')) continue;
          const rel = path.relative(root, full) || item.name;
          const fileLines = text.split('\n');
          for (let i = 0; i < fileLines.length && lines.length < 50; i++) {
            if (re.test(fileLines[i])) lines.push(rel + ':' + (i + 1) + ': ' + fileLines[i].trim().slice(0, 200));
          }
        }
      };
      try {
        if (fs.statSync(target).isDirectory()) walk(target, 0);
        else {
          const text = fs.readFileSync(target, 'utf8');
          const rel = path.relative(root, target);
          text.split('\n').forEach((line, i) => { if (lines.length < 50 && re.test(line)) lines.push(rel + ':' + (i + 1) + ': ' + line.trim().slice(0, 200)); });
        }
      } catch { /* fallthrough */ }
      return lines.join('\n');
    }
    function writeFileTool(args) {
      const target = resolveInside(args.path);
      const content = typeof args.content === 'string' ? args.content : String(args.content ?? '');
      if (content.length > 1024 * 1024) throw new Error('write_file 内容超过 1MB 上限');
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, content, 'utf8');
      return '已写入 ' + (path.relative(root, target) || '.') + ' (' + Buffer.byteLength(content, 'utf8') + ' bytes)';
    }
    function editFileTool(args) {
      const target = resolveInside(args.path);
      const oldText = typeof args.old_string === 'string' ? args.old_string : '';
      if (!oldText) throw new Error('edit_file 需要 old_string');
      const nextText = typeof args.new_string === 'string' ? args.new_string : String(args.new_string ?? '');
      const st = fs.statSync(target);
      if (st.isDirectory()) throw new Error('目标是目录，不能 edit_file');
      const text = fs.readFileSync(target, 'utf8');
      if (!text.includes(oldText)) throw new Error('edit_file 未找到 old_string');
      const out = args.replace_all === true ? text.split(oldText).join(nextText) : text.replace(oldText, nextText);
      if (out.length > 1024 * 1024) throw new Error('edit_file 结果超过 1MB 上限');
      fs.writeFileSync(target, out, 'utf8');
      return '已编辑 ' + (path.relative(root, target) || '.');
    }
    const fileCatalog = {
      read_file: readFileTool,
      list_directory: listDirectoryTool,
      search_code: searchCodeTool,
      write_file: writeFileTool,
      edit_file: editFileTool,
    };
    const requested = Array.isArray(payload.toolNames) ? payload.toolNames.filter((n) => typeof n === 'string' && n) : [];
    const syncNames = requested.filter((n) => typeof fileCatalog[n] === 'function');
    const asyncNames = requested.filter((n) => typeof fileCatalog[n] !== 'function' && payload.bridge === true);
    const withFetch = Array.isArray(payload.permissions) && payload.permissions.includes('webfetch');
    function parseArgs(argsJson) {
      try { const v = JSON.parse(argsJson); return v && typeof v === 'object' && !Array.isArray(v) ? v : {}; } catch { return {}; }
    }
    function syncBridge(name, argsJson) {
      const fn = fileCatalog[name];
      if (typeof fn !== 'function') return '错误：工具不可用：' + name;
      try { return String(fn(parseArgs(argsJson))); }
      catch (err) { return '错误：' + (err instanceof Error ? err.message : String(err)); }
    }
    function asyncBridge(name, argsJson, cb) {
      if (payload.bridge !== true || typeof name !== 'string' || !name) { cb(false, '错误：工具不可用：' + name); return; }
      const args = parseArgs(argsJson);
      let p;
      try { p = bridgedTool(name)(args); } catch (err) { cb(false, err instanceof Error ? err.message : String(err)); return; }
      Promise.resolve(p).then((value) => cb(true, typeof value === 'string' ? value : String(value ?? '')), (err) => cb(false, err instanceof Error ? err.message : String(err)));
    }
    function fetchBridge(reqJson, cb) {
      (async () => {
        let req;
        try { req = JSON.parse(reqJson); } catch { cb(false, 'fetch 请求无效'); return; }
        const url = typeof req.url === 'string' ? req.url.trim() : '';
        if (!/^https?:\/\//i.test(url) || url.length > 2048) { cb(false, 'fetch 仅支持 http(s) URL（长度 ≤2048）'); return; }
        if (typeof fetch !== 'function') { cb(false, '当前 Node 运行时缺少 fetch'); return; }
        try {
          const method = typeof req.method === 'string' && req.method.trim() ? req.method.trim().toUpperCase() : 'GET';
          const headers = req.headers && typeof req.headers === 'object' && !Array.isArray(req.headers) ? req.headers : undefined;
          const init = { method, signal: AbortSignal.timeout(15000) };
          if (headers && Object.keys(headers).length > 0) init.headers = headers;
          if (typeof req.body === 'string' && method !== 'GET' && method !== 'HEAD') init.body = req.body;
          const resp = await fetch(url, init);
          let text = await resp.text();
          const MAX = 1024 * 1024;
          if (text.length > MAX) text = text.slice(0, MAX) + '\n…（已截断）';
          const h = {};
          resp.headers.forEach((v, k) => { h[String(k).toLowerCase()] = String(v); });
          cb(true, JSON.stringify({ ok: resp.ok, status: resp.status, statusText: resp.statusText, url: resp.url || url, headers: h, text }));
        } catch (err) {
          cb(false, 'fetch 失败：' + (err instanceof Error ? err.message : String(err)));
        }
      })();
    }
    const sandbox = {
      __omniJson: JSON.stringify(payload.input),
      __omniSyncBridge: syncBridge,
      __omniAsyncBridge: asyncBridge,
      ...(withFetch ? { __omniFetchBridge: fetchBridge } : {}),
    };
    const context = vm.createContext(sandbox, { codeGeneration: { strings: false, wasm: false } });
    const prelude = makePrelude(syncNames, asyncNames, withFetch);
    new vm.Script(prelude, { filename: 'omni-automation-prelude.js' }).runInContext(context);
    const wrapper = '(function(__json){\n"use strict";\nconst input = JSON.parse(__json);\nconst __logs = [];\nconst __pushLog = (...parts) => { __logs.push(parts.map((p) => typeof p === "string" ? p : p instanceof Error ? p.message : (() => { try { const j = JSON.stringify(p); return j === undefined ? String(p) : j; } catch { return String(p); } })()).join(" ")); if (__logs.length > 200) __logs.splice(0, __logs.length - 200); };\nconst console = { log: __pushLog, info: __pushLog, warn: __pushLog, error: __pushLog };\nconst __value = (async function(input){\n' + payload.code + '\n})(input);\nreturn { result: __value, logs: __logs };\n})(__omniJson)';
    const script = new vm.Script(wrapper, { filename: 'omni-automation-' + (payload.id || 'run') + '.js' });
    const value = script.runInContext(context, { timeout: Math.max(50, Math.min(payload.timeoutMs || 5000, 60000)), displayErrors: true });
    Promise.resolve(value && value.result).then((resolved) => {
      let serialized;
      try { serialized = JSON.stringify(resolved === undefined ? null : resolved); } catch (err) { throw new Error('code action 返回值不是合法 JSON：' + (err instanceof Error ? err.message : String(err))); }
      writeOut({ ok: true, value: serialized === undefined ? null : JSON.parse(serialized), logs: Array.isArray(value && value.logs) ? value.logs.slice(0, 200) : [] });
    }).catch((err) => {
      writeOut({ ok: false, error: err instanceof Error ? err.message : String(err), logs: Array.isArray(value && value.logs) ? value.logs.slice(0, 200) : [] });
    });
  } catch (err) {
    writeOut({ ok: false, error: err instanceof Error ? err.message : String(err), logs: [] });
  }
}
`;

export interface AutomationCodeChildPayload {
  id: string;
  code: string;
  input: unknown;
  toolNames: string[];
  rootDir: string;
  timeoutMs: number;
  /** 是否启用 MCP/run_command 宿主工具桥（子进程非文件工具经 JSON 行协议由宿主执行） */
  bridge?: boolean;
  /** action.permissions（webfetch 时子进程启用 fetch 安全包装；其余由上层验证） */
  permissions?: string[];
}

export interface AutomationCodeChildResult {
  result?: unknown;
  output: string;
  error?: string;
}

export type AutomationCodeToolInvoker = (name: string, args: Record<string, unknown>, gate?: AutomationToolGate) => Promise<string> | string;

function nodeMajorVersion(): number {
  return Number(String(process.versions.node ?? '0').split('.')[0]);
}

export function canIsolateAutomationCode(): boolean {
  const major = nodeMajorVersion();
  // Node >=22 正式 Permission Model；Node 20/21 提供 --experimental-permission（不支持标志时启动失败回退 vm）
  return major >= 20 && !process.versions.bun && !process.versions.electron;
}

function childArgs(payload: AutomationCodeChildPayload): string[] {
  const root = payload.rootDir;
  const hasWrite = payload.toolNames.some((n) => n === 'write_file' || n === 'edit_file');
  const permissionFlag = nodeMajorVersion() >= 22 ? '--permission' : '--experimental-permission';
  const wantsNet = Array.isArray(payload.permissions) && payload.permissions.includes('webfetch');
  // Node 26+ Permission Model 同时限制网络（--allow-net，实验标志）；旧版本无网络限制/无该标志时不传
  const allowNet = wantsNet && process.allowedNodeEnvironmentFlags.has('--allow-net');
  return [
    permissionFlag,
    `--allow-fs-read=${root}`,
    ...(hasWrite ? [`--allow-fs-write=${root}`] : []),
    ...(allowNet ? ['--allow-net'] : []),
    '-e',
    AUTOMATION_CODE_CHILD_RUNNER,
  ];
}

function parseRunnerResult(raw: string): AutomationCodeChildResult {
  let parsed: { ok?: boolean; value?: unknown; logs?: unknown; error?: unknown };
  try { parsed = JSON.parse(raw || '{}'); } catch {
    return { output: 'code action failed: 子进程输出无效', error: '子进程输出无效' };
  }
  const logs = Array.isArray(parsed.logs) ? parsed.logs.filter((l): l is string => typeof l === 'string') : [];
  if (!parsed.ok) {
    const msg = typeof parsed.error === 'string' ? parsed.error : 'code action failed';
    const output = [...logs, `code action failed: ${msg}`].join('\n').trim();
    return { output, error: msg };
  }
  return { result: parsed.value, output: logs.join('\n') };
}

/** 子进程隔离执行（Node Permission Model：只读 automation 目录，按需写权限）；不可用/启动失败返回 null 交回退 */
export function runCodeInIsolatedChild(payload: AutomationCodeChildPayload): AutomationCodeChildResult | null {
  if (!canIsolateAutomationCode()) return null;
  const run = spawnSync(process.execPath, childArgs(payload), {
    input: JSON.stringify(payload) + '\n',
    encoding: 'utf8',
    timeout: Math.max(100, Math.min(payload.timeoutMs, 60_000)),
    maxBuffer: 4 * 1024 * 1024,
    env: { ...process.env, NODE_OPTIONS: '' },
    windowsHide: true,
  });
  if ((run as { error?: NodeJS.ErrnoException }).error) {
    const err = (run as { error?: NodeJS.ErrnoException }).error;
    if (err?.code === 'ETIMEDOUT' || (run as { signal?: string }).signal === 'SIGTERM') {
      return { output: 'code action failed: 执行超时', error: '执行超时' };
    }
    return null;
  }
  if (run.status !== 0 && !/^\s*\{/.test(run.stdout ?? '')) {
    // --permission 不可用等启动错误 → 回退进程内加固沙箱
    return null;
  }
  return parseRunnerResult(run.stdout ?? '{}');
}

/**
 * 异步子进程隔离执行（支持 async/await、TS 擦除后的 JS、MCP/run_command 工具桥与 fetch 权限包装）：
 * 子进程通过 stdout JSON 行发送 `{type:'call', id, name, args}`，宿主用 invokeTool 执行后经 stdin 回写
 * `{type:'call_result', id, value}`；最终结果仍为 `{ok...}` stdout 行。启动失败返回 null 交回退。
 */
export function runCodeInIsolatedChildAsync(
  payload: AutomationCodeChildPayload,
  invokeTool?: AutomationCodeToolInvoker
): Promise<AutomationCodeChildResult | null> {
  if (!canIsolateAutomationCode()) return Promise.resolve(null);
  return new Promise((resolve) => {
    let settled = false;
    let buffer = '';
    const child = spawn(process.execPath, childArgs(payload), {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, NODE_OPTIONS: '' },
      windowsHide: true,
    });
    const timeoutMs = Math.max(100, Math.min(payload.timeoutMs, 60_000));
    const finish = (result: AutomationCodeChildResult | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { child.stdin.end(); } catch { /* ignore */ }
      try { child.kill(); } catch { /* ignore */ }
      resolve(result);
    };
    const timer = setTimeout(() => finish({ output: 'code action failed: 执行超时', error: '执行超时' }), timeoutMs + 250);
    child.on('error', () => finish(null));
    child.stderr?.on('data', () => {});
    let sawResult = false;
    const handleLine = (line: string): void => {
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(line) as Record<string, unknown>;
      } catch {
        return;
      }
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'call') {
        const id = msg.id;
        const name = typeof msg.name === 'string' ? msg.name : '';
        const args = msg.args && typeof msg.args === 'object' && !Array.isArray(msg.args) ? (msg.args as Record<string, unknown>) : {};
        Promise.resolve()
          .then(async () => {
            if (!invokeTool) return `错误：工具不可用：${name}`;
            try {
              const value = await invokeTool(name, args);
              return typeof value === 'string' ? value : String(value ?? '');
            } catch (err) {
              return `错误：${err instanceof Error ? err.message : String(err)}`;
            }
          })
          .then((value) => {
            if (settled) return;
            try { child.stdin.write(JSON.stringify({ type: 'call_result', id, value }) + '\n'); } catch { /* ignore */ }
          });
        return;
      }
      if ((msg.type === 'result' || msg.ok !== undefined) && !sawResult) {
        sawResult = true;
        finish(parseRunnerResult(JSON.stringify(msg)));
      }
    };
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      buffer += chunk;
      let idx: number;
      while ((idx = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, idx).trim();
        buffer = buffer.slice(idx + 1);
        if (line) handleLine(line);
      }
    });
    child.on('exit', () => {
      // 进程退出但未输出 result：启动失败（如权限标志不支持）返回 null 交回退
      if (!settled && !sawResult) finish(null);
    });
    try {
      child.stdin.write(JSON.stringify(payload) + '\n');
    } catch {
      finish(null);
    }
  });
}
