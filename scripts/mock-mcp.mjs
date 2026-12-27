/**
 * mock MCP 服务器（stdio JSON-RPC）：验证 Omni 的 MCP 客户端链路。
 *
 * 协议：newline-delimited JSON-RPC 2.0（与 src/tools/mcp.ts 客户端对应）。
 * 提供：
 *   · ping —— 返回 `mcp-pong`（验证 tools/call 文本回传）
 *   · add  —— 返回两数之和（验证参数透传）
 *   · resources/list —— 返回 mock 资源
 *   · resources/read —— 返回 mock 资源内容
 *   · prompts/list —— 返回 mock 提示词模板
 *   · prompts/get —— 返回 mock 提示词内容
 *   · initialize 返回 instructions（"模拟 MCP 服务器约束"）
 *   · serverInfo —— 返回服务器信息（验证 instructions 能力）
 *
 * 用法（配合 Omni 配置）：
 *   "mcpServers": { "demo": { "command": "node", "args": ["scripts/mock-mcp.mjs"] } }
 */
import readline from 'node:readline';

const rl = readline.createInterface({ input: process.stdin });
let mismatchPollPending = true;
let mismatchPushPending = true;

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + '\n');
}

const TOOLS = [
  {
    name: 'ping',
    description: '返回 pong，用于验证 MCP 链路',
    inputSchema: { type: 'object', properties: {}, required: [] },
  },
  {
    name: 'add',
    description: '返回两个数字之和',
    inputSchema: {
      type: 'object',
      properties: { a: { type: 'number' }, b: { type: 'number' } },
      required: ['a', 'b'],
    },
  },
  {
    name: 'serverInfo',
    description: '返回服务器信息（名称、版本、能力）',
    inputSchema: { type: 'object', properties: {}, required: [] },
  },
];

const RESOURCES = [
  {
    uri: 'mock://config/settings',
    name: 'mock 配置',
    description: '演示配置文件内容',
    mimeType: 'text/plain',
  },
  {
    uri: 'mock://data/readme',
    name: 'mock 说明',
    description: '演示文档内容',
    mimeType: 'text/markdown',
  },
];

const PROMPTS = [
  {
    name: 'mock-review',
    description: '代码审查提示词模板',
    arguments: [
      { name: 'language', description: '编程语言', required: true },
    ],
  },
  {
    name: 'mock-summarize',
    description: '摘要提示词模板（无参数）',
    arguments: [],
  },
];

