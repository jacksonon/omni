/**
 * MCP（Model Context Protocol）客户端：接入外部工具生态。
 *
 * 协议：JSON-RPC 2.0，支持两种传输：
 *   · **stdio** —— 每个 MCP 服务器是一个独立子进程（command + args + env），newline-delimited JSON；
 *   · **streamable HTTP**（P2）—— 远端 http(s) 端点（url 配置），POST JSON + SSE 响应，
 *     支持 OAuth（/mcp login）与自定义 headers。
 *
 * 生命周期：入口启动时发现（initialize 握手 → instructions / capabilities →
 * tools|resources|prompts 列表 → 包装成 Tool 注册进工具表，名称加 server 前缀防冲突）；
 * 进程退出时 kill 子进程。
 * 服务器启动/握手失败 → 只警告并跳过该服务器（fail-open，不阻塞主流程）。
 *
 * 安全：MCP 工具与其他工具一样过 Safety 闸门（权限分级 + 审批 + 审计）——
 * 外部工具的破坏力与 run_command 同级，不该绕过护栏。
 * 额外支持：
 *   · server 级 enabledTools / disabledTools 白黑名单过滤；
 *   · defaultToolsApprovalMode（auto/prompt/writes/approve）烘焙到每个工具上
 *     （per-tool 审批模式，safety/policy.ts 消费）。
 */
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createInterface, type Interface } from 'node:readline';
import { isStaleOAuthToken, loadMcpToken, oauthLogin, type McpOAuthToken } from './mcp-oauth.js';
import { pushWarning } from '../agent/warnings.js';
import type { Tool } from './types.js';
import type { ToolApprovalMode } from './types.js';

export type { ToolApprovalMode } from './types.js';

export interface McpServerConfig {
  /** stdio 传输：启动命令（与 url 二选一；command 优先） */
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  /** streamable HTTP 传输：远端端点（与 command 二选一） */
  url?: string;
  /** streamable HTTP 自定义请求头（如 Authorization: Bearer xxx） */
  headers?: Record<string, string>;
  /**
   * OAuth client_id（2026-09 补课）：HTTPS URL = CIMD 元数据文档；普通字符串 =
   * 预注册 client_id；缺省则登录时尝试 RFC 7591 动态注册，失败回退 'omni'。
   */
  clientId?: string;
  /**
   * OAuth 预注册保密客户端密钥（codex mcp add --oauth-client-secret 对等）：
   * 须与 clientId 成对配置；换 token 时发送，`mcp get` 等展示走脱敏。
   */
  clientSecret?: string;
  /**
   * OAuth RFC 8707 resource 指示（codex mcp add --oauth-resource 对等）：
   * 授权与换 token 时携带；缺省不发。
   */
  oauthResource?: string;
  /**
   * OAuth 客户端注册策略（codex mcp add --oauth-client-registration 对等）：
   * auto（缺省）/ cimd（必须显式 clientId）/ dcr（强制动态注册）。
   */
  oauthClientRegistration?: 'auto' | 'cimd' | 'dcr';
  /** 工具白名单：只暴露这些工具（缺省 = 全部） */
  enabledTools?: string[];
  /** 工具黑名单：排除这些工具 */
  disabledTools?: string[];
  /** 该 server 全部工具的默认审批模式（auto/prompt/writes/approve；缺省 auto = 跟随全局档位） */
  defaultToolsApprovalMode?: ToolApprovalMode;
}

interface McpToolDef {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
}

export interface McpResource {
  uri: string;
  name: string;
  description?: string;
  mimeType?: string;
}

export interface McpPromptDef {
  name: string;
  description?: string;
  arguments?: { name: string; description?: string; required?: boolean }[];
}

/** initialize 响应（能力声明 + server instructions） */
interface InitResult {
  protocolVersion?: string;
  capabilities?: { tools?: unknown; resources?: unknown; prompts?: unknown; logging?: unknown; extensions?: Record<string, unknown> };
  serverInfo?: { name?: string; version?: string };
  /** server instructions：客户端应注入系统提示（跨工具约束/限流指引） */
  instructions?: string;
}

export interface McpSubscriptionHandlers {
  onNotification(method: string, params: Record<string, unknown>): void;
}
export interface McpSubscription {
  abort(): void;
  done: Promise<void>;
}

/** 传输层抽象：stdio 与 streamable HTTP 统一为 request/notify */
interface McpTransport {
  request(method: string, params: Record<string, unknown>, timeoutMs?: number, extraHeaders?: Record<string, string>): Promise<unknown>;
  notify(method: string, params: Record<string, unknown>): void;
  close(): void;
  /** 服务器→客户端请求处理（elicitation/create、sampling/createMessage 等）；undefined = 回 -32601 */
  setRequestHandler?(handler: (method: string, params: Record<string, unknown>) => Promise<unknown>): void;
  /** 服务器通知回调（stdio 与 HTTP 通知流统一入口） */
  setNotifyHandler?(handler: (method: string, params: Record<string, unknown>) => void): void;
  /** 长连接请求（MCP events/stream push）：通知经 handlers 分流，done 在请求完成/中止/出错时结算 */
  openSubscription?(method: string, params: Record<string, unknown>, handlers: McpSubscriptionHandlers, extraHeaders?: Record<string, string>): McpSubscription;
}

/** 协议版本（2026-07-28：elicitation/sampling 反向请求、分页发现、非阻塞启动等） */
const PROTOCOL_VERSION = '2026-07-28';
const REQUEST_TIMEOUT = 30_000;
/** 启动握手（initialize）预算：发现阶段不能拖垮整个进程启动（Electron 壳 30s 就判超时） */
const CONNECT_TIMEOUT = 15_000;
/** MCP 协议错误（保留 JSON-RPC error.code；-32020 = events 镜像头与服务器最新 schema 不匹配） */
export class McpProtocolError extends Error {
  constructor(message: string, public readonly code?: number) {
    super(message);
    this.name = 'McpProtocolError';
  }
}
const MCP_HEADER_MISMATCH = -32020;
const MCP_EVENT_STREAM_REJECTED = new Set([-32601, -32602, -32023, -32024, -32026]);

function mcpErrorFromJsonRpc(error: { code?: unknown; message?: unknown } | undefined | null, fallback = 'MCP 请求错误'): Error {
  const message = typeof error?.message === 'string' && error.message ? error.message : fallback;
  const code = typeof error?.code === 'number' ? error.code : undefined;
  return new McpProtocolError(message, code);
}

/* ---------------- MCP Events（SEP-3415）辅助：x-mcp-header 镜像 + JSON Schema 子集校验 ---------------- */
export interface McpEventHeaderParam { path: string[]; header: string }
const MCP_HEADER_TOKEN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const MCP_HEADER_TYPES = new Set(['string', 'integer', 'boolean']);
const MCP_HEADER_UNREACHABLE = new Set([
  'items', 'prefixItems', 'contains', 'additionalProperties', 'unevaluatedProperties', 'unevaluatedItems',
  'propertyNames', 'patternProperties', 'dependentSchemas', 'oneOf', 'anyOf', 'allOf', 'not',
  'if', 'then', 'else', '$defs', 'definitions',
]);

/** 解析 inputSchema 上的 `x-mcp-header` 注解（SEP-2243 镜像；仅允许 properties 链；非法返回错误字符串） */
export function parseMcpEventHeaders(schema: unknown): McpEventHeaderParam[] | string {
  const params: McpEventHeaderParam[] = [];
  const seen = new Set<string>();
  const isRecord = (v: unknown): v is Record<string, unknown> => Boolean(v && typeof v === 'object' && !Array.isArray(v));
  const visit = (node: unknown, path: string[], reachable: boolean): string | undefined => {
    if (Array.isArray(node)) return node.map((child) => visit(child, path, false)).find(Boolean);
    if (!isRecord(node)) return undefined;
    const header = node['x-mcp-header'];
    if (header !== undefined) {
      const at = path.join('.') || '<root>';
      if (!reachable || path.length === 0) return `${at}: x-mcp-header 仅允许出现在 properties 链上的属性`;
      if (typeof header !== 'string' || !MCP_HEADER_TOKEN.test(header)) return `${at}: x-mcp-header 不是合法请求头名`;
      if (typeof node.type !== 'string' || !MCP_HEADER_TYPES.has(node.type)) return `${at}: x-mcp-header 需要 string/integer/boolean 类型`;
      if (seen.has(header.toLowerCase())) return `${at}: x-mcp-header ${header} 重复声明`;
      seen.add(header.toLowerCase());
      params.push({ path, header });
    }
    if (isRecord(node.properties)) {
      for (const [key, child] of Object.entries(node.properties)) {
        const fault = visit(child, [...path, key], reachable);
        if (fault) return fault;
      }
    }
    for (const [key, child] of Object.entries(node)) {
      if (!MCP_HEADER_UNREACHABLE.has(key)) continue;
      const fault = visit(
        isRecord(child) && /^(patternProperties|dependentSchemas|\$defs|definitions)$/.test(key) ? Object.values(child) : child,
        path,
        false
      );
      if (fault) return fault;
    }
    return undefined;
  };
  return visit(schema, [], true) ?? params;
}

function readPathValue(root: unknown, path: string[]): unknown {
  let node = root;
  for (const key of path) {
    if (!node || typeof node !== 'object' || Array.isArray(node)) return undefined;
    node = (node as Record<string, unknown>)[key];
  }
  return node;
}

