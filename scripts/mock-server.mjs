/**
 * 本地 mock OpenAI API 服务器。
 *
 * 用途：没有真实 API Key 也能端到端验证 Agent 循环——
 * 第一轮返回一个 run_command 工具调用，模型执行工具后，
 * 第二轮（历史中已有 role=tool 消息）返回最终回答。
 *
 * 用法：npm run mock（默认端口 8787，可用 PORT 环境变量覆盖）
 */
import http from 'node:http';

const PORT = Number(process.env.PORT ?? 8787);
// MOCK_STREAM=1 时逐字分块 + 延迟发送（模拟真实模型几百次流式重绘，用于高重绘压力测试）
const STREAM_MODE = process.env.MOCK_STREAM === '1';
// MOCK_WRITE=1 时第一轮改发 write_file 调用（/undo 撤销 e2e 验证：写入 undo-test.txt）
const MOCK_WRITE = process.env.MOCK_WRITE === '1';
// MOCK_DANGEROUS=1 时第一轮发危险命令 run_command（full 直通 / safe 审批 e2e 验证）
const MOCK_DANGEROUS = process.env.MOCK_DANGEROUS === '1';
// MOCK_ASK=1 时第一轮发 ask_user 调用（用户提问面板 e2e 验证：选项/自定义/取消）
const MOCK_ASK = process.env.MOCK_ASK === '1';
// MOCK_MULTIREAD=1 时第一轮**并行发 3 个 read_file 调用**（TUI 多读合并展示 e2e 验证：
// `→ Read 3 files` 一张卡、点击展开逐条 ⤷）
const MOCK_MULTIREAD = process.env.MOCK_MULTIREAD === '1';
// MOCK_SUBAGENT=1 时第一轮发 delegate 调用（子代理委托 e2e 验证：嵌套/进度事件/结果回传）
const MOCK_SUBAGENT = process.env.MOCK_SUBAGENT === '1';
// 运行时可变副本（POST /__mock/config 切换；默认跟随环境变量）
let curWrite = MOCK_WRITE;
let curDangerous = MOCK_DANGEROUS;
let curAsk = MOCK_ASK;
let curAskMulti = process.env.MOCK_ASK_MULTI === '1';
let curMultiread = MOCK_MULTIREAD;
let curSubagent = MOCK_SUBAGENT;
// curStatus500：所有 chat 请求返回 500（复现「对话中 500 错误是否停止」）
let curStatus500 = process.env.MOCK_500 === '1';
// curInterleave：单次响应内 reasoning → content → reasoning → content 交错
//（模拟部分 LLM 一次回答里多个 thinking 段落穿插正文，验证多 thinking 块展示）
let curInterleave = process.env.MOCK_INTERLEAVE === '1';
// curThreeStep：三步推理（每步 reasoning + 工具/回答），验证多 thinking 块展示
let curThreeStep = process.env.MOCK_THREE_STEP === '1';
// curSlow：第一轮工具调用 chunk 前延迟 2s（web 服务取消运行 e2e 用——让 run 停在流中可被 abort）
let curSlow = process.env.MOCK_SLOW_TOOL === '1';
// curEchoUser：不调用工具，直接把最后一条 user 文本作为最终回答回显（自定义命令 prompt 展开 e2e）
let curEchoUser = false;
// curCwdProbe：工具调用 read_file cwd-marker.txt，第二轮回显工具结果与命中的 REPO-MEMORY 标记（多会话 cwd 绑定 e2e）
let curCwdProbe = false;
// curFailModel：指定模型名的 chat 请求返回 503（retry-after-ms:1 加速 SDK 重试），用于 fallback 端点回退 e2e
let curFailModel = '';
// curAnthropicDelegate：anthropic 端点切到 delegate/subagent 协议场景（主代理 tool_use delegate → 子代理 anthropic → 主代理收 tool_result）
let curAnthropicDelegate = false;
// curMcpPing：第一轮调用 MCP mock 工具 mockmcp_ping（触发 MCP 通知 → automation event 自动订阅）
let curMcpPing = false;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// 思考内容可配置：MOCK_REASONING=long 时输出一长段无换行文本（模拟 grok 等模型把
// reasoning 一次性塞进一个 delta、且不带换行的真实场景，用于验证流式显示）
const LONG_REASONING = '我需要仔细分析这个任务的要求和当前环境。首先确认用户想要什么，然后规划出最合理的执行步骤，确保每一步都有明确的验证方式。这个思考过程可能很长而且没有换行，正好用来验证终端上的流式输出是否逐字显示。';
const REASONING_1 = process.env.MOCK_REASONING === 'long' ? LONG_REASONING : '我需要分析这个任务。\n看起来应该先验证一下运行环境。';
// MOCK_MARKDOWN=1 时最终回答包含 Markdown（加粗/表格/代码块/列表/任务清单/标题），用于验证 TUI 行式渲染
const MARKDOWN_BASE =
  process.env.MOCK_MARKDOWN === '1'
    ? '任务完成 ✅ **mock 端到端验证通过**。\n\n## 验证点\n- 工具调用成功\n- 流式输出正常\n\n| 项目 | 状态 | 说明 |\n| --- | :---: | --- |\n| 工具调用 | ✅ | 执行成功 |\n| 流式输出 | ✅ | 逐字渲染 |\n| ~~废弃项~~ | ❌ | 已移除 |\n\n- [x] 已完成事项\n- [ ] 待办事项\n\n示例代码：\n```js\nconst result = await runCommand("echo mock-ok");\nconsole.log(result);\n```\n\n文件改动示例（diff 围栏）：\n```diff\n@@ -1,2 +1,3 @@\n const greeting = "hello";\n-old line\n+new line\n+another line\n```\n\n行内代码 `mock-ok` 与 **加粗** 均应正确渲染。'
    : '任务完成 ✅ mock 端到端验证通过。';