rl.on('line', (line) => {
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }
  if (!msg || typeof msg !== 'object') return;

  if (msg.id == null) return; // 通知：忽略（initialized）

  if (msg.method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: msg.params?.protocolVersion ?? '2024-11-05',
        capabilities: {
          tools: {},
          resources: { listChanged: false },
          prompts: {},
          extensions: { 'io.modelcontextprotocol/events': { listChanged: false } },
        },
        serverInfo: { name: 'mock-mcp', version: '0.1.0' },
        instructions: 'mock MCP 服务器约束：所有文件操作须经该服务器、不可直接修改系统文件。',
      },
    });
    return;
  }
  if (msg.method === 'events/list') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        events: [
          { name: 'job.polled', description: 'mock 轮询事件', delivery: ['poll'], inputSchema: { type: 'object' }, payloadSchema: { type: 'object', required: ['status'], properties: { status: { type: 'string' }, count: { type: 'integer' } } } },
          { name: 'job.push', description: 'mock 推送事件', delivery: ['push'], inputSchema: { type: 'object' }, payloadSchema: { type: 'object', required: ['status'], properties: { status: { type: 'string' } } } },
          { name: 'job.header', description: 'mock header 镜像事件', delivery: ['poll'], inputSchema: { type: 'object', properties: { topic: { type: 'string', 'x-mcp-header': 'X-Mcp-Topic' } }, required: ['topic'] }, payloadSchema: { type: 'object' } },
          { name: 'job.silent', description: 'mock 静默事件流（心跳看门狗测试）', delivery: ['push'], inputSchema: { type: 'object' }, payloadSchema: { type: 'object' } },
          { name: 'job.heartbeat', description: 'mock 心跳续订流（持续 heartbeat 刷新看门狗）', delivery: ['push'], inputSchema: { type: 'object' }, payloadSchema: { type: 'object' } },
          { name: 'job.replay', description: 'mock truncated/hasMore 分批回放', delivery: ['poll'], inputSchema: { type: 'object' }, payloadSchema: { type: 'object' } },
          { name: 'job.mismatch', description: 'mock poll 镜像头不匹配（首次 -32020，重列后重试成功）', delivery: ['poll'], inputSchema: { type: 'object', properties: { topic: { type: 'string', 'x-mcp-header': 'X-Mcp-Topic' } } }, payloadSchema: { type: 'object' } },
          { name: 'job.mismatchpush', description: 'mock stream 镜像头不匹配（首次 -32020，重列后重试成功）', delivery: ['push'], inputSchema: { type: 'object' }, payloadSchema: { type: 'object' } },
        ],
      },
    });
    return;
  }
  if (msg.method === 'events/poll') {
    const cursor = msg.params?.cursor;
    const name = msg.params?.name || 'job.polled';
    if (name === 'job.mismatch') {
      if (mismatchPollPending) {
        mismatchPollPending = false;
        send({ jsonrpc: '2.0', id: msg.id, error: { code: -32020, message: 'MCP 镜像头与最新 schema 不匹配' } });
        return;
      }
      const second = cursor !== 'mm-c1';
      send({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          events: second ? [{ eventId: 'mcp-mm-evt-1', name, timestamp: new Date().toISOString(), data: { status: 'retried' } }] : [],
          cursor: 'mm-c1',
          truncated: false,
          hasMore: false,
          nextPollMs: 3000,
        },
      });
      return;
    }
    if (name === 'job.replay') {
      const second = cursor === 'replay-c1';
      send({
        jsonrpc: '2.0',
        id: msg.id,
        result: second
          ? { events: [{ eventId: 'replay-evt-2', name, timestamp: new Date().toISOString(), data: { seq: 2 } }], cursor: 'replay-c2', truncated: false, hasMore: false, nextPollMs: 3000 }
          : { events: [{ eventId: 'replay-evt-1', name, timestamp: new Date().toISOString(), data: { seq: 1 } }], cursor: 'replay-c1', truncated: true, hasMore: true, nextPollMs: 3000 },
      });
      return;
    }
    const first = cursor !== 'mock-cursor-1';
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        events: first
          ? [{ eventId: 'mcp-poll-evt-1', name, timestamp: new Date().toISOString(), data: { status: 'done', count: 1 } }]
          : [],
        cursor: 'mock-cursor-1',
        truncated: false,
        hasMore: false,
        nextPollMs: 3000,
      },
    });
    return;
  }
  if (msg.method === 'events/stream') {
    const id = msg.id;
    const meta = { 'io.modelcontextprotocol/subscriptionId': id };
    const params = msg.params ?? {};
    const cursor = typeof params.cursor === 'string' ? params.cursor : null;
    if (params.name === 'job.mismatchpush') {
      if (mismatchPushPending) {
        mismatchPushPending = false;
        send({ jsonrpc: '2.0', id, error: { code: -32020, message: 'MCP 镜像头与最新 schema 不匹配' } });
        return;
      }
      send({ jsonrpc: '2.0', method: 'notifications/events/active', params: { cursor, truncated: false, heartbeatMs: 30000, _meta: meta } });
      send({
        jsonrpc: '2.0',
        method: 'notifications/events/event',
        params: { eventId: 'mcp-mmpush-evt-1', name: 'job.mismatchpush', timestamp: new Date().toISOString(), data: { status: 'retried' }, cursor: 'mmp-c1', _meta: meta },
      });
      send({ jsonrpc: '2.0', id, result: { resultType: 'complete' } });
      return;
    }
    if (params.name === 'job.silent') {
      // 只发 active（短心跳 50ms），不发 event/heartbeat/result：等待客户端看门狗超时中止
      send({ jsonrpc: '2.0', method: 'notifications/events/active', params: { cursor, truncated: false, heartbeatMs: 50, _meta: meta } });
      return;
    }
    if (params.name === 'job.heartbeat') {
      // active(heartbeatMs=50) + 每 25ms 一次 heartbeat（持续刷新看门狗）→ event → result
      send({ jsonrpc: '2.0', method: 'notifications/events/active', params: { cursor, truncated: false, heartbeatMs: 50, _meta: meta } });
      let count = 0;
      const timer = setInterval(() => {
        count++;
        send({ jsonrpc: '2.0', method: 'notifications/events/heartbeat', params: { cursor: 'hb-' + count, _meta: meta } });
        if (count >= 4) {
          clearInterval(timer);
          send({
            jsonrpc: '2.0',
            method: 'notifications/events/event',
            params: { eventId: 'mcp-hb-evt-1', name: 'job.heartbeat', timestamp: new Date().toISOString(), data: { status: 'alive' }, cursor: 'hb-done', _meta: meta },
          });
          send({ jsonrpc: '2.0', id, result: { resultType: 'complete' } });
        }
      }, 25);
      return;
    }
    send({ jsonrpc: '2.0', method: 'notifications/events/active', params: { cursor, truncated: false, heartbeatMs: 30000, _meta: meta } });
    if (cursor !== 'c1') {
      send({
        jsonrpc: '2.0',
        method: 'notifications/events/event',
        params: { eventId: 'mcp-push-evt-1', name: params.name || 'job.push', timestamp: new Date().toISOString(), data: { status: 'pushed' }, cursor: 'c1', _meta: meta },
      });
    }
    send({ jsonrpc: '2.0', id, result: { resultType: 'complete' } });
    return;
  }
  if (msg.method === 'tools/list') {
    send({ jsonrpc: '2.0', id: msg.id, result: { tools: TOOLS } });
    return;
  }
  if (msg.method === 'tools/call') {
    const { name, arguments: args } = msg.params ?? {};
    let text;
    let isError = false;
    if (name === 'ping') text = 'mcp-pong';
    else if (name === 'add') text = String(Number(args?.a ?? 0) + Number(args?.b ?? 0));
    else if (name === 'serverInfo') text = 'mock-mcp v0.1.0 · 2 工具 · 2 资源 · 2 提示词';
    else {
      text = `未知工具 ${name}`;
      isError = true;
    }
    send({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text }], isError } });
    if (name === 'ping') {
      // 通知流（Automations event trigger 自动订阅验证）：工具调用后推送 MCP notifications/message
      send({
        jsonrpc: '2.0',
        method: 'notifications/message',
        params: {
          level: 'info',
          logger: 'mock-mcp',
          data: { eventId: 'mcp-evt-ping-1', timestamp: 1798300000000, text: 'pong-event' },
        },
      });
    }
    return;
  }
  if (msg.method === 'resources/list') {
    send({ jsonrpc: '2.0', id: msg.id, result: { resources: RESOURCES } });
    return;
  }
  if (msg.method === 'resources/read') {
    const uri = msg.params?.uri ?? '';
    const resource = RESOURCES.find((r) => r.uri === uri);
    if (resource) {
      const text = uri === 'mock://config/settings'
        ? '{\n  "theme": "dark",\n  "language": "zh",\n  "maxSteps": 50\n}'
        : '# Mock MCP 服务器\n\n这是一个演示用的 MCP 服务器。\n\n## 功能\n\n- 工具：ping、add\n- 资源：2 个\n- 提示词模板：2 个';
      send({ jsonrpc: '2.0', id: msg.id, result: { contents: [{ uri, mimeType: resource.mimeType, text }] } });
    } else {
      send({ jsonrpc: '2.0', id: msg.id, error: { code: -32602, message: `资源不存在：${uri}` } });
    }
    return;
  }
  if (msg.method === 'prompts/list') {
    send({ jsonrpc: '2.0', id: msg.id, result: { prompts: PROMPTS } });
    return;
  }
  if (msg.method === 'prompts/get') {
    const name = msg.params?.name ?? '';
    if (name === 'mock-review') {
      send({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          description: '代码审查提示词',
          messages: [
            { role: 'system', content: { type: 'text', text: '请审查以下代码，指出问题与改进建议。' } },
            { role: 'user', content: { type: 'text', text: '语言：${language}\n\n```\n（代码内容）\n```' } },
          ],
        },
      });
    } else if (name === 'mock-summarize') {
      send({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          description: '摘要提示词',
          messages: [
            { role: 'system', content: { type: 'text', text: '请把以下内容压缩成 200 字以内的摘要。' } },
          ],
        },
      });
    } else {
      send({ jsonrpc: '2.0', id: msg.id, error: { code: -32602, message: `提示词不存在：${name}` } });
    }
    return;
  }
  // 未知方法
  send({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: `方法不存在：${msg.method}` } });
});