/** 把带 x-mcp-header 注解的 primitive 参数镜像为 `Mcp-Param-<header>` 请求头；非 ASCII/特殊值 base64 编码 */
export function buildMcpParamHeaders(params: McpEventHeaderParam[], args: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  for (const param of params) {
    const value = readPathValue(args, param.path);
    const text = typeof value === 'string'
      ? value
      : typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value) && (!Number.isInteger(value) || Number.isSafeInteger(value)))
        ? String(value)
        : undefined;
    if (text === undefined) continue;
    const plain = text !== '' && text === text.trim() && /^[\t\x20-\x7e]*$/.test(text) && !/^=\?base64\?.*\?=$/.test(text);
    out[`Mcp-Param-${param.header}`] = plain ? text : `=?base64?${Buffer.from(text).toString('base64')}?=`;
  }
  return out;
}

/** JSON Schema 子集校验（fail-closed：不支持/非法 schema 返回 false，不剥离/强转字段） */
export function validateMcpSchema(schema: unknown, value: unknown): boolean {
  if (schema === true) return true;
  if (schema === false) return false;
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) return false;
  const rec = schema as Record<string, unknown>;
  if (Array.isArray(rec.enum) && !rec.enum.some((v) => JSON.stringify(v) === JSON.stringify(value))) return false;
  if (Array.isArray(rec.allOf) && !rec.allOf.every((s) => validateMcpSchema(s, value))) return false;
  if (Array.isArray(rec.anyOf) && !rec.anyOf.some((s) => validateMcpSchema(s, value))) return false;
  if (Array.isArray(rec.oneOf) && rec.oneOf.filter((s) => validateMcpSchema(s, value)).length !== 1) return false;
  const type = rec.type;
  if (typeof type === 'string') {
    const okType = (t: string): boolean => {
      if (t === 'object') {
        if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
        const obj = value as Record<string, unknown>;
        if (Array.isArray(rec.required) && rec.required.some((k) => typeof k === 'string' && !(k in obj))) return false;
        if (rec.properties && typeof rec.properties === 'object' && !Array.isArray(rec.properties)) {
          for (const [k, sub] of Object.entries(rec.properties as Record<string, unknown>)) {
            if (k in obj && !validateMcpSchema(sub, obj[k])) return false;
          }
        }
        if (rec.additionalProperties === false) {
          const props = rec.properties && typeof rec.properties === 'object' ? Object.keys(rec.properties as Record<string, unknown>) : [];
          for (const k of Object.keys(obj)) if (!props.includes(k)) return false;
        } else if (rec.additionalProperties && typeof rec.additionalProperties === 'object') {
          const props = rec.properties && typeof rec.properties === 'object' ? Object.keys(rec.properties as Record<string, unknown>) : [];
          for (const k of Object.keys(obj)) if (!props.includes(k) && !validateMcpSchema(rec.additionalProperties, obj[k])) return false;
        }
        return true;
      }
      if (t === 'array') {
        if (!Array.isArray(value)) return false;
        if (rec.items !== undefined) {
          if (!Array.isArray(rec.items) && !value.every((v) => validateMcpSchema(rec.items, v))) return false;
        }
        if (typeof rec.minItems === 'number' && value.length < rec.minItems) return false;
        if (typeof rec.maxItems === 'number' && value.length > rec.maxItems) return false;
        return true;
      }
      if (t === 'string') {
        if (typeof value !== 'string') return false;
        if (typeof rec.minLength === 'number' && value.length < rec.minLength) return false;
        if (typeof rec.maxLength === 'number' && value.length > rec.maxLength) return false;
        if (typeof rec.pattern === 'string') {
          try { if (!new RegExp(rec.pattern).test(value)) return false; } catch { return false; }
        }
        return true;
      }
      if (t === 'integer') return typeof value === 'number' && Number.isInteger(value);
      if (t === 'number') return typeof value === 'number' && Number.isFinite(value);
      if (t === 'boolean') return typeof value === 'boolean';
      if (t === 'null') return value === null;
      return false;
    };
    if (Array.isArray(type)) return type.some((t) => typeof t === 'string' && okType(t));
    return okType(type);
  }
  return true;
}

// ── stdio 传输 ──────────────────────────────────────────────

class StdioTransport implements McpTransport {
  private child: ChildProcessWithoutNullStreams | null = null;
  private lines: Interface | null = null;
  private seq = 0;
  private pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  private subscriptions = new Map<number, { handlers: McpSubscriptionHandlers; resolve: () => void; reject: (e: Error) => void }>();
  private closed = false;
  /** spawn 失败（Windows 上 spawn npx/cmd 类命令必现：异步 ENOENT）——置位后请求立即失败，不再等满超时 */
  private spawnError: Error | null = null;

  constructor(private cfg: McpServerConfig) {}

  async start(): Promise<void> {
    const child = spawn(this.cfg.command ?? '', this.cfg.args ?? [], {
      env: { ...process.env, ...this.cfg.env },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.child = child;
    // 子进程与 stdio 管道不阻止主进程退出（否则配置了 MCP 时 CLI/单任务跑完挂住不退出）；
    // 进程退出钩子（closeMcpClients）负责 kill 子进程。
    child.unref();
    (child.stdin as unknown as { unref?: () => void }).unref?.();
    (child.stdout as unknown as { unref?: () => void }).unref?.();
    (child.stderr as unknown as { unref?: () => void }).unref?.();
    child.on('error', (err) => {
      // 不能只吞掉：否则 initialize 等在途请求会干等 REQUEST_TIMEOUT（拖垮整个启动）
      this.spawnError = err;
      for (const [, p] of this.pending) p.reject(new Error(`MCP 进程启动失败：${err.message}`));
      this.pending.clear();
    });
    child.stderr.on('data', (d: Buffer) => {
      if (process.env.OMNI_DEBUG) console.error(`[MCP:${this.cfg.command}] ${d.toString().trimEnd()}`);
    });
    const rl = createInterface({ input: child.stdout });
    rl.on('line', (line) => this.onMessage(line));
    this.lines = rl;
  }

  private onMessage(line: string): void {
    let msg: { id?: number; method?: string; params?: Record<string, unknown>; error?: { code?: number; message?: string }; result?: unknown };
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    // 服务器→客户端请求（id + method）：elicitation/sampling 等，处理后回写响应
    if (msg.id != null && msg.method) {
      void this.handleServerRequest(msg.id, msg.method, msg.params ?? {});
      return;
    }
    if (msg.id == null) {
      // 订阅通知（notifications/events/*）：按 _meta.subscriptionId 路由到对应 events/stream，不重复进入全局通知回调
      if (msg.method && this.subscriptions.size > 0) {
        const params = msg.params ?? {};
        const meta = params._meta && typeof params._meta === 'object' ? params._meta as Record<string, unknown> : undefined;
        const rawSub = meta?.['io.modelcontextprotocol/subscriptionId'];
        const subId = typeof rawSub === 'number' ? rawSub : typeof rawSub === 'string' && /^\d+$/.test(rawSub) ? Number(rawSub) : undefined;
        const sub = subId !== undefined ? this.subscriptions.get(subId) : undefined;
        if (sub) {
          try { sub.handlers.onNotification(msg.method, params); } catch { /* 订阅回调异常不影响读取 */ }
          return;
        }
      }
      // 服务器主动通知
      try {
        this.notifyHandler?.(msg.method ?? '', msg.params ?? {});
      } catch {
        // 通知回调异常不影响读取
      }
      return;
    }
    // 长连接请求完成：events/stream 的 JSON-RPC 响应
    const sub = this.subscriptions.get(msg.id);
    if (sub) {
      this.subscriptions.delete(msg.id);
      if (msg.error) sub.reject(mcpErrorFromJsonRpc(msg.error));
      else sub.resolve();
      return;
    }
    const p = this.pending.get(msg.id);
    if (!p) return;
    this.pending.delete(msg.id);
    if (msg.error) p.reject(mcpErrorFromJsonRpc(msg.error));
    else p.resolve(msg.result);
  }

  private requestHandler: ((method: string, params: Record<string, unknown>) => Promise<unknown>) | null = null;
  private notifyHandler: ((method: string, params: Record<string, unknown>) => void) | null = null;

  setRequestHandler(handler: (method: string, params: Record<string, unknown>) => Promise<unknown>): void {
    this.requestHandler = handler;
  }

  setNotifyHandler(handler: (method: string, params: Record<string, unknown>) => void): void {
    this.notifyHandler = handler;
  }

  /** 处理服务器反向请求并写回 JSON-RPC 响应（stdin 可写时） */
  private async handleServerRequest(id: number, method: string, params: Record<string, unknown>): Promise<void> {
    let response: Record<string, unknown>;
    if (!this.requestHandler) {
      response = { jsonrpc: '2.0', id, error: { code: -32601, message: `不支持的服务端请求：${method}` } };
    } else {
      try {
        response = { jsonrpc: '2.0', id, result: await this.requestHandler(method, params) };
      } catch (err) {
        response = { jsonrpc: '2.0', id, error: { code: -32603, message: err instanceof Error ? err.message : String(err) } };
      }
    }
    if (this.closed || !this.child?.stdin.writable) return;
    this.child.stdin.write(JSON.stringify(response) + '\n');
  }

  request(method: string, params: Record<string, unknown>, timeoutMs: number = REQUEST_TIMEOUT): Promise<unknown> {
    return new Promise((resolve, reject) => {
      if (this.closed || !this.child?.stdin.writable || this.spawnError) {
        reject(new Error(this.spawnError
          ? `MCP 进程启动失败：${this.spawnError.message}`
          : `MCP 传输已关闭：${method}`));
        return;
      }
      const id = ++this.seq;
      this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
      const timer = setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          reject(new Error(`MCP 请求超时：${method}`));
        }
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (v) => {
          clearTimeout(timer);
          resolve(v);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
    });
  }

  openSubscription(method: string, params: Record<string, unknown>, handlers: McpSubscriptionHandlers): McpSubscription {
    let settled = false;
    let resolveDone!: () => void;
    let rejectDone!: (e: Error) => void;
    const done = new Promise<void>((resolve, reject) => { resolveDone = resolve; rejectDone = reject; });
    done.catch(() => {});
    if (this.closed || !this.child?.stdin.writable || this.spawnError) {
      const err = new Error(this.spawnError ? `MCP 进程启动失败：${this.spawnError.message}` : `MCP 传输已关闭：${method}`);
      rejectDone(err);
      return { abort() {}, done };
    }
    const id = ++this.seq;
    this.subscriptions.set(id, {
      handlers,
      resolve: () => { if (!settled) { settled = true; resolveDone(); } },
      reject: (e) => { if (!settled) { settled = true; rejectDone(e); } },
    });
    this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    return {
      abort: () => {
        if (settled) return;
        settled = true;
        this.subscriptions.delete(id);
        try { this.notify('notifications/cancelled', { requestId: id, reason: 'cancelled' }); } catch { /* ignore */ }
        resolveDone();
      },
      done,
    };
  }

  notify(method: string, params: Record<string, unknown>): void {
    if (this.closed || !this.child?.stdin.writable) return;
    this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n');
  }

  close(): void {
    this.closed = true;
    for (const sub of this.subscriptions.values()) sub.reject(new Error('MCP 传输已关闭'));
    this.subscriptions.clear();
    this.lines?.close();
    this.child?.kill();
    this.child = null;
  }
}

// ── streamable HTTP 传输（2025-03-26 协议）──────────────────

/** 解析 SSE 响应体：逐帧取 `data:` 行的 JSON；服务器反向请求（id+method）经回调分流 */
async function readSse(
  resp: Response,
  onServerRequest?: (msg: { id: number; method: string; params: Record<string, unknown> }) => void
): Promise<unknown[]> {
  const reader = resp.body?.getReader();
  if (!reader) return [];
  const out: unknown[] = [];
  let buffer = '';
  const decoder = new TextDecoder();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let idx: number;
    while ((idx = buffer.indexOf('\n\n')) >= 0) {
      const frame = buffer.slice(0, idx);
      buffer = buffer.slice(idx + 2);
      for (const line of frame.split('\n')) {
        if (line.startsWith('data:')) {
          const raw = line.slice(5).trim();
          if (!raw) continue;
          try {
            const parsed = JSON.parse(raw) as { id?: number; method?: string; params?: Record<string, unknown> };
            if (parsed && typeof parsed.method === 'string' && parsed.id != null) {
              onServerRequest?.({ id: parsed.id, method: parsed.method, params: parsed.params ?? {} });
              continue;
            }
            out.push(parsed);
          } catch {
            // 忽略非法帧
          }
        }
      }
    }
  }
  return out;
}

class HttpTransport implements McpTransport {
  private seq = 0;
  private pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  private sessionId: string | null = null;
  private token: McpOAuthToken | null = null;
  private closed = false;