// MOCK_LONGLINE=1 时追加一长段无换行的散文（验证长消息自动折行而非截断）
const LONG_LINE =
  process.env.MOCK_LONGLINE === '1'
    ? '\n\n这是一段特意构造的非常长的无换行文本，用来验证终端里的消息在超过屏幕宽度时会自动折行而不是被截断，长度一路延伸下去直到超过一行所能容纳的列数，从而确认每一段内容都完整可见。LONGLINE-END。'
    : '';
const MARKDOWN_ANSWER = MARKDOWN_BASE + LONG_LINE;
// MOCK_JSON=1 时最终回答改为单个 JSON 对象（headless `omni exec --output-schema` e2e：
// schema 通过 → exit 0；json/stream-json 输出里 result 字段即为该 JSON 文本）
const MOCK_JSON = process.env.MOCK_JSON === '1';
const JSON_ANSWER = '{"verdict":"safe","summary":"任务完成 ✅ mock 端到端验证通过。"}';
const FINAL_ANSWER = MOCK_JSON ? JSON_ANSWER : MARKDOWN_ANSWER;

// DeepSeek Anthropic 兼容扩展模式（/anthropic/v1/messages）mock：
// 完整吐出 chat-demo 协议的思考 / server_tool_use + 结果块 / 引用 / 正文 / 用量 / 标题，
// 并记录最近一次请求体供 probe 校验（模型切换 / 服务端工具声明 / read_link 历史回传）。
let lastAnthropicRequest = null;
let anthropicRequestCount = 0;
const anthropicRequests = [];

function flattenToolResults(messages) {
  const out = [];
  for (const m of Array.isArray(messages) ? messages : []) {
    if (!m || !Array.isArray(m.content)) continue;
    for (const b of m.content) {
      if (b && b.type === 'tool_result') {
        const c = typeof b.content === 'string' ? b.content : Array.isArray(b.content) ? b.content.map((x) => (x && typeof x.text === 'string' ? x.text : '')).join('\n') : '';
        out.push(String(c || ''));
      }
    }
  }
  return out;
}

function anthropicSimpleEvents(text, stopReason = 'end_turn') {
  const half = Math.max(1, Math.ceil(text.length / 2));
  return [
    { type: 'message_start', message: { id: 'mock-simple-msg', model: lastAnthropicRequest?.model || 'deepseek-v4-pro', usage: { input_tokens: 10, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 0 } } },
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: text.slice(0, half) } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: text.slice(half) } },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: stopReason, stop_sequence: null }, usage: { input_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 5 } },
    { type: 'message_stop' },
  ];
}

function sendAnthropicSse(res, event) {
  res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
}

function handleAnthropicMessages(req, res) {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    try {
      lastAnthropicRequest = JSON.parse(body || '{}');
    } catch {
      lastAnthropicRequest = {};
    }
    anthropicRequestCount++;
    if (lastAnthropicRequest && typeof lastAnthropicRequest === 'object') {
      anthropicRequests.push({
        system: lastAnthropicRequest.system,
        model: lastAnthropicRequest.model,
        messages: lastAnthropicRequest.messages,
        tools: Array.isArray(lastAnthropicRequest.tools) ? lastAnthropicRequest.tools.map((t) => t.name || t.type) : [],
      });
      if (anthropicRequests.length > 20) anthropicRequests.splice(0, anthropicRequests.length - 20);
    }
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache',
      connection: 'keep-alive',
    });
    if (curAnthropicDelegate) {
      const reqMessages = Array.isArray(lastAnthropicRequest?.messages) ? lastAnthropicRequest.messages : [];
      const toolResults = flattenToolResults(reqMessages);
      if (toolResults.length > 0) {
        for (const ev of anthropicSimpleEvents('MAIN-DELEGATE-DONE:' + toolResults[0].slice(0, 80))) sendAnthropicSse(res, ev);
      } else if (JSON.stringify(reqMessages).includes('你是 Omni 的子代理')) {
        for (const ev of anthropicSimpleEvents('SUBAGENT-ANTHROPIC-OK')) sendAnthropicSse(res, ev);
      } else {
        const events = [
          { type: 'message_start', message: { id: 'mock-delegate-main', model: lastAnthropicRequest?.model || 'deepseek-v4-pro', usage: { input_tokens: 12, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 0 } } },
          { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'toolu_del_1', name: 'delegate', input: {} } },
          { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"task":"通过 anthropic 子代理核对协议"}' } },
          { type: 'content_block_stop', index: 0 },
          { type: 'message_delta', delta: { stop_reason: 'tool_use', stop_sequence: null }, usage: { input_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 7 } },
          { type: 'message_stop' },
        ];
        for (const ev of events) sendAnthropicSse(res, ev);
      }
      res.write('data: [DONE]\n\n');
      res.end();
      return;
    }
    const searchUseId = 'srvtoolu_s_1_0123456789abcdef0123456789abcdef';
    const deepUseId = 'srvtoolu_ds_2_0123456789abcdef0123456789abcdef';
    const imageUseId = 'srvtoolu_is_3_0123456789abcdef0123456789abcdef';
    const openUseId = 'srvtoolu_o_4_0123456789abcdef0123456789abcdef';
    const findUseId = 'srvtoolu_f_5_0123456789abcdef0123456789abcdef';
    const readUseId = 'srvtoolu_rl_6_0123456789abcdef0123456789abcdef';
    const events = [
      {
        type: 'message_start',
        message: { id: 'mock-msg-uuid', model: lastAnthropicRequest?.model || 'deepseek-v4-pro', usage: { input_tokens: 120, cache_creation_input_tokens: 0, cache_read_input_tokens: 20, output_tokens: 0 } },
      },
      { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '', signature: '' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: '先查资料再回答。' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'mock-think-sig' } },
      { type: 'content_block_stop', index: 0 },
      { type: 'content_block_start', index: 1, content_block: { type: 'server_tool_use', id: searchUseId, name: 'deepseek_web_search', input: { action: 'search', queries: ['omni deepseek', 'server_tool_use'] }, kind: 'search', caller: { type: 'direct' } } },
      {
        type: 'content_block_start', index: 2,
        content_block: {
          type: 'web_search_tool_result', tool_use_id: searchUseId, kind: 'search',
          content: [
            { type: 'web_search_result', title: 'Omni 文档', url: 'https://omni.example/docs', snippet: 'Omni Agent 工程文档与对齐记录', site_icon: null, site_name: 'omni.example', encrypted_content: 'enc1', page_age: '2026-02-01T00:00:00Z' },
            { type: 'web_search_result', title: 'DeepSeek 扩展模式', url: 'https://deepseek.example/anthropic', snippet: '服务端搜索与阅读链接协议说明', site_icon: null, site_name: 'deepseek.example', encrypted_content: 'enc2', page_age: '2026-01-15T00:00:00Z' },
          ],
        },
      },
      { type: 'content_block_start', index: 3, content_block: { type: 'server_tool_use', id: deepUseId, name: 'deepseek_web_search', input: { action: 'search', queries: ['omni alignment 2026'] }, kind: 'deep_search', caller: { type: 'direct' } } },
      {
        type: 'content_block_start', index: 4,
        content_block: {
          type: 'web_search_tool_result', tool_use_id: deepUseId, kind: 'deep_search',
          content: [{ type: 'web_search_result', title: 'Deep Search 汇总', url: 'https://omni.example/deep', snippet: '深度搜索汇总结果', site_icon: null, site_name: 'omni.example', encrypted_content: 'enc3', page_age: '2026-03-01T00:00:00Z' }],
        },
      },
      { type: 'content_block_start', index: 5, content_block: { type: 'server_tool_use', id: imageUseId, name: 'deepseek_web_search', input: { action: 'search', queries: [] }, kind: 'image_search', caller: { type: 'direct' } } },
      {
        type: 'content_block_start', index: 6,
        content_block: {
          type: 'web_search_tool_result', tool_use_id: imageUseId, kind: 'image_search',
          content: [{ type: 'web_search_result', title: '图片结果', url: 'https://images.example/cat', snippet: '小猫图片', image_url: 'https://images.example/cat.png', site_icon: null, site_name: 'images.example', encrypted_content: 'enc4', page_age: null }],
        },
      },
      { type: 'content_block_start', index: 7, content_block: { type: 'server_tool_use', id: openUseId, name: 'deepseek_web_search', input: { action: 'open_page', url: 'https://omni.example/docs' }, kind: 'search', caller: { type: 'direct' } } },
      {
        type: 'content_block_start', index: 8,
        content_block: {
          type: 'web_fetch_tool_result', tool_use_id: openUseId, kind: 'deep_search',
          content: { type: 'web_fetch_result', url: 'https://omni.example/docs', published_at: '2026-02-01T00:00:00Z', content: { type: 'document', title: 'Omni 文档', source: { type: 'text', media_type: 'text/plain', data: '文档正文第一行' } } },
        },
      },
      { type: 'content_block_start', index: 9, content_block: { type: 'server_tool_use', id: findUseId, name: 'deepseek_web_search', input: { action: 'find_in_page', url: 'https://omni.example/docs', pattern: 'Omni' }, kind: 'search', caller: { type: 'direct' } } },
      {
        type: 'content_block_start', index: 10,
        content_block: {
          type: 'web_fetch_tool_result', tool_use_id: findUseId, kind: 'deep_search',
          content: { type: 'web_fetch_result', url: 'https://omni.example/docs', published_at: '2026-02-01T00:00:00Z', content: { type: 'document', title: 'Omni 文档', source: { type: 'text', media_type: 'text/plain', data: '文档正文第一行' } } },
        },
      },
      { type: 'content_block_start', index: 11, content_block: { type: 'server_tool_use', id: readUseId, name: 'deepseek_read_url', input: { action: 'read_link', url: 'https://omni.example/read' }, kind: 'read_link', caller: { type: 'direct' } } },
      {
        type: 'content_block_start', index: 12,
        content_block: {
          type: 'web_fetch_tool_result', tool_use_id: readUseId, kind: 'read_link', signature: 'mock-read-sig',
          content: { type: 'web_fetch_result', url: 'https://omni.example/read', published_at: '2026-02-02', content: { type: 'document', title: '阅读页', source: { type: 'text', media_type: 'text/plain', data: '阅读正文' } } },
        },
      },
      { type: 'content_block_start', index: 13, content_block: { type: 'text', text: '' } },
      { type: 'content_block_delta', index: 13, delta: { type: 'text_delta', text: '已完成搜索' } },
      { type: 'content_block_delta', index: 13, delta: { type: 'text_delta', text: '与阅读。' } },
      { type: 'content_block_delta', index: 13, delta: { type: 'citations_delta', citation: { type: 'web_search_result_location', url: 'https://omni.example/docs', title: 'Omni 文档', cited_text: '已完成搜索与阅读。', encrypted_index: '' } } },
      { type: 'content_block_delta', index: 13, delta: { type: 'citations_delta', citation: { type: 'web_search_result_location', url: 'https://cite-only.example/page', title: '引用新页', cited_text: '已完成搜索与阅读。', encrypted_index: '' } } },
      { type: 'content_block_stop', index: 13 },
      {
        type: 'message_delta',
        delta: { stop_reason: 'end_turn', stop_sequence: null, title: 'DeepSeek 服务端工具测试' },
        usage: { input_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 42, server_tool_use: { web_search_requests: 3, tool_search: 0 } },
      },
      { type: 'message_stop' },
    ];
    for (const ev of events) sendAnthropicSse(res, ev);
    res.write('data: [DONE]\n\n');
    res.end();
  });
}