  constructor(private cfg: McpServerConfig) {}

  async start(): Promise<void> {
    // 预读已存 token（OAuth 登录过才有）；配置 id 与存量凭证不一致 → 丢弃，
    // 后续 401 指引重新登录（codex 83b56bc 保密客户端变更即失效）
    if (this.cfg.url) {
      const loaded = await loadMcpToken(this.cfg.url);
      this.token = isStaleOAuthToken(this.cfg.clientId, loaded) ? null : loaded;
    }
  }

  private headers(): Record<string, string> {
    const h: Record<string, string> = {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      ...(this.cfg.headers ?? {}),
    };
    if (this.sessionId) h['Mcp-Session-Id'] = this.sessionId;
    if (this.cfg.headers?.['Authorization']) {
      // 用户显式配置的 Authorization 优先
    } else if (this.token) {
      h['Authorization'] = `${this.token.tokenType} ${this.token.accessToken}`;
    }
    return h;
  }

  async request(method: string, params: Record<string, unknown>, timeoutMs: number = CONNECT_TIMEOUT, extraHeaders?: Record<string, string>): Promise<unknown> {
    if (this.closed) throw new Error(`MCP 传输已关闭：${method}`);
    const id = ++this.seq;
    const body = { jsonrpc: '2.0', id, method, params };
    const url = this.cfg.url;
    if (!url) throw new Error('HTTP 传输缺少 url 配置');
    let resp: Response;
    try {
      resp = await fetch(url, {
        method: 'POST',
        headers: { ...this.headers(), ...(extraHeaders ?? {}) },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      throw new Error(`MCP HTTP 请求失败：${err instanceof Error ? err.message : String(err)}`);
    }
    // 会话 id：服务器在响应头回传
    const sid = resp.headers.get('mcp-session-id');
    if (sid) this.sessionId = sid;
    if (resp.status === 401 && !this.cfg.headers?.['Authorization']) {
      const msg = `服务器需要 OAuth 登录（运行 /mcp login ${this.serverNameHint()}）`;
      throw new Error(msg);
    }
    if (!resp.ok) throw new Error(`MCP HTTP ${resp.status}`);
    const contentType = resp.headers.get('content-type') ?? '';
    if (contentType.includes('text/event-stream')) {
      const msgs = await readSse(resp, (req) => void this.handleServerRequest(req.id, req.method, req.params));
      const m = msgs.find((x): x is { id?: number; result?: unknown; error?: { code?: number; message?: string } } =>
        typeof x === 'object' && x !== null && (x as { id?: number }).id === id
      );
      if (!m) throw new Error(`MCP 响应超时：${method}`);
      if (m.error) throw mcpErrorFromJsonRpc(m.error);
      return m.result;
    }
    const data = (await resp.json()) as { result?: unknown; error?: { code?: number; message?: string } };
    if (data.error) throw mcpErrorFromJsonRpc(data.error);
    return data.result;
  }

  openSubscription(method: string, params: Record<string, unknown>, handlers: McpSubscriptionHandlers, extraHeaders?: Record<string, string>): McpSubscription {
    const url = this.cfg.url;
    let settled = false;
    let resolveDone!: () => void;
    let rejectDone!: (e: Error) => void;
    const done = new Promise<void>((resolve, reject) => { resolveDone = resolve; rejectDone = reject; });
    done.catch(() => {});
    if (this.closed || !url) {
      rejectDone(new Error(this.closed ? `MCP 传输已关闭：${method}` : 'HTTP 传输缺少 url 配置'));
      return { abort() {}, done };
    }
    const id = ++this.seq;
    const controller = new AbortController();
    const fail = (e: Error) => { if (!settled) { settled = true; rejectDone(e); } };
    const finish = () => { if (!settled) { settled = true; resolveDone(); } };
    void (async () => {
      let resp: Response;
      try {
        resp = await fetch(url, {
          method: 'POST',
          headers: { ...this.headers(), ...(extraHeaders ?? {}), accept: 'text/event-stream' },
          body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
          signal: controller.signal,
        });
      } catch (err) {
        if (settled || controller.signal.aborted) { finish(); return; }
        fail(new Error(`MCP HTTP 请求失败：${err instanceof Error ? err.message : String(err)}`));
        return;
      }
      const sid = resp.headers.get('mcp-session-id');
      if (sid) this.sessionId = sid;
      if (!resp.ok) { fail(new Error(`MCP HTTP ${resp.status}`)); return; }
      const reader = resp.body?.getReader();
      if (!reader) { finish(); return; }
      const decoder = new TextDecoder();
      let buffer = '';
      try {
        for (;;) {
          const { done: eof, value } = await reader.read();
          if (eof || settled) break;
          buffer += decoder.decode(value, { stream: true });
          let idx: number;
          while ((idx = buffer.indexOf('\n\n')) >= 0) {
            const frame = buffer.slice(0, idx);
            buffer = buffer.slice(idx + 2);
            for (const line of frame.split('\n')) {
              if (!line.startsWith('data:')) continue;
              const raw = line.slice(5).trim();
              if (!raw) continue;
              let msg: { id?: number; method?: string; params?: Record<string, unknown>; result?: unknown; error?: { code?: number; message?: string } };
              try { msg = JSON.parse(raw); } catch { continue; }
              if (!msg || typeof msg !== 'object') continue;
              if (msg.id === id) {
                if (msg.error) fail(mcpErrorFromJsonRpc(msg.error));
                else finish();
                try { await reader.cancel(); } catch { /* ignore */ }
                return;
              }
              if (typeof msg.method === 'string' && msg.id != null) {
                void this.handleServerRequest(msg.id, msg.method, msg.params ?? {});
                continue;
              }
              if (typeof msg.method === 'string') {
                try { handlers.onNotification(msg.method, msg.params ?? {}); } catch { /* ignore */ }
              }
            }
          }
        }
        finish();
      } catch (err) {
        if (settled || controller.signal.aborted) finish();
        else fail(new Error(`MCP HTTP 流中断：${err instanceof Error ? err.message : String(err)}`));
      }
    })();
    return {
      abort: () => {
        if (settled) return;
        settled = true;
        controller.abort();
        resolveDone();
      },
      done,
    };
  }

  private serverNameHint(): string {
    return this.cfg.url ?? this.cfg.command ?? '?';
  }

  notify(method: string, params: Record<string, unknown>): void {
    const url = this.cfg.url;
    if (!url || this.closed) return;
    void fetch(url, {
      method: 'POST',
      headers: this.headers(),
      body: JSON.stringify({ jsonrpc: '2.0', method, params }),
    }).catch(() => {});
  }

  /**
   * 服务器通知流（第八节 P2，2025-03-26 协议 GET SSE）：对同一 url 发起 **GET**
   * 长连接（Accept: text/event-stream + Mcp-Session-Id），接收服务器主动推送的
   * JSON-RPC 通知（notifications/resources/*、notifications/tools/* 等）。
   * 每条通知经 onNotify 回调分发；断线自动重连（指数退避封顶 30s）；close() 终止。
   * 服务器不支持 GET 流（405 Method Not Allowed = 明确拒绝）→ 安静放弃（协议允许）。
   */
  subscribeNotifications(onNotify: (method: string, params: Record<string, unknown>) => void): void {
    const url = this.cfg.url;
    if (!url || this.closed) return;
    this.notifyCallback = onNotify;
    if (this.notifying) return; // 已在订阅
    this.notifying = true;
    void this.notificationLoop();
  }

  private notifyCallback: ((method: string, params: Record<string, unknown>) => void) | null = null;
  private requestHandler: ((method: string, params: Record<string, unknown>) => Promise<unknown>) | null = null;
  private notifying = false;
  /** 通知流重连代数（close 后自增使旧循环退出） */
  private notifyGen = 0;

  setNotifyHandler(handler: (method: string, params: Record<string, unknown>) => void): void {
    this.notifyCallback = handler;
  }

  setRequestHandler(handler: (method: string, params: Record<string, unknown>) => Promise<unknown>): void {
    this.requestHandler = handler;
  }

  /** 服务器反向请求（elicitation/sampling）：处理并经 POST 写回响应（streamable HTTP 语义） */
  private async handleServerRequest(id: number, method: string, params: Record<string, unknown>): Promise<void> {
    let response: Record<string, unknown>;
    if (!this.requestHandler) {
      response = { jsonrpc: '2.0', id, error: { code: -32601, message: `不支持的服务端请求：${method}` } };
    } else {
      try {
        response = { jsonrpc: '2.0', id, result: await this.requestHandler(method, params) };
      } catch (err) {
        response = { jsonrpc: '2.0', id, error: { code: -32603, message: err instanceof Error ? err.message : String(err) } };
      }
    }
    const url = this.cfg.url;
    if (!url || this.closed) return;
    await fetch(url, {
      method: 'POST',
      headers: this.headers(),
      body: JSON.stringify(response),
    }).catch(() => {});
  }

  private async notificationLoop(): Promise<void> {
    const gen = ++this.notifyGen;
    let backoff = 1000;
    while (!this.closed && gen === this.notifyGen) {
      try {
        const resp = await fetch(this.cfg.url!, {
          method: 'GET',
          headers: { ...this.headers(), Accept: 'text/event-stream' },
        });
        // 405 = 服务器不支持 GET 流（协议明确允许）→ 不再重试
        if (resp.status === 405) {
          this.notifying = false;
          return;
        }
        if (!resp.ok) throw new Error(`GET ${resp.status}`);
        backoff = 1000; // 连上即复位退避
        const reader = resp.body?.getReader();
        if (!reader) return;
        const decoder = new TextDecoder();
        let buffer = '';
        for (;;) {
          const { done, value } = await reader.read();
          if (done || this.closed || gen !== this.notifyGen) break;
          buffer += decoder.decode(value, { stream: true });
          let idx: number;
          while ((idx = buffer.indexOf('\n\n')) >= 0) {
            const frame = buffer.slice(0, idx);
            buffer = buffer.slice(idx + 2);
            let method: string | null = null;
            let params: unknown = {};
            for (const line of frame.split('\n')) {
              if (!line.startsWith('data:')) continue;
              try {
                const msg = JSON.parse(line.slice(5).trim()) as { id?: number; method?: string; params?: unknown };
                if (msg.method && msg.id != null) {
                  // 服务器反向请求（elicitation/sampling）：处理并回写
                  void this.handleServerRequest(msg.id, msg.method, (msg.params ?? {}) as Record<string, unknown>);
                  continue;
                }
                if (msg.method) {
                  method = msg.method;
                  params = msg.params ?? {};
                }
              } catch {
                // 忽略非法帧
              }
            }
            if (method && this.notifyCallback && !this.closed) {
              try {
                this.notifyCallback(method, params as Record<string, unknown>);
              } catch {
                // 回调异常不拖垮通知循环
              }
            }
          }
        }
      } catch {
        // 断线：退避后重连
      }
      if (this.closed || gen !== this.notifyGen) break;
      await new Promise((r) => setTimeout(r, backoff));
      backoff = Math.min(backoff * 2, 30_000);
    }
    this.notifying = false;
  }

  /** OAuth 登录（/mcp login <name> 调用）：成功后更新 token */
  async login(): Promise<boolean> {
    if (!this.cfg.url) return false;
    const tok = await oauthLogin(this.cfg.url, 'mcp', {
      ...(this.cfg.clientId ? { clientId: this.cfg.clientId } : {}),
      ...(this.cfg.clientSecret ? { clientSecret: this.cfg.clientSecret } : {}),
      ...(this.cfg.oauthResource ? { resource: this.cfg.oauthResource } : {}),
      ...(this.cfg.oauthClientRegistration ? { clientRegistration: this.cfg.oauthClientRegistration } : {}),
      clientName: `omni (${this.serverNameHint()})`,
    });
    if (tok) {
      this.token = tok;
      return true;
    }
    return false;
  }

  close(): void {
    this.closed = true;
    this.notifyGen++; // 使通知循环退出
  }
}

// ── MCP 客户端（传输封装 + 高层能力方法）────────────────────

export class McpClient {
  private transport: McpTransport | null = null;
  private initResult: InitResult | null = null;
  private knownEvents = new Map<string, McpEventType>();
  private eventListVersion = 0;
  private requestHandler: ((method: string, params: Record<string, unknown>) => Promise<unknown>) | null = null;
  private notifyHandler: ((method: string, params: Record<string, unknown>) => void) | null = null;

  constructor(
    private cfg: McpServerConfig,
    private serverName: string
  ) {}

  get isHttp(): boolean {
    return !this.cfg.command && !!this.cfg.url;
  }

  /** 注册服务器→客户端请求处理器（elicitation/sampling）；须在 start() 前调用以声明能力 */
  setRequestHandler(handler: (method: string, params: Record<string, unknown>) => Promise<unknown>): void {
    this.requestHandler = handler;
    this.transport?.setRequestHandler?.(handler);
  }

  private dispatchNotification(method: string, params: Record<string, unknown>): void {
    if (method === 'notifications/events/list_changed') this.eventListVersion++;
    try {
      this.notifyHandler?.(method, params);
    } catch {
      /* 通知回调异常不影响读取 */
    }
  }

  private installNotifyBridge(): void {
    this.transport?.setNotifyHandler?.((method, params) => this.dispatchNotification(method, params));
  }

  /** 注册服务器通知处理器（stdio 通知与 HTTP GET 流统一入口） */
  setNotifyHandler(handler: (method: string, params: Record<string, unknown>) => void): void {
    this.notifyHandler = handler;
    this.installNotifyBridge();
  }

  /** events/list 刷新版本（收到 notifications/events/list_changed 时递增，供 poller 失效事件类型缓存） */
  getEventListVersion(): number {
    return this.eventListVersion;
  }

  /** 启动连接 + initialize 握手（CONNECT_TIMEOUT 预算——发现阶段不能拖垮进程启动） */
  async start(): Promise<void> {
    const transport = this.cfg.command
      ? new StdioTransport(this.cfg)
      : new HttpTransport(this.cfg);
    this.transport = transport;
    if (this.requestHandler) transport.setRequestHandler?.(this.requestHandler);
    this.installNotifyBridge();
    await transport.start();
    const res = (await transport.request('initialize', {
      protocolVersion: PROTOCOL_VERSION,
      capabilities: {
        resources: {},
        prompts: {},
        // MCP Events beta 扩展（SEP-3415，2026-07-28）：声明支持 events/list·events/poll 轮询
        extensions: { 'io.modelcontextprotocol/events': {} },
        // 反向请求能力（2026-07-28）：注册了处理器才声明 elicitation/sampling
        ...(this.requestHandler ? { elicitation: {}, sampling: {} } : {}),
      },
      clientInfo: { name: 'omni', version: '0.1.0' },
    }, CONNECT_TIMEOUT)) as InitResult | undefined;
    this.initResult = res ?? null;
    transport.notify('notifications/initialized', {});
    // HTTP 服务器通知流（第八节 P2）：GET SSE 长连接接收服务器主动推送
    // （resources 变更 / tools 列表变化等）；405 安静放弃（协议允许）。
    if (transport instanceof HttpTransport) {
      transport.subscribeNotifications((method, params) => {
        if (this.notifyHandler) {
          this.dispatchNotification(method, params);
          return;
        }
        if (method === 'notifications/events/list_changed') this.eventListVersion++;
        if (process.env.OMNI_DEBUG) {
          console.error(`[MCP:${this.serverName}] 通知 ${method} ${JSON.stringify(params).slice(0, 200)}`);
        }
      });
    }
  }

  /** 服务器是否声明 MCP Events 扩展（capabilities.extensions["io.modelcontextprotocol/events"]） */
  supportsEvents(): boolean {
    const ext = this.initResult?.capabilities?.extensions;
    return Boolean(ext && typeof ext === 'object' && 'io.modelcontextprotocol/events' in ext);
  }

  /** events/list：分页读取服务器事件类型（跳过无 name/delivery/schema 或非法 x-mcp-header 的畸形条目，最多 100 页） */
  async listEvents(): Promise<McpEventType[]> {
    const transport = this.transport;
    if (!transport) throw new Error('MCP 会话尚未启动');
    const events: McpEventType[] = [];
    const discovered = new Map<string, McpEventType>();
    let cursor: string | undefined;
    for (let page = 0; page < 100; page++) {
      const res = (await transport.request('events/list', cursor === undefined ? {} : { cursor }, REQUEST_TIMEOUT)) as {
        events?: unknown;
        nextCursor?: unknown;
      } | null;
      const list = Array.isArray(res?.events) ? res!.events : [];
      for (const raw of list) {
        if (!raw || typeof raw !== 'object') continue;
        const e = raw as Record<string, unknown>;
        if (typeof e.name !== 'string' || !e.name.trim()) continue;
        if (!Array.isArray(e.delivery) || !e.delivery.some((d) => typeof d === 'string')) continue;
        if (!e.inputSchema || typeof e.inputSchema !== 'object' || !e.payloadSchema || typeof e.payloadSchema !== 'object') continue;
        const headers = parseMcpEventHeaders(e.inputSchema);
        if (typeof headers === 'string') continue;
        const type: McpEventType = {
          name: e.name.trim(),
          ...(typeof e.title === 'string' ? { title: e.title } : {}),
          ...(typeof e.description === 'string' ? { description: e.description } : {}),
          delivery: e.delivery.filter((d): d is string => typeof d === 'string'),
          inputSchema: e.inputSchema as Record<string, unknown>,
          payloadSchema: e.payloadSchema as Record<string, unknown>,
          ...(headers.length > 0 ? { headers } : {}),
        };
        events.push(type);
        discovered.set(type.name, type);
      }
      cursor = typeof res?.nextCursor === 'string' && res.nextCursor ? res.nextCursor : undefined;
      if (cursor === undefined) break;
    }
    // 全部分页成功后才替换（移除服务器已下架的事件类型，保留 listVersion 计数）
    this.knownEvents = discovered;
    return events;
  }

  /** events 镜像头不匹配（-32020）后重新 events/list 并校验事件类型仍声明目标传输方式 */
  private async refreshEventListForRetry(name: string, mode: 'poll' | 'push'): Promise<void> {
    await this.listEvents();
    const known = this.knownEvents.get(name);
    if (!known || !known.delivery.includes(mode)) {
      throw new McpProtocolError(`MCP server 未提供 ${mode} 事件类型 ${name}`, -32023);
    }
  }

  private eventParamHeaders(name: string, args: Record<string, unknown> | undefined): Record<string, string> | undefined {
    const known = this.knownEvents.get(name);
    if (!known?.headers?.length) return undefined;
    const headers = buildMcpParamHeaders(known.headers, args ?? {});
    return Object.keys(headers).length > 0 ? headers : undefined;
  }

  private checkEventArgs(name: string, args: Record<string, unknown> | undefined): void {
    const known = this.knownEvents.get(name);
    if (known && !validateMcpSchema(known.inputSchema ?? {}, args ?? {})) {
      throw new Error(`MCP 事件 ${name} 的 arguments 不符合 inputSchema`);
    }
  }

  /** events/poll：按游标拉取事件（cursor 可为 null = 初始；返回 next cursor 供下次续拉；过滤不符合 payloadSchema 的事件） */
  async pollEvents(input: { name: string; args?: Record<string, unknown>; cursor?: string | null; maxAgeMs?: number }): Promise<McpEventPollResult> {
    const transport = this.transport;
    if (!transport) throw new Error('MCP 会话尚未启动');
    this.checkEventArgs(input.name, input.args);
    const replayWindow = typeof input.cursor === 'string' ? (input.maxAgeMs ?? 60 * 60 * 1000) : undefined;
    const doPoll = (): Promise<Record<string, unknown> | null> => transport.request('events/poll', {
      name: input.name,
      ...(input.args && Object.keys(input.args).length > 0 ? { arguments: input.args } : {}),
      ...(typeof input.cursor === 'string' ? { cursor: input.cursor } : {}),
      ...(replayWindow !== undefined ? { maxAgeMs: replayWindow } : {}),
    }, REQUEST_TIMEOUT, this.eventParamHeaders(input.name, input.args)) as Promise<Record<string, unknown> | null>;
    let res: Record<string, unknown> | null;
    try {
      res = await doPoll();
    } catch (err) {
      if (err instanceof McpProtocolError && err.code === MCP_HEADER_MISMATCH) {
        // 服务器更新了事件类型 schema：重新 events/list 拿新镜像头后重试一次
        await this.refreshEventListForRetry(input.name, 'poll');
        this.checkEventArgs(input.name, input.args);
        res = await doPoll();
      } else {
        throw err;
      }
    }
    const known = this.knownEvents.get(input.name);
    const rawEvents = Array.isArray(res?.events) ? res!.events : [];
    const events: McpEventMessage[] = [];
    for (const raw of rawEvents) {
      if (!raw || typeof raw !== 'object') continue;
      const e = raw as Record<string, unknown>;
      if (typeof e.eventId !== 'string' || typeof e.name !== 'string') continue;
      const data = e.data && typeof e.data === 'object' && !Array.isArray(e.data) ? (e.data as Record<string, unknown>) : {};
      if (known && e.name === known.name && !validateMcpSchema(known.payloadSchema ?? {}, data)) continue;
      events.push({
        eventId: e.eventId,
        name: e.name,
        timestamp: typeof e.timestamp === 'string' ? e.timestamp : new Date().toISOString(),
        data,
        ...(typeof e.cursor === 'string' || e.cursor === null ? { cursor: e.cursor as string | null } : {}),
      });
    }
    return {
      events,
      cursor: typeof res?.cursor === 'string' ? res!.cursor as string : null,
      truncated: res?.truncated === true,
      hasMore: res?.hasMore === true,
      nextPollMs: typeof res?.nextPollMs === 'number' && Number.isFinite(res.nextPollMs) ? Math.max(0, res.nextPollMs as number) : 3000,
    };
  }

  /** events/stream：push 长连接（active·event·heartbeat·error·terminated）+ 心跳看门狗（3 个心跳周期无消息 → error 重连）+ 镜像头不匹配重试 */
  openEventStream(
    input: { name: string; args?: Record<string, unknown>; cursor?: string | null; maxAgeMs?: number },
    handlers: {
      onEvent(ev: McpEventMessage): void;
      onCursor?(cursor: string | null): void;
      onActive?(info: { cursor: string | null; truncated: boolean; heartbeatMs?: number }): void;
      onError?(message: string): void;
    }
  ): { abort(): void; done: Promise<'ended' | 'aborted' | 'error'> } {
    const transport = this.transport;
    if (!transport?.openSubscription) {
      return { abort() {}, done: Promise.resolve('error') };
    }
    try {
      this.checkEventArgs(input.name, input.args);
    } catch (err) {
      handlers.onError?.(err instanceof Error ? err.message : String(err));
      return { abort() {}, done: Promise.resolve('error') };
    }
    let aborted = false;
    let timedOut = false;
    let terminated = false;
    let heartbeatMs = 30_000;
    let lastHeard = Date.now();
    let currentSub: McpSubscription | null = null;
    let watchdog: ReturnType<typeof setInterval> | null = null;
    const touch = (): void => { lastHeard = Date.now(); };
    const checkSilence = (): void => {
      if (aborted || timedOut) return;
      // 3 个心跳周期（未收到 active 前默认 30s 心跳 → 90s 静默）无任何消息视为断流
      if (Date.now() - lastHeard > Math.max(50, heartbeatMs * 3)) {
        timedOut = true;
        handlers.onError?.(`MCP 事件流心跳超时（${heartbeatMs * 3}ms 无消息）`);
        currentSub?.abort();
      }
    };
    watchdog = setInterval(checkSilence, 50);
    watchdog.unref?.();
    const clearWatchdog = (): void => { if (watchdog) { clearInterval(watchdog); watchdog = null; } };

    const startSubscription = (): McpSubscription => {
      const known = this.knownEvents.get(input.name);
      const extraHeaders = this.eventParamHeaders(input.name, input.args);
      const params = {
        name: input.name,
        ...(input.args && Object.keys(input.args).length > 0 ? { arguments: input.args } : {}),
        ...(typeof input.cursor === 'string' ? { cursor: input.cursor, maxAgeMs: input.maxAgeMs ?? 60 * 60 * 1000 } : {}),
      };
      return transport.openSubscription!(
        'events/stream',
        params,
        {
          onNotification: (method, notificationParams) => {
            touch();
            if (method === 'notifications/events/active') {
              const hb = typeof notificationParams.heartbeatMs === 'number' && Number.isFinite(notificationParams.heartbeatMs) && notificationParams.heartbeatMs > 0
                ? notificationParams.heartbeatMs
                : undefined;
              if (hb !== undefined) heartbeatMs = hb;
              const activeCursor = typeof notificationParams.cursor === 'string' || notificationParams.cursor === null
                ? notificationParams.cursor as string | null
                : null;
              if (typeof notificationParams.cursor === 'string' || notificationParams.cursor === null) handlers.onCursor?.(activeCursor);
              handlers.onActive?.({
                cursor: activeCursor,
                truncated: notificationParams.truncated === true,
                ...(hb !== undefined ? { heartbeatMs: hb } : {}),
              });
              return;
            }
            if (method === 'notifications/events/heartbeat') {
              if (typeof notificationParams.cursor === 'string' || notificationParams.cursor === null) handlers.onCursor?.(notificationParams.cursor as string | null);
              return;
            }
            if (method === 'notifications/events/error' || method === 'notifications/events/terminated') {
              const err = notificationParams.error && typeof notificationParams.error === 'object' ? notificationParams.error as Record<string, unknown> : undefined;
              handlers.onError?.(String(err?.message ?? method));
              if (method === 'notifications/events/terminated') {
                terminated = true;
                currentSub?.abort();
              }
              return;
            }
            if (method !== 'notifications/events/event') return;
            if (typeof notificationParams.eventId !== 'string' || typeof notificationParams.name !== 'string') return;
            const data = notificationParams.data && typeof notificationParams.data === 'object' && !Array.isArray(notificationParams.data) ? notificationParams.data as Record<string, unknown> : {};
            if (known && notificationParams.name === known.name && !validateMcpSchema(known.payloadSchema ?? {}, data)) return;
            if (typeof notificationParams.cursor === 'string' || notificationParams.cursor === null) handlers.onCursor?.(notificationParams.cursor as string | null);
            handlers.onEvent({
              eventId: notificationParams.eventId,
              name: notificationParams.name,
              timestamp: typeof notificationParams.timestamp === 'string' ? notificationParams.timestamp : new Date().toISOString(),
              data,
              ...(typeof notificationParams.cursor === 'string' || notificationParams.cursor === null ? { cursor: notificationParams.cursor as string | null } : {}),
            });
          },
        },
        extraHeaders
      );
    };

    const run = async (): Promise<'ended' | 'aborted' | 'error'> => {
      let retried = false;
      for (;;) {
        const sub = startSubscription();
        currentSub = sub;
        try {
          await sub.done;
          if (terminated) return 'error';
          return aborted ? 'aborted' : timedOut ? 'error' : 'ended';
        } catch (err) {
          if (aborted) return 'aborted';
          if (!retried && err instanceof McpProtocolError && err.code === MCP_HEADER_MISMATCH) {
            retried = true;
            try {
              await this.refreshEventListForRetry(input.name, 'push');
              this.checkEventArgs(input.name, input.args);
              continue;
            } catch (refreshErr) {
              handlers.onError?.(refreshErr instanceof Error ? refreshErr.message : String(refreshErr));
              return 'error';
            }
          }
          if (terminated) return 'error';
          if (timedOut) return 'error';
          const code = err instanceof McpProtocolError ? err.code : undefined;
          if (code !== undefined && MCP_EVENT_STREAM_REJECTED.has(code)) {
            handlers.onError?.(err instanceof Error ? err.message : String(err));
            return 'error';
          }
          handlers.onError?.(err instanceof Error ? err.message : String(err));
          return 'error';
        }
      }
    };

    return {
      abort: () => {
        aborted = true;
        clearWatchdog();
        currentSub?.abort();
      },
      done: run().finally(clearWatchdog),
    };
  }

  /** OAuth 登录（仅 HTTP 传输） */
  async login(): Promise<boolean> {
    if (this.transport instanceof HttpTransport) {
      return this.transport.login();
    }
    return false;
  }

  /** server instructions（initialize 响应；注入系统提示用） */
  get instructions(): string | null {
    if (this.initResult?.instructions && typeof this.initResult.instructions === 'string') {
      return this.initResult.instructions.slice(0, 2048);
    }
    return null;
  }

  /** 服务器是否声明了某能力 */
  hasCapability(cap: 'tools' | 'resources' | 'prompts'): boolean {
    return !!(this.initResult?.capabilities && cap in this.initResult.capabilities);
  }

  private request(method: string, params: Record<string, unknown>): Promise<unknown> {
    if (!this.transport) return Promise.reject(new Error('MCP 客户端未启动'));
    return this.transport.request(method, params);
  }

  /** 工具列表（分页发现 + enabledTools/disabledTools 白黑名单） */
  async listTools(): Promise<McpToolDef[]> {
    const all: McpToolDef[] = [];
    let cursor: string | undefined;
    do {
      const res = (await this.request('tools/list', cursor ? { cursor } : {})) as
        | { tools?: McpToolDef[]; nextCursor?: string }
        | undefined;
      all.push(...(res?.tools ?? []));
      cursor = typeof res?.nextCursor === 'string' && res.nextCursor ? res.nextCursor : undefined;
      if (all.length > 2000) break; // 防御：异常服务器无限分页
    } while (cursor);
    const enabled = this.cfg.enabledTools;
    const disabled = this.cfg.disabledTools;
    return all.filter((t) => {
      if (enabled && enabled.length > 0 && !enabled.includes(t.name)) return false;
      if (disabled && disabled.includes(t.name)) return false;
      return true;
    });
  }

  /** 资源列表（分页发现） */
  async listResources(): Promise<McpResource[]> {
    try {
      const all: McpResource[] = [];
      let cursor: string | undefined;
      do {
        const res = (await this.request('resources/list', cursor ? { cursor } : {})) as
          | { resources?: McpResource[]; nextCursor?: string }
          | undefined;
        all.push(...(res?.resources ?? []));
        cursor = typeof res?.nextCursor === 'string' && res.nextCursor ? res.nextCursor : undefined;
        if (all.length > 2000) break;
      } while (cursor);
      return all;
    } catch (err) {
      // 服务器不支持/失败 → 空（不阻塞发现流程）
      if (process.env.OMNI_DEBUG) console.error(`[MCP:${this.serverName}] resources/list: ${err instanceof Error ? err.message : err}`);
      return [];
    }
  }

  /** 读取资源内容 */
  async readResource(uri: string): Promise<{ uri: string; mimeType?: string; text?: string } | null> {
    const res = (await this.request('resources/read', { uri })) as
      | { contents?: { uri?: string; mimeType?: string; text?: string; blob?: string }[] }
      | undefined;
    const first = res?.contents?.[0];
    if (!first) return null;
    let text = first.text ?? '';
    if (!text && first.blob) {
      // base64 blob → 文本（尽力解码）
      try {
        text = Buffer.from(first.blob, 'base64').toString('utf8');
      } catch {
        text = `(二进制资源 ${first.uri}，base64 ${first.blob.length} 字符)`;
      }
    }
    return { uri: first.uri ?? uri, mimeType: first.mimeType, text };
  }

  /** 提示词模板列表（分页发现） */
  async listPrompts(): Promise<McpPromptDef[]> {
    try {
      const all: McpPromptDef[] = [];
      let cursor: string | undefined;
      do {
        const res = (await this.request('prompts/list', cursor ? { cursor } : {})) as
          | { prompts?: McpPromptDef[]; nextCursor?: string }
          | undefined;
        all.push(...(res?.prompts ?? []));
        cursor = typeof res?.nextCursor === 'string' && res.nextCursor ? res.nextCursor : undefined;
        if (all.length > 2000) break;
      } while (cursor);
      return all;
    } catch (err) {
      if (process.env.OMNI_DEBUG) console.error(`[MCP:${this.serverName}] prompts/list: ${err instanceof Error ? err.message : err}`);
      return [];
    }
  }

  /** 获取提示词模板内容（messages 数组） */
  async getPrompt(name: string, args?: Record<string, unknown>): Promise<{ description?: string; messages: { role: string; text: string }[] } | null> {
    const res = (await this.request('prompts/get', { name, arguments: args })) as
      | {
          description?: string;
          messages?: { role?: string; content?: { type?: string; text?: string } | string }[];
        }
      | undefined;
    const msgs = (res?.messages ?? []).map((m) => {
      const content = typeof m.content === 'string' ? m.content : m.content?.text ?? '';
      return { role: m.role ?? 'user', text: content };
    });
    return { description: res?.description, messages: msgs };
  }

  /** 调用工具（execute 闭包用） */
  async callTool(name: string, args: Record<string, unknown>): Promise<{ text: string; isError: boolean }> {
    const res = (await this.request('tools/call', { name, arguments: args })) as
      | { content?: { type?: string; text?: string }[]; isError?: boolean }
      | undefined;
    const parts: string[] = [];
    for (const c of res?.content ?? []) {
      if (c?.type === 'text' && typeof c.text === 'string') parts.push(c.text);
    }
    return { text: parts.join('\n') || '(MCP 工具无文本输出)', isError: !!res?.isError };
  }

  /** 该 server 的默认审批模式 */
  get approvalMode(): ToolApprovalMode {
    return this.cfg.defaultToolsApprovalMode ?? 'auto';
  }

  close(): void {
    this.transport?.close();
    this.transport = null;
  }
}

// ── 服务器句柄（发现结果：工具 + 资源 + 提示词 + instructions）──

/** MCP Events（SEP-3415 beta 扩展，2026-07-28）：事件类型与轮询结果（只取 Omni automations 消费字段） */
export interface McpEventType {
  name: string;
  title?: string;
  description?: string;
  delivery: string[];
  inputSchema?: Record<string, unknown>;
  payloadSchema?: Record<string, unknown>;
  /** x-mcp-header 镜像参数（Mcp-Param-* 请求头） */
  headers?: McpEventHeaderParam[];
}
export interface McpEventMessage {
  eventId: string;
  name: string;
  timestamp: string;
  data: Record<string, unknown>;
  cursor?: string | null;
}
export interface McpEventPollResult {
  events: McpEventMessage[];
  cursor: string | null;
  truncated: boolean;
  hasMore: boolean;
  nextPollMs: number;
}
export interface McpServerEvents {
  /** events/list（分页读取，跳过畸形条目） */
  list(): Promise<McpEventType[]>;
  /** events/poll（poll delivery；只返回该事件类型的消息；maxAgeMs 重放窗口，缺省 cursor 字符串时 1h） */
  poll(input: { name: string; args?: Record<string, unknown>; cursor?: string | null; maxAgeMs?: number }): Promise<McpEventPollResult>;
  /** events/stream（push delivery；通知路由到 onEvent/onCursor，done 在完成/中止/心跳超时/出错时结算） */
  stream(
    input: { name: string; args?: Record<string, unknown>; cursor?: string | null; maxAgeMs?: number },
    handlers: {
      onEvent(ev: McpEventMessage): void;
      onCursor?(cursor: string | null): void;
      onActive?(info: { cursor: string | null; truncated: boolean; heartbeatMs?: number }): void;
      onError?(message: string): void;
    }
  ): { abort(): void; done: Promise<'ended' | 'aborted' | 'error'> };
  /** 事件类型版本（notifications/events/list_changed 递增，供缓存失效） */
  listVersion?(): number;
}

export interface McpServerHandle {
  name: string;
  client: McpClient;
  /** 已过滤 + 审批模式烘焙的 Tool（名称带 server 前缀） */
  tools: Tool[];
  resources: McpResource[];
  prompts: McpPromptDef[];
  instructions: string | null;
  /** 服务器声明 io.modelcontextprotocol/events 扩展时可用（Web/TUI/daemon automations 轮询） */
  events?: McpServerEvents;
}

// 存活 MCP 客户端：模块级跟踪（进程退出统一 kill；/mcp 重连时 close 旧进程）
const activeClients: McpClient[] = [];
let exitHandlerRegistered = false;

/** 关闭全部 MCP 客户端（/mcp 重连前调用；进程退出由模块级 handler 统一处理） */
export function closeMcpClients(): void {
  for (const c of activeClients.splice(0)) c.close();
}

/**
 * code action MCP 工具桥（显式白名单）：仅当前已发现的 McpServerHandle.tools（已应用 enabled/disabled 过滤）
 * 可被 code action 以 tools.<server>_<tool>(args) 调用；未发现时返回错误文本，不抛异常（与内置工具错误口径一致）。
 */
export function createMcpCodeToolInvoker(
  getHandles: () => McpServerHandle[],
  opts: {
    /** 无人值守 Safety 闸门（policy 权限分级 + per-tool approvalMode + 审计；拒绝返回 已拦截：…） */
    gate?: (tool: Tool, args: Record<string, unknown>) => Promise<{ allow: boolean; reason?: string }> | { allow: boolean; reason?: string };
  } = {}
): (name: string, args: Record<string, unknown>) => Promise<string> {
  return async (name: string, args: Record<string, unknown>, gateOverride?: (tool: Tool, args: Record<string, unknown>) => Promise<{ allow: boolean; reason?: string }> | { allow: boolean; reason?: string }): Promise<string> => {
    const gate = gateOverride ?? opts.gate;
    for (const handle of getHandles()) {
      const tool = handle.tools.find((t) => t.name === name);
      if (!tool) continue;
      if (typeof tool.execute !== 'function') return `错误：MCP 工具不可执行：${name}`;
      if (gate) {
        let verdict: { allow: boolean; reason?: string };
        try {
          verdict = await gate(tool, args ?? {});
        } catch (err) {
          return `已拦截：审批闸门异常（${err instanceof Error ? err.message : String(err)}）`;
        }
        if (!verdict.allow) return `已拦截：${verdict.reason ?? '权限拒绝'}`;
      }
      try {
        const out = await tool.execute(args ?? {});
        return typeof out === 'string' ? out : String(out ?? '');
      } catch (err) {
        return `错误：${err instanceof Error ? err.message : String(err)}`;
      }
    }
    return `错误：MCP 工具不可用：${name}`;
  };
}

/** 当前已发现 MCP 工具名列表（创建/更新 automation code action 时的显式允许白名单） */
export function listMcpCodeToolNames(handles: readonly McpServerHandle[]): string[] {
  return handles.flatMap((h) => h.tools.map((t) => t.name));
}

/** 工具名 server 前缀（demo_ping 风格：server 名净化 + 下划线 + 工具名） */
export function mcpToolName(serverName: string, toolName: string): string {
  const prefix = serverName.replace(/[^a-z0-9_]/gi, '_').toLowerCase();
  return `${prefix}_${toolName}`;
}

/**
 * 服务器反向请求处理器（2026-07-28，MCP elicitation/sampling）：
 * 由入口 attachRuntime 注入（复用 UI 提问/审批与当前模型）。
 */
export interface McpServerRequestHandlers {
  /** elicitation/create：向用户提问（返回 { action, content? }） */
  elicit?: (serverName: string, params: Record<string, unknown>) => Promise<Record<string, unknown>>;
  /** sampling/createMessage：用当前模型完成一次采样（返回 CreateMessageResult） */
  sample?: (serverName: string, params: Record<string, unknown>) => Promise<Record<string, unknown>>;
  /** 服务器通知（resources 变更等；可选，用于日志/刷新） */
  onNotify?: (serverName: string, method: string, params: Record<string, unknown>) => void;
}

/**
 * 从配置发现 MCP 服务器（完整句柄：工具 + 资源 + 提示词 + instructions）：
 * 逐 server 握手 → instructions/capabilities → tools|resources|prompts 列表 →
 * 包装成 Tool（名称加 server 前缀，审批模式烘焙）。失败只警告并跳过（fail-open）。
 * handlers：服务器反向请求（elicitation/sampling）处理器，须在 start() 前注册以声明能力。
 */
export async function discoverMcpServers(
  servers?: Record<string, McpServerConfig>,
  handlers?: McpServerRequestHandlers
): Promise<McpServerHandle[]> {
  const entries = Object.entries(servers ?? {});
  if (entries.length === 0) return [];
  // 并行发现：单个 server 失败/慢只影响自己（≤CONNECT_TIMEOUT），不再串行累加
  // 拖垮整个进程启动（Windows 上 npx 类命令必失败，串行两个 preset = 60s > 壳层超时）
  const settled = await Promise.all(entries.map(async ([name, cfg]): Promise<McpServerHandle | null> => {
    try {
      const client = new McpClient(cfg, name);
      if (handlers?.elicit || handlers?.sample || handlers?.onNotify) {
        client.setRequestHandler(async (method, params) => {
          if (method === 'elicitation/create' && handlers.elicit) return handlers.elicit(name, params);
          if (method === 'sampling/createMessage' && handlers.sample) return handlers.sample(name, params);
          throw new Error(`不支持的服务端请求：${method}`);
        });
        if (handlers.onNotify) client.setNotifyHandler((method, params) => handlers.onNotify!(name, method, params));
      }
      await client.start();
      const events: McpServerEvents | undefined = client.supportsEvents()
        ? {
            list: () => client.listEvents(),
            poll: (input) => client.pollEvents(input),
            stream: (input, handlers) => client.openEventStream(input, handlers),
            listVersion: () => client.getEventListVersion(),
          }
        : undefined;
      const defs = await client.listTools();
      const tools: Tool[] = defs.map((def) => {
        const toolName = mcpToolName(name, def.name);
        // 1.0 P1-5 tool annotations 消费：readOnlyHint → 标记只读 + 审批 auto
        //（safe 档位天然放行只读；writes 档位也不再误询问纯读工具）
        const readOnly = (def as McpToolDef & { annotations?: { readOnlyHint?: boolean } }).annotations?.readOnlyHint === true;
        return {
          name: toolName,
          description: `[MCP:${name}] ${def.description ?? ''}（外部工具，经 MCP 服务器 ${name} 执行；同样受权限/审批管控）${readOnly ? '（server 声明只读）' : ''}`,
          parameters: (def.inputSchema ?? { type: 'object', properties: {} }) as Record<string, unknown>,
          approvalMode: readOnly ? 'auto' : client.approvalMode,
          readOnly,
          execute: async (args) => {
            const r = await client.callTool(def.name, args);
            return (r.isError ? '错误：' : '') + r.text;
          },
        };
      });
      // 资源/提示词：尽力获取（失败返回空，不阻塞）
      const resources = await client.listResources();
      const prompts = await client.listPrompts();
      return {
        name,
        client,
        tools,
        resources,
        prompts,
        instructions: client.instructions,
        ...(events ? { events } : {}),
      };
    } catch (err) {
      const msg = `MCP 服务器「${name}」启动失败：${err instanceof Error ? err.message : err}（已跳过该服务器）`;
      console.error(`⚠️ ${msg}`);
      pushWarning('mcp', msg);
      return null;
    }
  }));
  const out = settled.filter((h): h is McpServerHandle => h !== null);
  const clients = out.map((h) => h.client);
  activeClients.push(...clients);
  if (clients.length > 0 && !exitHandlerRegistered) {
    exitHandlerRegistered = true;
    // 进程退出时 kill MCP 子进程（CLI 生命周期内常驻；模块级只注册一次，重连不叠加）
    process.on('exit', closeMcpClients);
  }
  return out;
}

/** 兼容旧 API：只返回工具列表（handles 的 tools 扁平合并） */
export async function discoverMcpTools(
  servers?: Record<string, McpServerConfig>
): Promise<Tool[]> {
  const handles = await discoverMcpServers(servers);
  return buildMcpTools(handles);
}

/**
 * 组装服务器反向请求处理器（2026-07-28 elicitation/sampling）：
 *  - elicitation/create → ask_user UI 逐字段提问（enum 给选项、其余自定义输入）；
 *    用户取消 → {action:'cancel'}；无 UI（非交互）→ {action:'decline'}（不阻塞服务器）。
 *  - sampling/createMessage → 用当前模型完成一次无工具补全（maxTokens 封顶 2048）。
 * attachRuntime 与 Web /mcp 重连共用一份实现。
 */
export function createMcpHandlers(opts: {
  client: { chat: { completions: { create: (p: any, o?: any) => Promise<any> } } };
  model: string;
  askUser?: import('./ask.js').AskUserFn;
  /**
   * 实时取值器（长会话 /model 切换后 sampling 继续沿用旧端点是实锤 stale——
   * 传了 getters 则每次 sampling 现取 client/model；直值仅作回退）。
   */
  getClient?: () => { chat: { completions: { create: (p: any, o?: any) => Promise<any> } } };
  getModel?: () => string;
  /** 服务器通知透传（MCP notifications/* → automations event trigger） */
  onNotify?: (serverName: string, method: string, params: Record<string, unknown>) => void;
}): McpServerRequestHandlers {
  return {
    elicit: async (serverName, params) => {
      const message = typeof params.message === 'string' ? params.message : 'MCP 服务器请求输入';
      const schema = (params.requestedSchema ?? {}) as {
        properties?: Record<string, { type?: string; title?: string; description?: string; enum?: unknown[] }>;
      };
      const props = schema.properties ?? {};
      const names = Object.keys(props);
      if (!opts.askUser) return { action: 'decline' };
      if (names.length === 0) {
        const r = await opts.askUser(`[MCP:${serverName}] ${message}`, ['接受', '拒绝'], false);
        if (!r) return { action: 'cancel' };
        return r.choice === '拒绝' ? { action: 'decline' } : { action: 'accept', content: {} };
      }
      const content: Record<string, unknown> = {};
      for (const name of names) {
        const prop = props[name] ?? {};
        const options = Array.isArray(prop.enum) ? prop.enum.map((v) => String(v)) : [];
        const q = `[MCP:${serverName}] ${message}\n字段：${prop.title ?? name}${prop.description ? `（${prop.description}）` : ''}`;
        const r = await opts.askUser(q, options, false);
        if (!r) return { action: 'cancel' };
        content[name] = options.length > 0 ? r.choice : (r.choices[0] ?? '');
      }
      return { action: 'accept', content };
    },
    sample: async (_serverName, params) => {
      const rawMsgs = Array.isArray(params.messages) ? (params.messages as Record<string, unknown>[]) : [];
      const msgs: { role: 'user' | 'assistant'; content: string }[] = [];
      for (const m of rawMsgs) {
        const c = m.content;
        const text = typeof c === 'string' ? c : c && typeof c === 'object' && (c as { type?: string }).type === 'text' ? String((c as { text?: unknown }).text ?? '') : '';
        if (!text) continue;
        msgs.push({ role: m.role === 'assistant' ? 'assistant' : 'user', content: text });
      }
      if (msgs.length === 0) throw new Error('sampling 请求没有可用文本消息');
      const maxTokens = typeof params.maxTokens === 'number' ? Math.max(1, Math.min(2048, Math.floor(params.maxTokens))) : 512;
      const liveClient = opts.getClient?.() ?? opts.client;
      const liveModel = opts.getModel?.() ?? opts.model;
      const resp = await liveClient.chat.completions.create(
        { model: liveModel, messages: msgs, max_tokens: maxTokens, stream: false },
        { signal: AbortSignal.timeout(60_000) }
      );
      const text = typeof resp?.choices?.[0]?.message?.content === 'string' ? resp.choices[0].message.content : '';
      const stopReason = resp?.choices?.[0]?.finish_reason === 'length' ? 'maxTokens' : 'endTurn';
      return { model: liveModel, role: 'assistant', content: { type: 'text', text }, stopReason };
    },
    ...(opts.onNotify ? { onNotify: opts.onNotify } : {}),
  };
}

/**
 * 组装 MCP 工具链：server 工具 + Resources/Prompts 辅助工具（仅当 server 实际声明时注册）。
 * attachRuntime 与 /mcp reconnect/add 共用——保证工具链一致。
 */
export function buildMcpTools(handles: McpServerHandle[]): Tool[] {
  return handles.flatMap((h) => {
    const tools = [...h.tools];
    if (h.resources.length > 0) {
      const list = h.resources.slice(0, 20).map((r) => `${r.uri}（${r.name}）`).join('、');
      tools.push({
        name: mcpToolName(h.name, 'read_resource'),
        description:
          `[MCP:${h.name}] 读取该 MCP 服务器的外部资源（data/file 等）内容进上下文。` +
          `可用资源：${list}${h.resources.length > 20 ? ` 等 ${h.resources.length} 个` : ''}`,
        parameters: {
          type: 'object',
          properties: {
            uri: { type: 'string', description: `资源 URI（上述可用资源之一）` },
          },
          required: ['uri'],
        },
        approvalMode: h.client.approvalMode,
        readOnly: true,
        execute: async (args) => {
          try {
            const r = await h.client.readResource(String(args.uri ?? ''));
            if (!r) return `资源「${args.uri}」不存在或不可读`;
            return `### ${r.uri}${r.mimeType ? `（${r.mimeType}）` : ''}\n${r.text ?? ''}`;
          } catch (err) {
            return `资源「${args.uri}」读取失败：${err instanceof Error ? err.message : err}`;
          }
        },
      });
    }
    if (h.prompts.length > 0) {
      const names = h.prompts.map((p) => p.name).join('、');
      tools.push({
        name: mcpToolName(h.name, 'get_prompt'),
        description: `[MCP:${h.name}] 获取该 MCP 服务器的可复用提示词模板（返回 messages 消息序列，可按需应用）。可用模板：${names}`,
        parameters: {
          type: 'object',
          properties: {
            name: { type: 'string', description: '提示词模板名（上述可用模板之一）' },
            args: { type: 'object', description: '模板参数（模板有 arguments 时填写）' },
          },
          required: ['name'],
        },
        approvalMode: h.client.approvalMode,
        readOnly: true,
        execute: async (args) => {
          try {
            const p = await h.client.getPrompt(String(args.name ?? ''), (args.args as Record<string, unknown> | undefined) ?? {});
            if (!p) return `提示词模板「${args.name}」不存在`;
            const body = p.messages.map((m) => `${m.role}: ${m.text}`).join('\n');
            return `### 提示词模板 ${args.name}${p.description ? `（${p.description}）` : ''}\n${body}`;
          } catch (err) {
            return `提示词模板「${args.name}」获取失败：${err instanceof Error ? err.message : err}`;
          }
        },
      });
    }
    return tools;
  });
}

/** MCP server instructions → system 消息内容（多条按 server 名顺序叠放；无 instructions 返回 null） */
export function mcpInstructionsMessage(handles: McpServerHandle[]): string | null {
  const instructions = handles.filter((h) => h.instructions);
  if (instructions.length === 0) return null;
  return instructions
    .map((h) => `[MCP server instructions：${h.name}]\n${h.instructions}`)
    .join('\n\n');
}

// ── MCP Registry 一键安装（1.0 P1-5）────────────────────────────

export interface McpInstallResult {
  ok: boolean;
  message: string;
  /** 解析出的服务器配置（ok 时携带；调用方负责持久化 + 重连） */
  config?: McpServerConfig;
}

interface RegistryServer {
  name?: string;
  description?: string;
  remotes?: { url?: string; headers?: Record<string, string> }[];
  packages?: { registry_type?: string; identifier?: string; environment_variables?: Record<string, string> }[];
}

/**
 * 从官方 MCP Registry 检索并解析安装配置（best-effort，离线/结构变化时明确报错）：
 * · 远端 server（remotes[0].url）→ HTTP 传输配置；
 * · npm 包（packages[].registry_type=npm）→ `npx -y <pkg>` stdio 配置。
 */
export async function installFromRegistry(id: string): Promise<McpInstallResult> {
  const base = process.env.OMNI_MCP_REGISTRY || 'https://registry.modelcontextprotocol.io';
  const url = `${base}/v0/servers?search=${encodeURIComponent(id)}&version=latest`;
  let data: { servers?: { server?: RegistryServer }[] };
  try {
    const res = await fetch(url, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(10_000) });
    if (!res.ok) return { ok: false, message: `MCP Registry 查询失败：HTTP ${res.status}` };
    data = (await res.json()) as typeof data;
  } catch (err) {
    return { ok: false, message: `MCP Registry 不可达（${err instanceof Error ? err.message : err}）——可手动编辑 mcpServers 配置。` };
  }
  const servers = data.servers ?? [];
  if (servers.length === 0) return { ok: false, message: `Registry 中没有匹配「${id}」的服务器。` };
  const first = servers.find((s) => s.server?.name === id)?.server ?? servers[0]!.server;
  if (!first?.name) return { ok: false, message: `Registry 返回数据无法解析「${id}」。` };
  const remote = first.remotes?.find((r) => r.url);
  if (remote?.url) {
    return {
      ok: true,
      message: `已从 Registry 解析远端服务器 ${first.name}${first.description ? `（${first.description.slice(0, 80)}）` : ''}`,
      config: { url: remote.url, ...(remote.headers ? { headers: remote.headers as Record<string, string> } : {}) },
    };
  }
  const pkg = first.packages?.find((p) => p.registry_type === 'npm' && p.identifier);
  if (pkg?.identifier) {
    return {
      ok: true,
      message: `已从 Registry 解析 npm 包 ${pkg.identifier}${first.description ? `（${first.description.slice(0, 80)}）` : ''}`,
      config: { command: 'npx', args: ['-y', pkg.identifier] },
    };
  }
  return { ok: false, message: `「${id}」没有可自动安装的传输（无 remotes/npm 包）——请按其文档手动配置。` };
}