const server = http.createServer((req, res) => {
  // 运行时调整 mock 行为（e2e 探针用）：POST /__mock/config { write|dangerous|ask|multiread|subagent: bool }
  // 让同一个 mock 进程可以连续跑多个场景（默认行为 / 审批 / 提问），无需重启
  if (req.method === 'POST' && req.url?.endsWith('/__mock/config')) {
    let cb = '';
    req.on('data', (c) => (cb += c));
    req.on('end', () => {
      try {
        const cfg = JSON.parse(cb || '{}');
        if (typeof cfg.write === 'boolean') curWrite = cfg.write;
        if (typeof cfg.dangerous === 'boolean') curDangerous = cfg.dangerous;
        if (typeof cfg.ask === 'boolean') curAsk = cfg.ask;
        if (typeof cfg.askMulti === 'boolean') curAskMulti = cfg.askMulti;
        if (typeof cfg.multiread === 'boolean') curMultiread = cfg.multiread;
        if (typeof cfg.subagent === 'boolean') curSubagent = cfg.subagent;
        if (typeof cfg.slow === 'boolean') curSlow = cfg.slow;
        if (typeof cfg.echoUser === 'boolean') curEchoUser = cfg.echoUser;
        if (typeof cfg.cwdProbe === 'boolean') curCwdProbe = cfg.cwdProbe;
        if (typeof cfg.failModel === 'string') curFailModel = cfg.failModel;
        else if (cfg.failModel === false) curFailModel = '';
        if (typeof cfg.anthropicDelegate === 'boolean') curAnthropicDelegate = cfg.anthropicDelegate;
        if (typeof cfg.mcpPing === 'boolean') curMcpPing = cfg.mcpPing;
        if (typeof cfg.status500 === 'boolean') curStatus500 = cfg.status500;
        if (typeof cfg.interleave === 'boolean') curInterleave = cfg.interleave;
        if (typeof cfg.threeStep === 'boolean') curThreeStep = cfg.threeStep;
      } catch {
        /* ignore malformed config */
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
    return;
  }

  // DeepSeek Anthropic 兼容接口（protocol=anthropic 模型端点）：统一返回扩展模式 SSE
  if (req.method === 'POST' && (req.url?.endsWith('/anthropic/v1/messages') ?? false)) {
    handleAnthropicMessages(req, res);
    return;
  }
  if (req.method === 'GET' && req.url?.endsWith('/__mock/last-anthropic')) {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ count: anthropicRequestCount, request: lastAnthropicRequest, requests: anthropicRequests }));
    return;
  }
  // 兼容 baseURL 带 /v1 与不带 /v1 两种情况
  const isChat = req.url?.endsWith('/chat/completions') ?? false;
  // GET {baseURL}/models（providers「获取模型列表」e2e：OpenAI 兼容模型发现）
  if (req.method === 'GET' && req.url?.endsWith('/models')) {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        object: 'list',
        data: [
          { id: 'glm-4-flash', object: 'model' },
          { id: 'glm-4-plus', object: 'model' },
          { id: 'deepseek-chat', object: 'model' },
        ],
      })
    );
    return;
  }
  if (req.method !== 'POST' || !isChat) {
    res.writeHead(404).end();
    return;
  }
  // MOCK_500=1 / /__mock/config {status500:true}：chat 请求直接返回 500（复现错误处理）
  if (curStatus500) {
    res.writeHead(500, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'mock 500 测试（server_error）', type: 'server_error' } }));
    return;
  }

  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', async () => {
    const parsed = JSON.parse(body);
    const messages = parsed.messages ?? [];
    // 请求里的模型名（/model 切换 e2e：非默认 mock 时在回答里带 [模型 X] 标记）
    const modelName = typeof parsed.model === 'string' ? parsed.model : 'mock';
    // fallback 端点测试：指定模型名的 chat 请求持续 503；retry-after-ms:1 让 SDK 重试瞬时结束
    if (curFailModel && modelName === curFailModel) {
      res.writeHead(503, { 'content-type': 'application/json', 'retry-after-ms': '1' });
      res.end(JSON.stringify({ error: { message: 'mock primary endpoint unavailable', type: 'server_error' } }));
      return;
    }
    const wantUsage = parsed.stream_options?.include_usage === true;
    // 上下文管理：长对话摘要压缩是独立请求（system 提示词以「把以下 Agent 对话压缩」开头）
    const wantSummary =
      typeof messages[0]?.content === 'string' && messages[0].content.startsWith('把以下 Agent 对话压缩成要点摘要');
    // 会话标题生成是独立轻量请求：max_tokens 很小（≤60）→ 返回固定标题
    const wantTitle = parsed.max_tokens != null && parsed.max_tokens <= 60;
    // /init 生成 AGENTS.md 是独立请求（system 提示词以「你是项目文档工程师」开头）
    const wantInit =
      typeof messages[0]?.content === 'string' && messages[0].content.startsWith('你是项目文档工程师');
    // /init --global 生成全局记忆（system 提示词以「你是用户偏好整理员」开头）
    const wantInitGlobal =
      typeof messages[0]?.content === 'string' && messages[0].content.startsWith('你是用户偏好整理员');
    // 会话结束自动写入全局记忆（system 提示词以「你是记忆整理员」开头）
    const wantMemoryExtract =
      typeof messages[0]?.content === 'string' && messages[0].content.startsWith('你是记忆整理员');
    // 项目级会话自动写入（system 提示词以「你是项目记忆整理员」开头）
    const wantProjectMemoryExtract =
      typeof messages[0]?.content === 'string' && messages[0].content.startsWith('你是项目记忆整理员');
    // /review 代码审查（system 提示词以「你是资深代码审查员」开头）
    const wantReview =
      typeof messages[0]?.content === 'string' && messages[0].content.startsWith('你是资深代码审查员');
    // /btw 旁问（system 提示词以「你是 omni 的旁问助手」开头）
    const wantBtw =
      typeof messages[0]?.content === 'string' && messages[0].content.startsWith('你是 omni 的旁问助手');
    const last = messages[messages.length - 1];
    const hasToolResult = last?.role === 'tool';
    // 子代理请求识别：首条用户消息以子代理提示词开头（runSubagent 的 messages[0] 是 user 角色
    // ——系统提示拼在 prompt 里）——MOCK_SUBAGENT 的 delegate 只发给主代理，子代理内部
    // 走普通 run_command 流程（否则每层 mock 都返回 delegate → 无限嵌套）
    const isSubagentReq =
      typeof messages[0]?.content === 'string' &&
      messages[0].content.startsWith('你是 Omni 的子代理，负责独立完成一项被委托的子任务');
    // 第一轮的工具调用：默认 run_command；MOCK_WRITE=1 时改发 write_file（/undo e2e）；
    // MOCK_DANGEROUS=1 时发危险命令（full 直通 / safe 审批 e2e）。
    // 注意用 JSON.stringify 生成 arguments——单引号字符串里的 \n 是真实换行，会让 JSON 非法
    const firstToolCall = curMcpPing
      ? { name: 'mockmcp_ping', arguments: '{}' }
      : curWrite
      ? { name: 'write_file', arguments: JSON.stringify({ path: 'undo-test.txt', content: 'mock-write-content\n' }) }
      : curCwdProbe
        ? { name: 'read_file', arguments: JSON.stringify({ path: 'cwd-marker.txt' }) }
        : curDangerous
        ? { name: 'run_command', arguments: '{"command":"git push origin main"}' }
        : curAskMulti
          ? {
              name: 'ask_user',
              arguments: JSON.stringify({
                questions: [
                  {
                    question: '选择执行环境',
                    header: '环境',
                    options: [
                      { label: '本地', description: '在本机执行' },
                      { label: '远程', description: '在远端执行' },
                    ],
                    multiple: false,
                  },
                  {
                    question: '选择启用的检查',
                    header: '检查',
                    options: [{ label: '测试' }, { label: '类型检查' }, { label: 'Lint' }],
                    multiple: true,
                  },
                ],
              }),
            }
          : curAsk
          ? {
              name: 'ask_user',
              arguments: JSON.stringify({ question: '接下来怎么做？', options: ['继续执行', '先总结', '换个方案'] }),
            }
          : curSubagent && !isSubagentReq
            ? { name: 'delegate', arguments: JSON.stringify({ task: '检查项目根目录并总结发现', agent: '' }) }
            : { name: 'run_command', arguments: '{"command":"echo mock-ok"}' };
    // 第一轮的完整 tool_calls 数组：MOCK_MULTIREAD=1 时并行 3 个 read_file（其余单调用）
    const firstToolCalls = curMultiread
      ? [
          { index: 0, id: 'call_mock_0', type: 'function', function: { name: 'read_file', arguments: JSON.stringify({ path: 'AGENTS.md' }) } },
          { index: 1, id: 'call_mock_1', type: 'function', function: { name: 'read_file', arguments: JSON.stringify({ path: 'README.md' }) } },
          { index: 2, id: 'call_mock_2', type: 'function', function: { name: 'read_file', arguments: JSON.stringify({ path: 'package.json' }) } },
        ]
      : [{ index: 0, id: 'call_mock', type: 'function', function: firstToolCall }];
    // 计划模式（/plan）：loop 按 planMode 过滤后请求的 tools 里没有 run_command →
    // 直接返回一份「实施计划」回答（不发起工具调用），验证只读工具链 e2e
    const planMode =
      Array.isArray(parsed.tools) &&
      !parsed.tools.some((t) => t.function?.name === 'run_command');

    // omni 始终以流式请求，这里统一返回 SSE
    res.writeHead(200, { 'content-type': 'text/event-stream' });

    const sendChunk = (obj) => res.write(`data: ${JSON.stringify(obj)}\n\n`);

    // stream_options.include_usage 时末 chunk 携带 usage（TUI footer 展示 token 用量）
    // cached = 缓存命中 token（OpenAI 系 prompt_tokens_details.cached_tokens）：首轮 0、次轮起 90
    //（第二轮 prompt 相同 → 网关命中缓存；命中率 = cached/prompt 的验证数据源）
    const cacheHit = hasToolResult ? 90 : 0;
    const usageChunk = (id) => ({
      id,
      object: 'chat.completion.chunk',
      created: Date.now(),
      model: 'mock',
      choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
      ...(wantUsage
        ? {
            usage: {
              prompt_tokens: 123,
              completion_tokens: 45,
              total_tokens: 168,
              prompt_tokens_details: { cached_tokens: cacheHit },
            },
          }
        : {}),
    });

    if (wantSummary) {
      // 摘要压缩请求：返回固定摘要（长对话压缩 e2e 验证）
      sendChunk({
        id: 'mock-summary',
        object: 'chat.completion.chunk',
        created: Date.now(),
        model: 'mock',
        choices: [{ index: 0, delta: { role: 'assistant', content: '（摘要）用户要求验证 mock 端到端链路，已执行命令并确认结果正常。' }, finish_reason: null }],
      });
      sendChunk(usageChunk('mock-summary-done'));
      res.write('data: [DONE]\n\n');
      res.end();
      return;
    }

    if (wantTitle) {
      // 标题请求：直接返回固定标题（首轮对话后 TUI 顶部显示「— mock 端到端验证 —」）
      sendChunk({
        id: 'mock-title',
        object: 'chat.completion.chunk',
        created: Date.now(),
        model: 'mock',
        choices: [{ index: 0, delta: { role: 'assistant', content: 'mock 端到端验证' }, finish_reason: null }],
      });
      sendChunk(usageChunk('mock-title-done'));
      res.write('data: [DONE]\n\n');
      res.end();
      return;
    }

    if (wantInitGlobal) {
      // /init --global 请求：返回固定全局记忆（全局记忆 e2e 验证）
      sendChunk({
        id: 'mock-init-global',
        object: 'chat.completion.chunk',
        created: Date.now(),
        model: 'mock',
        choices: [
          {
            index: 0,
            delta: {
              role: 'assistant',
              content:
                '# 全局偏好\n\n## 通用\n- 优先使用中文回复\n- 代码注释使用中文\n\n## 工具\n- 常用 npm 管理依赖\n\n## 工作方式\n- 小步快跑，先验证再继续',
            },
            finish_reason: null,
          },
        ],
      });
      sendChunk(usageChunk('mock-init-global-done'));
      res.write('data: [DONE]\n\n');
      res.end();
      return;
    }

    if (wantReview) {
      // /review 请求：返回固定审查意见（review e2e 验证）
      sendChunk({
        id: 'mock-review',
        object: 'chat.completion.chunk',
        created: Date.now(),
        model: 'mock',
        choices: [
          {
            index: 0,
            delta: {
              role: 'assistant',
              content:
                '## 审查结果（mock）\n\n- ✅ typecheck 通过\n- ✅ 改动范围清晰，无明显的 bug 或安全问题\n- 💡 建议：补充注释说明新逻辑的边界情况',
            },
            finish_reason: null,
          },
        ],
      });
      sendChunk(usageChunk('mock-review-done'));
      res.write('data: [DONE]\n\n');
      res.end();
      return;
    }

    if (wantBtw) {
      // /btw 旁问：首轮发只读工具 read_file，次轮返回最终文字（旁问 e2e 验证）
      const hasToolMsg = messages.some((m) => m.role === 'tool');
      if (!hasToolMsg) {
        sendChunk({
          id: 'mock-btw',
          object: 'chat.completion.chunk',
          created: Date.now(),
          model: 'mock',
          choices: [
            {
              index: 0,
              delta: {
                role: 'assistant',
                tool_calls: [
                  { index: 0, id: 'call_btw', type: 'function', function: { name: 'read_file', arguments: JSON.stringify({ path: 'README.md' }) } },
                ],
              },
              finish_reason: null,
            },
          ],
        });
      } else {
        sendChunk({
          id: 'mock-btw-done',
          object: 'chat.completion.chunk',
          created: Date.now(),
          model: 'mock',
          choices: [
            {
              index: 0,
              delta: { role: 'assistant', content: '旁问回答（mock）：README.md 是项目说明文件。' },
              finish_reason: null,
            },
          ],
        });
      }
      sendChunk(usageChunk('mock-btw-usage'));
      res.write('data: [DONE]\n\n');
      res.end();
      return;
    }

    if (wantMemoryExtract) {
      // 会话结束自动写入：返回固定偏好条目（autoMemory e2e 验证——追加进全局记忆文件）
      sendChunk({
        id: 'mock-memory-extract',
        object: 'chat.completion.chunk',
        created: Date.now(),
        model: 'mock',
        choices: [
          {
            index: 0,
            delta: { role: 'assistant', content: '- 用户偏好使用中文回复\n- 用户喜欢简洁的步骤说明' },
            finish_reason: null,
          },
        ],
      });
      sendChunk(usageChunk('mock-memory-extract-done'));
      res.write('data: [DONE]\n\n');
      res.end();
      return;
    }

    if (wantProjectMemoryExtract) {
      // 项目级会话自动写入：返回固定项目记忆片段（P0 e2e 验证——写入 .omni/memory-pending.md）
      sendChunk({
        id: 'mock-project-memory',
        object: 'chat.completion.chunk',
        created: Date.now(),
        model: 'mock',
        choices: [
          {
            index: 0,
            delta: { role: 'assistant', content: '- 构建命令：npm run dev（开发运行）\n- 架构约定：src/agent 放核心循环，src/tools 放工具' },
            finish_reason: null,
          },
        ],
      });
      sendChunk(usageChunk('mock-project-memory-done'));
      res.write('data: [DONE]\n\n');
      res.end();
      return;
    }

    if (curEchoUser && !hasToolResult) {
      const rawContent = typeof last?.content === 'string'
        ? last.content
        : Array.isArray(last?.content)
          ? last.content.map((part) => (typeof part === 'string' ? part : part?.text || '')).join('')
          : '';
      sendChunk({
        id: 'mock-echo-user',
        object: 'chat.completion.chunk',
        created: Date.now(),
        model: 'mock',
        choices: [{ index: 0, delta: { role: 'assistant', content: `ECHO:${rawContent}` }, finish_reason: null }],
      });
      sendChunk(usageChunk('mock-echo-user-done'));
      res.write('data: [DONE]\n\n');
      res.end();
      return;
    }

    if (curCwdProbe && hasToolResult) {
      const toolContent = typeof last?.content === 'string' ? last.content : '';
      const allText = messages.map((m) => (typeof m.content === 'string' ? m.content : '')).join('\n');
      const mem = /REPO-MEMORY-[A-Z]+/.exec(allText);
      sendChunk({
        id: 'mock-cwd-probe',
        object: 'chat.completion.chunk',
        created: Date.now(),
        model: 'mock',
        choices: [{ index: 0, delta: { role: 'assistant', content: `CWD_RESULT:${toolContent}|MEM:${mem ? mem[0] : 'none'}` }, finish_reason: null }],
      });
      sendChunk(usageChunk('mock-cwd-probe-done'));
      res.write('data: [DONE]\n\n');
      res.end();
      return;
    }

    if (planMode && !hasToolResult) {
      // 计划模式请求：返回实施计划（不调用任何工具；若历史已有 tool 结果则正常回答）
      sendChunk({
        id: 'mock-plan',
        object: 'chat.completion.chunk',
        created: Date.now(),
        model: 'mock',
        choices: [
          {
            index: 0,
            delta: {
              role: 'assistant',
              content:
                '## 实施计划（计划模式 · 只读调研）\n\n1. 用 list_directory 查看项目根目录结构；\n2. 用 read_file 阅读 package.json 确认脚本；\n3. 确认后退出计划模式再执行修改。',
            },
            finish_reason: null,
          },
        ],
      });
      sendChunk(usageChunk('mock-plan-done'));
      res.write('data: [DONE]\n\n');
      res.end();
      return;
    }

    // 编排流水线固定角色（/orchestrate /goal 离线 e2e）：worker / 汇总器 / 对抗审查员 /
    // 目标拆解器 / 验收判定器——按 system 提示词前缀识别，返回固定输出（worker 直接答、不调工具）
    const sys0 = typeof messages[0]?.content === 'string' ? messages[0].content : '';
    if (sys0.startsWith('你是 Omni 编排流水线的一个子代理')) {
      // worker：直接返回固定结果（e2e 确定性；真实场景 worker 会正常调工具）
      sendChunk({
        id: 'mock-worker',
        object: 'chat.completion.chunk',
        created: Date.now(),
        model: 'mock',
        choices: [
          {
            index: 0,
            delta: { role: 'assistant', content: '（worker 结果）已从分配角度完成检查：mock 项目结构清晰，无阻塞问题。' },
            finish_reason: null,
          },
        ],
      });
      sendChunk(usageChunk('mock-worker-done'));
      res.write('data: [DONE]\n\n');
      res.end();
      return;
    }
    if (sys0.startsWith('把以下多个子代理的独立结果汇总')) {
      // 汇总器：返回固定综合结论
      sendChunk({
        id: 'mock-combine',
        object: 'chat.completion.chunk',
        created: Date.now(),
        model: 'mock',
        choices: [
          {
            index: 0,
            delta: { role: 'assistant', content: '（综合结论）各 worker 结论一致：mock 项目可以继续推进，无需额外处理。' },
            finish_reason: null,
          },
        ],
      });
      sendChunk(usageChunk('mock-combine-done'));
      res.write('data: [DONE]\n\n');
      res.end();
      return;
    }
    if (sys0.startsWith('你是 Omni 编排的对抗审查员')) {
      // 对抗审查员：返回固定审查意见
      sendChunk({
        id: 'mock-review',
        object: 'chat.completion.chunk',
        created: Date.now(),
        model: 'mock',
        choices: [
          {
            index: 0,
            delta: { role: 'assistant', content: '（审查）未发现明显问题；建议补充验收测试。\n总体结论：可采纳' },
            finish_reason: null,
          },
        ],
      });
      sendChunk(usageChunk('mock-review-done'));
      res.write('data: [DONE]\n\n');
      res.end();
      return;
    }
    if (sys0.startsWith('你是 Omni 目标拆解器')) {
      // 目标拆解器（/goal 缺省自动推导验收标准）：返回固定验收条款
      sendChunk({
        id: 'mock-accept',
        object: 'chat.completion.chunk',
        created: Date.now(),
        model: 'mock',
        choices: [
          {
            index: 0,
            delta: { role: 'assistant', content: '1) 功能完整可运行 2) 关键路径验证通过 3) 无明显缺陷' },
            finish_reason: null,
          },
        ],
      });
      sendChunk(usageChunk('mock-accept-done'));
      res.write('data: [DONE]\n\n');
      res.end();
      return;
    }
    if (sys0.startsWith('你是 Omni 验收判定器')) {
      // 验收判定器：第一次「不满足」（验证 /goal 继续迭代）、第二次起「满足」（验证提前结束）
      let goalChecks = Number(process.env.MOCK_GOAL_CHECKS ?? '0');
      goalChecks += 1;
      process.env.MOCK_GOAL_CHECKS = String(goalChecks);
      const verdict = goalChecks === 1 ? '不满足：结果尚未完整' : '满足：验收标准已达成';
      sendChunk({
        id: 'mock-goal',
        object: 'chat.completion.chunk',
        created: Date.now(),
        model: 'mock',
        choices: [{ index: 0, delta: { role: 'assistant', content: verdict }, finish_reason: null }],
      });
      sendChunk(usageChunk('mock-goal-done'));
      res.write('data: [DONE]\n\n');
      res.end();
      return;
    }

    if (wantInit) {
      // /init 请求：返回固定 AGENTS.md（/init e2e 验证——生成文件内容 + 不覆盖已存在）
      sendChunk({
        id: 'mock-init',
        object: 'chat.completion.chunk',
        created: Date.now(),
        model: 'mock',
        choices: [
          {
            index: 0,
            delta: {
              role: 'assistant',
              content:
                '# Mock 项目\n\n## 项目是什么\nmock 端到端验证用项目。\n\n## 常用命令\n- `npm run dev` 开发运行\n\n## 对 AI Agent 的协作规范\n- 改代码前先读相关文件。',
            },
            finish_reason: null,
          },
        ],
      });
      sendChunk(usageChunk('mock-init-done'));
      res.write('data: [DONE]\n\n');
      res.end();
      return;
    }

    // MOCK_STREAM=1：把 reasoning/content 拆成小块、间隔 20ms 逐字发送，
    // 制造与真实模型一致的成百上千次流式重绘。
    // MOCK_SLOW_FIRST=1：首 chunk 前延迟 2s（模拟慢思考/首 token 长延迟——取消在
    // create 挂起阶段必须立即生效，不能等首 chunk）；MOCK_SLOW_GAP=1：reasoning
    // 中段插入 2s 停顿（模拟思考中长间隔——取消不能等下一个 chunk）
    if (STREAM_MODE) {
      const delay = (ms) => new Promise((r) => setTimeout(r, ms));
      const SLOW_FIRST = process.env.MOCK_SLOW_FIRST === '1';
      const SLOW_GAP = process.env.MOCK_SLOW_GAP === '1';
      const streamDelta = async (pieces, makeDelta) => {
        for (let i = 0; i < pieces.length; i++) {
          if (SLOW_FIRST && i === 0) await delay(2000);
          if (SLOW_GAP && i === Math.floor(pieces.length / 2)) await delay(2000);
          await delay(20);
          sendChunk({
            id: 'mock-stream',
            object: 'chat.completion.chunk',
            created: Date.now(),
            model: 'mock',
            choices: [{ index: 0, delta: makeDelta(pieces[i]), finish_reason: null }],
          });
        }
      };
      const chars = (text) => Array.from(text);
      (async () => {
        if (!hasToolResult) {
          await streamDelta(chars(REASONING_1), (p) => ({ role: 'assistant', reasoning_content: p }));
          sendChunk({
            id: 'mock-tool',
            object: 'chat.completion.chunk',
            created: Date.now(),
            model: 'mock',
            choices: [
              {
                index: 0,
                delta: {
                  role: 'assistant',
                  tool_calls: firstToolCalls,
                },
                finish_reason: null,
              },
            ],
          });
        } else {
          await streamDelta(chars('工具执行成功了，现在总结结果并回复用户。'), (p) => ({
            role: 'assistant',
            reasoning_content: p,
          }));
          await streamDelta(chars(FINAL_ANSWER + (!MOCK_JSON && modelName !== 'mock' ? `\n\n[模型 ${modelName}]` : '')), (p) => ({ role: 'assistant', content: p }));
        }
        sendChunk(usageChunk('mock-done'));
        res.write('data: [DONE]\n\n');
        res.end();
      })().catch((e) => {
        res.write(`data: {"error": ${JSON.stringify(String(e))}}\n\n`);
        res.end();
      });
      return;
    }

    if (curThreeStep) {
      // 三步：step1 reasoning→工具 / step2 reasoning→工具 / step3 reasoning→回答
      //（按已有工具结果数分步：0→工具，1→工具，2→回答）
      const toolCount = messages.filter((m) => m.role === 'tool').length;
      const toolTurn = toolCount < 2 && !curStatus500;
      sendChunk({
        id: 'mock-t1',
        object: 'chat.completion.chunk',
        created: Date.now(),
        model: 'mock',
        choices: [{ index: 0, delta: { role: 'assistant', reasoning_content: `第${toolCount + 1}步思考。` }, finish_reason: null }],
      });
      if (toolTurn) {
        sendChunk({
          id: 'mock-t2',
          object: 'chat.completion.chunk',
          created: Date.now(),
          model: 'mock',
          choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, id: 'call_3', type: 'function', function: { name: 'run_command', arguments: '{"command":"echo 3step"}' } }] }, finish_reason: null }],
        });
      } else {
        sendChunk({
          id: 'mock-t3',
          object: 'chat.completion.chunk',
          created: Date.now(),
          model: 'mock',
          choices: [{ index: 0, delta: { role: 'assistant', content: FINAL_ANSWER + '（三步完成）' }, finish_reason: null }],
        });
      }
      sendChunk(usageChunk('mock-t-done'));
      res.write('data: [DONE]\n\n');
      res.end();
      return;
    }

    if (curInterleave) {
      // 单次响应内交错：thinking → 正文 → thinking → 正文（模拟一次回答多个 thinking 段落）
      sendChunk({
        id: 'mock-i0',
        object: 'chat.completion.chunk',
        created: Date.now(),
        model: 'mock',
        choices: [{ index: 0, delta: { role: 'assistant', reasoning_content: '第一段思考：分析需求。' }, finish_reason: null }],
      });
      sendChunk({
        id: 'mock-i1',
        object: 'chat.completion.chunk',
        created: Date.now(),
        model: 'mock',
        choices: [{ index: 0, delta: { role: 'assistant', content: '第一段正文。' }, finish_reason: null }],
      });
      sendChunk({
        id: 'mock-i2',
        object: 'chat.completion.chunk',
        created: Date.now(),
        model: 'mock',
        choices: [{ index: 0, delta: { role: 'assistant', reasoning_content: '第二段思考：考虑备选方案。' }, finish_reason: null }],
      });
      sendChunk({
        id: 'mock-i3',
        object: 'chat.completion.chunk',
        created: Date.now(),
        model: 'mock',
        choices: [{ index: 0, delta: { role: 'assistant', content: FINAL_ANSWER }, finish_reason: null }],
      });
      sendChunk(usageChunk('mock-i-done'));
      res.write('data: [DONE]\n\n');
      res.end();
      return;
    }

    if (!hasToolResult) {
      // 第一轮：先输出思考过程，再要求调用工具（curSlow 时工具调用前停顿 2s——web 取消 e2e）
      sendChunk({
        id: 'mock-0',
        object: 'chat.completion.chunk',
        created: Date.now(),
        model: 'mock',
        choices: [
          {
            index: 0,
            delta: { role: 'assistant', reasoning_content: REASONING_1 },
            finish_reason: null,
          },
        ],
      });
      if (curSlow) {
        await sleep(2000);
      }
      sendChunk({
        id: 'mock-1',
        object: 'chat.completion.chunk',
        created: Date.now(),
        model: 'mock',
        choices: [
          {
            index: 0,
            delta: {
              role: 'assistant',
              tool_calls: firstToolCalls,
            },
            finish_reason: null,
          },
        ],
      });
    } else {
      // 第二轮：先输出思考过程，再返回最终回答
      sendChunk({
        id: 'mock-1.5',
        object: 'chat.completion.chunk',
        created: Date.now(),
        model: 'mock',
        choices: [
          {
            index: 0,
            delta: { role: 'assistant', reasoning_content: '工具执行成功了，现在总结结果并回复用户。' },
            finish_reason: null,
          },
        ],
      });
      sendChunk({
        id: 'mock-2',
        object: 'chat.completion.chunk',
        created: Date.now(),
        model: 'mock',
        choices: [
          {
            index: 0,
            delta: { role: 'assistant', content: FINAL_ANSWER + (!MOCK_JSON && modelName !== 'mock' ? `\n\n[模型 ${modelName}]` : '') },
            finish_reason: null,
          },
        ],
      });
    }

    sendChunk(usageChunk('mock-3'));
    res.write('data: [DONE]\n\n');
    res.end();
  });
});

server.listen(PORT, () => {
  console.log(`mock API 服务器已启动: http://127.0.0.1:${PORT}/v1/chat/completions`);
});
